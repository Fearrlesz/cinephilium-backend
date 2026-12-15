const crypto   = require('node:crypto');
const express  = require('express');
const bcrypt   = require('bcryptjs');
const { body } = require('express-validator');
const User     = require('../models/User');
const Invite   = require('../models/Invite');
const Session  = require('../models/Session');
const BootstrapLock = require('../models/BootstrapLock');
const { createAdminAccount } = require('../services/adminBootstrap');
const {
  authLimiter,
  registerLimiter,
  telegramStartLimiter,
  telegramPollLimiter
} = require('../middleware/security');
const { authenticate } = require('../middleware/auth');
const telegramBot = require('../services/telegramBot');
const telegramLogin = require('../services/telegramLogin');
const {
  EXCLUSIVE_NICKNAME,
  REGISTRATION_MODE
} = require('../config/env');
const asyncHandler = require('../utils/asyncHandler');
const {
  UnauthorizedError,
  ConflictError,
  ValidationError,
  NotFoundError,
  AppError
} = require('../utils/errors');
const { checkValidation } = require('../utils/validate');
const { hashToken, normalizeInviteCode } = require('../utils/tokens');
const { signAccessToken, signRefreshToken, verifyRefreshToken } = require('../utils/jwt');
const {
  setRefreshCookie,
  clearRefreshCookie,
  REFRESH_TTL_MS
} = require('../utils/cookies');
const { toPublicSelf } = require('../utils/userView');

const router = express.Router();

function publicUser(user) {
  return {
    id: user._id,
    nickname: user.nickname,
    email: user.email || null,
    isAdmin: Boolean(user.isAdmin),
    totalPoints: user.totalPoints || 0
  };
}

async function issueTokens(user, req, res) {
  const now = new Date();
  const session = new Session({
    userId: user._id,
    userAgent: req.get('user-agent'),
    ip: req.ip,
    expiresAt: new Date(now.getTime() + REFRESH_TTL_MS)
  });
  const refreshToken = signRefreshToken(user._id, session._id);
  session.tokenHash = hashToken(refreshToken);
  await session.save();
  setRefreshCookie(res, refreshToken);
  return signAccessToken(user._id);
}

/* ── Бутстрап первого администратора (C-4 auth) ───────────────────────────
 *
 * Регистрация больше никогда не смотрит на количество пользователей: раньше
 * `estimatedDocumentCount() === 0` давал админку первому зарегистрировавшемуся,
 * а два параллельных запроса оба видели 0 и оба становились админами.
 *
 * Теперь бутстрап — отдельная операция с одноразовым секретом из окружения.
 * Секрет сверяется в постоянное время, успешная попытка оставляет уникальный
 * документ BootstrapLock, поэтому повторить её нельзя даже с тем же токеном.
 */

const BOOTSTRAP_LOCK_ID = 'admin-bootstrap';
const BOOTSTRAP_TOKEN_MIN_LENGTH = 32;
let warnedShortBootstrapToken = false;

function configuredBootstrapToken() {
  const raw = process.env.ADMIN_BOOTSTRAP_TOKEN;
  if (typeof raw !== 'string' || !raw.trim()) return null;

  const token = raw.trim();
  if (token.length < BOOTSTRAP_TOKEN_MIN_LENGTH) {
    if (!warnedShortBootstrapToken) {
      warnedShortBootstrapToken = true;
      console.warn(
        `[security] ADMIN_BOOTSTRAP_TOKEN короче ${BOOTSTRAP_TOKEN_MIN_LENGTH} символов — бутстрап отключён`
      );
    }
    return null;
  }
  return token;
}

// Пока токен не задан, роут отвечает 404 так же, как любой неизвестный путь:
// не раскрываем существование бутстрапа и не гоняем валидаторы.
function bootstrapEnabled(_req, _res, next) {
  if (!configuredBootstrapToken()) return next(new NotFoundError('Маршрут не найден'));
  return next();
}

function tokensEqual(a, b) {
  const digest = value => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function expectedAdminEmail() {
  return String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
}

function inviteIsExpired(invite, now = new Date()) {
  return Boolean(invite.expiresAt && invite.expiresAt <= now);
}

// Проверяем код до создания аккаунта, чтобы не мусорить в базе.
async function findUsableInvite(rawCode) {
  const normalized = normalizeInviteCode(rawCode);
  if (!/^[A-Z0-9]{8}$/.test(normalized)) {
    throw new AppError('INVITE_INVALID', 'Инвайт-код недействителен', 400);
  }

  const invite = await Invite.findOne({ codeHash: hashToken(normalized) });
  if (!invite) throw new AppError('INVITE_INVALID', 'Инвайт-код недействителен', 400);
  if (invite.revokedAt) throw new AppError('INVITE_REVOKED', 'Инвайт-код отозван', 410);
  if (invite.usedAt) throw new AppError('INVITE_USED', 'Инвайт-код уже использован', 409);
  if (inviteIsExpired(invite)) throw new AppError('INVITE_EXPIRED', 'Срок действия инвайт-кода истёк', 410);
  return invite;
}

// Бросаем регистрацию, если параллельный запрос успел занять тот же код:
// код должен достаться ровно одному аккаунту.
async function claimInvite(invite, userId) {
  const now = new Date();
  const claimed = await Invite.findOneAndUpdate(
    {
      _id: invite._id,
      usedAt: null,
      revokedAt: null,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }]
    },
    { $set: { usedBy: userId, usedAt: now } },
    { returnDocument: 'after' }
  );
  if (!claimed) throw new AppError('INVITE_USED', 'Инвайт-код уже использован', 409);
  return claimed;
}

// GET /api/auth/config — что показать в форме входа/регистрации.
router.get('/config', (req, res) => {
  res.json({
    registrationMode: REGISTRATION_MODE,
    inviteRequired: REGISTRATION_MODE === 'invite',
    passwordResetRequiresAdmin: true,
    // Вход и регистрация через Telegram-бота: включается только когда на
    // бэкенде заданы бот, webhook и канал для проверки подписки.
    telegramLogin: {
      enabled: telegramBot.isTelegramLoginEnabled(),
      botUsername: telegramBot.botUsername(),
      channelUrl: telegramBot.channelUrl(),
      channelLabel: telegramBot.channelLabel()
    }
  });
});

// ─────────────────── ВХОД И РЕГИСТРАЦИЯ ЧЕРЕЗ TELEGRAM ───────────────────
//
// Регистрация «за подписку на канал»: сайт создаёт одноразовую попытку входа
// и отдаёт deep-link на бота. Бот проверяет подписку и либо узнаёт старый
// аккаунт по telegramId, либо спрашивает никнейм и создаёт новый. Сайт
// опрашивает статус и в момент ready получает обычную сессию (тот же
// accessToken + refresh-cookie, что и после входа по паролю).
router.post('/telegram/start', telegramStartLimiter, asyncHandler(async (req, res) => {
  if (!telegramBot.isTelegramLoginEnabled()) {
    throw new AppError('TELEGRAM_LOGIN_DISABLED', 'Вход через Telegram пока не настроен', 503);
  }

  const consent = req.body?.consent;
  if (!consent || consent.personalData !== true || consent.cookies !== true) {
    throw new ValidationError('Нужно согласие на обработку персональных данных и использование cookie');
  }

  const { token, login } = await telegramLogin.createLoginRequest({ consent, ip: req.ip });
  const username = telegramBot.botUsername();

  return res.status(201).json({
    token,
    url: `https://t.me/${username}?start=${token}`,
    botUsername: username,
    channelUrl: telegramBot.channelUrl(),
    expiresAt: login.expiresAt
  });
}));

router.get('/telegram/status', telegramPollLimiter, asyncHandler(async (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!token) throw new ValidationError('Не указан токен входа');

  const ready = await telegramLogin.claimReadyLogin(token);
  if (ready) {
    const user = await User.findById(ready.userId);
    if (!user) {
      throw new AppError('TELEGRAM_LOGIN_FAILED', 'Не удалось завершить вход. Начните заново.', 410);
    }
    const accessToken = await issueTokens(user, req, res);
    return res.json({
      status: 'ready',
      accessToken,
      user: publicUser(user),
      created: Boolean(ready.createdNewUser)
    });
  }

  const current = await telegramLogin.findStatusByToken(token);
  if (!current) {
    throw new AppError('TELEGRAM_LOGIN_EXPIRED', 'Ссылка для входа устарела. Начните заново.', 410);
  }
  if (current.status === 'ready' || current.status === 'claimed') {
    throw new AppError('TELEGRAM_LOGIN_USED', 'Ссылка для входа уже использована. Начните заново.', 410);
  }
  return res.json({ status: current.status });
}));

// POST /api/auth/register
// Аккаунт создаётся сразу: почта не нужна и не подтверждается.
router.post('/register', registerLimiter, authLimiter, [
  body('nickname').trim().isLength({ min: 2, max: 50 }).withMessage('Никнейм должен быть от 2 до 50 символов'),
  body('password').isLength({ min: 8 }).withMessage('Пароль должен быть минимум 8 символов'),
  body('inviteCode').optional({ nullable: true }).isString().trim()
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  // Согласия проверяются ДО любого обращения к БД: без них аккаунт не создаётся.
  const consent = req.body.consent;
  if (!consent || consent.personalData !== true || consent.cookies !== true) {
    throw new ValidationError('Нужно согласие на обработку персональных данных и использование cookie');
  }

  const { nickname, password, inviteCode } = req.body;

  const existingNickname = await User.findOne({ nickname });
  if (existingNickname) throw new ConflictError('Этот никнейм уже занят');

  // Бутстрапа здесь больше нет: на пустой базе первый зарегистрировавшийся —
  // обычный пользователь, а не админ. Первого админа создаёт оператор через
  // `npm run create-admin` или одноразовый POST /api/auth/bootstrap.
  let invite = null;
  const hasInvite = typeof inviteCode === 'string' && normalizeInviteCode(inviteCode).length > 0;
  if (hasInvite) {
    invite = await findUsableInvite(inviteCode);
  } else if (REGISTRATION_MODE === 'invite') {
    throw new AppError('INVITE_REQUIRED', 'Для регистрации нужен инвайт-код', 403);
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  const user = new User({
    nickname,
    password: hashedPassword,
    invitedBy: invite?.createdBy || null,
    registeredIp: req.ip,
    consent: {
      personalData: true,
      cookies: true,
      version: String(consent.version || '1.0'),
      acceptedAt: new Date(),
      ip: req.ip
    }
  });

  try {
    await user.save();
    if (invite) await claimInvite(invite, user._id);
  } catch (error) {
    // Не оставляем «полузарегистрированный» аккаунт, если код не закрепился.
    await User.deleteOne({ _id: user._id }).catch(() => {});
    throw error;
  }

  const accessToken = await issueTokens(user, req, res);
  return res.status(201).json({
    accessToken,
    user: publicUser(user),
    message: 'Аккаунт создан'
  });
}));

// POST /api/auth/bootstrap — одноразовое создание первого администратора.
//
// Включается только переменной ADMIN_BOOTSTRAP_TOKEN (не короче 32 символов).
// Пока в базе есть админ или замок уже использован, роут отвечает 409. Это
// аварийный/первичный вход для пустой или восстановленной базы; в обычной
// работе достаточно `npm run create-admin`.
router.post('/bootstrap', authLimiter, bootstrapEnabled, [
  body('nickname').trim().isLength({ min: 2, max: 50 }).withMessage('Никнейм должен быть от 2 до 50 символов'),
  body('password').isLength({ min: 8 }).withMessage('Пароль должен быть минимум 8 символов'),
  body('bootstrapToken').isString().notEmpty().withMessage('Нужен токен бутстрапа'),
  body('email').optional({ nullable: true }).isEmail().withMessage('Некорректный email')
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const consent = req.body.consent;
  if (!consent || consent.personalData !== true || consent.cookies !== true) {
    throw new ValidationError('Нужно согласие на обработку персональных данных и использование cookie');
  }

  const configuredToken = configuredBootstrapToken();
  if (!configuredToken || !tokensEqual(req.body.bootstrapToken, configuredToken)) {
    throw new AppError('BOOTSTRAP_FORBIDDEN', 'Бутстрап недоступен', 403);
  }

  // Если ADMIN_EMAIL задан, аккаунт можно создать только на этот адрес:
  // одного украденного токена недостаточно. Если не задан — почта не нужна.
  const adminEmail = expectedAdminEmail();
  const providedEmail = String(req.body.email || '').trim().toLowerCase();
  if (adminEmail && providedEmail !== adminEmail) {
    throw new AppError('BOOTSTRAP_FORBIDDEN', 'Бутстрап недоступен', 403);
  }

  if (await User.exists({ isAdmin: true })) {
    throw new AppError('BOOTSTRAP_NOT_AVAILABLE', 'Администратор уже существует', 409);
  }

  // Уникальный `_id` — атомарный замок. Из двух параллельных запросов
  // `create()` проходит ровно у одного, второй получает duplicate key.
  try {
    await BootstrapLock.create({ _id: BOOTSTRAP_LOCK_ID, ip: req.ip });
  } catch (error) {
    if (error?.code === 11000) {
      throw new AppError('BOOTSTRAP_ALREADY_USED', 'Бутстрап уже использован', 409);
    }
    throw error;
  }

  let user = null;
  try {
    user = await createAdminAccount({
      nickname: req.body.nickname,
      password: req.body.password,
      email: providedEmail || adminEmail || null,
      registeredIp: req.ip,
      consent: {
        personalData: true,
        cookies: true,
        version: String(consent.version || '1.0'),
        acceptedAt: new Date(),
        ip: req.ip
      }
    });
    await BootstrapLock.updateOne({ _id: BOOTSTRAP_LOCK_ID }, { $set: { usedBy: user._id } });
  } catch (error) {
    // Аккаунт не создался — освобождаем замок, чтобы оператор мог повторить.
    if (user) await User.deleteOne({ _id: user._id }).catch(() => {});
    await BootstrapLock.deleteOne({ _id: BOOTSTRAP_LOCK_ID }).catch(() => {});
    throw error;
  }

  let accessToken;
  try {
    accessToken = await issueTokens(user, req, res);
  } catch (error) {
    // Админ без сессии бесполезен: откатываем и аккаунт, и замок.
    await User.deleteOne({ _id: user._id }).catch(() => {});
    await BootstrapLock.deleteOne({ _id: BOOTSTRAP_LOCK_ID }).catch(() => {});
    throw error;
  }

  return res.status(201).json({
    accessToken,
    user: publicUser(user),
    message: 'Аккаунт администратора создан'
  });
}));

// POST /api/auth/login — вход по никнейму и паролю.
router.post('/login', authLimiter, [
  body('nickname').optional({ nullable: true }).isString().trim(),
  body('email').optional({ nullable: true }).isString().trim(),
  body('password').notEmpty()
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const identifier = String(req.body.nickname || req.body.email || '').trim();
  const { password } = req.body;
  if (!identifier) throw new ValidationError('Укажите никнейм');

  // email оставлен только для старых аккаунтов, где он был логином.
  const user = await User.findOne(
    identifier.includes('@') ? { email: identifier.toLowerCase() } : { nickname: identifier }
  );
  if (!user) throw new UnauthorizedError('Неверный никнейм или пароль');

  const isValid = await bcrypt.compare(password, user.password);
  if (!isValid) throw new UnauthorizedError('Неверный никнейм или пароль');

  const accessToken = await issueTokens(user, req, res);
  res.json({ accessToken, user: publicUser(user) });
}));

// POST /api/auth/reset-password — ссылку выдаёт администратор вручную,
// письмо никуда не отправляется.
router.post('/reset-password', authLimiter, [
  body('token').isString().notEmpty(),
  body('newPassword').isLength({ min: 8 }).withMessage('Пароль должен быть минимум 8 символов')
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const user = await User.findOne({ 'passwordReset.tokenHash': hashToken(req.body.token) });
  const reset = user?.passwordReset;
  if (!reset || !reset.expiresAt || reset.expiresAt < new Date() || reset.usedAt) {
    throw new AppError('INVALID_OR_EXPIRED_TOKEN', 'Ссылка недействительна или истекла', 400);
  }

  user.password = await bcrypt.hash(req.body.newPassword, 10);
  reset.usedAt = new Date();
  user.passwordReset = null;
  await user.save();
  await Session.deleteMany({ userId: user._id });
  return res.json({ message: 'Пароль изменён' });
}));

// POST /api/auth/refresh
router.post('/refresh', asyncHandler(async (req, res) => {
  const refreshToken = req.cookies?.refresh_token;
  if (!refreshToken) {
    throw new AppError('NO_REFRESH_TOKEN', 'Refresh-токен отсутствует', 401);
  }

  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    clearRefreshCookie(res);
    throw new AppError('INVALID_REFRESH_TOKEN', 'Refresh-токен недействителен', 401);
  }

  const session = await Session.findOne({
    _id: payload.sessionId,
    tokenHash: hashToken(refreshToken)
  });
  if (!session) {
    clearRefreshCookie(res);
    throw new AppError('SESSION_REVOKED', 'Сессия завершена', 401);
  }

  const now = new Date();
  if (session.expiresAt <= now) {
    await Session.deleteOne({ _id: session._id });
    clearRefreshCookie(res);
    throw new AppError('SESSION_EXPIRED', 'Срок сессии истёк', 401);
  }

  const newRefreshToken = signRefreshToken(payload.userId, payload.sessionId);
  // DECISION: сессия скользящая. Продлеваем и запись в базе, и cookie: пока
  // человек заходит хотя бы раз в JWT_REFRESH_TTL_DAYS, вход не теряется.
  // Раньше expiresAt ставился только при логине, поэтому «30 дней» на деле
  // означали 30 дней от входа, а не от последней активности.
  const sessionExpiresAt = new Date(now.getTime() + REFRESH_TTL_MS);
  const rotation = await Session.updateOne(
    { _id: session._id, tokenHash: hashToken(refreshToken), expiresAt: { $gt: now } },
    {
      $set: {
        tokenHash: hashToken(newRefreshToken),
        lastUsedAt: now,
        expiresAt: sessionExpiresAt
      }
    }
  );
  if (rotation.modifiedCount !== 1) {
    clearRefreshCookie(res);
    throw new AppError('SESSION_REVOKED', 'Сессия завершена', 401);
  }
  setRefreshCookie(res, newRefreshToken);
  return res.json({ accessToken: signAccessToken(payload.userId) });
}));

// POST /api/auth/logout
router.post('/logout', asyncHandler(async (req, res) => {
  const refreshToken = req.cookies?.refresh_token;
  if (refreshToken) await Session.deleteOne({ tokenHash: hashToken(refreshToken) });
  clearRefreshCookie(res);
  return res.json({ message: 'Выход выполнен' });
}));

// POST /api/auth/logout-all
router.post('/logout-all', authenticate, asyncHandler(async (req, res) => {
  await Session.deleteMany({ userId: req.userId });
  clearRefreshCookie(res);
  return res.json({ message: 'Все сессии завершены' });
}));

// GET /api/auth/me
// DECISION: белый список вместо `...user.toObject()`. passwordReset.tokenHash —
// секрет одноразовой ссылки сброса; registeredIp и consent — персональные
// данные, которые владельцу в UI не нужны. Даже владельцу аккаунта секрет
// в ответе не место: он успеет утечь через лог, DevTools или XSS.
router.get('/me', authenticate, asyncHandler(async (req, res) => {
  const isExclusive = req.user.nickname === EXCLUSIVE_NICKNAME;
  res.json({ ...toPublicSelf(req.user), isExclusive });
}));

module.exports = router;

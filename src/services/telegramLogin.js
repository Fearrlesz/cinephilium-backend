// Вход и регистрация через Telegram-бота по подписке на канал.
//
// Сценарий:
//   1. Сайт: POST /api/auth/telegram/start → создаётся TelegramLogin (pending)
//      и deep-link t.me/<bot>?start=<token>.
//   2. Пользователь жмёт «Старт» в боте → webhook получает /start <token>.
//   3. Бот проверяет подписку на канал (getChatMember). Если подписки нет —
//      показывает кнопку «Я подписался». Если есть — ищет пользователя по
//      telegramId: существующий сразу получает ready, новый придумывает никнейм
//      следующим сообщением.
//   4. Сайт опрашивает GET /api/auth/telegram/status и забирает сессию.

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const TelegramLogin = require('../models/TelegramLogin');
const { hashToken } = require('../utils/tokens');
const bot = require('./telegramBot');

const LOGIN_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const NICKNAME_MIN = 2;
const NICKNAME_MAX = 50;
const DEFAULT_TTL_MIN = 15;

function loginTtlMs() {
  const raw = Number(process.env.TELEGRAM_LOGIN_TTL_MIN || DEFAULT_TTL_MIN);
  const minutes = Number.isFinite(raw) ? Math.min(Math.max(raw, 5), 60) : DEFAULT_TTL_MIN;
  return minutes * 60 * 1000;
}

function clientUrl() {
  const raw = String(process.env.CLIENT_URL || '').trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  return raw.replace(/\/+$/, '');
}

function siteButton() {
  const url = clientUrl();
  if (!url) return null;
  return { text: 'Открыть Cinephilium', url };
}

function isPrivateChat(chat) {
  return chat && (chat.type === undefined || chat.type === 'private');
}

async function createLoginRequest({ consent, ip }) {
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + loginTtlMs());
  const login = await TelegramLogin.create({
    tokenHash: hashToken(token),
    status: 'pending',
    consent: {
      personalData: consent?.personalData === true,
      cookies: consent?.cookies === true,
      version: String(consent?.version || '1.0'),
      acceptedAt: new Date(),
      ip: ip || ''
    },
    expiresAt
  });
  return { token, login };
}

async function findActiveByToken(rawToken) {
  if (typeof rawToken !== 'string' || !LOGIN_TOKEN_RE.test(rawToken)) return null;
  return TelegramLogin.findOne({
    tokenHash: hashToken(rawToken),
    expiresAt: { $gt: new Date() }
  });
}

async function sendSubscriptionPrompt(login) {
  const channel = bot.channelLabel();
  const channelUrl = bot.channelUrl();
  const channelPhrase = channel ? `на канал ${channel}` : 'на канал сообщества';
  const rows = [];
  if (channelUrl) rows.push([{ text: 'Открыть канал', url: channelUrl }]);
  rows.push([{ text: 'Я подписался', callback_data: `sub:${login._id}` }]);

  await bot.sendMessage(
    login.chatId,
    `Чтобы зарегистрироваться в Cinephilium, подпишитесь ${channelPhrase}.\n\n` +
    'После подписки нажмите «Я подписался» — бот проверит подписку и попросит придумать никнейм.',
    { reply_markup: { inline_keyboard: rows } }
  );
}

async function sendReadyMessage(chatId, user, created) {
  const text = created
    ? `Готово! Аккаунт «${user.nickname}» создан.\nВернитесь на сайт — вы уже вошли.`
    : `Подписка подтверждена. Вы вошли как «${user.nickname}».\nВернитесь на сайт — вход уже подтверждён.`;
  const button = siteButton();
  await bot.sendMessage(chatId, text, button
    ? { reply_markup: { inline_keyboard: [[button]] } }
    : {}
  );
}

// Проверяет подписку и двигает попытку входа дальше: либо ready (аккаунт с
// этим telegramId уже есть), либо awaiting_nickname (пора спросить никнейм).
async function advanceAfterSubscription(login, { subscriptionVerified = false } = {}) {
  const chatId = login.chatId;

  let subscribed = subscriptionVerified;
  if (!subscribed) {
    try {
      subscribed = await bot.isSubscribedToChannel(login.telegramUserId);
    } catch (error) {
      console.error('[telegram] не удалось проверить подписку:', error.message);
      await bot.sendMessage(
        chatId,
        'Не получилось проверить подписку. Попробуйте нажать «Я подписался» ещё раз чуть позже.'
      );
      return { state: 'error' };
    }
  }

  if (!subscribed) {
    login.status = 'awaiting_subscription';
    await login.save();
    await sendSubscriptionPrompt(login);
    return { state: 'need_subscription' };
  }

  const existing = await User.findOne({ telegramId: login.telegramUserId });
  if (existing) {
    login.status = 'ready';
    login.userId = existing._id;
    login.createdNewUser = false;
    await login.save();
    await sendReadyMessage(chatId, existing, false);
    return { state: 'ready', user: existing };
  }

  login.status = 'awaiting_nickname';
  await login.save();
  await bot.sendMessage(
    chatId,
    `Подписка подтверждена!\n\nПридумайте никнейм для сайта — от ${NICKNAME_MIN} до ${NICKNAME_MAX} символов — и отправьте его следующим сообщением.`
  );
  return { state: 'need_nickname' };
}

async function handleStart(message, rawToken) {
  const chat = message.chat;
  const from = message.from;

  if (!rawToken) {
    // Кнопка «Старт» без payload: если в этом чате уже есть незавершённый вход,
    // просто продолжаем его, иначе показываем короткую подсказку.
    const pending = await TelegramLogin.findOne({
      chatId: chat.id,
      telegramUserId: from.id,
      status: { $in: ['awaiting_subscription', 'awaiting_nickname', 'ready'] },
      expiresAt: { $gt: new Date() }
    }).sort({ createdAt: -1 });

    if (pending) {
      await advanceAfterSubscription(pending);
      return;
    }

    const url = clientUrl();
    await bot.sendMessage(
      chat.id,
      'Это бот Cinephilium для входа и регистрации.\n' +
      (url
        ? `Откройте сайт ${url}, нажмите «Войти через Telegram» — и я продолжу.`
        : 'Откройте сайт и нажмите «Войти через Telegram» — и я продолжу.')
    );
    return;
  }

  const login = await findActiveByToken(rawToken);
  if (!login) {
    await bot.sendMessage(
      chat.id,
      'Ссылка для входа устарела. Вернитесь на сайт и нажмите «Войти через Telegram» ещё раз.'
    );
    return;
  }

  if (login.status === 'claimed') {
    await bot.sendMessage(chat.id, 'Этот вход уже завершён. Если нужно, начните заново на сайте.');
    return;
  }

  login.chatId = chat.id;
  login.telegramUserId = from.id;
  login.telegramUsername = from.username || '';
  await login.save();

  await advanceAfterSubscription(login);
}

async function handleSubscriptionCallback(callbackQuery) {
  const data = String(callbackQuery.data || '');
  const from = callbackQuery.from || {};
  const message = callbackQuery.message;
  const match = /^sub:([a-f0-9]{24})$/i.exec(data);

  if (!match || !message?.chat) {
    await bot.answerCallbackQuery(callbackQuery.id).catch(() => {});
    return;
  }

  const chatId = message.chat.id;
  const login = await TelegramLogin.findOne({
    _id: match[1],
    expiresAt: { $gt: new Date() }
  });

  if (!login) {
    await bot.answerCallbackQuery(callbackQuery.id, 'Ссылка устарела. Начните вход заново на сайте.').catch(() => {});
    return;
  }

  if (login.telegramUserId && Number(login.telegramUserId) !== Number(from.id)) {
    await bot.answerCallbackQuery(callbackQuery.id, 'Эта кнопка относится к другому пользователю.').catch(() => {});
    return;
  }

  if (login.status === 'claimed') {
    await bot.answerCallbackQuery(callbackQuery.id, 'Вход уже завершён.').catch(() => {});
    return;
  }

  let subscribed = false;
  try {
    subscribed = await bot.isSubscribedToChannel(from.id);
  } catch (error) {
    console.error('[telegram] не удалось проверить подписку:', error.message);
  }

  if (!subscribed) {
    await bot.answerCallbackQuery(
      callbackQuery.id,
      'Подписка пока не найдена. Подпишитесь на канал и нажмите «Я подписался» ещё раз.'
    ).catch(() => {});
    return;
  }

  login.chatId = chatId;
  login.telegramUserId = from.id;
  if (from.username) login.telegramUsername = from.username;
  await login.save();

  await bot.answerCallbackQuery(callbackQuery.id).catch(() => {});

  // Убираем клавиатуру у сообщения с кнопкой, чтобы не нажимали повторно.
  await bot.editMessageText(chatId, message.message_id, 'Подписка подтверждена.').catch(() => {});

  await advanceAfterSubscription(login, { subscriptionVerified: true });
}

async function sendExistingUserReady(login, user) {
  login.status = 'ready';
  login.userId = user._id;
  login.createdNewUser = false;
  await login.save();
  await sendReadyMessage(login.chatId, user, false);
}

async function handleNicknameMessage(message, text) {
  const chat = message.chat;
  const from = message.from;

  const login = await TelegramLogin.findOne({
    chatId: chat.id,
    telegramUserId: from.id,
    status: 'awaiting_nickname',
    expiresAt: { $gt: new Date() }
  }).sort({ createdAt: -1 });

  if (!login) {
    const url = clientUrl();
    await bot.sendMessage(
      chat.id,
      'Чтобы войти в Cinephilium, откройте сайт' +
      (url ? ` ${url}` : '') +
      ' и нажмите «Войти через Telegram».'
    );
    return;
  }

  const nickname = text.trim().replace(/\s+/g, ' ');
  if (nickname.length < NICKNAME_MIN || nickname.length > NICKNAME_MAX) {
    await bot.sendMessage(
      chat.id,
      `Никнейм должен быть от ${NICKNAME_MIN} до ${NICKNAME_MAX} символов. Пришлите другой вариант.`
    );
    return;
  }

  const taken = await User.findOne({ nickname });
  if (taken) {
    await bot.sendMessage(chat.id, `Никнейм «${nickname}» уже занят. Придумайте другой.`);
    return;
  }

  const randomPassword = crypto.randomBytes(32).toString('hex');
  const hashedPassword = await bcrypt.hash(randomPassword, 10);

  let user;
  try {
    user = await User.create({
      nickname,
      password: hashedPassword,
      telegramId: login.telegramUserId,
      telegramChatId: login.chatId,
      telegramUsername: login.telegramUsername || '',
      registeredVia: 'telegram',
      registeredIp: login.consent?.ip || '',
      consent: {
        personalData: login.consent?.personalData === true,
        cookies: login.consent?.cookies === true,
        version: login.consent?.version || '1.0',
        acceptedAt: login.consent?.acceptedAt || new Date(),
        ip: login.consent?.ip || ''
      }
    });
  } catch (error) {
    if (error?.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0];
      if (field === 'telegramId') {
        // Параллельный запрос уже создал аккаунт для этого Telegram — просто входим.
        const existing = await User.findOne({ telegramId: login.telegramUserId });
        if (existing) {
          await sendExistingUserReady(login, existing);
          return;
        }
      }
      if (field === 'nickname') {
        await bot.sendMessage(chat.id, `Никнейм «${nickname}» уже занят. Придумайте другой.`);
        return;
      }
    }
    throw error;
  }

  login.status = 'ready';
  login.userId = user._id;
  login.createdNewUser = true;
  await login.save();
  await sendReadyMessage(chat.id, user, true);
}

async function handleUpdate(update) {
  if (update?.callback_query) {
    await handleSubscriptionCallback(update.callback_query);
    return;
  }

  const message = update?.message;
  if (!message?.chat || !message.from) return;
  if (!isPrivateChat(message.chat)) return;

  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (!text) return;

  if (/^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(text)) {
    const match = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?/i.exec(text);
    await handleStart(message, match?.[1] || '');
    return;
  }

  if (text.startsWith('/')) {
    const url = clientUrl();
    await bot.sendMessage(
      message.chat.id,
      'Это бот Cinephilium для входа и регистрации. Откройте сайт' +
      (url ? ` ${url}` : '') +
      ' и нажмите «Войти через Telegram».'
    );
    return;
  }

  await handleNicknameMessage(message, text);
}

// Атомарно забирает готовый вход и возвращает документ (или null, если его
// уже забрали/он истёк). Используется в GET /auth/telegram/status.
async function claimReadyLogin(rawToken) {
  if (typeof rawToken !== 'string' || !LOGIN_TOKEN_RE.test(rawToken)) return null;
  const now = new Date();
  return TelegramLogin.findOneAndUpdate(
    {
      tokenHash: hashToken(rawToken),
      status: 'ready',
      claimedAt: null,
      expiresAt: { $gt: now }
    },
    { $set: { status: 'claimed', claimedAt: now } },
    { returnDocument: 'after' }
  );
}

async function findStatusByToken(rawToken) {
  if (typeof rawToken !== 'string' || !LOGIN_TOKEN_RE.test(rawToken)) return null;
  return TelegramLogin.findOne({
    tokenHash: hashToken(rawToken),
    expiresAt: { $gt: new Date() }
  }).select('status');
}

module.exports = {
  LOGIN_TOKEN_RE,
  loginTtlMs,
  createLoginRequest,
  findActiveByToken,
  findStatusByToken,
  claimReadyLogin,
  handleUpdate
};

const express = require('express');
const mongoose = require('mongoose');
const User    = require('../models/User');
const Follow  = require('../models/Follow');
const PrivacyChangeLog = require('../models/PrivacyChangeLog');
const { authenticate } = require('../middleware/auth');
const { validateObjectId } = require('../middleware/validate');
const { writeLimiter, extractBearer } = require('../middleware/security');
const { verifyAccessToken } = require('../utils/jwt');
const { EXCLUSIVE_NICKNAME } = require('../config/env');
const { getUserAchievements } = require('../utils/achievements');
const { HIDDEN_FIELDS, privacyOf, canViewProfile, canViewFollowLists, hiddenProfileStub } = require('../utils/privacy');
const { incCounter } = require('../utils/counters');
const { createNotification } = require('../utils/notifications');
const { parsePaging, paginationMeta } = require('../utils/paging');
const { NOTIFICATION_SETTING_FIELDS, notificationSettingsOf } = require('../utils/notificationSettings');
const { listDiary } = require('../utils/diaryQuery');
const { listWatchlist } = require('../utils/watchlistQuery');
const { listLikes } = require('../utils/filmLikesQuery');
const { listRatings, listReviews, listComments } = require('../utils/profileTabsQuery');
const {
  loadFavorites,
  parseFavoriteSlots,
  saveFavorites,
  loadFavoritesContext
} = require('../utils/favorites');

const asyncHandler = require('../utils/asyncHandler');
const {
  NotFoundError, ValidationError, AppError, UnauthorizedError, ForbiddenError
} = require('../utils/errors');
const { checkValidation } = require('../utils/validate');

const router = express.Router();

/**
 * Зритель из токена: `null` для анонима.
 * @returns {Promise<{userId: string, isAdmin: boolean}|null>}
 */
async function resolveViewer(req) {
  const token = extractBearer(req);
  if (!token) return null;

  try {
    const decoded = verifyAccessToken(token);
    const viewer = await User.findById(decoded.userId).select('isAdmin');
    return { userId: decoded.userId, isAdmin: viewer?.isAdmin || false };
  } catch {
    return null;
  }
}

/**
 * Закреплённое достижение с проверкой, что оно всё ещё получено.
 *
 * DECISION: B9/pinned-lost — если pinnedAchievement нет в achievements (такого
 * быть не должно, но данные могут разъехаться), отдаём null и пишем [WARN],
 * а не падаем и не показываем чужую «витрину».
 */
function resolvePinnedAchievement(user) {
  const pinned = user?.pinnedAchievement || null;
  if (!pinned) return null;

  const earned = Array.isArray(user.achievements) ? user.achievements : [];
  if (!earned.includes(pinned)) {
    console.warn(
      `[WARN] pinnedAchievement "${pinned}" отсутствует в achievements пользователя ${user?._id}`
    );
    return null;
  }
  return pinned;
}

/**
 * Общий контекст вкладок профиля (B9): зритель, цель, приватность и
 * статус-фильтр. Вызывается только из /:id/{ratings,reviews,comments}.
 *
 * DECISION: B9/7A — `:id = me` означает свои вкладки. Отдельные /me/ratings
 * и т.п. не заводим: роут один, а зритель для `me` берётся из токена.
 * DECISION: B9/status — чужие видят только approved; владелец и админ — всё,
 * включая pending/rejected. Это тот же фильтр, что был в карточке профиля.
 */
async function loadTabContext(req) {
  const requested = String(req.params.id || '');
  const viewer = await resolveViewer(req);

  if (requested === 'me' && !viewer) {
    throw new UnauthorizedError('Требуется авторизация');
  }

  const userId = requested === 'me' ? viewer.userId : requested;

  if (!mongoose.Types.ObjectId.isValid(userId)) {
    throw new ValidationError('Неверный ID');
  }

  const target = await User.findById(userId).select('privacy');
  if (!target) throw new NotFoundError('Пользователь не найден');

  // DECISION: B9/privacy — все вкладки профиля (включая рецензии и комментарии)
  // при скрытом профиле и зрителе без прав отдают 404 PROFILE_HIDDEN — так же,
  // как дневник (retro-fit B5), watchlist (B6) и «Понравившиеся» (B7).
  // Публичные эндпоинты контента (GET /api/reviews/:filmId, GET /api/comments)
  // не меняются: скрыт профиль, а не опубликованный текст.
  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  const isOwnProfile = Boolean(viewer) && String(viewer.userId) === String(target._id);
  const isAdmin = Boolean(viewer?.isAdmin);

  return {
    target,
    viewer,
    statusFilter: isOwnProfile || isAdmin ? {} : { status: 'approved' }
  };
}

/**
 * Контекст подписки: цель и зритель.
 *
 * DECISION: B-SOCIAL/follow-hidden — подписаться на скрытый профиль нельзя:
 * посторонний получает 404 PROFILE_HIDDEN, как и на другие личные разделы.
 * Проверка «уже подписан» идёт после неё, чтобы не существовало способа
 * нащупать скрытый профиль через follow.
 */
async function loadFollowTarget(req) {
  const target = await User.findById(req.params.id).select('privacy counters');
  if (!target) throw new NotFoundError('Пользователь не найден');

  const viewer = { userId: req.userId, isAdmin: Boolean(req.isAdmin) };
  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  return { target, viewer };
}

/**
 * Список подписчиков или подписок.
 *
 * DECISION: B-SOCIAL/follow-lists — отдельный роут на каждую сторону, потому
 * что у них разный индекс и разный смысл. Пагинация — utils/paging.js.
 */
async function sendFollowList(req, res, kind) {
  const target = await User.findById(req.params.id).select('privacy counters');
  if (!target) throw new NotFoundError('Пользователь не найден');

  const viewer = await resolveViewer(req);
  const isFollower = Boolean(viewer?.userId)
    && Boolean(await Follow.exists({ followerId: viewer.userId, followingId: target._id }));

  if (!canViewFollowLists(viewer, target, isFollower)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  const { page, limit, skip } = parsePaging(req.query);
  const isFollowers = kind === 'followers';
  const edgesFilter = isFollowers
    ? { followingId: target._id }
    : { followerId: target._id };
  const userField = isFollowers ? 'followerId' : 'followingId';

  const [edges, total] = await Promise.all([
    Follow.find(edgesFilter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Follow.countDocuments(edgesFilter)
  ]);

  const userIds = edges.map(edge => edge[userField]);
  const users = userIds.length
    ? await User.find({ _id: { $in: userIds } }).select('nickname avatar privacy').lean()
    : [];
  const userById = new Map(users.map(user => [String(user._id), user]));

  // «Вы подписаны» относительно текущего зрителя: без этого список выглядит
  // одинаково для всех и кнопка подписки в модалке врёт.
  let viewerFollowing = new Set();
  if (viewer?.userId && userIds.length) {
    const rows = await Follow
      .find({ followerId: viewer.userId, followingId: { $in: userIds } })
      .select('followingId')
      .lean();
    viewerFollowing = new Set(rows.map(row => String(row.followingId)));
  }

  const items = edges.map(edge => {
    const user = userById.get(String(edge[userField]));
    if (!user) return null;
    return {
      id: user._id,
      nickname: user.nickname,
      avatar: user.avatar || '',
      // Ник и аватар скрытого пользователя и так видны в рецензиях (E2).
      // Флаг нужен фронтенду, чтобы не обещать ссылку на закрытый профиль.
      isHidden: user.privacy?.hideProfile === true,
      isFollowing: viewerFollowing.has(String(user._id))
    };
  }).filter(Boolean);

  res.json({
    items,
    pagination: paginationMeta({ page, limit, total }),
    followersCount: target.counters?.followers || 0,
    followingCount: target.counters?.following || 0
  });
}

async function sendProfile(req, res, userId) {
  const user = await User.findById(userId).select('-password');
  if (!user) throw new NotFoundError('Пользователь не найден');

  const viewer = await resolveViewer(req);

  // DECISION: B-PRIVACY/A2 — при скрытом профиле посторонний видит только
  // заглушку (E2): ник и аватар. Ни counters, ни достижений, ни оценок,
  // ни дневника в ответе нет — это личные разделы. Рецензии и комментарии
  // продолжают жить там, где опубликованы (C2), но их вкладки в профиле
  // закрыты по B9/privacy.
  if (!canViewProfile(viewer, user)) {
    return res.json({ user: hiddenProfileStub(user) });
  }

  const isOwnProfile = Boolean(viewer) && String(viewer.userId) === String(user._id);
  // Аддитивное поле для кнопки «Подписаться/Вы подписаны». Для своего профиля
  // всегда false: подписка на себя запрещена.
  const isFollowing = Boolean(viewer?.userId) && !isOwnProfile
    && Boolean(await Follow.exists({ followerId: viewer.userId, followingId: user._id }));

  // DECISION: B9/1B — карточка профиля больше не отдаёт массивы ratings,
  // reviews, comments, watches, achievements. Это осознанно ломающее изменение:
  // вкладки переехали в отдельные пагинированные эндпоинты, а двойной формат
  // («массивы + вкладки») не оставляем ни на релиз, ни под feature-flag.
  // Фронт 3.9 сломается — так и задумано, чтобы обновление нельзя было забыть.
  // Достижения остаются числом + закреплённым; полный список — в /:id/achievements.
  res.json({
    user: {
      id: user._id,
      nickname: user.nickname,
      avatar: user.avatar,
      registeredAt: user.registeredAt,
      isAdmin: user.isAdmin,
      totalPoints: user.totalPoints,
      counters: user.counters || {},
      // DECISION: B-SOCIAL/profile-fields — аддитивные счётчики социального
      // графа. Дублируют counters.followers/following на верхнем уровне, чтобы
      // фронтенду не приходилось помнить, где они лежат. Для скрытого профиля
      // (заглушка выше) поля не отдаются.
      followersCount: user.counters?.followers || 0,
      followingCount: user.counters?.following || 0,
      isFollowing,
      // B5: фронт должен знать, что дневник закрыт, иначе покажет пустоту
      // вместо «дневник закрыт». Само значение не секрет — это настройка видимости.
      diaryPrivate: user.diaryPrivate === true,
      pinnedAchievement: resolvePinnedAchievement(user),
      achievementsCount: (user.achievements || []).length,
      email: isOwnProfile ? user.email : undefined,
      isExclusive: user.nickname === EXCLUSIVE_NICKNAME
    }
  });
}

async function sendAchievements(res, userId) {
  const userObjectId = new mongoose.Types.ObjectId(String(userId));
  const user = await User.findById(userId).select('achievements nickname counters totalPoints');
  if (!user) throw new NotFoundError('Пользователь не найден');

  const ratingsCount  = user.counters?.ratings || 0;
  const vibesCount    = user.counters?.vibes || 0;
  const reviewsCount  = user.counters?.reviewsApproved || 0;
  const commentsCount = user.counters?.commentsApproved || 0;

  const allPossible = await getUserAchievements(
    userObjectId,
    mongoose.connection.db,
    { ratings: ratingsCount, vibes: vibesCount },
    reviewsCount,
    commentsCount
  );

  res.json({
    nickname: user.nickname,
    earned: user.achievements || [],
    possible: allPossible,
    totalPoints: user.totalPoints || 0,
    progress: {
      ratings: ratingsCount,
      vibes: vibesCount,
      reviews: reviewsCount,
      comments: commentsCount
    }
  });
}

// GET /api/users/me/achievements — должно быть объявлено ДО /:id/achievements,
// иначе "me" попадёт в :id и не пройдёт валидацию ObjectId.
router.get('/me/achievements', authenticate, asyncHandler(async (req, res) => {
  await sendAchievements(res, req.userId);
}));

// GET /api/users/me/privacy — текущее состояние флагов.
router.get('/me/privacy', authenticate, asyncHandler(async (req, res) => {
  const user = await User.findById(req.userId).select('privacy');
  if (!user) throw new NotFoundError('Пользователь не найден');
  res.json(privacyOf(user));
}));

// PUT /api/users/me/privacy — partial update { hideProfile?, hideFromFeed? }.
// DECISION: B-PRIVACY/D1 — флаги независимы: непереданный остаётся как был.
// DECISION: B-PRIVACY/G2 — лог пишется только при фактическом изменении значения.
router.put('/me/privacy', authenticate, writeLimiter, asyncHandler(async (req, res) => {
  const user = await User.findById(req.userId).select('privacy');
  if (!user) throw new NotFoundError('Пользователь не найден');

  const current = privacyOf(user);
  const next = { ...current };

  for (const field of HIDDEN_FIELDS) {
    const value = req.body?.[field];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new ValidationError(`${field} должен быть true или false`);
    }
    next[field] = value;
  }

  const changed = HIDDEN_FIELDS.filter(field => current[field] !== next[field]);

  if (changed.length > 0) {
    const set = {};
    for (const field of changed) set[`privacy.${field}`] = next[field];
    await User.updateOne({ _id: req.userId }, { $set: set });

    await PrivacyChangeLog.insertMany(changed.map(field => ({
      userId: req.userId,
      field,
      oldValue: current[field],
      newValue: next[field],
      ip: req.ip || ''
    })));
  }

  res.json(next);
}));

// GET /api/users/me/notifications — настройки уведомлений и признак,
// привязан ли Telegram. Объявлен ДО /:id, иначе "me" попадёт в :id.
router.get('/me/notifications', authenticate, asyncHandler(async (req, res) => {
  const user = await User.findById(req.userId).select('settings telegram telegramChatId');
  if (!user) throw new NotFoundError('Пользователь не найден');

  res.json({
    ...notificationSettingsOf(user),
    // Фронтенд выключает тумблер дайджеста, если Telegram не указан: иначе
    // пользователь включает настройку, которая никогда не сработает.
    // Аккаунты, созданные через Telegram-бота, хранят chat id, а не @handle.
    telegramLinked: Boolean(String(user.telegram || '').trim() || user.telegramChatId)
  });
}));

// PUT /api/users/me/notifications — partial update { inApp?, telegram? }.
// DECISION: B-SOCIAL/settings-update — непереданное поле остаётся как было;
// меняем только фактически изменившиеся значения, чтобы не плодить запись в
// $set и не сбрасывать дефолты старых документов.
router.put('/me/notifications', authenticate, writeLimiter, asyncHandler(async (req, res) => {
  const user = await User.findById(req.userId).select('settings telegram telegramChatId');
  if (!user) throw new NotFoundError('Пользователь не найден');

  const current = notificationSettingsOf(user);
  const next = { ...current };

  for (const field of NOTIFICATION_SETTING_FIELDS) {
    const value = req.body?.[field];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new ValidationError(`${field} должен быть true или false`);
    }
    next[field] = value;
  }

  const changed = NOTIFICATION_SETTING_FIELDS.filter(field => current[field] !== next[field]);
  if (changed.length > 0) {
    const set = {};
    for (const field of changed) set[`settings.notifications.${field}`] = next[field];
    await User.updateOne({ _id: req.userId }, { $set: set });
  }

  res.json({
    ...next,
    telegramLinked: Boolean(String(user.telegram || '').trim() || user.telegramChatId)
  });
}));

// GET /api/users/me/likes — свой список «Понравившихся».
// DECISION: B7/not-gated — всегда доступен владельцу, приватность профиля его
// не гейтит: скрывается чужой взгляд, а не свой список.
// Объявлен ДО /:id/likes, иначе "me" попадёт в :id и не пройдёт валидацию ObjectId.
router.get('/me/likes', authenticate, asyncHandler(async (req, res) => {
  res.json(await listLikes(req.userId, req.query, req));
}));

// GET /api/users/me/pinned-achievement — текущее закреплённое достижение.
// Объявлено ДО /:id/..., иначе "me" попадёт в :id и не пройдёт валидацию.
router.get('/me/pinned-achievement', authenticate, asyncHandler(async (req, res) => {
  const user = await User.findById(req.userId).select('achievements pinnedAchievement');
  if (!user) throw new NotFoundError('Пользователь не найден');
  res.json({ pinnedAchievement: resolvePinnedAchievement(user) });
}));

// PUT /api/users/me/pinned-achievement — { achievement: string | null }.
// DECISION: B9/achievement-validation — строка должна ТОЧНО совпадать с одним из
// User.achievements, иначе 400 ACHIEVEMENT_NOT_EARNED: закрепить можно только
// полученное достижение. null снимает закрепление.
// Свой профиль доступен владельцу всегда, поэтому hideProfile здесь не гейтит.
router.put('/me/pinned-achievement', authenticate, writeLimiter, asyncHandler(async (req, res) => {
  const achievement = req.body?.achievement;

  if (achievement !== null && (typeof achievement !== 'string' || !achievement.trim())) {
    throw new ValidationError('achievement должен быть непустой строкой или null');
  }

  const user = await User.findById(req.userId).select('achievements');
  if (!user) throw new NotFoundError('Пользователь не найден');

  if (achievement !== null && !(user.achievements || []).includes(achievement)) {
    throw new AppError('ACHIEVEMENT_NOT_EARNED', 'Достижение не получено', 400);
  }

  await User.updateOne({ _id: req.userId }, { $set: { pinnedAchievement: achievement } });
  res.json({ pinnedAchievement: achievement });
}));

// GET /api/users/nickname/:nickname — поиск профиля по никнейму (страница критика).
// Отдаём компактный lookup: фронтенд использует его только чтобы получить _id.
router.get('/nickname/:nickname', asyncHandler(async (req, res) => {
  const nickname = String(req.params.nickname || '').trim();
  if (!nickname) throw new NotFoundError('Пользователь не найден');

  const found = await User.findOne({ nickname }).select('_id nickname avatar privacy');
  if (!found) throw new NotFoundError('Пользователь не найден');

  const viewer = await resolveViewer(req);
  // E2: скрытый профиль отдаёт только ник и аватар — их и так видно в рецензиях.
  if (!canViewProfile(viewer, found)) return res.json(hiddenProfileStub(found));

  res.json({
    _id: found._id,
    id: found._id,
    nickname: found.nickname,
    avatar: found.avatar
  });
}));

// ─────────────────────────── ПОДПИСКИ (B-SOCIAL) ───────────────────────────
//
// DECISION: B-SOCIAL/follow-api — четыре роута: подписаться, отписаться и два
// списка. Подписка идемпотентна (upsert + E11000 считается успехом), счётчики
// двигаются только при фактической вставке/удалении ребра. Источник истины —
// Follow, счётчики в User — денормализация для карточки профиля; сверяет
// scripts/reconcile-follows.js.

// POST /api/users/:id/follow — подписаться. Повторный вызов — 200, не 409.
router.post('/:id/follow', authenticate, writeLimiter, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  if (String(req.params.id) === String(req.userId)) {
    throw new ValidationError('Нельзя подписаться на себя');
  }

  // Идемпотентность уже существующей связи важнее приватности: если человек
  // подписался до того, как профиль скрыли, повторный POST остаётся 200.
  const existing = await Follow.exists({
    followerId: req.userId,
    followingId: req.params.id
  });
  if (existing) {
    const existingTarget = await User.findById(req.params.id).select('counters.followers');
    return res.json({
      following: true,
      followersCount: existingTarget?.counters?.followers || 0
    });
  }

  const { target } = await loadFollowTarget(req);

  let inserted = false;
  try {
    const result = await Follow.updateOne(
      { followerId: req.userId, followingId: target._id },
      { $setOnInsert: { createdAt: new Date() } },
      { upsert: true }
    );
    inserted = result.upsertedCount === 1;
  } catch (error) {
    // Гонка двух одинаковых upsert: уникальный индекс уже доказал, что
    // подписка существует, — для клиента это тот же успех.
    if (error.code !== 11000) throw error;
  }

  if (inserted) {
    await incCounter(req.userId, 'following', 1);
    await incCounter(target._id, 'followers', 1);
    await createNotification({
      userId: target._id,
      actorId: req.userId,
      type: 'follow',
      targetType: 'user',
      targetId: req.userId
    });
  }

  const fresh = await User.findById(target._id).select('counters.followers');
  res.json({
    following: true,
    followersCount: fresh?.counters?.followers || 0
  });
}));

// DELETE /api/users/:id/follow — отписаться. Повторный вызов — 200.
// Приватность здесь не гейтит: если человек начал скрывать профиль уже после
// подписки, подписчик должен иметь возможность уйти, а не застрять в 404.
router.delete('/:id/follow', authenticate, writeLimiter, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const target = await User.findById(req.params.id).select('privacy counters');
  if (!target) throw new NotFoundError('Пользователь не найден');

  if (String(target._id) === String(req.userId)) {
    throw new ValidationError('Нельзя отписаться от себя');
  }

  const removed = await Follow.findOneAndDelete({
    followerId: req.userId,
    followingId: target._id
  });

  if (removed) {
    await incCounter(req.userId, 'following', -1);
    await incCounter(target._id, 'followers', -1);
  }

  const fresh = await User.findById(target._id).select('counters.followers');
  res.json({
    following: false,
    followersCount: fresh?.counters?.followers || 0
  });
}));

// GET /api/users/:id/followers — кто подписан на пользователя.
router.get('/:id/followers', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;
  await sendFollowList(req, res, 'followers');
}));

// GET /api/users/:id/following — на кого подписан пользователь.
router.get('/:id/following', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;
  await sendFollowList(req, res, 'following');
}));

// GET /api/users/:id/watches — публичный дневник пользователя (алиас B5-роута
// GET /api/watches/user/:userId, см. DECISION B-PRIVACY/alias).
// DECISION: B-PRIVACY/retro-fit — дневник относится к личным разделам (A2),
// поэтому при скрытом профиле без прав отдаём 404, а не заглушку.
router.get('/:id/watches', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const target = await User.findById(req.params.id).select('privacy diaryPrivate');
  if (!target) throw new NotFoundError('Пользователь не найден');

  const viewer = await resolveViewer(req);
  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  const result = await listDiary(target._id, req.query, req);
  res.json({ ...result, private: target.diaryPrivate === true });
}));

// GET /api/users/:id/watchlist — публичный список «хочу посмотреть».
// DECISION: B6/4=404 — при скрытом профиле и зрителе без прав 404, как у дневника
// (B-PRIVACY/retro-fit), а не заглушка: watchlist — личный раздел (A2), а 404 —
// язык личных разделов; страница профиля при этом отдаёт заглушку.
// Проверка — через canViewProfile из utils/privacy.js, без дублирования логики.
router.get('/:id/watchlist', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const target = await User.findById(req.params.id).select('privacy');
  if (!target) throw new NotFoundError('Пользователь не найден');

  const viewer = await resolveViewer(req);
  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  res.json(await listWatchlist(target._id, req.query, req));
}));

// GET /api/users/:id/likes — публичный список «Понравившихся».
// DECISION: B7/6=404 — при скрытом профиле и зрителе без прав 404, как дневник
// (B-PRIVACY/retro-fit) и watchlist (B6/4=404): «Понравившиеся» — личный раздел.
// Проверка через canViewProfile, без копии логики; ветка «друзья» появится там же.
router.get('/:id/likes', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const target = await User.findById(req.params.id).select('privacy');
  if (!target) throw new NotFoundError('Пользователь не найден');

  const viewer = await resolveViewer(req);
  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  res.json(await listLikes(target._id, req.query, req));
}));

// ─────────────────────────── ЛЮБИМЫЕ ФИЛЬМЫ ───────────────────────────
//
// 5 слотов в карточке профиля. GET публичный (как остальные разделы профиля —
// с учётом canViewProfile), PUT — только владелец или админ. Перестановка и
// замена слота идут одним PUT со всем массивом из 5 элементов.

// GET /api/users/:id/favorites (и /me/favorites)
router.get('/:id/favorites', asyncHandler(async (req, res) => {
  const viewer = await resolveViewer(req);
  const { target, userId: targetId } = await loadFavoritesContext(req, viewer);

  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  const isOwnProfile = Boolean(viewer?.userId) && String(viewer.userId) === String(targetId);
  res.json({
    ...(await loadFavorites(targetId, req)),
    canEdit: isOwnProfile || Boolean(viewer?.isAdmin)
  });
}));

// PUT /api/users/:id/favorites — { slots: [filmId|null, ...ровно 5] }.
router.put('/:id/favorites', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  const viewer = { userId: req.userId, isAdmin: Boolean(req.isAdmin) };
  const { target, userId: targetId } = await loadFavoritesContext(req, viewer);

  const isOwnProfile = String(req.userId) === String(targetId);
  if (!isOwnProfile && !req.isAdmin) {
    throw new ForbiddenError('Менять любимые фильмы может только владелец профиля или админ');
  }

  const slots = parseFavoriteSlots(req.body);
  await saveFavorites(targetId, slots);

  res.json({
    ...(await loadFavorites(targetId, req)),
    canEdit: true
  });
}));

// ─────────────────────────── ВКЛАДКИ ПРОФИЛЯ (B9) ───────────────────────────
//
// Один роут на вкладку: `:id` — ObjectId или `me` (DECISION B9/7A). Специфичные
// /me/* объявлены выше, а здесь `me` обрабатывает loadTabContext, поэтому
// отдельные /me/ratings, /me/reviews, /me/comments не нужны.
//
// DECISION: B9/1B — массивы из GET /api/users/:id удалены, вкладки живут только
// здесь. Формат — { items, pagination }, пагинация — utils/paging.js.
// DECISION: B9/2B+4A — /ratings отдаёт всё (vibe + full) с completeness;
// counters.ratings (только full) намеренно не равен pagination.total.

// GET /api/users/:id/ratings
// ?sort=new|old|high|low (по умолчанию new — B9/3A). См. listRatings.
router.get('/:id/ratings', asyncHandler(async (req, res) => {
  const { target } = await loadTabContext(req);
  res.json(await listRatings(target._id, req.query, req));
}));

// GET /api/users/:id/reviews — status = approved для чужих, всё для владельца/админа.
router.get('/:id/reviews', asyncHandler(async (req, res) => {
  const { target, statusFilter } = await loadTabContext(req);
  res.json(await listReviews(target._id, req.query, statusFilter, req));
}));

// GET /api/users/:id/comments — оба targetType (film/review), targetType в каждом.
router.get('/:id/comments', asyncHandler(async (req, res) => {
  const { target, statusFilter } = await loadTabContext(req);
  res.json(await listComments(target._id, req.query, statusFilter, req));
}));

// GET /api/users/:id/achievements
// Должен быть объявлен до /:id только для читаемости: Express 5 сопоставляет
// путь целиком, и /:id не перехватывает /:id/achievements. Но порядок
// «специфичные раньше общего» соблюдаем сознательно.
router.get('/:id/achievements', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const target = await User.findById(req.params.id).select('privacy');
  if (!target) throw new NotFoundError('Пользователь не найден');

  const viewer = await resolveViewer(req);
  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  await sendAchievements(res, req.params.id);
}));

// GET /api/users/:id — карточка профиля (B9: только user + counters +
// pinnedAchievement + achievementsCount; массивы удалены по 1B).
router.get('/:id', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;
  await sendProfile(req, res, req.params.id);
}));

module.exports = router;

const express = require('express');
const mongoose = require('mongoose');
const Notification = require('../models/Notification');
const User = require('../models/User');
const Film = require('../models/Film');
const { authenticate } = require('../middleware/auth');
const { writeLimiter } = require('../middleware/security');
const { parsePaging, paginationMeta } = require('../utils/paging');
const asyncHandler = require('../utils/asyncHandler');
const { ValidationError } = require('../utils/errors');

const router = express.Router();

// Все уведомления личные: гость получает 401 на любом роуте.
router.use(authenticate);

const MAX_READ_IDS = 100;

function parseUnread(raw) {
  if (raw === undefined || raw === '') return false;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new ValidationError('unread должен быть 1 или 0');
}

function plural(count, forms) {
  const last = count % 10;
  const lastTwo = count % 100;
  if (last === 1 && lastTwo !== 11) return forms[0];
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return forms[1];
  return forms[2];
}

/**
 * Текст уведомления.
 *
 * DECISION: B-SOCIAL/privacy-text — текст не содержит ника актёра. Ник
 * приходит отдельным полем и обнуляется для скрытого профиля, поэтому ник
 * скрытого пользователя не может утечь даже в сформированную сервером строку.
 */
function notificationMessage(notification) {
  const count = notification.count || 1;

  switch (notification.type) {
    case 'like_review':
      return count > 1
        ? `Вашу рецензию оценили ${count} раз`
        : 'Новый лайк вашей рецензии';
    case 'like_comment':
      return count > 1
        ? `Ваш комментарий оценили ${count} раз`
        : 'Новый лайк вашего комментария';
    case 'like_rating':
      return count > 1
        ? `Вашу оценку отметили ${count} раз`
        : 'Новая отметка вашей оценки';
    case 'comment':
      return 'Новый комментарий к вашей рецензии';
    case 'reply':
      return 'Новый ответ на ваш комментарий';
    case 'follow':
      return 'Новая подписка на ваш профиль';
    case 'achievement': {
      const earned = notification.payload?.achievements;
      if (Array.isArray(earned) && earned.length > 0) {
        const preview = earned.slice(0, 2).join(', ');
        const rest = earned.length > 2 ? ` и ещё ${earned.length - 2}` : '';
        return `Новое достижение: ${preview}${rest}`;
      }
      return 'Новое достижение';
    }
    case 'moderation':
      if (notification.payload?.status === 'rejected') {
        return 'Ваша рецензия отклонена модератором';
      }
      return 'Ваша рецензия одобрена';
    default:
      return 'Новое уведомление';
  }
}

/**
 * Ссылка, к которой ведёт уведомление.
 *
 * DECISION: B-SOCIAL/href — ссылка на скрытого актёра не выдаётся: профиль
 * скрыт, и вести пользователя в заглушку хуже, чем не вести никуда.
 */
function notificationHref(notification, actorVisible) {
  if (notification.type === 'achievement') return '/profile?tab=achievements';
  if (notification.type === 'moderation') return '/profile?tab=reviews';
  if (notification.type === 'follow') {
    return actorVisible && notification.actorId
      ? `/user/${notification.actorId}`
      : null;
  }
  if (notification.filmId) {
    const base = `/film/${notification.filmId}`;
    // Рецензии в разделе ReviewsSection имеют якорь id=<reviewId>.
    if (notification.targetType === 'review' && notification.targetId) {
      return `${base}#${notification.targetId}`;
    }
    return base;
  }
  return null;
}

// GET /api/notifications?unread=1&page=&limit=
router.get('/', asyncHandler(async (req, res) => {
  const unread = parseUnread(req.query.unread);
  const { page, limit, skip } = parsePaging(req.query);

  const filter = { userId: req.userId };
  if (unread) filter.readAt = null;

  const [notifications, total, unreadCount] = await Promise.all([
    Notification.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Notification.countDocuments(filter),
    Notification.countDocuments({ userId: req.userId, readAt: null })
  ]);

  const actorIds = [...new Set(notifications.map(n => n.actorId).filter(Boolean).map(String))];
  const filmIds = [...new Set(notifications.map(n => n.filmId).filter(Boolean).map(String))];

  const [actors, films] = await Promise.all([
    actorIds.length
      ? User.find({ _id: { $in: actorIds } }).select('nickname privacy').lean()
      : [],
    filmIds.length
      ? Film.find({ _id: { $in: filmIds } }).select('title year').lean()
      : []
  ]);

  const actorById = new Map(actors.map(actor => [String(actor._id), actor]));
  const filmById = new Map(films.map(film => [String(film._id), film]));

  const items = notifications.map(notification => {
    const actorDoc = notification.actorId
      ? actorById.get(String(notification.actorId))
      : null;
    const actorVisible = Boolean(actorDoc) && actorDoc.privacy?.hideProfile !== true;

    return {
      id: notification._id,
      type: notification.type,
      count: notification.count || 1,
      readAt: notification.readAt || null,
      createdAt: notification.createdAt,
      targetType: notification.targetType || null,
      targetId: notification.targetId || null,
      // Ник скрытого пользователя не отдаётся вовсе: фронт покажет «Участник»
      // нейтрально, а не чужое имя.
      actor: actorVisible
        ? { id: actorDoc._id, nickname: actorDoc.nickname }
        : null,
      film: notification.filmId && filmById.has(String(notification.filmId))
        ? {
            id: filmById.get(String(notification.filmId))._id,
            title: filmById.get(String(notification.filmId)).title
          }
        : null,
      message: notificationMessage(notification),
      href: notificationHref(notification, actorVisible),
      payload: notification.payload || {}
    };
  });

  res.json({
    items,
    pagination: paginationMeta({ page, limit, total }),
    unreadCount
  });
}));

// GET /api/notifications/count — только число непрочитанных.
router.get('/count', asyncHandler(async (req, res) => {
  const unread = await Notification.countDocuments({
    userId: req.userId,
    readAt: null
  });
  res.json({ unread });
}));

// POST /api/notifications/read — { ids: [...] } или { all: true }.
router.post('/read', writeLimiter, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const now = new Date();

  if (body.all === true) {
    const result = await Notification.updateMany(
      { userId: req.userId, readAt: null },
      { $set: { readAt: now } }
    );

    const unread = await Notification.countDocuments({ userId: req.userId, readAt: null });
    return res.json({ updated: result.modifiedCount || 0, unread });
  }

  if (!Array.isArray(body.ids)) {
    throw new ValidationError('Передайте ids (массив) или all: true');
  }
  if (body.ids.length === 0) {
    throw new ValidationError('Список ids пуст');
  }
  if (body.ids.length > MAX_READ_IDS) {
    throw new ValidationError(`За один раз можно отметить не больше ${MAX_READ_IDS} уведомлений`);
  }
  if (!body.ids.every(id => mongoose.Types.ObjectId.isValid(String(id)))) {
    throw new ValidationError('ids должны быть идентификаторами уведомлений');
  }

  const ids = body.ids.map(id => new mongoose.Types.ObjectId(String(id)));
  const result = await Notification.updateMany(
    { _id: { $in: ids }, userId: req.userId, readAt: null },
    { $set: { readAt: now } }
  );

  const unread = await Notification.countDocuments({ userId: req.userId, readAt: null });
  return res.json({ updated: result.modifiedCount || 0, unread });
}));

module.exports = router;

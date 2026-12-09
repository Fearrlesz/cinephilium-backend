'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { authenticate } = require('../middleware/auth');
const { writeLimiter } = require('../middleware/security');
const asyncHandler = require('../utils/asyncHandler');
const { ValidationError, NotFoundError } = require('../utils/errors');
const config = require('../config/recommendations');
const recommendations = require('../services/recommendations');

const router = express.Router();

/**
 * Общий разбор ?limit= для рекомендаций. Потолок берётся из секции конфига:
 * у гостевой подборки и у персональной выдачи он разный.
 * @param {any} rawLimit
 * @param {{ maxLimit: number }} section
 * @returns {number|undefined}
 */
function parseLimit(rawLimit, section) {
  if (rawLimit === undefined) return undefined;
  const limit = Number.parseInt(rawLimit, 10);
  if (!Number.isFinite(limit) || limit < 1) {
    throw new ValidationError('limit должен быть целым положительным числом');
  }
  return Math.min(limit, section.maxLimit);
}

// PUBLIC: гостевая подборка. Авторизация не нужна и не проверяется — в ответе
// нет ни одного пользовательского поля, только агрегаты фильмов.
router.get(
  '/guest',
  asyncHandler(async (req, res) => {
    const result = await recommendations.getGuestRecommendations({
      limit: parseLimit(req.query.limit, config.guest),
      req,
    });
    // Одинаковый ответ для всех: 10 минут публичного кэша (столько же живёт
    // внутрипроцессный кэш сервиса).
    res.set('Cache-Control', 'public, max-age=600');
    return res.json(result);
  })
);

// PRIVATE: «Карта вкуса». Заголовок ставится до authenticate, чтобы no-store
// был и на 401/500: персональный роут не должен попадать в публичный кэш ни
// при каком статусе.
router.get(
  '/profile-summary',
  (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  },
  authenticate,
  asyncHandler(async (req, res) => {
    const { cached, ...summary } = await recommendations.getTasteMap(req.userId);
    return res.json(summary);
  })
);

// Всё, что ниже, — личное: без токена не существует.
router.use(authenticate);

const CHANNELS = ['personal', 'explore', 'all'];

/**
 * GET /api/recommendations?limit=&channel=
 * Список рекомендаций с прогнозами и честными объяснениями.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const limit = parseLimit(req.query.limit, config.output);

    const channel = req.query.channel === undefined ? 'personal' : String(req.query.channel);
    if (!CHANNELS.includes(channel)) {
      throw new ValidationError(`channel должен быть одним из: ${CHANNELS.join(', ')}`);
    }

    const result = await recommendations.getRecommendations(req.userId, { limit, channel });
    res.set('Cache-Control', 'no-store');
    return res.json(result);
  })
);

/**
 * GET /api/recommendations/feedback
 * Активные реакции пользователя — для кнопки «вернуть».
 */
router.get(
  '/feedback',
  asyncHandler(async (req, res) => {
    const items = await recommendations.listFeedback(req.userId);
    res.set('Cache-Control', 'no-store');
    return res.json({ items });
  })
);

/**
 * GET /api/recommendations/explain/:filmId
 * Подробные вклады: соседи, сжатие к средней, веса, бусты и штрафы.
 */
router.get(
  '/explain/:filmId',
  asyncHandler(async (req, res) => {
    const { filmId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(filmId)) {
      throw new ValidationError('Некорректный идентификатор фильма');
    }
    const detail = await recommendations.explainRecommendation(req.userId, filmId);
    if (!detail) {
      throw new NotFoundError('Фильм не найден');
    }
    res.set('Cache-Control', 'no-store');
    return res.json(detail);
  })
);

/**
 * POST /api/recommendations/feedback
 * body: { filmId, action: 'dismiss' | 'not_my_taste' }
 * Идемпотентно: повторный вызов обновляет реакцию и срок.
 */
router.post(
  '/feedback',
  writeLimiter,
  asyncHandler(async (req, res) => {
    const { filmId, action } = req.body || {};
    if (!filmId || !mongoose.Types.ObjectId.isValid(String(filmId))) {
      throw new ValidationError('Некорректный filmId');
    }
    if (!config.feedback.actions.includes(action)) {
      throw new ValidationError(`action должен быть одним из: ${config.feedback.actions.join(', ')}`);
    }

    const result = await recommendations.saveFeedback(req.userId, String(filmId), action);
    return res.status(201).json(result);
  })
);

/**
 * DELETE /api/recommendations/feedback/:filmId
 * Отмена реакции («вернуть фильм»). Запись не удаляется — ставится undoneAt.
 */
router.delete(
  '/feedback/:filmId',
  writeLimiter,
  asyncHandler(async (req, res) => {
    const { filmId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(filmId)) {
      throw new ValidationError('Некорректный идентификатор фильма');
    }
    const result = await recommendations.undoFeedback(req.userId, filmId);
    return res.json(result);
  })
);

module.exports = router;

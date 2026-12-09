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

// Рекомендации — всегда личные: без авторизации их не существует.
router.use(authenticate);

const CHANNELS = ['personal', 'explore', 'all'];

/**
 * GET /api/recommendations?limit=&channel=
 * Список рекомендаций с прогнозами и честными объяснениями.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const rawLimit = req.query.limit;
    let limit;
    if (rawLimit !== undefined) {
      limit = Number.parseInt(rawLimit, 10);
      if (!Number.isFinite(limit) || limit < 1) {
        throw new ValidationError('limit должен быть целым положительным числом');
      }
      if (limit > config.output.maxLimit) limit = config.output.maxLimit;
    }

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

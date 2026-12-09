'use strict';

const express = require('express');
const mongoose = require('mongoose');
const { authenticate, isAdmin } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { ValidationError } = require('../utils/errors');
const config = require('../config/recommendations');
const recommendations = require('../services/recommendations');

const router = express.Router();

/**
 * GET /api/admin/recommendations/debug?userId=&limit=
 * Признаки, вклады, соседи и аблации. Только администратор.
 * Без userId — отлаживаем свои рекомендации.
 */
router.get(
  '/debug',
  authenticate,
  isAdmin,
  asyncHandler(async (req, res) => {
    const targetId = req.query.userId || req.userId;
    if (!mongoose.Types.ObjectId.isValid(String(targetId))) {
      throw new ValidationError('Некорректный userId');
    }
    const rawLimit = req.query.limit;
    let limit = config.debug.ablateTopN;
    if (rawLimit !== undefined) {
      limit = Number.parseInt(rawLimit, 10);
      if (!Number.isFinite(limit) || limit < 1) {
        throw new ValidationError('limit должен быть целым положительным числом');
      }
      limit = Math.min(limit, config.output.maxLimit);
    }

    const result = await recommendations.debugRecommendations(String(targetId), { limit });
    res.set('Cache-Control', 'no-store');
    return res.json(result);
  })
);

module.exports = router;

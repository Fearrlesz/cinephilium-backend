const express = require('express');

const asyncHandler = require('../utils/asyncHandler');
const { ValidationError } = require('../utils/errors');
const { authenticate } = require('../middleware/auth');
const { tmdbLimiter } = require('../middleware/security');
const { searchFilms } = require('../services/tmdb/filmPayload');

const router = express.Router();

// GET /api/tmdb/search
// DECISION: поиск только для авторизованных — он ходит во внешний TMDB и
// расходует квоту, а открытый прокси превращался в бесплатный поиск для ботов.
// DECISION: tmdbLimiter стоит ДО authenticate: неавторизованный перебор тоже
// должен упираться в лимит, а не бесплатно получать 401 и продолжать.
router.get('/search', tmdbLimiter, authenticate, asyncHandler(async (req, res) => {
  // DECISION: query может быть массивом (?query[]=a) или объектом — тогда
  // encodeURIComponent и .trim() дают мусор или 500. Проверяем тип явно.
  const rawQuery = req.query.query ?? req.body?.query;
  if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
    throw new ValidationError('Введите поисковый запрос');
  }
  const query = rawQuery.trim().slice(0, 200);

  // Ключ TMDB подставляет tmdbGet: v4-токен — заголовком Authorization:
  // Bearer, v3-ключ — параметром api_key (только в запросе к TMDB). Наружу —
  // проекция из пяти полей.
  const results = await searchFilms(query);
  res.json({ results });
}));

module.exports = router;

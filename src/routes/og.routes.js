// OG-картинки: превью ссылок в Telegram, VK и прочих мессенджерах.
//
// Картинка генерируется на сервере (satori + resvg) и кэшируется в памяти:
// мессенджеры запрашивают превью пачками и повторно, а холодный рендер — это
// десятки миллисекунд процессора, которые не хочется тратить дважды.
//
// Кэш-заголовки: год и immutable. Ключ кэша включает updatedAt фильма и его
// агрегаты, поэтому при изменении оценки меняется и URL картинки (фронтенд
// подставляет ?v= в og:image), а старые записи у мессенджеров никому не мешают.

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const { NotFoundError } = require('../utils/errors');
const Film = require('../models/Film');
const Review = require('../models/Review');
const Rating = require('../models/Rating');
const User = require('../models/User');
const { renderFilmCard } = require('../services/og/filmCard');
const { renderReviewCard } = require('../services/og/reviewCard');

const router = express.Router();

const IMMUTABLE = 'public, max-age=31536000, immutable';
const OBJECT_ID = /^[a-f0-9]{24}$/i;

/**
 * Сравнивает If-None-Match с нашим ETag. Заголовок может быть списком
 * (`"a", "b"`), а `*` совпадает с любым представлением.
 */
function etagMatches(header, etag) {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : String(header);

  return raw.split(',').some(part => {
    const value = part.trim();
    return value === '*' || value === etag || value === `W/${etag}`;
  });
}

function sendPng(req, res, result) {
  res.set({
    'Content-Type': 'image/png',
    'Cache-Control': IMMUTABLE,
    ETag: result.etag,
    // Диагностика: по этим заголовкам видно, попал ли запрос в кэш и сколько
    // заняла генерация. На контракт API не влияют.
    'X-OG-Cache': result.cached ? 'HIT' : 'MISS',
    'X-OG-Render-Ms': String(result.durationMs)
  });

  if (etagMatches(req.headers['if-none-match'], result.etag)) {
    return res.status(304).end();
  }

  res.set('Content-Length', String(result.png.length));
  return res.send(result.png);
}

function assertObjectId(id) {
  if (!OBJECT_ID.test(String(id || ''))) throw new NotFoundError('Фильм не найден');
}

// GET /api/og/film/:id.png
router.get('/film/:id.png', asyncHandler(async (req, res) => {
  assertObjectId(req.params.id);

  const film = await Film.findById(req.params.id)
    .select('title year genres runtime director posterPath poster stats.averageCombined stats.fullCount stats.updatedAt')
    .lean();

  if (!film) throw new NotFoundError('Фильм не найден');

  const result = await renderFilmCard(film);
  return sendPng(req, res, result);
}));

// GET /api/og/review/:id.png
router.get('/review/:id.png', asyncHandler(async (req, res) => {
  if (!OBJECT_ID.test(String(req.params.id || ''))) {
    throw new NotFoundError('Рецензия не найдена');
  }

  const review = await Review.findById(req.params.id)
    .select('title text status createdAt updatedAt userId filmId ratingId')
    .lean();

  // Отклонённые и ещё не прошедшие модерацию тексты наружу не отдаём: картинка
  // публичная и кэшируется на год, «убрать» её потом невозможно.
  if (!review || review.status !== 'approved') {
    throw new NotFoundError('Рецензия не найдена');
  }

  const [film, author, rating] = await Promise.all([
    Film.findById(review.filmId).select('title year').lean(),
    User.findById(review.userId).select('nickname').lean(),
    Rating.findById(review.ratingId).select('combinedScore technicalScore completeness').lean()
  ]);

  const result = await renderReviewCard({
    review,
    film,
    author,
    score: rating?.combinedScore
  });

  return sendPng(req, res, result);
}));

module.exports = router;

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
const YearReview = require('../models/YearReview');
const { renderFilmCard } = require('../services/og/filmCard');
const { renderReviewCard } = require('../services/og/reviewCard');
const { renderDuelCard } = require('../services/og/duelCard');
const { renderYearReviewCard } = require('../services/og/yearReviewCard');
const { compareRatings } = require('../utils/filmCompare');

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

// GET /api/og/duel/:filmId/:aId/:bId.png — «дуэль вкусов»: две оценки одного
// фильма на одной картинке (для превью ссылки в чате).
//
// Карточка публичная и кэшируется на год, поэтому скрытые данные на неё не
// попадают: скрытый профиль любого из участников и оценка с weight: 0
// (теневой бан) дают 404, как и отсутствие оценки или неизвестный id.
router.get('/duel/:filmId/:aId/:bId.png', asyncHandler(async (req, res) => {
  const { filmId, aId, bId } = req.params;
  if (!OBJECT_ID.test(String(filmId || '')) ||
      !OBJECT_ID.test(String(aId || '')) ||
      !OBJECT_ID.test(String(bId || '')) ||
      String(aId) === String(bId)) {
    throw new NotFoundError('Сравнение не найдено');
  }

  const [film, users, ratings] = await Promise.all([
    Film.findById(filmId).select('_id title year genres').lean(),
    User.find({ _id: { $in: [aId, bId] } }).select('_id nickname avatar privacy').lean(),
    Rating.find({ filmId, userId: { $in: [aId, bId] } })
      .select('userId completeness vibe scores technicalScore combinedScore weight')
      .lean()
  ]);

  const userA = users.find(user => String(user._id) === String(aId));
  const userB = users.find(user => String(user._id) === String(bId));
  if (!film || !userA || !userB) {
    throw new NotFoundError('Сравнение не найдено');
  }

  if (userA.privacy?.hideProfile === true || userB.privacy?.hideProfile === true) {
    throw new NotFoundError('Сравнение не найдено');
  }

  const ratingA = ratings.find(rating => String(rating.userId) === String(aId));
  const ratingB = ratings.find(rating => String(rating.userId) === String(bId));
  if (!ratingA || !ratingB || ratingA.weight === 0 || ratingB.weight === 0) {
    throw new NotFoundError('Сравнение не найдено');
  }

  const comparison = compareRatings(ratingA, ratingB);
  if (!comparison) throw new NotFoundError('Сравнение не найдено');

  const result = await renderDuelCard({
    film,
    a: { user: userA, rating: ratingA },
    b: { user: userB, rating: ratingB },
    comparison
  });
  return sendPng(req, res, result);
}));

// GET /api/og/year-review/:id.png — карточка-цитата опубликованных итогов.
// Скрытый профиль, неопубликованные итоги и неодобренные цитаты наружу не
// отдаём: картинка публичная и кэшируется на год.
router.get('/year-review/:id.png', asyncHandler(async (req, res) => {
  if (!OBJECT_ID.test(String(req.params.id || ''))) {
    throw new NotFoundError('Итоги года не найдены');
  }

  const review = await YearReview.findById(req.params.id)
    .select('_id userId year snapshot word noteQuote noteStatus noteUpdatedAt publishedAt updatedAt')
    .lean();

  if (!review || !review.publishedAt) {
    throw new NotFoundError('Итоги года не найдены');
  }

  const author = await User.findById(review.userId)
    .select('_id nickname avatar privacy')
    .lean();
  if (!author || author.privacy?.hideProfile === true) {
    throw new NotFoundError('Итоги года не найдены');
  }

  const approvedQuote = review.noteStatus === 'approved' ? (review.noteQuote || '') : '';
  const topFilm = review.snapshot?.filmOfYear?.title
    ? `Фильм года — ${review.snapshot.filmOfYear.title}`
    : '';

  const result = await renderYearReviewCard({
    review: {
      ...review,
      noteQuote: approvedQuote
    },
    author,
    fallbackLine: topFilm
  });

  return sendPng(req, res, result);
}));

module.exports = router;

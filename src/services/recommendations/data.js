'use strict';

const Rating = require('../../models/Rating');
const Film = require('../../models/Film');
const WatchlistItem = require('../../models/WatchlistItem');
const FilmLike = require('../../models/FilmLike');
const RecommendationFeedback = require('../../models/RecommendationFeedback');
const RecommendationSettings = require('../../models/RecommendationSettings');
const { isFullRating } = require('./canonical');

// Поля фильма, нужные признакам. Никаких stats.average*: они не участвуют
// в ранжировании, и это важнее, чем удобство.
const FILM_FIELDS = [
  '_id',
  'tmdbId',
  'title',
  'year',
  'genres',
  'director',
  'actors',
  'runtime',
  'originalLanguage',
  'description',
  'posterPath',
  'studios',
  'credits.tmdbPersonId',
  'credits.personId',
  'credits.name',
  'credits.originalName',
  'credits.job',
  'credits.creditType',
  'credits.order',
].join(' ');

/**
 * Оценки пользователя вместе с фильмами. Оценки без фильма (удалённый фильм)
 * отбрасываем, но считаем в счётчике.
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @returns {Promise<{ items: any[], orphaned: number }>}
 */
async function loadUserRatings(userId) {
  const ratings = await Rating.find({ userId })
    .select('filmId vibe scores blockWeights completeness technicalScore combinedScore genrePreset createdAt vibeCreatedAt weight')
    .populate({ path: 'filmId', select: FILM_FIELDS })
    .lean();

  const items = [];
  let orphaned = 0;
  for (const rating of ratings) {
    if (!rating.filmId || typeof rating.filmId !== 'object' || !rating.filmId._id) {
      orphaned += 1;
      continue;
    }
    items.push(toRatingItem(rating, rating.filmId));
  }

  return { items, orphaned };
}

/**
 * Оценки без populate: фильм подставляем из уже загруженного каталога.
 * На прод-каталоге populate — это второй сетевой round-trip и лишние ~25%
 * данных; каталог всё равно нужен целиком, поэтому грузим его один раз.
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @returns {Promise<any[]>}
 */
async function loadRatingRows(userId) {
  return Rating.find({ userId })
    .select('filmId vibe scores blockWeights completeness technicalScore combinedScore genrePreset createdAt vibeCreatedAt weight')
    .lean();
}

/**
 * Единый вид оценки независимо от способа загрузки.
 * @param {any} rating
 * @param {any} film
 * @returns {object}
 */
function toRatingItem(rating, film) {
  return {
    ratingId: String(rating._id),
    filmId: String(film._id),
    film,
    vibe: Number(rating.vibe),
    scores: rating.scores || null,
    blockWeights: rating.blockWeights || null,
    completeness: rating.completeness === 'vibe' ? 'vibe' : isFullRating(rating) ? 'full' : 'vibe',
    storedTechnicalScore: Number.isFinite(rating.technicalScore) ? rating.technicalScore : null,
    storedCombinedScore: Number.isFinite(rating.combinedScore) ? rating.combinedScore : null,
    genrePreset: rating.genrePreset || null,
    createdAt: rating.createdAt || rating.vibeCreatedAt || new Date(0),
  };
}

/**
 * Кандидаты: все фильмы каталога, которые пользователь ещё не оценил.
 * Оценённое исключаем на уровне запроса, чтобы не тащить лишнее.
 * @param {string[]} ratedFilmIds
 * @returns {Promise<any[]>}
 */
async function loadCandidates(ratedFilmIds) {
  const filter = ratedFilmIds.length > 0 ? { _id: { $nin: ratedFilmIds } } : {};
  return Film.find(filter)
    .select(FILM_FIELDS)
    .sort({ createdAt: -1 })
    .lean();
}

/**
 * Watchlist, лайки и реакции «не моё». Дневник (Watch) сознательно не читаем:
 * он почти не заполнен и не должен влиять на модель.
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {Date} now
 * @returns {Promise<{ watchlist: Map<string, Date>, likes: Map<string, number>, feedback: any[], feedbackAll: any[] }>}
 */
async function loadSignals(userId, now = new Date()) {
  const [watchlistRows, likeRows, feedbackRows] = await Promise.all([
    WatchlistItem.find({ userId }).select('filmId addedAt createdAt').lean(),
    FilmLike.find({ userId }).select('filmId weight addedAt createdAt').lean(),
    RecommendationFeedback.find({ userId }).select('filmId action featuresSnapshot modelVersion expiresAt undoneAt createdAt').lean(),
  ]);

  const watchlist = new Map();
  for (const row of watchlistRows) {
    if (!row.filmId) continue;
    watchlist.set(String(row.filmId), row.addedAt || row.createdAt || now);
  }

  const likes = new Map();
  for (const row of likeRows) {
    if (!row.filmId) continue;
    likes.set(String(row.filmId), Number.isFinite(row.weight) ? row.weight : 1);
  }

  const feedback = feedbackRows.filter((row) => {
    if (row.undoneAt) return false;
    if (row.expiresAt && new Date(row.expiresAt).getTime() <= now.getTime()) return false;
    return row.action === 'dismiss' || row.action === 'not_my_taste';
  });

  return { watchlist, likes, feedback, feedbackAll: feedbackRows };
}

/**
 * Явная весовая схема, если её зафиксировали командой/админом.
 * @returns {Promise<{ weights: Record<string, number>|null, source: string|null }>}
 */
async function loadSettings() {
  const doc = await RecommendationSettings.findOne({ key: 'global' }).lean();
  if (!doc || !doc.weights) return { weights: null, source: null };
  return { weights: doc.weights, source: doc.source || 'settings' };
}

/**
 * Весь каталог одним запросом. 332 фильма на проде — дешевле, чем отдельные
 * запросы за оценёнными и неоценёнными, и заметно быстрее по сети.
 * @returns {Promise<any[]>}
 */
async function loadAllFilms() {
  return Film.find({})
    .select(FILM_FIELDS)
    .sort({ createdAt: -1 })
    .lean();
}

/**
 * Полный контекст рекомендаций для пользователя: всё, что нужно движку,
 * одним проходом. Никаких записей в БД.
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {{ now?: Date }} [options]
 * @returns {Promise<object>}
 */
async function loadUserContext(userId, options = {}) {
  const now = options.now || new Date();

  // Каталог, оценки и сигналы грузим параллельно: фильмы не зависят от оценок,
  // а список оценённых получаем уже в памяти.
  const [ratingRows, allFilms, signals, settings] = await Promise.all([
    loadRatingRows(userId),
    loadAllFilms(),
    loadSignals(userId, now),
    loadSettings(),
  ]);

  const filmsById = new Map(allFilms.map((film) => [String(film._id), film]));
  const ratings = [];
  let orphaned = 0;
  for (const rating of ratingRows) {
    const film = rating.filmId ? filmsById.get(String(rating.filmId)) : null;
    if (!film) {
      orphaned += 1;
      continue;
    }
    ratings.push(toRatingItem(rating, film));
  }

  const ratedFilmIds = new Set(ratings.map((item) => item.filmId));
  const candidates = allFilms.filter((film) => !ratedFilmIds.has(String(film._id)));

  // Реакции «не моё»/«скрыть» относятся к конкретным фильмам: их не показываем.
  // Но их признаки нужны, чтобы считать штраф похожим фильмам, — сохраняем.
  const hiddenIds = new Set(signals.feedback.map((row) => String(row.filmId)));
  const feedbackFilms = candidates.filter((film) => hiddenIds.has(String(film._id)));
  const visibleCandidates = candidates.filter((film) => !hiddenIds.has(String(film._id)));

  const fullCount = ratings.filter((item) => item.completeness === 'full').length;

  return {
    userId: String(userId),
    now,
    ratings,
    orphanedRatings: orphaned,
    candidates: visibleCandidates,
    feedbackFilms,
    hiddenByFeedback: candidates.length - visibleCandidates.length,
    watchlist: signals.watchlist,
    likes: signals.likes,
    feedback: signals.feedback,
    feedbackAll: signals.feedbackAll,
    settingsWeights: settings.weights,
    settingsSource: settings.source,
    counts: {
      ratings: ratings.length,
      fullRatings: fullCount,
      vibesOnly: ratings.length - fullCount,
      candidates: visibleCandidates.length,
      catalogFilms: candidates.length + ratedFilmIds.size,
      watchlist: signals.watchlist.size,
      likes: signals.likes.size,
      feedback: signals.feedback.length,
    },
  };
}

module.exports = {
  FILM_FIELDS,
  loadUserRatings,
  loadCandidates,
  loadSignals,
  loadSettings,
  loadUserContext,
};

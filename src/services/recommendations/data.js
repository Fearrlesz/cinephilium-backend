'use strict';

const Rating = require('../../models/Rating');
const Film = require('../../models/Film');
const WatchlistItem = require('../../models/WatchlistItem');
const FilmLike = require('../../models/FilmLike');
const RecommendationFeedback = require('../../models/RecommendationFeedback');
const RecommendationSettings = require('../../models/RecommendationSettings');
const { isFullRating } = require('./canonical');
const config = require('../../config/recommendations');

// Поля оценки фильма (профиль/сигналы). Здесь description ещё нужен: признаки
// оценённых фильмов — это якоря профиля, и для бедных метаданных описание
// остаётся fallback-источником токенов. Никаких stats.average*: они не
// участвуют в ранжировании, и это важнее, чем удобство.
const RATED_FILM_FIELDS = [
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

// Поля кандидата в пул персональных рекомендаций. description не тянем: на
// 2500 кандидатах это десятки килобайт на каждый запрос ради fallback-токенов,
// которые почти никогда не нужны (жанры/год/люди есть у большинства фильмов).
// Из credits берём только то, что читает extractFilmFeatures.
const CANDIDATE_FILM_FIELDS = [
  '_id',
  'tmdbId',
  'title',
  'year',
  'genres',
  'director',
  'actors',
  'runtime',
  'originalLanguage',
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

// Совместимость: index.js/скрипты просят FILM_FIELDS для точечного чтения
// фильма по id (объяснение, фидбэк) — это тот же полный набор, что и у оценок.
const FILM_FIELDS = RATED_FILM_FIELDS;

/**
 * Оценки пользователя вместе с фильмами. Оценки без фильма (удалённый фильм)
 * отбрасываем, но считаем в счётчике.
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @returns {Promise<{ items: any[], orphaned: number }>}
 */
async function loadUserRatings(userId) {
  const ratings = await Rating.find({ userId })
    .select('filmId vibe scores blockWeights completeness technicalScore combinedScore genrePreset createdAt vibeCreatedAt weight')
    .populate({ path: 'filmId', select: RATED_FILM_FIELDS })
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
 * Сырые строки оценок без populate. Оставлено для совместимости: основной путь
 * контекста теперь грузит оценки с фильмами через loadUserRatings.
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
 * Страница кандидатов одним запросом: фильтр + сортировка + limit + lean.
 * Сортировка по популярности TMDB и числу голосов сайта; _id — детерминированный
 * тай-брейкер. .lean() обязателен: Mongoose-документы на 2500 кандидатах —
 * лишняя память и время на каждый расчёт.
 * @param {object} filter
 * @param {number} limit
 * @returns {Promise<any[]>}
 */
async function findCandidatePage(filter, limit) {
  if (limit <= 0) return [];
  return Film.find(filter)
    .select(CANDIDATE_FILM_FIELDS)
    .sort({ tmdbPopularity: -1, 'stats.votesCount': -1, _id: 1 })
    .limit(limit)
    .lean();
}

/**
 * Кандидаты: ограниченный пул неоценённых фильмов.
 *
 * DECISION: не полагаемся на лексикографический порядок enum ('full' < 'lite').
 * Полные фильмы выбираем отдельным запросом, затем добираем lite: так приоритет
 * full задан явно, а не совпадением строк. Среди lite сначала идут фильмы с
 * свидетельством TMDB (tmdbVoteCount >= minTmdbVotesForLite), голосами сайта
 * или credits; остальные — только если пул ещё не заполнен.
 *
 * @param {string[]} ratedFilmIds
 * @returns {Promise<any[]>}
 */
async function loadCandidates(ratedFilmIds) {
  const poolSize = Math.max(1, Math.floor(Number(config.candidates.poolSize) || 1));
  const base = ratedFilmIds.length > 0 ? { _id: { $nin: ratedFilmIds } } : {};

  if (!config.candidates.preferFull) {
    return findCandidatePage(base, poolSize);
  }

  const full = await findCandidatePage({ ...base, detailLevel: 'full' }, poolSize);
  if (full.length >= poolSize) return full;

  const remaining = poolSize - full.length;
  const minTmdbVotes = Number(config.candidates.minTmdbVotesForLite) || 0;
  const preferredLiteFilter = {
    ...base,
    detailLevel: { $ne: 'full' },
    $or: [
      { tmdbVoteCount: { $gte: minTmdbVotes } },
      { 'stats.votesCount': { $gte: 1 } },
      { 'stats.vibesCount': { $gte: 1 } },
      { 'credits.0': { $exists: true } },
    ],
  };
  const preferredLite = await findCandidatePage(preferredLiteFilter, remaining);
  if (preferredLite.length >= remaining) return [...full, ...preferredLite];

  const seenIds = new Set([...full, ...preferredLite].map((film) => String(film._id)));
  const restFilter = {
    ...base,
    detailLevel: { $ne: 'full' },
    _id: { $nin: [...ratedFilmIds, ...seenIds] },
  };
  const rest = await findCandidatePage(restFilter, remaining - preferredLite.length);
  return [...full, ...preferredLite, ...rest];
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
 * Полный контекст рекомендаций для пользователя: всё, что нужно движку,
 * без записей в БД.
 *
 * DECISION: каталог больше не грузится целиком. Оценённые фильмы приходят
 * вместе с оценками (их обычно десятки), кандидаты — ограниченным пулом из
 * config.candidates. IDF и векторы теперь считаются по пулу, а не по всему
 * каталогу: это осознанное изменение статистики (редкость признаков внутри
 * пула, а не всего 50k), а не баг. Цена — IDF перестаёт быть глобальной;
 * выигрыш — память и время запроса перестают расти линейно от каталога.
 *
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {{ now?: Date }} [options]
 * @returns {Promise<object>}
 */
async function loadUserContext(userId, options = {}) {
  const now = options.now || new Date();

  const [{ items: ratings, orphaned }, signals, settings] = await Promise.all([
    loadUserRatings(userId),
    loadSignals(userId, now),
    loadSettings(),
  ]);

  const ratedFilmIds = new Set(ratings.map((item) => item.filmId));
  const candidates = await loadCandidates([...ratedFilmIds]);
  const candidateById = new Map(candidates.map((film) => [String(film._id), film]));

  // Реакции «не моё»/«скрыть» относятся к конкретным фильмам: их не показываем.
  // Их признаки нужны для штрафа похожим, поэтому если скрытый фильм не попал
  // в ограниченный пул, дочитываем его отдельно (обычно это единицы фильмов).
  const hiddenIds = new Set(signals.feedback.map((row) => String(row.filmId)));
  const visibleCandidates = candidates.filter((film) => !hiddenIds.has(String(film._id)));
  const feedbackFilms = candidates.filter((film) => hiddenIds.has(String(film._id)));

  const missingHiddenIds = [...hiddenIds].filter(
    (id) => !candidateById.has(id) && !ratedFilmIds.has(id)
  );
  if (missingHiddenIds.length > 0) {
    const extra = await Film.find({ _id: { $in: missingHiddenIds } })
      .select(CANDIDATE_FILM_FIELDS)
      .lean();
    feedbackFilms.push(...extra);
  }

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
      // Это размер пула + оценённые, а не весь каталог: полный count не нужен
      // движку и не должен превращаться в отдельный COUNT по 50k.
      catalogFilms: candidates.length + ratedFilmIds.size,
      watchlist: signals.watchlist.size,
      likes: signals.likes.size,
      feedback: signals.feedback.length,
    },
  };
}

module.exports = {
  FILM_FIELDS,
  RATED_FILM_FIELDS,
  CANDIDATE_FILM_FIELDS,
  loadUserRatings,
  loadCandidates,
  loadSignals,
  loadSettings,
  loadUserContext,
};

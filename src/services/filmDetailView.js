// Загрузка карточки фильма вместе с состоянием зрителя.
//
// Зачем отдельный модуль: GET /api/films/:id и бандл GET /api/films/:id/page
// обязаны отдавать один и тот же объект film. Бандл не копирует запросы и не
// пересобирает поля — он вызывает эту функцию, поэтому добавленное в карточку
// поле автоматически появляется в обоих ответах.
const mongoose = require('mongoose');
const Film = require('../models/Film');
const Rating = require('../models/Rating');
const Watch = require('../models/Watch');
const WatchlistItem = require('../models/WatchlistItem');
const FilmLike = require('../models/FilmLike');
const { extractBearer } = require('../middleware/security');
const { verifyAccessToken } = require('../utils/jwt');
const { FILM_DETAIL_PROJECTION, shapeFilmDetail } = require('../utils/filmAggregates');
const { withPosterUrl } = require('../utils/poster');
const { toPublicRating } = require('../utils/ratingView');
const { NotFoundError } = require('../utils/errors');

/**
 * Состояние зрителя для кнопок страницы фильма.
 *
 * DECISION: состояние отдаётся здесь же. Раньше фронт выяснял «в watchlist ли
 * фильм» и «смотрел ли я его» отдельными проходами по /watchlist/user и
 * /watches/me страницами по 100: на большом дневнике это десятки
 * последовательных запросов и мигающая кнопка «Проверяем дневник».
 * B7: сердечко — отдельная ось, поэтому отдельный FilmLike.exists, а не из агрегатов.
 */
async function loadFilmViewerState(filmId, req) {
  const state = {
    userRating: null,
    liked: false,
    inWatchlist: false,
    watchlistItemId: null,
    watched: false
  };

  const token = extractBearer(req);
  if (!token) return state;

  try {
    const decoded = verifyAccessToken(token);
    const [rating, filmLike, watchlistItem, watch] = await Promise.all([
      Rating.findOne({ filmId, userId: decoded.userId }),
      FilmLike.exists({ filmId, userId: decoded.userId }),
      WatchlistItem.findOne({ filmId, userId: decoded.userId }).select('_id'),
      Watch.exists({ filmId, userId: decoded.userId })
    ]);

    state.userRating = rating;
    state.liked = Boolean(filmLike);
    state.inWatchlist = Boolean(watchlistItem);
    // _id нужен фронту для DELETE /api/watchlist/:id без поиска записи по страницам.
    state.watchlistItemId = watchlistItem?._id ?? null;
    state.watched = Boolean(watch);
  } catch { /* игнор: битый токен — гость */ }

  return state;
}

/**
 * Полная карточка фильма (контракт GET /api/films/:id).
 * Бросает NotFoundError, если фильма нет.
 */
async function loadFilmDetail({ filmId, req }) {
  const objectId = new mongoose.Types.ObjectId(String(filmId));

  // Все три чтения независимы: карточка фильма, состояние зрителя и число
  // просмотров идут параллельно. Раньше они были строго последовательными
  // (aggregate → viewerState → watchesCount), то есть страница платила три
  // сетевых раунд-трипа к Mongo подряд; на 0.25 vCPU и удалённой базе это
  // заметная доля latency. При отсутствии фильма лишние запросы безвредны.
  const [rows, viewerState, watchesCount] = await Promise.all([
    Film.aggregate([
      { $match: { _id: objectId } },
      { $project: FILM_DETAIL_PROJECTION }
    ]),
    loadFilmViewerState(objectId, req),
    // DECISION: B5/6 — «N просмотров» публично и считает ВСЕ записи дневника,
    // включая записи пользователей с weight: 0: дневник не гейтится и не
    // взвешивается, анти-накрутка живёт в агрегатах оценок, а сортировки по
    // просмотрам нет. Считаем отдельным запросом по индексу filmId.
    Watch.countDocuments({ filmId: objectId })
  ]);
  const [film] = rows;
  if (!film) throw new NotFoundError('Фильм не найден');

  return {
    ...withPosterUrl(shapeFilmDetail(film), req),
    watchesCount,
    // DECISION: B7/2A — likesCount публичный агрегат и считает только лайки
    // с weight > 0. Это НЕ counters.filmLikes (тот считает действия человека).
    // `|| 0` — потому что агрегат возвращает сырой документ, без Mongoose-дефолтов.
    likesCount: film.likesCount || 0,
    liked: viewerState.liked,
    // Состояние кнопок «Хочу посмотреть» / «Просмотрено» — одним запросом.
    inWatchlist: viewerState.inWatchlist,
    watchlistItemId: viewerState.watchlistItemId,
    watched: viewerState.watched,
    // C-1: своя оценка — тоже белый список, ip/weight не отдаём даже владельцу.
    userRating: viewerState.userRating ? toPublicRating(viewerState.userRating) : null
  };
}

module.exports = { loadFilmDetail, loadFilmViewerState };

'use strict';

// Гостевая подборка: что показать человеку, про которого мы не знаем ничего.
//
// Правила простые и, главное, проверяемые:
//  - только агрегированные stats фильма (никаких оценок, профилей, id);
//  - популярность, а не «средний балл на один голос»: байесовское сжатие;
//  - разнообразие через MMR: без него первые 12 карточек — это 12 драм одного
//    года, и подборка выглядит сломанной.
//
// DECISION: отдельный эндпоинт /api/recommendations/guest, а не channel=popular
// в авторизованном роуте. Причина: авторизованный роут целиком за
// router.use(authenticate), и «разрешить один канал без токена» пришлось бы
// делать исключением внутри защищённого префикса. Отдельный публичный маршрут
// читается как публичный, кэшируется CDN и не может случайно отдать личные поля.

const mongoose = require('mongoose');
const config = require('../../config/recommendations');
const Film = require('../../models/Film');
const { guestCache } = require('./cache');
const { FILM_CARD_PROJECTION, shapeFilmAggregates } = require('../../utils/filmAggregates');
const { withPosterUrl } = require('../../utils/poster');

const MIN_VOTES = 1;

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function jaccard(a, b) {
  const left = new Set((a || []).map((genre) => String(genre).toLowerCase()));
  const right = new Set((b || []).map((genre) => String(genre).toLowerCase()));
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const genre of left) {
    if (right.has(genre)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Популярность с байесовским сжатием: (avg * votes + prior) / (votes + prior).
 * Один голос «10» не должен обгонять фильм с сотней голосов «8».
 * @param {number} votes
 * @param {number} average
 * @returns {number}
 */
function bayesianPopularity(votes, average) {
  const priorVotes = config.guest.priorVotes;
  const priorMean = config.guest.priorMean;
  const safeVotes = Number.isFinite(votes) ? votes : 0;
  const safeAverage = Number.isFinite(average) ? average : 0;
  const score = (safeAverage * safeVotes + priorMean * priorVotes) / (safeVotes + priorVotes);
  return round(score / 10);
}

/**
 * MMR: жадно выбираем максимум lambda * популярность - (1 - lambda) * максимальное
 * жанровое пересечение с уже выбранными. Плюс отдельный штраф за перебор жанра:
 * MMR сам по себе разрешает «ещё одну драму», если она заметно популярнее.
 * @param {Array<{genres: string[], popularity: number}>} pool
 * @param {number} limit
 * @returns {Array<object>}
 */
function selectDiverse(pool, limit) {
  const picked = [];
  const pickedGenres = [];
  const genreUse = new Map();
  const lambda = config.guest.mmrLambda;
  const used = new Set();

  while (picked.length < limit) {
    let bestIndex = -1;
    let bestValue = -Infinity;

    for (let index = 0; index < pool.length; index += 1) {
      if (used.has(index)) continue;
      const candidate = pool[index];
      const genres = candidate.genres || [];

      let maxOverlap = 0;
      for (const chosen of pickedGenres) {
        maxOverlap = Math.max(maxOverlap, jaccard(genres, chosen));
      }

      let value = lambda * candidate.popularity + (1 - lambda) * (1 - maxOverlap);
      for (const genre of genres) {
        const use = genreUse.get(String(genre).toLowerCase()) || 0;
        if (use >= config.guest.maxPerGenre) value -= 0.05 * (use - config.guest.maxPerGenre + 1);
      }

      if (value > bestValue) {
        bestValue = value;
        bestIndex = index;
      }
    }

    if (bestIndex < 0) break;
    used.add(bestIndex);
    const chosen = pool[bestIndex];
    picked.push(chosen);
    pickedGenres.push(chosen.genres || []);
    for (const genre of chosen.genres || []) {
      const key = String(genre).toLowerCase();
      genreUse.set(key, (genreUse.get(key) || 0) + 1);
    }
  }

  return picked;
}

/**
 * Причины для гостя: только то, что видно из агрегатов. Ни «вам понравится»,
 * ни ссылок на чужие оценки.
 * @param {any} film
 * @returns {string[]}
 */
function guestReasons(film) {
  const reasons = [];
  const votes = Number.isFinite(film.votesCount) ? film.votesCount : 0;
  reasons.push(votes >= config.guest.priorVotes ? 'много оценок сообщества' : 'высокая оценка сообщества');
  const genre = (film.genres || [])[0];
  if (genre) reasons.push(`жанр: ${String(genre).toLowerCase()}`);
  return reasons;
}

function countOf(value) {
  return Number.isFinite(value) ? value : 0;
}

function likesOf(value) {
  return Number.isFinite(value) ? value : -Infinity;
}

/**
 * Сравнение элементов пула в порядке v1 (poolVotes desc, likesCount desc).
 * _id — только детерминированный tie-break равных ключей, чтобы результат не
 * зависел от порядка обхода курсора.
 * @param {any} left
 * @param {any} right
 * @returns {number}
 */
function comparePool(left, right) {
  if (left.poolVotes !== right.poolVotes) return left.poolVotes > right.poolVotes ? -1 : 1;
  const leftLikes = likesOf(left.likesCount);
  const rightLikes = likesOf(right.likesCount);
  if (leftLikes !== rightLikes) return leftLikes > rightLikes ? -1 : 1;
  const leftId = String(left._id);
  const rightId = String(right._id);
  if (leftId === rightId) return 0;
  return leftId < rightId ? -1 : 1;
}

/**
 * Держит top-K в отсортированном по comparePool массиве. K = poolSize * 4
 * (240), поэтому бинарный поиск и splice дешевле кучи и проще читаются.
 * @param {Array<any>} top
 * @param {any} entry
 * @param {number} limit
 */
function insertTopK(top, entry, limit) {
  let low = 0;
  let high = top.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (comparePool(entry, top[mid]) < 0) high = mid;
    else low = mid + 1;
  }
  if (low >= limit) return;
  top.splice(low, 0, entry);
  if (top.length > limit) top.pop();
}

/**
 * Пул кандидатов: только фильмы, у которых есть хоть один голос или вайб.
 *
 * DECISION: раньше $sort по вычисленному poolVotes шёл blocking-sort-ом по
 * всему каталогу (collscan + сортировка 50k документов в Mongo ≈ 0.9 с).
 * Теперь читаем курсор в порядке stats.votesCount desc по индексу
 * {stats.votesCount:-1} и держим top-K (poolSize*4) по poolVotes = votesCount +
 * vibesCount. Максимальный vibesCount берём из индекса {stats.vibesCount:-1}.
 * Как только votesCount + maxVibesCount < худшего poolVotes в top-K, остальные
 * документы (votesCount не больше текущего) тем более не попадут в top-K —
 * курсор закрывается. Это точный top-K по тем же ключам, что и раньше, а не
 * аппроксимация: ранжирование и состав пула не меняются.
 *
 * Если индексов ещё нет (миграция 013 не применена), запрос корректен, но
 * Mongo сортирует весь каталог; скорость даёт именно индекс + ранний выход.
 * @returns {Promise<Array<any>>}
 */
async function loadPool() {
  const limit = config.guest.poolSize * 4;
  const maxVibesDoc = await Film.collection.findOne(
    {},
    {
      sort: { 'stats.vibesCount': -1 },
      projection: { 'stats.vibesCount': 1 },
    }
  );
  const maxVibes = Math.max(0, countOf(maxVibesDoc?.stats?.vibesCount));

  const cursor = Film.collection.find(
    {
      $or: [
        { 'stats.votesCount': { $gte: MIN_VOTES } },
        { 'stats.vibesCount': { $gte: MIN_VOTES } },
      ],
    },
    {
      projection: {
        _id: 1,
        genres: 1,
        likesCount: 1,
        'stats.votesCount': 1,
        'stats.vibesCount': 1,
        'stats.averageCombined': 1,
        'stats.averageVibe': 1,
      },
      sort: { 'stats.votesCount': -1 },
      batchSize: 512,
      allowDiskUse: true,
    }
  );

  const top = [];
  try {
    for await (const doc of cursor) {
      const votes = countOf(doc.stats?.votesCount);
      if (top.length === limit && votes + maxVibes < top[top.length - 1].poolVotes) {
        break;
      }
      const vibes = countOf(doc.stats?.vibesCount);
      insertTopK(top, {
        _id: doc._id,
        genres: doc.genres,
        likesCount: doc.likesCount,
        votesCount: votes,
        averageCombined: doc.stats?.averageCombined ?? null,
        averageVibe: doc.stats?.averageVibe ?? null,
        poolVotes: votes + vibes,
      }, limit);
    }
  } finally {
    await cursor.close();
  }
  return top;
}

/**
 * Гостевая подборка.
 * @param {object} params
 * @param {number} [params.limit]
 * @param {any} [params.req]
 * @returns {Promise<{items: Array<{film: object, score: number, reasons: string[]}>, meta: object}>}
 */
async function getGuestRecommendations({ limit, req = null } = {}) {
  const cappedLimit = Math.min(
    Math.max(Number.parseInt(limit, 10) || config.guest.defaultLimit, 1),
    config.guest.maxLimit
  );
  const cacheKey = `limit:${cappedLimit}`;

  let picked = guestCache.get(cacheKey);
  const cached = Boolean(picked);
  if (!picked) {
    const pool = await loadPool();

    const scored = pool.map((film) => {
      const votes = Number.isFinite(film.poolVotes) ? film.poolVotes : 0;
      const average = Number.isFinite(film.averageCombined)
        ? film.averageCombined
        : Number.isFinite(film.averageVibe)
          ? film.averageVibe
          : 0;
      return {
        ...film,
        popularity: bayesianPopularity(votes, average),
      };
    });

    // Из пула вчетверо больше нужного выбираем MMR-ом: так в выдачу не попадают
    // 12 почти одинаковых фильмов, просто потому что они в начале сортировки.
    scored.sort((a, b) => b.popularity - a.popularity);
    const shortlist = scored.slice(0, config.guest.poolSize);
    picked = selectDiverse(shortlist, cappedLimit).map((film) => ({
      filmId: String(film._id),
      popularity: film.popularity,
      reasons: guestReasons(film),
    }));
    guestCache.set(cacheKey, picked);
  }

  // aggregate не кастует строки в ObjectId — иначе $match молча возвращает
  // пустой список и подборка выглядит «сломанной».
  const ids = picked.map((entry) => new mongoose.Types.ObjectId(entry.filmId));
  const documents = ids.length === 0
    ? []
    : await Film.aggregate([
      { $match: { _id: { $in: ids } } },
      { $project: FILM_CARD_PROJECTION },
    ]);
  const byId = new Map(documents.map((doc) => [String(doc._id), doc]));

  const items = [];
  for (const entry of picked) {
    const doc = byId.get(entry.filmId);
    if (!doc) continue;
    items.push({
      film: withPosterUrl(shapeFilmAggregates(doc), req),
      score: entry.popularity,
      reasons: entry.reasons,
    });
  }

  return {
    items,
    meta: {
      channel: 'guest',
      cached,
      catalog: picked.length,
      lowData: items.length < config.guest.defaultLimit,
      generatedAt: new Date().toISOString(),
    },
  };
}

module.exports = { getGuestRecommendations, selectDiverse, bayesianPopularity };

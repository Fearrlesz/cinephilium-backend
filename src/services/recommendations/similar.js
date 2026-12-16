'use strict';

// Item-to-item рекомендации: «Похожее» на странице фильма.
//
// Отличие от getRecommendations: там предсказание для конкретного человека
// (профиль, соседи, сжатие к средней), здесь — только сходство двух фильмов по
// признакам. Поэтому вектор фильма сравнивается с векторами каталога напрямую,
// без профиля и без персональных данных.
//
// Приватность: в расчёте участвуют только поля фильма и агрегированные stats.
// Оценки других пользователей не читаются вообще — только счётчики и средние.
//
// DECISION: снимок каталога (признаки + IDF + векторы) строится один раз и
// живёт 10 минут. IDF по всем фильмам — та самая часть, которую нельзя считать
// на каждый запрос: это O(N) документов и O(N) векторов. Кэш ответа на фильм —
// отдельный слой (1 час), потому что он зависит от запроса (limit) и от снимка.

const mongoose = require('mongoose');
const config = require('../../config/recommendations');
const Film = require('../../models/Film');
const Rating = require('../../models/Rating');
const Watch = require('../../models/Watch');
const { extractFilmFeatures, buildIdf, buildVector, cosineSimilarity, sharedAnchors, clamp } = require('./features');
const { similarCache, registerResetHook, registerInvalidator } = require('./cache');
const { NotFoundError } = require('../../utils/errors');
const { FILM_CARD_PROJECTION, shapeFilmAggregates } = require('../../utils/filmAggregates');
const { withPosterUrl } = require('../../utils/poster');

// Поля для сходства. Отдельный список, а не FILM_FIELDS: description в каталог
// векторов не тянем (на объёме это десятки мегабайт), а stats нужны для
// популярности и для отсева «пустых» фильмов.
const SIMILAR_FIELDS = [
  '_id',
  'tmdbId',
  'title',
  'year',
  'genres',
  'director',
  'actors',
  'posterPath',
  'studios',
  'detailLevel',
  'tmdbVoteCount',
  'tmdbVoteAverage',
  'tmdbPopularity',
  'credits.tmdbPersonId',
  'credits.personId',
  'credits.name',
  'credits.originalName',
  'credits.job',
  'credits.creditType',
  'credits.order',
  'stats.votesCount',
  'stats.vibesCount',
  'stats.averageCombined',
  'stats.averageVibe',
  'stats.averageTechnical',
  'likesCount',
].join(' ');

const SIMILAR_PROJECTION = Object.fromEntries(
  SIMILAR_FIELDS.split(' ').map((field) => [field, 1])
);

const POPULARITY_PRIOR_VOTES = 20;

// Общий режиссёр/сценарист/композитор/актёр — сильное свидетельство, ради
// которого фильм показывают рядом даже при скромном косинусе. Жанр к таким не
// относится: «ещё одна драма» — это ещё не «похожее».
// Битовая маска вместо Set на каждый фильм: computePool проходит по всему
// снимку и раньше создавал Set/массив видов для каждого кандидата.
const ANCHOR_KIND_BITS = Object.freeze({
  director: 1 << 0,
  writer: 1 << 1,
  composer: 1 << 2,
  actor: 1 << 3,
  genre: 1 << 4,
});
const PEOPLE_ANCHOR_BITS =
  ANCHOR_KIND_BITS.director |
  ANCHOR_KIND_BITS.writer |
  ANCHOR_KIND_BITS.composer |
  ANCHOR_KIND_BITS.actor;

const FALLBACK_REASONS = Object.freeze(['популярное в Cinephilium']);

/**
 * Разбор общих признаков: какие якоря совпали, насколько они сильные и есть ли
 * среди них «человеческие». Один якорь каждого вида даёт добавку один раз:
 * три общих актёра не должны превращаться в тройной бонус.
 * @param {object} target
 * @param {object} candidate
 * @returns {{ anchors: Array<{kind: string, label: string}>, boost: number, hasPeople: boolean, genreCount: number }}
 */
function matchProfile(target, candidate) {
  const anchors = sharedAnchors(target, candidate);
  let boost = 0;
  let mask = 0;
  let genreCount = 0;
  let hasPeople = false;
  for (const anchor of anchors) {
    const bit = ANCHOR_KIND_BITS[anchor.kind];
    if (anchor.kind === 'genre') genreCount += 1;
    if (!bit || (mask & bit)) continue;
    mask |= bit;
    boost += config.similar.anchorWeights[anchor.kind] || 0;
    if (bit & PEOPLE_ANCHOR_BITS) hasPeople = true;
  }
  return { anchors, boost, hasPeople, genreCount };
}

let snapshot = null;
let snapshotPromise = null;
// Поколение снимка: инвалидация посреди сборки не должна оставить в кэше
// устаревший результат старого промиса.
let snapshotGeneration = 0;

/**
 * Проекция карточки в той же форме, что отдаёт каталог. shapeFilmAggregates
 * ждёт уже переименованные поля (averageTechnical, votesCount...), их даёт
 * buildProjection('card').
 * @param {any} doc
 * @param {any} req
 * @returns {object}
 */
function toCard(doc, req) {
  return withPosterUrl(shapeFilmAggregates(doc), req);
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function decadeOf(year) {
  const value = Number(year);
  if (!Number.isFinite(value) || value < 1800) return null;
  return Math.floor(value / 10) * 10;
}

function totalVotes(film) {
  const stats = (film && film.stats) || {};
  return (stats.votesCount || 0) + (stats.vibesCount || 0);
}

/**
 * Популярность в [0, 1]: средняя оценка, сжатая к средней по сайту объёмом
 * голосов, плюс небольшая добавка за лайки. Один голос с оценкой 10 не должен
 * обгонять фильм с сотней голосов и оценкой 8.
 *
 * Если на сайте у фильма ещё нет голосов (stats.votesCount = 0), берём
 * fallback из метрик TMDB: средняя оценка TMDB (0..10) и популярность TMDB,
 * приведённая к 0..1 (шкала TMDB ~0..100, выше — клипим). Это только оценка
 * существования/популярности для фильмов без оценок Cinephilium, а не подмена
 * пользовательских средних.
 * @param {any} film
 * @returns {number}
 */
function popularityOf(film) {
  const stats = (film && film.stats) || {};
  const siteVotes = Number(stats.votesCount) || 0;
  if (siteVotes === 0) {
    const tmdbAverage = clamp(Number(film && film.tmdbVoteAverage) || 0, 0, 10) / 10;
    const tmdbPopularity = clamp((Number(film && film.tmdbPopularity) || 0) / 100, 0, 1);
    return clamp(tmdbAverage * 0.8 + tmdbPopularity * 0.2, 0, 1);
  }
  const votes = totalVotes(film);
  const rawAverage = Number.isFinite(stats.averageCombined)
    ? stats.averageCombined
    : Number.isFinite(stats.averageVibe)
      ? stats.averageVibe
      : 0;
  const average = clamp(rawAverage, 0, 10) / 10;
  const confidence = votes / (votes + POPULARITY_PRIOR_VOTES);
  const likes = clamp((film.likesCount || 0) / 20, 0, 1);
  return clamp(confidence * average * 0.8 + likes * 0.2, 0, 1);
}

/**
 * Причины «почему этот фильм рядом». Строки короткие и без эмодзи: они
 * уезжают в бейдж одной строкой на карточке.
 * @param {object} target признаки исходного фильма
 * @param {object} candidate признаки кандидата
 * @param {Array<{kind: string, label: string}>} anchors
 * @returns {string[]}
 */
function reasonsFor(target, candidate, anchors) {
  const reasons = [];
  const kinds = new Set((anchors || []).map((anchor) => anchor.kind));
  if (kinds.has('director')) reasons.push('тот же режиссёр');
  if (kinds.has('actor')) reasons.push('общий актёр');
  if (kinds.has('writer')) reasons.push('общий сценарист');
  if (kinds.has('composer')) reasons.push('общий композитор');

  const genre = (anchors || []).find((anchor) => anchor.kind === 'genre');
  if (genre && genre.label) reasons.push(`жанр: ${String(genre.label).toLowerCase()}`);

  const decade = decadeOf(target && target.year);
  if (decade && decade === decadeOf(candidate && candidate.year)) {
    reasons.push(`${decade}-е`);
  }

  return reasons.slice(0, config.similar.maxReasons);
}

/**
 * Снимок каталога: признаки, IDF и векторы выборки фильмов.
 *
 * DECISION: снимок ограничен snapshotMaxFilms. Сначала берём фильмы с credits
 * и голосами (stats.votesCount + tmdbVoteCount), затем добираем остальные до
 * лимита. Проекция стоит ДО сортировки: Mongo не должна тащить description и
 * media в память blocking sort. IDF считается по этой выборке, а не по всему
 * каталогу — осознанное изменение статистики ради памяти.
 * @param {number} [now]
 * @returns {Promise<{builtAt: number, films: Map<string, any>, featuresByFilmId: Map<string, any>, vectorsByFilmId: Map<string, any>, idf: Map<string, number>}>}
 */
async function buildSnapshot(now) {
  const maxFilms = Math.max(1, Math.floor(Number(config.similar.snapshotMaxFilms) || 1));

  // Сортировка нужна только когда каталог больше лимита снимка: она выбирает
  // приоритетные фильмы с credits и голосами. Если вся коллекция помещается в
  // снимок, blocking $sort по всем документам — чистая трата CPU на 0.25 vCPU.
  // estimatedDocumentCount читает метаданные коллекции и не поднимает курсор.
  const totalDocs = await Film.estimatedDocumentCount();
  const pipeline = [{ $project: SIMILAR_PROJECTION }];
  if (totalDocs > maxFilms) {
    pipeline.push(
      {
        $addFields: {
          _snapshotHasCredits: {
            $cond: [{ $gt: [{ $size: { $ifNull: ['$credits', []] } }, 0] }, 1, 0],
          },
          _snapshotVotes: {
            $add: [
              { $ifNull: ['$stats.votesCount', 0] },
              { $ifNull: ['$tmdbVoteCount', 0] },
            ],
          },
        },
      },
      {
        $sort: {
          _snapshotHasCredits: -1,
          _snapshotVotes: -1,
          tmdbPopularity: -1,
          _id: 1,
        },
      },
      { $limit: maxFilms },
      { $project: { _snapshotHasCredits: 0, _snapshotVotes: 0 } }
    );
  } else {
    pipeline.push({ $limit: maxFilms });
  }
  const films = await Film.aggregate(pipeline);

  const filmsById = new Map();
  const featuresByFilmId = new Map();
  for (const film of films) {
    const id = String(film._id);
    filmsById.set(id, film);
    const feature = extractFilmFeatures(film);
    if (feature) featuresByFilmId.set(id, feature);
  }

  const { idf } = buildIdf([...featuresByFilmId.values()]);
  const vectorsByFilmId = new Map();
  const candidates = [];
  const minVotes = config.similar.minVotes;
  const minTmdbVotes = config.similar.snapshotMinTmdbVotes;
  for (const [filmId, feature] of featuresByFilmId) {
    const vector = buildVector(feature, idf);
    vectorsByFilmId.set(filmId, vector);
    const film = filmsById.get(filmId);
    // Популярность и признаки «фильм существует» не зависят от исходного
    // фильма: считаем их один раз на снимок, а не на каждый computePool.
    const hasSiteVotes = totalVotes(film) >= minVotes;
    const hasTmdbEvidence = film.detailLevel === 'lite'
      && Number(film.tmdbVoteCount) >= minTmdbVotes;
    candidates.push({
      filmId,
      feature,
      vector,
      popularity: popularityOf(film),
      hasVotes: hasSiteVotes || hasTmdbEvidence,
    });
  }

  return {
    builtAt: now,
    films: filmsById,
    featuresByFilmId,
    vectorsByFilmId,
    idf,
    candidates,
  };
}

async function loadSnapshot(now = Date.now()) {
  if (snapshot && now - snapshot.builtAt < config.similar.catalogTtlMs) {
    return snapshot;
  }
  // Сборка снимка тяжёлая (aggregate + признаки + IDF + векторы). Без
  // coalescing холодный всплеск запросов одновременно запускал её несколько
  // раз и умножал пик CPU/памяти на 0.25 vCPU / 256 МБ.
  if (snapshotPromise) return snapshotPromise;

  const generation = snapshotGeneration;
  const promise = buildSnapshot(now)
    .then((store) => {
      if (generation === snapshotGeneration) snapshot = store;
      return store;
    })
    .finally(() => {
      if (snapshotPromise === promise) snapshotPromise = null;
    });

  snapshotPromise = promise;
  return promise;
}

/**
 * Сбросить снимок каталога. Нужен импорту фильмов и тестам; новый фильм и так
 * подхватится в течение 10 минут по TTL.
 */
function invalidateCatalogSnapshot() {
  snapshot = null;
  snapshotPromise = null;
  snapshotGeneration += 1;
}

/**
 * Сколько фильмов в текущем снимке (0, пока он не построен). Нужно для meta
 * ответа без побочного пересоздания снимка на кэшированном ответе.
 * @returns {number}
 */
function snapshotFilmCount() {
  return snapshot ? snapshot.films.size : 0;
}

// Снимок не сбрасывается точечной инвалидацией (иначе каждая оценка тянула бы
// весь каталог заново), но полный сброс обязан его ронять: тесты и админские
// «пересчитать всё» не должны наследовать каталог из прошлой жизни.
registerResetHook(() => {
  invalidateCatalogSnapshot();
  poolInFlight.clear();
  poolGeneration += 1;
});

/**
 * Отфильтровать то, что зритель уже видел: оценённые и просмотренные фильмы.
 * Только для авторизованного; гость ничего не получает в качестве исключений.
 * @param {string|null} viewerId
 * @returns {Promise<Set<string>>}
 */
async function loadExclusions(viewerId) {
  if (!viewerId) return new Set();

  const limit = config.similar.maxExclusions;
  const [ratings, watches] = await Promise.all([
    Rating.find({ userId: viewerId }).select('filmId').limit(limit).lean(),
    Watch.find({ userId: viewerId }).select('filmId').limit(limit).lean(),
  ]);

  const excluded = new Set();
  for (const row of ratings) {
    if (row.filmId) excluded.add(String(row.filmId));
  }
  for (const row of watches) {
    if (row.filmId) excluded.add(String(row.filmId));
  }
  return excluded;
}

const poolInFlight = new Map();
// Поколение пула: точечная инвалидация после оценки не должна дать старому
// промису записать устаревший пул в кэш уже после сброса.
let poolGeneration = 0;

registerInvalidator('similarPool', ({ filmId }) => {
  poolGeneration += 1;
  if (filmId) poolInFlight.delete(String(filmId));
  else poolInFlight.clear();
});

/**
 * Посчитать пул соседей для фильма с coalescing одинаковых холодных запросов.
 * Ключ кэша — только filmId: исключения зрителя применяются на выдаче, иначе
 * кэш пришлось бы дробить по каждому пользователю.
 * @param {any} filmId
 * @returns {Promise<Array<object>>}
 */
function computePool(filmId) {
  const key = String(filmId);
  const existing = poolInFlight.get(key);
  if (existing) return existing;

  const promise = computePoolUncached(key).finally(() => {
    if (poolInFlight.get(key) === promise) poolInFlight.delete(key);
  });
  poolInFlight.set(key, promise);
  return promise;
}

async function computePoolUncached(targetKey) {
  // Если снимок уже есть и фильм в нём, берём исходный фильм оттуда — без
  // лишнего похода в Mongo. Иначе (холодный снимок / фильм вне лимита)
  // читаем документ напрямую, как раньше.
  const current = snapshot && Date.now() - snapshot.builtAt < config.similar.catalogTtlMs
    ? snapshot
    : null;
  let target = current ? current.films.get(targetKey) : null;
  if (!target) {
    target = await Film.findById(targetKey).select(SIMILAR_FIELDS).lean();
    if (!target) throw new NotFoundError('Фильм не найден');
  }

  const targetFeature = extractFilmFeatures(target);
  if (!targetFeature) throw new NotFoundError('Фильм не найден');

  const store = await loadSnapshot();
  const targetVector = buildVector(targetFeature, store.idf);
  const weight = config.similar.popularityWeight;
  const scoredPool = config.similar.scoredPool;

  const similar = [];
  const popular = [];

  for (const candidate of store.candidates) {
    if (candidate.filmId === targetKey) continue;

    const similarity = cosineSimilarity(targetVector, candidate.vector);
    const match = matchProfile(targetFeature, candidate.feature);
    const popularity = candidate.popularity;

    // Слабый сосед — тот, у кого нет ни одного общего человека и меньше двух
    // общих жанров. Общая драма без людей — это заполнитель, а не сосед.
    const isWeak = !match.hasPeople && match.genreCount < 2;
    const threshold = match.hasPeople
      ? config.similar.minSimilarity * 0.6
      : isWeak
        ? config.similar.genreOnlyMinSimilarity
        : config.similar.minSimilarity;
    // Даже пройдя порог, слабый сосед не должен обгонять точное совпадение.
    const effective = isWeak ? similarity * config.similar.genreOnlyDamping : similarity;
    const score = clamp((effective + match.boost) * (1 - weight) + popularity * weight, 0, 1);

    if (candidate.hasVotes && similarity >= threshold) {
      // Строки причин строим только для финального пула после сортировки:
      // раньше reasonsFor вызывался для каждого похожего кандидата.
      similar.push({
        filmId: candidate.filmId,
        score: round3(score),
        similarity: round3(similarity),
        _feature: candidate.feature,
        _anchors: match.anchors,
      });
    } else {
      // Ни голосов, ни достаточной близости: фильм не рекомендация «похожего»,
      // но им можно добрать выдачу, честно назвав источник.
      popular.push({
        filmId: candidate.filmId,
        score: round3(popularity),
        similarity: round3(similarity),
      });
    }
  }

  similar.sort((a, b) => b.score - a.score || b.similarity - a.similarity);

  const pool = [];
  for (const entry of similar.slice(0, scoredPool)) {
    pool.push({
      filmId: entry.filmId,
      score: entry.score,
      similarity: entry.similarity,
      reasons: reasonsFor(targetFeature, entry._feature, entry._anchors),
    });
  }

  if (pool.length < scoredPool) {
    popular.sort((a, b) => b.score - a.score);
    for (const entry of popular.slice(0, scoredPool - pool.length)) {
      pool.push({
        filmId: entry.filmId,
        score: entry.score,
        similarity: entry.similarity,
        reasons: [...FALLBACK_REASONS],
      });
    }
  }

  return pool;
}

/**
 * Гидратация пула в карточки. Отдельный запрос, потому что кэш хранит только
 * id/score/причины: постеры и счётчики не должны застревать на час.
 * @param {Array<object>} entries
 * @param {any} req
 * @returns {Promise<Array<{film: object, score: number, reasons: string[]}>>}
 */
async function hydrate(entries, req) {
  if (entries.length === 0) return [];

  const ids = entries.map((entry) => new mongoose.Types.ObjectId(entry.filmId));
  // FILM_CARD_PROJECTION — это $project-проекция (stats.* → плоские имена),
  // поэтому карточки собираем агрегацией, а не find().select().
  const docs = await Film.aggregate([
    { $match: { _id: { $in: ids } } },
    { $project: FILM_CARD_PROJECTION },
  ]);
  const byId = new Map(docs.map((doc) => [String(doc._id), doc]));

  const items = [];
  for (const entry of entries) {
    const doc = byId.get(entry.filmId);
    if (!doc) continue;
    items.push({
      film: toCard(doc, req),
      score: entry.score,
      reasons: entry.reasons,
    });
  }
  return items;
}

/**
 * «Похожее» на фильм.
 *
 * @param {object} params
 * @param {string} params.filmId
 * @param {number} [params.limit]
 * @param {string|null} [params.viewerId] зритель: его оценки/просмотры вычитаются
 * @param {any} [params.req] нужен только для абсолютных URL постеров
 * @returns {Promise<{items: Array<object>, meta: object}>}
 */
async function findSimilarFilms({ filmId, limit, viewerId = null, req = null }) {
  const cappedLimit = Math.min(
    Math.max(Number.parseInt(limit, 10) || config.similar.defaultLimit, 1),
    config.similar.maxLimit
  );
  const key = String(filmId);

  let pool = similarCache.get(key);
  const cached = Boolean(pool);
  let exclusions;
  if (!pool) {
    const generation = poolGeneration;
    // Исключения зрителя не зависят от пула: тянем их параллельно с расчётом.
    [pool, exclusions] = await Promise.all([computePool(key), loadExclusions(viewerId)]);
    if (generation === poolGeneration) similarCache.set(key, pool);
  } else {
    exclusions = await loadExclusions(viewerId);
  }
  const selected = pool
    .filter((entry) => entry.filmId !== key && !exclusions.has(entry.filmId))
    .slice(0, cappedLimit);

  const items = await hydrate(selected, req);

  return {
    items,
    meta: {
      cached,
      candidates: pool.length,
      snapshotFilms: snapshotFilmCount(),
      excluded: exclusions.size,
      generatedAt: new Date().toISOString(),
    },
  };
}

module.exports = {
  findSimilarFilms,
  loadSnapshot,
  invalidateCatalogSnapshot,
  snapshotFilmCount,
  computePool,
  popularityOf,
  reasonsFor,
  SIMILAR_FIELDS,
};

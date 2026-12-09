'use strict';

const config = require('../../config/recommendations');
const Film = require('../../models/Film');
const RecommendationFeedback = require('../../models/RecommendationFeedback');
const { DEFAULT_WEIGHTS_ARRAY, weightsArrayToObject } = require('../../config/scoring');
const { normalizeWeights, resolveCanonicalWeights, canonicalTechnicalScore, isFullRating } = require('./canonical');
const { extractFilmFeatures, buildIdf, buildVector, cosineSimilarity, clamp } = require('./features');
const { buildProfile } = require('./profile');
const { predictCandidate } = require('./predict');
const { selectTop, toPublicRecommendation } = require('./rank');
const { buildExplanation, buildAnchors, buildDetail } = require('./explain');
const { loadUserContext, FILM_FIELDS } = require('./data');
const { invalidateRecommendationCaches, registerInvalidator } = require('./cache');
const { findSimilarFilms } = require('./similar');
const { getGuestRecommendations } = require('./guest');
const { getTasteMap } = require('./tasteMap');
const { ValidationError, NotFoundError } = require('../../utils/errors');

const DAY_MS = 24 * 60 * 60 * 1000;

// Кэш весов: ключ включает число и дату последней оценки, поэтому новая
// оценка инвалидирует его сразу, а не через TTL.
const weightsCache = new Map();

// Оценка уже отфильтровала ключ кэша весов, но после удаления/сохранения
// фидбэка старые записи этого пользователя остаются мусором. Сбрасываем их
// по префиксу userId — из общего инвалидатора, чтобы роуты не знали про
// внутреннее устройство кэша весов.
registerInvalidator('weights-cache', ({ userId }) => {
  if (!userId) {
    weightsCache.clear();
    return;
  }
  const prefix = `${userId}:`;
  for (const key of weightsCache.keys()) {
    if (key.startsWith(prefix)) weightsCache.delete(key);
  }
});

/**
 * Собирает движок: признаки, IDF, векторы, единые веса, профиль.
 * Чистая функция от контекста — удобно тестировать и считать аблации.
 * @param {object} context результат loadUserContext
 * @param {object} [options]
 * @returns {object}
 */
function buildEngine(context, options = {}) {
  const now = context.now || new Date();
  const ratedIds = new Set(context.ratings.map((item) => item.filmId));

  const ratedFeatures = new Map();
  const candidateFeatures = new Map();
  const feedbackFilms = context.feedbackFilms || [];

  const allFilms = [
    ...context.ratings.map((item) => item.film),
    ...context.candidates,
    ...feedbackFilms,
  ];

  const featuresByFilmId = new Map();
  for (const film of allFilms) {
    if (!film || !film._id) continue;
    const key = String(film._id);
    if (featuresByFilmId.has(key)) continue;
    const feature = extractFilmFeatures(film);
    if (!feature) continue;
    featuresByFilmId.set(key, feature);
  }

  const { idf } = buildIdf([...featuresByFilmId.values()]);
  const vectorsByFilmId = new Map();
  for (const [filmId, feature] of featuresByFilmId) {
    vectorsByFilmId.set(filmId, buildVector(feature, idf));
  }

  // Единая весовая схема: явные веса из настроек, иначе — из оценок.
  // Ключ кэша включает число оценок и время последней, поэтому новая оценка
  // инвалидирует кэш сразу — свежие оценки влияют на выдачу без задержки.
  const latestRatingAt = context.ratings.reduce(
    (latest, rating) => Math.max(latest, new Date(rating.createdAt || 0).getTime() || 0),
    0
  );
  const settingsTag = context.settingsWeights ? JSON.stringify(context.settingsWeights) : 'auto';
  const cacheKey = `${context.userId}:${context.ratings.length}:${latestRatingAt}:${settingsTag}`;
  let weightsInfo = weightsCache.get(cacheKey);
  if (!weightsInfo || now.getTime() - weightsInfo.cachedAt > config.canonical.cacheTtlMs) {
    weightsInfo = {
      ...resolveCanonicalWeights({
        ratings: context.ratings,
        overrideWeights: context.settingsWeights,
        overrideSource: context.settingsSource || 'settings',
        now,
      }),
      cachedAt: now.getTime(),
    };
    weightsCache.set(cacheKey, weightsInfo);
  }
  const canonicalWeights = weightsInfo.weights;

  // Профиль: в него входят только оценки этой пользовательницы.
  const profileItems = context.ratings.map((rating) => {
    const features = featuresByFilmId.get(rating.filmId) || null;
    return {
      ratingId: rating.ratingId,
      filmId: rating.filmId,
      features,
      vector: vectorsByFilmId.get(rating.filmId) || null,
      vibe: rating.vibe,
      canonicalTech: canonicalTechnicalScore(rating, canonicalWeights),
      isFull: rating.completeness === 'full' || (isFullRating(rating) && Number.isFinite(rating.storedTechnicalScore)),
      createdAt: rating.createdAt,
    };
  });

  const profile = buildProfile({ items: profileItems, now });

  // Похожесть на «не моё»: считаем один раз по фильмам из feedback.
  const feedbackVectors = [];
  for (const row of context.feedback || []) {
    const filmId = String(row.filmId);
    const vector = vectorsByFilmId.get(filmId);
    if (!vector) continue;
    const feature = featuresByFilmId.get(filmId);
    feedbackVectors.push({
      filmId,
      title: feature ? feature.title : 'фильм',
      action: row.action,
      createdAt: row.createdAt || now,
      vector,
    });
  }

  return {
    context,
    now,
    ratedIds,
    featuresByFilmId,
    vectorsByFilmId,
    canonicalWeights,
    weightsInfo,
    profile,
    feedbackVectors,
  };
}

/**
 * Признаки фильма для ответа debug/explain.
 * @param {object} engine
 * @param {string} filmId
 * @returns {object|null}
 */
function featureSummary(engine, filmId) {
  const feature = engine.featuresByFilmId.get(filmId);
  if (!feature) return null;
  const vector = engine.vectorsByFilmId.get(filmId);
  return {
    filmId,
    title: feature.title,
    year: feature.year,
    genres: feature.genres.map((genre) => genre.label),
    directors: feature.directors.map((person) => person.label),
    writers: feature.writers.map((person) => person.label),
    composers: feature.composers.map((person) => person.label),
    actors: feature.actors.map((person) => person.label),
    metaRichness: feature.metaRichness,
    tokens: vector ? vector.tokens.slice(0, 20) : [],
  };
}

/**
 * Похожесть кандидата на скрытые фильмы — для штрафов «не моё».
 * @param {object} engine
 * @param {object} vector
 * @returns {Array<object>}
 */
function feedbackSimilarityFor(engine, vector) {
  if (!engine.feedbackVectors.length || !vector) return [];
  return engine.feedbackVectors.map((entry) => ({
    filmId: entry.filmId,
    title: entry.title,
    action: entry.action,
    createdAt: entry.createdAt,
    similarity: cosineSimilarity(entry.vector, vector),
  }));
}

/**
 * Один полный проход по каталогу-кандидату.
 * @param {object} engine
 * @param {object} [options]
 * @returns {object[]}
 */
function scoreAll(engine, options = {}) {
  const { profile, context } = engine;
  const results = [];
  for (const film of engine.context.candidates) {
    const filmId = String(film._id);
    const feature = engine.featuresByFilmId.get(filmId) || null;
    const vector = engine.vectorsByFilmId.get(filmId) || null;
    if (!feature || !vector) continue;

    if (options.excludeFilmId && filmId === options.excludeFilmId) continue;

    const feedbackSimilarity = feedbackSimilarityFor(engine, vector);

    const prediction = predictCandidate({
      film,
      feature,
      vector,
      profile,
      context: { ...context, feedbackSimilarity },
      options: options.flags || {},
    });

    prediction.feature = feature;
    prediction.isRated = Boolean(options.markRated && engine.ratedIds.has(filmId));
    results.push(prediction);
  }

  for (const item of results) {
    if (options.skipExplain) continue;
    item.explanation = buildExplanation(item, profile);
    item.anchors = buildAnchors(item);
  }
  return results;
}

/**
 * Публичный вход: рекомендации для пользователя.
 * @param {string} userId
 * @param {{ limit?: number, channel?: string, now?: Date }} [options]
 * @returns {Promise<object>}
 */
async function getRecommendations(userId, options = {}) {
  const startedAt = Date.now();
  const context = await loadUserContext(userId, { now: options.now });
  const engine = buildEngine(context);
  const scored = scoreAll(engine);
  const picked = selectTop(scored, { limit: options.limit, channel: options.channel });

  const meta = buildMeta(engine, options, scored.length);
  meta.durationMs = Date.now() - startedAt;
  meta.catalog.candidates = scored.length;

  return {
    items: picked.map((item) => toPublicRecommendation(item)),
    meta,
  };
}

/**
 * Метаданные ответа: что за модель, какие веса, хватает ли данных.
 * @param {object} engine
 * @param {object} options
 * @param {number} scoredCount
 * @returns {object}
 */
function buildMeta(engine, options, scoredCount) {
  const { profile, context, weightsInfo } = engine;
  const lowDataReasons = [];
  if (profile.count < 5) {
    lowDataReasons.push(`оценок всего ${profile.count}: рекомендации будут осторожными`);
  }
  if (profile.count > 0 && profile.fullCount === 0) {
    lowDataReasons.push('нет ни одной полной оценки — технический балл не прогнозируется');
  }
  if (scoredCount === 0) {
    lowDataReasons.push('в каталоге не осталось неоценённых фильмов');
  }

  return {
    modelVersion: config.modelVersion,
    generatedAt: new Date(engine.now).toISOString(),
    channel: options.channel || 'personal',
    limit: options.limit ? Math.min(Number(options.limit), config.output.maxLimit) : config.output.defaultLimit,
    lowData: profile.count < 10,
    lowDataReasons,
    profile: {
      ratings: profile.count,
      fullRatings: profile.fullCount,
      userMeanVibe: Math.round(profile.userMeanVibe * 100) / 100,
      userMeanTech: profile.userMeanTech != null ? Math.round(profile.userMeanTech * 10) / 10 : null,
      techAvailable: profile.techAvailable,
      dataFactor: Math.round(profile.dataFactor * 100) / 100,
    },
    weights: {
      scheme: weightsInfo.source,
      confidence: Math.round(weightsInfo.confidence * 100) / 100,
      note: weightsInfo.evidence ? weightsInfo.evidence.note : null,
      values: weightsInfo.weights,
      canonicalTechUsesExistingFunction: true,
    },
    catalog: {
      candidates: scoredCount,
      hiddenByFeedback: context.hiddenByFeedback,
      watchlist: context.counts.watchlist,
      likes: context.counts.likes,
    },
    feedback: {
      active: context.counts.feedback,
      similarPenaltyMax: config.feedback.similarPenaltyMax,
    },
  };
}

/**
 * Подробное объяснение для конкретного фильма. Работает и для уже оценённого:
 * тогда видно, что модель о нём думала до оценки.
 * @param {string} userId
 * @param {string} filmId
 * @param {{ now?: Date }} [options]
 * @returns {Promise<object>}
 */
async function explainRecommendation(userId, filmId, options = {}) {
  const context = await loadUserContext(userId, { now: options.now });
  const engine = buildEngine(context);

  const film = await Film.findById(filmId).select(FILM_FIELDS).lean();
  if (!film) return null;

  const feature = extractFilmFeatures(film);
  if (!feature) return null;

  // Вектор считаем в том же IDF-пространстве, что и каталог.
  const vector = engine.vectorsByFilmId.get(String(film._id)) || buildVector(feature, buildIdf([...engine.featuresByFilmId.values()]).idf);

  const feedbackSimilarity = feedbackSimilarityFor(engine, vector);

  const prediction = predictCandidate({
    film,
    feature,
    vector,
    profile: engine.profile,
    context: { ...context, feedbackSimilarity },
    options: { excludeFilmId: String(film._id) },
  });

  // Саму оценку фильма не считаем свидетельством о самом себе.
  const filteredNeighbors = prediction._raw.neighbors.filter((neighbor) => neighbor.filmId !== String(film._id));
  prediction._raw.neighbors = filteredNeighbors;
  prediction.explanation = buildExplanation(prediction, engine.profile);
  prediction.anchors = buildAnchors(prediction);
  prediction.isRated = engine.ratedIds.has(String(film._id));

  return buildDetail(prediction, engine.profile, {
    modelVersion: config.modelVersion,
    weights: {
      scheme: engine.weightsInfo.source,
      confidence: Math.round(engine.weightsInfo.confidence * 100) / 100,
      values: engine.weightsInfo.weights,
      note: engine.weightsInfo.evidence ? engine.weightsInfo.evidence.note : null,
    },
    features: featureSummary(engine, String(film._id)) || {
      filmId: String(film._id),
      title: feature.title,
      genres: feature.genres.map((genre) => genre.label),
      tokens: vector.tokens.slice(0, 20),
    },
    isInCatalog: engine.context.candidates.some((candidate) => String(candidate._id) === String(film._id)),
    feedback: {
      hidden: !engine.context.candidates.some((candidate) => String(candidate._id) === String(film._id)),
    },
  });
}

/**
 * Сохранение реакции. Идемпотентно: повторная реакция обновляет запись,
 * снимает прежнюю отмену и пересчитывает срок.
 * @param {string} userId
 * @param {string} filmId
 * @param {'dismiss'|'not_my_taste'} action
 * @param {{ now?: Date }} [options]
 * @returns {Promise<object>}
 */
async function saveFeedback(userId, filmId, action, options = {}) {
  if (!config.feedback.actions.includes(action)) {
    throw new ValidationError(`Неизвестное действие: ${action}`);
  }
  const now = options.now || new Date();
  const film = await Film.findById(filmId).select(FILM_FIELDS).lean();
  if (!film) {
    throw new NotFoundError('Фильм не найден');
  }

  const feature = extractFilmFeatures(film);
  const expiresAt = action === 'dismiss' ? new Date(now.getTime() + config.feedback.dismissDays * DAY_MS) : null;

  const feedback = await RecommendationFeedback.findOneAndUpdate(
    { userId, filmId },
    {
      $set: {
        action,
        featureSnapshot: feature
          ? {
              title: feature.title,
              year: feature.year,
              genres: feature.genres.map((genre) => genre.label),
              directors: feature.directors.map((person) => person.label),
              actors: feature.actors.map((person) => person.label),
            }
          : undefined,
        modelVersion: config.modelVersion,
        expiresAt,
        undoneAt: null,
      },
      $setOnInsert: { userId, filmId },
    },
    { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
  ).lean();

  // Фидбэк меняет выдачу сразу: сбрасываем кэши, которые от него зависят.
  // Инвалидация идемпотентна и не бросает — сохранение реакции важнее кэша.
  invalidateRecommendationCaches({ userId: String(userId), filmId: String(filmId) });

  return {
    filmId: String(filmId),
    action,
    hidden: true,
    permanent: action === 'not_my_taste',
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    canUndo: true,
    createdAt: feedback.createdAt ? new Date(feedback.createdAt).toISOString() : now.toISOString(),
  };
}

/**
 * Отмена реакции: запись не удаляем, ставим undoneAt.
 * @param {string} userId
 * @param {string} filmId
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{ undone: boolean, filmId: string }>}
 */
async function undoFeedback(userId, filmId, options = {}) {
  const now = options.now || new Date();
  const result = await RecommendationFeedback.findOneAndUpdate(
    { userId, filmId, undoneAt: null },
    { $set: { undoneAt: now } },
    { returnDocument: 'after' }
  ).lean();

  invalidateRecommendationCaches({ userId: String(userId), filmId: String(filmId) });

  return { undone: Boolean(result), filmId: String(filmId) };
}

/**
 * Активные реакции пользователя — чтобы UI мог показать «скрыто» и «вернуть».
 * @param {string} userId
 * @returns {Promise<object[]>}
 */
async function listFeedback(userId) {
  const rows = await RecommendationFeedback.find({ userId, undoneAt: null })
    .select('filmId action expiresAt createdAt updatedAt featureSnapshot')
    .sort({ createdAt: -1 })
    .lean();

  const now = Date.now();
  return rows
    .filter((row) => !row.expiresAt || new Date(row.expiresAt).getTime() > now)
    .map((row) => ({
      filmId: String(row.filmId),
      title: row.featureSnapshot && row.featureSnapshot.title ? row.featureSnapshot.title : null,
      action: row.action,
      expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    }));
}

/**
 * Debug-проход с аблациями. Только для isAdmin.
 * @param {string} userId
 * @param {{ limit?: number, now?: Date }} [options]
 * @returns {Promise<object>}
 */
async function debugRecommendations(userId, options = {}) {
  const startedAt = Date.now();
  const context = await loadUserContext(userId, { now: options.now });
  const engine = buildEngine(context);
  const limit = Math.min(Number(options.limit) || config.debug.ablateTopN, config.output.maxLimit);

  const variants = [
    { key: 'baseline', label: 'baseline: без tech, свежести, центрирования, дедупа, бустов', flags: baseFlags() },
    { key: '+tech', label: '+ canonicalTech', flags: { ...baseFlags(), useTech: true } },
    { key: '+recency', label: '+ свежесть и текущее намерение', flags: { ...baseFlags(), useTech: true, useRecency: true, useIntent: true } },
    { key: '+centering', label: '+ центрирование к личной средней', flags: { ...baseFlags(), useTech: true, useRecency: true, useIntent: true, useCentering: true } },
    { key: '+dedup', label: '+ дедуп режиссёров/актёров', flags: { ...baseFlags(), useTech: true, useRecency: true, useIntent: true, useCentering: true, useDedup: true } },
    { key: '+feedback', label: '+ реакции «не моё»', flags: { ...baseFlags(), useTech: true, useRecency: true, useIntent: true, useCentering: true, useDedup: true, useFeedback: true } },
    { key: 'full', label: 'полная модель', flags: undefined },
  ];

  const full = scoreAll(engine);
  const top = selectTop(full, { limit, channel: 'personal' });

  const ablations = variants.map((variant) => {
    const scored = scoreAll(engine, { flags: variant.flags });
    const picked = selectTop(scored, { limit, channel: 'personal' });
    return {
      key: variant.key,
      label: variant.label,
      top: picked.map((item, index) => ({
        rank: index + 1,
        filmId: item.filmId,
        title: item.film.title,
        score: item.score,
        confidence: item.confidence,
      })),
    };
  });

  return {
    modelVersion: config.modelVersion,
    generatedAt: new Date(engine.now).toISOString(),
    durationMs: Date.now() - startedAt,
    profile: {
      userId: context.userId,
      ratings: engine.profile.count,
      fullRatings: engine.profile.fullCount,
      userMeanVibe: Math.round(engine.profile.userMeanVibe * 100) / 100,
      userMeanTech: engine.profile.userMeanTech != null ? Math.round(engine.profile.userMeanTech * 10) / 10 : null,
      techAvailable: engine.profile.techAvailable,
      dataFactor: Math.round(engine.profile.dataFactor * 100) / 100,
      intentFilmIds: [...engine.profile.intentFilmIds],
    },
    weights: {
      scheme: engine.weightsInfo.source,
      confidence: Math.round(engine.weightsInfo.confidence * 100) / 100,
      note: engine.weightsInfo.evidence ? engine.weightsInfo.evidence.note : null,
      values: engine.weightsInfo.weights,
      default: weightsArrayToObject(DEFAULT_WEIGHTS_ARRAY),
      evidence: engine.weightsInfo.evidence,
    },
    counts: context.counts,
    items: top.map((item) => ({
      filmId: item.filmId,
      title: item.film.title,
      year: item.film.year,
      score: item.score,
      predictedVibe: item.predictedVibe,
      predictedTech: item.predictedTech,
      predictedCombined: item.predictedCombined,
      confidence: item.confidence,
      kind: item.kind,
      explanation: item.explanation,
      features: featureSummary(engine, item.filmId),
      evidence: item.evidence,
      components: item.components,
      anchors: item.anchors,
      neighbors: item._raw.neighbors.map((neighbor) => ({
        filmId: neighbor.filmId,
        title: neighbor.title,
        vibe: neighbor.vibe,
        similarity: neighbor.similarity,
        freshness: Math.round(neighbor.freshness * 100) / 100,
        weight: Math.round(neighbor.weight * 10000) / 10000,
        isIntent: neighbor.isIntent,
        anchors: neighbor.anchors,
      })),
    })),
    ablations,
    feedback: context.feedback.map((row) => ({
      filmId: String(row.filmId),
      action: row.action,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    })),
  };
}

/**
 * Флаги «голого» baseline для аблаций.
 * @returns {object}
 */
function baseFlags() {
  return {
    useTech: false,
    useRecency: false,
    useCentering: false,
    useDedup: false,
    useProprioception: false,
    useIntent: false,
    useFeedback: false,
  };
}

module.exports = {
  getRecommendations,
  explainRecommendation,
  saveFeedback,
  undoFeedback,
  listFeedback,
  debugRecommendations,
  // «Рекомендации везде»: похожие на фильм, гостевая подборка, карта вкуса.
  findSimilarFilms,
  getGuestRecommendations,
  getTasteMap,
  invalidateRecommendationCaches,
  // для офлайн-оценки и тестов
  buildEngine,
  scoreAll,
  feedbackSimilarityFor,
  normalizeWeights,
  resolveCanonicalWeights,
  clamp,
};

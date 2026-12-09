'use strict';

const {
  calculateTechnicalScore,
  weightsArrayToObject,
  weightsObjectToArray,
  DEFAULT_WEIGHTS_ARRAY,
  roundTenth,
} = require('../../config/scoring');
const config = require('../../config/recommendations');

const BLOCKS = ['scenario', 'characters', 'visual', 'sound', 'style'];
const DAY_MS = 24 * 60 * 60 * 1000;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Валидны ли веса блоков: пять чисел 0–100, сумма ≈ 100.
 * @param {unknown} weights
 * @param {{ tolerance?: number }} [options]
 * @returns {boolean}
 */
function isValidWeights(weights, options = {}) {
  if (!weights || typeof weights !== 'object') return false;
  const tolerance = options.tolerance ?? 0.5;
  const values = [];
  for (const block of BLOCKS) {
    const value = Number(weights[block]);
    if (!Number.isFinite(value) || value < 0 || value > 100) return false;
    values.push(value);
  }
  const sum = values.reduce((acc, value) => acc + value, 0);
  return Math.abs(sum - 100) <= tolerance;
}

/**
 * Нормализует веса к сумме ровно 100.
 * @param {Record<string, number>} weights
 * @returns {Record<string, number>|null}
 */
function normalizeWeights(weights) {
  if (!weights || typeof weights !== 'object') return null;
  const raw = {};
  let sum = 0;
  for (const block of BLOCKS) {
    const value = Number(weights[block]);
    if (!Number.isFinite(value) || value < 0) return null;
    raw[block] = value;
    sum += value;
  }
  if (sum <= 0) return null;

  const result = {};
  let used = 0;
  for (const block of BLOCKS) {
    result[block] = Math.round((raw[block] / sum) * 1000) / 10;
    used += result[block];
  }
  // Добиваем остаток до 100 на самом большом блоке, чтобы не терять баллы.
  const residual = roundTenth(100 - used);
  if (residual !== 0) {
    const biggest = BLOCKS.reduce((best, block) => (result[block] > result[best] ? block : best), BLOCKS[0]);
    result[biggest] = roundTenth(result[biggest] + residual);
  }
  return result;
}

/**
 * Полные ли данные у оценки. Терпимо к 4 записям без поля completeness:
 * если есть scores и веса — считаем полной, ничего не перезаписывая.
 * @param {any} rating
 * @returns {boolean}
 */
function isFullRating(rating) {
  if (!rating || !rating.scores) return false;
  if (rating.completeness === 'full') return true;
  if (rating.completeness === 'vibe' && !rating.blockWeights) return false;
  const hasAllCriteria = BLOCKS.every((block) => {
    const criteria = require('../../config/scoring').BLOCK_CRITERIA[block];
    return criteria.every((name) => Number.isFinite(rating.scores?.[block]?.[name]));
  });
  return hasAllCriteria && isValidWeights(rating.blockWeights);
}

/**
 * Вес оценки по времени: полураспад из конфига.
 * @param {Date|string|number} createdAt
 * @param {Date|number} now
 * @param {number} halfLifeDays
 * @returns {number}
 */
function recencyWeight(createdAt, now, halfLifeDays = config.profile.halfLifeDays) {
  const created = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  if (!Number.isFinite(created)) return 0.5;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const ageDays = Math.max(0, (nowMs - created) / DAY_MS);
  return Math.pow(0.5, ageDays / halfLifeDays);
}

/**
 * Урезанное среднее: отбрасываем trimRatio с каждого края.
 * При малом n вырождается в обычное среднее.
 * @param {number[]} values
 * @param {number} trimRatio
 * @returns {number}
 */
function trimmedMean(values, trimRatio) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const cut = Math.floor(sorted.length * trimRatio);
  const kept = cut > 0 && sorted.length - cut * 2 >= 1 ? sorted.slice(cut, sorted.length - cut) : sorted;
  return kept.reduce((acc, value) => acc + value, 0) / kept.length;
}

/**
 * Взвешенное урезанное среднее: сначала отбрасываем края по значению,
 * затем усредняем оставшееся с весами свежести.
 * @param {Array<{ value: number, weight: number }>} entries
 * @param {number} trimRatio
 * @returns {number}
 */
function weightedTrimmedMean(entries, trimRatio) {
  if (entries.length === 0) return 0;
  const sorted = entries.slice().sort((a, b) => a.value - b.value);
  const cut = Math.floor(sorted.length * trimRatio);
  const kept = cut > 0 && sorted.length - cut * 2 >= 1 ? sorted.slice(cut, sorted.length - cut) : sorted;
  const weightSum = kept.reduce((acc, entry) => acc + entry.weight, 0);
  if (weightSum <= 0) return kept.reduce((acc, entry) => acc + entry.value, 0) / kept.length;
  return kept.reduce((acc, entry) => acc + entry.value * entry.weight, 0) / weightSum;
}

/**
 * Взвешенная медиана — fallback, когда данных мало для урезания.
 * @param {Array<{ value: number, weight: number }>} entries
 * @returns {number}
 */
function weightedMedian(entries) {
  if (entries.length === 0) return 0;
  const sorted = entries.slice().sort((a, b) => a.value - b.value);
  const total = sorted.reduce((acc, entry) => acc + entry.weight, 0);
  if (total <= 0) return sorted[Math.floor(sorted.length / 2)].value;
  let cumulative = 0;
  for (const entry of sorted) {
    cumulative += entry.weight;
    if (cumulative >= total / 2) return entry.value;
  }
  return sorted[sorted.length - 1].value;
}

/**
 * Робастная recency-weighted центральная тенденция весов блоков.
 *
 * Порядок:
 * 1. явные веса (settings/override) — если валидны;
 * 2. последние N полных оценок → взвешенное урезанное среднее по блокам;
 * 3. мало полных (< minWindowForTrim) → взвешенная медиана всех полных;
 * 4. совсем мало (< minFullForCanonical) → дефолтные веса и низкая уверенность.
 *
 * @param {object} params
 * @param {any[]} params.ratings оценки пользователя
 * @param {Record<string, number>|null} [params.overrideWeights]
 * @param {string} [params.overrideSource]
 * @param {Date} [params.now]
 * @returns {{ weights: Record<string, number>, source: string, confidence: number, evidence: object }}
 */
function resolveCanonicalWeights({ ratings = [], overrideWeights = null, overrideSource = 'settings', now = new Date() }) {
  const { window: windowSize, trimRatio, minWindowForTrim, minFullForCanonical } = config.canonical;

  if (overrideWeights && isValidWeights(overrideWeights)) {
    return {
      weights: normalizeWeights(overrideWeights),
      source: overrideSource,
      confidence: 0.95,
      evidence: { fullRatings: 0, windowSize: 0, note: 'явные веса из настроек' },
    };
  }

  const full = ratings
    .filter((rating) => isFullRating(rating) && isValidWeights(rating.blockWeights, { tolerance: 1.5 }))
    .slice()
    .sort((a, b) => new Date(b.createdAt || b.vibeCreatedAt || 0) - new Date(a.createdAt || a.vibeCreatedAt || 0));

  if (full.length === 0) {
    return {
      weights: weightsArrayToObject(DEFAULT_WEIGHTS_ARRAY),
      source: 'default',
      confidence: 0,
      evidence: { fullRatings: 0, windowSize: 0, note: 'нет ни одной полной оценки' },
    };
  }

  const withWeights = full.map((rating) => ({
    rating,
    weight: recencyWeight(rating.createdAt || rating.vibeCreatedAt, now, config.profile.halfLifeDays),
  }));

  if (withWeights.length < minFullForCanonical) {
    const median = {};
    for (const block of BLOCKS) {
      median[block] = weightedMedian(withWeights.map(({ rating, weight }) => ({ value: Number(rating.blockWeights[block]), weight })));
    }
    return {
      weights: normalizeWeights(median),
      source: 'median-all',
      confidence: clamp(0.15 + 0.1 * withWeights.length, 0.15, 0.4),
      evidence: { fullRatings: withWeights.length, windowSize: withWeights.length, note: 'мало полных оценок, медиана всех' },
    };
  }

  const windowed = withWeights.slice(0, windowSize);
  const useTrim = windowed.length >= minWindowForTrim;
  const weights = {};
  for (const block of BLOCKS) {
    const entries = windowed.map(({ rating, weight }) => ({ value: Number(rating.blockWeights[block]), weight }));
    weights[block] = useTrim ? weightedTrimmedMean(entries, trimRatio) : weightedMedian(entries);
  }

  // Разброс по блокам — насколько пользователь вообще держит схему стабильной.
  const dispersions = BLOCKS.map((block) => {
    const values = windowed.map(({ rating }) => Number(rating.blockWeights[block]));
    const mean = values.reduce((acc, value) => acc + value, 0) / values.length;
    const variance = values.reduce((acc, value) => acc + (value - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
  });
  const dispersion = dispersions.reduce((acc, value) => acc + value, 0) / BLOCKS.length;

  const normalized = normalizeWeights(weights);
  const dataFactor = Math.min(1, windowed.length / windowSize);
  const confidence = clamp(0.35 + 0.5 * dataFactor - 0.02 * dispersion, 0.15, 0.95);

  return {
    weights: normalized,
    source: useTrim ? 'trimmed-window' : 'weighted-median-window',
    confidence,
    evidence: {
      fullRatings: withWeights.length,
      windowSize: windowed.length,
      dispersion: roundTenth(dispersion),
      note: useTrim
        ? `урезанное среднее по последним ${windowed.length} полным оценкам`
        : `взвешенная медиана последних ${windowed.length} полных оценок`,
    },
  };
}

/**
 * canonicalTech — существующая функция проекта от scores и единой схемы весов.
 * Своей формулы техбалла здесь нет и быть не должно.
 * @param {any} rating
 * @param {Record<string, number>} weights
 * @returns {number|null}
 */
function canonicalTechnicalScore(rating, weights) {
  if (!isFullRating(rating)) return null;
  try {
    return calculateTechnicalScore(rating.scores, weights);
  } catch (error) {
    return null;
  }
}

/**
 * Регрессия: сохранённый technicalScore против пересчёта исходными весами.
 * Допускаем известный исторический дрейф (до tolerance), не «чиним» его.
 * @param {any[]} ratings
 * @param {{ tolerance?: number }} [options]
 * @returns {{ total: number, exact: number, drifted: number, maxDrift: number, outsideTolerance: number, failures: any[], knownDrift: boolean }}
 */
function checkTechnicalRegression(ratings, options = {}) {
  const tolerance = options.tolerance ?? config.canonical.regressionTolerance;
  const result = {
    total: 0,
    exact: 0,
    drifted: 0,
    maxDrift: 0,
    outsideTolerance: 0,
    failures: [],
    knownDrift: false,
  };

  for (const rating of ratings) {
    if (!isFullRating(rating) || !isValidWeights(rating.blockWeights, { tolerance: 1.5 })) continue;
    if (!Number.isFinite(rating.technicalScore)) continue;
    let recomputed;
    try {
      recomputed = calculateTechnicalScore(rating.scores, weightsArrayToObject(weightsObjectToArray(rating.blockWeights)));
    } catch (error) {
      result.failures.push({ ratingId: rating._id, filmId: rating.filmId, reason: error.message });
      continue;
    }
    result.total += 1;
    const drift = Math.abs(recomputed - rating.technicalScore);
    if (drift <= 0.05) {
      result.exact += 1;
    } else if (drift <= tolerance) {
      result.drifted += 1;
      result.knownDrift = true;
    } else {
      result.outsideTolerance += 1;
      result.failures.push({
        ratingId: rating._id,
        filmId: rating.filmId,
        stored: rating.technicalScore,
        recomputed,
        drift: roundTenth(drift),
      });
    }
    result.maxDrift = Math.max(result.maxDrift, drift);
  }

  result.maxDrift = roundTenth(result.maxDrift);
  return result;
}

module.exports = {
  BLOCKS,
  isValidWeights,
  normalizeWeights,
  isFullRating,
  recencyWeight,
  trimmedMean,
  weightedTrimmedMean,
  weightedMedian,
  resolveCanonicalWeights,
  canonicalTechnicalScore,
  checkTechnicalRegression,
};

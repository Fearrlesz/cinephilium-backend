'use strict';

const config = require('../../config/recommendations');
const { confidenceLabel } = require('./predict');

/**
 * Отбор топа: исключение оценённого, diversity, исследование при дефиците
 * уверенных позиций.
 *
 * Правило, которое нельзя нарушать: позиция без свидетельств не может быть
 * подана как уверенная рекомендация. Максимум — как исследование, с честной
 * пометкой.
 *
 * @param {object[]} items предсказания по кандидатам
 * @param {{ limit?: number, channel?: string }} [options]
 * @returns {object[]}
 */
function selectTop(items, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || config.output.defaultLimit, 1), config.output.maxLimit);
  const channel = options.channel || 'personal';

  const usable = items.filter((item) => Number.isFinite(item.score) && !item.isRated);
  const confident = usable.filter((item) => item.hasEvidence && item.confidence >= config.predict.lowConfidenceThreshold);
  const exploratory = usable.filter((item) => !confident.includes(item));

  const picked = [];
  const state = { directors: new Map(), actors: new Map(), genres: new Map() };

  const canTake = (item) => {
    if (!item.feature) return true;
    for (const director of item.feature.directors) {
      if ((state.directors.get(director.key) || 0) >= config.output.maxPerDirector) return false;
    }
    const lead = item.feature.actors.slice(0, 1);
    for (const actor of lead) {
      if ((state.actors.get(actor.key) || 0) >= config.output.maxPerLeadActor) return false;
    }
    for (const genre of item.feature.genres) {
      if ((state.genres.get(genre.key) || 0) >= config.output.maxPerGenre) return false;
    }
    return true;
  };

  const take = (item) => {
    if (item.feature) {
      for (const director of item.feature.directors) {
        state.directors.set(director.key, (state.directors.get(director.key) || 0) + 1);
      }
      for (const actor of item.feature.actors.slice(0, 1)) {
        state.actors.set(actor.key, (state.actors.get(actor.key) || 0) + 1);
      }
      for (const genre of item.feature.genres) {
        state.genres.set(genre.key, (state.genres.get(genre.key) || 0) + 1);
      }
    }
    picked.push(item);
  };

  const byScore = (list) => list.slice().sort((a, b) => b.score - a.score || a.filmId.localeCompare(b.filmId));

  let primary;
  let secondary;
  if (channel === 'explore') {
    primary = byScore(exploratory).sort((a, b) => b.evidence.affinity - a.evidence.affinity || b.score - a.score);
    secondary = byScore(confident);
  } else if (channel === 'all') {
    primary = byScore(usable);
    secondary = [];
  } else {
    primary = byScore(confident);
    secondary = byScore(exploratory);
  }

  for (const item of primary) {
    if (picked.length >= limit) break;
    if (!canTake(item)) continue;
    take({ ...item, kind: channel === 'explore' && !item.hasEvidence ? 'explore' : item.hasEvidence ? 'confident' : 'explore' });
  }

  // Если уверенных мало — добираем исследованием и помечаем честно.
  if (picked.length < limit) {
    const minConfident = Math.min(config.output.minConfident, limit);
    const filledConfident = picked.filter((item) => item.kind === 'confident').length;
    if (filledConfident < minConfident || picked.length < limit) {
      for (const item of secondary) {
        if (picked.length >= limit) break;
        if (!canTake(item)) continue;
        take({ ...item, kind: item.hasEvidence && item.confidence >= config.predict.lowConfidenceThreshold ? 'confident' : 'explore' });
      }
    }
  }

  return picked;
}

/**
 * Публичное представление одной рекомендации. Никаких внутренних весов
 * и служебных полей наружу.
 * @param {object} item
 * @param {object} [extra]
 * @returns {object}
 */
function toPublicRecommendation(item, extra = {}) {
  return {
    filmId: item.filmId,
    title: item.film.title,
    year: item.film.year,
    posterPath: item.film.posterPath,
    genres: item.film.genres,
    predictedVibe: item.predictedVibe,
    predictedTech: item.predictedTech,
    predictedCombined: item.predictedCombined,
    confidence: item.confidence,
    confidenceLabel: confidenceLabel(item.confidence),
    kind: item.kind || (item.hasEvidence ? 'confident' : 'explore'),
    score: item.score,
    hasEvidence: item.hasEvidence,
    explanation: item.explanation,
    anchors: item.anchors,
    boosts: item.components ? item.components.boosts : [],
    penalties: item.components ? item.components.penalties : [],
    ...extra,
  };
}

module.exports = { selectTop, toPublicRecommendation };

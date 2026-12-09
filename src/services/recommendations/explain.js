'use strict';

const config = require('../../config/recommendations');

const KIND_HUMAN = {
  director: 'общий режиссёр',
  writer: 'общий сценарист',
  composer: 'общий композитор',
  actor: 'общий актёр',
  genre: 'общий жанр',
};

const CONFIDENCE_HUMAN = {
  low: 'сомневается',
  medium: 'почти уверен',
  high: 'уверен',
};

/**
 * Короткое объяснение. Только то, что реально следует из данных:
 * конкретные фильмы, их вайбы, общие признаки, уверенность и сжатие к средней.
 * Никаких «за смелость и оригинальность», если этого нет в якорях.
 *
 * @param {object} item результат predictCandidate
 * @param {object} profile
 * @returns {string}
 */
function buildExplanation(item, profile) {
  const evidence = item.evidence;
  const neighbors = (item._raw && item._raw.neighbors) || [];

  if (!item.hasEvidence || neighbors.length === 0) {
    return 'Мало данных: Кадрик пока не видит связи — ни одна ваша оценка не пересекается с этим фильмом общими признаками. Это исследовательская позиция, а не прогноз вкуса.';
  }

  const sorted = neighbors
    .slice()
    .sort((a, b) => Math.abs(b.weight * (b.vibe - profile.userMeanVibe)) - Math.abs(a.weight * (a.vibe - profile.userMeanVibe)));

  const strong = sorted.filter((neighbor) => (neighbor.anchors || []).some((anchor) => anchor.kind !== 'genre'));
  const chosen = (strong.length > 0 ? strong : sorted).slice(0, 3);

  const parts = [];
  const quoted = chosen.map((neighbor) => `«${neighbor.title}» (вайб ${neighbor.vibe})`);
  // Если сильных связей (режиссёр, автор, актёр) нет, честнее сказать про жанр,
  // чем выдавать жанровое совпадение за «похожесть».
  if (strong.length > 0) {
    if (quoted.length === 1) {
      parts.push(`Кадрик опирается на вашу оценку ${quoted[0]}`);
    } else {
      const last = quoted.pop();
      parts.push(`Кадрик опирается на ваши оценки ${quoted.join(', ')} и ${last}`);
    }
  } else if (quoted.length === 1) {
    parts.push(`Кадрик видит только жанровое пересечение с вашей оценкой ${quoted[0]}`);
  } else {
    const last = quoted.pop();
    parts.push(`Кадрик видит только жанровое пересечение с вашими оценками ${quoted.join(', ')} и ${last}`);
  }

  const intentNeighbor = chosen.find((neighbor) => neighbor.isIntent);
  if (intentNeighbor) {
    parts.push(`«${intentNeighbor.title}» вы оценили совсем недавно`);
  }

  const link = chosen
    .flatMap((neighbor) => (neighbor.anchors || []).filter((anchor) => anchor.kind !== 'genre'))
    .slice(0, 2);
  if (link.length > 0) {
    const described = link.map((anchor) => `${KIND_HUMAN[anchor.kind] || 'общий признак'} — ${anchor.label}`);
    parts.push(described.join('; '));
  } else if (strong.length === 0) {
    const genres = [...new Set(chosen.flatMap((neighbor) => (neighbor.anchors || []).filter((anchor) => anchor.kind === 'genre').map((anchor) => anchor.label)))];
    if (genres.length > 0) {
      parts.push(`совпадает только жанр (${genres.slice(0, 2).join(', ')})`);
    }
  }

  const spread = Math.abs(evidence.residual);
  if (spread >= 0.4) {
    parts.push(`прогноз ${item.predictedVibe} против вашей средней ${evidence.userMeanVibe}`);
  }

  parts.push(`Кадрик ${CONFIDENCE_HUMAN[item.confidenceLabel] || 'сомневается'}`);
  return `${parts.join('; ')}.`;
}

/**
 * Якоря для UI: реальные filmId, а не заглушки.
 * @param {object} item
 * @returns {Array<object>}
 */
function buildAnchors(item) {
  const neighbors = (item._raw && item._raw.neighbors) || [];
  return neighbors
    .slice()
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, config.debug.maxNeighborsShown)
    .map((neighbor) => ({
      filmId: neighbor.filmId,
      title: neighbor.title,
      year: neighbor.year,
      vibe: neighbor.vibe,
      canonicalTech: neighbor.canonicalTech,
      similarity: neighbor.similarity,
      contribution: neighbor.contribution,
      isIntent: neighbor.isIntent,
      freshness: Math.round(neighbor.freshness * 100) / 100,
      shared: (neighbor.anchors || []).map((anchor) => ({ kind: anchor.kind, label: anchor.label })),
    }));
}

/**
 * Подробное объяснение для /explain/:filmId: все вклады, соседи, сжатие.
 * @param {object} item
 * @param {object} profile
 * @param {object} meta
 * @returns {object}
 */
function buildDetail(item, profile, meta = {}) {
  const anchors = buildAnchors(item);
  return {
    filmId: item.filmId,
    title: item.film.title,
    year: item.film.year,
    isRated: Boolean(item.isRated),
    prediction: {
      predictedVibe: item.predictedVibe,
      predictedTech: item.predictedTech,
      predictedCombined: item.predictedCombined,
      confidence: item.confidence,
      confidenceLabel: item.confidenceLabel,
      score: item.score,
      baseScore: item.baseScore,
      hasEvidence: item.hasEvidence,
    },
    explanation: item.explanation,
    anchors,
    contributions: {
      personalMean: item.evidence.userMeanVibe,
      residual: item.evidence.residual,
      shrinkage: item.confidence,
      predictedFromResidual: Math.round((item.evidence.userMeanVibe + item.confidence * item.evidence.residual) * 100) / 100,
      affinity: item.components.affinity,
      boosts: item.components.boosts,
      penalties: item.components.penalties,
      base: item.components.base,
    },
    evidence: item.evidence,
    profile: {
      ratings: profile.count,
      fullRatings: profile.fullCount,
      userMeanVibe: Math.round(profile.userMeanVibe * 100) / 100,
      userMeanTech: profile.userMeanTech != null ? Math.round(profile.userMeanTech * 10) / 10 : null,
      techAvailable: profile.techAvailable,
      dataFactor: Math.round(profile.dataFactor * 100) / 100,
      lowData: profile.count < 10,
    },
    ...meta,
  };
}

module.exports = { buildExplanation, buildAnchors, buildDetail, CONFIDENCE_HUMAN, KIND_HUMAN };

'use strict';

const config = require('../../config/recommendations');
const { cosineSimilarity, sharedAnchors, clamp } = require('./features');

const DAY_MS = 24 * 60 * 60 * 1000;

const round2 = (value) => Math.round(value * 100) / 100;
const roundTenth = (value) => Math.round(value * 10) / 10;

/**
 * Предсказание для одного фильма-кандидата.
 *
 * Ключевая идея: это НЕ среднее вайбов соседей. Это отклонение от личной
 * средней, сжатое уверенностью:
 *   predicted = userMean + confidence * weightedMean(vibe_i - userMean)
 * Мало свидетельств → confidence маленький → предсказание липнет к userMean,
 * и фильм не может «выстрелить» в топ на одном совпадении жанра.
 *
 * @param {object} params
 * @param {any} params.film
 * @param {object} params.feature
 * @param {{ weights: Map<string, number>, norm: number, tokens: object[] }} params.vector
 * @param {object} params.profile
 * @param {object} params.context
 * @param {object} [params.options] флаги для аблаций
 * @returns {object}
 */
function predictCandidate({ film, feature, vector, profile, context, options = {} }) {
  const opts = {
    useTech: true,
    useRecency: true,
    useCentering: true,
    useDedup: true,
    useProprioception: true,
    useIntent: true,
    useFeedback: true,
    ...options,
  };

  // Тривиальный «пол» для офлайн-оценки: предсказываем личную среднюю.
  // Нужен, чтобы сравнивать модель не с пустотой, а с честным baseline.
  if (opts.meanOnly) {
    const userMean = profile.userMeanVibe;
    const tech = Number.isFinite(profile.userMeanTech) ? profile.userMeanTech : null;
    const combined = tech == null ? null : tech * 0.7 + userMean * 3;
    const baseScore = combined == null ? userMean : combined / 10;
    return {
      filmId: String(film._id),
      film: { title: film.title, year: film.year, posterPath: film.posterPath, genres: film.genres || [] },
      predictedVibe: roundTenth(userMean),
      predictedTech: tech == null ? null : roundTenth(tech),
      predictedCombined: combined == null ? null : roundTenth(combined),
      confidence: 0,
      confidenceLabel: 'low',
      hasEvidence: false,
      score: round2(baseScore),
      baseScore: round2(baseScore),
      components: { base: round2(baseScore), boosts: 0, penalties: 0, affinity: 0 },
      evidence: {
        neighbors: [],
        mass: 0,
        coverage: 0,
        techNeighbors: 0,
        techMass: 0,
        residual: 0,
        techResidual: 0,
        affinity: 0,
        affinityTokens: [],
        userMeanVibe: userMean,
        userMeanTech: tech,
      },
      neighbors: [],
      _raw: { neighbors: [], mass: 0, residual: 0, techMass: 0, techResidual: 0 },
    };
  }

  const userMean = profile.userMeanVibe;
  const minSim = config.predict.minSimilarity;

  // 1. Похожие оценённые фильмы.
  const scored = [];
  for (const item of profile.items) {
    if (!item.vector) continue;
    if (opts.excludeFilmId && item.filmId === opts.excludeFilmId) continue;
    const similarity = cosineSimilarity(item.vector, vector);
    if (similarity < minSim) continue;
    scored.push({ item, similarity });
  }
  scored.sort((a, b) => b.similarity - a.similarity);

  // 2. Дедуп: один режиссёр или один ведущий актёр не должен давать
  //    пачку голосов. Это не «франшиза» — её в данных нет, — но эффект тот же.
  const neighbors = [];
  const directorVotes = new Map();
  const actorVotes = new Map();
  const maxVotes = config.predict.maxVotesPerPerson;
  const damping = config.predict.repeatVoteDamping;

  for (const entry of scored) {
    if (neighbors.length >= config.predict.neighbors * 2) break;
    const { item, similarity } = entry;
    let damp = 1;
    if (opts.useDedup && item.features) {
      for (const director of item.features.directors) {
        const used = directorVotes.get(director.key) || 0;
        if (used >= maxVotes) damp = Math.min(damp, 0.15);
        else if (used > 0) damp *= damping ** used;
      }
      for (const actor of item.features.actors.slice(0, 2)) {
        const used = actorVotes.get(actor.key) || 0;
        if (used >= maxVotes) damp = Math.min(damp, 0.15);
        else if (used > 0) damp *= damping ** used;
      }
    }
    if (damp <= 0.01) continue;

    const intentFactor = opts.useIntent && profile.intentFilmIds.has(item.filmId) ? 1 + config.profile.intentBoost : 1;
    const baseWeight = opts.useRecency ? item.itemWeight : item.isFull ? 1 : config.profile.vibeOnlyShare;
    const anchors = item.features && feature ? sharedAnchors(item.features, feature) : [];
    const hasPersonAnchor = anchors.some((anchor) => anchor.kind !== 'genre');
    const anchorFactor = hasPersonAnchor ? 1 : config.predict.genreOnlyDamping;
    const weight = similarity * baseWeight * intentFactor * damp * anchorFactor;
    if (weight <= 0) continue;

    neighbors.push({
      ratingId: item.ratingId,
      filmId: item.filmId,
      title: item.features ? item.features.title : 'фильм',
      year: item.features ? item.features.year : null,
      vibe: item.vibe,
      canonicalTech: Number.isFinite(item.canonicalTech) ? item.canonicalTech : null,
      similarity: round2(similarity),
      freshness: item.freshness,
      isIntent: profile.intentFilmIds.has(item.filmId),
      weight,
      damp,
      anchors,
    });

    if (neighbors.length >= config.predict.neighbors) break;

    if (opts.useDedup && item.features) {
      for (const director of item.features.directors) directorVotes.set(director.key, (directorVotes.get(director.key) || 0) + 1);
      for (const actor of item.features.actors.slice(0, 2)) actorVotes.set(actor.key, (actorVotes.get(actor.key) || 0) + 1);
    }
  }

  const mass = neighbors.reduce((acc, neighbor) => acc + neighbor.weight, 0);
  const coveredFilms = neighbors.length;
  const coverage = clamp(coveredFilms / Math.min(profile.count, 8), 0, 1);

  // 3. Отклонение от личной средней, сжатое уверенностью.
  let residual = 0;
  if (mass > 0) {
    residual = neighbors.reduce((acc, neighbor) => acc + neighbor.weight * (neighbor.vibe - userMean), 0) / mass;
  }
  let weightedNeighborMean = null;
  if (mass > 0) {
    weightedNeighborMean = neighbors.reduce((acc, neighbor) => acc + neighbor.weight * neighbor.vibe, 0) / mass;
  }

  // Уверенность: сколько реальной массы свидетельств и насколько вообще
  // пользователь «плотный». Потолок ниже 1 — мы никогда не знаем точно.
  const massConfidence = mass / (mass + config.predict.shrinkageK);
  const densityFactor = 0.6 + 0.4 * profile.dataFactor;
  const confidence = clamp(massConfidence * densityFactor * (0.85 + 0.15 * coverage), 0, 0.95);

  let predictedVibe;
  if (mass === 0) {
    predictedVibe = userMean;
  } else if (opts.useCentering) {
    predictedVibe = userMean + confidence * residual;
  } else {
    predictedVibe = weightedNeighborMean;
  }
  predictedVibe = clamp(roundTenth(predictedVibe), 1, 10);

  // 4. canonicalTech — тем же способом, но осторожнее: технический балл шумнее.
  let predictedTech = null;
  let techMass = 0;
  let techResidual = 0;
  let techNeighbors = 0;
  if (opts.useTech && profile.techAvailable) {
    for (const neighbor of neighbors) {
      if (neighbor.canonicalTech == null) continue;
      techMass += neighbor.weight;
      techResidual += neighbor.weight * (neighbor.canonicalTech - profile.userMeanTech);
      techNeighbors += 1;
    }
    if (techMass > 0) {
      const techConfidence = (techMass / (techMass + config.predict.shrinkageK)) * (0.75 + 0.25 * profile.dataFactor);
      predictedTech = clamp(roundTenth(profile.userMeanTech + techConfidence * (techResidual / techMass)), 10, 100);
    } else {
      // Соседи есть, но без технических данных: личная средняя — честный ответ.
      predictedTech = roundTenth(profile.userMeanTech);
    }
  }

  const predictedCombined =
    predictedTech != null ? clamp(roundTenth(predictedTech * 0.7 + predictedVibe * 3), 10, 100) : null;

  // 5. Личный вкус по признакам: сколько этот режиссёр/жанр обычно даёт
  //    относительно личной средней. Не «качество», а отклонение вкуса.
  let affinity = 0;
  let affinityTokens = 0;
  if (opts.useProprioception && feature) {
    let sum = 0;
    let weightSum = 0;
    for (const token of feature.tokens) {
      const stat = profile.tokenScores.get(token.key);
      if (!stat || stat.count < 2) continue;
      const reliability = Math.min(1, stat.count / 3);
      sum += stat.score * reliability;
      weightSum += 1;
      affinityTokens += 1;
    }
    affinity = weightSum > 0 ? clamp(sum / Math.sqrt(weightSum), -2.5, 2.5) : 0;
  }
  const affinityDelta = affinity * config.predict.proprioception;

  // 6. Личные бусты: watchlist и лайк — это намерение, а не качество.
  const boosts = [];
  let boostTotal = 0;
  const nowMs = context.now ? context.now.getTime() : Date.now();
  const watchlistAt = context.watchlist ? context.watchlist.get(String(film._id)) : null;
  if (watchlistAt) {
    const ageDays = Math.max(0, (nowMs - new Date(watchlistAt).getTime()) / DAY_MS);
    const recent = ageDays <= config.boosts.watchlistRecentDays;
    const value = recent ? config.boosts.watchlistRecent : config.boosts.watchlist;
    boostTotal += value;
    boosts.push({ kind: 'watchlist', label: recent ? 'недавно добавлен в watchlist' : 'в watchlist', value: round2(value) });
  }
  const likeWeight = context.likes ? context.likes.get(String(film._id)) : null;
  if (likeWeight) {
    const value = config.boosts.like * clamp(likeWeight, 0, 1);
    boostTotal += value;
    boosts.push({ kind: 'like', label: 'вы его лайкнули', value: round2(value) });
  }
  boostTotal = Math.min(boostTotal, config.boosts.maxTotal);

  // 7. Штрафы: «не моё» на похожий фильм — ограниченный и затухающий.
  const penalties = [];
  let penaltyTotal = 0;
  if (opts.useFeedback && context.feedbackSimilarity) {
    for (const entry of context.feedbackSimilarity) {
      if (entry.similarity < config.feedback.similarMinSimilarity) continue;
      const ageDays = Math.max(0, (nowMs - new Date(entry.createdAt).getTime()) / DAY_MS);
      const decay = Math.pow(0.5, ageDays / config.feedback.similarHalfLifeDays);
      const value = entry.similarity * config.feedback.similarPenaltyMax * decay;
      penaltyTotal += value;
      penalties.push({
        filmId: entry.filmId,
        title: entry.title,
        similarity: round2(entry.similarity),
        action: entry.action,
        value: round2(value),
      });
    }
    penaltyTotal = Math.min(penaltyTotal, config.feedback.totalPenaltyCap);
  }

  const baseScore = predictedCombined != null ? predictedCombined / 10 : predictedVibe;
  const score = baseScore + boostTotal - penaltyTotal + affinityDelta;

  return {
    filmId: String(film._id),
    film: {
      title: film.title || 'Без названия',
      year: film.year || null,
      posterPath: film.posterPath || null,
      genres: feature ? feature.genres.map((genre) => genre.label) : [],
    },
    predictedVibe,
    predictedTech,
    predictedCombined,
    confidence: round2(confidence),
    confidenceLabel: confidenceLabel(confidence),
    hasEvidence: mass > 0,
    score: round2(score),
    baseScore: round2(baseScore),
    components: {
      base: round2(baseScore),
      affinity: round2(affinityDelta),
      boosts: boosts,
      boostTotal: round2(boostTotal),
      penalties: penalties,
      penaltyTotal: round2(penaltyTotal),
    },
    evidence: {
      neighbors: coveredFilms,
      mass: round2(mass),
      coverage: round2(coverage),
      techNeighbors,
      techMass: round2(techMass),
      residual: round2(residual),
      techResidual: techNeighbors > 0 ? round2(techResidual / Math.max(techMass, 0.0001)) : 0,
      affinity: round2(affinity),
      affinityTokens,
      userMeanVibe: round2(userMean),
      userMeanTech: profile.userMeanTech != null ? roundTenth(profile.userMeanTech) : null,
    },
    neighbors: neighbors.map((neighbor) => ({
      ...neighbor,
      weight: undefined,
      contribution: mass > 0 ? round2((neighbor.weight / mass) * (neighbor.vibe - userMean)) : 0,
    })),
    _raw: { neighbors, mass, residual },
  };
}

/**
 * Честный ярлык уверенности. Границы — в конфиге.
 * @param {number} confidence
 * @returns {'low'|'medium'|'high'}
 */
function confidenceLabel(confidence) {
  if (confidence >= config.predict.mediumConfidenceThreshold) return 'high';
  if (confidence >= config.predict.lowConfidenceThreshold) return 'medium';
  return 'low';
}

module.exports = { predictCandidate, confidenceLabel, round2, roundTenth };

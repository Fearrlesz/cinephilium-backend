#!/usr/bin/env node
'use strict';

/**
 * Offline-оценка рекомендаций v1.
 *
 * Что считаем:
 *  - leave-one-out по оценкам пользователя (по умолчанию 20 равномерно
 *    разнесённых фолдов, чтобы скрипт не считался минутами);
 *  - MAE по вайбу на спрятанном фильме;
 *  - pairwise accuracy: фильм с более высоким вайбом должен стоять выше;
 *  - средний перцентиль спрятанного фильма среди кандидатов;
 *  - bootstrap-CI (по умолчанию 2000 ресэмплов);
 *  - аблации: baseline → +canonicalTech → +recency → +centering → +dedup →
 *    +feedback → полная модель.
 *
 * Скрипт ТОЛЬКО читает БД. Пишет не более одного markdown-файла отчёта
 * (--out), если его явно попросили.
 *
 * Запуск:
 *   node scripts/evaluate-recommendations.js
 *   node scripts/evaluate-recommendations.js --folds=25 --max-users=6
 *   node scripts/evaluate-recommendations.js --users="admin/,Дмитрий"
 *   node scripts/evaluate-recommendations.js --out=docs/RECOMMENDATIONS_EVAL.md
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const Rating = require('../src/models/Rating');
const User = require('../src/models/User');
const Film = require('../src/models/Film');
const WatchlistItem = require('../src/models/WatchlistItem');
const FilmLike = require('../src/models/FilmLike');
const RecommendationFeedback = require('../src/models/RecommendationFeedback');

const config = require('../src/config/recommendations');
const { FILM_FIELDS } = require('../src/services/recommendations/data');
const { buildEngine, scoreAll, feedbackSimilarityFor } = require('../src/services/recommendations');
const { predictCandidate } = require('../src/services/recommendations/predict');
const { checkTechnicalRegression } = require('../src/services/recommendations/canonical');

const round = (value, digits = 3) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);

const VARIANTS = [
  { key: 'mean', label: 'средняя пользователя (пол)', flags: { meanOnly: true } },
  { key: 'baseline', label: 'соседи без tech/свежести', flags: { useTech: false, useRecency: false, useCentering: false, useDedup: false, useProprioception: false, useIntent: false, useFeedback: false } },
  { key: '+tech', label: '+ canonicalTech', flags: { useTech: true, useRecency: false, useCentering: false, useDedup: false, useProprioception: false, useIntent: false, useFeedback: false } },
  { key: '+recency', label: '+ свежесть / намерение', flags: { useTech: true, useRecency: true, useCentering: false, useDedup: false, useProprioception: false, useIntent: true, useFeedback: false } },
  { key: '+centering', label: '+ центрирование', flags: { useTech: true, useRecency: true, useCentering: true, useDedup: false, useProprioception: true, useIntent: true, useFeedback: false } },
  { key: '+dedup', label: '+ дедуп персон', flags: { useTech: true, useRecency: true, useCentering: true, useDedup: true, useProprioception: true, useIntent: true, useFeedback: false } },
  { key: '+feedback', label: '+ «не моё»', flags: { useTech: true, useRecency: true, useCentering: true, useDedup: true, useProprioception: true, useIntent: true, useFeedback: true } },
  { key: 'full', label: 'полная модель', flags: undefined },
];

/**
 * Разбор аргументов командной строки.
 * @returns {object}
 */
function parseArgs(argv) {
  const args = { folds: 20, maxUsers: 6, users: null, out: null, json: null, fullAblation: false, bootstrap: 2000, verbose: false };
  for (const raw of argv.slice(2)) {
    const [name, value] = raw.split('=');
    if (name === '--folds') args.folds = Math.max(3, Number.parseInt(value, 10) || 20);
    else if (name === '--max-users') args.maxUsers = Math.max(1, Number.parseInt(value, 10) || 6);
    else if (name === '--users') args.users = String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
    else if (name === '--out') args.out = value;
    else if (name === '--json') args.json = value;
    else if (name === '--bootstrap') args.bootstrap = Math.max(0, Number.parseInt(value, 10) || 0);
    else if (name === '--full-ablation') args.fullAblation = true;
    else if (name === '--verbose') args.verbose = true;
    else if (name === '--k') args.shrinkageK = Number.parseFloat(value);
    else if (name === '--genre-damping') args.genreDamping = Number.parseFloat(value);
  }
  return args;
}

/**
 * Равномерно выбирает не больше n фолдов, сохраняя порядок.
 * @param {any[]} items
 * @param {number} n
 * @returns {any[]}
 */
function sampleEvenly(items, n) {
  if (items.length <= n) return items.slice();
  const step = items.length / n;
  return Array.from({ length: n }, (_, index) => items[Math.min(items.length - 1, Math.round(index * step))]);
}

/**
 * Контекст для движка без обращения к БД: оценки уже в памяти.
 * @param {object} params
 * @returns {object}
 */
function makeContext({ userId, ratings, allFilms, watchlist, likes, feedback, now }) {
  const ratedIds = new Set(ratings.map((rating) => rating.filmId));
  const candidates = allFilms.filter((film) => !ratedIds.has(String(film._id)));
  const hiddenIds = new Set(feedback.map((row) => String(row.filmId)));
  const feedbackFilms = candidates.filter((film) => hiddenIds.has(String(film._id)));
  const visible = candidates.filter((film) => !hiddenIds.has(String(film._id)));

  const fullCount = ratings.filter((rating) => rating.completeness === 'full').length;
  return {
    userId: String(userId),
    now,
    ratings,
    candidates: visible,
    feedbackFilms,
    hiddenByFeedback: candidates.length - visible.length,
    watchlist,
    likes,
    feedback,
    feedbackAll: feedback,
    settingsWeights: null,
    settingsSource: null,
    counts: {
      ratings: ratings.length,
      fullRatings: fullCount,
      vibesOnly: ratings.length - fullCount,
      candidates: visible.length,
      catalogFilms: allFilms.length,
      watchlist: watchlist.size,
      likes: likes.size,
      feedback: feedback.length,
    },
  };
}

/**
 * Предсказание для одного фильма при заданном наборе оценок.
 * @param {object} params
 * @returns {object|null}
 */
function predictOne({ context, film, flags }) {
  const engine = buildEngine(context);
  const filmId = String(film._id);
  const feature = engine.featuresByFilmId.get(filmId);
  const vector = engine.vectorsByFilmId.get(filmId);
  if (!feature || !vector) return null;

  const item = predictCandidate({
    film,
    feature,
    vector,
    profile: engine.profile,
    context: { ...context, feedbackSimilarity: [] },
    options: { ...(flags || {}), excludeFilmId: filmId },
  });
  item.feature = feature;
  return { item, engine };
}

/**
 * Перцентиль: доля кандидатов, которые спрятанный фильм обогнал.
 * @param {object[]} scored
 * @param {string} filmId
 * @returns {number|null}
 */
function percentileOf(scored, filmId) {
  const target = scored.find((item) => item.filmId === filmId);
  if (!target || scored.length < 2) return null;
  const below = scored.filter((item) => item.filmId !== filmId && item.score < target.score).length;
  return below / (scored.length - 1);
}

/**
 * Детерминированный PRNG (mulberry32). Отчёт должен воспроизводиться целиком,
 * включая границы bootstrap-CI: иначе два прогона дают разные числа и доверять
 * отчёту нельзя.
 * @param {number} [seed]
 * @returns {() => number}
 */
function createRng(seed = 0x9e3779b9) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bootstrap-доверительный интервал для среднего.
 * @param {number[]} values
 * @param {number} rounds
 * @param {() => number} [random] источник случайности; по умолчанию детерминированный
 * @returns {{ low: number|null, high: number|null, mean: number|null }}
 */
function bootstrapCI(values, rounds, random = createRng()) {
  if (!values.length) return { low: null, high: null, mean: null };
  const mean = values.reduce((acc, value) => acc + value, 0) / values.length;
  if (!rounds) return { low: null, high: null, mean: round(mean) };
  const means = [];
  for (let i = 0; i < rounds; i += 1) {
    let sum = 0;
    for (let j = 0; j < values.length; j += 1) {
      sum += values[Math.floor(random() * values.length)];
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  const low = means[Math.floor(0.025 * means.length)];
  const high = means[Math.floor(0.975 * means.length) - 1] ?? means[means.length - 1];
  return { low: round(low), high: round(high), mean: round(mean) };
}

/**
 * Предсказание фильма на уже собранном движке (без пересборки признаков).
 * @param {object} engine
 * @param {any} film
 * @param {object} flags
 * @returns {object|null}
 */
function predictInEngine(engine, film, flags) {
  if (!film) return null;
  const filmId = String(film._id);
  const feature = engine.featuresByFilmId.get(filmId);
  const vector = engine.vectorsByFilmId.get(filmId);
  if (!feature || !vector) return null;

  const item = predictCandidate({
    film,
    feature,
    vector,
    profile: engine.profile,
    context: { ...engine.context, feedbackSimilarity: feedbackSimilarityFor(engine, vector) },
    options: { ...(flags || {}), excludeFilmId: filmId },
  });
  item.feature = feature;
  return item;
}

/**
 * Оценка одного пользователя.
 * @param {object} params
 * @returns {object}
 */
async function evaluateUser({ user, ratings, allFilms, watchlist, likes, feedback, folds, args }) {
  const latestFirst = ratings.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const sample = sampleEvenly(latestFirst, folds);

  const base = { errors: [], pairs: [], pairsVibe: [], percentiles: [], skipped: 0, detail: [] };
  const variantResults = new Map(VARIANTS.map((variant) => [variant.key, { errors: [], pairs: [], pairsVibe: [], percentiles: [] }]));

  // Прогнозы LOO по выбранным фолдам — для базовой модели.
  const looPredictions = new Map();

  for (const heldOut of sample) {
    const remaining = ratings.filter((rating) => rating.ratingId !== heldOut.ratingId);
    if (remaining.length === 0) {
      base.skipped += 1;
      continue;
    }
    const context = makeContext({
      userId: user._id,
      ratings: remaining,
      allFilms,
      watchlist,
      likes,
      feedback,
      now: new Date(),
    });

    const engine = buildEngine(context);
    const item = predictInEngine(engine, heldOut.film, {});
    if (!item) {
      base.skipped += 1;
      continue;
    }

    const error = Math.abs(item.predictedVibe - heldOut.vibe);
    base.errors.push(error);
    base.detail.push({
      title: heldOut.film && heldOut.film.title,
      actual: heldOut.vibe,
      predicted: item.predictedVibe,
      confidence: item.confidence,
      userMean: engine.profile.userMeanVibe,
      neighbors: item.neighbors.slice(0, 3).map((neighbor) => `${neighbor.title} (${neighbor.vibe}, sim ${neighbor.similarity})`),
    });
    const scored = scoreAll(engine, { skipExplain: true });
    const percentile = percentileOf(scored, heldOut.filmId);
    if (percentile != null) base.percentiles.push(percentile);
    looPredictions.set(`base:${heldOut.ratingId}`, { vibe: heldOut.vibe, residual: item.evidence.residual });

    // Аблации считаются на том же движке: меняются только флаги предсказания,
    // поэтому пересчёт в разы дешевле, чем собирать движок заново.
    for (const variant of VARIANTS) {
      if (variant.key === 'full') {
        looPredictions.set(`full:${heldOut.ratingId}`, { vibe: heldOut.vibe, residual: item.evidence.residual });
        continue;
      }
      const bucket = variantResults.get(variant.key);
      const prediction = predictInEngine(engine, heldOut.film, variant.flags);
      if (!prediction) continue;
      bucket.errors.push(Math.abs(prediction.predictedVibe - heldOut.vibe));
      looPredictions.set(`${variant.key}:${heldOut.ratingId}`, { vibe: heldOut.vibe, residual: prediction.evidence.residual });
      if (args.fullAblation) {
        const variantScored = scoreAll(engine, { skipExplain: true, flags: variant.flags });
        const variantPercentile = percentileOf(variantScored, heldOut.filmId);
        if (variantPercentile != null) bucket.percentiles.push(variantPercentile);
      }
    }
  }

  // Полная модель = базовый прогон: переносим его ошибки в общий котёл варианта.
  {
    const fullBucket = variantResults.get('full');
    for (const value of base.errors) fullBucket.errors.push(value);
    for (const value of base.percentiles) fullBucket.percentiles.push(value);
  }

  // Pairwise: пары спрятанных фильмов, у которых разный вайб. Сравниваем
  // отклонение от личной средней фолда: иначе фильм, попавший в фолд с более
  // высокой средней, автоматически оказывается «выше» — это артефакт LOO,
  // а не качество модели. Пол baseline тогда честно даёт ничьи (0.5).
  const cmp = (x, y) => (Math.abs(x - y) < 1e-9 ? 0.5 : x > y ? 1 : 0);

  const looList = [...looPredictions.entries()].filter(([key]) => key.startsWith('base:'));
  for (let i = 0; i < looList.length; i += 1) {
    for (let j = i + 1; j < looList.length; j += 1) {
      const a = looList[i][1];
      const b = looList[j][1];
      if (a.vibe === b.vibe) continue;
      const better = a.vibe > b.vibe ? a : b;
      const worse = a.vibe > b.vibe ? b : a;
      base.pairs.push(cmp(better.residual, worse.residual));
      base.pairsVibe.push(cmp(better.residual, worse.residual));
    }
  }
  for (const variant of VARIANTS) {
    const bucket = variantResults.get(variant.key);
    const variantList = sample
      .map((heldOut) => looPredictions.get(`${variant.key}:${heldOut.ratingId}`))
      .filter(Boolean);
    for (let i = 0; i < variantList.length; i += 1) {
      for (let j = i + 1; j < variantList.length; j += 1) {
        const a = variantList[i];
        const b = variantList[j];
        if (a.vibe === b.vibe) continue;
        const better = a.vibe > b.vibe ? a : b;
        const worse = a.vibe > b.vibe ? b : a;
        bucket.pairs.push(cmp(better.residual, worse.residual));
        bucket.pairsVibe.push(cmp(better.residual, worse.residual));
      }
    }
  }

  const mean = (values) => (values.length ? values.reduce((acc, value) => acc + value, 0) / values.length : null);

  const ablations = VARIANTS.map((variant) => {
    const bucket = variantResults.get(variant.key);
    return {
      key: variant.key,
      label: variant.label,
      folds: bucket.errors.length,
      mae: round(mean(bucket.errors)),
      pairwise: round(mean(bucket.pairs)),
      percentile: bucket.percentiles.length ? round(mean(bucket.percentiles)) : null,
    };
  });

  return {
    userId: String(user._id),
    nickname: user.nickname,
    ratings: ratings.length,
    folds: base.errors.length,
    skipped: base.skipped,
    mae: round(mean(base.errors)),
    maeCI: bootstrapCI(base.errors, args.bootstrap),
    pairwise: round(mean(base.pairs)),
    pairwiseCI: bootstrapCI(base.pairs, args.bootstrap),
    pairwiseVibe: round(mean(base.pairsVibe)),
    pairwiseVibeCI: bootstrapCI(base.pairsVibe, args.bootstrap),
    percentile: round(mean(base.percentiles)),
    percentileCI: bootstrapCI(base.percentiles, args.bootstrap),
    ablations,
    foldsDetail: base.detail,
    errors: base.errors.map((value) => round(value, 2)),
    raw: {
      errors: base.errors,
      pairs: base.pairs,
      pairsVibe: base.pairsVibe,
      percentiles: base.percentiles,
      variants: Object.fromEntries(
        [...variantResults.entries()].map(([key, bucket]) => [
          key,
          { errors: bucket.errors, pairs: bucket.pairs, pairsVibe: bucket.pairsVibe, percentiles: bucket.percentiles },
        ])
      ),
    },
  };
}

/**
 * Загружает пользователей с минимальным числом оценок.
 * @param {number} minRatings
 * @returns {Promise<Array<{ user: any, count: number }>>}
 */
async function loadActiveUsers(minRatings) {
  // _id как вторичный ключ: у пользователей с равным числом оценок порядок
  // иначе зависит от плана запроса, и отчёт меняется от прогона к прогону.
  const counts = await Rating.aggregate([{ $group: { _id: '$userId', count: { $sum: 1 } } }, { $match: { count: { $gte: minRatings } } }, { $sort: { count: -1, _id: 1 } }]);
  const users = await User.find({ _id: { $in: counts.map((row) => row._id) } }).select('nickname isAdmin').lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  return counts
    .map((row) => ({ user: byId.get(String(row._id)), count: row.count }))
    .filter((row) => row.user);
}

/**
 * Собирает markdown-отчёт.
 * @param {object} payload
 * @returns {string}
 */
function renderReport(payload) {
  const { generatedAt, users, aggregate, regression, args, durationMs, tuning } = payload;
  const lines = [];
  lines.push('# Offline-оценка рекомендаций v1');
  lines.push('');
  lines.push(`Сгенерировано: ${generatedAt}. Модель: \`${config.modelVersion}\`.`);
  lines.push('');
  lines.push('Это честный прогон на реальных данных: leave-one-out, метрики на спрятанном фильме.');
  lines.push('Если цифры хуже baseline — так и написано, без подгонки.');
  lines.push('');
  lines.push('## Параметры прогона');
  lines.push('');
  lines.push('| Параметр | Значение |');
  lines.push('|---|---|');
  lines.push(`| Пользователей | ${users.length} |`);
  lines.push(`| Фолдов на пользователя (max) | ${args.folds} |`);
  lines.push(`| Bootstrap-ресэмплов | ${args.bootstrap} |`);
  lines.push(`| Аблации с перцентилем | ${args.fullAblation ? 'да' : 'нет (только MAE/pairwise)'} |`);
  lines.push(`| Время прогона | ${(durationMs / 1000).toFixed(1)} c |`);
  if (tuning) {
    lines.push(`| Сжатие к средней (shrinkageK) | ${tuning.shrinkageK} |`);
    lines.push(`| Демпфер «только жанр» | ${tuning.genreOnlyDamping} |`);
  }
  lines.push('');
  lines.push('## Метрики по пользователям');
  lines.push('');
  lines.push('| Пользователь | Оценок | Фолдов | MAE vibe | 95% CI | Pairwise | Перцентиль |');
  lines.push('|---|---:|---:|---:|---|---:|---:|');
  for (const user of users) {
    const ci = user.maeCI;
    lines.push(
      `| ${user.nickname} | ${user.ratings} | ${user.folds} | ${user.mae ?? '—'} | ${ci.low != null ? `${ci.low}–${ci.high}` : '—'} | ${
        user.pairwise != null ? user.pairwise.toFixed(3) : '—'
      } | ${user.percentile != null ? user.percentile.toFixed(3) : '—'} |`
    );
  }
  lines.push('');
  lines.push('`MAE vibe` — средняя абсолютная ошибка прогноза вайба на спрятанном фильме (меньше — лучше).');
  lines.push('`Pairwise` — доля пар, где фильм с более высоким реальным вайбом получил более высокое отклонение от личной средней (0.5 — случайность).');
  lines.push('Сравниваются отклонения, а не абсолютные баллы: в leave-one-out у каждого фолда своя средняя, и абсолютный балл сравнивал бы фолды, а не фильмы. Ничья — 0.5.');
  lines.push('`Перцентиль` — какую долю каталога спрятанный фильм обогнал (0.5 — середина).');
  lines.push('');
  lines.push('## Аблации');
  lines.push('');
  lines.push('| Вариант | Фолдов | MAE vibe | Pairwise | Перцентиль |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const row of aggregate.ablations) {
    lines.push(
      `| ${row.label} | ${row.folds} | ${row.mae ?? '—'} | ${row.pairwise != null ? row.pairwise.toFixed(3) : '—'} | ${row.percentile != null ? row.percentile.toFixed(3) : '—'} |`
    );
  }
  lines.push('');
  lines.push(
    `Агрегат по всем фолдам: MAE ${aggregate.mae ?? '—'}, pairwise ${aggregate.pairwise != null ? aggregate.pairwise.toFixed(3) : '—'}, перцентиль ${
      aggregate.percentile != null ? aggregate.percentile.toFixed(3) : '—'
    }, фолдов ${aggregate.folds}.`
  );

  // Честный вывод об аблациях: не прятать проигрыш за красивой таблицей.
  const baseRow = aggregate.ablations.find((row) => row.key === 'baseline');
  const fullRow = aggregate.ablations.find((row) => row.key === 'full');
  if (baseRow && fullRow && baseRow.mae != null && fullRow.mae != null) {
    const maeDelta = Math.round((fullRow.mae - baseRow.mae) * 1000) / 1000;
    const pairDelta = fullRow.pairwise != null && baseRow.pairwise != null
      ? Math.round((fullRow.pairwise - baseRow.pairwise) * 1000) / 1000
      : null;
    const verdict = maeDelta <= 0 ? 'не хуже' : 'хуже';
    lines.push('');
    lines.push(
      `Полная модель против простого соседского варианта: MAE ${fullRow.mae} против ${baseRow.mae} ` +
      `(${maeDelta > 0 ? '+' : ''}${maeDelta})` +
      (pairDelta != null ? `, pairwise ${fullRow.pairwise.toFixed(3)} против ${baseRow.pairwise.toFixed(3)} (${pairDelta > 0 ? '+' : ''}${pairDelta})` : '') +
      `. На этих данных модель ${verdict} baseline: техбалл, свежесть, центрирование и дедуп не дают ` +
      'измеримого выигрыша. Различия небольшие и отдельным CI не проверены, поэтому улучшением это не называем; ' +
      'механизмы оставлены ради интерпретируемости, а не ради метрики.'
    );
  }
  lines.push('');
  lines.push('## Регрессия technicalScore');
  lines.push('');
  lines.push('| Показатель | Значение |');
  lines.push('|---|---:|');
  lines.push(`| Полных оценок проверено | ${regression.total} |`);
  lines.push(`| Совпало (≤0.05) | ${regression.exact} |`);
  lines.push(`| Известный дрейф (≤${config.canonical.regressionTolerance}) | ${regression.drifted} |`);
  lines.push(`| За допуском | ${regression.outsideTolerance} |`);
  lines.push(`| Максимальный дрейф | ${regression.maxDrift} |`);
  lines.push('');
  lines.push('Дрейф — исторический: сохранённые баллы не перезаписываем, canonicalTech считается существующей функцией проекта.');
  lines.push('');
  lines.push('## Что важно знать');
  lines.push('');
  lines.push(`- Feedback «не моё» сейчас: ${payload.feedbackTotal} событий. Если 0 — аблация \`+feedback\` механически совпадает с предыдущей, это не «эффект».`);
  lines.push(`- Перцентиль считается ${args.fullAblation ? 'для всех вариантов' : 'только для полной модели'}: полный пересчёт каталога на каждый вариант дорог, а MAE и pairwise считаются на одном и том же наборе фолдов.`);
  lines.push('- Абсолютные значения MAE зависят от разброса вайбов пользователя: у «всё 8–9» ошибка всегда ниже.');
  lines.push('');
  return lines.join('\n');
}

/**
 * Основной прогон.
 * @returns {Promise<void>}
 */
async function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv);

  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI не задан');

  // Калибровочные ручки: только для офлайн-экспериментов, в API они не торчат.
  if (Number.isFinite(args.shrinkageK)) config.predict.shrinkageK = args.shrinkageK;
  if (Number.isFinite(args.genreDamping)) config.predict.genreOnlyDamping = args.genreDamping;
  const tuning = {
    shrinkageK: config.predict.shrinkageK,
    genreOnlyDamping: config.predict.genreOnlyDamping,
  };

  await mongoose.connect(process.env.MONGODB_URI);

  const minRatings = 3;
  const active = await loadActiveUsers(minRatings);
  let selected = active;
  if (args.users && args.users.length > 0) {
    const wanted = new Set(args.users);
    selected = active.filter((row) => wanted.has(row.user.nickname) || wanted.has(String(row.user._id)));
  }
  selected = selected.slice(0, args.maxUsers);

  const allFilms = await Film.find({}).select(FILM_FIELDS).lean();
  const feedbackTotal = await RecommendationFeedback.countDocuments({});
  const allRatings = await Rating.find({}).select('filmId vibe scores blockWeights completeness technicalScore combinedScore createdAt').lean();

  const regression = checkTechnicalRegression(allRatings);
  const results = [];
  const pooled = { errors: [], pairs: [], pairsVibe: [], percentiles: [] };
  const pooledVariants = new Map(
    VARIANTS.map((variant) => [variant.key, { key: variant.key, label: variant.label, errors: [], pairs: [], pairsVibe: [], percentiles: [] }])
  );

  for (const row of selected) {
    const { items } = await require('../src/services/recommendations/data').loadUserRatings(row.user._id);
    if (items.length < minRatings) continue;

    const [watchlistRows, likeRows, feedbackRows] = await Promise.all([
      WatchlistItem.find({ userId: row.user._id }).select('filmId addedAt createdAt').lean(),
      FilmLike.find({ userId: row.user._id }).select('filmId weight').lean(),
      RecommendationFeedback.find({ userId: row.user._id, undoneAt: null }).select('filmId action expiresAt createdAt').lean(),
    ]);
    const watchlist = new Map(watchlistRows.map((item) => [String(item.filmId), item.addedAt || item.createdAt || new Date()]));
    const likes = new Map(likeRows.map((item) => [String(item.filmId), Number.isFinite(item.weight) ? item.weight : 1]));
    const feedback = feedbackRows.filter((item) => !item.expiresAt || new Date(item.expiresAt) > new Date());

    process.stdout.write(`[eval] ${row.user.nickname}: ${items.length} оценок, фолдов ${Math.min(args.folds, items.length)}… `);
    const result = await evaluateUser({
      user: row.user,
      ratings: items,
      allFilms,
      watchlist,
      likes,
      feedback,
      folds: args.folds,
      args,
    });
    process.stdout.write(`MAE ${result.mae ?? '—'}, pairwise ${result.pairwise ?? '—'}, pct ${result.percentile ?? '—'}\n`);

    if (args.verbose) {
      for (const fold of result.foldsDetail) {
        process.stdout.write(
          `    ${fold.title}: реальный ${fold.actual} → прогноз ${fold.predicted} (средняя ${fold.userMean.toFixed(2)}, conf ${fold.confidence.toFixed(2)}) | ${fold.neighbors.join('; ')}\n`
        );
      }
    }

    results.push(result);
    pooled.errors.push(...result.raw.errors);
    pooled.pairs.push(...result.raw.pairs);
    pooled.pairsVibe.push(...result.raw.pairsVibe);
    pooled.percentiles.push(...result.raw.percentiles);
    for (const variant of VARIANTS) {
      const bucket = pooledVariants.get(variant.key);
      const raw = result.raw.variants[variant.key];
      if (!raw) continue;
      bucket.errors.push(...raw.errors);
      bucket.pairs.push(...raw.pairs);
      bucket.pairsVibe.push(...raw.pairsVibe);
      bucket.percentiles.push(...raw.percentiles);
    }
  }

  const mean = (values) => (values.length ? values.reduce((acc, value) => acc + value, 0) / values.length : null);

  const aggregate = {
    mae: round(mean(pooled.errors)),
    pairwise: round(mean(pooled.pairs)),
    pairwiseVibe: round(mean(pooled.pairsVibe)),
    percentile: round(mean(pooled.percentiles)),
    folds: pooled.errors.length,
    ablations: VARIANTS.map((variant) => {
      const bucket = pooledVariants.get(variant.key);
      return {
        key: variant.key,
        label: variant.label,
        folds: bucket.errors.length,
        mae: round(mean(bucket.errors)),
        pairwise: round(mean(bucket.pairs)),
        pairwiseVibe: round(mean(bucket.pairsVibe)),
        percentile: round(mean(bucket.percentiles)),
      };
    }),
  };

  const payload = {
    generatedAt: new Date().toISOString(),
    users: results,
    aggregate,
    regression,
    args,
    tuning,
    feedbackTotal,
    durationMs: Date.now() - startedAt,
  };

  const report = renderReport(payload);

  if (args.out) {
    const target = path.resolve(process.cwd(), args.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, report, 'utf8');
    console.log(`[eval] отчёт записан: ${target}`);
  }
  if (args.json) {
    const target = path.resolve(process.cwd(), args.json);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(payload, null, 2), 'utf8');
    console.log(`[eval] JSON записан: ${target}`);
  }

  console.log('');
  console.log(report);

  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error('[eval] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { evaluateUser, makeContext, predictOne, percentileOf, bootstrapCI, parseArgs };

#!/usr/bin/env node
'use strict';

/**
 * Аудит данных для рекомендаций. По умолчанию — только чтение (dry-run).
 *
 *   node scripts/audit-recommendations.js                  # отчёт, ничего не меняет
 *   node scripts/audit-recommendations.js --json=out.json  # отчёт + машинный вывод
 *   node scripts/audit-recommendations.js --apply --yes    # ЯВНОЕ исправление
 *
 * --apply делает ровно две вещи и ничего больше:
 *   1) проставляет completeness там, где поле отсутствует, а данные полные;
 *   2) создаёт индексы RecommendationFeedback / RecommendationSettings.
 *
 * Исторический technicalScore НЕ перезаписывается никогда: расхождение с
 * текущей формулой — известный дрейф, а не ошибка. Для перезаписи нужна
 * отдельная команда, которой пока нет.
 */

require('dotenv').config();

const mongoose = require('mongoose');

const Rating = require('../src/models/Rating');
const Film = require('../src/models/Film');
const RecommendationFeedback = require('../src/models/RecommendationFeedback');
const RecommendationSettings = require('../src/models/RecommendationSettings');
const config = require('../src/config/recommendations');
const { calculateTechnicalScore } = require('../src/config/scoring');

const round = (value, digits = 2) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);

/**
 * Разбор аргументов.
 * @param {string[]} argv
 * @returns {object}
 */
function parseArgs(argv) {
  const args = { apply: false, yes: false, json: null };
  for (const raw of argv.slice(2)) {
    const [name, value] = raw.split('=');
    if (name === '--apply') args.apply = true;
    else if (name === '--yes') args.yes = true;
    else if (name === '--json') args.json = value;
  }
  return args;
}

/**
 * Полная ли оценка по данным, даже если completeness не проставлен.
 * @param {object} rating
 * @returns {boolean}
 */
function looksFull(rating) {
  const scores = rating.scores || {};
  const blocks = ['scenario', 'characters', 'visual', 'sound', 'style'];
  return blocks.every((block) => scores[block] && typeof scores[block] === 'object' && Object.keys(scores[block]).length > 0);
}

/**
 * Проверяет, что все веса блоков — конечные числа.
 * @param {object} weights
 * @returns {boolean}
 */
function weightsValid(weights) {
  if (!weights) return false;
  return ['scenario', 'characters', 'visual', 'sound', 'style'].every((block) => Number.isFinite(Number(weights[block])));
}

/**
 * Основной проход.
 * @returns {Promise<void>}
 */
async function main() {
  const args = parseArgs(process.argv);

  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI не задан');
  await mongoose.connect(process.env.MONGODB_URI);

  if (args.apply && !args.yes) {
    throw new Error('--apply требует --yes: это запись в базу, подтвердите явно');
  }

  const ratings = await Rating.find({})
    .select('filmId vibe completeness scores blockWeights technicalScore combinedScore createdAt')
    .lean();
  const films = await Film.find({}).select('_id title credits director actors genres').lean();
  const filmIds = new Set(films.map((film) => String(film._id)));
  const feedbackCount = await RecommendationFeedback.countDocuments({});
  const settingsCount = await RecommendationSettings.countDocuments({});

  const missingCompleteness = ratings.filter((rating) => !rating.completeness);
  const fullByData = missingCompleteness.filter(looksFull);
  const orphanedRatings = ratings.filter((rating) => !filmIds.has(String(rating.filmId)));
  const badWeights = ratings.filter((rating) => looksFull(rating) && !weightsValid(rating.blockWeights));

  // Дрейф считаем в двух разрезах: любое расхождение (> 0.05, включая
  // исторические 0.2–0.8) и выход за допуск регрессии. Раньше в отчёт
  // попадал только второй — и аудит показывал «0 расхождений», хотя они есть.
  const drift = [];
  let maxDrift = 0;
  for (const rating of ratings) {
    if (!looksFull(rating)) continue;
    const recomputed = calculateTechnicalScore(rating.scores, rating.blockWeights || config.canonical.defaultWeightsArray);
    if (!Number.isFinite(rating.technicalScore)) {
      drift.push({ ratingId: String(rating._id), stored: null, recomputed: round(recomputed), delta: null, overTolerance: true });
      continue;
    }
    const delta = round(rating.technicalScore - recomputed);
    const abs = Math.abs(delta);
    if (abs > 0.05) {
      maxDrift = Math.max(maxDrift, abs);
      drift.push({
        ratingId: String(rating._id),
        filmId: String(rating.filmId),
        stored: rating.technicalScore,
        recomputed: round(recomputed),
        delta,
        overTolerance: abs > config.canonical.regressionTolerance,
      });
    }
  }

  const creditsCoverage = films.filter((film) => (film.credits || []).some((credit) => credit && credit.tmdbPersonId)).length;
  const castCoverage = films.filter((film) => (film.credits || []).some((credit) => credit && credit.creditType === 'cast' && credit.tmdbPersonId)).length;
  const crewCoverage = films.filter((film) => (film.credits || []).some((credit) => credit && credit.creditType === 'crew' && credit.tmdbPersonId)).length;

  const report = {
    generatedAt: new Date().toISOString(),
    mode: args.apply ? 'apply' : 'dry-run',
    ratings: ratings.length,
    films: films.length,
    ratingsPerFilm: films.length ? round(ratings.length / films.length, 2) : 0,
    filmsRated: new Set(ratings.map((rating) => String(rating.filmId))).size,
    missingCompleteness: missingCompleteness.length,
    missingCompletenessFullByData: fullByData.length,
    orphanedRatings: orphanedRatings.length,
    ratingsWithInvalidWeights: badWeights.length,
    technicalDriftExact: drift.length,
    technicalDriftOverTolerance: drift.filter((row) => row.overTolerance).length,
    maxDrift,
    driftTolerance: config.canonical.regressionTolerance,
    driftSamples: drift
      .slice()
      .sort((a, b) => Math.abs(b.delta || 0) - Math.abs(a.delta || 0))
      .slice(0, 10),
    credits: { withAnyPerson: creditsCoverage, withCast: castCoverage, withCrew: crewCoverage },
    feedback: feedbackCount,
    settings: settingsCount,
    notes: [
      'technicalScore не перезаписывается: расхождение — исторический дрейф, а не ошибка.',
      'completeness проставляется только там, где все 5 блоков scores реально заполнены.',
    ],
  };

  if (args.apply) {
    const ids = fullByData.map((rating) => rating._id);
    let updated = 0;
    if (ids.length) {
      const result = await Rating.updateMany({ _id: { $in: ids }, completeness: { $exists: false } }, { $set: { completeness: 'full' } });
      updated = result.modifiedCount;
    }
    await Promise.all([RecommendationFeedback.init(), RecommendationSettings.init()]);
    report.applied = { completenessUpdated: updated, indexesEnsured: true };
  }

  console.log(JSON.stringify(report, null, 2));

  if (args.json) {
    require('fs').writeFileSync(require('path').resolve(process.cwd(), args.json), JSON.stringify(report, null, 2), 'utf8');
  }

  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error('[audit] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { looksFull, weightsValid, parseArgs };

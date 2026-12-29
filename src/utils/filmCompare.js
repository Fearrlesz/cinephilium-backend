// Сравнение двух оценок одного фильма («дуэль вкусов»).
//
// Чистая логика без Mongo и Express: её используют API сравнения
// (GET /api/films/:id/compare/:userId), OG-карточка (/api/og/duel/...)
// и тесты.
//
// Что с чем сравнивается:
// - vibe (1–10) есть у любой оценки — и vibe, и full. Поэтому вайб
//   сравнивается всегда, когда оба оценили фильм;
// - technicalScore/combinedScore (10–100), средние по 5 блокам и 15 критериев
//   есть только у полной оценки. Если хотя бы одна сторона — vibe-оценка,
//   эти оси остаются null: подставлять туда средние фильма или нули нельзя
//   (DECISION 2A: 0 = «не вычислено»).
//
// «Совпадение» (agreement) — честная доля от шкалы 1–10: 100% при полном
// совпадении всех сравниваемых метрик, 0% при разнице в 9 баллов по каждой.
// При обеих полных оценках метрик 16 (15 критериев + вайб), иначе 1 (вайб).

const { BLOCK_CRITERIA, roundTenth } = require('../config/scoring');

const BLOCK_LABELS = {
  scenario:   'Сюжет',
  characters: 'Персонажи',
  visual:     'Визуал',
  sound:      'Звук',
  style:      'Стиль'
};

const BLOCK_KEYS = Object.keys(BLOCK_CRITERIA);
const VIBE_SCALE_RANGE = 9; // 1..10 → максимальная разница 9

function isFull(rating) {
  // DECISION 2A: отсутствие completeness у легаси-документа читается как full.
  return (rating?.completeness || 'full') === 'full';
}

function winnerOfDiff(diff) {
  if (diff > 0) return 'a';
  if (diff < 0) return 'b';
  return 'tie';
}

/** Ось сравнения: a/b, знаковая разница (a − b) и победитель. */
function buildAxis(a, b) {
  const left = roundTenth(Number(a));
  const right = roundTenth(Number(b));
  const diff = roundTenth(left - right);
  return { a: left, b: right, diff, winner: winnerOfDiff(diff) };
}

/**
 * Средние по блокам из scores полной оценки. Если хотя бы одному критерию
 * не хватает корректного числа — возвращаем null: полной оценки фактически нет.
 */
function rawBlockAverages(rating) {
  const scores = rating?.scores;
  if (!scores) return null;

  const averages = {};
  for (const [block, criteria] of Object.entries(BLOCK_CRITERIA)) {
    let sum = 0;
    for (const criterion of criteria) {
      const value = Number(scores?.[block]?.[criterion]);
      if (!Number.isFinite(value) || value < 1 || value > 10) return null;
      sum += value;
    }
    averages[block] = sum / criteria.length;
  }
  return averages;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Сравнивает две оценки одного фильма.
 *
 * @param {object|null} ratingA оценка пользователя A (обычно зритель)
 * @param {object|null} ratingB оценка пользователя B (с кем сравниваем)
 * @returns {null|object} null, если хотя бы одной оценки нет
 */
function compareRatings(ratingA, ratingB) {
  if (!ratingA || !ratingB) return null;

  const vibeA = numberOrNull(ratingA.vibe);
  const vibeB = numberOrNull(ratingB.vibe);
  if (vibeA === null || vibeB === null) return null;

  const vibe = buildAxis(vibeA, vibeB);
  const metrics = [{ a: vibe.a, b: vibe.b }];

  let technical = null;
  let combined = null;
  let blocks = null;
  let criteria = null;

  const bothFull = isFull(ratingA) && isFull(ratingB);
  if (bothFull) {
    const averagesA = rawBlockAverages(ratingA);
    const averagesB = rawBlockAverages(ratingB);

    if (averagesA && averagesB) {
      blocks = [];
      criteria = [];

      for (const [block, names] of Object.entries(BLOCK_CRITERIA)) {
        const diff = roundTenth(averagesA[block] - averagesB[block]);
        blocks.push({
          key: block,
          label: BLOCK_LABELS[block] || block,
          a: roundTenth(averagesA[block]),
          b: roundTenth(averagesB[block]),
          diff,
          winner: winnerOfDiff(diff)
        });

        for (const criterion of names) {
          const left = roundTenth(Number(ratingA.scores[block][criterion]));
          const right = roundTenth(Number(ratingB.scores[block][criterion]));
          const criterionDiff = roundTenth(left - right);
          criteria.push({
            block,
            key: criterion,
            a: left,
            b: right,
            diff: criterionDiff,
            winner: winnerOfDiff(criterionDiff)
          });
          metrics.push({ a: left, b: right });
        }
      }

      const technicalA = numberOrNull(ratingA.technicalScore);
      const technicalB = numberOrNull(ratingB.technicalScore);
      if (technicalA !== null && technicalB !== null) {
        technical = buildAxis(technicalA, technicalB);
      }

      const combinedA = numberOrNull(ratingA.combinedScore);
      const combinedB = numberOrNull(ratingB.combinedScore);
      if (combinedA !== null && combinedB !== null) {
        combined = buildAxis(combinedA, combinedB);
      }
    }
  }

  const fullComparison = Boolean(blocks && criteria && combined);

  let absDiffSum = 0;
  let exact = 0;
  for (const metric of metrics) {
    const difference = Math.abs(metric.a - metric.b);
    absDiffSum += difference;
    if (difference === 0) exact += 1;
  }

  const meanAbsDiff = absDiffSum / metrics.length;
  const agreement = Math.max(
    0,
    Math.min(100, Math.round(100 * (1 - meanAbsDiff / VIBE_SCALE_RANGE)))
  );

  // Кто выше в целом: при обеих полных оценках — по combined, иначе по вайбу.
  const leaderAxis = fullComparison ? combined : vibe;
  const leader = {
    side: leaderAxis.winner,
    diff: Math.abs(leaderAxis.diff),
    basis: fullComparison ? 'combined' : 'vibe'
  };

  return {
    basis: fullComparison ? 'full' : 'vibe',
    agreement,
    compared: metrics.length,
    exact,
    vibe,
    technical: fullComparison ? technical : null,
    combined: fullComparison ? combined : null,
    blocks: fullComparison ? blocks : null,
    criteria: fullComparison ? criteria : null,
    leader
  };
}

module.exports = {
  BLOCK_LABELS,
  BLOCK_KEYS,
  compareRatings
};

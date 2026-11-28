// Денормализованная статистика фильма (C1).
//
// DECISION: C1/recompute — при записи оценки затронутый фильм пересчитывается
// одной агрегацией по ratings (weight != 0), а не инкрементом на дельту.
// Причины: инкремент требует знать старое и новое значение одновременно, а
// источников записи много (create/upsert/updateMany/delete + прямые записи в
// тестах и скриптах); полный пересчёт идемпотентен, не накапливает дрейф и
// совпадает с scripts/reconcile-film-stats.js. Цена — проход по оценкам одного
// фильма на запись, а не на каждое чтение каталога/топа.
//
// DECISION: C1/revision — пересчёты одного фильма могут пересечься: агрегат A
// прочитал оценки до записи B, а записал после. Поэтому каждый пересчёт берёт
// номер ревизии на Film, а записывает результат только если ревизия не
// изменилась. Выигрывает последний начатый пересчёт, и в stats не остаётся
// результата, посчитанного по устаревшему снимку.

const mongoose = require('mongoose');

const STAT_FIELDS = Object.freeze([
  'averageTechnical',
  'averageCombined',
  'averageVibe',
  'votesCount',
  'vibesCount',
  'fullCount'
]);

const EMPTY_STATS = Object.freeze({
  averageTechnical: null,
  averageCombined: null,
  averageVibe: null,
  votesCount: 0,
  vibesCount: 0,
  fullCount: 0
});

function objectIdOf(value) {
  if (value instanceof mongoose.Types.ObjectId) return value;
  return new mongoose.Types.ObjectId(String(value));
}

function emptyStats() {
  return { ...EMPTY_STATS };
}

/**
 * Считает статистику фильма по ratings. Возвращает несокруглённые средние:
 * округление — дело слоя ответа. Нет ни одной оценки с weight != 0 — средние
 * null, счётчики 0 (null, а не 0: «числа нет», см. DECISION B2/6.1).
 */
async function computeFilmStats(filmId) {
  const Rating = require('../models/Rating');

  const [row] = await Rating.aggregate([
    // weight: { $ne: 0 } — анти-накрутка: помеченные оценки не входят ни в одно
    // среднее и ни в один счётчик. Фильтр не убирать.
    { $match: { filmId: objectIdOf(filmId), weight: { $ne: 0 } } },
    {
      $project: {
        // Миграция P1 проставила completeness, но восстановление из старого
        // бэкапа не должно превращать полные оценки в vibe.
        completeness: { $ifNull: ['$completeness', 'full'] },
        vibe: 1,
        technicalScore: 1,
        combinedScore: 1
      }
    },
    {
      $group: {
        _id: null,
        // Вайб есть у всех, у кого есть мнение, поэтому средний — по всем.
        averageVibe: { $avg: '$vibe' },
        // Технический и комбинированный — только по полным. $avg игнорирует
        // null, поэтому знаменатель — число полных с непустым баллом.
        averageTechnical: {
          $avg: { $cond: [{ $eq: ['$completeness', 'full'] }, '$technicalScore', null] }
        },
        averageCombined: {
          $avg: { $cond: [{ $eq: ['$completeness', 'full'] }, '$combinedScore', null] }
        },
        votesCount: { $sum: 1 },
        vibesCount: { $sum: { $cond: [{ $eq: ['$completeness', 'vibe'] }, 1, 0] } },
        fullCount: { $sum: { $cond: [{ $eq: ['$completeness', 'full'] }, 1, 0] } }
      }
    }
  ]);

  if (!row) return emptyStats();

  return {
    averageTechnical: row.averageTechnical ?? null,
    averageCombined: row.averageCombined ?? null,
    averageVibe: row.averageVibe ?? null,
    votesCount: row.votesCount || 0,
    vibesCount: row.vibesCount || 0,
    fullCount: row.fullCount || 0
  };
}

function statsSet(stats, updatedAt) {
  const set = {};
  for (const field of STAT_FIELDS) set[`stats.${field}`] = stats[field];
  set['stats.updatedAt'] = updatedAt;
  return set;
}

/**
 * Пересчитывает stats одного фильма с защитой от гонки (revision-CAS).
 * Фильма нет — null (оценка могла прийти на удалённый фильм).
 */
async function recomputeFilmStats(filmId) {
  const Film = require('../models/Film');
  const _id = objectIdOf(filmId);

  // Сырая коллекция обходит select:false у revision и не тянет документ
  // целиком. Драйвер может вернуть и документ, и { value } — как в
  // consumeVibeSlot (ratings.routes.js).
  const raw = await Film.collection.findOneAndUpdate(
    { _id },
    { $inc: { 'stats.revision': 1 } },
    { returnDocument: 'after', projection: { 'stats.revision': 1 } }
  );
  const token = raw?.value ?? raw;
  if (!token) return null;

  const revision = token.stats?.revision ?? 0;
  const stats = await computeFilmStats(_id);
  const updatedAt = new Date();

  // revision в $set не входит: иначе пересчёт затрёт чужой инкремент и сам
  // себя пропустит по условию.
  await Film.updateOne(
    { _id, 'stats.revision': revision },
    { $set: statsSet(stats, updatedAt) }
  );

  return { ...stats, updatedAt };
}

/**
 * Пересчёт нескольких фильмов. Ошибки не пробрасываются: статистика — не
 * критичная часть записи оценки, и падать из-за неё нельзя. Но и молчать
 * нельзя — иначе дрейф stats никто не заметит.
 */
async function recomputeFilmStatsFor(filmIds = []) {
  const unique = new Map();
  for (const id of filmIds) {
    if (id) unique.set(String(id), id);
  }

  await Promise.all([...unique.values()].map(async id => {
    try {
      await recomputeFilmStats(id);
    } catch (error) {
      console.error('[rating-stats] не удалось пересчитать статистику фильма', String(id), error.message);
    }
  }));
}

function sameStats(stored, want) {
  // Нет объекта stats вовсе — старый документ, его нужно материализовать даже
  // если все счётчики нулевые.
  if (!stored || typeof stored !== 'object') return false;

  for (const field of STAT_FIELDS) {
    // Поле должно быть материализовано даже нулём/null: иначе старый документ
    // с частичным stats никогда не догонит схему.
    if (!Object.prototype.hasOwnProperty.call(stored, field)) return false;

    const actual = stored[field];
    const expected = want[field];
    if (expected === null) {
      if (actual !== null && actual !== undefined) return false;
    } else if ((actual ?? 0) !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * Сверка stats всех (или указанных) фильмов с фактическими ratings.
 * По образцу reconcile-film-likes: dry-run только считает расхождения.
 */
async function reconcileFilmStats({ dryRun = false, logger = console, filmIds = null } = {}) {
  const Film = require('../models/Film');

  const filter = filmIds ? { _id: { $in: filmIds.map(objectIdOf) } } : {};
  const cursor = Film.find(filter).select('_id stats').lean().cursor();

  let films = 0;
  let mismatched = 0;
  let fixed = 0;

  for await (const film of cursor) {
    films += 1;
    const want = await computeFilmStats(film._id);
    if (sameStats(film.stats, want)) continue;

    mismatched += 1;
    if (!dryRun) {
      await Film.updateOne({ _id: film._id }, { $set: statsSet(want, new Date()) });
      fixed += 1;
    }
  }

  logger.log(
    `[reconcile-film-stats] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `films=${films}, расхождений=${mismatched}` +
    (dryRun ? '' : `, исправлено=${fixed}`)
  );

  return { dryRun, films, mismatched, fixed };
}

module.exports = {
  STAT_FIELDS,
  computeFilmStats,
  recomputeFilmStats,
  recomputeFilmStatsFor,
  reconcileFilmStats
};

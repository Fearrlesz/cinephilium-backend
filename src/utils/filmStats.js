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

// DECISION: C1/concurrency — массовые пересчёты (анти-накрутка, deleteMany)
// не должны держать в полёте по агрегации на каждый фильм: пул соединений
// (100 по умолчанию) встанет в очередь, и запросы начнут падать по таймауту.
// Батчи ограничивают число одновременных агрегаций, не меняя результат.
const CONCURRENCY = 20;

// Опция query-middleware Rating: вызывающий сам пересчитывает stats батчем
// (анти-накрутка). Без неё Rating.updateMany сделает неявный пересчёт через
// хуки, и работа будет продублирована.
const SKIP_FILM_STATS_HOOKS = 'skipFilmStatsHooks';

/**
 * Прогоняет items через worker не более concurrency одновременно.
 * Без внешних зависимостей: несколько «дорожек» делят общий курсор.
 * Порядок результатов повторяет порядок items; ошибка worker отклоняет весь
 * прогон — вызывающий сам решает, как её учесть.
 */
async function runInBatches(items, concurrency, worker) {
  const list = Array.from(items);
  const limit = Math.max(1, Math.floor(Number(concurrency)) || 1);
  const results = new Array(list.length);
  let next = 0;

  async function lane() {
    while (next < list.length) {
      const index = next;
      next += 1;
      results[index] = await worker(list[index], index);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, list.length) }, lane)
  );

  return results;
}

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
 * Пересчёт нескольких фильмов с ограниченной конкурентностью.
 *
 * Ошибки не пробрасываются: статистика — не критичная часть записи оценки, и
 * падать из-за неё нельзя. Но и молчать нельзя — иначе дрейф stats никто не
 * заметит, поэтому ошибки собираются и логируются одной строкой.
 *
 * Возвращает { ok, failed, ids }: число успешных пересчётов, число ошибок и
 * список уникальных filmId, которые пытались пересчитать.
 */
async function recomputeFilmStatsFor(filmIds = []) {
  const unique = new Map();
  for (const id of filmIds) {
    if (id) unique.set(String(id), id);
  }
  const ids = [...unique.values()];

  const errors = [];
  let ok = 0;

  await runInBatches(ids, CONCURRENCY, async id => {
    try {
      await recomputeFilmStats(id);
      ok += 1;
    } catch (error) {
      errors.push({ id: String(id), message: error.message });
    }
  });

  if (errors.length) {
    console.error(`[rating-stats] не удалось пересчитать ${errors.length} фильмов`);
  }

  return { ok, failed: errors.length, ids };
}

/**
 * CAS-фильтр по ревизии для пакетного update. Документ мог быть создан до
 * появления stats.revision: поля нет, но для CAS это та же нулевая ревизия.
 */
function revisionCasFilter(revision) {
  if (revision !== 0) return { 'stats.revision': revision };
  return {
    $or: [
      { 'stats.revision': 0 },
      { 'stats.revision': { $exists: false } }
    ]
  };
}

/**
 * Групповой пересчёт: одна агрегация на все фильмы и один bulkWrite.
 *
 * Нужен для Rating.updateMany/deleteMany, где затронуты сотни фильмов: N
 * отдельных recomputeFilmStats превращаются в N агрегаций. Здесь агрегация
 * одна, а revision-CAS остаётся пакетным: ревизии читаются до агрегации, и
 * update выполняется только если за время расчёта их никто не сдвинул —
 * тот же инвариант, что и у одиночного пересчёта.
 *
 * Ошибки, как и в recomputeFilmStatsFor, не пробрасываются наружу.
 */
async function recomputeFilmStatsBulk(filmIds = []) {
  const Film = require('../models/Film');
  const Rating = require('../models/Rating');

  const unique = new Map();
  for (const id of filmIds) {
    if (id) unique.set(String(id), id);
  }
  const ids = [...unique.values()];
  if (ids.length === 0) return { ok: 0, failed: 0, ids };

  try {
    const objectIds = ids.map(objectIdOf);

    // Сырая коллекция: stats.revision — select:false.
    const films = await Film.collection.find(
      { _id: { $in: objectIds } },
      { projection: { 'stats.revision': 1 } }
    ).toArray();

    const revisions = new Map();
    for (const film of films) {
      revisions.set(String(film._id), film.stats?.revision ?? 0);
    }

    // Одна агрегация: строки только по фильмам, у которых есть оценки с
    // weight != 0. Остальным (в т.ч. без оценок) ниже достанутся EMPTY_STATS.
    const grouped = await Rating.aggregate([
      { $match: { filmId: { $in: objectIds }, weight: { $ne: 0 } } },
      {
        $project: {
          filmId: 1,
          completeness: { $ifNull: ['$completeness', 'full'] },
          vibe: 1,
          technicalScore: 1,
          combinedScore: 1
        }
      },
      {
        $group: {
          _id: '$filmId',
          averageVibe: { $avg: '$vibe' },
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

    const byFilm = new Map();
    for (const row of grouped) {
      byFilm.set(String(row._id), {
        averageTechnical: row.averageTechnical ?? null,
        averageCombined: row.averageCombined ?? null,
        averageVibe: row.averageVibe ?? null,
        votesCount: row.votesCount || 0,
        vibesCount: row.vibesCount || 0,
        fullCount: row.fullCount || 0
      });
    }

    const updatedAt = new Date();
    const ops = [];
    for (const id of objectIds) {
      const key = String(id);
      // Фильма нет — как null в одиночном пересчёте.
      if (!revisions.has(key)) continue;
      const stats = byFilm.get(key) ?? emptyStats();
      ops.push({
        updateOne: {
          filter: { _id: id, ...revisionCasFilter(revisions.get(key)) },
          // $inc и $set в одном update: CAS-фильтр проверяет ревизию, $inc её
          // двигает, $set пишет stats.*. revision в statsSet не входит.
          update: {
            $inc: { 'stats.revision': 1 },
            $set: statsSet(stats, updatedAt)
          }
        }
      });
    }

    if (ops.length) await Film.bulkWrite(ops, { ordered: false });

    return { ok: ops.length, failed: 0, ids };
  } catch (error) {
    console.error(`[rating-stats] не удалось пересчитать ${ids.length} фильмов`);
    return { ok: 0, failed: ids.length, ids };
  }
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
 *
 * DECISION: C1/reconcile-cas — запись идёт под тем же revision-CAS, что и у
 * recomputeFilmStats. Пока идёт агрегация по фильму, живой пользователь может
 * поставить оценку и запустить свой пересчёт; без CAS reconcile записал бы
 * снимок, посчитанный до этой оценки, и затёр свежий stats. Проигранный CAS —
 * не ошибка: конкурентный пересчёт уже записал более новый результат, поэтому
 * такой фильм не считается «исправленным» этим прогоном.
 *
 * progressEvery — частота строк прогресса (по умолчанию каждые 1000 фильмов):
 * полная сверка каталога идёт минутами, и без прогресса не видно, зависла ли
 * она.
 */
async function reconcileFilmStats({
  dryRun = false,
  logger = console,
  filmIds = null,
  progressEvery = 1000
} = {}) {
  const Film = require('../models/Film');

  const filter = filmIds ? { _id: { $in: filmIds.map(objectIdOf) } } : {};
  // Сырая коллекция, а не Film.find(): stats.revision — select:false, а для
  // CAS нужна ревизия, прочитанная вместе со stats в том же документе.
  // FindCursor сам итерируемый: каталог бывает большим, в память не тянем.
  const cursor = Film.collection.find(filter, { projection: { stats: 1 } });
  const width = Math.max(1, Math.floor(Number(progressEvery)) || 1000);

  let films = 0;
  let mismatched = 0;
  let fixed = 0;

  for await (const film of cursor) {
    films += 1;
    const revision = film.stats?.revision ?? 0;
    const want = await computeFilmStats(film._id);

    // Расхождение — фактическое несовпадение посчитанного и сохранённого, а
    // не сам факт прохода по фильму.
    if (!sameStats(film.stats, want)) {
      mismatched += 1;
      if (!dryRun) {
        const result = await Film.updateOne(
          { _id: film._id, ...revisionCasFilter(revision) },
          {
            // $inc в одном update с $set: CAS проверяет ревизию, $inc двигает
            // её для следующего пересчёта, $set пишет stats.*.
            $inc: { 'stats.revision': 1 },
            $set: statsSet(want, new Date())
          }
        );
        if ((result.modifiedCount ?? result.nModified ?? 0) > 0) fixed += 1;
      }
    }

    if (logger && films % width === 0) {
      logger.log(
        `[reconcile-film-stats] проверено ${films} фильмов, ` +
        `расхождений ${mismatched}, исправлено ${fixed}`
      );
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
  CONCURRENCY,
  SKIP_FILM_STATS_HOOKS,
  STAT_FIELDS,
  computeFilmStats,
  recomputeFilmStats,
  recomputeFilmStatsFor,
  recomputeFilmStatsBulk,
  reconcileFilmStats
};

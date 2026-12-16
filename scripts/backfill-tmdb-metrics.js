#!/usr/bin/env node
/**
 * Бэкфилл метрик TMDB (tmdbPopularity / tmdbVoteAverage / tmdbVoteCount) у
 * старого каталога.
 *
 * Запускается ЛОКАЛЬНО (не на Layero: 256 МБ RAM и один процесс не для
 * ручных прогонов по каталогу). Скрипт делает по одному запросу
 * GET /movie/{id}?language=ru-RU без append_to_response — только метрики,
 * без credits/videos/images.
 *
 * Запуск:
 *   node scripts/backfill-tmdb-metrics.js --dry-run --limit 5   # план
 *   node scripts/backfill-tmdb-metrics.js --apply               # запись
 *
 * Флаги:
 *   --dry-run        показать план, ничего не писать;
 *   --apply          записать метрики (без флага по умолчанию dry-run);
 *   --limit <n>      обработать не больше n фильмов;
 *   --concurrency <n> число параллельных запросов (по умолчанию 4).
 *
 * Выборка идемпотентна и резюмируема: берутся только фильмы с tmdbId и
 * tmdbPopularity = 0 (или отсутствующим/пустым полем). Повторный запуск сам
 * продолжает с первого недобитого документа, отдельный checkpoint не нужен.
 * Документы читаются курсором с минимальной проекцией и обрабатываются
 * пачкой не шире concurrency — весь каталог в память не поднимается.
 *
 * Ошибка одного фильма не останавливает прогон: она попадает в массив ошибок
 * и печатается списком в конце.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const Film = require('../src/models/Film');
const { fetchFilmMetrics } = require('../src/services/tmdb/filmPayload');

const DEFAULT_CONCURRENCY = 4;
const PROGRESS_EVERY = 100;

/**
 * Числовой флаг вида `--limit 5`. Отсутствие флага — fallback; мусор в
 * значении — ошибка запуска, а не «молча возьмём дефолт».
 */
function intArg(argv, name, fallback, { min = 0 } = {}) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;

  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name}: нужно целое число >= ${min}`);
  }
  return value;
}

/**
 * Проходит по фильмам с tmdbId и нулевой tmdbPopularity, запрашивает метрики
 * в TMDB и пишет их через $set. Ошибки собираются, а не прерывают прогон.
 */
async function backfillTmdbMetrics({
  dryRun = false,
  limit = null,
  concurrency = DEFAULT_CONCURRENCY,
  logger = console,
  progressEvery = PROGRESS_EVERY
} = {}) {
  // Старые документы могли не иметь поля вообще, новые получают default 0.
  // Оба случая — «метрик ещё нет».
  const filter = {
    tmdbId: { $gt: 0 },
    $or: [
      { tmdbPopularity: 0 },
      { tmdbPopularity: null },
      { tmdbPopularity: { $exists: false } }
    ]
  };

  const query = Film.find(filter)
    .sort({ _id: 1 })
    .select('_id tmdbId title tmdbPopularity')
    .lean();
  if (Number.isInteger(limit) && limit > 0) query.limit(limit);

  const width = Math.max(1, Math.floor(Number(progressEvery)) || PROGRESS_EVERY);
  const parallel = Math.max(1, Math.floor(Number(concurrency)) || DEFAULT_CONCURRENCY);
  const cursor = query.cursor();

  let films = 0;
  let planned = 0;
  let updated = 0;
  const errors = [];
  let lastId = null;
  const inFlight = new Set();

  const processFilm = async film => {
    try {
      const metrics = await fetchFilmMetrics(film.tmdbId);
      planned += 1;

      if (dryRun) {
        logger.log(
          `[backfill-tmdb-metrics] dry-run _id=${film._id} tmdbId=${film.tmdbId} ` +
          `«${film.title || ''}»: popularity=${metrics.tmdbPopularity}, ` +
          `voteAverage=${metrics.tmdbVoteAverage}, voteCount=${metrics.tmdbVoteCount}`
        );
        return;
      }

      const result = await Film.updateOne(
        { _id: film._id },
        {
          $set: {
            tmdbPopularity: metrics.tmdbPopularity,
            tmdbVoteAverage: metrics.tmdbVoteAverage,
            tmdbVoteCount: metrics.tmdbVoteCount
          }
        }
      );
      if ((result.modifiedCount ?? result.nModified ?? 0) > 0) updated += 1;
    } catch (error) {
      errors.push({
        id: String(film._id),
        tmdbId: film.tmdbId ?? null,
        message: error.message
      });
    }
  };

  for await (const film of cursor) {
    films += 1;
    lastId = film._id;

    // Держим в полёте не больше parallel задач: каталог не копится в памяти.
    const task = processFilm(film).finally(() => inFlight.delete(task));
    inFlight.add(task);
    if (inFlight.size >= parallel) await Promise.race(inFlight);

    if (logger && films % width === 0) {
      logger.log(
        `[backfill-tmdb-metrics] обработано ${films}, к записи ${planned}, ` +
        `обновлено ${updated}, ошибок ${errors.length}, последний _id=${lastId}`
      );
    }
  }

  await Promise.all(inFlight);

  if (errors.length) {
    logger.error(`[backfill-tmdb-metrics] ошибки (${errors.length}) — прогон продолжен:`);
    for (const error of errors) {
      logger.error(`  _id=${error.id} tmdbId=${error.tmdbId ?? '—'}: ${error.message}`);
    }
  }

  logger.log(
    `[backfill-tmdb-metrics] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `films=${films}, к записи=${planned}, обновлено=${updated}, ` +
    `ошибок=${errors.length}, последний _id=${lastId ?? '—'}`
  );

  return {
    dryRun,
    films,
    planned,
    updated,
    errors,
    lastId: lastId ? String(lastId) : null
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);

  (async () => {
    const hasDryRun = argv.includes('--dry-run');
    const hasApply = argv.includes('--apply');
    if (hasDryRun && hasApply) {
      throw new Error('Укажите что-то одно: --dry-run или --apply');
    }
    // DECISION: без явного --apply по умолчанию dry-run: скрипт ручной и
    // запускается с локальной машины, случайный прогон не должен писать в БД.
    const dryRun = hasDryRun || !hasApply;
    const limit = intArg(argv, '--limit', null, { min: 1 });
    const concurrency = intArg(argv, '--concurrency', DEFAULT_CONCURRENCY, { min: 1 });

    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const result = await backfillTmdbMetrics({ dryRun, limit, concurrency });
    console.log(`[backfill-tmdb-metrics] итог: ${JSON.stringify(result)}`);
    await mongoose.disconnect();
  })().catch(async error => {
    console.error('[backfill-tmdb-metrics] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { backfillTmdbMetrics, DEFAULT_CONCURRENCY };

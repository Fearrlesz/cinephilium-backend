#!/usr/bin/env node
/**
 * Бэкфилл `Film.posterColor` для существующих фильмов.
 *
 * До этого поля у фильмов цвета не было, поэтому фронтенд рисовал под постером
 * белый/серый прямоугольник. Импорт считает цвет сам (см.
 * src/services/tmdb/posterColor.js), но уже сохранённые документы нужно добить.
 *
 * Запуск:
 *   node scripts/backfill-poster-color.js --dry-run --limit 5   # план
 *   node scripts/backfill-poster-color.js                       # запись
 *
 * Флаги:
 *   --dry-run      показать план, ничего не писать;
 *   --limit <n>    обработать не больше n фильмов;
 *   --sleep <ms>   пауза между фильмами (по умолчанию 100 мс).
 *
 * Выборка идемпотентна: берутся только фильмы с непустым posterPath и пустым
 * posterColor, поэтому повторный запуск продолжает с первого недобитого
 * документа. Цвет, который посчитать не удалось (постер удалён из TMDB, сеть
 * недоступна), остаётся пустым и попадёт в следующий прогон — это осознанно:
 * записывать '' поверх уже сохранённого значения скрипт не может, он выбирает
 * только пустые.
 *
 * DECISION: не трогаем фильмы без posterPath. У них нет картинки, и
 * computePosterColor всё равно вернёт ''; гонять их через выборку — только
 * шуметь в отчёте.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const Film = require('../src/models/Film');
const { computePosterColor } = require('../src/services/tmdb/posterColor');

const DEFAULT_SLEEP_MS = 100;
const PROGRESS_EVERY = 100;

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Тот же разбор числовых флагов, что у остальных бэкфиллов: мусор в --limit
// должен падать, а не молча означать «весь каталог».
function intArg(argv, name, fallback, { min = 0 } = {}) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;

  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name}: нужно целое число >= ${min}`);
  }
  return value;
}

async function backfillPosterColor({
  dryRun = false,
  limit = null,
  sleepMs = DEFAULT_SLEEP_MS,
  logger = console,
  progressEvery = PROGRESS_EVERY
} = {}) {
  const filter = {
    posterPath: { $nin: ['', null] },
    $or: [{ posterColor: '' }, { posterColor: { $exists: false } }]
  };

  const query = Film.find(filter)
    .sort({ _id: 1 })
    .select('_id tmdbId title posterPath')
    .lean();
  if (Number.isInteger(limit) && limit > 0) query.limit(limit);

  const width = Math.max(1, Math.floor(Number(progressEvery)) || PROGRESS_EVERY);
  const cursor = query.cursor();

  let films = 0;
  let planned = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];
  let lastId = null;

  for await (const film of cursor) {
    films += 1;
    lastId = film._id;

    try {
      const color = await computePosterColor(film.posterPath);
      if (!color) {
        skipped += 1;
        logger.log(
          `[backfill-poster-color] _id=${film._id} tmdbId=${film.tmdbId ?? '—'}: ` +
          'цвет не посчитан — пропуск'
        );
      } else {
        planned += 1;
        if (dryRun) {
          logger.log(
            `[backfill-poster-color] dry-run _id=${film._id} tmdbId=${film.tmdbId ?? '—'} ` +
            `«${film.title || ''}»: ${color}`
          );
        } else {
          const result = await Film.updateOne({ _id: film._id }, { $set: { posterColor: color } });
          if ((result.modifiedCount ?? result.nModified ?? 0) > 0) updated += 1;
        }
      }
    } catch (error) {
      errors.push({ id: String(film._id), tmdbId: film.tmdbId ?? null, message: error.message });
    }

    if (logger && films % width === 0) {
      logger.log(
        `[backfill-poster-color] обработано ${films}, к записи ${planned}, ` +
        `обновлено ${updated}, ошибок ${errors.length}, последний _id=${lastId}`
      );
    }

    await sleep(sleepMs);
  }

  if (errors.length) {
    logger.error(`[backfill-poster-color] ошибки (${errors.length}) — прогон продолжен:`);
    for (const error of errors) {
      logger.error(`  _id=${error.id} tmdbId=${error.tmdbId ?? '—'}: ${error.message}`);
    }
  }

  logger.log(
    `[backfill-poster-color] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `films=${films}, к записи=${planned}, пропущено=${skipped}, ` +
    `обновлено=${updated}, ошибок=${errors.length}, последний _id=${lastId ?? '—'}`
  );

  return {
    dryRun,
    films,
    planned,
    skipped,
    updated,
    errors,
    lastId: lastId ? String(lastId) : null
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);

  (async () => {
    const dryRun = argv.includes('--dry-run');
    const limit = intArg(argv, '--limit', null, { min: 1 });
    const sleepMs = intArg(argv, '--sleep', DEFAULT_SLEEP_MS, { min: 0 });

    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const result = await backfillPosterColor({ dryRun, limit, sleepMs });
    console.log(`[backfill-poster-color] итог: ${JSON.stringify(result)}`);
    await mongoose.disconnect();
  })().catch(async error => {
    console.error('[backfill-poster-color] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { backfillPosterColor, DEFAULT_SLEEP_MS };

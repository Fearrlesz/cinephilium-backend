#!/usr/bin/env node
/**
 * Порционное пополнение каталога lite-карточками из TMDB discover.
 *
 * Запуск по умолчанию — dry-run. Чтобы реально писать в базу, добавьте --apply.
 *
 * Примеры:
 *   node scripts/import-tmdb-catalog.js --dry-run --limit 100
 *   node scripts/import-tmdb-catalog.js --apply --limit 200
 *   node scripts/import-tmdb-catalog.js --apply --limit 500 --start-page 15
 *
 * Опции:
 *   --dry-run        только посчитать, ничего не писать (режим по умолчанию);
 *   --apply          создать/обновить lite-карточки;
 *   --limit <n>      максимум новых фильмов за запуск (по умолчанию 200);
 *   --start-page <n> первая страница discover (по умолчанию 1);
 *   --max-pages <n>  максимум страниц discover за запуск;
 *   --min-votes <n>  vote_count.gte для discover (по умолчанию 20);
 *   --delay <ms>     пауза между страницами TMDB (по умолчанию 250 мс).
 */
require('dotenv').config();

const mongoose = require('mongoose');
const Film = require('../src/models/Film');
const {
  importCatalogFilms,
  DEFAULT_LIMIT,
  DEFAULT_MIN_VOTES,
  DEFAULT_PAGE_DELAY_MS
} = require('../src/services/tmdb/catalogImport');

function intArg(argv, name, fallback, { min = 0 } = {}) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;

  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name}: нужно целое число >= ${min}`);
  }
  return value;
}

async function main() {
  const argv = process.argv.slice(2);
  const hasDryRun = argv.includes('--dry-run');
  const hasApply = argv.includes('--apply');
  if (hasDryRun && hasApply) {
    throw new Error('выберите один режим: --dry-run или --apply');
  }

  const dryRun = !hasApply;
  const limit = intArg(argv, '--limit', DEFAULT_LIMIT, { min: 1 });
  const startPage = intArg(argv, '--start-page', 1, { min: 1 });
  const maxPages = intArg(argv, '--max-pages', null, { min: 1 });
  const minVoteCount = intArg(argv, '--min-votes', DEFAULT_MIN_VOTES, { min: 0 });
  const pageDelayMs = intArg(argv, '--delay', DEFAULT_PAGE_DELAY_MS, { min: 0 });

  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI не задан');
  }

  await mongoose.connect(process.env.MONGODB_URI);
  const result = await importCatalogFilms({
    dryRun,
    limit,
    startPage,
    maxPages,
    minVoteCount,
    pageDelayMs
  });
  console.log(`[catalog-import] итог: ${JSON.stringify(result)}`);
  if (result.errorCount > 0) process.exitCode = 1;
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async error => {
    console.error('[catalog-import] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { intArg };

#!/usr/bin/env node
/**
 * C1: сверка денормализованной статистики фильма.
 *
 * Film.stats должен совпадать с фактическими ratings фильма (weight != 0).
 * Скрипт пересчитывает статистику по каждому фильму и исправляет расхождения —
 * страховка на случай, если запись оценки прошла в обход хуков Rating или
 * пересчёт упал.
 *
 * Миграция 002 материализацию не делает: на большом каталоге это десятки
 * минут внутри деплоя. Скрипт запускают после миграции и по cron.
 *
 * Запуск:
 *   npm run reconcile:film-stats -- --dry-run
 *   npm run reconcile:film-stats
 *
 * Прогресс печатается каждые 1000 фильмов (films/расхождений/исправлено).
 */
require('dotenv').config();

const mongoose = require('mongoose');
const { reconcileFilmStats } = require('../src/utils/filmStats');

if (require.main === module) {
  const dryRun = process.argv.includes('--dry-run');

  (async () => {
    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const result = await reconcileFilmStats({ dryRun });
    console.log(`[reconcile-film-stats] итог: ${JSON.stringify(result)}`);
    await mongoose.disconnect();
  })().catch(async error => {
    console.error('[reconcile-film-stats] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { reconcileFilmStats };

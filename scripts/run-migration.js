// Запуск одной миграции напрямую, без общего раннера.
//
// Использование:
//   node scripts/run-migration.js ./migrations/001-film-indexes.js --dry-run
//   node scripts/run-migration.js ./migrations/001-film-indexes.js
//
// Сначала подключается к базе по MONGODB_URI, потом требует миграцию
// (модели внутри миграции используют то же подключение по умолчанию).
// --dry-run передаётся в up(); поддерживается теми миграциями, где он реализован.
require('dotenv').config(); // если dotenv не используется — уберите строку

const path = require('path');
const mongoose = require('mongoose');

const file = process.argv[2];
const dryRun = process.argv.includes('--dry-run');

if (!file) {
  console.error('Использование: node scripts/run-migration.js <путь/к/миграции.js> [--dry-run]');
  process.exit(1);
}
if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI не задан (export/$env: перед запуском или в .env)');
  process.exit(1);
}

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);

  const migration = require(path.resolve(file));
  const logger = { log: (...args) => console.log(...args) };

  const result = await migration.up({ dryRun, logger });
  console.log(`[${migration.name}] готово${dryRun ? ' (dry-run, ничего не изменено)' : ''}`);
  if (result) console.log(JSON.stringify(result, null, 2));

  await mongoose.disconnect();
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

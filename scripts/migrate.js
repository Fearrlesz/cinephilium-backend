#!/usr/bin/env node
// Раннер миграций: применяет файлы migrations/NNN-*.js по порядку и пишет
// манифест в коллекцию migrations ({ name, appliedAt }).
//
// DECISION: манифест — обычная коллекция, а не файл. Так состояние миграций
// переезжает вместе с базой (бэкап/восстановление) и не зависит от того, на
// какой машине запущен процесс. Повторный запуск пропускает уже применённые
// миграции, поэтому `npm run migrate` идемпотентен.
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const DEFAULT_DIR = path.join(__dirname, '..', 'migrations');
const MANIFEST_COLLECTION = 'migrations';

function loadMigrations(dir = DEFAULT_DIR) {
  const files = fs.readdirSync(dir)
    .filter(file => /^\d+.*\.js$/.test(file))
    .sort();

  const seen = new Set();
  return files.map(file => {
    const migration = require(path.join(dir, file));
    if (!migration || typeof migration.name !== 'string' || typeof migration.up !== 'function') {
      throw new Error(`Миграция ${file}: ожидался экспорт { name, up }`);
    }
    if (seen.has(migration.name)) {
      throw new Error(`Миграция ${file}: имя "${migration.name}" уже занято`);
    }
    seen.add(migration.name);
    return migration;
  });
}

async function runMigrations({
  dryRun = false,
  logger = console,
  dir = DEFAULT_DIR,
  connection = mongoose.connection
} = {}) {
  const migrations = loadMigrations(dir);
  const db = connection.db;
  if (!db) throw new Error('Нет подключения к MongoDB: вызовите mongoose.connect()');

  const manifest = db.collection(MANIFEST_COLLECTION);

  // DECISION: уникальный индекс на name не даёт двум процессам записать одну
  // миграцию дважды. В dry-run ничего не создаём — режим только читает.
  if (!dryRun) {
    await manifest.createIndex({ name: 1 }, { unique: true });
  }

  const appliedDocs = await manifest
    .find({}, { projection: { name: 1, appliedAt: 1 } })
    .toArray();
  const applied = new Map(appliedDocs.map(doc => [doc.name, doc]));

  const results = [];
  for (const migration of migrations) {
    if (applied.has(migration.name)) {
      const at = applied.get(migration.name).appliedAt;
      logger.log(
        `[migrate] ${migration.name}: уже применена` +
        (at instanceof Date ? ` (${at.toISOString()})` : '')
      );
      results.push({ name: migration.name, status: 'skipped' });
      continue;
    }

    logger.log(`[migrate] ${migration.name}: ${dryRun ? 'dry-run' : 'применяю'}`);
    const result = await migration.up({ dryRun, logger, connection });

    if (!dryRun) {
      // upsert на случай, если параллельный процесс успел записать манифест:
      // миграция уже идемпотентна, поэтому повторная запись не ломает состояние.
      await manifest.updateOne(
        { name: migration.name },
        { $setOnInsert: { name: migration.name, appliedAt: new Date() } },
        { upsert: true }
      );
    }

    results.push({ name: migration.name, status: dryRun ? 'dry-run' : 'applied', result });
  }

  return results;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');

  if (!process.env.MONGODB_URI) {
    console.error('[migrate] MONGODB_URI не задан');
    process.exitCode = 1;
    return;
  }

  await mongoose.connect(process.env.MONGODB_URI);
  try {
    const results = await runMigrations({ dryRun });
    const applied = results.filter(item => item.status === 'applied').length;
    const skipped = results.filter(item => item.status === 'skipped').length;
    console.log(
      `[migrate] готово: ${dryRun ? 'dry-run, ' : ''}применено ${applied}, ` +
      `пропущено ${skipped}, всего ${results.length}`
    );
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('[migrate] ошибка:', error);
    process.exitCode = 1;
  });
}

module.exports = { loadMigrations, runMigrations, MANIFEST_COLLECTION };

// Тесты бэкфилла метрик TMDB (scripts/backfill-tmdb-metrics.js).
// Запуск: node --test tests/backfill-tmdb-metrics.test.js
//
// Сеть подменяется моком global.fetch, база — in-memory MongoDB. Проверяем
// выборку только нулевых метрик, dry-run без записи, apply с тремя полями и
// повторный запуск (резюмируемость).
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.TMDB_API_KEY = 'backfill-metrics-test-tmdb-key';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Film = require('../src/models/Film');
const { backfillTmdbMetrics } = require('../scripts/backfill-tmdb-metrics');

let mongod;
let dbPath;
const originalFetch = global.fetch;
const silentLogger = { log() {}, error() {} };

function installTmdbMock({ delayMs = 0 } = {}) {
  const requested = [];
  let active = 0;
  let maxActive = 0;
  global.fetch = async url => {
    const parsed = new URL(url.toString());
    const match = parsed.pathname.match(/\/movie\/(\d+)/);
    const tmdbId = match ? Number(match[1]) : null;
    requested.push({ tmdbId, params: parsed.searchParams, href: parsed.toString() });
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    active -= 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: tmdbId,
        popularity: tmdbId + 0.5,
        vote_average: 7.5,
        vote_count: tmdbId * 10
      })
    };
  };
  return { requested, getMaxActive: () => maxActive };
}

before(async () => {
  dbPath = path.join(
    process.cwd(),
    '.mongo-test',
    `backfill-tmdb-metrics-${process.pid}-${Date.now()}`
  );
  fs.mkdirSync(dbPath, { recursive: true });
  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium');
  await mongoose.connect(process.env.MONGODB_URI);
});

beforeEach(async () => {
  await Film.deleteMany({});
  await Film.create([
    { tmdbId: 101, title: 'Старый без метрик', tmdbPopularity: 0 },
    { tmdbId: 102, title: 'Уже с метриками', tmdbPopularity: 50, tmdbVoteAverage: 8, tmdbVoteCount: 100 },
    { title: 'Ручной без tmdbId' }
  ]);
  // Документ старого формата: поля tmdbPopularity в БД вообще нет.
  await Film.collection.insertOne({ tmdbId: 103, title: 'Без поля popularity' });
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* остановка уже могла случиться */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('dry-run с limit не пишет и делает один запрос без append_to_response', async () => {
  const { requested } = installTmdbMock();
  try {
    const result = await backfillTmdbMetrics({
      dryRun: true,
      limit: 1,
      concurrency: 4,
      logger: silentLogger
    });
    assert.equal(result.films, 1);
    assert.equal(result.planned, 1);
    assert.equal(result.updated, 0);
    assert.equal(requested.length, 1);
    assert.equal(requested[0].params.get('language'), 'ru-RU');
    assert.equal(requested[0].params.has('append_to_response'), false);
  } finally {
    global.fetch = originalFetch;
  }

  const film = await Film.findOne({ tmdbId: 101 }).lean();
  assert.equal(film.tmdbPopularity, 0, 'dry-run не должен менять документ');
});

test('apply пишет три метрики, пропускает уже заполненные и резюмируется', async () => {
  const { requested } = installTmdbMock();
  let first;
  try {
    first = await backfillTmdbMetrics({ dryRun: false, concurrency: 4, logger: silentLogger });
  } finally {
    global.fetch = originalFetch;
  }

  assert.equal(first.films, 2, 'выбраны фильм с 0 и фильм без поля');
  assert.equal(first.updated, 2);
  assert.deepEqual(requested.map(item => item.tmdbId).sort(), [101, 103]);

  const film101 = await Film.findOne({ tmdbId: 101 }).lean();
  assert.equal(film101.tmdbPopularity, 101.5);
  assert.equal(film101.tmdbVoteAverage, 7.5);
  assert.equal(film101.tmdbVoteCount, 1010);

  const film103 = await Film.findOne({ tmdbId: 103 }).lean();
  assert.equal(film103.tmdbPopularity, 103.5);
  assert.equal(film103.tmdbVoteAverage, 7.5);
  assert.equal(film103.tmdbVoteCount, 1030);

  const film102 = await Film.findOne({ tmdbId: 102 }).lean();
  assert.equal(film102.tmdbPopularity, 50, 'фильм с метриками не трогаем');

  const { requested: secondRequested } = installTmdbMock();
  let second;
  try {
    second = await backfillTmdbMetrics({ dryRun: false, logger: silentLogger });
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(second.films, 0, 'повторный запуск не находит недобитых фильмов');
  assert.equal(secondRequested.length, 0);
});

test('конкурентность не превышает заданный предел', async () => {
  await Film.create([
    { tmdbId: 201, title: 'A', tmdbPopularity: 0 },
    { tmdbId: 202, title: 'B', tmdbPopularity: 0 },
    { tmdbId: 203, title: 'C', tmdbPopularity: 0 },
    { tmdbId: 204, title: 'D', tmdbPopularity: 0 }
  ]);
  const { getMaxActive } = installTmdbMock({ delayMs: 20 });
  try {
    const result = await backfillTmdbMetrics({
      dryRun: false,
      concurrency: 2,
      logger: silentLogger
    });
    assert.equal(result.updated, 6, '2 из beforeEach + 4 добавленных');
  } finally {
    global.fetch = originalFetch;
  }
  assert.ok(getMaxActive() <= 2, `в полёте было ${getMaxActive()} запросов при лимите 2`);
});

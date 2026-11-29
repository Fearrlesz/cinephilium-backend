// Тесты раннера миграций и миграции индексов films.
//
// Проверяют идемпотентность (два запуска подряд), наличие всех индексов из
// схемы и то, что старый unique-индекс tmdbId без sparse заменяется на
// unique+sparse. База — in-memory MongoDB.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'film-indexes-test-access';
process.env.JWT_REFRESH_SECRET = 'film-indexes-test-refresh';
process.env.TMDB_API_KEY = 'film-indexes-test-api-key';
process.env.ADMIN_SECRET_KEY = 'film-indexes-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

// DECISION: в этом файле индексы создаёт только миграция. Если оставить
// autoIndex включённым, Mongoose создаст их сам при подключении, и тест
// перестанет отличать работу миграции от автоматики.
mongoose.set('autoIndex', false);

let mongod;
let dbPath;
let Film;
let runMigrations;

const silent = { log() {} };

const EXPECTED_INDEXES = [
  { tmdbId: 1 },
  { year: 1 },
  { genres: 1 },
  { createdAt: -1 },
  { createdBy: 1 },
  { 'studios.studioId': 1 },
  // C1: индексы под top и каталог по денормализованной статистике.
  { 'stats.averageTechnical': -1, 'stats.votesCount': -1 },
  { 'stats.averageCombined': -1, 'stats.votesCount': -1 },
  { 'stats.averageVibe': -1, 'stats.votesCount': -1 }
];

function keyOf(index) {
  return Object.entries(index.key)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

async function listIndexes() {
  try {
    return await Film.collection.indexes();
  } catch (error) {
    if (error?.codeName === 'NamespaceNotFound') return [];
    throw error;
  }
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `film-indexes-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-film-indexes');

  await mongoose.connect(process.env.MONGODB_URI);
  Film = require('../src/models/Film');
  ({ runMigrations } = require('../scripts/migrate'));
});

beforeEach(async () => {
  await Film.collection.drop().catch(error => {
    if (error?.codeName !== 'NamespaceNotFound') throw error;
  });
  await mongoose.connection.db.collection('migrations').deleteMany({});
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('миграция дважды подряд не падает и пишет манифест один раз', async () => {
  const first = await runMigrations({ logger: silent });
  assert.equal(first.length, 3);
  assert.deepEqual(
    first.map(item => item.name),
    ['001-film-indexes', '002-film-stats', '003-comment-target-backfill']
  );
  assert.equal(first[0].status, 'applied');
  assert.equal(first[1].status, 'applied');
  // Третья миграция — бэкфилл targetType/targetId комментариев: её apply
  // вызывает Comment.createIndexes(), а dry-run ничего не пишет.
  assert.equal(first[2].status, 'applied');

  const second = await runMigrations({ logger: silent });
  assert.equal(second[0].status, 'skipped', 'второй запуск должен пропустить применённую миграцию');

  const manifest = mongoose.connection.db.collection('migrations');
  assert.equal(await manifest.countDocuments({ name: '001-film-indexes' }), 1);

  const doc = await manifest.findOne({ name: '001-film-indexes' });
  assert.ok(doc.appliedAt instanceof Date);
});

test('после миграции в films есть все индексы из схемы', async () => {
  await runMigrations({ logger: silent });
  const indexes = await listIndexes();
  const keys = new Set(indexes.map(keyOf));

  for (const expected of EXPECTED_INDEXES) {
    assert.ok(
      keys.has(keyOf({ key: expected })),
      `нет индекса ${keyOf({ key: expected })}, есть: ${[...keys].join('; ')}`
    );
  }

  const tmdb = indexes.find(index => keyOf(index) === 'tmdbId:1');
  assert.equal(tmdb.unique, true);
  assert.equal(tmdb.sparse, true, 'tmdbId должен быть unique+sparse');
});

test('старый unique-индекс tmdbId без sparse заменяется на unique+sparse', async () => {
  await Film.collection.createIndex({ tmdbId: 1 }, { unique: true });
  const before = await listIndexes();
  assert.equal(before.find(index => keyOf(index) === 'tmdbId:1').sparse, undefined);

  const [result] = await runMigrations({ logger: silent });
  assert.ok(result.result.dropped.includes('tmdbId_1'));
  assert.ok(result.result.created.includes('tmdbId_1'), 'пересозданный индекс должен быть в «создано»');

  const after = await listIndexes();
  const tmdb = after.find(index => keyOf(index) === 'tmdbId:1');
  assert.equal(tmdb.unique, true);
  assert.equal(tmdb.sparse, true);
});

test('dry-run не создаёт индексы и не пишет манифест', async () => {
  const results = await runMigrations({ dryRun: true, logger: silent });
  assert.equal(results.length, 3);
  assert.ok(results.every(item => item.status === 'dry-run'));
  assert.equal(results[0].status, 'dry-run');
  assert.equal(results[1].status, 'dry-run');
  assert.equal(results[2].status, 'dry-run');

  assert.deepEqual(await listIndexes(), []);
  assert.equal(
    await mongoose.connection.db.collection('migrations').countDocuments(),
    0
  );
});

// B4: полная материализация stats вынесена из миграции в отдельную команду.
// apply не должен трогать документы даже там, где stats заведомо разошёлся.
test('apply 002 синхронизирует индексы, но не пересчитывает stats', async () => {
  const film = await Film.create({
    tmdbId: 3_000_001,
    title: 'Не пересчитывать',
    stats: {
      averageTechnical: 99,
      averageCombined: 98,
      averageVibe: 97,
      votesCount: 42,
      vibesCount: 0,
      fullCount: 0,
      updatedAt: null
    }
  });

  const results = await runMigrations({ logger: silent });
  const m002 = results.find(item => item.name === '002-film-stats');
  assert.equal(m002.status, 'applied');
  assert.ok(Array.isArray(m002.result.toDrop));

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 99);
  assert.equal(stored.stats.votesCount, 42);
});

test('dry-run 002 показывает отчёт reconcile, но не пишет stats', async () => {
  const film = await Film.create({
    tmdbId: 3_000_002,
    title: 'Только отчёт',
    stats: {
      averageTechnical: 99,
      averageCombined: 98,
      averageVibe: 97,
      votesCount: 42,
      vibesCount: 0,
      fullCount: 0,
      updatedAt: null
    }
  });

  const results = await runMigrations({ dryRun: true, logger: silent });
  const m002 = results.find(item => item.name === '002-film-stats');
  assert.equal(m002.status, 'dry-run');
  assert.equal(m002.result.stats.mismatched, 1);
  assert.equal(m002.result.stats.fixed, 0);

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 99);
  assert.equal(stored.stats.votesCount, 42);
});

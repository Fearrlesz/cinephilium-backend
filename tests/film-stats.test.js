// C1: денормализованная статистика фильма.
//
// Проверяем три вещи, ради которых денормализация делалась:
//   • stats пересчитывается на всех путях записи оценки (create/update/delete),
//     а не только в роуте;
//   • weight: 0 не попадает ни в средние, ни в счётчики;
//   • чтение (detail/catalog/top) отдаёт те же числа из stats, без $lookup.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'film-stats-test-access';
process.env.JWT_REFRESH_SECRET = 'film-stats-test-refresh';
process.env.TMDB_API_KEY = 'film-stats-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'film-stats-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { reconcileFilmStats } = require('../src/utils/filmStats');

let mongod;
let server;
let baseUrl;
let dbPath;
let Film;
let Rating;
let User;

const SCORES = {
  scenario: { plot: 8, ideas: 8, dialogue: 8 },
  characters: { depth: 8, chemistry: 8, functionality: 8 },
  visual: { composition: 8, cinematography: 8, pacing: 8, tone: 8 },
  sound: { music: 8, design: 8, narrative: 8 },
  style: { originality: 8, boldness: 8 }
};

async function get(endpoint) {
  const response = await fetch(baseUrl + endpoint);
  const data = await response.json();
  return { status: response.status, data };
}

async function createFilm(overrides = {}) {
  return Film.create({
    tmdbId: Math.floor(Math.random() * 1e9),
    title: 'Фильм',
    year: 2021,
    genres: ['Drama'],
    ...overrides
  });
}

async function createFullRating({ userId, filmId, weight = 1, technicalScore = 70, combinedScore = 60 }) {
  return Rating.create({
    userId,
    filmId,
    completeness: 'full',
    scores: SCORES,
    vibe: 7,
    technicalScore,
    combinedScore,
    weight
  });
}

function silent() {}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `film-stats-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });
  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium');

  await mongoose.connect(process.env.MONGODB_URI);

  const app = require('../src/app');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');
  User = require('../src/models/User');

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Rating.deleteMany({});
  await Film.deleteMany({});
  await User.deleteMany({});
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  if (dbPath) fs.rmSync(dbPath, { recursive: true, force: true });
});

test('Rating.create пересчитывает stats; weight: 0 не участвует', async () => {
  const user = await User.create({ nickname: 'stats-user', password: 'hash' });
  const film = await createFilm();

  await createFullRating({ userId: user._id, filmId: film._id });
  // Другой пользователь: {userId, filmId} уникален, у одного человека на фильм
  // одна оценка.
  await Rating.create({
    userId: new mongoose.Types.ObjectId(),
    filmId: film._id,
    completeness: 'vibe',
    vibe: 9
  });
  // Помеченная анти-накруткой оценка не должна тянуть средние вниз.
  await createFullRating({
    userId: new mongoose.Types.ObjectId(),
    filmId: film._id,
    weight: 0,
    technicalScore: 10,
    combinedScore: 10
  });

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 70);
  assert.equal(stored.stats.averageCombined, 60);
  assert.equal(stored.stats.averageVibe, 8);
  assert.equal(stored.stats.votesCount, 2);
  assert.equal(stored.stats.vibesCount, 1);
  assert.equal(stored.stats.fullCount, 1);
  assert.ok(stored.stats.updatedAt instanceof Date);
});

test('updateMany/deleteOne обновляют stats через хуки модели', async () => {
  const user = await User.create({ nickname: 'stats-user-2', password: 'hash' });
  const film = await createFilm();

  const full = await createFullRating({ userId: user._id, filmId: film._id });
  const vibe = await Rating.create({
    userId: new mongoose.Types.ObjectId(),
    filmId: film._id,
    completeness: 'vibe',
    vibe: 9
  });

  await Rating.updateMany({ _id: vibe._id }, { $set: { weight: 0 } });
  let stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.votesCount, 1);
  assert.equal(stored.stats.averageVibe, 7);

  await Rating.deleteOne({ _id: full._id });
  stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.votesCount, 0);
  assert.equal(stored.stats.averageTechnical, null);
  assert.equal(stored.stats.averageVibe, null);
  assert.equal(stored.stats.fullCount, 0);
});

test('reconcileFilmStats находит и исправляет дрейф', async () => {
  const user = await User.create({ nickname: 'stats-user-3', password: 'hash' });
  const film = await createFilm();
  await createFullRating({ userId: user._id, filmId: film._id });

  await Film.updateOne(
    { _id: film._id },
    { $set: { 'stats.averageTechnical': 99, 'stats.votesCount': 42 } }
  );

  const dry = await reconcileFilmStats({ dryRun: true, logger: { log: silent } });
  assert.equal(dry.mismatched, 1);
  assert.equal(dry.fixed, 0);
  assert.equal((await Film.findById(film._id).lean()).stats.averageTechnical, 99);

  const applied = await reconcileFilmStats({ dryRun: false, logger: { log: silent } });
  assert.equal(applied.mismatched, 1);
  assert.equal(applied.fixed, 1);

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 70);
  assert.equal(stored.stats.votesCount, 1);
});

test('detail, каталог и топ читают stats без $lookup', async () => {
  const user = await User.create({ nickname: 'stats-user-4', password: 'hash' });
  const film = await createFilm({ title: 'Статистика', likesCount: 2 });
  await createFullRating({ userId: user._id, filmId: film._id, technicalScore: 73.4 });

  const detail = await get(`/api/films/${film._id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.averageTechnical, 73.4);
  assert.equal(detail.data.votesCount, 1);

  const catalog = await get('/api/films?limit=10');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.data.films[0].averageTechnical, 73.4);
  assert.equal(catalog.data.films[0].votesCount, 1);

  const top = await get('/api/films/top?sort=technical&limit=5');
  assert.equal(top.status, 200);
  assert.deepEqual(top.data.films.map(item => item.title), ['Статистика']);
  assert.equal(top.data.total, 1);

  // Фильм без оценок в top не участвует, но остаётся в каталоге.
  const unrated = await createFilm({ title: 'Без оценок' });
  const emptyTop = await get('/api/films/top?sort=technical&limit=5');
  assert.deepEqual(emptyTop.data.films.map(item => item.title), ['Статистика']);

  const catalogAll = await get('/api/films?limit=10&sort=new');
  assert.equal(catalogAll.data.films.length, 2);

  const unratedOnly = await get('/api/films?rated=unrated&limit=10');
  assert.deepEqual(unratedOnly.data.films.map(item => item.title), ['Без оценок']);
  assert.equal(unratedOnly.data.films[0].averageTechnical, null);

  const detailUnrated = await get(`/api/films/${unrated._id}`);
  assert.equal(detailUnrated.data.averageTechnical, 0);
  assert.equal(detailUnrated.data.votesCount, 0);
});

// Тесты «карты вкуса»: GET /api/recommendations/profile-summary.
//
// Проверяем три вещи, которые легко сломать:
//  - гость получает 401, а не пустой объект (иначе UI решает, что данных нет);
//  - пустой профиль — нули и пустые массивы, без падения на делении на ноль;
//  - 5-минутный кэш действительно работает (второй вызов — cached).
//
// Запуск: node --test tests/profile-summary.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'taste-test-access';
process.env.JWT_REFRESH_SECRET = 'taste-test-refresh';
process.env.TMDB_API_KEY = 'taste-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'taste-test-admin';
process.env.CORS_ORIGIN = 'https://taste.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { resetRecommendationCaches } = require('../src/services/recommendations/cache');
const { getTasteMap } = require('../src/services/recommendations/tasteMap');

let mongod;
let server;
let baseUrl;
let dbPath;
let User;
let Film;
let Rating;

let tmdbSeq = 920000;
let userSeq = 0;
let ipSeq = 1;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

async function createUser() {
  userSeq += 1;
  return User.create({
    email: `taste${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `taste${userSeq}`,
  });
}

async function createFilm({ title, year = 1995, genres = ['драма'], directorId = 1, actorIds = [] } = {}) {
  tmdbSeq += 1;
  const credits = [
    { tmdbPersonId: directorId, name: `Режиссёр ${directorId}`, creditType: 'crew', job: 'Director', order: 0 },
    ...actorIds.map((id, index) => ({
      tmdbPersonId: id,
      name: `Актёр ${id}`,
      creditType: 'cast',
      job: null,
      order: index + 1,
    })),
  ];
  return Film.create({
    tmdbId: tmdbSeq,
    title,
    year,
    genres,
    director: `Режиссёр ${directorId}`,
    actors: actorIds.map((id) => `Актёр ${id}`),
    credits,
    stats: { votesCount: 1, vibesCount: 1, averageVibe: 7, averageTechnical: 7, averageCombined: 7, fullCount: 0 },
  });
}

async function addRating(user, film, { vibe = 7, combinedScore = null, completeness = 'vibe' } = {}) {
  return Rating.create({
    userId: user._id,
    filmId: film._id,
    vibe,
    completeness,
    ...(combinedScore != null ? { combinedScore, technicalScore: combinedScore } : {}),
  });
}

async function call(endpoint, { token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.21.1.${(ipSeq++ % 250) + 1}`,
    ...headers,
  };
  if (token) requestHeaders.authorization = `Bearer ${token}`;

  const response = await fetch(baseUrl + endpoint, { headers: requestHeaders });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text, headers: response.headers };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `taste-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-taste');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');

  await Promise.all([User.init(), Film.init(), Rating.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  resetRecommendationCaches();
  await Promise.all([User, Film, Rating].map((Model) => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* ignore */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('гость получает 401, а не пустую карту', async () => {
  const response = await call('/api/recommendations/profile-summary');

  assert.equal(response.status, 401);
  assert.equal(response.json.error.code, 'UNAUTHORIZED');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('пустой профиль — нули и пустые массивы, без падения', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const response = await call('/api/recommendations/profile-summary', { token });

  assert.equal(response.status, 200);
  assert.equal(response.json.ratingsCount, 0);
  assert.equal(response.json.fullRatingsCount, 0);
  assert.equal(response.json.averageScore, null);
  assert.deepEqual(response.json.genres, []);
  assert.deepEqual(response.json.people, []);
  assert.deepEqual(response.json.decades, []);
  assert.equal(response.json.generousGenre, null);
  assert.equal(response.json.strictGenre, null);
  assert.equal(response.json.remainingForPersonal, 10);
});

test('меньше 10 оценок — прогресс, а не карта', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  for (let index = 0; index < 3; index += 1) {
    const film = await createFilm({ title: `Фильм ${index}` });
    await addRating(user, film, { vibe: 8 });
  }

  const response = await call('/api/recommendations/profile-summary', { token });

  assert.equal(response.status, 200);
  assert.equal(response.json.ratingsCount, 3);
  assert.equal(response.json.remainingForPersonal, 7);
  assert.equal(response.json.genres.length, 1);
  assert.equal(response.json.genres[0].genre, 'драма');
});

test('полная карта: жанры, люди, десятилетия, средний балл, щедрый и строгий жанр', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  // 4 драмы 1990-х (режиссёр 1) — щедрый жанр.
  for (let index = 0; index < 4; index += 1) {
    const film = await createFilm({ title: `Драма ${index}`, year: 1990 + index, genres: ['драма'], directorId: 1 });
    await addRating(user, film, { vibe: 9, combinedScore: 9 });
  }
  // 3 комедии 2000-х (режиссёр 2) — строгий жанр.
  for (let index = 0; index < 3; index += 1) {
    const film = await createFilm({ title: `Комедия ${index}`, year: 2004 + index, genres: ['комедия'], directorId: 2 });
    await addRating(user, film, { vibe: 4, combinedScore: 4 });
  }
  // 5 триллеров 2010-х с общим актёром 5.
  for (let index = 0; index < 5; index += 1) {
    const film = await createFilm({ title: `Триллер ${index}`, year: 2012 + index, genres: ['триллер'], directorId: 3, actorIds: [5] });
    await addRating(user, film, { vibe: 7, combinedScore: 7 });
  }

  const response = await call('/api/recommendations/profile-summary', { token });

  assert.equal(response.status, 200);
  assert.equal(response.json.ratingsCount, 12);
  assert.equal(response.json.remainingForPersonal, 0);

  assert.equal(response.json.genres[0].genre, 'триллер', 'самый частый жанр — первым');
  assert.equal(response.json.genres[0].count, 5);
  assert.ok(response.json.genres.length <= 5);

  const peopleNames = response.json.people.map((person) => person.name);
  assert.ok(peopleNames.includes('Актёр 5'), 'общий актёр попадает в топ людей');
  assert.ok(response.json.people.length <= 5);

  assert.equal(response.json.decades[0].decade, 2010);
  assert.ok(response.json.decades.length <= 3);
  assert.equal(response.json.decades[0].label, '2010-е');

  assert.ok(typeof response.json.averageScore === 'number');
  assert.equal(response.json.generousGenre.genre, 'драма');
  assert.equal(response.json.generousGenre.averageVibe, 9);
  assert.equal(response.json.strictGenre.genre, 'комедия');
  assert.equal(response.json.strictGenre.averageVibe, 4);
});

test('кэш на 5 минут: второй вызов обслуживается из кэша', async () => {
  const user = await createUser();
  const film = await createFilm({ title: 'Кэш' });
  await addRating(user, film, { vibe: 8 });

  const first = await getTasteMap(String(user._id));
  assert.equal(first.cached, false);

  const second = await getTasteMap(String(user._id));
  assert.equal(second.cached, true);
  assert.equal(second.ratingsCount, 1);
});

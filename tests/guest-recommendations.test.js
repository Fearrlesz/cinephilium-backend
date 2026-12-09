// Тесты гостевой подборки: GET /api/recommendations/guest.
//
// Главное здесь — приватность. Гостевая выдача обязана быть безличной: ни id
// пользователя, ни профиля, ни предсказаний, ни чужих оценок. Поэтому тест
// рекурсивно обходит JSON и падает на любом «личном» ключе, а не только на тех,
// что мы вспомнили сегодня.
//
// Запуск: node --test tests/guest-recommendations.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'guest-test-access';
process.env.JWT_REFRESH_SECRET = 'guest-test-refresh';
process.env.TMDB_API_KEY = 'guest-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'guest-test-admin';
process.env.CORS_ORIGIN = 'https://guest.ru';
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

let mongod;
let server;
let baseUrl;
let dbPath;
let User;
let Film;
let Rating;

let tmdbSeq = 930000;
let userSeq = 0;
let ipSeq = 1;

// Ключи, которых в публичной выдаче быть не может. Список длиннее, чем
// «очевидные userId»: лучше упасть на новом поле, чем тихо отдать его гостю.
const FORBIDDEN_KEYS = new Set([
  'userId', 'viewerId', 'email', 'nickname', 'password', 'passwordHash',
  'profile', 'predictedVibe', 'predictedTech', 'predictedCombined', 'confidence',
  'confidenceLabel', 'explanation', 'anchors', 'boosts', 'penalties', 'hasEvidence',
  'ratings', 'feedback', 'watchlist', 'tasteMap', 'isHidden', 'roles', 'settings',
]);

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
    email: `guest${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `guest${userSeq}`,
  });
}

async function createFilm({ title, year = 2000, genres = ['драма'], votesCount = 10, averageCombined = 8 } = {}) {
  tmdbSeq += 1;
  return Film.create({
    tmdbId: tmdbSeq,
    title,
    year,
    genres,
    stats: {
      votesCount,
      vibesCount: 0,
      fullCount: votesCount,
      averageVibe: averageCombined,
      averageTechnical: averageCombined,
      averageCombined,
    },
  });
}

async function call(endpoint, { token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.22.1.${(ipSeq++ % 250) + 1}`,
    ...headers,
  };
  if (token) requestHeaders.authorization = `Bearer ${token}`;

  const response = await fetch(baseUrl + endpoint, { headers: requestHeaders });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text, headers: response.headers };
}

/**
 * Рекурсивный обход JSON: имена ключей и строковые значения.
 * @param {any} value
 * @param {string[]} path
 * @returns {string[]}
 */
function collectPrivacyViolations(value, path = []) {
  const violations = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => violations.push(...collectPrivacyViolations(item, [...path, String(index)])));
    return violations;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) violations.push([...path, key].join('.'));
      violations.push(...collectPrivacyViolations(nested, [...path, key]));
    }
    return violations;
  }
  if (typeof value === 'string' && value.includes('@')) {
    violations.push(`${path.join('.')}: похоже на email`);
  }
  return violations;
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `guest-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-guest');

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

test('гость получает публичную подборку с публичным кэшем', async () => {
  for (let index = 0; index < 6; index += 1) {
    await createFilm({ title: `Фильм ${index}`, genres: [index % 2 === 0 ? 'драма' : 'комедия'], averageCombined: 9 - index * 0.1 });
  }

  const response = await call('/api/recommendations/guest?limit=4');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=600');
  assert.equal(response.json.items.length, 4);
  assert.equal(response.json.meta.channel, 'guest');

  const card = response.json.items[0];
  assert.equal(typeof card.film.title, 'string');
  assert.equal(typeof card.film.votesCount, 'number');
  assert.ok(typeof card.score === 'number');
  assert.ok(Array.isArray(card.reasons) && card.reasons.length > 0);
  assert.ok(card.reasons.every((reason) => typeof reason === 'string' && reason.length > 0));
});

test('в гостевой выдаче нет ни одного личного поля', async () => {
  const user = await createUser();
  const film = await createFilm({ title: 'Оценённый', genres: ['драма'] });
  await Rating.create({ userId: user._id, filmId: film._id, vibe: 9, completeness: 'vibe' });
  for (let index = 0; index < 4; index += 1) {
    await createFilm({ title: `Ещё ${index}`, genres: ['комедия'], averageCombined: 8 });
  }

  const response = await call('/api/recommendations/guest?limit=12');
  assert.equal(response.status, 200);
  assert.ok(response.json.items.length > 0, 'подборка не должна быть пустой');

  const violations = collectPrivacyViolations(response.json);
  assert.deepEqual(violations, [], `приватные поля в ответе: ${violations.join(', ')}`);

  const text = response.text.toLowerCase();
  assert.ok(!text.includes('guest1@example.com'), 'email не должен утекать');
});

test('токен не меняет форму ответа: персонализация в гостевой роут не заезжает', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  for (let index = 0; index < 4; index += 1) {
    await createFilm({ title: `Фильм ${index}`, genres: ['драма'], averageCombined: 8.5 });
  }

  const response = await call('/api/recommendations/guest?limit=6', { token });

  assert.equal(response.status, 200);
  assert.deepEqual(collectPrivacyViolations(response.json), []);
});

test('разнообразие: один жанр не занимает всю подборку', async () => {
  for (let index = 0; index < 8; index += 1) {
    await createFilm({ title: `Драма ${index}`, genres: ['драма'], averageCombined: 9 });
  }
  for (let index = 0; index < 4; index += 1) {
    await createFilm({ title: `Комедия ${index}`, genres: ['комедия'], averageCombined: 8.5 });
  }

  const response = await call('/api/recommendations/guest?limit=6');
  const genres = response.json.items.flatMap((item) => item.film.genres || []);
  const dramas = genres.filter((genre) => genre === 'драма').length;
  const comedies = genres.filter((genre) => genre === 'комедия').length;

  assert.ok(dramas > 0 && comedies > 0, `ожидали оба жанра, получили ${JSON.stringify(genres)}`);
  assert.ok(dramas <= 4, `драма не должна занимать всю подборку (${dramas}/6)`);
});

test('пустая база: 200 и пустой items, а не ошибка', async () => {
  const response = await call('/api/recommendations/guest');

  assert.equal(response.status, 200);
  assert.deepEqual(response.json.items, []);
  assert.equal(response.json.meta.lowData, true);
});

test('битый limit — 400', async () => {
  const response = await call('/api/recommendations/guest?limit=0');

  assert.equal(response.status, 400);
  assert.equal(response.json.error.code, 'VALIDATION_ERROR');
});

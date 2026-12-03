// Тесты B8/4: серверная пагинация списков.
// Запуск: node --test tests/pagination.test.js
// База — in-memory MongoDB, внешний mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'pagination-test-access';
process.env.JWT_REFRESH_SECRET = 'pagination-test-refresh';
process.env.TMDB_API_KEY = 'pagination-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'pagination-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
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

let mongod;
let server;
let baseUrl;
let dbPath;
let User;
let Film;
let Rating;
let Review;
let Comment;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

let userSeq = 0;
async function createUser(overrides = {}) {
  userSeq += 1;
  return User.create({
    email: `page${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `page${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм') {
  filmSeq += 1;
  return Film.create({ tmdbId: 200000 + filmSeq, title });
}

async function createRating(userId, filmId, overrides = {}) {
  return Rating.create({
    userId,
    filmId,
    completeness: 'vibe',
    vibe: 7,
    technicalScore: 0,
    combinedScore: 0,
    ...overrides
  });
}

async function createReview(userId, filmId, status = 'approved') {
  const rating = await createRating(userId, filmId);
  return Review.create({
    userId,
    filmId,
    ratingId: rating._id,
    title: 'Рецензия',
    text: 'x'.repeat(400),
    status
  });
}

async function createComment(userId, filmId, text, status = 'approved') {
  return Comment.create({ userId, filmId, text, status });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `203.0.113.${(ipSeq++ % 250) + 1}`,
    ...headers
  };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  if (token) requestHeaders.authorization = `Bearer ${token}`;

  const response = await fetch(baseUrl + endpoint, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text, headers: response.headers };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `pagination-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-pagination');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');
  Review = require('../src/models/Review');
  Comment = require('../src/models/Comment');

  await Promise.all([User.init(), Film.init(), Rating.init(), Review.init(), Comment.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User, Film, Rating, Review, Comment].map(Model => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─────────────────────────── ОЦЕНКИ И ОЦЕНИВШИЕ ───────────────────────────

test('GET /films/:id/ratings и /users листаются: 25 → 20 + 5, limit сверху 100', async () => {
  const film = await createFilm('Двадцать пять оценок');
  for (let i = 0; i < 25; i += 1) {
    const user = await createUser();
    await createRating(user._id, film._id);
  }

  const first = await call(`/api/films/${film._id}/ratings?page=1&limit=20`);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.ratings.length, 20);
  assert.deepEqual(first.json.pagination, { page: 1, limit: 20, total: 25, pages: 2 });

  const second = await call(`/api/films/${film._id}/ratings?page=2&limit=20`);
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.ratings.length, 5);
  assert.equal(second.json.pagination.page, 2);

  const capped = await call(`/api/films/${film._id}/ratings?limit=500`);
  assert.equal(capped.status, 200, capped.text);
  assert.equal(capped.json.pagination.limit, 100, 'limit больше 100 должен обрезаться');
  assert.equal(capped.json.ratings.length, 25);

  const users = await call(`/api/films/${film._id}/users?page=2&limit=20`);
  assert.equal(users.status, 200, users.text);
  assert.equal(users.json.users.length, 5);
  assert.deepEqual(users.json.pagination, { page: 2, limit: 20, total: 25, pages: 2 });
});

// ─────────────────────────── РЕЦЕНЗИИ ───────────────────────────

test('GET /reviews/:filmId: total считается по тому же фильтру видимости, что и find', async () => {
  const film = await createFilm('Видимость рецензий');
  const approvedAuthors = [];
  for (let i = 0; i < 3; i += 1) {
    const user = await createUser();
    approvedAuthors.push(user);
    await createReview(user._id, film._id, 'approved');
  }

  const ownPending = await createUser();
  await createReview(ownPending._id, film._id, 'pending');

  for (let i = 0; i < 2; i += 1) {
    const stranger = await createUser();
    await createReview(stranger._id, film._id, 'pending');
  }

  const anonymous = await call(`/api/reviews/${film._id}?page=1&limit=2`);
  assert.equal(anonymous.status, 200, anonymous.text);
  assert.equal(anonymous.json.reviews.length, 2);
  assert.deepEqual(anonymous.json.pagination, { page: 1, limit: 2, total: 3, pages: 2 });

  const author = await call(`/api/reviews/${film._id}?limit=100`, {
    token: signAccessToken(ownPending._id)
  });
  assert.equal(author.status, 200, author.text);
  assert.equal(author.json.pagination.total, 4, 'автор должен видеть и свой pending');

  const admin = await createUser({ isAdmin: true });
  const asAdmin = await call(`/api/reviews/${film._id}?limit=100`, {
    token: signAccessToken(admin._id)
  });
  assert.equal(asAdmin.status, 200, asAdmin.text);
  assert.equal(asAdmin.json.pagination.total, 6, 'админ видит все pending');
});

test('GET /reviews/user листается и отдаёт { reviews, pagination }', async () => {
  const user = await createUser();
  for (let i = 0; i < 3; i += 1) {
    const film = await createFilm(`Своя рецензия ${i}`);
    await createReview(user._id, film._id, 'approved');
  }

  const first = await call('/api/reviews/user?page=1&limit=2', { token: signAccessToken(user._id) });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.reviews.length, 2);
  assert.deepEqual(first.json.pagination, { page: 1, limit: 2, total: 3, pages: 2 });

  const second = await call('/api/reviews/user?page=2&limit=2', { token: signAccessToken(user._id) });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.reviews.length, 1);
});

// ─────────────────────────── КОММЕНТАРИИ: LEGACY-РОУТ ───────────────────────────

test('GET /comments/:filmId: пагинация без временных legacy-флагов', async () => {
  const user = await createUser();
  const film = await createFilm('Пятнадцать комментариев');
  for (let i = 0; i < 15; i += 1) {
    await createComment(user._id, film._id, `Комментарий ${i}`);
  }

  const first = await call(`/api/comments/${film._id}`);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.comments.length, 10, 'default limit legacy-роута — 10');
  assert.deepEqual(first.json.pagination, { page: 1, limit: 10, total: 15, pages: 2 });
  assert.equal(first.headers.get('deprecation'), null, 'заголовок Deprecation удалён');
  assert.equal(first.headers.get('link'), null, 'заголовок Link удалён');

  const second = await call(`/api/comments/${film._id}?page=2&limit=10`);
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.comments.length, 5);

  const capped = await call(`/api/comments/${film._id}?limit=500`);
  assert.equal(capped.status, 200, capped.text);
  assert.equal(capped.json.pagination.limit, 100);

  // DECISION: ?legacy=array больше не поддерживается — параметр игнорируется,
  // роут всегда отдаёт конверт { comments, pagination }.
  const legacy = await call(`/api/comments/${film._id}?legacy=array`);
  assert.equal(legacy.status, 200, legacy.text);
  assert.ok(!Array.isArray(legacy.json), '?legacy=array больше не возвращает массив');
  assert.equal(legacy.json.comments.length, 10);
  assert.deepEqual(legacy.json.pagination, { page: 1, limit: 10, total: 15, pages: 2 });
});

test('новый GET /comments по targetType+targetId листается', async () => {
  const user = await createUser();
  const film = await createFilm('Новый роут комментариев');
  for (let i = 0; i < 7; i += 1) {
    await createComment(user._id, film._id, `Комментарий ${i}`);
  }

  const response = await call(`/api/comments?targetType=film&targetId=${film._id}&page=2&limit=5`);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.items.length, 2);
  assert.deepEqual(response.json.pagination, { page: 2, limit: 5, total: 7, pages: 2 });
});

// ─────────────────────────── АДМИН-ОЧЕРЕДИ ───────────────────────────

test('админ-очереди pending/comments и pending/reviews листаются', async () => {
  const admin = await createUser({ isAdmin: true });
  const token = signAccessToken(admin._id);

  const author = await createUser();
  const film = await createFilm('Очередь комментариев');
  for (let i = 0; i < 25; i += 1) {
    await createComment(author._id, film._id, `На модерации ${i}`, 'pending');
  }

  const first = await call('/api/admin/pending/comments?page=1&limit=20', { token });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.comments.length, 20);
  assert.deepEqual(first.json.pagination, { page: 1, limit: 20, total: 25, pages: 2 });

  const second = await call('/api/admin/pending/comments?page=2&limit=20', { token });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.comments.length, 5);

  for (let i = 0; i < 3; i += 1) {
    const reviewer = await createUser();
    const reviewFilm = await createFilm(`Очередь рецензий ${i}`);
    await createReview(reviewer._id, reviewFilm._id, 'pending');
  }

  const reviews = await call('/api/admin/pending/reviews?page=1&limit=2', { token });
  assert.equal(reviews.status, 200, reviews.text);
  assert.equal(reviews.json.reviews.length, 2);
  assert.deepEqual(reviews.json.pagination, { page: 1, limit: 2, total: 3, pages: 2 });
});

// ─────────────────────────── КРАЙНИЕ ЗНАЧЕНИЯ PAGE/LIMIT ───────────────────────────

test('page=0 → 1, limit>100 → 100, страница за пределами выдачи (>1000) пуста', async () => {
  const film = await createFilm('Крайние страницы');
  const user = await createUser();
  await createRating(user._id, film._id);

  // page=0 и limit=500 одновременно: обе границы нормализуются в 1 и 100.
  const zero = await call(`/api/films/${film._id}/ratings?page=0&limit=500`);
  assert.equal(zero.status, 200, zero.text);
  assert.deepEqual(zero.json.pagination, { page: 1, limit: 100, total: 1, pages: 1 });
  assert.equal(zero.json.ratings.length, 1);

  // 1001-я страница при одной странице данных — валидный пустой ответ, а не 500.
  const far = await call(`/api/films/${film._id}/ratings?page=1001&limit=1`);
  assert.equal(far.status, 200, far.text);
  assert.deepEqual(far.json.pagination, { page: 1001, limit: 1, total: 1, pages: 1 });
  assert.deepEqual(far.json.ratings, []);

  // Каталог идёт через $skip в агрегации — проверяем тот же крайний page там.
  const catalog = await call('/api/films?page=1001&limit=100');
  assert.equal(catalog.status, 200, catalog.text);
  assert.deepEqual(catalog.json.pagination, { page: 1001, limit: 100, total: 1, pages: 1 });
  assert.deepEqual(catalog.json.films, []);
});

// ─────────────────────────── CORS PREFLIGHT ───────────────────────────

test('preflight к API и к /api/tmdb-image отвечает 204 и кэшируется на 10 минут', async () => {
  const preflight = await fetch(`${baseUrl}/api/films`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://film.ru',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization'
    }
  });

  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://film.ru');
  assert.match(
    (preflight.headers.get('access-control-allow-headers') || '').toLowerCase(),
    /authorization/
  );
  assert.equal(preflight.headers.get('access-control-max-age'), '600');

  const image = await fetch(`${baseUrl}/api/tmdb-image?path=%2Fabc.jpg`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://film.ru',
      'Access-Control-Request-Method': 'GET'
    }
  });

  assert.equal(image.status, 204, 'preflight картинки не должен ломаться CORS-ом');
});

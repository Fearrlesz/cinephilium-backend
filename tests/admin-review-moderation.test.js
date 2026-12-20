// Модерация рецензий: правка текста/спойлера админом и причина отклонения.
// Запуск: node --test tests/admin-review-moderation.test.js
// Требуется in-memory MongoDB, локальный mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'admin-review-access';
process.env.JWT_REFRESH_SECRET = 'admin-review-refresh';
process.env.TMDB_API_KEY = 'admin-review-tmdb';
process.env.ADMIN_SECRET_KEY = 'admin-review-secret';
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
let Notification;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

function fullScores(value = 8) {
  return {
    scenario: { plot: value, ideas: value, dialogue: value },
    characters: { depth: value, chemistry: value, functionality: value },
    visual: { composition: value, cinematography: value, pacing: value, tone: value },
    sound: { music: value, design: value, narrative: value },
    style: { originality: value, boldness: value }
  };
}

let userSeq = 0;
async function createUser(overrides = {}) {
  userSeq += 1;
  return User.create({
    email: `mod${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `mod${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм', year = 2020) {
  filmSeq += 1;
  return Film.create({ tmdbId: 650000 + filmSeq, title, year });
}

async function createRating({ userId, filmId }) {
  return Rating.create({
    userId,
    filmId,
    completeness: 'full',
    vibe: 7,
    technicalScore: 60,
    combinedScore: 60,
    weight: 1,
    scores: fullScores(8)
  });
}

let reviewSeq = 0;
async function createReview(author, film, overrides = {}) {
  reviewSeq += 1;
  const rating = await createRating({ userId: author._id, filmId: film._id });
  return Review.create({
    userId: author._id,
    filmId: film._id,
    ratingId: rating._id,
    title: `Рецензия ${reviewSeq}`,
    text: 'x'.repeat(350),
    status: 'pending',
    ...overrides
  });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `203.0.115.${(ipSeq++ % 250) + 1}`,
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
  return { status: response.status, json, text };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `admin-review-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-admin-review');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');
  Review = require('../src/models/Review');
  Notification = require('../src/models/Notification');

  await Promise.all([User.init(), Film.init(), Rating.init(), Review.init(), Notification.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User, Film, Rating, Review, Notification].map(Model => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows может не остановиться — чистим папку */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('PATCH /api/admin/reviews/:id правит мат, заголовок и ставит спойлер', async () => {
  const admin = await createUser({ isAdmin: true });
  const author = await createUser();
  const film = await createFilm('Грязный текст');
  const review = await createReview(author, film, {
    title: 'Старый заголовок',
    text: `Блядский мат ${'x'.repeat(350)}`
  });

  const fixedText = `Чистый текст ${'y'.repeat(350)}`;
  const { status, json } = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { title: '  Новый заголовок  ', text: fixedText, isSpoiler: true }
  });

  assert.equal(status, 200);
  assert.equal(json.title, 'Новый заголовок');
  assert.equal(json.text, fixedText);
  assert.equal(json.isSpoiler, true);
  assert.equal(json.status, 'pending');
  assert.equal(String(json.userId._id), String(author._id));
  assert.equal(String(json.filmId._id), String(film._id));

  const stored = await Review.findById(review._id);
  assert.equal(stored.title, 'Новый заголовок');
  assert.equal(stored.text, fixedText);
  assert.equal(stored.isSpoiler, true);
  assert.equal(stored.status, 'pending', 'правка не должна менять статус');

  const own = await call('/api/reviews/user', { token: signAccessToken(author._id) });
  assert.equal(own.status, 200);
  assert.equal(own.json.reviews[0].text, fixedText);
  assert.equal(own.json.reviews[0].isSpoiler, true);
});

test('PATCH /api/admin/reviews/:id может менять только isSpoiler одним полем', async () => {
  const admin = await createUser({ isAdmin: true });
  const author = await createUser();
  const film = await createFilm('Спойлер');
  const review = await createReview(author, film);

  const { status, json } = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { isSpoiler: true }
  });

  assert.equal(status, 200);
  assert.equal(json.isSpoiler, true);
  assert.equal(json.title, review.title);
  assert.equal(json.text, review.text);

  const off = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { isSpoiler: false }
  });
  assert.equal(off.status, 200);
  assert.equal(off.json.isSpoiler, false);
});

test('PATCH /api/admin/reviews/:id: права, пустое тело, лимиты и несуществующий id', async () => {
  const admin = await createUser({ isAdmin: true });
  const author = await createUser();
  const film = await createFilm('Проверки');
  const review = await createReview(author, film);

  const byAuthor = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(author._id),
    body: { isSpoiler: true }
  });
  assert.equal(byAuthor.status, 403);

  const noAuth = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    body: { isSpoiler: true }
  });
  assert.equal(noAuth.status, 401);

  const empty = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: {}
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.error.code, 'VALIDATION_ERROR');

  const tooShort = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { text: 'коротко' }
  });
  assert.equal(tooShort.status, 400);
  assert.equal(tooShort.json.error.code, 'VALIDATION_ERROR');

  const emptyTitle = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { title: '   ' }
  });
  assert.equal(emptyTitle.status, 400);

  const badSpoiler = await call(`/api/admin/reviews/${review._id}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { isSpoiler: 'maybe' }
  });
  assert.equal(badSpoiler.status, 400);

  const missingId = new mongoose.Types.ObjectId();
  const missing = await call(`/api/admin/reviews/${missingId}`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { isSpoiler: true }
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'REVIEW_NOT_FOUND');

  const stored = await Review.findById(review._id);
  assert.equal(stored.isSpoiler, false, 'неудачные запросы ничего не меняют');
  assert.equal(stored.text, review.text);
});

test('reject сохраняет причину, уведомляет автора и показывает её в профиле', async () => {
  const admin = await createUser({ isAdmin: true });
  const author = await createUser();
  const other = await createUser();
  const film = await createFilm('Причина');
  const review = await createReview(author, film);

  const reason = 'Мат и оскорбления в тексте — исправьте и отправьте заново';
  const { status, json } = await call(`/api/admin/reviews/${review._id}/reject`, {
    method: 'PUT',
    token: signAccessToken(admin._id),
    body: { reason }
  });

  assert.equal(status, 200);
  assert.equal(json.status, 'rejected');
  assert.equal(json.rejectionReason, reason);

  const stored = await Review.findById(review._id);
  assert.equal(stored.status, 'rejected');
  assert.equal(stored.rejectionReason, reason);

  const notification = await Notification.findOne({
    userId: author._id,
    type: 'moderation',
    targetType: 'review',
    targetId: review._id
  });
  assert.ok(notification, 'уведомление автору создано');
  assert.equal(notification.payload.status, 'rejected');
  assert.equal(notification.payload.reason, reason);

  const own = await call('/api/reviews/user', { token: signAccessToken(author._id) });
  assert.equal(own.json.reviews[0].rejectionReason, reason);

  const ownTab = await call(`/api/users/${author._id}/reviews`, {
    token: signAccessToken(author._id)
  });
  assert.equal(ownTab.json.items[0].rejectionReason, reason);

  const adminTab = await call(`/api/users/${author._id}/reviews`, {
    token: signAccessToken(admin._id)
  });
  assert.equal(adminTab.json.items[0].rejectionReason, reason);

  const foreignTab = await call(`/api/users/${author._id}/reviews`, {
    token: signAccessToken(other._id)
  });
  assert.equal(foreignTab.json.items.length, 0, 'чужой не видит отклонённую рецензию');
});

test('reject без причины и слишком длинная причина', async () => {
  const admin = await createUser({ isAdmin: true });
  const author = await createUser();
  const film = await createFilm('Без причины');
  const review = await createReview(author, film);

  const tooLong = await call(`/api/admin/reviews/${review._id}/reject`, {
    method: 'PUT',
    token: signAccessToken(admin._id),
    body: { reason: 'я'.repeat(501) }
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.json.error.code, 'VALIDATION_ERROR');
  assert.equal((await Review.findById(review._id)).status, 'pending');

  const ok = await call(`/api/admin/reviews/${review._id}/reject`, {
    method: 'PUT',
    token: signAccessToken(admin._id)
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, 'rejected');
  assert.equal(ok.json.rejectionReason, '');

  const stored = await Review.findById(review._id);
  assert.equal(stored.rejectionReason, '');
});

test('approve очищает прежнюю причину отклонения', async () => {
  const admin = await createUser({ isAdmin: true });
  const author = await createUser();
  const film = await createFilm('Повторное одобрение');
  const review = await createReview(author, film, {
    status: 'rejected',
    rejectionReason: 'Старая причина'
  });

  const { status, json } = await call(`/api/admin/reviews/${review._id}/approve`, {
    method: 'PUT',
    token: signAccessToken(admin._id)
  });

  assert.equal(status, 200);
  assert.equal(json.status, 'approved');
  assert.equal(json.rejectionReason, '');

  const stored = await Review.findById(review._id);
  assert.equal(stored.status, 'approved');
  assert.equal(stored.rejectionReason, '');
});

test('pending/reviews отдаёт год фильма и пустую причину у ожидающих', async () => {
  const admin = await createUser({ isAdmin: true });
  const author = await createUser();
  const film = await createFilm('Очередь', 1999);
  await createReview(author, film);

  const { status, json } = await call('/api/admin/pending/reviews', {
    token: signAccessToken(admin._id)
  });

  assert.equal(status, 200);
  assert.equal(json.reviews.length, 1);
  assert.equal(json.reviews[0].filmId.year, 1999);
  assert.equal(json.reviews[0].rejectionReason, '');
});

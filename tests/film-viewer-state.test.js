// Тесты состояния зрителя в карточке фильма: inWatchlist / watchlistItemId / watched.
// Зачем: страница фильма раньше выясняла эти состояния проходами по
// /watchlist/user и /watches/me страницами по 100. Карточка должна отдавать их
// сразу, как уже отдаёт liked и userRating.
// Запуск: node --test tests/film-viewer-state.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'viewer-state-test-access';
process.env.JWT_REFRESH_SECRET = 'viewer-state-test-refresh';
process.env.TMDB_API_KEY = 'viewer-state-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'viewer-state-test-admin';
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
let Watch;
let WatchlistItem;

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
    email: `viewer${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `viewer${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм') {
  filmSeq += 1;
  return Film.create({ tmdbId: 700000 + filmSeq, title });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.18.1.${(ipSeq++ % 250) + 1}`,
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
  dbPath = path.join(process.cwd(), '.mongo-test', `viewer-state-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-viewer-state');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Watch = require('../src/models/Watch');
  WatchlistItem = require('../src/models/WatchlistItem');

  await Promise.all([User.init(), Film.init(), Watch.init(), WatchlistItem.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User, Film, Watch, WatchlistItem].map(Model => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('аноним получает false/null, а не чужие состояния', async () => {
  const film = await createFilm('Аноним');

  const { status, json } = await call(`/api/films/${film._id}`);

  assert.equal(status, 200);
  assert.equal(json.inWatchlist, false);
  assert.equal(json.watchlistItemId, null);
  assert.equal(json.watched, false);
});

test('новый пользователь: ни в watchlist, ни в дневнике', async () => {
  const user = await createUser();
  const film = await createFilm('Пусто');

  const { status, json } = await call(`/api/films/${film._id}`, {
    token: signAccessToken(user._id)
  });

  assert.equal(status, 200);
  assert.equal(json.inWatchlist, false);
  assert.equal(json.watchlistItemId, null);
  assert.equal(json.watched, false);
});

test('после добавления и просмотра карточка отдаёт оба состояния и _id записи', async () => {
  const user = await createUser();
  const film = await createFilm('Состояния');
  const token = signAccessToken(user._id);

  const added = await call('/api/watchlist', {
    method: 'POST', token, body: { filmId: String(film._id) }
  });
  assert.equal(added.status, 201);

  const watched = await call('/api/watches', {
    method: 'POST', token, body: { filmId: String(film._id) }
  });
  assert.equal(watched.status, 201);

  const item = await WatchlistItem.findOne({ userId: user._id, filmId: film._id });
  const { status, json } = await call(`/api/films/${film._id}`, { token });

  assert.equal(status, 200);
  assert.equal(json.inWatchlist, true);
  assert.equal(String(json.watchlistItemId), String(item._id));
  assert.equal(json.watched, true);
});

test('чужая запись в watchlist не видна другому пользователю', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const film = await createFilm('Чужие состояния');

  await WatchlistItem.create({ userId: owner._id, filmId: film._id });
  await Watch.create({ userId: owner._id, filmId: film._id });

  const { json } = await call(`/api/films/${film._id}`, {
    token: signAccessToken(stranger._id)
  });

  assert.equal(json.inWatchlist, false);
  assert.equal(json.watchlistItemId, null);
  assert.equal(json.watched, false);
});

test('watchlist/check отдаёт itemId, чтобы удаление не искало запись по страницам', async () => {
  const user = await createUser();
  const film = await createFilm('Проверка');
  const token = signAccessToken(user._id);

  const before = await call(`/api/watchlist/check/${film._id}`, { token });
  assert.equal(before.status, 200);
  assert.equal(before.json.inWatchlist, false);
  assert.equal(before.json.itemId, null);

  await call('/api/watchlist', { method: 'POST', token, body: { filmId: String(film._id) } });
  const item = await WatchlistItem.findOne({ userId: user._id, filmId: film._id });

  const after = await call(`/api/watchlist/check/${film._id}`, { token });
  assert.equal(after.status, 200);
  assert.equal(after.json.inWatchlist, true);
  assert.equal(String(after.json.itemId), String(item._id));
});

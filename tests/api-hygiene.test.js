// Тесты гигиены публичных API: границы limit, типы query, закрытый поиск TMDB.
//
// Проверяем именно то, что раньше падало в 500 или утекало наружу:
//   • GET /api/films/top?limit=-1 уходил в $limit:-1;
//   • GET /api/films/search-by-title?title[]=a давал CastError;
//   • GET /api/tmdb/search был открыт и отдавал сырой ответ TMDB.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'api-hygiene-test-access';
process.env.JWT_REFRESH_SECRET = 'api-hygiene-test-refresh';
process.env.TMDB_API_KEY = 'api-hygiene-api-key';
process.env.TMDB_READ_TOKEN = 'api-hygiene-read-token';
process.env.ADMIN_SECRET_KEY = 'api-hygiene-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.IMAGE_PROXY_BASE_URL = 'https://api.film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, afterEach, test } = require('node:test');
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

const originalFetch = global.fetch;
let tmdbCalls;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

let userSeq = 0;
async function createUser() {
  userSeq += 1;
  return User.create({
    email: `hygiene${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `hygiene${userSeq}`
  });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.51.100.${(ipSeq++ % 250) + 1}`,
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

function installTmdbMock(payload) {
  tmdbCalls = [];
  global.fetch = async (url, options = {}) => {
    const href = String(url);
    if (!href.startsWith('https://api.themoviedb.org/')) {
      return originalFetch(url, options);
    }
    tmdbCalls.push({ href, options });
    return { ok: true, status: 200, json: async () => payload };
  };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `api-hygiene-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-api-hygiene');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');

  await Promise.all([User.init(), Film.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Film.deleteMany({})]);
});

afterEach(() => {
  global.fetch = originalFetch;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('GET /api/films/top?limit=-1 → 200 и limit:1, а не 500', async () => {
  const { status, json } = await call('/api/films/top?limit=-1');

  assert.equal(status, 200);
  assert.equal(json.limit, 1);
  assert.ok(Array.isArray(json.films));
});

test('GET /api/films/search-by-title с массивом в title → 400', async () => {
  const bracketed = await call('/api/films/search-by-title?title[]=a');
  assert.equal(bracketed.status, 400);
  assert.equal(bracketed.json.error.code, 'VALIDATION_ERROR');

  // При query parser "simple" title[] остаётся ключом title[], поэтому
  // отдельно проверяем и повторяющийся параметр — он даёт настоящий массив.
  const repeated = await call('/api/films/search-by-title?title=a&title=b');
  assert.equal(repeated.status, 400);
  assert.equal(repeated.json.error.code, 'VALIDATION_ERROR');
});

test('GET /api/tmdb/search без токена → 401', async () => {
  const { status, json } = await call('/api/tmdb/search?query=matrix');

  assert.equal(status, 401);
  assert.equal(json.error.code, 'UNAUTHORIZED');
});

test('GET /api/tmdb/search с токеном отдаёт только проекцию и не светит ключ', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const payload = {
    page: 1,
    total_results: 25,
    total_pages: 2,
    results: Array.from({ length: 25 }, (_, index) => ({
      id: 1000 + index,
      title: `Фильм ${index + 1}`,
      release_date: index === 0 ? '1999-10-15' : '',
      poster_path: index === 0 ? '/poster.jpg' : '',
      overview: index === 0 ? 'Описание' : '',
      adult: false,
      genre_ids: [18],
      vote_average: 8.4,
      popularity: 10,
      original_language: 'en',
      video: false
    }))
  };
  installTmdbMock(payload);

  const { status, json, text } = await call('/api/tmdb/search?query=matrix', { token });

  assert.equal(status, 200);
  assert.deepEqual(Object.keys(json), ['results']);
  assert.equal(json.results.length, 20, 'наружу уходит не больше 20 результатов');

  assert.deepEqual(
    Object.keys(json.results[0]).sort(),
    ['overview', 'posterPath', 'title', 'tmdbId', 'year'].sort()
  );
  assert.equal(json.results[0].tmdbId, 1000);
  assert.equal(json.results[0].title, 'Фильм 1');
  assert.equal(json.results[0].year, 1999);
  assert.equal(json.results[0].posterPath, '/poster.jpg');
  assert.equal(json.results[0].overview, 'Описание');
  assert.equal(json.results[1].year, null);

  // Служебные поля TMDB не должны просачиваться ни на верхнем уровне, ни в
  // элементах выдачи.
  for (const field of ['page', 'total_results', 'total_pages', 'adult', 'genre_ids', 'vote_average', 'popularity']) {
    assert.equal(text.includes(field), false, `в ответе не должно быть ${field}`);
  }
  assert.equal(text.includes(process.env.TMDB_READ_TOKEN), false);

  assert.equal(tmdbCalls.length, 1);
  const [{ href, options }] = tmdbCalls;
  assert.equal(new URL(href).searchParams.has('api_key'), false);
  assert.equal(href.includes(process.env.TMDB_READ_TOKEN), false);
  assert.equal(options.headers.Authorization, `Bearer ${process.env.TMDB_READ_TOKEN}`);
});

test('GET /api/tmdb/search работает с одним v3-ключом (без TMDB_READ_TOKEN)', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  const savedReadToken = process.env.TMDB_READ_TOKEN;
  delete process.env.TMDB_READ_TOKEN;

  installTmdbMock({
    results: [{
      id: 603,
      title: 'Матрица',
      release_date: '1999-03-31',
      poster_path: '/matrix.jpg',
      overview: 'Хакер узнаёт правду о мире.'
    }]
  });

  try {
    const { status, json, text } = await call('/api/tmdb/search?query=matrix', { token });

    assert.equal(status, 200);
    assert.equal(json.results.length, 1);
    assert.equal(json.results[0].tmdbId, 603);

    const [{ href, options }] = tmdbCalls;
    assert.equal(new URL(href).searchParams.get('api_key'), process.env.TMDB_API_KEY);
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(text.includes(process.env.TMDB_API_KEY), false, 'ключ не должен попадать в тело ответа');
  } finally {
    if (savedReadToken === undefined) delete process.env.TMDB_READ_TOKEN;
    else process.env.TMDB_READ_TOKEN = savedReadToken;
  }
});

test('GET /api/tmdb/search повторяет запрос с v3-ключом, если v4-токен отклонён', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  const payload = {
    results: [{
      id: 603,
      title: 'Матрица',
      release_date: '1999-03-31',
      poster_path: '/matrix.jpg',
      overview: ''
    }]
  };

  tmdbCalls = [];
  global.fetch = async (url, options = {}) => {
    const href = String(url);
    if (!href.startsWith('https://api.themoviedb.org/')) {
      return originalFetch(url, options);
    }
    tmdbCalls.push({ href, options });
    if (tmdbCalls.length === 1) {
      return { ok: false, status: 401, json: async () => ({ status_message: 'Invalid API key' }) };
    }
    return { ok: true, status: 200, json: async () => payload };
  };

  const { status, json } = await call('/api/tmdb/search?query=matrix', { token });

  assert.equal(status, 200);
  assert.equal(json.results[0].tmdbId, 603);
  assert.equal(tmdbCalls.length, 2);
  assert.equal(new URL(tmdbCalls[0].href).searchParams.has('api_key'), false);
  assert.equal(tmdbCalls[0].options.headers.Authorization, `Bearer ${process.env.TMDB_READ_TOKEN}`);
  assert.equal(new URL(tmdbCalls[1].href).searchParams.get('api_key'), process.env.TMDB_API_KEY);
  assert.equal(tmdbCalls[1].options.headers.Authorization, undefined);
});

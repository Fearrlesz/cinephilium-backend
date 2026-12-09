// Тесты гигиены публичных API: границы limit, типы query, закрытый поиск TMDB,
// курсорная пагинация ленты и кэш фасетов каталога.
//
// Проверяем именно то, что раньше падало в 500 или утекало наружу:
//   • GET /api/films/top?limit=-1 уходил в $limit:-1;
//   • GET /api/films/search-by-title?title[]=a давал CastError;
//   • GET /api/tmdb/search был открыт и отдавал сырой ответ TMDB;
//   • GET /api/events не умел листать ленту и всегда отдавал 50 событий;
//   • GET /api/films/facets агрегировал всю коллекцию на каждый заход.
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
let Event;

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

// Событие ленты. createdAt задаём явно: пагинация проверяется по времени,
// а не по скорости записи в memory-сервер.
async function createEvent({ user, createdAt, filmId } = {}) {
  return Event.create({
    type: 'rating',
    user: user.nickname,
    userId: user._id,
    film: 'Снимок названия',
    filmId: filmId || undefined,
    score: 8,
    createdAt
  });
}

// Минимальный ответ TMDB для POST /api/films/import.
function tmdbFilm(overrides = {}) {
  return {
    id: 550,
    title: 'Бойцовский клуб',
    release_date: '1999-10-15',
    poster_path: '/poster.jpg',
    overview: 'Описание',
    genres: [{ name: 'Драма' }],
    credits: { crew: [], cast: [] },
    videos: { results: [] },
    ...overrides
  };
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
  Event = require('../src/models/Event');

  await Promise.all([User.init(), Film.init(), Event.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Film.deleteMany({}), Event.deleteMany({})]);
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

// ───────────────────────── курсорная пагинация ленты ─────────────────────────

test('GET /api/events остаётся массивом: старый клиент не замечает пагинацию', async () => {
  const user = await createUser();
  await createEvent({ user, createdAt: new Date('2026-01-01T10:00:00Z') });

  const { status, json } = await call('/api/events');

  assert.equal(status, 200);
  assert.ok(Array.isArray(json), 'ответ GET /api/events — массив событий');
  assert.equal(json.length, 1);
});

test('GET /api/events: limit по умолчанию 30, а не прежние 50', async () => {
  const user = await createUser();
  const base = Date.UTC(2026, 0, 1, 10, 0, 0);
  for (let index = 0; index < 35; index += 1) {
    // Последовательные секунды: порядок в выдаче детерминирован.
    await createEvent({ user, createdAt: new Date(base + index * 1000) });
  }

  const { status, json } = await call('/api/events');

  assert.equal(status, 200);
  assert.equal(json.length, 30);
});

test('GET /api/events/page листает ленту курсором без дублей и потерь', async () => {
  const user = await createUser();
  const film = await Film.create({ tmdbId: 550, title: 'Бойцовский клуб', year: 1999 });
  const base = Date.UTC(2026, 0, 1, 12, 0, 0);

  const created = [];
  for (let index = 0; index < 5; index += 1) {
    created.push(await createEvent({ user, filmId: film._id, createdAt: new Date(base + index * 1000) }));
  }

  const seen = [];
  let query = '?limit=2';

  for (let guard = 0; guard < 10; guard += 1) {
    const { status, json } = await call(`/api/events/page${query}`);
    assert.equal(status, 200);
    assert.equal(json.limit, 2);
    seen.push(...json.items.map(event => String(event._id)));

    if (!json.nextBefore) {
      assert.equal(json.nextBeforeId, null);
      break;
    }

    // Курсор ведёт на следующую страницу: before + beforeId границы.
    query = `?limit=2&before=${encodeURIComponent(json.nextBefore)}&beforeId=${json.nextBeforeId}`;
  }

  assert.equal(seen.length, 5, 'все события дошли до клиента');
  assert.equal(new Set(seen).size, 5, 'ни одно событие не пришло дважды');
  assert.deepEqual(seen, created.map(event => String(event._id)).reverse(), 'порядок — от новых к старым');

  // Обогащение карточки не потерялось на второй странице.
  const last = await call('/api/events?limit=2');
  assert.equal(last.json[0].film, 'Бойцовский клуб');
});

test('GET /api/events/page: события с одинаковым createdAt не теряются', async () => {
  const user = await createUser();
  const sameMoment = new Date('2026-02-01T09:00:00.000Z');

  const created = [];
  for (let index = 0; index < 3; index += 1) {
    created.push(await createEvent({ user, createdAt: sameMoment }));
  }

  const seen = [];
  let query = '?limit=1';

  for (let guard = 0; guard < 10; guard += 1) {
    const { status, json } = await call(`/api/events/page${query}`);
    assert.equal(status, 200);
    seen.push(...json.items.map(event => String(event._id)));

    if (!json.nextBefore) break;
    query = `?limit=1&before=${encodeURIComponent(json.nextBefore)}&beforeId=${json.nextBeforeId}`;
  }

  assert.equal(seen.length, 3, 'beforeId отдаёт события той же миллисекунды');
  assert.equal(new Set(seen).size, 3);
});

test('GET /api/events скрывает события авторов с privacy.hideFromFeed', async () => {
  const visible = await createUser();
  const hidden = await createUser();
  await User.updateOne({ _id: hidden._id }, { $set: { 'privacy.hideFromFeed': true } });

  const visibleEvent = await createEvent({ user: visible, createdAt: new Date('2026-03-01T10:00:00Z') });
  await createEvent({ user: hidden, createdAt: new Date('2026-03-01T10:00:01Z') });

  const list = await call('/api/events');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.map(event => String(event._id)), [String(visibleEvent._id)]);

  const page = await call('/api/events/page');
  assert.equal(page.status, 200);
  assert.deepEqual(page.json.items.map(event => String(event._id)), [String(visibleEvent._id)]);
});

test('GET /api/events: невалидные limit и курсоры → 400, а не 500 и не тихий дефолт', async () => {
  for (const query of ['?limit=0', '?limit=51', '?limit=-1', '?limit=abc', '?limit=2.5', '?limit=10&limit=20']) {
    const { status, json } = await call(`/api/events${query}`);
    assert.equal(status, 400, `${query} должен давать 400`);
    assert.equal(json.error.code, 'VALIDATION_ERROR', `${query}: код ошибки контракта`);
  }

  const badDate = await call('/api/events?before=вчера');
  assert.equal(badDate.status, 400);
  assert.equal(badDate.json.error.code, 'VALIDATION_ERROR');

  const badId = await call('/api/events/page?before=2026-01-01T00:00:00.000Z&beforeId=not-an-id');
  assert.equal(badId.status, 400);
  assert.equal(badId.json.error.code, 'VALIDATION_ERROR');

  const badPageLimit = await call('/api/events/page?limit=51');
  assert.equal(badPageLimit.status, 400);
  assert.equal(badPageLimit.json.error.code, 'VALIDATION_ERROR');
});

test('GET /api/events принимает limit в допустимых границах', async () => {
  const user = await createUser();
  const base = Date.UTC(2026, 0, 1, 10, 0, 0);
  for (let index = 0; index < 3; index += 1) {
    await createEvent({ user, createdAt: new Date(base + index * 1000) });
  }

  const one = await call('/api/events?limit=1');
  assert.equal(one.status, 200);
  assert.equal(one.json.length, 1);

  const fifty = await call('/api/events?limit=50');
  assert.equal(fifty.status, 200);
  assert.equal(fifty.json.length, 3);

  const pageOne = await call('/api/events/page?limit=1');
  assert.equal(pageOne.status, 200);
  assert.equal(pageOne.json.items.length, 1);
  assert.ok(pageOne.json.nextBefore);
});

// ───────────────────────── кэш фасетов каталога ─────────────────────────

test('GET /api/films/facets кэшируется и не агрегирует повторно в течение TTL', async () => {
  await Film.create({ tmdbId: 1, title: 'Драма', year: 2001, genres: ['Драма'] });
  await Film.create({ tmdbId: 2, title: 'Комедия', year: 2010, genres: ['Комедия'] });

  // Считаем обращения к модели, а не к HTTP: важно, что второй запрос не
  // запускает aggregate, а не что он «быстрее».
  const originalAggregate = Film.aggregate;
  let aggregateCalls = 0;
  Film.aggregate = function patchedAggregate(...args) {
    aggregateCalls += 1;
    return originalAggregate.apply(this, args);
  };

  try {
    const first = await call('/api/films/facets');
    assert.equal(first.status, 200);
    assert.equal(aggregateCalls, 2, 'первый запрос считает жанры и годы');
    assert.equal(first.json.genres.length, 2);

    const second = await call('/api/films/facets');
    assert.equal(second.status, 200);
    assert.equal(aggregateCalls, 2, 'второй запрос отдан из кэша, агрегации нет');
    assert.deepEqual(second.json, first.json);

    // Импорт нового фильма — единственное, что меняет фасеты в этом контуре.
    const user = await createUser();
    const token = signAccessToken(user._id);
    installTmdbMock(tmdbFilm({ id: 550, title: 'Нуар', genres: [{ name: 'Нуар' }] }));

    const imported = await call('/api/films/import', {
      method: 'POST',
      token,
      body: { tmdbId: 550 }
    });
    assert.equal(imported.status, 201);

    const third = await call('/api/films/facets');
    assert.equal(third.status, 200);
    assert.equal(aggregateCalls, 4, 'после импорта кэш сброшен и фасеты пересчитаны');
    assert.equal(third.json.genres.some(genre => genre.value === 'Нуар'), true);
  } finally {
    Film.aggregate = originalAggregate;
    global.fetch = originalFetch;
  }
});

// Тесты импорта списка из Letterboxd CSV.
//
// Проверяют всю цепочку: разбор CSV, матчинг (локальный tmdbId → IMDb → поиск
// по Title+Year), автосоздание фильма через TMDB, предпросмотр, применение,
// отмену, идемпотентность и отчёт по ненайденным строкам.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'list-import-test-access';
process.env.JWT_REFRESH_SECRET = 'list-import-test-refresh';
process.env.TMDB_API_KEY = 'list-import-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'list-import-test-admin';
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

const { parseLetterboxdCsv } = require('../src/utils/listCsv');

let mongod;
let server;
let baseUrl;
let dbPath;
let User;
let Film;
let List;
let ListItem;
let ImportJob;

const realFetch = global.fetch;
let tmdbCalls = [];
let tmdbHandler = async () => statusResponse(404);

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
    email: `import${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `import${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм', overrides = {}) {
  filmSeq += 1;
  return Film.create({
    tmdbId: 800000 + filmSeq,
    title,
    year: 2000 + (filmSeq % 20),
    ...overrides
  });
}

async function createList(owner, overrides = {}) {
  return List.create({
    ownerId: owner._id,
    createdBy: owner._id,
    title: 'Список',
    ...overrides
  });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token } = {}) {
  const headers = {
    'x-forwarded-for': `198.51.103.${(ipSeq++ % 250) + 1}`
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;

  const response = await realFetch(baseUrl + endpoint, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text };
}

function okJson(data) {
  return {
    ok: true,
    status: 200,
    json: async () => data,
    headers: { get: () => null }
  };
}

function statusResponse(code) {
  return {
    ok: false,
    status: code,
    statusText: `HTTP ${code}`,
    json: async () => ({ status_message: `HTTP ${code}` }),
    headers: { get: () => null }
  };
}

function throttledResponse(retryAfter = '0') {
  return {
    ok: false,
    status: 429,
    statusText: 'HTTP 429',
    json: async () => ({ status_message: 'rate limited' }),
    headers: {
      get: name => (String(name).toLowerCase() === 'retry-after' ? retryAfter : null)
    }
  };
}

function movieDetails(id, title, year = 2000) {
  return {
    id,
    title,
    original_title: title,
    release_date: `${year}-01-01`,
    overview: `Описание ${title}`,
    poster_path: `/poster-${id}.jpg`,
    genres: [{ name: 'Драма' }],
    runtime: 100,
    credits: { cast: [], crew: [] },
    videos: { results: [] },
    images: { backdrops: [] },
    production_companies: []
  };
}

function tmdbRouter({ find = {}, search = [], details = {} } = {}) {
  return async url => {
    tmdbCalls.push(url.toString());
    const parsed = new URL(url.toString());

    if (parsed.pathname.startsWith('/3/find/')) {
      const imdbId = decodeURIComponent(parsed.pathname.split('/').pop());
      return okJson({ movie_results: find[imdbId] || [] });
    }

    if (parsed.pathname === '/3/search/movie') {
      return okJson({ results: search });
    }

    const movieMatch = parsed.pathname.match(/^\/3\/movie\/(\d+)$/);
    if (movieMatch) {
      const id = Number(movieMatch[1]);
      return details[id] ? okJson(details[id]) : statusResponse(404);
    }

    return statusResponse(404);
  };
}

function csv(header, rows) {
  return [header, ...rows].join('\n');
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `list-import-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-list-import');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  List = require('../src/models/List');
  ListItem = require('../src/models/ListItem');
  ImportJob = require('../src/models/ImportJob');

  await Promise.all([
    User.init(), Film.init(), List.init(), ListItem.init(), ImportJob.init()
  ]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // TMDB перехватываем только по его домену; тестовые HTTP-запросы идут через
  // сохранённый realFetch, иначе call() попал бы в мок.
  global.fetch = async (url, options) => {
    const href = String(url);
    if (href.startsWith('https://api.themoviedb.org/')) {
      return tmdbHandler(new URL(href), options);
    }
    return realFetch(url, options);
  };
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Film.deleteMany({}),
    List.deleteMany({}),
    ListItem.deleteMany({}),
    ImportJob.deleteMany({})
  ]);
  tmdbCalls = [];
  tmdbHandler = async () => statusResponse(404);
});

after(async () => {
  global.fetch = realFetch;
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─────────────────────────── ЧИСТЫЙ ПАРСЕР ───────────────────────────

test('парсер понимает кавычки, запятые и переводы строк в Review', () => {
  const parsed = parseLetterboxdCsv(
    'tmdbID,Title,Year,Review\r\n' +
    '1,"Фильм, с запятой",2001,"Строка 1\nСтрока 2"\r\n'
  );

  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].tmdbId, 1);
  assert.equal(parsed.rows[0].title, 'Фильм, с запятой');
  assert.equal(parsed.rows[0].year, 2001);
  assert.equal(parsed.rows[0].note, 'Строка 1\nСтрока 2');
});

test('парсер требует tmdbID, imdbID или Title и принимает BOM', () => {
  assert.throws(
    () => parseLetterboxdCsv('Year,Review\n2001,текст\n'),
    /tmdbID, imdbID или Title/
  );

  const parsed = parseLetterboxdCsv('\uFEFFTitle,Year\nФильм,2001\n');
  assert.equal(parsed.columns.title, 0);
  assert.equal(parsed.rows[0].title, 'Фильм');
});

// ─────────────────────────── ПРЕДПРОСМОТР И ПРИМЕНЕНИЕ ───────────────────────────

test('локальный tmdbId: preview ничего не пишет, apply добавляет фильм и заметку', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);
  const film = await createFilm('Локальный фильм', { tmdbId: 810001 });

  const body = {
    listId: String(list._id),
    csv: csv('tmdbID,Title,Year,Review', [
      `${film.tmdbId},Локальный фильм,2001,Заметка из Letterboxd`
    ])
  };

  const preview = await call('/api/lists/import/preview', {
    method: 'POST', token, body
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.report.summary.matched, 1);
  assert.equal(preview.json.report.rows[0].status, 'matched_local');
  assert.equal(preview.json.report.rows[0].filmId, String(film._id));

  // Локальный матч не должен ходить в TMDB.
  assert.equal(tmdbCalls.length, 0);
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 0);

  const applied = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.added, 1);
  assert.equal(applied.json.list.items.length, 1);
  assert.equal(applied.json.list.items[0].note, 'Заметка из Letterboxd');

  const item = await ListItem.findOne({ listId: list._id });
  assert.equal(item.note, 'Заметка из Letterboxd');
  assert.equal(String(item.filmId), String(film._id));
});

test('imdbID: TMDB /find находит фильм, apply создаёт его локально', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  tmdbHandler = tmdbRouter({
    find: {
      tt1234567: [{ id: 810002, title: 'Фильм по IMDb', release_date: '1999-05-01' }]
    },
    details: {
      810002: movieDetails(810002, 'Фильм по IMDb', 1999)
    }
  });

  const body = {
    listId: String(list._id),
    csv: csv('imdbID,Title,Year,Review', [
      'tt1234567,Фильм по IMDb,1999,Отзыв'
    ])
  };

  const preview = await call('/api/lists/import/preview', {
    method: 'POST', token, body
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.report.rows[0].status, 'matched_tmdb');
  assert.equal(preview.json.report.rows[0].tmdbId, 810002);
  assert.equal(preview.json.report.rows[0].reason, null);

  const applied = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.added, 1);

  const film = await Film.findOne({ tmdbId: 810002 });
  assert.ok(film, 'фильм должен быть создан через TMDB');
  assert.equal(film.title, 'Фильм по IMDb');
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 1);
});

test('Title+Year: поиск выбирает правильный год, apply создаёт фильм', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  tmdbHandler = tmdbRouter({
    search: [
      { id: 810003, title: 'Дюна', release_date: '1984-12-14' },
      { id: 810004, title: 'Дюна', release_date: '2021-09-15' }
    ],
    details: {
      810004: movieDetails(810004, 'Дюна', 2021)
    }
  });

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('Title,Year,Review', ['Дюна,2021,'])
    }
  });

  assert.equal(preview.status, 200);
  assert.equal(preview.json.report.rows[0].status, 'matched_tmdb');
  assert.equal(preview.json.report.rows[0].tmdbId, 810004, 'год из CSV важнее порядка выдачи');

  const applied = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.added, 1);
  assert.equal(await Film.countDocuments({ tmdbId: 810004 }), 1);
  assert.equal(await Film.countDocuments({ tmdbId: 810003 }), 0);
});

test('tmdbID без локального фильма: preview доверяет ID, apply создаёт через TMDB', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  tmdbHandler = tmdbRouter({
    details: { 810005: movieDetails(810005, 'Новый фильм', 2020) }
  });

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('tmdbID,Title,Year', ['810005,Новый фильм,2020'])
    }
  });

  assert.equal(preview.status, 200);
  assert.equal(preview.json.report.rows[0].status, 'matched_tmdb');
  assert.equal(preview.json.report.rows[0].tmdbId, 810005);
  assert.equal(tmdbCalls.length, 0, 'явный tmdbID не требует запроса в preview');

  const applied = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.added, 1);
  assert.equal(await Film.countDocuments({ tmdbId: 810005 }), 1);
});

test('ненайденная строка попадает в report.unmatched, а не теряется', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  tmdbHandler = tmdbRouter({ search: [] });

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('Title,Year,Review', ['Неизвестный фильм,1899,'])
    }
  });

  assert.equal(preview.status, 200);
  assert.equal(preview.json.report.summary.unmatched, 1);
  assert.deepEqual(preview.json.report.unmatched, [{
    row: 2,
    title: 'Неизвестный фильм',
    year: 1899,
    reason: 'not_found'
  }]);

  const applied = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.added, 0);
  assert.equal(applied.json.report.summary.unmatched, 1);
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 0);
});

test('дубли внутри CSV и повторный импорт не создают второй ListItem', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);
  const film = await createFilm('Повтор', { tmdbId: 810006 });

  const body = {
    listId: String(list._id),
    csv: csv('tmdbID,Title,Review', [
      `${film.tmdbId},Повтор,Первый`,
      `${film.tmdbId},Повтор,Второй`
    ])
  };

  const firstPreview = await call('/api/lists/import/preview', {
    method: 'POST', token, body
  });
  assert.equal(firstPreview.json.report.rows[0].status, 'matched_local');
  assert.equal(firstPreview.json.report.rows[1].status, 'duplicate');

  const firstApply = await call(`/api/lists/import/${firstPreview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(firstApply.json.report.summary.added, 1);
  assert.equal(firstApply.json.report.summary.duplicates, 1);
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 1);

  const secondPreview = await call('/api/lists/import/preview', {
    method: 'POST', token, body
  });
  assert.equal(secondPreview.json.report.rows[0].status, 'already_in_list');

  const secondApply = await call(`/api/lists/import/${secondPreview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(secondApply.json.report.summary.added, 0);
  assert.equal(secondApply.json.report.summary.alreadyInList, 1);
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 1);
});

test('повторный apply того же importId не дублирует элементы', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);
  const film = await createFilm('Один раз', { tmdbId: 810007 });

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('tmdbID,Title', [`${film.tmdbId},Один раз`])
    }
  });

  const first = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(first.json.report.summary.added, 1);

  const second = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.alreadyApplied, true);
  assert.equal(second.json.report.summary.added, 1, 'отчёт применённого импорта не меняется');
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 1);
});

// ─────────────────────────── ОТМЕНА И ПРАВА ───────────────────────────

test('отмена удаляет job и ничего не пишет в список', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);
  const film = await createFilm('Отмена', { tmdbId: 810008 });

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('tmdbID,Title', [`${film.tmdbId},Отмена`])
    }
  });
  assert.equal(preview.status, 200);

  const cancelled = await call(`/api/lists/import/${preview.json.importId}`, {
    method: 'DELETE', token
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.cancelled, true);

  assert.equal(await ImportJob.countDocuments({}), 0);
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 0);

  const applyAfterCancel = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(applyAfterCancel.status, 404);
});

test('права: чужой список — 403, админ — можно, новый список — только админ с ownerUserId', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const admin = await createUser({ isAdmin: true });
  const ownerToken = signAccessToken(owner._id);
  const strangerToken = signAccessToken(stranger._id);
  const adminToken = signAccessToken(admin._id);
  const list = await createList(owner);
  const film = await createFilm('Права', { tmdbId: 810009 });
  const body = {
    listId: String(list._id),
    csv: csv('tmdbID,Title', [`${film.tmdbId},Права`])
  };

  assert.equal((await call('/api/lists/import/preview', {
    method: 'POST', body
  })).status, 401);

  assert.equal((await call('/api/lists/import/preview', {
    method: 'POST', token: strangerToken, body
  })).status, 403);

  assert.equal((await call('/api/lists/import/preview', {
    method: 'POST', token: adminToken, body
  })).status, 200);

  // Не-админ не может создать список через импорт.
  assert.equal((await call('/api/lists/import/preview', {
    method: 'POST',
    token: ownerToken,
    body: { csv: body.csv }
  })).status, 400);

  // Админ создаёт новый список для owner.
  const adminNewList = await call('/api/lists/import/preview', {
    method: 'POST',
    token: adminToken,
    body: { ownerUserId: String(owner._id), title: 'Для владельца', csv: body.csv }
  });
  assert.equal(adminNewList.status, 200);
  assert.equal(adminNewList.json.listId, null);

  const applied = await call(`/api/lists/import/${adminNewList.json.importId}/apply`, {
    method: 'POST', token: adminToken
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.added, 1);

  const createdList = await List.findById(applied.json.list._id);
  assert.equal(String(createdList.ownerId), String(owner._id));
  assert.equal(String(createdList.createdBy), String(admin._id));
  assert.equal(createdList.title, 'Для владельца');
});

// ─────────────────────────── ОШИБКИ И ЛИМИТЫ ───────────────────────────

test('429 от TMDB повторяется по Retry-After, строка не теряется', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  let searchCalls = 0;
  tmdbHandler = async url => {
    const parsed = new URL(url.toString());
    tmdbCalls.push(url.toString());

    if (parsed.pathname === '/3/search/movie') {
      searchCalls += 1;
      // Первый ответ — rate limit. Ретрай должен пройти по Retry-After: 0.
      if (searchCalls === 1) return throttledResponse('0');
      return okJson({
        results: [{ id: 810010, title: 'После лимита', release_date: '2010-01-01' }]
      });
    }

    const movieMatch = parsed.pathname.match(/^\/3\/movie\/(\d+)$/);
    if (movieMatch) return okJson(movieDetails(810010, 'После лимита', 2010));

    return statusResponse(404);
  };

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('Title,Year', ['После лимита,2010'])
    }
  });

  assert.equal(preview.status, 200);
  assert.equal(preview.json.report.rows[0].status, 'matched_tmdb');
  assert.equal(preview.json.report.rows[0].tmdbId, 810010);
  assert.equal(searchCalls, 2, 'после 429 должен быть ровно один повтор');
});

test('TMDB недоступен: preview не падает, строка получает reason=tmdb_unavailable', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  tmdbHandler = async () => {
    throw new Error('network down');
  };

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('imdbID,Title', ['tt0000001,Фильм без TMDB'])
    }
  });

  assert.equal(preview.status, 200, 'импорт не должен падать целиком');
  assert.equal(preview.json.report.summary.unmatched, 1);
  assert.equal(preview.json.report.unmatched[0].reason, 'tmdb_unavailable');

  const applied = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST', token
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.unmatched, 1);
  assert.equal(await Film.countDocuments({}), 0);
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 0);
});

test('повтор после сбоя TMDB: retry перематчивает строку без нового CSV', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  tmdbHandler = async () => {
    throw new Error('network down');
  };

  const preview = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: {
      listId: String(list._id),
      csv: csv('imdbID,Title,Year,Review', ['tt7654321,Вернувшийся фильм,2015,Заметка'])
    }
  });
  assert.equal(preview.json.report.rows[0].status, 'unmatched');
  assert.equal(preview.json.report.unmatched[0].reason, 'tmdb_unavailable');

  // TMDB ожил — повторяем матчинг сохранённого превью.
  tmdbHandler = tmdbRouter({
    find: {
      tt7654321: [{ id: 810011, title: 'Вернувшийся фильм', release_date: '2015-03-01' }]
    },
    details: {
      810011: movieDetails(810011, 'Вернувшийся фильм', 2015)
    }
  });

  const retried = await call(`/api/lists/import/${preview.json.importId}/retry`, {
    method: 'POST',
    token
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.json.report.rows[0].status, 'matched_tmdb');
  assert.equal(retried.json.report.summary.unmatched, 0);

  const applied = await call(`/api/lists/import/${preview.json.importId}/apply`, {
    method: 'POST',
    token
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.report.summary.added, 1);
  assert.equal(await Film.countDocuments({ tmdbId: 810011 }), 1);
});

test('CSV больше 1 МБ отклоняется с понятной ошибкой', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  const huge = `Title\n${'a'.repeat(1024 * 1024 + 10)}\n`;
  const response = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: { listId: String(list._id), csv: huge }
  });

  assert.equal(response.status, 400);
  assert.equal(response.json.error.code, 'VALIDATION_ERROR');
  assert.match(response.json.error.message, /1 МБ/);
});

test('CSV без обязательных колонок отклоняется, а Title-only принимается', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner);

  const invalid = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: { listId: String(list._id), csv: 'Year,Review\n2001,текст\n' }
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.json.error.message, /tmdbID, imdbID или Title/);

  tmdbHandler = tmdbRouter({ search: [] });
  const valid = await call('/api/lists/import/preview', {
    method: 'POST',
    token,
    body: { listId: String(list._id), csv: 'Title,Year\nФильм,2001\n' }
  });
  assert.equal(valid.status, 200);
  assert.equal(valid.json.report.rows[0].status, 'unmatched');
});

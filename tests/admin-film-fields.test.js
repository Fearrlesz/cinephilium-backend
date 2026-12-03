// Интеграционные тесты админских эндпоинтов ручного переопределения полей фильма.
// Запуск: node --test tests/admin-film-fields.test.js
//
// Контракт, который здесь держим: manualFields — служебная метка модерации.
// Писать её может только админ через PATCH, читать — тоже только админ; на
// публичной странице метки быть не должно. Главное поведение: заморозка,
// выставленная через роут, переживает повторный импорт TMDB, а незамороженные
// поля при этом обновляются. База — in-memory MongoDB, внешний mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'admin-film-fields-test-access';
process.env.JWT_REFRESH_SECRET = 'admin-film-fields-test-refresh';
process.env.TMDB_API_KEY = 'admin-film-fields-test-tmdb';
process.env.TMDB_READ_TOKEN = 'admin-film-fields-test-read';
process.env.ADMIN_SECRET_KEY = 'admin-film-fields-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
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
let Action;
let Event;

// Мок TMDB ставится на каждый тест, чтобы импорт в тесте 6 не ушёл в сеть.
// originalFetch запоминаем до установки мока: локальные запросы к нашему серверу
// должны идти настоящим fetch, перехватываем только адрес api.themoviedb.org.
const originalFetch = global.fetch;
let ruPayload;
let enPayload;
let fetchCalls;

function signAccessToken(userId) {
  // isAdmin middleware читает из БД, а не из токена: в токене достаточно userId.
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

function tmdbFilm(overrides = {}) {
  return {
    id: 550,
    title: 'Бойцовский клуб',
    release_date: '1999-10-15',
    poster_path: '/poster-ru.jpg',
    overview: 'Описание на русском',
    genres: [{ name: 'Драма' }],
    credits: {
      crew: [{ job: 'Director', name: 'Дэвид Финчер' }],
      cast: [{ name: 'Брэд Питт' }, { name: 'Эдвард Нортон' }]
    },
    videos: { results: [{ type: 'Trailer', site: 'YouTube', key: 'trailer-key' }] },
    ...overrides
  };
}

function installTmdbMock() {
  global.fetch = async (url, options = {}) => {
    const href = String(url);
    if (!href.startsWith('https://api.themoviedb.org/')) {
      return originalFetch(url, options);
    }

    fetchCalls.push({ url: href, options });
    const language = new URL(href).searchParams.get('language');
    const payload = language === 'ru-RU' ? ruPayload : enPayload;

    if (payload === null) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => payload };
  };
}

// Счётчик, а не фиксированные email/nickname: beforeEach чистит коллекции, но
// уникальные индексы должны оставаться уникальными и при перезапуске тестов.
let userSeq = 0;
async function createUser({ isAdmin = false } = {}) {
  userSeq += 1;
  return User.create({
    email: `adminfields${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `adminfields${userSeq}`,
    isAdmin
  });
}

// Лимитеры ключуются по IP, поэтому каждый вызов получает свой адрес:
// иначе последовательность из нескольких PATCH в одном тесте упёрлась бы в 429.
let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token } = {}) {
  const headers = { 'x-forwarded-for': `198.51.100.${(ipSeq++ % 250) + 1}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;

  const response = await fetch(baseUrl + endpoint, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text };
}

// Фильм создаётся внутри каждого теста: общая фикстура в before была бы стёрта
// beforeEach, а тесты не должны зависеть друг от друга и от порядка выполнения.
async function seedFilm(overrides = {}) {
  return Film.create({
    tmdbId: 550,
    title: 'Бойцовский клуб',
    description: 'Старое описание',
    genres: ['Драма'],
    ...overrides
  });
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `admin-fields-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-admin-fields');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Action = require('../src/models/Action');
  Event = require('../src/models/Event');

  // Индексы (unique tmdbId, unique email/nickname) должны быть построены
  // до первого запроса: иначе гонка двух импортов не будет закрыта.
  await Promise.all([User.init(), Film.init(), Action.init(), Event.init()]);

  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  // Импорт из теста 6 пишет Action/Event при создании — очищаем и их тоже,
  // иначе следующий тест увидел бы чужие баллы и события.
  await Promise.all([User, Film, Action, Event].map(Model => Model.deleteMany({})));
  ruPayload = tmdbFilm();
  enPayload = {};
  fetchCalls = [];
  installTmdbMock();
});

afterEach(() => {
  // Возвращаем настоящий fetch: тесты не должны оставлять глобальный мок соседям.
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

// ─────────────────────────────── ЗАПИСЬ И ЧТЕНИЕ ─────────────────────────────

test('PATCH выставляет manualFields, GET возвращает заголовок и тот же список', async () => {
  const admin = await createUser({ isAdmin: true });
  const film = await seedFilm();
  const token = signAccessToken(admin._id);
  const url = `/api/admin/films/${film._id}/fields`;

  const patched = await call(url, {
    method: 'PATCH', token, body: { manualFields: ['title', 'genres'] }
  });
  assert.equal(patched.status, 200);
  assert.equal(String(patched.json.id), String(film._id));
  assert.deepEqual(patched.json.manualFields, ['title', 'genres']);

  // GET читает именно сохранённый документ, а не ответ PATCH из памяти.
  const got = await call(url, { token });
  assert.equal(got.status, 200);
  assert.equal(String(got.json.id), String(film._id));
  assert.equal(got.json.title, 'Бойцовский клуб');
  assert.deepEqual(got.json.manualFields, ['title', 'genres']);
});

// ─────────────────────────────── ДУБЛИКАТЫ ──────────────────────────────────

test('дубликаты дедуплицируются, а пустой список снимает все заморозки', async () => {
  const admin = await createUser({ isAdmin: true });
  const film = await seedFilm();
  const token = signAccessToken(admin._id);
  const url = `/api/admin/films/${film._id}/fields`;

  const patched = await call(url, {
    method: 'PATCH', token, body: { manualFields: ['title', 'title', 'genres'] }
  });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.json.manualFields, ['title', 'genres']);

  const got = await call(url, { token });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json.manualFields, ['title', 'genres']);

  // [] — валидное состояние, а не ошибка: $set должен заменить список целиком.
  const cleared = await call(url, {
    method: 'PATCH', token, body: { manualFields: [] }
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json.manualFields, []);

  const afterClear = await call(url, { token });
  assert.equal(afterClear.status, 200);
  assert.deepEqual(afterClear.json.manualFields, []);
});

// ─────────────────────────── ВАЛИДАЦИЯ СПИСКА ───────────────────────────────

test('невалидный список даёт 400 и не меняет manualFields в базе', async () => {
  const admin = await createUser({ isAdmin: true });
  const film = await seedFilm();
  const token = signAccessToken(admin._id);

  const before = await Film.findById(film._id).select('manualFields').lean();
  assert.deepEqual(before.manualFields, []);

  // Все три формы брака проходят через parseManualFields до записи: не массив,
  // элемент не строка, элемент вне белого списка. Частичной записи быть не должно.
  for (const manualFields of ['title', [123], ['title', 'unknownField']]) {
    const response = await call(`/api/admin/films/${film._id}/fields`, {
      method: 'PATCH', token, body: { manualFields }
    });
    assert.equal(response.status, 400, `невалидное значение: ${JSON.stringify(manualFields)}`);
    assert.equal(response.json.error.code, 'VALIDATION_ERROR');
  }

  // Валидация всего массива идёт до $set: откат частично записанных полей не нужен.
  const after = await Film.findById(film._id).select('manualFields').lean();
  assert.deepEqual(after.manualFields, before.manualFields);
});

test('media-поля credits/studios/media запрещены белым списком', async () => {
  const admin = await createUser({ isAdmin: true });
  const film = await seedFilm();
  const token = signAccessToken(admin._id);

  // Это не опечатка в одном поле: все три относятся к обогащению, и ни одно
  // не должно стать заморозкой — иначе новые актёры/студии не приедут никогда.
  for (const field of ['credits', 'studios', 'media']) {
    const response = await call(`/api/admin/films/${film._id}/fields`, {
      method: 'PATCH', token, body: { manualFields: [field] }
    });
    assert.equal(response.status, 400, `${field} должен быть запрещён`);
    assert.equal(response.json.error.code, 'VALIDATION_ERROR');
  }

  const after = await Film.findById(film._id).select('manualFields').lean();
  assert.deepEqual(after.manualFields, []);
});

// ───────────────────────── ДОСТУП И ОТСУТСТВИЕ ФИЛЬМА ───────────────────────

test('нет токена — 401, не админ — 403, битый/отсутствующий id — 404', async () => {
  const admin = await createUser({ isAdmin: true });
  const regular = await createUser({ isAdmin: false });
  const film = await seedFilm();
  const adminToken = signAccessToken(admin._id);
  const url = `/api/admin/films/${film._id}/fields`;

  const anonymous = await call(url, {
    method: 'PATCH', body: { manualFields: ['title'] }
  });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.error.code, 'UNAUTHORIZED');

  const notAdmin = await call(url, {
    method: 'PATCH', token: signAccessToken(regular._id), body: { manualFields: ['title'] }
  });
  assert.equal(notAdmin.status, 403);
  assert.equal(notAdmin.json.error.code, 'FORBIDDEN');

  const body = { manualFields: ['title'] };
  const badIdPatch = await call('/api/admin/films/not-an-object-id/fields', {
    method: 'PATCH', token: adminToken, body
  });
  assert.equal(badIdPatch.status, 404);
  assert.equal(badIdPatch.json.error.code, 'FILM_NOT_FOUND');

  // Валидный, но несуществующий ObjectId — тот же код: UI различает «нет фильма».
  const missingId = '507f1f77bcf86cd799439011';
  const missingPatch = await call(`/api/admin/films/${missingId}/fields`, {
    method: 'PATCH', token: adminToken, body
  });
  assert.equal(missingPatch.status, 404);
  assert.equal(missingPatch.json.error.code, 'FILM_NOT_FOUND');

  const badIdGet = await call('/api/admin/films/not-an-object-id/fields', { token: adminToken });
  assert.equal(badIdGet.status, 404);
  assert.equal(badIdGet.json.error.code, 'FILM_NOT_FOUND');

  const missingGet = await call(`/api/admin/films/${missingId}/fields`, { token: adminToken });
  assert.equal(missingGet.status, 404);
  assert.equal(missingGet.json.error.code, 'FILM_NOT_FOUND');

  // Ни одна из неуспешных попыток не должна оставить запись в базе.
  const after = await Film.findById(film._id).select('manualFields').lean();
  assert.deepEqual(after.manualFields, []);
});

// ────────────────────────────── СКВОЗНОЙ СЦЕНАРИЙ ───────────────────────────

test('заморозка через админ-роут переживает импорт, описание обновляется из TMDB', async () => {
  const user = await createUser();
  const admin = await createUser({ isAdmin: true });
  const film = await seedFilm();

  const patched = await call(`/api/admin/films/${film._id}/fields`, {
    method: 'PATCH',
    token: signAccessToken(admin._id),
    body: { manualFields: ['title'] }
  });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.json.manualFields, ['title']);

  // TMDB отдаёт новое название и новое описание; title заморожен, description — нет.
  ruPayload = tmdbFilm({ title: 'Новое название', overview: 'Новое описание' });
  enPayload = {};

  const imported = await call('/api/films/import', {
    method: 'POST', token: signAccessToken(user._id), body: { tmdbId: 550 }
  });
  assert.equal(imported.status, 200, 'фильм уже существует — создание невозможно');
  assert.equal(imported.json.alreadyExists, true);

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.title, 'Бойцовский клуб', 'ручное название не откатывается TMDB');
  assert.equal(stored.description, 'Новое описание', 'незамороженное поле обновляется');
  assert.deepEqual(stored.manualFields, ['title'], 'метка сохраняется для следующих импортов');

  // Публичная страница обязана показать те же значения и не раскрыть саму метку.
  const publicPage = await call(`/api/films/${film._id}`);
  assert.equal(publicPage.status, 200);
  assert.equal(publicPage.json.title, 'Бойцовский клуб');
  assert.equal(publicPage.json.description, 'Новое описание');
  assert.equal(publicPage.json.manualFields, undefined);
});

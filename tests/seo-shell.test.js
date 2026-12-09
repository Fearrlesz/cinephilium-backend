// Интеграционные тесты динамических метаданных (/api/seo/shell/*).
// Запуск: node --test tests/seo-shell.test.js
//
// Что проверяем:
//   бот получает 200 и HTML с подставленными title/description/og:image/
//   canonical/JSON-LD; браузер — 302 на страницу фронтенда;
//   фильм без оценок не отдаёт aggregateRating;
//   битый и несуществующий id — 404;
//   недоступный фронтенд — 302, а не 500;
//   юнит-проверки injectMeta: вставка отсутствующих тегов и экранирование JSON-LD.
//
// Сеть не нужна: оболочка фронтенда подменяется заглушкой через global.fetch.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'shell-test-access';
process.env.JWT_REFRESH_SECRET = 'shell-test-refresh';
process.env.TMDB_API_KEY = 'shell-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'shell-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.CLIENT_URL = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Film = require('../src/models/Film');
const Person = require('../src/models/Person');
const { injectMeta, resetShellCache } = require('../src/services/seo/shell');

const BOT_UA = 'TelegramBot (like TwitterBot)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36';

// Минимальная оболочка: то, что реально приходит из build/index.html.
const SHELL = [
  '<!DOCTYPE html>',
  '<html lang="ru">',
  '<head>',
  '<meta charset="utf-8">',
  '<title>Cinephilium — Храм честного кино</title>',
  '<meta name="description" content="Описание по умолчанию">',
  '<meta property="og:title" content="Cinephilium">',
  '<meta property="og:description" content="Описание по умолчанию">',
  '<meta property="og:image" content="https://film.ru/og-default.png">',
  '<meta name="twitter:card" content="summary_large_image">',
  '</head>',
  '<body><div id="root"></div><script src="/static/js/main.js"></script></body>',
  '</html>'
].join('\n');

const realFetch = global.fetch;

let mongod;
let server;
let baseUrl;
let dbPath;
let filmId;
let unratedFilmId;

function htmlOf(response) {
  return response.text();
}

/** Достаёт значение content у метатега по имени или property. */
function metaContent(html, key) {
  const pattern = new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)"`);
  const match = html.match(pattern);
  return match ? match[1] : null;
}

/**
 * Подменяет только запрос оболочки фронтенда. Остальные вызовы (запросы самих
 * тестов к локальному серверу) идут в настоящий fetch.
 */
function stubShell({ fail = false } = {}) {
  global.fetch = async (url, options) => {
    const target = String(url);
    if (target.includes('/index.html')) {
      if (fail) throw new Error('connect ECONNREFUSED 127.0.0.1:9');
      return { ok: true, status: 200, text: async () => SHELL };
    }
    return realFetch(target, options);
  };
}

before(async () => {
  dbPath = `${process.cwd()}/.mongo-test/seo-shell-${process.pid}-${Date.now()}`;
  fs.mkdirSync(dbPath, { recursive: true });
  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  await mongoose.connect(mongod.getUri(), { dbName: 'seo-shell-test' });

  const app = require('../src/app');
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  global.fetch = realFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  if (dbPath) {
    try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* Windows держит файлы */ }
  }
});

beforeEach(async () => {
  resetShellCache();
  stubShell();

  await Promise.all([
    Film.deleteMany({}),
    Person.deleteMany({})
  ]);

  const rated = await Film.create({
    tmdbId: 155,
    title: 'Тёмный рыцарь',
    originalTitle: 'The Dark Knight',
    year: 2008,
    description: 'Бэтмен поднимает ставки в войне с преступностью в Готэме, сталкиваясь с Джокером.',
    genres: ['боевик', 'драма', 'триллер'],
    runtime: 152,
    posterPath: '/qJ2tW6WMUDux911r6m7haRef0WH.jpg',
    director: 'Кристофер Нолан',
    credits: [
      { name: 'Кристофер Нолан', job: 'Director', department: 'Directing', creditType: 'crew', order: 0 },
      { name: 'Кристиан Бэйл', character: 'Bruce Wayne', creditType: 'cast', order: 0 },
      { name: 'Хит Леджер', character: 'Joker', creditType: 'cast', order: 1 }
    ],
    stats: { averageCombined: 86.4, fullCount: 214 }
  });
  filmId = String(rated._id);

  const unrated = await Film.create({
    tmdbId: 999001,
    title: 'Фильм без оценок',
    year: 2024,
    stats: { averageCombined: 0, fullCount: 0 }
  });
  unratedFilmId = String(unrated._id);

  await Person.create({ tmdbId: 525, name: 'Кристофер Нолан', knownForDepartment: 'Directing' });
});

test('бот получает HTML с метаданными фильма и JSON-LD', async () => {
  const response = await fetch(`${baseUrl}/api/seo/shell/film/${filmId}`, {
    headers: { 'user-agent': BOT_UA }
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);

  const html = await htmlOf(response);
  assert.match(html, /<title>Тёмный рыцарь \(2008\) — оценки и рецензии — Cinephilium<\/title>/);
  assert.match(html, new RegExp(`<link rel="canonical" href="https://film\\.ru/film/${filmId}">`));
  assert.match(metaContent(html, 'og:type'), /video\.movie/);
  assert.match(metaContent(html, 'og:image'), new RegExp(`/api/og/film/${filmId}\\.png`));
  assert.match(metaContent(html, 'og:description'), /Бэтмен поднимает ставки/);
  assert.match(html, /application\/ld\+json/);
  assert.match(html, /"@type":"Movie"/);
  assert.match(html, /"ratingValue":"8\.6"/);
  assert.match(html, /"ratingCount":214/);
  assert.match(html, /"name":"Кристофер Нолан"/);
});

test('фильм без оценок не отдаёт aggregateRating', async () => {
  const response = await fetch(`${baseUrl}/api/seo/shell/film/${unratedFilmId}`, {
    headers: { 'user-agent': BOT_UA }
  });

  assert.equal(response.status, 200);
  const html = await htmlOf(response);
  assert.match(html, /"@type":"Movie"/);
  assert.doesNotMatch(html, /aggregateRating/);
});

test('браузер получает редирект на страницу фронтенда, а не HTML', async () => {  const response = await fetch(`${baseUrl}/api/seo/shell/film/${filmId}`, {
    headers: { 'user-agent': BROWSER_UA },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `https://film.ru/film/${filmId}`);
});

test('curl и wget получают HTML: по ним проверяют метаданные', async () => {
  for (const ua of ['curl/8.4.0', 'Wget/1.21.4']) {
    const response = await fetch(`${baseUrl}/api/seo/shell/film/${filmId}`, {
      headers: { 'user-agent': ua }
    });
    assert.equal(response.status, 200, ua);
    const html = await htmlOf(response);
    assert.match(html, /<meta property="og:title"/);
  }
});

test('страница персоны по tmdbId отдаёт Person и og:type profile', async () => {
  const response = await fetch(`${baseUrl}/api/seo/shell/person/525`, {
    headers: { 'user-agent': BOT_UA }
  });

  assert.equal(response.status, 200);
  const html = await htmlOf(response);
  assert.match(html, /<title>Кристофер Нолан — Cinephilium<\/title>/);
  assert.equal(metaContent(html, 'og:type'), 'profile');
  assert.match(html, /"@type":"Person"/);
});

test('несуществующая персона — 404', async () => {
  const response = await fetch(`${baseUrl}/api/seo/shell/person/999999999`, {
    headers: { 'user-agent': BOT_UA }
  });

  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.error.code, 'NOT_FOUND');
  assert.match(body.error.message, /Персона не найдена/);
});

test('битый id фильма — 404 без обращения в базу', async () => {
  for (const id of ['not-an-id', '123', '507f1f77bcf86cd79943901', '507f1f77bcf86cd79943901z']) {
    const response = await fetch(`${baseUrl}/api/seo/shell/film/${id}`, {
      headers: { 'user-agent': BOT_UA }
    });
    assert.equal(response.status, 404, `id=${id}`);
    const body = await response.json();
    assert.equal(body.error.message, 'Фильм не найден');
  }
});

test('несуществующий фильм — 404', async () => {
  const response = await fetch(`${baseUrl}/api/seo/shell/film/507f1f77bcf86cd799439011`, {
    headers: { 'user-agent': BOT_UA }
  });

  assert.equal(response.status, 404);
  const body = await response.json();
  assert.equal(body.error.message, 'Фильм не найден');
});

test('недоступный фронтенд — редирект вместо 500', async () => {
  stubShell({ fail: true });

  const response = await fetch(`${baseUrl}/api/seo/shell/film/${filmId}`, {
    headers: { 'user-agent': BOT_UA },
    redirect: 'manual'
  });

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `https://film.ru/film/${filmId}`);
});

test('injectMeta заменяет существующие теги и вставляет канонический URL', async () => {
  const html = injectMeta(SHELL, {
    title: 'Проверка заголовка',
    description: 'Описание страницы',
    url: 'https://film.ru/film/x',
    image: 'https://api.film.ru/api/og/film/x.png',
    type: 'video.movie'
  });

  assert.match(html, /<title>Проверка заголовка<\/title>/);
  assert.equal(metaContent(html, 'description'), 'Описание страницы');
  assert.equal(metaContent(html, 'og:title'), 'Проверка заголовка');
  assert.equal(metaContent(html, 'og:url'), 'https://film.ru/film/x');
  assert.equal(metaContent(html, 'og:image'), 'https://api.film.ru/api/og/film/x.png');
  assert.equal(metaContent(html, 'twitter:card'), 'summary_large_image');
  assert.match(html, /<link rel="canonical" href="https:\/\/film\.ru\/film\/x">/);
  // Порядок в <head> не разъезжается: title идёт до закрывающего тега один раз.
  assert.equal((html.match(/<title>/g) || []).length, 1);
});

test('injectMeta добавляет отсутствующие теги и экранирует JSON-LD', async () => {
  const bare = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"></head><body></body></html>';
  const html = injectMeta(bare, {
    title: 'Тест',
    description: 'Описание',
    url: 'https://film.ru/film/y',
    image: 'https://api.film.ru/api/og/film/y.png',
    jsonLd: { '@type': 'Movie', name: '</script><b>x' }
  });

  assert.equal(metaContent(html, 'og:image'), 'https://api.film.ru/api/og/film/y.png');
  assert.match(html, /<link rel="canonical" href="https:\/\/film\.ru\/film\/y">/);
  assert.ok(html.includes('\\u003c/script>'));
  assert.doesNotMatch(html, /"name":"<\/script>/);
  assert.equal((html.match(/<head>/g) || []).length, 1);
});

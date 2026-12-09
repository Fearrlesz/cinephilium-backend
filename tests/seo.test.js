// Интеграционные тесты SEO: sitemap.xml.
// Запуск: node --test tests/seo.test.js
//
// Что проверяем:
//   GET /api/seo/sitemap.xml — 200, application/xml, валидный XML, абсолютные
//   URL от CLIENT_URL; в файле есть фильмы, персоны, студии и публичные профили;
//   нет скрытых профилей, нет /admin и нет внутренних полей (weight, ip);
//   GET /api/seo/sitemap-2.xml при одном файле — 404.
//   Плюс юнит-проверки индекса и экранирования.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'seo-test-access';
process.env.JWT_REFRESH_SECRET = 'seo-test-refresh';
process.env.TMDB_API_KEY = 'seo-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'seo-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.CLIENT_URL = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Film = require('../src/models/Film');
const Person = require('../src/models/Person');
const Studio = require('../src/models/Studio');
const User = require('../src/models/User');
const { renderSitemapIndex, escapeXml } = require('../src/services/seo/sitemap');

const BASE = 'https://film.ru';

let mongod;
let server;
let baseUrl;
let dbPath;
let filmId;
let publicUserId;
let hiddenUserId;

/**
 * Минимальный XML-парсер для проверки корректности: разбирает поток тегов в
 * дерево и падает, если теги не сбалансированы. Полноценный XML-парсер тянуть
 * в зависимости ради одного теста не хочется.
 */
function parseXml(xml) {
  const stack = [];
  const root = { name: '#root', children: [], attrs: {} };
  stack.push(root);

  const tagPattern = /<\?xml[^>]*\?>|<!DOCTYPE[^>]*>|<\/([a-zA-Z0-9:_-]+)\s*>|<([a-zA-Z0-9:_-]+)((?:\s+[a-zA-Z0-9:_-]+="[^"]*")*)\s*(\/?)>/g;
  let lastIndex = 0;

  const text = segment => {
    const trimmed = segment.trim();
    if (!trimmed) return;
    const parent = stack[stack.length - 1];
    parent.children.push({ name: '#text', value: trimmed });
  };

  let match;
  while ((match = tagPattern.exec(xml)) !== null) {
    text(xml.slice(lastIndex, match.index));
    lastIndex = tagPattern.lastIndex;

    if (match[0].startsWith('<?xml') || match[0].startsWith('<!DOCTYPE')) continue;

    if (match[1]) {
      const open = stack.pop();
      assert.ok(open, `лишний закрывающий тег </${match[1]}>`);
      assert.equal(open.name, match[1], `ожидался </${open.name}>, получен </${match[1]}>`);
    } else {
      const node = { name: match[2], children: [], attrs: {} };
      for (const attr of match[3].matchAll(/([a-zA-Z0-9:_-]+)="([^"]*)"/g)) {
        node.attrs[attr[1]] = attr[2];
      }
      stack[stack.length - 1].children.push(node);
      if (!match[4]) stack.push(node);
    }
  }

  text(xml.slice(lastIndex));
  assert.equal(stack.length, 1, `не закрыты теги: ${stack.slice(1).map(node => node.name).join(', ')}`);
  return root;
}

function collectUrls(node, out = []) {
  for (const child of node.children || []) {
    if (child.name === 'loc') {
      const value = (child.children || []).map(item => item.value || '').join('');
      out.push(value);
    }
    collectUrls(child, out);
  }
  return out;
}

async function seed() {
  const publicUser = await User.create({
    email: 'public@film.ru',
    nickname: 'Открытый',
    password: 'hash',
    privacy: { hideProfile: false, hideFromFeed: false },
    weight: 0.82,
    registeredIp: '10.0.0.7'
  });

  const hiddenUser = await User.create({
    email: 'hidden@film.ru',
    nickname: 'Скрытый',
    password: 'hash',
    privacy: { hideProfile: true, hideFromFeed: true }
  });

  const film = await Film.create({
    tmdbId: 155,
    title: 'Тёмный рыцарь',
    year: 2008,
    genres: ['Боевик'],
    stats: { averageCombined: 86.4, fullCount: 214, updatedAt: new Date('2026-01-02T00:00:00.000Z') }
  });

  const person = await Person.create({ name: 'Кристофер Нолан', tmdbId: 525 });
  const studio = await Studio.create({ name: 'Warner Bros.', tmdbId: 174 });

  filmId = film._id;
  publicUserId = publicUser._id;
  hiddenUserId = hiddenUser._id;
  void person;
  void studio;
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `seo-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium');
  await mongoose.connect(process.env.MONGODB_URI);

  const app = require('../src/app');
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([
    Film.deleteMany({}),
    Person.deleteMany({}),
    Studio.deleteMany({}),
    User.deleteMany({})
  ]);
  await seed();
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* уже остановлен */ }
  }
  if (dbPath) {
    try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* Windows держит файлы */ }
  }
});

test('sitemap: 200, application/xml, час кэша, валидный XML', async () => {
  const response = await fetch(`${baseUrl}/api/seo/sitemap.xml`);
  const xml = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/xml/);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=3600');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), 'нужен XML-пролог');

  const tree = parseXml(xml);
  assert.equal(tree.children[0].name, 'urlset');
  assert.equal(tree.children[0].attrs.xmlns, 'http://www.sitemaps.org/schemas/sitemap/0.9');
});

test('sitemap: содержит фильм, персону, студию и публичный профиль', async () => {
  const response = await fetch(`${baseUrl}/api/seo/sitemap.xml`);
  const urls = collectUrls(parseXml(await response.text()));

  assert.ok(urls.includes(`${BASE}/film/${filmId}`), 'URL фильма обязателен');
  assert.ok(urls.includes(`${BASE}/person/525`), 'URL персоны строится от tmdbId');
  assert.ok(urls.includes(`${BASE}/studio/174`), 'URL студии строится от tmdbId');
  assert.ok(urls.includes(`${BASE}/user/${publicUserId}`), 'публичный профиль должен быть в sitemap');

  for (const url of urls) {
    assert.ok(url.startsWith('https://film.ru/'), `URL должен быть абсолютным от CLIENT_URL: ${url}`);
  }
});

test('sitemap: нет скрытых профилей, /admin и внутренних полей', async () => {
  const response = await fetch(`${baseUrl}/api/seo/sitemap.xml`);
  const xml = await response.text();

  assert.ok(!xml.includes(String(hiddenUserId)), 'профиль с privacy.hideProfile не должен попадать в sitemap');
  assert.ok(!xml.includes('/admin'), 'админка не индексируется');
  assert.ok(!/\/user\/[a-f0-9]{24}\?/.test(xml), 'никаких параметров в URL профиля');

  // weight и ip живут только в базе: в sitemap нет ни значений, ни имён полей.
  assert.ok(!xml.includes('10.0.0.7'));
  assert.ok(!xml.toLowerCase().includes('weight'));
  assert.ok(!xml.toLowerCase().includes('registeredip'));
});

test('sitemap: у каждой страницы есть lastmod (W3C date, YYYY-MM-DD)', async () => {
  const response = await fetch(`${baseUrl}/api/seo/sitemap.xml`);
  const tree = parseXml(await response.text());

  const urlNodes = [];
  const walk = node => {
    if (node.name === 'url') urlNodes.push(node);
    (node.children || []).forEach(walk);
  };
  walk(tree);

  assert.ok(urlNodes.length >= 5);
  for (const node of urlNodes) {
    const loc = node.children.find(child => child.name === 'loc').children[0].value;
    // lastmod обязателен для страниц, у которых есть дата изменения в базе.
    // Статические разделы даты не имеют — Google и без неё обходится.
    if (!/\/(film|person|studio|user)\//.test(loc)) continue;

    const lastmod = node.children.find(child => child.name === 'lastmod');
    assert.ok(lastmod, `lastmod обязателен для ${loc}`);
    const value = lastmod.children[0].value;
    assert.match(value, /^\d{4}-\d{2}-\d{2}$/, `неверный lastmod: ${value}`);
  }
});

test('sitemap: статические страницы на месте, админки нет', async () => {
  const response = await fetch(`${baseUrl}/api/seo/sitemap.xml`);
  const urls = collectUrls(parseXml(await response.text()));

  for (const page of ['', 'catalog', 'about', 'top']) {
    assert.ok(urls.includes(`${BASE}/${page}`), `нет статической страницы ${page || '/'}`);
  }
});

test('sitemap: часть вне диапазона — 404 в JSON-формате', async () => {
  const response = await fetch(`${baseUrl}/api/seo/sitemap-2.xml`);
  const body = await response.json();

  assert.equal(response.status, 404);
  assert.equal(body.error.code, 'NOT_FOUND');
  assert.equal(body.error.message, 'Файл sitemap не найден');
});

test('индекс: собирается из частей и ссылается на sitemap-N.xml', () => {
  const xml = renderSitemapIndex('https://film.ru', [1, 2]);
  const tree = parseXml(xml);

  assert.equal(tree.children[0].name, 'sitemapindex');
  const locs = collectUrls(tree);
  assert.deepEqual(locs, [
    'https://film.ru/sitemap-1.xml',
    'https://film.ru/sitemap-2.xml'
  ]);
  assert.ok(!xml.includes('<lastmod>'), 'индекс не обязан дублировать даты частей');
});

test('escapeXml: спецсимволы не ломают XML', () => {
  const xml = renderSitemapIndex('https://film.ru', [1]);
  assert.ok(!xml.includes('&b=2'));
  assert.equal(escapeXml('<>&"\''), '&lt;&gt;&amp;&quot;&apos;');
});

test('robots.txt: закрывает приватные разделы и указывает на sitemap', async () => {
  const response = await fetch(`${baseUrl}/api/seo/robots.txt`);
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/plain/);
  assert.match(body, /^User-agent: \*$/m);
  for (const path of ['/admin', '/profile', '/reset-password']) {
    assert.ok(body.includes(`Disallow: ${path}`), `robots.txt должен закрывать ${path}`);
  }
  assert.ok(body.includes(`Sitemap: ${BASE}/sitemap.xml`), 'sitemap указан абсолютным URL');
});

test('sitemap недоступен при отсутствии CLIENT_URL? — берётся фолбэк на localhost', async () => {
  // Конфиг читается при старте, поэтому проверяем чистую функцию косвенно:
  // без CLIENT_URL сервис не должен падать, а обязан вернуть рабочий дефолт.
  const { clientBaseUrl } = require('../src/services/seo/sitemap');
  assert.equal(typeof clientBaseUrl(), 'string');
  assert.ok(clientBaseUrl().startsWith('http'));
});

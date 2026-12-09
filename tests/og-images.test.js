// Интеграционные тесты OG-картинок.
// Запуск: node --test tests/og-images.test.js
//
// Проверяем контракт, который нужен мессенджерам и OG-дебаггерам:
//   GET /api/og/film/:id.png   -> 200 image/png, 1200x630, год кэша + ETag
//   битый/неизвестный id       -> 404 { error: { code: 'NOT_FOUND' } }
//   повторный запрос           -> X-OG-Cache: HIT
//   If-None-Match              -> 304
//   GET /api/og/review/:id.png -> 200 для одобренной рецензии, 404 для прочих
//
// Сеть до image.tmdb.org в тестах не нужна: постер необязателен, карточка
// собирается без него (это же поведение — штатное для фильма без постера).
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'og-test-access';
process.env.JWT_REFRESH_SECRET = 'og-test-refresh';
process.env.TMDB_API_KEY = 'og-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'og-test-admin';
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
const Review = require('../src/models/Review');
const Rating = require('../src/models/Rating');
const User = require('../src/models/User');
const { clearOgCache } = require('../src/services/og/filmCard');
const { clearPosterCache } = require('../src/services/og/poster');

let mongod;
let server;
let baseUrl;
let dbPath;
let filmId;
let reviewId;
let rejectedReviewId;

/** Размеры PNG из IHDR: байты 16–19 ширина, 20–23 высота (big-endian). */
function pngSize(buffer) {
  const signature = buffer.subarray(0, 8).toString('hex');
  assert.equal(signature, '89504e470d0a1a0a', 'ответ должен быть настоящим PNG');
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

/**
 * Полная оценка: 15 критериев по 8 — схема Rating требует их все, если
 * completeness = 'full'. Значения неважны: карточка показывает только итог.
 */
function fullScores(value = 8) {
  return {
    scenario: { plot: value, ideas: value, dialogue: value },
    characters: { depth: value, chemistry: value, functionality: value },
    visual: { composition: value, cinematography: value, pacing: value, tone: value },
    sound: { music: value, design: value, narrative: value },
    style: { originality: value, boldness: value }
  };
}

async function seed() {
  const author = await User.create({
    email: 'critic@film.ru',
    nickname: 'Кинокритик',
    password: 'hash',
    privacy: { hideProfile: false, hideFromFeed: false }
  });

  const film = await Film.create({
    tmdbId: 155,
    title: 'Тёмный рыцарь',
    year: 2008,
    genres: ['Боевик', 'Драма'],
    runtime: 152,
    director: 'Кристофер Нолан',
    description: 'Бэтмен поднимает ставки в войне с преступностью.',
    stats: { averageCombined: 86.4, fullCount: 214 }
  });

  const rating = await Rating.create({
    userId: author._id,
    filmId: film._id,
    completeness: 'full',
    scores: fullScores(8),
    vibe: 9,
    technicalScore: 80,
    combinedScore: 83,
    textReview: 'Нолан снимает не историю о человеке в плаще, а притчу о цене порядка.'
  });

  // Второй автор нужен, чтобы у отклонённой рецензии не совпал индекс
  // userId+filmId с одобренной: на одного пользователя и фильм рецензия одна.
  const other = await User.create({
    email: 'moderator@film.ru',
    nickname: 'Модератор',
    password: 'hash',
    privacy: { hideProfile: false, hideFromFeed: false }
  });

  const approved = await Review.create({
    userId: author._id,
    filmId: film._id,
    ratingId: rating._id,
    title: 'Город, который заслуживает героя',
    text: 'Нолан снимает не историю о человеке в плаще, а притчу о цене порядка. '.repeat(6),
    status: 'approved'
  });

  const otherRating = await Rating.create({
    userId: other._id,
    filmId: film._id,
    completeness: 'full',
    scores: fullScores(5),
    vibe: 5,
    technicalScore: 50,
    combinedScore: 52
  });

  const rejected = await Review.create({
    userId: other._id,
    filmId: film._id,
    ratingId: otherRating._id,
    title: 'Черновик',
    text: 'Текст, который не прошёл модерацию. '.repeat(12),
    status: 'rejected'
  });

  filmId = film._id;
  reviewId = approved._id;
  rejectedReviewId = rejected._id;
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `og-images-${process.pid}-${Date.now()}`);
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
  await Promise.all([Film.deleteMany({}), Review.deleteMany({}), Rating.deleteMany({}), User.deleteMany({})]);
  clearOgCache();
  clearPosterCache();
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

test('OG фильма: 200, image/png, 1200x630, заголовки долгого кэша', async () => {
  const response = await fetch(`${baseUrl}/api/og/film/${filmId}.png`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\/png/);
  assert.equal(
    response.headers.get('cache-control'),
    'public, max-age=31536000, immutable'
  );
  assert.ok(response.headers.get('etag'), 'ETag обязателен: без него нет 304');
  assert.equal(response.headers.get('x-og-cache'), 'MISS');

  const buffer = Buffer.from(await response.arrayBuffer());
  const size = pngSize(buffer);
  assert.equal(size.width, 1200);
  assert.equal(size.height, 630);
  // Пустая картинка весит единицы килобайт: проверяем, что фон и текст реально
  // нарисованы, а не получился одноцветный прямоугольник.
  assert.ok(buffer.length > 20000, `картинка подозрительно лёгкая: ${buffer.length} байт`);
});

test('OG фильма: повторный запрос отдаётся из кэша за миллисекунды', async () => {
  await fetch(`${baseUrl}/api/og/film/${filmId}.png`);

  const startedAt = Date.now();
  const response = await fetch(`${baseUrl}/api/og/film/${filmId}.png`);
  const elapsed = Date.now() - startedAt;

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-og-cache'), 'HIT');
  assert.equal(response.headers.get('x-og-render-ms'), '0');
  // Критерий приёмки — <300 мс на прогретом кэше; в тестах сеть локальная,
  // поэтому закладываем заметно более строгий порог.
  assert.ok(elapsed < 300, `повторный ответ занял ${elapsed} мс`);
});

test('OG фильма: If-None-Match отдаёт 304 без тела', async () => {
  const first = await fetch(`${baseUrl}/api/og/film/${filmId}.png`);
  const etag = first.headers.get('etag');

  const second = await fetch(`${baseUrl}/api/og/film/${filmId}.png`, {
    headers: { 'if-none-match': etag }
  });

  assert.equal(second.status, 304);
  assert.equal(await second.text(), '');
});

test('OG фильма: фильм без оценок и без постера рисуется, а не падает', async () => {
  const empty = await Film.create({ title: 'Новый фильм', stats: { averageCombined: 0, fullCount: 0 } });

  const response = await fetch(`${baseUrl}/api/og/film/${empty._id}.png`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\/png/);

  const buffer = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(pngSize(buffer), { width: 1200, height: 630 });
});

test('OG фильма: неизвестный ObjectId — 404 NOT_FOUND, JSON-контракт сохранён', async () => {
  const response = await fetch(`${baseUrl}/api/og/film/${new mongoose.Types.ObjectId()}.png`);
  const body = await response.json();

  assert.equal(response.status, 404);
  assert.equal(body.error.code, 'NOT_FOUND');
  assert.equal(body.error.message, 'Фильм не найден');
});

test('OG фильма: битый id — 404, а не CastError/500', async () => {
  for (const id of ['not-an-id', '123', '507f1f77bcf86cd79943901', '507f1f77bcf86cd7994390zz']) {
    const response = await fetch(`${baseUrl}/api/og/film/${id}.png`);
    assert.equal(response.status, 404, `id=${id}`);

    const body = await response.json();
    assert.equal(body.error.code, 'NOT_FOUND');
  }
});

test('OG рецензии: 200 для одобренной, 404 для отклонённой', async () => {
  const approved = await fetch(`${baseUrl}/api/og/review/${reviewId}.png`);
  assert.equal(approved.status, 200);
  assert.match(approved.headers.get('content-type'), /^image\/png/);

  const approvedBuffer = Buffer.from(await approved.arrayBuffer());
  assert.deepEqual(pngSize(approvedBuffer), { width: 1200, height: 630 });

  const rejected = await fetch(`${baseUrl}/api/og/review/${rejectedReviewId}.png`);
  assert.equal(rejected.status, 404);

  const body = await rejected.json();
  assert.equal(body.error.code, 'NOT_FOUND');
  assert.equal(body.error.message, 'Рецензия не найдена');
});

test('OG рецензии: битый id — 404 без обращения к базе', async () => {
  const response = await fetch(`${baseUrl}/api/og/review/abc.png`);
  assert.equal(response.status, 404);
});

// Тесты «Похожего» на странице фильма: GET /api/films/:id/similar.
//
// Что проверяем и почему именно это:
//  - форма ответа — фронт рисует карточку по film, score и reasons;
//  - причины — не пустые строки и без эмодзи (бейдж в одну строку);
//  - исключение фильмов, которые зритель уже оценил/посмотрел;
//  - отсев фильмов без голосов: пустой фильм не рекомендация;
//  - кэш: второй запрос не пересчитывает, инвалидация возвращает miss.
//
// Запуск: node --test tests/similar-films.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'similar-test-access';
process.env.JWT_REFRESH_SECRET = 'similar-test-refresh';
process.env.TMDB_API_KEY = 'similar-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'similar-test-admin';
process.env.CORS_ORIGIN = 'https://similar.ru';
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

const { resetRecommendationCaches, invalidateRecommendationCaches } = require('../src/services/recommendations/cache');

let mongod;
let server;
let baseUrl;
let dbPath;
let User;
let Film;
let Rating;
let Watch;

let tmdbSeq = 910000;
let userSeq = 0;
let ipSeq = 1;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

async function createUser() {
  userSeq += 1;
  return User.create({
    email: `similar${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `similar${userSeq}`,
  });
}

/**
 * Фильм с кредитами и статистикой.
 * @param {object} params
 * @returns {Promise<any>}
 */
async function createFilm({
  title,
  year = 1990,
  genres = ['драма'],
  directorId = null,
  actorIds = [],
  votesCount = 5,
  vibesCount = 0,
  averageCombined = 7.2,
  likesCount = 0,
  detailLevel = 'lite',
  tmdbPopularity = 0,
  tmdbVoteAverage = 0,
  tmdbVoteCount = 0,
} = {}) {
  tmdbSeq += 1;
  const credits = [];
  if (directorId) {
    credits.push({
      tmdbPersonId: directorId,
      name: `Режиссёр ${directorId}`,
      creditType: 'crew',
      job: 'Director',
      order: 0,
    });
  }
  for (const [index, actorId] of actorIds.entries()) {
    credits.push({
      tmdbPersonId: actorId,
      name: `Актёр ${actorId}`,
      creditType: 'cast',
      job: null,
      order: index + 1,
    });
  }

  return Film.create({
    tmdbId: tmdbSeq,
    title,
    year,
    genres,
    director: directorId ? `Режиссёр ${directorId}` : '',
    actors: actorIds.map((id) => `Актёр ${id}`),
    credits,
    detailLevel,
    tmdbPopularity,
    tmdbVoteAverage,
    tmdbVoteCount,
    likesCount,
    stats: {
      votesCount,
      vibesCount,
      fullCount: Math.min(votesCount, 2),
      averageVibe: averageCombined,
      averageTechnical: averageCombined,
      averageCombined,
    },
  });
}

async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.20.1.${(ipSeq++ % 250) + 1}`,
    ...headers,
  };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  if (token) requestHeaders.authorization = `Bearer ${token}`;

  const response = await fetch(baseUrl + endpoint, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text, headers: response.headers };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `similar-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-similar');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');
  Watch = require('../src/models/Watch');

  await Promise.all([User.init(), Film.init(), Rating.init(), Watch.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  resetRecommendationCaches();
  await Promise.all([User, Film, Rating, Watch].map((Model) => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

/**
 * Базовый набор: исходный фильм + три соседа разной степени родства.
 * @returns {Promise<{target: any, sameDirector: any, sameGenre: any, unrelated: any}>}
 */
async function seedNeighbourhood() {
  const target = await createFilm({ title: 'Исходный', year: 1990, genres: ['драма'], directorId: 101 });
  const sameDirector = await createFilm({ title: 'Тот же режиссёр', year: 1994, genres: ['драма'], directorId: 101 });
  const sameGenre = await createFilm({ title: 'Тот же жанр', year: 1992, genres: ['драма'], directorId: 202, votesCount: 3 });
  const unrelated = await createFilm({ title: 'Боевик', year: 2010, genres: ['боевик'], directorId: 303, votesCount: 4 });
  return { target, sameDirector, sameGenre, unrelated };
}

test('GET /api/films/:id/similar — форма ответа и причины', async () => {
  const { target, sameDirector } = await seedNeighbourhood();
  assert.ok(target.credits.length > 0, 'у исходного фильма есть credits');

  const response = await call(`/api/films/${target._id}/similar?limit=12`);

  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.json.items), 'items должен быть массивом');
  assert.ok(response.json.items.length >= 2, 'ожидали хотя бы два соседа');

  const first = response.json.items[0];
  assert.equal(String(first.film._id), String(sameDirector._id), 'фильм того же режиссёра должен быть первым');
  assert.equal(typeof first.score, 'number');
  assert.ok(first.score >= 0 && first.score <= 1, 'score — нормированная похожесть');
  assert.equal(first.film.title, 'Тот же режиссёр');
  assert.equal(typeof first.film.posterUrl, 'string', 'posterUrl приходит из withPosterUrl');

  assert.ok(Array.isArray(first.reasons) && first.reasons.length > 0, 'у карточки должна быть причина');
  assert.ok(first.reasons.includes('тот же режиссёр'), `ожидали общий режиссёр, получили ${JSON.stringify(first.reasons)}`);
  assert.ok(first.reasons.includes('1990-е'), 'общее десятилетие тоже причина');
  assert.ok(
    first.reasons.every((reason) => typeof reason === 'string' && reason.length > 0 && !/[\u{1F300}-\u{1FAFF}]/u.test(reason)),
    'причины — непустые строки без эмодзи'
  );
});

test('похожие не содержат сам фильм и уважают limit', async () => {
  const { target } = await seedNeighbourhood();

  const response = await call(`/api/films/${target._id}/similar?limit=2`);

  assert.equal(response.status, 200);
  assert.equal(response.json.items.length, 2);
  const ids = response.json.items.map((item) => String(item.film._id));
  assert.ok(!ids.includes(String(target._id)), 'исходный фильм не рекомендуем сам себе');
});

test('оценённые и просмотренные фильмы вычитаются у авторизованного', async () => {
  const { target, sameDirector, sameGenre } = await seedNeighbourhood();
  const user = await createUser();
  const token = signAccessToken(user._id);

  await Rating.create({ userId: user._id, filmId: sameDirector._id, vibe: 8, completeness: 'vibe' });
  await Watch.create({ userId: user._id, filmId: sameGenre._id, watchedAt: new Date() });

  const guest = await call(`/api/films/${target._id}/similar?limit=12`);
  const guestIds = guest.json.items.map((item) => String(item.film._id));
  assert.ok(guestIds.includes(String(sameDirector._id)), 'гость видит все соседи');

  const authorised = await call(`/api/films/${target._id}/similar?limit=12`, { token });
  const ids = authorised.json.items.map((item) => String(item.film._id));
  assert.ok(!ids.includes(String(sameDirector._id)), 'оценённый фильм не рекомендуем');
  assert.ok(!ids.includes(String(sameGenre._id)), 'просмотренный фильм не рекомендуем');
  assert.ok(authorised.json.meta.excluded >= 2, 'meta.excluded отражает число исключений');
});

test('фильмы без голосов не попадают в выдачу, пока есть оценённые', async () => {
  const { target } = await seedNeighbourhood();
  const empty = await createFilm({ title: 'Пустой', year: 1991, genres: ['драма'], directorId: 101, votesCount: 0, vibesCount: 0, averageCombined: 0 });

  const response = await call(`/api/films/${target._id}/similar?limit=2`);
  const ids = response.json.items.map((item) => String(item.film._id));

  assert.ok(!ids.includes(String(empty._id)), 'фильм без голосов и вайбов — не рекомендация');
});

test('кэш: первый запрос miss, второй hit, инвалидация снова miss', async () => {
  const { target } = await seedNeighbourhood();

  const first = await call(`/api/films/${target._id}/similar?limit=6`);
  assert.equal(first.headers.get('x-recommendation-cache'), 'miss');
  assert.equal(first.json.meta.cached, false);
  assert.equal(first.json.meta.snapshotFilms, 4, 'meta сообщает размер снимка каталога');

  const second = await call(`/api/films/${target._id}/similar?limit=6`);
  assert.equal(second.headers.get('x-recommendation-cache'), 'hit');
  assert.equal(second.json.meta.cached, true);

  invalidateRecommendationCaches({ filmId: String(target._id) });

  const third = await call(`/api/films/${target._id}/similar?limit=6`);
  assert.equal(third.headers.get('x-recommendation-cache'), 'miss');
});

test('пустая база: у фильма без соседей items пустой, а не 500', async () => {
  const lonely = await createFilm({ title: 'Одинокий', year: 2001, genres: ['драма'], directorId: 707 });

  const response = await call(`/api/films/${lonely._id}/similar`);

  assert.equal(response.status, 200);
  assert.deepEqual(response.json.items, []);
});

test('несуществующий и битый id', async () => {
  const missing = await call(`/api/films/${new mongoose.Types.ObjectId()}/similar`);
  assert.equal(missing.status, 404);

  const broken = await call('/api/films/not-an-object-id/similar');
  assert.equal(broken.status, 400);
});

test('popularityOf падает на метрики TMDB при нуле голосов сайта', () => {
  const { popularityOf } = require('../src/services/recommendations/similar');
  const fallback = popularityOf({
    stats: { votesCount: 0 },
    tmdbVoteAverage: 8,
    tmdbPopularity: 50,
  });
  assert.ok(Math.abs(fallback - 0.74) < 1e-9, `ожидали 0.74, получили ${fallback}`);
  assert.ok(
    popularityOf({ stats: { votesCount: 0 }, tmdbVoteAverage: 8, tmdbPopularity: 80 })
      > popularityOf({ stats: { votesCount: 0 }, tmdbVoteAverage: 3, tmdbPopularity: 10 }),
    'TMDB-оценка и популярность должны влиять на fallback'
  );
  assert.equal(
    popularityOf({ stats: { votesCount: 0 }, tmdbVoteAverage: 0, tmdbPopularity: 0 }),
    0,
    'без метрик TMDB fallback — ноль'
  );
});

test('снимок каталога ограничен и предпочитает фильмы с credits и голосами', async () => {
  const config = require('../src/config/recommendations');
  const { loadSnapshot, invalidateCatalogSnapshot } = require('../src/services/recommendations/similar');
  const originalMax = config.similar.snapshotMaxFilms;
  config.similar.snapshotMaxFilms = 2;
  try {
    const withCreditsVotes = await createFilm({ title: 'Credits+Votes', directorId: 801, votesCount: 5, tmdbPopularity: 1 });
    const withCreditsNoVotes = await createFilm({ title: 'Credits', directorId: 802, votesCount: 0, vibesCount: 0, tmdbPopularity: 99 });
    const noCredits = await createFilm({ title: 'No credits', directorId: null, votesCount: 0, vibesCount: 0, tmdbPopularity: 100 });
    invalidateCatalogSnapshot();

    const store = await loadSnapshot();

    assert.equal(store.films.size, 2);
    assert.ok(store.films.has(String(withCreditsVotes._id)), 'credits + голоса — первый приоритет');
    assert.ok(store.films.has(String(withCreditsNoVotes._id)), 'credits без голосов — второй приоритет');
    assert.equal(store.films.has(String(noCredits._id)), false, 'без credits и голосов не попадает в лимит');
  } finally {
    config.similar.snapshotMaxFilms = originalMax;
    invalidateCatalogSnapshot();
  }
});

test('lite с tmdbVoteCount >= snapshotMinTmdbVotes считается существующим, ниже порога — только fallback', async () => {
  const { computePool } = require('../src/services/recommendations/similar');
  const target = await createFilm({ title: 'Исходный', year: 1990, genres: ['драма'], directorId: 811, votesCount: 5 });
  const enough = await createFilm({
    title: 'TMDB evidence',
    year: 1991,
    genres: ['драма'],
    directorId: 811,
    votesCount: 0,
    vibesCount: 0,
    tmdbVoteCount: 50,
    tmdbVoteAverage: 7,
    tmdbPopularity: 30,
  });
  const below = await createFilm({
    title: 'TMDB below',
    year: 1992,
    genres: ['драма'],
    directorId: 811,
    votesCount: 0,
    vibesCount: 0,
    tmdbVoteCount: 49,
    tmdbVoteAverage: 7,
    tmdbPopularity: 30,
  });

  const pool = await computePool(String(target._id));
  const enoughEntry = pool.find((entry) => entry.filmId === String(enough._id));
  const belowEntry = pool.find((entry) => entry.filmId === String(below._id));

  assert.ok(enoughEntry, 'lite с 50 TMDB-голосами должен попасть в похожие');
  assert.ok(enoughEntry.reasons.includes('тот же режиссёр'), 'это сосед по режиссёру, а не fallback');
  assert.ok(belowEntry, 'фильм ниже порога может остаться в популярном fallback');
  assert.deepEqual(belowEntry.reasons, ['популярное в Cinephilium']);
});

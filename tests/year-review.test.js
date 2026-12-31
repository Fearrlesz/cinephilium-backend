'use strict';

// Интеграционные тесты «Итогов года».
// Запуск: node --test tests/year-review.test.js
//
// Проверяем полный контур: fullRatedAt, порог 10 полных оценок, «Год в цифрах»,
// персентиль и ничьи, базовые и глубокие карточки, лучший фильм без сердечка и
// поздний лайк, слово года/письмо/цитату, заморозку снимка при публикации,
// приватность, модерацию письма и OG-картинку.

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'year-review-test-access';
process.env.JWT_REFRESH_SECRET = 'year-review-test-refresh';
process.env.TMDB_API_KEY = 'year-review-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'year-review-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.CLIENT_URL = 'https://film.ru';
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

const { computePercentile } = require('../src/services/yearReview/build');
const { buildYearReviewCardElement } = require('../src/services/og/yearReviewCard');

let mongod;
let server;
let baseUrl;
let dbPath;

let User;
let Film;
let Rating;
let Watch;
let FilmLike;
let YearReview;
let clearYearReviewCache;

const YEAR = 2026;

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
    email: `year${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `year${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(overrides = {}) {
  filmSeq += 1;
  return Film.create({
    tmdbId: 800000 + filmSeq,
    title: `Фильм ${filmSeq}`,
    year: 2020,
    genres: ['Драма'],
    runtime: 100,
    ...overrides
  });
}

function fullScores(base = 8) {
  return {
    scenario: { plot: base, ideas: base, dialogue: base },
    characters: { depth: base, chemistry: base, functionality: base },
    visual: { composition: base, cinematography: base, pacing: base, tone: base },
    sound: { music: base, design: base, narrative: base },
    style: { originality: base, boldness: base }
  };
}

async function createFullRating({
  userId,
  filmId,
  vibe = 8,
  technicalScore = 70,
  combinedScore = 80,
  fullRatedAt = new Date(Date.UTC(YEAR, 5, 1)),
  weight
}) {
  const data = {
    userId,
    filmId,
    completeness: 'full',
    scores: fullScores(8),
    vibe,
    technicalScore,
    combinedScore,
    fullRatedAt,
    blockWeights: { scenario: 30, characters: 25, visual: 20, sound: 15, style: 10 }
  };
  if (weight !== undefined) data.weight = weight;
  return Rating.create(data);
}

function createVibeRating({ userId, filmId, vibe = 8, weight }) {
  const data = { userId, filmId, completeness: 'vibe', vibe };
  if (weight !== undefined) data.weight = weight;
  return Rating.create(data);
}

async function setAudienceStats(filmId, { fullCount, averageCombined }) {
  await Film.updateOne(
    { _id: filmId },
    { $set: { 'stats.fullCount': fullCount, 'stats.averageCombined': averageCombined } }
  );
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers: extra } = {}) {
  const headers = { 'x-forwarded-for': `198.51.100.${(ipSeq++ % 250) + 1}`, ...(extra || {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(baseUrl + endpoint, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const text = buffer.toString('utf8');
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text, buffer, headers: response.headers };
}

function pngSize(buffer) {
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

// Базовый набор из 10 полных оценок с разными жанрами, техникой и вайбом.
async function seedTenRatings(user) {
  const drama = { genres: ['Драма'], year: 2020, runtime: 120 };
  const films = {};
  films.a = await createFilm({ ...drama, title: 'Фильм А' });
  films.b = await createFilm({ genres: ['Драма'], year: 2021, runtime: 100, title: 'Фильм Б' });
  films.c = await createFilm({
    genres: ['Ужасы'],
    year: 1995,
    runtime: null,
    title: 'Фильм В',
    credits: [
      { creditType: 'crew', job: 'Director', name: 'Режиссёр Один' }
    ]
  });
  films.d = await createFilm({
    genres: ['Драма'],
    year: 2022,
    runtime: 90,
    title: 'Фильм Г',
    credits: [
      { creditType: 'crew', job: 'Director', name: 'Режиссёр Один' },
      { creditType: 'crew', job: 'Director', name: 'Режиссёр Два' }
    ]
  });
  films.e = await createFilm({
    genres: ['Комедия'],
    year: 1985,
    runtime: 80,
    title: 'Фильм Д',
    credits: [
      { creditType: 'crew', job: 'Director', name: 'Режиссёр Два' }
    ]
  });
  films.f = await createFilm({ genres: ['Драма'], year: 2023, runtime: 110, title: 'Фильм Е' });
  films.g = await createFilm({ genres: ['Драма'], year: 2024, runtime: 105, title: 'Фильм Ж' });
  films.h = await createFilm({ genres: ['Драма'], year: 2020, runtime: 95, title: 'Фильм З' });
  films.i = await createFilm({ genres: ['Драма'], year: 2021, runtime: 130, title: 'Фильм И' });
  films.j = await createFilm({ genres: ['Драма'], year: 2022, runtime: 115, title: 'Фильм К' });

  const specs = [
    ['a', { vibe: 10, technicalScore: 85, combinedScore: 90 }],
    ['b', { vibe: 8, technicalScore: 75, combinedScore: 83 }],
    ['c', { vibe: 9, technicalScore: 80, combinedScore: 88 }],
    ['d', { vibe: 7, technicalScore: 70, combinedScore: 77 }],
    ['e', { vibe: 9, technicalScore: 40, combinedScore: 60 }],
    ['f', { vibe: 7, technicalScore: 72, combinedScore: 78 }],
    ['g', { vibe: 6, technicalScore: 68, combinedScore: 75 }],
    ['h', { vibe: 7, technicalScore: 74, combinedScore: 79 }],
    ['i', { vibe: 8, technicalScore: 76, combinedScore: 82 }],
    ['j', { vibe: 7, technicalScore: 71, combinedScore: 76 }]
  ];

  for (const [key, spec] of specs) {
    await createFullRating({
      userId: user._id,
      filmId: films[key]._id,
      ...spec,
      fullRatedAt: new Date(Date.UTC(YEAR, 2, 1 + specs.findIndex(([k]) => k === key)))
    });
  }

  // Зал: у фильма В много полных оценок со средней 60 — личные 88 дают
  // заметный разрыв (twoLanguages).
  await setAudienceStats(films.c._id, { fullCount: 12, averageCombined: 60 });
  return films;
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `year-review-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium');
  await mongoose.connect(process.env.MONGODB_URI);

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');
  Watch = require('../src/models/Watch');
  FilmLike = require('../src/models/FilmLike');
  YearReview = require('../src/models/YearReview');
  ({ clearYearReviewCache } = require('../src/services/og/yearReviewCard'));

  const app = require('../src/app');
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  clearYearReviewCache();
  for (const Model of [YearReview, FilmLike, Watch, Rating, Film, User]) {
    await Model.deleteMany({});
  }
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ===== ЮНИТЫ =====

test('computePercentile: порог 3 участника, ничьи и худшее место группы', () => {
  const two = [10, 1];
  assert.deepEqual(computePercentile(two, 10), {
    shown: false, topPercent: null, rank: null, users: 2
  });

  const three = [10, 10, 1];
  const tie = computePercentile(three, 10);
  assert.equal(tie.shown, true);
  assert.equal(tie.users, 3);
  assert.equal(tie.rank, 2);
  assert.equal(tie.topPercent, 67);

  const top = computePercentile([10, 1, 1], 10);
  assert.equal(top.rank, 1);
  assert.equal(top.topPercent, 34);
});

test('OG-карточка итогов содержит слово года и цитату', () => {
  const element = buildYearReviewCardElement({
    review: { _id: 'x', year: 2026, word: 'Осмысление', noteQuote: 'Год, который всё поменял' },
    author: { nickname: 'Зритель' },
    fallbackLine: ''
  });
  const serialized = JSON.stringify(element);
  assert.match(serialized, /Осмысление/);
  assert.match(serialized, /Год, который всё поменял/);
  assert.match(serialized, /Зритель/);
});

// ===== fullRatedAt =====

test('fullRatedAt ставится при апгрейде vibe→full и не меняется при повторном сохранении', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  const film = await createFilm();

  const vibeRes = await call('/api/ratings', {
    method: 'POST',
    token,
    body: { filmId: String(film._id), vibe: 8 }
  });
  assert.equal(vibeRes.status, 201);
  let stored = await Rating.findOne({ userId: user._id, filmId: film._id }).lean();
  assert.equal(stored.completeness, 'vibe');
  assert.equal(stored.fullRatedAt ?? null, null);

  const upgradeRes = await call('/api/ratings', {
    method: 'POST',
    token,
    body: { filmId: String(film._id), vibe: 9, scores: fullScores(8), genrePreset: 'drama' }
  });
  assert.equal(upgradeRes.status, 201);
  stored = await Rating.findOne({ userId: user._id, filmId: film._id }).lean();
  assert.equal(stored.completeness, 'full');
  assert.ok(stored.fullRatedAt instanceof Date);
  const firstFullAt = stored.fullRatedAt.getTime();

  await new Promise(resolve => setTimeout(resolve, 15));
  const editRes = await call('/api/ratings', {
    method: 'POST',
    token,
    body: { filmId: String(film._id), vibe: 6, scores: fullScores(7), genrePreset: 'drama' }
  });
  assert.equal(editRes.status, 201);
  stored = await Rating.findOne({ userId: user._id, filmId: film._id }).lean();
  assert.equal(stored.fullRatedAt.getTime(), firstFullAt);
});

// ===== ПОРОГ И ЧЕРНОВИК =====

test('порог 10 полных оценок: vibe не считается, PATCH и публикация недоступны', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  const films = [];
  for (let i = 0; i < 12; i += 1) films.push(await createFilm());

  for (let i = 0; i < 9; i += 1) {
    await createFullRating({ userId: user._id, filmId: films[i]._id });
  }
  // Vibe-оценка сверх девяти полных не должна добивать порог.
  await createVibeRating({ userId: user._id, filmId: films[10]._id });

  const draft = await call(`/api/year-reviews/${YEAR}`, { token });
  assert.equal(draft.status, 200);
  assert.equal(draft.json.eligible, false);
  assert.equal(draft.json.fullRatingsCount, 9);
  assert.equal(draft.json.threshold, 10);
  assert.equal(draft.headers.get('cache-control'), 'private, no-store');

  const patch = await call(`/api/year-reviews/${YEAR}`, {
    method: 'PATCH', token, body: { word: 'Осмысление' }
  });
  assert.equal(patch.status, 400);
  assert.equal(patch.json.error.code, 'YEAR_REVIEW_NOT_ELIGIBLE');

  const publish = await call(`/api/year-reviews/${YEAR}/publish`, { method: 'POST', token });
  assert.equal(publish.status, 400);
  assert.equal(publish.json.error.code, 'YEAR_REVIEW_NOT_ELIGIBLE');

  await createFullRating({ userId: user._id, filmId: films[9]._id });
  const nowEligible = await call(`/api/year-reviews/${YEAR}`, { token });
  assert.equal(nowEligible.status, 200);
  assert.equal(nowEligible.json.eligible, true);
  assert.equal(nowEligible.json.draft, true);
  assert.equal(nowEligible.json.published, false);
  assert.equal(nowEligible.json.snapshot.fullRatingsCount, 10);
  assert.equal(nowEligible.json.word, 'Осмысление');
});

// ===== СНИМОК =====

test('снимок: цифры года, персентиль, топ, жанр, люди, эпоха, глубокие категории и без сердечка', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  const films = await seedTenRatings(user);

  // Просмотры: Б дважды (один пересмотр), Д один раз. Остальные полные оценки
  // без дневника считаются одним просмотром каждая.
  await Watch.create([
    { userId: user._id, filmId: films.b._id, watchedAt: new Date(Date.UTC(YEAR, 3, 1)), isRewatch: false },
    { userId: user._id, filmId: films.b._id, watchedAt: new Date(Date.UTC(YEAR, 4, 1)), isRewatch: true },
    { userId: user._id, filmId: films.e._id, watchedAt: new Date(Date.UTC(YEAR, 5, 1)), isRewatch: false }
  ]);

  // Сердечки на А и Б; лучший без сердечка — В (88), с парадоксом: vibe 9,
  // техника 80 выше медианы (медиана техники набора — 73).
  await FilmLike.create([
    { userId: user._id, filmId: films.a._id },
    { userId: user._id, filmId: films.b._id }
  ]);

  // Ещё 99 пользователей с одной полной оценкой — N=100 для персентиля.
  await Rating.collection.insertMany(
    Array.from({ length: 99 }, (_, index) => ({
      userId: new mongoose.Types.ObjectId(),
      filmId: films.a._id,
      completeness: 'full',
      vibe: 8,
      technicalScore: 70,
      combinedScore: 76,
      weight: 1,
      fullRatedAt: new Date(Date.UTC(YEAR, 6, 1 + (index % 20)))
    }))
  );

  const res = await call(`/api/year-reviews/${YEAR}`, { token });
  assert.equal(res.status, 200);
  assert.equal(res.json.eligible, true);
  const snap = res.json.snapshot;

  // Фильмы: 10 уникальных, просмотры: 3 из дневника + 8 оценок без дневника = 11
  // (у Б два просмотра, у Д один, у остальных восьми — по одному).
  assert.equal(snap.numbers.films, 10);
  assert.equal(snap.numbers.fullRatings, 10);
  assert.equal(snap.numbers.views, 11);
  assert.equal(snap.numbers.watches, 3);
  assert.equal(snap.numbers.impliedViews, 8);
  // runtime неизвестен только у В (1 просмотр): известны 10 из 11 просмотров.
  assert.equal(snap.numbers.runtimeKnownViews, 10);
  assert.equal(snap.numbers.runtimeUnknownViews, 1);
  assert.equal(snap.numbers.runtimeCoveragePercent, 91);
  // Минуты: А 120 + Б 100×2 + Г 90 + Д 80 + Е 110 + Ж 105 + З 95 + И 130 + К 115 = 1045 → 17.4 ч.
  assert.equal(snap.numbers.hours, 17.4);

  assert.equal(snap.activity.fullRatings, 10);
  assert.equal(snap.activity.usersCount, 100);
  assert.equal(snap.activity.percentile.shown, true);
  assert.equal(snap.activity.percentile.topPercent, 1);

  assert.equal(snap.filmOfYear.title, 'Фильм А');
  assert.equal(snap.podium.length, 3);
  assert.equal(snap.topFilms.length, 5);
  assert.equal(snap.topFilms[0].title, 'Фильм А');
  assert.equal(snap.genreOfYear.genre, 'Драма');
  assert.ok(Array.isArray(snap.genreOfYear.films) && snap.genreOfYear.films.length > 0);
  const directorTwo = snap.people.find(person => person.name === 'Режиссёр Два' && person.count >= 2);
  assert.ok(directorTwo);
  assert.ok(Array.isArray(directorTwo.films) && directorTwo.films.length > 0);
  assert.equal(snap.era.top.label, '2020-е');
  assert.ok(Array.isArray(snap.era.top.films) && snap.era.top.films.length > 0);

  // Глубокие категории.
  assert.equal(snap.categories.exception.film.title, 'Фильм В');
  assert.equal(snap.categories.exception.ruleGenre, 'Драма');
  assert.equal(snap.categories.director.director.name, 'Режиссёр Один');
  assert.equal(snap.categories.director.count, 2);
  assert.equal(snap.categories.twoLanguages.film.title, 'Фильм В');
  assert.equal(snap.categories.twoLanguages.direction, 'above');
  assert.equal(snap.categories.twoLanguages.delta, 28);
  assert.equal(snap.categories.axis.film.title, 'Фильм Б');
  assert.equal(snap.categories.axis.watches, 2);
  assert.equal(snap.categories.axis.rewatches, 1);
  assert.equal(snap.categories.loveForgives.film.title, 'Фильм Д');
  assert.equal(snap.categories.loveForgives.gap, 5);

  // Без сердечка: В, парадокс истинен.
  assert.equal(snap.noHeart.state, 'no_heart');
  assert.equal(snap.noHeart.candidate.title, 'Фильм В');
  assert.equal(snap.noHeart.candidate.paradox, true);
  assert.equal(snap.noHeart.paradox, true);

  // Сердечко добавили позже — черновик пересобирается: В уже с сердечком,
  // следующий кандидат — И (82 балла).
  await FilmLike.create({ userId: user._id, filmId: films.c._id });
  const afterLike = await call(`/api/year-reviews/${YEAR}`, { token });
  assert.equal(afterLike.json.snapshot.noHeart.state, 'no_heart');
  assert.equal(afterLike.json.snapshot.noHeart.candidate.title, 'Фильм И');

  void token;
});

test('если сердечки у всех оценённых — состояние all_liked', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  const films = [];
  for (let i = 0; i < 10; i += 1) films.push(await createFilm({ title: `Фильм ${i}` }));
  for (let i = 0; i < 10; i += 1) {
    await createFullRating({ userId: user._id, filmId: films[i]._id });
    await FilmLike.create({ userId: user._id, filmId: films[i]._id });
  }
  const res = await call(`/api/year-reviews/${YEAR}`, { token });
  assert.equal(res.json.snapshot.noHeart.state, 'all_liked');
  assert.equal(res.json.snapshot.noHeart.candidate, null);
});

// ===== ТЕКСТЫ, ПУБЛИКАЦИЯ, МОДЕРАЦИЯ, ПРИВАТНОСТЬ, OG =====

test('слово, письмо и цитата: нормализация, лимиты, публикация, заморозка и OG', async () => {
  const owner = await createUser();
  const ownerToken = signAccessToken(owner._id);
  const admin = await createUser({ isAdmin: true });
  const adminToken = signAccessToken(admin._id);
  const stranger = await createUser();
  const strangerToken = signAccessToken(stranger._id);

  const films = await seedTenRatings(owner);
  await setAudienceStats(films.c._id, { fullCount: 12, averageCombined: 60 });

  // Валидация длин.
  for (const [patch, field] of [
    [{ word: 'а'.repeat(41) }, 'word'],
    [{ note: 'а'.repeat(4001) }, 'note'],
    [{ noteQuote: 'а'.repeat(181) }, 'noteQuote']
  ]) {
    const bad = await call(`/api/year-reviews/${YEAR}`, {
      method: 'PATCH', token: ownerToken, body: patch
    });
    assert.equal(bad.status, 400, `ожидали 400 для ${field}`);
  }

  const beforeEdit = await call(`/api/year-reviews/${YEAR}`, { token: ownerToken });
  const snapshotBefore = beforeEdit.json.snapshot;
  assert.equal(beforeEdit.json.snapshot.fullRatingsCount, 10);

  const rawNote = '  Первая строка.\r\n\r\n\r\n\r\nВторая — с "кавычками", <тегами> и МАЛЕНЬКИМИ буквами.  ';
  const patch = await call(`/api/year-reviews/${YEAR}`, {
    method: 'PATCH',
    token: ownerToken,
    body: {
      word: '  Осмысление  ',
      note: rawNote,
      noteQuote: '  Год, который\nвсё поменял  '
    }
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.word, 'Осмысление');
  assert.equal(
    patch.json.note,
    '  Первая строка.\n\nВторая — с "кавычками", <тегами> и МАЛЕНЬКИМИ буквами.  '
  );
  assert.equal(patch.json.noteQuote, 'Год, который всё поменял');
  assert.equal(patch.json.noteStatus, 'pending');
  assert.ok(patch.json.noteUpdatedAt);
  // Правка текста не пересчитала числовой снимок.
  assert.equal(patch.json.snapshot.fullRatingsCount, snapshotBefore.fullRatingsCount);
  assert.deepEqual(patch.json.snapshot.numbers, snapshotBefore.numbers);
  assert.equal(patch.json.snapshot.filmOfYear.filmId, snapshotBefore.filmOfYear.filmId);

  // Черновик пересчитывается: добавляем 11-ю полную оценку.
  const extra = await createFilm({ title: 'Фильм Л', genres: ['Драма'], year: 2024 });
  await createFullRating({
    userId: owner._id,
    filmId: extra._id,
    vibe: 8,
    technicalScore: 75,
    combinedScore: 81,
    fullRatedAt: new Date(Date.UTC(YEAR, 7, 1))
  });
  const draftUpdated = await call(`/api/year-reviews/${YEAR}`, { token: ownerToken });
  assert.equal(draftUpdated.json.snapshot.fullRatingsCount, 11);

  // Публикация замораживает снимок на 11 оценках.
  const published = await call(`/api/year-reviews/${YEAR}/publish`, {
    method: 'POST', token: ownerToken
  });
  assert.equal(published.status, 200);
  assert.equal(published.json.published, true);
  assert.ok(published.json.publishedAt);
  assert.equal(published.json.snapshot.fullRatingsCount, 11);
  assert.match(published.json.share.ogImageUrl, /\/api\/og\/year-review\/[a-f0-9]{24}\.png\?v=/);
  const snapshotPublished = published.json.snapshot;
  const reviewId = published.json.id;

  // В замороженном снимке кандидат без сердечка — Фильм А. Если сердечко
  // поставить уже после публикации, снимок не пересобирается, но карточка
  // показывает «сердечко появилось позже» с датой.
  const candidate = published.json.snapshot.noHeart.candidate;
  assert.equal(candidate.title, 'Фильм А');
  const lateLike = await FilmLike.create({ userId: owner._id, filmId: candidate.filmId });
  const afterLateLike = await call(`/api/year-reviews/${YEAR}`, { token: ownerToken });
  assert.equal(afterLateLike.json.snapshot.fullRatingsCount, 11);
  assert.equal(afterLateLike.json.snapshot.noHeart.state, 'liked_later');
  assert.equal(afterLateLike.json.snapshot.noHeart.candidate.filmId, candidate.filmId);
  assert.equal(afterLateLike.json.snapshot.noHeart.likedAt, lateLike.addedAt.toISOString());

  // Ещё одна оценка и правка письма после публикации не меняют снимок.
  const extra2 = await createFilm({ title: 'Фильм М' });
  await createFullRating({
    userId: owner._id,
    filmId: extra2._id,
    fullRatedAt: new Date(Date.UTC(YEAR, 8, 1))
  });
  const editAfterPublish = await call(`/api/year-reviews/${YEAR}`, {
    method: 'PATCH',
    token: ownerToken,
    body: { word: 'тишина', note: 'Новый текст письма.', noteQuote: 'Новая цитата' }
  });
  assert.equal(editAfterPublish.status, 200);
  assert.equal(editAfterPublish.json.word, 'тишина');
  assert.equal(editAfterPublish.json.noteStatus, 'pending');
  assert.equal(editAfterPublish.json.snapshot.fullRatingsCount, 11);
  assert.deepEqual(editAfterPublish.json.snapshot.numbers, snapshotPublished.numbers);

  // Повторная публикация возвращает уже замороженный снимок.
  const republished = await call(`/api/year-reviews/${YEAR}/publish`, {
    method: 'POST', token: ownerToken
  });
  assert.equal(republished.json.snapshot.fullRatingsCount, 11);

  // Публичный доступ без одобрения: слово видно, письмо и цитата — нет.
  const publicPending = await call(`/api/year-reviews/public/${owner._id}/${YEAR}`);
  assert.equal(publicPending.status, 200);
  assert.equal(publicPending.json.word, 'тишина');
  assert.equal(publicPending.json.noteVisible, false);
  assert.equal(publicPending.json.note, null);
  assert.equal(publicPending.json.noteQuote, null);
  assert.equal(publicPending.json.snapshot.fullRatingsCount, 11);
  assert.equal(publicPending.json.share.ogImageUrl.includes('?v='), true);

  // Владелец через публичный эндпоинт видит свой ещё не одобренный текст.
  const ownerPublic = await call(`/api/year-reviews/public/${owner._id}/${YEAR}`, {
    token: ownerToken
  });
  assert.equal(ownerPublic.status, 200);
  assert.equal(ownerPublic.json.note, 'Новый текст письма.');
  assert.equal(ownerPublic.json.noteQuote, 'Новая цитата');

  // Посторонний не видит скрытый профиль (404), владелец видит.
  await User.updateOne({ _id: owner._id }, { $set: { 'privacy.hideProfile': true } });
  const hidden = await call(`/api/year-reviews/public/${owner._id}/${YEAR}`, {
    token: strangerToken
  });
  assert.equal(hidden.status, 404);
  const hiddenOwner = await call(`/api/year-reviews/public/id/${reviewId}`, {
    token: ownerToken
  });
  assert.equal(hiddenOwner.status, 200);
  await User.updateOne({ _id: owner._id }, { $set: { 'privacy.hideProfile': false } });

  // OG до одобрения: карточка есть, но ключ без цитаты; после одобрения ключ
  // меняется (новая цитата + noteUpdatedAt).
  const ogPending = await call(`/api/og/year-review/${reviewId}.png`);
  assert.equal(ogPending.status, 200);
  assert.equal(ogPending.headers.get('content-type'), 'image/png');
  assert.ok(ogPending.buffer.length > 1000);
  const ogPendingAgain = await call(`/api/og/year-review/${reviewId}.png`);
  assert.equal(ogPendingAgain.status, 200);
  // Кэш мог не сработать из-за уникального IP в тесте? Ключ кэша не зависит от
  // IP, поэтому второй запрос обязан попасть в HIT.
  assert.equal(ogPendingAgain.headers.get('x-og-cache'), 'HIT');
  const notModified = await call(`/api/og/year-review/${reviewId}.png`, {
    headers: { 'if-none-match': ogPendingAgain.headers.get('etag') }
  });
  assert.equal(notModified.status, 304);

  // Админ ставит в очередь и одобряет.
  const pendingList = await call('/api/admin/pending/year-reviews', { token: adminToken });
  assert.equal(pendingList.status, 200);
  assert.ok(pendingList.json.reviews.some(item => item._id === reviewId));
  const approve = await call(`/api/admin/year-reviews/${reviewId}/approve`, {
    method: 'PUT', token: adminToken
  });
  assert.equal(approve.status, 200);
  assert.equal(approve.json.noteStatus, 'approved');

  const publicApproved = await call(`/api/year-reviews/public/id/${reviewId}`);
  assert.equal(publicApproved.status, 200);
  assert.equal(publicApproved.json.noteVisible, true);
  assert.equal(publicApproved.json.note, 'Новый текст письма.');
  assert.equal(publicApproved.json.noteQuote, 'Новая цитата');

  const ogApproved = await call(`/api/og/year-review/${reviewId}.png`);
  assert.equal(ogApproved.status, 200);
  assert.equal(ogApproved.headers.get('x-og-cache'), 'MISS');
  const size = pngSize(ogApproved.buffer);
  assert.deepEqual(size, { width: 1200, height: 630 });

  // После смены слова/цитаты URL версии меняется.
  const shareBefore = publicApproved.json.share.version;
  await new Promise(resolve => setTimeout(resolve, 5));
  const editAgain = await call(`/api/year-reviews/${YEAR}`, {
    method: 'PATCH', token: ownerToken, body: { noteQuote: 'Ещё одна цитата' }
  });
  assert.equal(editAgain.status, 200);
  assert.notEqual(editAgain.json.share, null); // публикация осталась
  const approvedAgain = await call(`/api/year-reviews/public/id/${reviewId}`);
  assert.notEqual(approvedAgain.json.share.version, shareBefore);

  // Неопубликованные итоги и битый id в OG — 404.
  const missing = await call('/api/og/year-review/000000000000000000000000.png');
  assert.equal(missing.status, 404);
  const badId = await call('/api/og/year-review/not-an-id.png');
  assert.equal(badId.status, 404);
});

test('одобренное письмо администратора отдаётся как завершающее обращение всем', async () => {
  const owner = await createUser();
  const ownerToken = signAccessToken(owner._id);
  await seedTenRatings(owner);

  const draft = await call(`/api/year-reviews/${YEAR}`, { token: ownerToken });
  assert.equal(draft.status, 200);
  assert.equal(draft.json.closing, null);

  const admin = await createUser({ isAdmin: true, nickname: 'admin/' });
  await YearReview.create({
    userId: admin._id,
    year: YEAR,
    word: 'Осмысление',
    note: 'Привет, это я, admin/.\n\nЗаключительный абзац.',
    noteQuote: '',
    noteStatus: 'approved',
    noteUpdatedAt: new Date()
  });

  const withClosing = await call(`/api/year-reviews/${YEAR}`, { token: ownerToken });
  assert.equal(withClosing.status, 200);
  assert.equal(withClosing.json.closing.note, 'Привет, это я, admin/.\n\nЗаключительный абзац.');
  assert.equal(withClosing.json.closing.author.nickname, 'admin/');
  assert.equal(withClosing.json.closing.word, 'Осмысление');
});

test('неопубликованные итоги не отдаются публично и не рисуются в OG', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  const films = await seedTenRatings(user);

  // Черновика ещё нет в базе — публичный 404.
  const noDraft = await call(`/api/year-reviews/public/${user._id}/${YEAR}`);
  assert.equal(noDraft.status, 404);

  const draft = await call(`/api/year-reviews/${YEAR}`, { token });
  assert.equal(draft.status, 200);
  assert.equal(draft.json.published, false);
  const reviewId = draft.json.id;
  assert.ok(reviewId);

  const notPublished = await call(`/api/year-reviews/public/${user._id}/${YEAR}`);
  assert.equal(notPublished.status, 404);

  const og = await call(`/api/og/year-review/${reviewId}.png`);
  assert.equal(og.status, 404);

  // Итоги за другой год не смешиваются.
  const otherYear = await call(`/api/year-reviews/${YEAR + 1}`, { token });
  assert.equal(otherYear.status, 200);
  assert.equal(otherYear.json.eligible, false);
  assert.equal(otherYear.json.fullRatingsCount, 0);

  void films;
});

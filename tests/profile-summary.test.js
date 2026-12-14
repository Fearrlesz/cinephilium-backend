// Тесты «карты вкуса»: GET /api/recommendations/profile-summary.
//
// Проверяем три вещи, которые легко сломать:
//  - гость получает 401, а не пустой объект (иначе UI решает, что данных нет);
//  - пустой профиль — нули и пустые массивы, без падения на делении на ноль;
//  - 5-минутный кэш действительно работает (второй вызов — cached).
//
// Запуск: node --test tests/profile-summary.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'taste-test-access';
process.env.JWT_REFRESH_SECRET = 'taste-test-refresh';
process.env.TMDB_API_KEY = 'taste-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'taste-test-admin';
process.env.CORS_ORIGIN = 'https://taste.ru';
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

const { resetRecommendationCaches } = require('../src/services/recommendations/cache');
const { getTasteMap } = require('../src/services/recommendations/tasteMap');
const { BLOCK_CRITERIA } = require('../src/config/scoring');

let mongod;
let server;
let baseUrl;
let dbPath;
let User;
let Film;
let Rating;

let tmdbSeq = 920000;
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
    email: `taste${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `taste${userSeq}`,
  });
}

async function createFilm({ title, year = 1995, genres = ['драма'], directorId = 1, actorIds = [] } = {}) {
  tmdbSeq += 1;
  const credits = [
    { tmdbPersonId: directorId, name: `Режиссёр ${directorId}`, creditType: 'crew', job: 'Director', order: 0 },
    ...actorIds.map((id, index) => ({
      tmdbPersonId: id,
      name: `Актёр ${id}`,
      creditType: 'cast',
      job: null,
      order: index + 1,
    })),
  ];
  return Film.create({
    tmdbId: tmdbSeq,
    title,
    year,
    genres,
    director: `Режиссёр ${directorId}`,
    actors: actorIds.map((id) => `Актёр ${id}`),
    credits,
    stats: { votesCount: 1, vibesCount: 1, averageVibe: 7, averageTechnical: 7, averageCombined: 7, fullCount: 0 },
  });
}

async function addRating(user, film, {
  vibe = 7,
  combinedScore = null,
  technicalScore = null,
  completeness = 'vibe',
  scores = null,
  blockWeights = null,
  genrePreset = null,
} = {}) {
  return Rating.create({
    userId: user._id,
    filmId: film._id,
    vibe,
    completeness,
    ...(scores ? { scores } : {}),
    ...(blockWeights ? { blockWeights } : {}),
    ...(genrePreset ? { genrePreset } : {}),
    ...(combinedScore != null ? { combinedScore } : {}),
    ...(technicalScore != null ? { technicalScore } : {}),
  });
}

function fullScores(overrides = {}) {
  const scores = {};
  for (const [block, criteria] of Object.entries(BLOCK_CRITERIA)) {
    scores[block] = {};
    for (const criterion of criteria) {
      scores[block][criterion] = overrides[`${block}.${criterion}`] ?? 7;
    }
  }
  return scores;
}

/** Двигает createdAt «назад»: модель с timestamps сама ставит сегодняшнюю дату. */
async function ageRating(rating, daysAgo) {
  const createdAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  await Rating.collection.updateOne({ _id: rating._id }, { $set: { createdAt } });
}

async function call(endpoint, { token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.21.1.${(ipSeq++ % 250) + 1}`,
    ...headers,
  };
  if (token) requestHeaders.authorization = `Bearer ${token}`;

  const response = await fetch(baseUrl + endpoint, { headers: requestHeaders });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text, headers: response.headers };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `taste-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-taste');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');

  await Promise.all([User.init(), Film.init(), Rating.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  resetRecommendationCaches();
  await Promise.all([User, Film, Rating].map((Model) => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* ignore */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('гость получает 401, а не пустую карту', async () => {
  const response = await call('/api/recommendations/profile-summary');

  assert.equal(response.status, 401);
  assert.equal(response.json.error.code, 'UNAUTHORIZED');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('пустой профиль — нули и пустые массивы, без падения', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const response = await call('/api/recommendations/profile-summary', { token });

  assert.equal(response.status, 200);
  assert.equal(response.json.ratingsCount, 0);
  assert.equal(response.json.fullRatingsCount, 0);
  assert.equal(response.json.averageScore, null);
  assert.deepEqual(response.json.genres, []);
  assert.deepEqual(response.json.people, []);
  assert.deepEqual(response.json.decades, []);
  assert.deepEqual(response.json.criteria, []);
  assert.deepEqual(response.json.blocks, []);
  assert.equal(response.json.weightsCount, 0);
  assert.equal(response.json.weightProfile, null);
  assert.equal(response.json.genreWeightMatrix, null);
  assert.equal(response.json.techVibe, null);
  assert.equal(response.json.weightEntropy, null);
  assert.equal(response.json.vibeTechGap, null);
  assert.equal(response.json.consistency, null);
  assert.deepEqual(response.json.extremes, { strongest: null, weakest: null });
  assert.equal(response.json.vibeOnlyShare, 0);
  assert.equal(response.json.generousGenre, null);
  assert.equal(response.json.strictGenre, null);
  assert.equal(response.json.remainingForPersonal, 10);
});

test('меньше 10 оценок — прогресс, а не карта', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  for (let index = 0; index < 3; index += 1) {
    const film = await createFilm({ title: `Фильм ${index}` });
    await addRating(user, film, { vibe: 8 });
  }

  const response = await call('/api/recommendations/profile-summary', { token });

  assert.equal(response.status, 200);
  assert.equal(response.json.ratingsCount, 3);
  assert.equal(response.json.remainingForPersonal, 7);
  assert.equal(response.json.genres.length, 1);
  assert.equal(response.json.genres[0].genre, 'драма');
});

test('полная карта: жанры, люди, десятилетия, средний балл, щедрый и строгий жанр', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  // 4 драмы 1990-х (режиссёр 1) — щедрый жанр.
  for (let index = 0; index < 4; index += 1) {
    const film = await createFilm({ title: `Драма ${index}`, year: 1990 + index, genres: ['драма'], directorId: 1 });
    await addRating(user, film, { vibe: 9, combinedScore: 9 });
  }
  // 3 комедии 2000-х (режиссёр 2) — строгий жанр.
  for (let index = 0; index < 3; index += 1) {
    const film = await createFilm({ title: `Комедия ${index}`, year: 2004 + index, genres: ['комедия'], directorId: 2 });
    await addRating(user, film, { vibe: 4, combinedScore: 4 });
  }
  // 5 триллеров 2010-х с общим актёром 5.
  for (let index = 0; index < 5; index += 1) {
    const film = await createFilm({ title: `Триллер ${index}`, year: 2012 + index, genres: ['триллер'], directorId: 3, actorIds: [5] });
    await addRating(user, film, { vibe: 7, combinedScore: 7 });
  }

  const response = await call('/api/recommendations/profile-summary', { token });

  assert.equal(response.status, 200);
  assert.equal(response.json.ratingsCount, 12);
  assert.equal(response.json.remainingForPersonal, 0);

  assert.equal(response.json.genres[0].genre, 'триллер', 'самый частый жанр — первым');
  assert.equal(response.json.genres[0].count, 5);
  assert.ok(response.json.genres.length <= 5);

  const peopleNames = response.json.people.map((person) => person.name);
  assert.ok(peopleNames.includes('Актёр 5'), 'общий актёр попадает в топ людей');
  assert.ok(response.json.people.length <= 5);

  assert.equal(response.json.decades[0].decade, 2010);
  assert.ok(response.json.decades.length <= 3);
  assert.equal(response.json.decades[0].label, '2010-е');

  assert.ok(typeof response.json.averageScore === 'number');
  assert.equal(response.json.generousGenre.genre, 'драма');
  assert.equal(response.json.generousGenre.averageVibe, 9);
  assert.equal(response.json.strictGenre.genre, 'комедия');
  assert.equal(response.json.strictGenre.averageVibe, 4);
});

test('расширенная карта: 15 критериев, веса, разброс, свежесть и vibe-only', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const weights = { scenario: 25, characters: 20, visual: 25, sound: 15, style: 15 };
  for (let index = 0; index < 2; index += 1) {
    const film = await createFilm({
      title: `Полная ${index}`,
      year: 1994 + index,
      genres: ['драма'],
      directorId: 1,
      actorIds: [5],
    });
    await addRating(user, film, {
      vibe: 8,
      combinedScore: 75,
      technicalScore: 70,
      completeness: 'full',
      scores: fullScores({ 'scenario.plot': 9, 'style.boldness': 3 }),
      blockWeights: weights,
      genrePreset: 'drama',
    });
  }

  const vibeOnlyFilm = await createFilm({ title: 'Только вайб', year: 2001, genres: ['хоррор'], directorId: 2 });
  const oldRating = await addRating(user, vibeOnlyFilm, { vibe: 5, genrePreset: 'horror' });
  await ageRating(oldRating, 200);

  const response = await call('/api/recommendations/profile-summary', { token });

  assert.equal(response.status, 200);
  assert.equal(response.json.ratingsCount, 3);
  assert.equal(response.json.fullRatingsCount, 2);
  assert.equal(response.json.criteriaRatingsCount, 2);

  // Все 15 критериев, даже без данных; ключи уникальны и привязаны к блоку.
  assert.equal(response.json.criteria.length, 15);
  assert.equal(new Set(response.json.criteria.map((entry) => entry.key)).size, 15);
  assert.ok(response.json.criteria.every((entry) => typeof entry.block === 'string'));

  const byKey = new Map(response.json.criteria.map((entry) => [entry.key, entry]));
  assert.equal(byKey.get('plot').average, 9);
  assert.equal(byKey.get('boldness').average, 3);
  assert.equal(byKey.get('ideas').average, 7);
  // vsAverage — в шкале критериев 1–10, а не в 0–100.
  assert.equal(byKey.get('plot').vsAverage, 2.1);
  assert.equal(byKey.get('boldness').vsAverage, -3.9);

  assert.deepEqual(
    response.json.blocks.map((entry) => entry.weight),
    [25, 20, 25, 15, 15],
  );
  assert.equal(response.json.weightsCount, 2);

  // «Заявляю ↔ делаю»: заявленные веса совпадают с canonical, пока все
  // полные оценки выставлены по одной схеме. Пока валидных полных оценок
  // меньше трёх — движок берёт медиану всех, а не урезанное окно.
  assert.equal(response.json.weightProfile.source, 'median-all');
  assert.equal(response.json.weightProfile.confidence, 0.35);
  assert.equal(response.json.weightProfile.fallback, false);
  assert.deepEqual(
    response.json.weightProfile.declared.map((entry) => entry.weight),
    [25, 20, 25, 15, 15],
  );
  assert.deepEqual(
    response.json.weightProfile.canonical.map((entry) => entry.weight),
    [25, 20, 25, 15, 15],
  );
  assert.ok(response.json.weightProfile.delta.every((entry) => entry.delta === 0));

  // Вайб 8 против технического 70/100 → +1.0, а не −62.
  assert.equal(response.json.vibeTechGap, 1);

  // Комбинированные 75 и vibe-only 5×10=50 — одна шкала 0–100.
  assert.equal(response.json.averageScore, 66.67);
  assert.equal(response.json.consistency.min, 50);
  assert.equal(response.json.consistency.max, 75);
  assert.equal(response.json.consistency.stdDev, 11.79);

  assert.equal(response.json.extremes.strongest.key, 'plot');
  assert.equal(response.json.extremes.weakest.key, 'boldness');

  assert.equal(response.json.freshness.recentCount, 2);
  assert.equal(response.json.freshness.olderCount, 1);
  assert.equal(response.json.freshness.drift, 25);

  assert.equal(response.json.vibeOnlyShare, 0.33);
  assert.equal(response.json.genrePresets[0].preset, 'drama');
  assert.equal(response.json.genrePresets[0].count, 2);
});

test('декларативные и фактические веса расходятся, когда схема гуляет', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  // Три оценки с усиленным сценарием, две — с усиленным звуком.
  const weightsA = { scenario: 40, characters: 20, visual: 20, sound: 10, style: 10 };
  const weightsB = { scenario: 20, characters: 20, visual: 20, sound: 30, style: 10 };
  const schemes = [weightsA, weightsA, weightsA, weightsB, weightsB];
  for (let index = 0; index < schemes.length; index += 1) {
    const film = await createFilm({ title: `Схема ${index}`, year: 2000 + index, genres: ['драма'], directorId: 20 + index });
    await addRating(user, film, {
      vibe: 8,
      technicalScore: 70,
      combinedScore: 74,
      completeness: 'full',
      scores: fullScores(),
      blockWeights: schemes[index],
    });
  }

  const response = await call('/api/recommendations/profile-summary', { token });
  const profile = response.json.weightProfile;

  assert.equal(response.status, 200);
  assert.ok(profile, 'профиль весов должен считаться при 5 полных оценках');
  assert.equal(profile.source, 'trimmed-window');
  assert.ok(profile.confidence > 0.15 && profile.confidence < 0.95);
  assert.equal(profile.fallback, false);

  const declared = new Map(profile.declared.map((entry) => [entry.key, entry.weight]));
  assert.equal(declared.get('scenario'), 32);
  assert.equal(declared.get('sound'), 18);

  // Урезанное среднее отбрасывает крайние 20%: крайний «20» и крайний «40».
  const canonical = new Map(profile.canonical.map((entry) => [entry.key, entry.weight]));
  assert.equal(canonical.get('scenario'), 33.3);
  assert.equal(canonical.get('sound'), 16.7);

  const delta = new Map(profile.delta.map((entry) => [entry.key, entry.delta]));
  assert.equal(delta.get('scenario'), -1.3);
  assert.equal(delta.get('sound'), 1.3);
  assert.equal(delta.get('visual'), 0);
});

test('жанровая матрица, T/M-квадрант и весовая энтропия', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  // Три полные «драмы» с разными схемами и одна «комедия» с ручными весами.
  const schemes = [
    { scenario: 40, characters: 20, visual: 20, sound: 10, style: 10 },
    { scenario: 20, characters: 20, visual: 20, sound: 30, style: 10 },
    { scenario: 30, characters: 20, visual: 20, sound: 20, style: 10 },
    { scenario: 20, characters: 20, visual: 30, sound: 20, style: 10 },
  ];
  const genres = ['драма', 'драма', 'драма', 'комедия'];
  const presets = ['drama', 'drama', 'drama', 'hybrid'];
  const ages = [5, 4, 3, 1];
  for (let index = 0; index < schemes.length; index += 1) {
    const film = await createFilm({
      title: `Вкус ${index}`,
      year: 2000 + index,
      genres: [genres[index]],
      directorId: 40 + index,
    });
    const rating = await addRating(user, film, {
      vibe: 8,
      technicalScore: 70,
      combinedScore: 74,
      completeness: 'full',
      scores: fullScores({ 'scenario.plot': 9, 'style.boldness': 3 }),
      blockWeights: schemes[index],
      genrePreset: presets[index],
    });
    await ageRating(rating, ages[index]);
  }

  const response = await call('/api/recommendations/profile-summary', { token });
  assert.equal(response.status, 200);

  // Жанровая матрица: драма без сжатия (3 оценки), комедия сжата к пресету.
  const matrix = response.json.genreWeightMatrix;
  assert.ok(matrix);
  assert.equal(matrix.minRatings, 3);
  assert.equal(matrix.rows.length, 2);
  const drama = matrix.rows.find((row) => row.genre === 'драма');
  const comedy = matrix.rows.find((row) => row.genre === 'комедия');
  assert.equal(drama.preset, 'drama');
  assert.equal(drama.count, 3);
  assert.equal(drama.shrunk, false);
  assert.deepEqual(
    drama.weights.map((entry) => entry.weight),
    [30, 20, 20, 20, 10],
  );
  assert.deepEqual(
    drama.delta.map((entry) => entry.delta),
    [5, 0, 0, 5, -10],
  );
  assert.equal(comedy.preset, 'comedy');
  assert.equal(comedy.count, 1);
  assert.equal(comedy.shrunk, true);
  // Одна оценка тянется к пресету комедии: (20 + 3×30) / 4 = 27.5.
  assert.equal(comedy.weights.find((entry) => entry.key === 'scenario').weight, 27.5);

  // T/M-квадрант: 4 полные оценки, техника пересчитана на canonicalWeights.
  const techVibe = response.json.techVibe;
  assert.ok(techVibe);
  assert.equal(techVibe.count, 4);
  assert.equal(techVibe.points.length, 4);
  assert.ok(techVibe.points.every((point) => point.vibe === 8));
  assert.ok(techVibe.points.every((point) => point.tech > 0 && point.tech < 100));
  assert.ok(techVibe.points.every((point) => point.recency > 0));
  assert.equal(techVibe.vibeLever.perVibePoint, 3);
  assert.equal(techVibe.vibeLever.exceedsTechCount, 4);
  assert.equal(techVibe.vibeLever.exceedsTechShare, 1);
  assert.ok(techVibe.vibeLever.examples.length > 0);
  assert.ok(techVibe.vibeLever.examples[0].gap > 0);

  // Весовая энтропия: 4 разные схемы, одна ручная (hybrid).
  const entropy = response.json.weightEntropy;
  assert.ok(entropy);
  assert.equal(entropy.count, 4);
  assert.equal(entropy.distinctSchemes, 4);
  assert.equal(entropy.manualOverrides, 1);
  assert.equal(entropy.manualOverrideShare, 0.25);
  assert.ok(entropy.rowEntropy > 0 && entropy.rowEntropy <= 1);
  assert.ok(entropy.flexibility > 0 && entropy.flexibility <= 1);
  assert.equal(entropy.meanPresetShift, 13.8);
  assert.ok(entropy.lastRatingShift);
  assert.equal(entropy.lastRatingShift.deltas.length, 5);
  // Последняя (комедия, ручные веса) сдвинула canonical по сценарию на −7.7 п.п.
  assert.equal(entropy.lastRatingShift.maxShift, 7.7);
  const entropyDelta = new Map(entropy.lastRatingShift.deltas.map((entry) => [entry.key, entry.delta]));
  assert.equal(entropyDelta.get('scenario'), -7.7);
  assert.equal(entropy.lastRatingShift.sourceBefore, 'weighted-median-window');
  assert.equal(entropy.lastRatingShift.sourceAfter, 'weighted-median-window');
});

test('невалидные веса: canonical — честная заглушка, а не «ваш вкус»', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  // Сумма 90, а не 100: такие веса движок не берёт в canonical.
  const broken = { scenario: 30, characters: 20, visual: 20, sound: 10, style: 10 };
  const film = await createFilm({ title: 'Сломанные веса', genres: ['драма'], directorId: 30 });
  await addRating(user, film, {
    vibe: 8,
    technicalScore: 70,
    combinedScore: 74,
    completeness: 'full',
    scores: fullScores(),
    blockWeights: broken,
  });

  const response = await call('/api/recommendations/profile-summary', { token });
  const profile = response.json.weightProfile;

  assert.ok(profile);
  assert.equal(profile.fallback, true, 'дефолтные веса нельзя выдавать за вкус');
  assert.equal(profile.source, 'default');
  assert.equal(profile.confidence, 0);
  assert.deepEqual(
    profile.canonical.map((entry) => entry.weight),
    [30, 25, 20, 15, 10],
    'canonical падает на дефолтную схему',
  );
  // Заявленные веса нормализуются к 100 даже при исходной сумме 90.
  assert.deepEqual(
    profile.declared.map((entry) => entry.weight),
    [33, 22, 22, 11, 11],
  );
});

test('кэш на 5 минут: второй вызов обслуживается из кэша', async () => {  const user = await createUser();
  const film = await createFilm({ title: 'Кэш' });
  await addRating(user, film, { vibe: 8 });

  const first = await getTasteMap(String(user._id));
  assert.equal(first.cached, false);

  const second = await getTasteMap(String(user._id));
  assert.equal(second.cached, true);
  assert.equal(second.ratingsCount, 1);
});

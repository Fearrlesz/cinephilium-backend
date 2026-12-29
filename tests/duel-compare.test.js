// Тесты «дуэли вкусов» — сравнения двух оценок одного фильма.
// Запуск: node --test tests/duel-compare.test.js
// База — in-memory MongoDB, внешний mongod не нужен.
//
// Покрываем:
//   - чистую логику compareRatings (full/full, vibe/vibe, full/vibe, ничьи);
//   - GET /api/films/:id/compare/:userId (готово/ждём, приватность, теневой бан,
//     отсутствие утечки ip/weight, cardUrl);
//   - GET /api/og/duel/:filmId/:aId/:bId.png (200/404, кэш, ETag/304, размеры);
//   - сборку дерева OG-карточки без растеризатора.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'duel-test-access';
process.env.JWT_REFRESH_SECRET = 'duel-test-refresh';
process.env.TMDB_API_KEY = 'duel-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'duel-test-admin';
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

const { compareRatings } = require('../src/utils/filmCompare');
const { buildDuelCardElement } = require('../src/services/og/duelCard');

let mongod;
let server;
let baseUrl;
let dbPath;

let User;
let Film;
let Rating;
let clearOgCache;
let clearDuelCache;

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
    email: `duel${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `duel${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Возможная любовь') {
  filmSeq += 1;
  return Film.create({ tmdbId: 700000 + filmSeq, title, year: 2026, genres: ['Драма'] });
}

function fullScores(base = 8, overrides = {}) {
  const scores = {
    scenario: { plot: base, ideas: base, dialogue: base },
    characters: { depth: base, chemistry: base, functionality: base },
    visual: { composition: base, cinematography: base, pacing: base, tone: base },
    sound: { music: base, design: base, narrative: base },
    style: { originality: base, boldness: base }
  };
  for (const [path, value] of Object.entries(overrides)) {
    const [block, key] = path.split('.');
    scores[block][key] = value;
  }
  return scores;
}

async function createFullRating({
  userId, filmId, base = 8, overrides = {}, vibe = 9,
  technicalScore = 80, combinedScore = 83, weight
}) {
  const data = {
    userId,
    filmId,
    completeness: 'full',
    scores: fullScores(base, overrides),
    vibe,
    technicalScore,
    combinedScore,
    blockWeights: { scenario: 30, characters: 25, visual: 20, sound: 15, style: 10 }
  };
  if (weight !== undefined) data.weight = weight;
  return Rating.create(data);
}

async function createVibeRating({ userId, filmId, vibe = 8, weight }) {
  const data = { userId, filmId, completeness: 'vibe', vibe };
  if (weight !== undefined) data.weight = weight;
  return Rating.create(data);
}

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
  return { status: response.status, json, text, headers: response.headers };
}

function collectKeys(value, keys = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      keys.add(key);
      collectKeys(nested, keys);
    }
  }
  return keys;
}

function pngSize(buffer) {
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

// ─────────────────────────── чистая логика ───────────────────────────

test('compareRatings: две полные оценки — оси, блоки, 15 критериев и совпадение', () => {
  const a = {
    completeness: 'full',
    vibe: 9,
    technicalScore: 81,
    combinedScore: 84,
    scores: fullScores(8, { 'scenario.plot': 10 })
  };
  const b = {
    completeness: 'full',
    vibe: 5,
    technicalScore: 60,
    combinedScore: 64,
    scores: fullScores(6, { 'visual.tone': 2 })
  };

  const result = compareRatings(a, b);

  assert.equal(result.basis, 'full');
  assert.equal(result.compared, 16);
  assert.equal(result.exact, 0);
  // Расхождения: 14 критериев по 2, plot 4, tone 6, вайб 4 → 40 / 16 = 2.5.
  // agreement = round(100 * (1 - 2.5 / 9)) = 72.
  assert.equal(result.agreement, 72);

  assert.deepEqual(result.vibe, { a: 9, b: 5, diff: 4, winner: 'a' });
  assert.deepEqual(result.technical, { a: 81, b: 60, diff: 21, winner: 'a' });
  assert.deepEqual(result.combined, { a: 84, b: 64, diff: 20, winner: 'a' });
  assert.deepEqual(result.leader, { side: 'a', diff: 20, basis: 'combined' });

  assert.equal(result.blocks.length, 5);
  const scenario = result.blocks.find(block => block.key === 'scenario');
  assert.equal(scenario.label, 'Сюжет');
  assert.equal(scenario.a, 8.7);
  assert.equal(scenario.b, 6);
  assert.equal(scenario.diff, 2.7);
  assert.equal(scenario.winner, 'a');

  const visual = result.blocks.find(block => block.key === 'visual');
  assert.equal(visual.a, 8);
  assert.equal(visual.b, 5);
  assert.equal(visual.diff, 3);

  assert.equal(result.criteria.length, 15);
  const plot = result.criteria.find(item => item.block === 'scenario' && item.key === 'plot');
  assert.deepEqual(plot, { block: 'scenario', key: 'plot', a: 10, b: 6, diff: 4, winner: 'a' });
  const tone = result.criteria.find(item => item.block === 'visual' && item.key === 'tone');
  assert.deepEqual(tone, { block: 'visual', key: 'tone', a: 8, b: 2, diff: 6, winner: 'a' });
});

test('compareRatings: одинаковые полные оценки — 100% и ничья', () => {
  const rating = {
    completeness: 'full',
    vibe: 8,
    technicalScore: 80,
    combinedScore: 83,
    scores: fullScores(8)
  };

  const result = compareRatings(rating, { ...rating, scores: fullScores(8) });

  assert.equal(result.agreement, 100);
  assert.equal(result.exact, 16);
  assert.equal(result.leader.side, 'tie');
  assert.equal(result.leader.diff, 0);
  for (const block of result.blocks) assert.equal(block.winner, 'tie');
});

test('compareRatings: только вайб — сравнивается одна метрика', () => {
  const result = compareRatings(
    { completeness: 'vibe', vibe: 9 },
    { completeness: 'vibe', vibe: 8 }
  );

  assert.equal(result.basis, 'vibe');
  assert.equal(result.compared, 1);
  assert.equal(result.exact, 0);
  // round(100 * (1 - 1/9)) = 89.
  assert.equal(result.agreement, 89);
  assert.deepEqual(result.vibe, { a: 9, b: 8, diff: 1, winner: 'a' });
  assert.equal(result.technical, null);
  assert.equal(result.combined, null);
  assert.equal(result.blocks, null);
  assert.equal(result.criteria, null);
  assert.deepEqual(result.leader, { side: 'a', diff: 1, basis: 'vibe' });
});

test('compareRatings: полная + vibe — общая ось только вайб', () => {
  const result = compareRatings(
    { completeness: 'full', vibe: 7, technicalScore: 90, combinedScore: 92, scores: fullScores(9) },
    { completeness: 'vibe', vibe: 7 }
  );

  assert.equal(result.basis, 'vibe');
  assert.equal(result.compared, 1);
  assert.equal(result.exact, 1);
  assert.equal(result.agreement, 100);
  assert.equal(result.blocks, null);
  assert.equal(result.criteria, null);
  assert.equal(result.technical, null);
  assert.equal(result.combined, null);
  assert.equal(result.leader.side, 'tie');
});

test('compareRatings: крайние значения и отсутствие оценки', () => {
  const opposite = compareRatings(
    { completeness: 'vibe', vibe: 10 },
    { completeness: 'vibe', vibe: 1 }
  );
  assert.equal(opposite.agreement, 0);
  assert.equal(opposite.leader.side, 'a');

  assert.equal(compareRatings(null, { vibe: 8 }), null);
  assert.equal(compareRatings({ vibe: 8 }, null), null);
});

// ─────────────────────────── API сравнения ───────────────────────────

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `duel-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-duel');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');
  ({ clearOgCache } = require('../src/services/og/filmCard'));
  ({ clearDuelCache } = require('../src/services/og/duelCard'));
  const { clearPosterCache } = require('../src/services/og/poster');

  await Promise.all([User.init(), Film.init(), Rating.init()]);

  // Чистим кэши между тестами через хук beforeEach ниже.
  clearPosterCache();

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Film.deleteMany({}), Rating.deleteMany({})]);
  userSeq = 0;
  filmSeq = 0;
  ipSeq = 1;
  clearOgCache();
  clearDuelCache();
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

test('compare API: без токена — 401', async () => {
  const a = await createUser();
  const b = await createUser();
  const film = await createFilm();

  const response = await call(`/api/films/${film._id}/compare/${b._id}`);
  assert.equal(response.status, 401);
});

test('compare API: с собой, неизвестный фильм и пользователь', async () => {
  const a = await createUser();
  const film = await createFilm();
  const token = signAccessToken(a._id);

  const self = await call(`/api/films/${film._id}/compare/${a._id}`, { token });
  assert.equal(self.status, 400);
  assert.equal(self.json.error.code, 'VALIDATION_ERROR');

  const b = await createUser();
  const noFilm = await call(`/api/films/${new mongoose.Types.ObjectId()}/compare/${b._id}`, { token });
  assert.equal(noFilm.status, 404);

  const noUser = await call(`/api/films/${film._id}/compare/${new mongoose.Types.ObjectId()}`, { token });
  assert.equal(noUser.status, 404);
});

test('compare API: две полные оценки — полное сравнение, cardUrl и отсутствие утечек', async () => {
  const a = await createUser({ nickname: 'Зритель А' });
  const b = await createUser({ nickname: 'Зритель Б' });
  const film = await createFilm();

  await createFullRating({
    userId: a._id, filmId: film._id,
    base: 8, overrides: { 'scenario.plot': 10 }, vibe: 9,
    technicalScore: 81, combinedScore: 84
  });
  await createFullRating({
    userId: b._id, filmId: film._id,
    base: 6, overrides: { 'visual.tone': 2 }, vibe: 5,
    technicalScore: 60, combinedScore: 64
  });

  const response = await call(`/api/films/${film._id}/compare/${b._id}`, {
    token: signAccessToken(a._id)
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');

  const body = response.json;
  assert.equal(body.film.title, 'Возможная любовь');
  assert.equal(body.film.year, 2026);
  assert.equal(body.a.user.nickname, 'Зритель А');
  assert.equal(body.b.user.nickname, 'Зритель Б');
  assert.equal(body.a.rating.completeness, 'full');
  assert.equal(body.b.rating.vibe, 5);
  assert.equal(body.ready, true);
  assert.deepEqual(body.missing, []);

  assert.equal(body.comparison.basis, 'full');
  assert.equal(body.comparison.agreement, 72);
  assert.equal(body.comparison.blocks.length, 5);
  assert.equal(body.comparison.criteria.length, 15);
  assert.equal(body.comparison.leader.side, 'a');

  assert.ok(body.cardUrl.startsWith(`${baseUrl}/api/og/duel/${film._id}/${a._id}/${b._id}.png`));

  // C-1: наружу не уходят ip, weight и служебный vibeCreatedAt.
  const keys = collectKeys(body);
  for (const forbidden of ['ip', 'weight', 'vibeCreatedAt']) {
    assert.equal(keys.has(forbidden), false, `в ответе не должно быть поля ${forbidden}`);
  }
});

test('compare API: второй участник ещё не оценил — ready: false, cardUrl: null', async () => {
  const a = await createUser();
  const b = await createUser();
  const film = await createFilm();
  await createVibeRating({ userId: a._id, filmId: film._id, vibe: 8 });

  const response = await call(`/api/films/${film._id}/compare/${b._id}`, {
    token: signAccessToken(a._id)
  });

  assert.equal(response.status, 200);
  assert.equal(response.json.ready, false);
  assert.deepEqual(response.json.missing, ['b']);
  assert.equal(response.json.comparison, null);
  assert.equal(response.json.cardUrl, null);
  assert.equal(response.json.a.rating.vibe, 8);
  assert.equal(response.json.b.rating, null);
});

test('compare API: полная + vibe — сравнение по вайбу', async () => {
  const a = await createUser();
  const b = await createUser();
  const film = await createFilm();
  await createFullRating({ userId: a._id, filmId: film._id, vibe: 9 });
  await createVibeRating({ userId: b._id, filmId: film._id, vibe: 8 });

  const response = await call(`/api/films/${film._id}/compare/${b._id}`, {
    token: signAccessToken(a._id)
  });

  assert.equal(response.status, 200);
  assert.equal(response.json.ready, true);
  assert.equal(response.json.comparison.basis, 'vibe');
  assert.equal(response.json.comparison.agreement, 89);
  assert.equal(response.json.comparison.blocks, null);
  assert.ok(response.json.cardUrl);
});

test('compare API: скрытый профиль — 404 PROFILE_HIDDEN, владелец и админ видят', async () => {
  const a = await createUser();
  const hidden = await createUser({ privacy: { hideProfile: true, hideFromFeed: false } });
  const admin = await createUser({ isAdmin: true });
  const film = await createFilm();

  await createFullRating({ userId: a._id, filmId: film._id, vibe: 9 });
  await createFullRating({ userId: hidden._id, filmId: film._id, vibe: 8 });
  await createFullRating({ userId: admin._id, filmId: film._id, vibe: 7 });

  const denied = await call(`/api/films/${film._id}/compare/${hidden._id}`, {
    token: signAccessToken(a._id)
  });
  assert.equal(denied.status, 404);
  assert.equal(denied.json.error.code, 'PROFILE_HIDDEN');

  const byAdmin = await call(`/api/films/${film._id}/compare/${hidden._id}`, {
    token: signAccessToken(admin._id)
  });
  assert.equal(byAdmin.status, 200);
  assert.equal(byAdmin.json.ready, true);
  // Публичная OG-карточка для скрытого профиля не выдаётся.
  assert.equal(byAdmin.json.cardUrl, null);

  const bySelf = await call(`/api/films/${film._id}/compare/${a._id}`, {
    token: signAccessToken(hidden._id)
  });
  assert.equal(bySelf.status, 200);
  assert.equal(bySelf.json.ready, true);
  assert.equal(bySelf.json.cardUrl, null);
});

test('compare API: теневой бан — чужая оценка скрыта, своя видна без cardUrl', async () => {
  const a = await createUser();
  const banned = await createUser();
  const film = await createFilm();

  await createFullRating({ userId: a._id, filmId: film._id, vibe: 9 });
  await createFullRating({ userId: banned._id, filmId: film._id, vibe: 8, weight: 0 });

  const hiddenTarget = await call(`/api/films/${film._id}/compare/${banned._id}`, {
    token: signAccessToken(a._id)
  });
  assert.equal(hiddenTarget.status, 200);
  assert.equal(hiddenTarget.json.ready, false);
  assert.deepEqual(hiddenTarget.json.missing, ['b']);
  assert.equal(hiddenTarget.json.b.rating, null);

  // Своя помеченная оценка владельцу видна: сравнение считается, но
  // публичную карточку с ней не отдаём.
  const selfBanned = await call(`/api/films/${film._id}/compare/${a._id}`, {
    token: signAccessToken(banned._id)
  });
  assert.equal(selfBanned.status, 200);
  assert.equal(selfBanned.json.ready, true);
  assert.equal(selfBanned.json.a.rating.vibe, 8);
  assert.equal(selfBanned.json.cardUrl, null);
});

// ─────────────────────────── OG-карточка дуэли ───────────────────────────

test('OG дуэли: 200, PNG 1200x630, immutable, кэш и ETag/304', async () => {
  const a = await createUser({ nickname: 'Зритель А' });
  const b = await createUser({ nickname: 'Зритель Б' });
  const film = await createFilm();
  await createFullRating({ userId: a._id, filmId: film._id, base: 8, vibe: 9, technicalScore: 81, combinedScore: 84 });
  await createFullRating({ userId: b._id, filmId: film._id, base: 6, vibe: 5, technicalScore: 60, combinedScore: 64 });

  const url = `${baseUrl}/api/og/duel/${film._id}/${a._id}/${b._id}.png`;

  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type'), /^image\/png/);
  assert.equal(first.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(first.headers.get('x-og-cache'), 'MISS');
  const etag = first.headers.get('etag');
  assert.ok(etag);

  const buffer = Buffer.from(await first.arrayBuffer());
  assert.deepEqual(pngSize(buffer), { width: 1200, height: 630 });
  assert.ok(buffer.length > 15000, `картинка подозрительно лёгкая: ${buffer.length} байт`);

  const second = await fetch(url);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-og-cache'), 'HIT');

  const notModified = await fetch(url, { headers: { 'if-none-match': etag } });
  assert.equal(notModified.status, 304);
});

test('OG дуэли: вайб-сравнение тоже рисуется', async () => {
  const a = await createUser();
  const b = await createUser();
  const film = await createFilm();
  await createVibeRating({ userId: a._id, filmId: film._id, vibe: 9 });
  await createVibeRating({ userId: b._id, filmId: film._id, vibe: 8 });

  const response = await fetch(`${baseUrl}/api/og/duel/${film._id}/${a._id}/${b._id}.png`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\/png/);
  const buffer = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(pngSize(buffer), { width: 1200, height: 630 });
});

test('OG дуэли: 404 для скрытого профиля, теневого бана, отсутствия оценки и битых id', async () => {
  const a = await createUser();
  const hidden = await createUser({ privacy: { hideProfile: true, hideFromFeed: false } });
  const banned = await createUser();
  const noRating = await createUser();
  const film = await createFilm();

  await createFullRating({ userId: a._id, filmId: film._id, vibe: 9 });
  await createFullRating({ userId: hidden._id, filmId: film._id, vibe: 8 });
  await createFullRating({ userId: banned._id, filmId: film._id, vibe: 7, weight: 0 });

  // Фильм, который никто из пары не оценивал: карточка тоже 404.
  const emptyFilm = await createFilm('Фильм без оценки');

  const cases = [
    `${baseUrl}/api/og/duel/${film._id}/${a._id}/${hidden._id}.png`,
    `${baseUrl}/api/og/duel/${film._id}/${a._id}/${banned._id}.png`,
    `${baseUrl}/api/og/duel/${emptyFilm._id}/${a._id}/${noRating._id}.png`,
    `${baseUrl}/api/og/duel/${film._id}/${a._id}/${a._id}.png`,
    `${baseUrl}/api/og/duel/abc/${a._id}/${noRating._id}.png`
  ];

  for (const url of cases) {
    const response = await fetch(url);
    assert.equal(response.status, 404, url);
    const body = await response.json();
    assert.equal(body.error.code, 'NOT_FOUND');
  }
});

test('OG дуэли: дерево карточки содержит имена, совпадение, лидера и блоки', () => {
  const comparison = compareRatings(
    {
      completeness: 'full', vibe: 9, technicalScore: 81, combinedScore: 84,
      scores: fullScores(8, { 'scenario.plot': 10 })
    },
    {
      completeness: 'full', vibe: 5, technicalScore: 60, combinedScore: 64,
      scores: fullScores(6, { 'visual.tone': 2 })
    }
  );
  const element = buildDuelCardElement({
    film: { title: 'Возможная любовь', year: 2026, genres: ['Драма'] },
    a: { user: { nickname: 'Зритель А' }, rating: { vibe: 9, combinedScore: 84 } },
    b: { user: { nickname: 'Зритель Б' }, rating: { vibe: 5, combinedScore: 64 } },
    comparison
  });
  const serialized = JSON.stringify(element);

  assert.ok(serialized.includes('Зритель А'));
  assert.ok(serialized.includes('Зритель Б'));
  assert.ok(serialized.includes('72%'));
  assert.ok(serialized.includes('выше на 20'));
  assert.ok(serialized.includes('/ 100'));
  assert.ok(serialized.includes('Сюжет'));
  assert.ok(serialized.includes('84'));
  assert.ok(serialized.includes('64'));
  assert.ok(!serialized.includes('8,4'));
  assert.ok(serialized.includes('Возможная любовь'));
});

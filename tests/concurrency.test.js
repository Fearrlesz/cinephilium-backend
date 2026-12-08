// Регрессия C-3: двойные начисления при параллельных запросах.
// Проверяем, что баллы, счётчики, события и Action начисляются ровно один раз
// даже когда 5 запросов бьют в один роут одновременно.
// Запуск: node --test tests/concurrency.test.js
// База — in-memory MongoDB, внешний mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'concurrency-access';
process.env.JWT_REFRESH_SECRET = 'concurrency-refresh';
process.env.TMDB_API_KEY = 'concurrency-tmdb';
process.env.ADMIN_SECRET_KEY = 'concurrency-admin';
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

let mongod;
let server;
let baseUrl;
let app;
let dbPath;
let User;
let Film;
let Rating;
let Review;
let Comment;
let Event;
let Action;
let addPoints;
let removePointsByAction;
let updateAchievements;

const PARALLEL = 5;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

function scores(value = 8) {
  return {
    scenario: { plot: value, ideas: value, dialogue: value },
    characters: { depth: value, chemistry: value, functionality: value },
    visual: { composition: value, cinematography: value, pacing: value, tone: value },
    sound: { music: value, design: value, narrative: value },
    style: { originality: value, boldness: value }
  };
}

let userSeq = 0;
async function createUser(overrides = {}) {
  userSeq += 1;
  return User.create({
    email: `race${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `race${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм') {
  filmSeq += 1;
  return Film.create({ tmdbId: 900000 + filmSeq, title });
}

// Каждый запрос — со своего IP: лимитеры не должны мешать проверять гонки.
let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.18.${(ipSeq++ % 200) + 1}.${(ipSeq % 200) + 1}`,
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

async function readUser(userId) {
  return User.findById(userId).lean();
}

async function makeRating(user, film, overrides = {}) {
  return Rating.create({
    userId: user._id,
    filmId: film._id,
    completeness: 'full',
    scores: scores(8),
    vibe: 8,
    technicalScore: 80,
    combinedScore: 77,
    ...overrides
  });
}

async function makeComment(author, film, overrides = {}) {
  return Comment.create({
    userId: author._id,
    filmId: film._id,
    text: 'Текст комментария',
    status: 'pending',
    ...overrides
  });
}

async function makeReview(author, film, overrides = {}) {
  const rating = await makeRating(author, film);
  return Review.create({
    userId: author._id,
    filmId: film._id,
    ratingId: rating._id,
    title: 'Заголовок рецензии',
    text: 'Длинный текст рецензии. '.repeat(20),
    status: 'pending',
    ...overrides
  });
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `concurrency-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-concurrency');

  await mongoose.connect(process.env.MONGODB_URI);
  app = require('../src/app');

  User    = require('../src/models/User');
  Film    = require('../src/models/Film');
  Rating  = require('../src/models/Rating');
  Review  = require('../src/models/Review');
  Comment = require('../src/models/Comment');
  Event   = require('../src/models/Event');
  Action  = require('../src/models/Action');
  ({ addPoints, removePointsByAction } = require('../src/utils/points'));
  ({ updateAchievements } = require('../src/utils/helpers'));

  await Promise.all([
    User.init(), Film.init(), Rating.init(), Review.init(), Comment.init(), Event.init(), Action.init()
  ]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all(
    [User, Film, Rating, Review, Comment, Event, Action].map(Model => Model.deleteMany({}))
  );
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─────────────────────────── ОЦЕНКИ ───────────────────────────

test('vibe: параллельные POST создают одну оценку и один набор наград', async () => {
  const user = await createUser();
  const film = await createFilm('Параллельный вайб');
  const token = signAccessToken(user._id);

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () =>
      call('/api/ratings', { method: 'POST', body: { filmId: film._id, vibe: 7 }, token })
    )
  );

  for (const result of results) {
    assert.equal(result.status, 201, `vibe: ${result.status} ${result.text}`);
  }

  const fresh = await readUser(user._id);
  assert.equal(await Rating.countDocuments({ userId: user._id, filmId: film._id }), 1);
  assert.equal(fresh.totalPoints, 2, 'за vibe начисляется 2 балла, а не 2 × N');
  assert.equal(fresh.counters.vibes, 1);
  assert.equal(fresh.counters.ratings, 0);
  assert.equal(await Action.countDocuments({ userId: user._id, type: 'rating' }), 1);
  assert.equal(await Event.countDocuments({ userId: user._id, type: 'vibe' }), 1);
});

test('full: параллельные POST дают 10 баллов и одно событие', async () => {
  const user = await createUser();
  const film = await createFilm('Параллельная оценка');
  const token = signAccessToken(user._id);

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () =>
      call('/api/ratings', {
        method: 'POST',
        body: { filmId: film._id, vibe: 8, scores: scores(8) },
        token
      })
    )
  );

  for (const result of results) {
    assert.equal(result.status, 201, `full: ${result.status} ${result.text}`);
  }

  const fresh = await readUser(user._id);
  assert.equal(await Rating.countDocuments({ userId: user._id, filmId: film._id }), 1);
  assert.equal(fresh.totalPoints, 10);
  assert.equal(fresh.counters.ratings, 1);
  assert.equal(await Action.countDocuments({ userId: user._id, type: 'rating' }), 1);
  assert.equal(await Event.countDocuments({ userId: user._id, type: 'rating' }), 1);
});

test('апгрейд vibe → full: параллельные POST доплачивают 8 баллов один раз', async () => {
  const user = await createUser();
  const film = await createFilm('Параллельный апгрейд');
  const token = signAccessToken(user._id);

  const vibe = await call('/api/ratings', {
    method: 'POST', body: { filmId: film._id, vibe: 7 }, token
  });
  assert.equal(vibe.status, 201, vibe.text);

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () =>
      call('/api/ratings', {
        method: 'POST',
        body: { filmId: film._id, vibe: 8, scores: scores(8) },
        token
      })
    )
  );

  for (const result of results) {
    assert.equal(result.status, 201, `апгрейд: ${result.status} ${result.text}`);
  }

  const fresh = await readUser(user._id);
  assert.equal(fresh.totalPoints, 10, '2 за vibe + 8 за апгрейд, без повторов');
  assert.equal(fresh.counters.ratings, 1);
  assert.equal(fresh.counters.vibes, 0);
  assert.equal(await Action.countDocuments({ userId: user._id, type: 'rating' }), 1);
  assert.equal(await Action.countDocuments({ userId: user._id, type: 'rating_upgrade' }), 1);
  assert.equal(await Event.countDocuments({ userId: user._id, type: 'rating' }), 1);
});

test('повторный полный POST не начисляет второй раз', async () => {
  const user = await createUser();
  const film = await createFilm('Повтор');
  const token = signAccessToken(user._id);
  const body = { filmId: film._id, vibe: 8, scores: scores(9) };

  await call('/api/ratings', { method: 'POST', body, token });
  const second = await call('/api/ratings', { method: 'POST', body, token });
  assert.equal(second.status, 201, second.text);

  const fresh = await readUser(user._id);
  assert.equal(fresh.totalPoints, 10);
  assert.equal(fresh.counters.ratings, 1);
});

// ─────────────────────────── МОДЕРАЦИЯ ───────────────────────────

test('approve комментария двумя админами одновременно начисляет один раз', async () => {
  const author = await createUser();
  const adminA = await createUser({ isAdmin: true });
  const adminB = await createUser({ isAdmin: true });
  const film = await createFilm('Модерация');
  const comment = await makeComment(author, film);

  const results = await Promise.all([
    call(`/api/admin/comments/${comment._id}/approve`, { method: 'PUT', token: signAccessToken(adminA._id) }),
    call(`/api/admin/comments/${comment._id}/approve`, { method: 'PUT', token: signAccessToken(adminB._id) })
  ]);

  for (const result of results) {
    assert.equal(result.status, 200, `approve: ${result.status} ${result.text}`);
  }

  const fresh = await readUser(author._id);
  assert.equal(fresh.totalPoints, 2);
  assert.equal(fresh.counters.commentsApproved, 1);
  assert.equal(await Action.countDocuments({ userId: author._id, type: 'comment' }), 1);
  assert.equal(await Event.countDocuments({ userId: author._id, type: 'comment' }), 1);
});

test('reject откатывает награду, повторный approve начисляет снова ровно один раз', async () => {
  const author = await createUser();
  const admin = await createUser({ isAdmin: true });
  const film = await createFilm('Откат');
  const comment = await makeComment(author, film);
  const token = signAccessToken(admin._id);
  const url = `/api/admin/comments/${comment._id}`;

  await call(`${url}/approve`, { method: 'PUT', token });
  assert.equal((await readUser(author._id)).totalPoints, 2);

  const reject = await call(`${url}/reject`, { method: 'PUT', token });
  assert.equal(reject.status, 200, reject.text);

  const afterReject = await readUser(author._id);
  assert.equal(afterReject.totalPoints, 0, 'отклонённая работа не должна оставлять баллы');
  assert.equal(afterReject.counters.commentsApproved, 0);
  assert.equal(await Action.countDocuments({ userId: author._id, type: 'comment' }), 0);
  assert.equal(await Event.countDocuments({ userId: author._id, type: 'comment' }), 0);

  await call(`${url}/approve`, { method: 'PUT', token });
  const afterApprove = await readUser(author._id);
  assert.equal(afterApprove.totalPoints, 2);
  assert.equal(afterApprove.counters.commentsApproved, 1);
});

test('два параллельных reject одобренного комментария списывают баллы один раз', async () => {
  const author = await createUser();
  const adminA = await createUser({ isAdmin: true });
  const adminB = await createUser({ isAdmin: true });
  const film = await createFilm('Двойной reject');
  const comment = await makeComment(author, film, { status: 'approved' });

  // Награда «как будто одобрили раньше» — через тот же путь, что и роут.
  await addPoints(author._id, author._id, 'comment', 2, comment._id);
  await User.updateOne({ _id: author._id }, { $inc: { 'counters.commentsApproved': 1 } });

  const results = await Promise.all([
    call(`/api/admin/comments/${comment._id}/reject`, { method: 'PUT', token: signAccessToken(adminA._id) }),
    call(`/api/admin/comments/${comment._id}/reject`, { method: 'PUT', token: signAccessToken(adminB._id) })
  ]);

  for (const result of results) {
    assert.equal(result.status, 200, `reject: ${result.status} ${result.text}`);
  }

  const fresh = await readUser(author._id);
  assert.equal(fresh.totalPoints, 0, 'баллы списываются ровно один раз');
  assert.equal(fresh.counters.commentsApproved, 0);
  assert.equal(await Event.countDocuments({ userId: author._id, type: 'comment' }), 0);
});

test('approve рецензии двумя админами одновременно начисляет 30 баллов один раз', async () => {
  const author = await createUser();
  const adminA = await createUser({ isAdmin: true });
  const adminB = await createUser({ isAdmin: true });
  const film = await createFilm('Рецензия');
  const review = await makeReview(author, film);

  const results = await Promise.all([
    call(`/api/admin/reviews/${review._id}/approve`, { method: 'PUT', token: signAccessToken(adminA._id) }),
    call(`/api/admin/reviews/${review._id}/approve`, { method: 'PUT', token: signAccessToken(adminB._id) })
  ]);

  for (const result of results) {
    assert.equal(result.status, 200, `approve review: ${result.status} ${result.text}`);
  }

  const fresh = await readUser(author._id);
  assert.equal(fresh.totalPoints, 30);
  assert.equal(fresh.counters.reviewsApproved, 1);
  assert.equal(await Action.countDocuments({ userId: author._id, type: 'review' }), 1);
});

// ─────────────────────────── ЛАЙКИ ───────────────────────────

test('параллельные лайки комментария не дублируют автора и не начисляют дважды', async () => {
  const author = await createUser();
  const liker = await createUser();
  const film = await createFilm('Лайки');
  const comment = await makeComment(author, film, { status: 'approved' });
  const token = signAccessToken(liker._id);

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () =>
      call(`/api/comments/${comment._id}/like`, { method: 'POST', token })
    )
  );

  const statuses = results.map(result => result.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 200], 'повторные лайки идемпотентны');

  const stored = await Comment.findById(comment._id).lean();
  assert.equal(stored.likes.length, 1);
  assert.equal(String(stored.likes[0]), String(liker._id));

  const fresh = await readUser(author._id);
  assert.equal(fresh.totalPoints, 1);
  assert.equal(fresh.counters.likesReceived, 1);
  assert.equal(await Action.countDocuments({ userId: author._id, type: 'like' }), 1);
});

test('параллельные лайки рецензии начисляют 5 баллов один раз', async () => {
  const author = await createUser();
  const liker = await createUser();
  const film = await createFilm('Лайк рецензии');
  const review = await makeReview(author, film, { status: 'approved' });
  const token = signAccessToken(liker._id);

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () =>
      call(`/api/reviews/${review._id}/like`, { method: 'POST', token })
    )
  );

  const statuses = results.map(result => result.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 200], 'повторные лайки идемпотентны');

  const stored = await Review.findById(review._id).lean();
  assert.equal(stored.likes.length, 1);

  const fresh = await readUser(author._id);
  assert.equal(fresh.totalPoints, 5);
  assert.equal(fresh.counters.likesReceived, 1);
});

// ─────────────────────────── БАЛЛЫ И ДОСТИЖЕНИЯ ───────────────────────────

test('addPoints: повторный вызов с тем же ключом не начисляет второй раз', async () => {
  const user = await createUser();
  const refId = new mongoose.Types.ObjectId();

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () => addPoints(user._id, user._id, 'import', 5, refId))
  );

  assert.equal(results.filter(Boolean).length, 1, 'начисление проходит ровно один раз');
  const fresh = await readUser(user._id);
  assert.equal(fresh.totalPoints, 5);
  assert.equal(await Action.countDocuments({ userId: user._id, type: 'import' }), 1);
});

test('removePointsByAction: параллельное снятие списывает баллы один раз', async () => {
  const user = await createUser();
  const refId = new mongoose.Types.ObjectId();
  await addPoints(user._id, user._id, 'rating', 10, refId);

  const results = await Promise.all(
    Array.from({ length: PARALLEL }, () => removePointsByAction(user._id, user._id, refId, 'rating'))
  );

  assert.equal(results.filter(Boolean).length, 1);
  const fresh = await readUser(user._id);
  assert.equal(fresh.totalPoints, 0);
});

test('Action: уникальный индекс не даёт записать одно действие дважды', async () => {
  const user = await createUser();
  const refId = new mongoose.Types.ObjectId();
  const payload = { userId: user._id, actorId: user._id, type: 'like', points: 1, refId };

  await Action.create(payload);
  await assert.rejects(
    () => Action.create(payload),
    error => error && error.code === 11000,
    'второй такой же Action должен падать на уникальном индексе'
  );
});

test('updateAchievements: параллельные вызовы не теряют достижения и не плодят события', async () => {
  const user = await createUser({ counters: { ratings: 1, vibes: 0 } });

  await Promise.all(Array.from({ length: PARALLEL }, () => updateAchievements(user._id)));

  const fresh = await readUser(user._id);
  assert.ok(fresh.achievements.length > 0, 'достижение за первую оценку должно выдаться');
  assert.equal(
    new Set(fresh.achievements).size,
    fresh.achievements.length,
    'в массиве достижений не должно быть дублей'
  );
  assert.equal(
    await Event.countDocuments({ userId: user._id, type: 'achievement' }),
    1,
    'событие о достижениях создаётся один раз'
  );
});

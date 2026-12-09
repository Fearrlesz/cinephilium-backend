// Тесты бандла страницы фильма (GET /api/films/:id/page) и батча карточек
// (GET /api/films?ids=...).
//
// Зачем: экран фильма делал пять параллельных запросов, а страница критика —
// N+1 по GET /films/:id. Бандл обязан отдавать ровно те же данные, что старые
// роуты (включая приватность скрытых профилей и пагинацию), а батч — сохранять
// порядок запроса и не пускать больше 50 id.
// Запуск: node --test tests/film-page-bundle.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'film-page-bundle-test-access';
process.env.JWT_REFRESH_SECRET = 'film-page-bundle-test-refresh';
process.env.TMDB_API_KEY = 'film-page-bundle-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'film-page-bundle-test-admin';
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
let dbPath;
let User;
let Film;
let Comment;
let Review;
let Rating;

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
    email: `bundle${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `bundle${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм') {
  filmSeq += 1;
  return Film.create({ tmdbId: 800000 + filmSeq, title });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.19.1.${(ipSeq++ % 250) + 1}`,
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

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `film-page-bundle-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-film-page-bundle');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Comment = require('../src/models/Comment');
  Review = require('../src/models/Review');
  Rating = require('../src/models/Rating');

  await Promise.all([User.init(), Film.init(), Comment.init(), Review.init(), Rating.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User, Film, Comment, Review, Rating].map(Model => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

async function addRating(user, film, overrides = {}) {
  // vibe-оценка: полная потребовала бы все 15 критериев, а спискам нужен
  // только факт оценки weight != 0.
  return Rating.create({
    userId: user._id,
    filmId: film._id,
    vibe: 7,
    completeness: 'vibe',
    weight: 1,
    ...overrides
  });
}

async function addComment(user, film, text = 'Комментарий') {
  return Comment.create({
    userId: user._id,
    filmId: film._id,
    text,
    status: 'approved'
  });
}

async function addReview(user, film, rating, title = 'Рецензия') {
  return Review.create({
    userId: user._id,
    filmId: film._id,
    ratingId: rating._id,
    title,
    text: 'Т'.repeat(350),
    status: 'approved'
  });
}

test('структура ответа: film, user, comments, reviews, users с пагинацией', async () => {
  const film = await createFilm('Структура');

  const { status, json } = await call(`/api/films/${film._id}/page`);

  assert.equal(status, 200);
  assert.equal(String(json.film._id), String(film._id));
  assert.equal(json.film.title, 'Структура');
  assert.deepEqual(
    Object.keys(json).sort(),
    ['comments', 'film', 'reviews', 'user', 'users']
  );
  assert.ok(Array.isArray(json.comments.items));
  assert.ok(Array.isArray(json.reviews.items));
  assert.ok(Array.isArray(json.users.items));
  for (const section of [json.comments, json.reviews, json.users]) {
    assert.equal(section.pagination.page, 1);
    assert.equal(typeof section.pagination.total, 'number');
    assert.equal(typeof section.pagination.pages, 'number');
  }
});

test('гость: user без userRating и без чужих состояний', async () => {
  const film = await createFilm('Гость');

  const { json } = await call(`/api/films/${film._id}/page`);

  assert.equal(json.user.userRating, null);
  assert.equal(json.user.liked, false);
  assert.equal(json.user.inWatchlist, false);
  assert.equal(json.user.watched, false);
  assert.equal(json.film.userRating, null);
});

test('автор видит свою оценку и свои черновики в бандле', async () => {
  const user = await createUser();
  const film = await createFilm('Свои данные');
  const rating = await addRating(user, film);
  await addComment(user, film, 'Мой черновик');
  await Review.create({
    userId: user._id,
    filmId: film._id,
    ratingId: rating._id,
    title: 'Черновик',
    text: 'Т'.repeat(350),
    status: 'pending'
  });

  const { json } = await call(`/api/films/${film._id}/page`, {
    token: signAccessToken(user._id)
  });

  assert.equal(json.user.userRating.vibe, 7);
  assert.equal(json.comments.items.length, 1, 'свой pending автор видит в треде');
  assert.equal(json.reviews.pagination.total, 1, 'свой pending автор видит');
});

test('пагинация трёх списков независима: commentLimit/reviewLimit/usersLimit', async () => {
  const film = await createFilm('Пагинация');
  const author = await createUser();
  const authorRating = await addRating(author, film);

  const commenters = [];
  for (let i = 0; i < 3; i += 1) {
    const user = await createUser();
    commenters.push(user);
    await addComment(user, film, `Комментарий ${i}`);
  }
  for (let i = 0; i < 3; i += 1) {
    const user = await createUser();
    const rating = await addRating(user, film);
    await addReview(user, film, rating, `Рецензия ${i}`);
  }

  const { status, json } = await call(
    `/api/films/${film._id}/page?commentLimit=1&commentPage=2` +
    '&reviewLimit=2&reviewPage=1&usersLimit=1&usersPage=1'
  );

  assert.equal(status, 200);
  assert.equal(json.comments.items.length, 1);
  assert.equal(json.comments.pagination.limit, 1);
  assert.equal(json.comments.pagination.total, 3);
  assert.equal(json.comments.pagination.pages, 3);
  assert.equal(json.comments.pagination.page, 2);

  assert.equal(json.reviews.items.length, 2);
  assert.equal(json.reviews.pagination.limit, 2);
  assert.equal(json.reviews.pagination.total, 3);

  // author + три рецензента — только у них есть оценки weight != 0.
  // Комментаторы оценок не ставили, поэтому в «Все оценки» не попадают.
  assert.equal(json.users.items.length, 1);
  assert.equal(json.users.pagination.limit, 1);
  assert.equal(json.users.pagination.total, 4);

  assert.ok(authorRating._id, 'оценка автора создана');
  assert.equal(commenters.length, 3);
});

test('приватность: скрытый профиль не попадает в users бандла', async () => {
  const film = await createFilm('Приватность');
  const open = await createUser();
  const hidden = await createUser({ privacy: { hideProfile: true } });

  await addRating(open, film);
  await addRating(hidden, film);

  const { json } = await call(`/api/films/${film._id}/page`);

  const nicknames = json.users.items.map(item => item.user.nickname);
  assert.deepEqual(nicknames, [open.nickname]);
  assert.equal(json.users.pagination.total, 1);
});

test('ids-батч: сохраняет порядок запроса', async () => {
  const a = await createFilm('Первый');
  const b = await createFilm('Второй');
  const c = await createFilm('Третий');

  const { status, json } = await call(
    `/api/films?ids=${c._id},${a._id},${b._id}`
  );

  assert.equal(status, 200);
  assert.deepEqual(json.films.map(film => film.title), ['Третий', 'Первый', 'Второй']);
  assert.equal(json.missing.length, 0);
  assert.ok('poster' in json.films[0], 'карточка отдаётся с полем постера, как каталог');
  assert.equal(json.films[0].title, 'Третий');
});

test('ids-батч: невалидные и отсутствующие id уходят в missing, не ломая порядок', async () => {
  const a = await createFilm('Есть');
  const ghost = new mongoose.Types.ObjectId();

  const { status, json } = await call(
    `/api/films?ids=${a._id},not-an-id,${ghost}`
  );

  assert.equal(status, 200);
  assert.deepEqual(json.films.map(film => film.title), ['Есть']);
  assert.deepEqual(json.missing, ['not-an-id', String(ghost)]);
});

test('ids-батч: больше 50 id — 400', async () => {
  const ids = Array.from({ length: 51 }, () => String(new mongoose.Types.ObjectId()));

  const { status, json } = await call(`/api/films?ids=${ids.join(',')}`);

  assert.equal(status, 400);
  assert.match(json.error.message, /50/);
});

test('ids-батч пустой параметр — 400', async () => {
  const { status } = await call('/api/films?ids=');
  assert.equal(status, 400);
});

test('ids-батч не перекрывает обычный каталог и старую карточку', async () => {
  const film = await createFilm('Каталог');

  const catalog = await call('/api/films?limit=5');
  assert.equal(catalog.status, 200);
  assert.ok(Array.isArray(catalog.json.films));

  const detail = await call(`/api/films/${film._id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.title, 'Каталог');
});

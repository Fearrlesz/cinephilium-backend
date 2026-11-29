// Списки и топы отдают только карточку фильма (FILM_FIELDS.card).
//
// Это не косметика: старый shapeFilmAggregates делал ...film, поэтому в каталог
// и топ попадали createdBy, description, actors, trailer, а с B-FILM попали бы
// credits/медиа. Проверяем контракт на уровне HTTP: список — белый список,
// страница фильма — отдельный белый список без createdBy.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'film-card-test-access';
process.env.JWT_REFRESH_SECRET = 'film-card-test-refresh';
process.env.TMDB_API_KEY = 'film-card-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'film-card-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { FILM_FIELDS } = require('../src/utils/filmFields');

let mongod;
let server;
let baseUrl;
let dbPath;
let filmId;

// Запрещённое в списке выводим из декларации, а не хардкодим: добавили в detail
// новое тяжёлое поле (credits/медиа) — оно автоматически попадает под запрет в
// каталоге, и тест не нужно править вручную. createdBy в detail не входит вовсе,
// поэтому перечислен отдельно.
const FORBIDDEN_IN_LIST = [
  'createdBy',
  ...FILM_FIELDS.detail.filter(field => !FILM_FIELDS.card.includes(field))
];

async function get(endpoint) {
  const response = await fetch(baseUrl + endpoint);
  const data = await response.json();
  return { status: response.status, data };
}

function assertCardOnly(film) {
  for (const field of FORBIDDEN_IN_LIST) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(film, field),
      false,
      `список не должен отдавать ${field}`
    );
  }
  // Позитивный список — тоже из декларации: если поле объявят в card и забудут
  // в shape-функции, тест упадёт здесь, а не после жалобы фронтенда.
  for (const field of FILM_FIELDS.card) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(film, field),
      true,
      `список должен отдавать ${field}`
    );
  }
  assert.equal(film.averageTechnical, null); // полных оценок нет
  assert.equal(film.averageRating, null);
  assert.equal(film.votesCount, 1);
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `film-card-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });
  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium');
  await mongoose.connect(process.env.MONGODB_URI);

  const app = require('../src/app');
  const Film = require('../src/models/Film');
  const Rating = require('../src/models/Rating');
  const User = require('../src/models/User');

  const owner = await User.create({ nickname: 'card-owner', password: 'hash' });

  const film = await Film.create({
    tmdbId: 12345,
    title: 'Карточка',
    year: 2020,
    posterPath: '/card.jpg',
    poster: 'https://legacy.example/card.jpg',
    description: 'Описание, которое нужно только странице фильма',
    genres: ['Drama'],
    director: 'Режиссёр',
    actors: ['Актёр'],
    trailer: 'https://youtube.example/trailer',
    createdBy: owner._id,
    likesCount: 3
  });
  filmId = String(film._id);

  await Rating.create({
    userId: owner._id,
    filmId: film._id,
    completeness: 'vibe',
    vibe: 8
  });

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  if (dbPath) fs.rmSync(dbPath, { recursive: true, force: true });
});

test('каталог отдаёт только карточку, без служебных и тяжёлых полей', async () => {
  const { status, data } = await get('/api/films?limit=10');
  assert.equal(status, 200);
  assert.equal(data.films.length, 1);
  assertCardOnly(data.films[0]);
  assert.equal(data.films[0].title, 'Карточка');
  assert.equal(data.films[0].likesCount, 3);
  assert.ok(data.films[0].posterUrl);
});

test('топ отдаёт только карточку', async () => {
  const { status, data } = await get('/api/films/top?sort=vibe&limit=5');
  assert.equal(status, 200);
  assert.equal(data.films.length, 1);
  assertCardOnly(data.films[0]);
});

test('sort=new не ломается: createdAt остаётся внутри пайплайна', async () => {
  const { status, data } = await get('/api/films?sort=new&limit=10');
  assert.equal(status, 200);
  assert.deepEqual(data.films.map(film => film.title), ['Карточка']);
});

test('GET /api/films/:id отдаёт белый список страницы, без createdBy', async () => {
  const { status, data } = await get(`/api/films/${filmId}`);
  assert.equal(status, 200);

  // createdBy — служебная ссылка автора импорта, клиенту не нужна.
  assert.equal(
    Object.prototype.hasOwnProperty.call(data, 'createdBy'),
    false,
    'страница не должна отдавать createdBy'
  );
  // __v и прочие поля документа тоже не должны просочиться через ...film.
  assert.equal(Object.prototype.hasOwnProperty.call(data, '__v'), false);

  for (const field of FILM_FIELDS.detail) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(data, field),
      true,
      `страница должна отдавать ${field}`
    );
  }

  assert.equal(data.description, 'Описание, которое нужно только странице фильма');
  assert.equal(data.director, 'Режиссёр');
  assert.deepEqual(data.actors, ['Актёр']);
  assert.equal(data.trailer, 'https://youtube.example/trailer');
  // Средние: null (нет полных оценок) на странице превращается в 0.
  assert.equal(data.averageTechnical, 0);
  assert.equal(data.averageRating, 0);
  assert.equal(data.averageCombined, 0);
  assert.equal(data.averageVibe, 8);
  assert.equal(data.fullCount, 0);
  assert.equal(data.vibesCount, 1);
});

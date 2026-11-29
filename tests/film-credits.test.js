// Интеграционные тесты B-FILM/1: credits, studios и media на странице фильма.
// Запуск: node --test tests/film-credits.test.js
// База — in-memory MongoDB, внешний mongod не нужен.
//
// Контракт, который держим: credits/studios/media объявлены в FILM_FIELDS.detail —
// значит страница фильма их отдаёт, а каталожная карточка (FILM_FIELDS.card) нет.
// Заодно проверяем, что старые director/actors не пострадали: фронт ещё читает их.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'credits-test-access';
process.env.JWT_REFRESH_SECRET = 'credits-test-refresh';
process.env.TMDB_API_KEY = 'credits-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'credits-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Person = require('../src/models/Person');
const Studio = require('../src/models/Studio');
const Film = require('../src/models/Film');

let mongod;
let server;
let baseUrl;
let dbPath;
let filmId;

async function get(endpoint) {
  const response = await fetch(baseUrl + endpoint);
  const data = await response.json();
  return { status: response.status, data };
}

// Фикстура создаётся в beforeEach, а не в before: тесты не должны зависеть от
// порядка выполнения, а коллекции между ними очищаются. Иначе очистка стирает
// ровно тот фильм, который тест собирается читать.
async function seedFilm() {
  const actor = await Person.create({
    tmdbId: 1,
    name: 'Киану Ривз',
    originalName: 'Keanu Reeves',
    profilePath: '/keanu.jpg',
    knownForDepartment: 'Acting'
  });

  const director = await Person.create({
    tmdbId: 2,
    name: 'Лана Вачовски',
    originalName: 'Lana Wachowski',
    profilePath: '/lana.jpg',
    knownForDepartment: 'Directing'
  });

  const studio = await Studio.create({
    tmdbId: 1,
    name: 'Warner Bros.',
    logoPath: '/wb.png',
    country: 'US'
  });

  const film = await Film.create({
    tmdbId: 603,
    title: 'The Matrix',
    year: 1999,
    posterPath: '/matrix.jpg',
    poster: 'https://legacy.example/matrix.jpg',
    description: 'Добро пожаловать в реальный мир',
    genres: ['Sci-Fi'],
    // Легаси-поля фронта: даже с credits они обязаны оставаться заполненными.
    director: 'Лана Вачовски',
    actors: ['Киану Ривз', 'Кэрри-Энн Мосс'],
    trailer: 'https://youtube.example/trailer',
    runtime: 136,
    originalTitle: 'The Matrix',
    originalLanguage: 'en',
    tagline: 'Добро пожаловать в реальный мир',
    releaseDate: new Date('1999-03-31'),
    credits: [
      {
        personId: actor._id,
        tmdbPersonId: 1,
        name: 'Киану Ривз',
        originalName: 'Keanu Reeves',
        character: 'Нео',
        order: 0,
        profilePath: '/keanu.jpg',
        creditType: 'cast'
      },
      {
        personId: director._id,
        tmdbPersonId: 2,
        name: 'Лана Вачовски',
        originalName: 'Lana Wachowski',
        job: 'Director',
        department: 'Directing',
        order: 1,
        profilePath: '/lana.jpg',
        creditType: 'crew'
      }
    ],
    studios: [
      {
        studioId: studio._id,
        tmdbId: 1,
        name: 'Warner Bros.',
        logoPath: '/wb.png',
        country: 'US'
      }
    ],
    media: {
      // 12 > лимита 10: проверяем, что setter обрезает ещё на записи.
      backdrops: Array.from({ length: 12 }, (_, i) => ({
        filePath: `/b${i}.jpg`,
        width: 1920,
        height: 1080,
        lang: 'ru'
      })),
      videos: [
        {
          key: 'abc',
          name: 'Трейлер',
          site: 'YouTube',
          type: 'Trailer',
          official: true,
          lang: 'ru',
          publishedAt: new Date('1999-01-01')
        }
      ]
    }
  });

  filmId = String(film._id);
}

before(async () => {
  // Каждый прогон — свежий dbPath: остатки предыдущего ломают auth-тесты и
  // уникальные индексы (см. AGENT_CONTEXT, раздел про тесты).
  dbPath = path.join(process.cwd(), '.mongo-test', `film-credits-${process.pid}-${Date.now()}`);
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
  await Promise.all([Person, Studio, Film].map(Model => Model.deleteMany({})));
  await seedFilm();
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* остановка уже могла случиться */ }
  }
  if (dbPath) {
    try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* Windows держит файлы */ }
  }
});

test('GET /api/films/:id отдаёт credits/studios/media и новые поля страницы', async () => {
  const { status, data } = await get(`/api/films/${filmId}`);
  assert.equal(status, 200);
  assert.equal(data.title, 'The Matrix');

  assert.ok(Array.isArray(data.credits), 'credits должен быть массивом');
  assert.equal(data.credits.length, 2);

  const cast = data.credits.find(credit => credit.creditType === 'cast');
  assert.ok(cast, 'в credits должен быть cast');
  assert.equal(cast.name, 'Киану Ривз');
  assert.equal(cast.character, 'Нео');
  assert.equal(cast.profilePath, '/keanu.jpg');
  assert.ok(cast.personId, 'personId должен доехать до клиента');

  const crew = data.credits.find(credit => credit.creditType === 'crew');
  assert.ok(crew, 'в credits должен быть crew');
  assert.equal(crew.job, 'Director');
  assert.equal(crew.department, 'Directing');

  assert.equal(data.studios.length, 1);
  assert.equal(data.studios[0].name, 'Warner Bros.');
  assert.ok(data.studios[0].studioId, 'studioId должен доехать до клиента');

  // Лимит 10 — инвариант схемы: в базе лежит не больше десяти кадров.
  assert.equal(data.media.backdrops.length, 10);
  assert.equal(data.media.backdrops[0].filePath, '/b0.jpg');
  assert.equal(data.media.videos[0].key, 'abc');

  assert.equal(data.runtime, 136);
  assert.equal(data.originalTitle, 'The Matrix');
  assert.equal(data.originalLanguage, 'en');
  assert.equal(data.tagline, 'Добро пожаловать в реальный мир');
  assert.equal(data.releaseDate.startsWith('1999-03-31'), true);
});

test('GET /api/films отдаёт карточку без credits/studios/media', async () => {
  const { status, data } = await get('/api/films?limit=10');
  assert.equal(status, 200);

  const film = data.films.find(item => String(item._id) === filmId);
  assert.ok(film, 'фильм должен быть в каталоге');

  // Тяжёлые поля страницы не должны просачиваться в список: каталог — это
  // $sort по тонкой проекции плюс карточка, а не документ целиком.
  for (const field of [
    'credits', 'studios', 'media', 'runtime', 'tagline',
    'releaseDate', 'originalTitle', 'originalLanguage',
    'director', 'actors'
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(film, field),
      false,
      `карточка не должна отдавать ${field}`
    );
  }

  for (const field of ['title', 'year', 'posterPath', 'genres', 'likesCount']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(film, field),
      true,
      `карточка должна отдавать ${field}`
    );
  }
});

test('GET /api/films/:id сохраняет director и actors для старого фронта', async () => {
  const { status, data } = await get(`/api/films/${filmId}`);
  assert.equal(status, 200);

  assert.equal(data.director, 'Лана Вачовски');
  assert.deepEqual(data.actors, ['Киану Ривз', 'Кэрри-Энн Мосс']);
});

test('схема Film: backdrops обрезаются до 10, creditType ограничен cast/crew', () => {
  // Валидация схемы не требует базы — проверяем её до любых запросов.
  const film = new Film({
    title: 'Без базы',
    media: {
      backdrops: Array.from({ length: 15 }, (_, i) => ({
        filePath: `/raw${i}.jpg`,
        width: 1920,
        height: 1080,
        lang: 'ru'
      }))
    }
  });

  assert.equal(film.media.backdrops.length, 10, 'setter обязан обрезать 15 до 10');
  assert.equal(film.media.backdrops[9].filePath, '/raw9.jpg');

  const creditType = Film.schema.path('credits').schema.path('creditType');
  assert.ok(creditType, 'у credits должен быть путь creditType');
  assert.deepEqual(creditType.enumValues, ['cast', 'crew']);
});

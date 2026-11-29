// Интеграционные тесты B-FILM/P4: страницы персоны и студии.
// Запуск: node --test tests/persons-studios.test.js
// База — in-memory MongoDB, внешний mongod не нужен.
//
// Контракт (зафиксирован фронтом):
//   GET /api/persons?q=&limit=   -> { items: [{ id, tmdbId, name, profilePath }] }
//   GET /api/persons/:id         -> { id, tmdbId, name, originalName, profilePath,
//                                     department, filmographyCount }
//   GET /api/persons/:id/films   -> { items: [карточки], pagination }
//   GET /api/studios/:id         -> { id, tmdbId, name, logoPath, country, filmsCount }
//   GET /api/studios/:id/films   -> { items: [карточки], pagination }
//
// :id — числовой tmdbId ИЛИ 24-символьный ObjectId. До P8 personId/studioId в
// credits/studios равны null, поэтому второй вариант проверяем на документах,
// где ссылка уже проставлена (как в film-credits.test.js).
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'directory-test-access';
process.env.JWT_REFRESH_SECRET = 'directory-test-refresh';
process.env.TMDB_API_KEY = 'directory-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'directory-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Film = require('../src/models/Film');

let mongod;
let server;
let baseUrl;
let dbPath;
let personObjectId;
let studioObjectId;

async function get(endpoint) {
  const response = await fetch(baseUrl + endpoint);
  const data = await response.json();
  return { status: response.status, data };
}

// Фикстура создаётся в beforeEach: тесты не должны зависеть от порядка
// выполнения, а коллекции между ними очищаются (см. film-credits.test.js).
async function seedFilms() {
  personObjectId = new mongoose.Types.ObjectId();
  studioObjectId = new mongoose.Types.ObjectId();

  const baseCredits = [
    {
      personId: personObjectId,
      tmdbPersonId: 2,
      name: 'Лана Вачовски',
      originalName: 'Lana Wachowski',
      job: 'Director',
      department: 'Directing',
      order: 0,
      profilePath: '/lana.jpg',
      creditType: 'crew'
    },
    {
      personId: personObjectId,
      tmdbPersonId: 2,
      name: 'Лана Вачовски',
      originalName: 'Lana Wachowski',
      job: 'Writer',
      department: 'Writing',
      order: 1,
      profilePath: '/lana.jpg',
      creditType: 'crew'
    },
    {
      personId: null,
      tmdbPersonId: 1,
      name: 'Киану Ривз',
      originalName: 'Keanu Reeves',
      character: 'Нео',
      order: 0,
      profilePath: '/keanu.jpg',
      creditType: 'cast'
    }
  ];

  const studios = [
    {
      studioId: studioObjectId,
      tmdbId: 174,
      name: 'Warner Bros. Pictures',
      logoPath: '/wb.png',
      country: 'US'
    }
  ];

  await Film.create([
    {
      tmdbId: 603,
      title: 'The Matrix',
      year: 1999,
      posterPath: '/matrix.jpg',
      poster: 'https://legacy.example/matrix.jpg',
      genres: ['Sci-Fi'],
      director: 'Лана Вачовски',
      actors: ['Киану Ривз'],
      credits: baseCredits,
      studios
    },
    {
      tmdbId: 604,
      title: 'The Matrix Reloaded',
      year: 2003,
      posterPath: '/reloaded.jpg',
      genres: ['Sci-Fi'],
      credits: baseCredits,
      studios
    },
    {
      tmdbId: 605,
      title: 'The Matrix Revolutions',
      year: 2003,
      posterPath: '/revolutions.jpg',
      genres: ['Sci-Fi'],
      credits: baseCredits,
      studios
    }
  ]);
}

before(async () => {
  // Свежий dbPath на каждый прогон: остатки предыдущего ломают уникальные
  // индексы и auth-тесты (AGENT_CONTEXT, раздел про тесты).
  dbPath = path.join(process.cwd(), '.mongo-test', `persons-studios-${process.pid}-${Date.now()}`);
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
  await Film.deleteMany({});
  await seedFilms();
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

test('GET /api/persons/:tmdbId отдаёт имя, отдел и число фильмов', async () => {
  const { status, data } = await get('/api/persons/2');

  assert.equal(status, 200);
  assert.equal(data.tmdbId, 2);
  assert.equal(data.name, 'Лана Вачовски');
  assert.equal(data.originalName, 'Lana Wachowski');
  assert.equal(data.profilePath, '/lana.jpg');
  assert.equal(data.department, 'Directing');
  assert.equal(data.filmographyCount, 3);
  // id — ссылка на справочник, если personId уже проставлен.
  assert.equal(data.id, String(personObjectId));
});

test('ObjectId и числовой tmdbId дают одну и ту же персону', async () => {
  const byTmdb = await get('/api/persons/2');
  const byObjectId = await get(`/api/persons/${personObjectId}`);

  assert.equal(byObjectId.status, 200);
  assert.equal(byObjectId.data.tmdbId, byTmdb.data.tmdbId);
  assert.equal(byObjectId.data.name, byTmdb.data.name);
  assert.equal(byObjectId.data.filmographyCount, byTmdb.data.filmographyCount);
});

test('GET /api/persons/:id/films отдаёт карточки каталога и пагинацию', async () => {
  const { status, data } = await get(`/api/persons/${personObjectId}/films?page=1&limit=2`);

  assert.equal(status, 200);
  assert.equal(data.items.length, 2);
  assert.deepEqual(data.pagination, { page: 1, limit: 2, total: 3, pages: 2 });

  // Порядок детерминирован: год по убыванию, _id добивает равные годы.
  assert.deepEqual(data.items.map(film => film.title), ['The Matrix Reloaded', 'The Matrix Revolutions']);

  const card = data.items[0];
  for (const field of ['_id', 'title', 'year', 'posterPath', 'genres', 'likesCount']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(card, field),
      true,
      `карточка должна отдавать ${field}`
    );
  }
  // Тяжёлые поля страницы в список не просачиваются.
  for (const field of ['credits', 'studios', 'media', 'director', 'actors']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(card, field),
      false,
      `карточка не должна отдавать ${field}`
    );
  }
  // posterUrl добавляется отдельно от posterPath: фронт ждёт оба.
  assert.ok(card.posterUrl, 'карточка должна содержать posterUrl');
});

test('страница 2 фильмографии не дублирует страницу 1', async () => {
  const first = await get(`/api/persons/${personObjectId}/films?page=1&limit=2`);
  const second = await get(`/api/persons/${personObjectId}/films?page=2&limit=2`);

  assert.equal(second.status, 200);
  assert.equal(second.data.items.length, 1);
  assert.equal(second.data.items[0].title, 'The Matrix');
});

test('limit больше 100 зажимается, а не превращается в 500', async () => {
  const { status, data } = await get(`/api/persons/${personObjectId}/films?limit=100000`);

  assert.equal(status, 200);
  assert.equal(data.pagination.limit, 100);
});

test('неизвестная персона — 404 PERSON_NOT_FOUND, а не пустой список', async () => {
  const { status, data } = await get('/api/persons/999999');

  assert.equal(status, 404);
  assert.equal(data.error.code, 'PERSON_NOT_FOUND');
});

test('нечисловой :id — 404, а не CastError/500', async () => {
  const { status, data } = await get('/api/persons/not-an-id');

  assert.equal(status, 404);
  assert.equal(data.error.code, 'PERSON_NOT_FOUND');
});

test('персона без filmographyCount (нет фильмов) на /films даёт 404', async () => {
  // Валидный ObjectId, которого нет ни в одном credit: 404 честнее пустого списка.
  const { status, data } = await get(`/api/persons/${new mongoose.Types.ObjectId()}/films`);

  assert.equal(status, 404);
  assert.equal(data.error.code, 'PERSON_NOT_FOUND');
});

test('персона без personId: id падает на tmdbId (до P8 это норма)', async () => {
  await Film.updateMany({}, { $set: { 'credits.$[].personId': null } });

  const { status, data } = await get('/api/persons/2');

  assert.equal(status, 200);
  assert.equal(data.id, '2');
});

test('поиск персон: имя находит, пустой и массивный q не роняют роут', async () => {
  const found = await get('/api/persons?q=%D0%9A%D0%B8%D0%B0%D0%BD%D1%83');
  assert.equal(found.status, 200);
  assert.equal(found.data.items.length, 1);
  assert.equal(found.data.items[0].name, 'Киану Ривз');
  assert.equal(found.data.items[0].tmdbId, 1);

  const empty = await get('/api/persons');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.items, []);

  // ?q[]=a приходит массивом: typeof-проверка обязана вернуть пусто, а не 500.
  const arrayQuery = await get('/api/persons?q[]=a');
  assert.equal(arrayQuery.status, 200);
  assert.deepEqual(arrayQuery.data.items, []);
});

test('поиск персон: regex-спецсимвол экранирован', async () => {
  const { status, data } = await get('/api/persons?q=%28');

  assert.equal(status, 200);
  assert.deepEqual(data.items, []);
});

test('поиск персон: limit зажимается сверху двадцатью', async () => {
  const { status, data } = await get('/api/persons?q=%D0%9B%D0%B0%D0%BD%D0%B0&limit=999');

  assert.equal(status, 200);
  assert.ok(data.items.length <= 20);
});

test('GET /api/studios/:tmdbId отдаёт студию и filmsCount', async () => {
  const { status, data } = await get('/api/studios/174');

  assert.equal(status, 200);
  assert.equal(data.tmdbId, 174);
  assert.equal(data.name, 'Warner Bros. Pictures');
  assert.equal(data.logoPath, '/wb.png');
  assert.equal(data.country, 'US');
  assert.equal(data.filmsCount, 3);
  assert.equal(data.id, String(studioObjectId));
});

test('студия: ObjectId и tmdbId эквивалентны', async () => {
  const byTmdb = await get('/api/studios/174');
  const byObjectId = await get(`/api/studios/${studioObjectId}`);

  assert.equal(byObjectId.status, 200);
  assert.equal(byObjectId.data.name, byTmdb.data.name);
  assert.equal(byObjectId.data.filmsCount, byTmdb.data.filmsCount);
});

test('GET /api/studios/:id/films отдаёт карточки и пагинацию', async () => {
  const { status, data } = await get(`/api/studios/${studioObjectId}/films`);

  assert.equal(status, 200);
  assert.equal(data.items.length, 3);
  assert.deepEqual(data.pagination, { page: 1, limit: 20, total: 3, pages: 1 });
  assert.equal(data.items[0].title, 'The Matrix Reloaded');
});

test('неизвестная студия — 404 STUDIO_NOT_FOUND', async () => {
  const unknown = await get('/api/studios/999999');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error.code, 'STUDIO_NOT_FOUND');

  const noFilms = await get(`/api/studios/${new mongoose.Types.ObjectId()}/films`);
  assert.equal(noFilms.status, 404);
  assert.equal(noFilms.data.error.code, 'STUDIO_NOT_FOUND');
});

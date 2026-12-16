// Интеграционные тесты единого поиска (GET /api/search, /api/search/suggest).
//
// Покрывают: exact → prefix → substring, опечатки (1 правка), раскладку
// QWERTY/ЙЦУКЕН, транслит, фильмы по человеку из credits, лимиты, пустой q,
// отсутствие внутренних полей и бюджет времени на 1k фильмов.
// База — in-memory MongoDB, внешний mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'search-test-access';
process.env.JWT_REFRESH_SECRET = 'search-test-refresh';
process.env.TMDB_API_KEY = 'search-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'search-test-admin';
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
const Person = require('../src/models/Person');
const Studio = require('../src/models/Studio');
const { clearSuggestCache, clearSearchCache } = require('../src/services/search');
const {
  toRussianLayout,
  toLatinLayout,
  transliterateLatinToCyrillic,
  queryVariants,
  boundedDamerauDistance
} = require('../src/utils/searchText');

let mongod;
let server;
let baseUrl;
let dbPath;

let personNolan;
let personLana;

async function get(endpoint) {
  const response = await fetch(baseUrl + endpoint);
  const data = await response.json();
  return { status: response.status, data };
}

async function seed() {
  personNolan = await Person.create({
    tmdbId: 3,
    name: 'Кристофер Нолан',
    originalName: 'Christopher Nolan',
    profilePath: '/nolan.jpg',
    knownForDepartment: 'Directing'
  });

  personLana = await Person.create({
    tmdbId: 2,
    name: 'Лана Вачовски',
    originalName: 'Lana Wachowski',
    profilePath: '/lana.jpg',
    knownForDepartment: 'Directing'
  });

  await Film.create([
    {
      tmdbId: 603,
      title: 'Матрица',
      originalTitle: 'The Matrix',
      year: 1999,
      posterPath: '/matrix.jpg',
      genres: ['Фантастика'],
      stats: { averageCombined: 8.6, votesCount: 100 },
      credits: [
        { personId: personLana._id, tmdbPersonId: 2, name: 'Лана Вачовски', job: 'Director', department: 'Directing', creditType: 'crew' },
        { personId: null, tmdbPersonId: 1, name: 'Киану Ривз', creditType: 'cast', character: 'Нео', order: 0 }
      ],
      studios: [{ tmdbId: 174, name: 'Warner Bros. Pictures', logoPath: '/wb.png', country: 'US' }]
    },
    {
      tmdbId: 604,
      title: 'Матрица: Революция',
      originalTitle: 'The Matrix Revolutions',
      year: 2003,
      posterPath: '/matrix3.jpg',
      stats: { averageCombined: 7.2, votesCount: 40 },
      credits: [{ personId: personLana._id, tmdbPersonId: 2, name: 'Лана Вачовски', job: 'Director', creditType: 'crew' }]
    },
    {
      tmdbId: 27205,
      title: 'Начало',
      originalTitle: 'Inception',
      year: 2010,
      posterPath: '/inception.jpg',
      stats: { averageCombined: 8.9, votesCount: 80 },
      credits: [{ personId: personNolan._id, tmdbPersonId: 3, name: 'Кристофер Нолан', job: 'Director', department: 'Directing', creditType: 'crew' }]
    },
    {
      tmdbId: 157336,
      title: 'Интерстеллар',
      originalTitle: 'Interstellar',
      year: 2014,
      posterPath: '/interstellar.jpg',
      stats: { averageCombined: 9.1, votesCount: 120 },
      credits: [{ personId: personNolan._id, tmdbPersonId: 3, name: 'Кристофер Нолан', job: 'Director', department: 'Directing', creditType: 'crew' }]
    },
    {
      tmdbId: 700001,
      title: 'Привет, мир',
      originalTitle: 'Hello World',
      year: 2020,
      stats: { averageCombined: 6.1, votesCount: 1 }
    },
    {
      tmdbId: 700002,
      title: 'Для тебя',
      originalTitle: 'For You',
      year: 2021,
      stats: { averageCombined: 5.5, votesCount: 2 }
    },
    {
      tmdbId: 700003,
      title: 'Сталкер',
      originalTitle: 'Stalker',
      year: 1979,
      stats: { averageCombined: 9.4, votesCount: 60 },
      studios: [{ tmdbId: 777, name: 'Мосфильм', logoPath: '/mosfilm.png', country: 'SU' }]
    }
  ]);

  await Studio.create([
    { tmdbId: 174, name: 'Warner Bros. Pictures', logoPath: '/wb.png', country: 'US' },
    { tmdbId: 777, name: 'Мосфильм', logoPath: '/mosfilm.png', country: 'SU' }
  ]);
}

function titlesOf(data) {
  return data.films.map(film => film.title);
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `search-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-search');
  await mongoose.connect(process.env.MONGODB_URI);

  // Префиксные выборки должны реально идти по индексу: на 1k документов без
  // индекса тест бюджета ловил бы COLLSCAN, а не поведение эндпоинта.
  await Film.createIndexes();
  await Person.createIndexes();
  await Studio.createIndexes();

  const app = require('../src/app');
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  clearSuggestCache();
  clearSearchCache();
  await Promise.all([
    Film.deleteMany({}),
    Person.deleteMany({}),
    Studio.deleteMany({})
  ]);
  await seed();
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

test('exact раньше prefix: «Матрица» стоит первой, продолжение — следом', async () => {
  const { status, data } = await get('/api/search?q=%D0%9C%D0%B0%D1%82%D1%80%D0%B8%D1%86%D0%B0');

  assert.equal(status, 200);
  assert.equal(titlesOf(data)[0], 'Матрица');
  assert.ok(titlesOf(data).includes('Матрица: Революция'));
});

test('substring находит «Матрица» по «атрица» и по перестановке букв', async () => {
  const bySubstring = await get('/api/search?q=%D0%B0%D1%82%D1%80%D0%B8%D1%86%D0%B0');
  assert.equal(bySubstring.status, 200);
  assert.ok(titlesOf(bySubstring.data).includes('Матрица'));

  const byTransposition = await get('/api/search?q=%D0%BC%D1%82%D0%B0%D1%80%D0%B8%D1%86%D0%B0');
  assert.ok(
    titlesOf(byTransposition.data).includes('Матрица'),
    'перестановка соседних букв должна считаться одной правкой'
  );
});

test('оригинальное название фильма тоже участвует в поиске', async () => {
  const { data } = await get('/api/search?q=The%20Matrix');
  assert.ok(titlesOf(data).includes('Матрица'));
});

test('«нолан» и «nolan» находят и человека, и его фильмы', async () => {
  for (const query of ['%D0%BD%D0%BE%D0%BB%D0%B0%D0%BD', 'nolan']) {
    const { status, data } = await get(`/api/search?q=${query}`);

    assert.equal(status, 200);
    assert.ok(
      data.persons.some(person => person.name === 'Кристофер Нолан'),
      `запрос ${query} не нашёл человека`
    );
    assert.ok(titlesOf(data).includes('Начало'), `запрос ${query} не нашёл «Начало»`);
    assert.ok(titlesOf(data).includes('Интерстеллар'), `запрос ${query} не нашёл «Интерстеллар»`);
  }

  // Внутри tier «фильмы человека» порядок по популярности.
  const { data } = await get('/api/search?q=%D0%BD%D0%BE%D0%BB%D0%B0%D0%BD');
  const nolanFilms = titlesOf(data).filter(title => ['Начало', 'Интерстеллар'].includes(title));
  assert.deepEqual(nolanFilms, ['Интерстеллар', 'Начало']);
});

test('фильтры /api/films работают в /api/search: жанр, годы, оценки', async () => {
  const byGenre = await get(`/api/search?q=${encodeURIComponent('матрица')}&genre=${encodeURIComponent('Фантастика')}`);
  assert.equal(byGenre.status, 200);
  assert.deepEqual(titlesOf(byGenre.data), ['Матрица']);

  const byYear = await get(`/api/search?q=${encodeURIComponent('нолан')}&yearFrom=2012`);
  assert.equal(byYear.status, 200);
  assert.deepEqual(titlesOf(byYear.data), ['Интерстеллар']);

  const oneVote = await get(`/api/search?q=${encodeURIComponent('привет')}&rated=1`);
  assert.ok(titlesOf(oneVote.data).includes('Привет, мир'));
  const manyVotes = await get(`/api/search?q=${encodeURIComponent('привет')}&rated=2`);
  assert.equal(titlesOf(manyVotes.data).includes('Привет, мир'), false);
});

test('опечатка в имени («ноolan») всё равно находит Нолана', async () => {
  const { data } = await get('/api/search?q=%D0%BD%D0%BEolan');

  assert.ok(
    data.persons.some(person => person.name === 'Кристофер Нолан'),
    'нечёткий поиск не нашёл человека'
  );
  assert.ok(titlesOf(data).includes('Начало'));
  assert.ok(titlesOf(data).includes('Интерстеллар'));
  assert.ok(data.total > 0);
});

test('раскладка и транслит: ghbdtn→привет, lkz/dlya→для', async () => {
  // Чистые функции: раскладка обратима, транслит даёт русскую строку.
  assert.equal(toRussianLayout('ghbdtn'), 'привет');
  assert.equal(toLatinLayout('привет'), 'ghbdtn');
  assert.equal(transliterateLatinToCyrillic('dlya'), 'для');
  assert.equal(toRussianLayout('lkz'), 'для');
  assert.ok(queryVariants('ноolan').includes('ноолан'));

  const layout = await get('/api/search?q=ghbdtn');
  assert.ok(titlesOf(layout.data).includes('Привет, мир'), 'ghbdtn должен найти «Привет, мир»');

  for (const query of ['lkz', 'dlya']) {
    const { data } = await get(`/api/search?q=${query}`);
    assert.ok(titlesOf(data).includes('Для тебя'), `${query} должен найти «Для тебя»`);
  }
});

test('студии ищутся по имени, с fallback на снимок в Film.studios', async () => {
  const { status, data } = await get('/api/search?q=warner');
  assert.equal(status, 200);
  assert.ok(data.studios.some(studio => studio.name === 'Warner Bros. Pictures'));

  // Удаляем справочник: имя обязано найтись в Film.studios.
  await Studio.deleteMany({});
  const fallback = await get('/api/search?q=%D0%9C%D0%BE%D1%81%D1%84%D0%B8%D0%BB%D1%8C%D0%BC');
  assert.ok(fallback.data.studios.some(studio => studio.name === 'Мосфильм'));
});

test('лимиты ограничивают секции, пустой q — 400', async () => {
  const limited = await get('/api/search?q=%D0%9C%D0%B0%D1%82%D1%80&limit=1');
  assert.equal(limited.status, 200);
  assert.equal(limited.data.films.length, 1);
  assert.ok(limited.data.persons.length <= 1);
  assert.ok(limited.data.studios.length <= 1);

  const clamped = await get('/api/search?q=%D0%B0&limit=999');
  assert.ok(clamped.data.films.length <= 20);

  for (const endpoint of ['/api/search', '/api/search?q=', '/api/search?q=%20%20']) {
    const empty = await get(endpoint);
    assert.equal(empty.status, 400, `${endpoint} должен вернуть 400`);
  }

  const emptySuggest = await get('/api/search/suggest');
  assert.equal(emptySuggest.status, 400);
});

test('total и took согласованы с секциями', async () => {
  const { data } = await get('/api/search?q=%D0%BD%D0%BE%D0%BB%D0%B0%D0%BD');

  assert.equal(data.total, data.films.length + data.persons.length + data.studios.length);
  assert.equal(typeof data.took, 'number');
  assert.ok(data.took >= 0);
  assert.ok(data.took < 1000, 'took измеряется в миллисекундах');
});

test('в выдаче нет внутренних полей и пользовательских данных', async () => {
  const { data } = await get('/api/search?q=%D0%9C%D0%B0%D1%82%D1%80%D0%B8%D1%86%D0%B0');

  assert.deepEqual(
    Object.keys(data.films[0]).sort(),
    ['_id', 'averageCombined', 'poster', 'posterPath', 'posterUrl', 'title', 'year'].sort()
  );
  for (const forbidden of ['titleLower', 'originalTitleLower', 'stats', 'credits', 'createdBy']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(data.films[0], forbidden),
      false,
      `поле ${forbidden} не должно уходить наружу`
    );
  }

  const personResponse = await get('/api/search?q=%D0%BD%D0%BE%D0%BB%D0%B0%D0%BD');
  const person = personResponse.data.persons[0];
  assert.deepEqual(
    Object.keys(person).sort(),
    ['department', 'id', 'name', 'originalName', 'profilePath', 'tmdbId'].sort()
  );

  const studioResponse = await get('/api/search?q=warner');
  const studio = studioResponse.data.studios[0];
  assert.deepEqual(
    Object.keys(studio).sort(),
    ['country', 'id', 'logoPath', 'name', 'tmdbId'].sort()
  );

  // У поиска нет источника «пользователи», поэтому скрытые профили (User.hideProfile)
  // не могут попасть в ответ по построению: в нём нет ни одного поля User.
  const serialized = JSON.stringify([data, personResponse.data, studioResponse.data]);
  for (const userField of ['hideProfile', 'hideFromFeed', 'nickname', 'email']) {
    assert.equal(serialized.includes(userField), false, `ответ содержит ${userField}`);
  }
});

test('suggest: до шести подсказок, фильмы и люди, ответ кэшируется', async () => {
  const first = await get('/api/search/suggest?q=%D0%BD%D0%BE%D0%BB');
  assert.equal(first.status, 200);
  assert.ok(first.data.items.length > 0 && first.data.items.length <= 6);
  assert.ok(first.data.items.some(item => item.type === 'person' && item.label === 'Кристофер Нолан'));

  const typed = new Set(first.data.items.map(item => item.type));
  assert.ok(typed.has('film') || typed.has('person'));

  // Второй вызов идёт из кэша: результат тот же объект по смыслу, took не растёт.
  const second = await get('/api/search/suggest?q=%D0%BD%D0%BE%D0%BB');
  assert.deepEqual(second.data.items, first.data.items);
  assert.ok(second.data.took <= Math.max(first.data.took, 150));
});

test('производительность: p95 /api/search < 200 мс, suggest < 150 мс на 1k фильмов', async () => {
  const bulk = Array.from({ length: 1000 }, (_, index) => ({
    tmdbId: 800000 + index,
    title: index % 10 === 0 ? `Звёздный путь ${index}` : `Массовый фильм ${index}`,
    originalTitle: `Mass Film ${index}`,
    year: 1950 + (index % 70),
    stats: { averageCombined: 5 + (index % 5), votesCount: index },
    credits: index % 10 === 0
      ? [{ personId: personNolan._id, tmdbPersonId: 3, name: 'Кристофер Нолан', job: 'Director', creditType: 'crew' }]
      : []
  }));

  await Film.insertMany(bulk);

  // Прогрев: первый запрос платит за соединение/планы, в p95 он не входит.
  await get('/api/search?q=%D0%97%D0%B2%D0%B5%D0%B7%D0%B4');
  await get('/api/search/suggest?q=%D0%97%D0%B2%D0%B5%D0%B7%D0%B4');

  const measure = async endpoint => {
    const times = [];
    for (let i = 0; i < 7; i += 1) {
      const startedAt = process.hrtime.bigint();
      await get(endpoint);
      times.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
    }
    times.sort((a, b) => a - b);
    return times[Math.ceil(times.length * 0.95) - 1];
  };

  const searchP95 = await measure('/api/search?q=%D0%97%D0%B2%D0%B5%D0%B7%D0%B4&limit=8');
  const suggestP95 = await measure('/api/search/suggest?q=%D0%97%D0%B2%D0%B5%D0%B7%D0%B4');

  assert.ok(searchP95 < 200, `p95 /api/search = ${searchP95.toFixed(1)} мс`);
  assert.ok(suggestP95 < 150, `p95 /api/search/suggest = ${suggestP95.toFixed(1)} мс`);
});

test('Levenshtein/Damerau ограничен одной правкой', () => {
  assert.equal(boundedDamerauDistance('нолан', 'нолан'), 0);
  assert.equal(boundedDamerauDistance('нолан', 'ноолан'), 1);
  assert.equal(boundedDamerauDistance('нолан', 'ноланн'), 1);
  assert.equal(boundedDamerauDistance('нолан', 'нлоан'), 1);
  assert.ok(boundedDamerauDistance('нолан', 'нноланн') > 1);
});
// Порционное пополнение каталога lite-карточками TMDB.
// Запуск: node --test tests/catalog-import.test.js
//
// TMDB подменяется через global.fetch, база — in-memory MongoDB. Проверяем
// dry-run/apply, лимит и курсор nextPage, lite-поля, сохранность full-карточек
// и manualFields, идемпотентность и отсутствие побочных points/events.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.TMDB_READ_TOKEN = 'catalog-import-test-read-token';
process.env.TMDB_API_KEY = '';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const Film = require('../src/models/Film');
const User = require('../src/models/User');
const Action = require('../src/models/Action');
const Event = require('../src/models/Event');
const {
  mapCatalogLiteItem,
  fetchDiscoverCatalogPage
} = require('../src/services/tmdb/filmPayload');
const { importCatalogFilms } = require('../src/services/tmdb/catalogImport');

let mongod;
let dbPath;
const originalFetch = global.fetch;
const silentLogger = { log() {}, error() {} };

const GENRES = [
  { id: 28, name: 'Боевик' },
  { id: 878, name: 'Фантастика' }
];

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body
  };
}

function discoverItem(id, overrides = {}) {
  return {
    id,
    title: `Фильм ${id}`,
    original_title: `Movie ${id}`,
    overview: `Описание фильма ${id}`,
    release_date: '2024-05-01',
    poster_path: `/poster-${id}.jpg`,
    genre_ids: [28, 878],
    adult: false,
    video: false,
    popularity: id + 0.5,
    vote_average: 7.2,
    vote_count: 100 + id,
    original_language: 'en',
    ...overrides
  };
}

function makePage(startId, count = 20) {
  return Array.from({ length: count }, (_, index) => discoverItem(startId + index));
}

function installCatalogMock({ pages = {}, genres = GENRES } = {}) {
  const calls = [];
  const totalPages = Math.max(1, ...Object.keys(pages).map(Number));
  global.fetch = async url => {
    const href = String(url);
    calls.push(href);
    const parsed = new URL(href);

    if (parsed.pathname.endsWith('/genre/movie/list')) {
      return jsonResponse({ genres });
    }
    if (parsed.pathname.endsWith('/discover/movie')) {
      const page = Number(parsed.searchParams.get('page') || 1);
      return jsonResponse({
        page,
        total_pages: totalPages,
        total_results: totalPages * 20,
        results: pages[page] || []
      });
    }
    throw new Error(`unexpected TMDB request: ${href}`);
  };
  return calls;
}

before(async () => {
  dbPath = path.join(
    process.cwd(),
    '.mongo-test',
    `catalog-import-${process.pid}-${Date.now()}`
  );
  fs.mkdirSync(dbPath, { recursive: true });
  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-catalog-import');
  await mongoose.connect(process.env.MONGODB_URI);
  await Film.init();
});

beforeEach(async () => {
  await Promise.all([Film, User, Action, Event].map(Model => Model.deleteMany({})));
});

after(async () => {
  global.fetch = originalFetch;
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда занят */ }
  }
  if (dbPath) {
    try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('mapCatalogLiteItem берёт только lite-поля discover и переводит жанры', () => {
  const genreMap = { 28: 'Боевик', 878: 'Фантастика' };
  const mapped = mapCatalogLiteItem(
    discoverItem(550, {
      overview: 'x'.repeat(1500),
      genre_ids: [28, 878, 28, 999]
    }),
    genreMap
  );

  assert.equal(mapped.tmdbId, 550);
  assert.equal(mapped.title, 'Фильм 550');
  assert.equal(mapped.originalTitle, 'Movie 550');
  assert.equal(mapped.year, 2024);
  assert.equal(mapped.posterPath, '/poster-550.jpg');
  assert.equal(mapped.description.length, 1000);
  assert.deepEqual(mapped.genres, ['Боевик', 'Фантастика']);
  assert.deepEqual(mapped.actors, []);
  assert.deepEqual(mapped.credits, []);
  assert.deepEqual(mapped.studios, []);
  assert.deepEqual(mapped.media, { backdrops: [] });
  assert.equal(mapped.director, '');
  assert.equal(mapped.runtime, null);
  assert.equal(mapped.tmdbPopularity, 550.5);
  assert.equal(mapped.tmdbVoteAverage, 7.2);
  assert.equal(mapped.tmdbVoteCount, 650);
  assert.ok(mapped.releaseDate instanceof Date);

  assert.equal(mapCatalogLiteItem(discoverItem(551, { adult: true }), genreMap), null);
  assert.equal(mapCatalogLiteItem(discoverItem(552, { video: true }), genreMap), null);
  assert.equal(mapCatalogLiteItem(discoverItem(553, { title: '', original_title: '' }), genreMap), null);
});

test('fetchDiscoverCatalogPage запрашивает discover с ожидаемыми параметрами и без append_to_response', async () => {
  const calls = installCatalogMock({ pages: { 1: [discoverItem(700)] } });
  try {
    const page = await fetchDiscoverCatalogPage({
      page: 1,
      language: 'ru-RU',
      minVoteCount: 20,
      genreMap: { 28: 'Боевик', 878: 'Фантастика' }
    });
    assert.equal(page.items.length, 1);
    assert.equal(calls.length, 1);
    const parsed = new URL(calls[0]);
    assert.equal(parsed.pathname, '/3/discover/movie');
    assert.equal(parsed.searchParams.get('sort_by'), 'popularity.desc');
    assert.equal(parsed.searchParams.get('include_adult'), 'false');
    assert.equal(parsed.searchParams.get('include_video'), 'false');
    assert.equal(parsed.searchParams.get('vote_count.gte'), '20');
    assert.equal(parsed.searchParams.get('language'), 'ru-RU');
    assert.equal(parsed.searchParams.has('append_to_response'), false);
  } finally {
    global.fetch = originalFetch;
  }
});

test('dry-run считает новые карточки, соблюдает limit и ничего не пишет', async () => {
  const calls = installCatalogMock({ pages: { 1: makePage(1001) } });
  try {
    const result = await importCatalogFilms({
      dryRun: true,
      limit: 5,
      startPage: 1,
      pageDelayMs: 0,
      logger: silentLogger
    });

    assert.equal(result.dryRun, true);
    assert.equal(result.pagesFetched, 1);
    assert.equal(result.scanned, 20);
    assert.equal(result.planned, 5);
    assert.equal(result.created, 0);
    assert.equal(result.updated, 0);
    assert.equal(result.nextPage, 1);
    assert.equal(await Film.countDocuments({}), 0);
    assert.equal(calls.length, 2, 'один запрос жанров и одна страница discover');
    assert.ok(calls.every(href => {
      const parsed = new URL(href);
      return parsed.pathname.endsWith('/genre/movie/list')
        || parsed.pathname.endsWith('/discover/movie');
    }));
  } finally {
    global.fetch = originalFetch;
  }
});

test('apply создаёт lite-карточки с TMDB-метриками и без points/events', async () => {
  const calls = installCatalogMock({ pages: { 1: makePage(1001) } });
  try {
    const result = await importCatalogFilms({
      dryRun: false,
      limit: 20,
      startPage: 1,
      pageDelayMs: 0,
      logger: silentLogger
    });

    assert.equal(result.created, 20);
    assert.equal(result.planned, 20);
    assert.equal(result.updated, 0);
    assert.equal(result.pagesFetched, 1);
    assert.equal(result.nextPage, 2);

    const film = await Film.findOne({ tmdbId: 1001 })
      .select('+titleLower +originalTitleLower')
      .lean();
    assert.ok(film);
    assert.equal(film.title, 'Фильм 1001');
    assert.equal(film.titleLower, 'фильм 1001');
    assert.equal(film.originalTitle, 'Movie 1001');
    assert.equal(film.year, 2024);
    assert.equal(film.posterPath, '/poster-1001.jpg');
    assert.equal(film.poster, '');
    assert.equal(film.description, 'Описание фильма 1001');
    assert.deepEqual(film.genres, ['Боевик', 'Фантастика']);
    assert.equal(film.detailLevel, 'lite');
    assert.equal(film.enrichedAt, null);
    assert.equal(film.createdBy, null);
    assert.ok(film.createdAt instanceof Date);
    assert.equal(film.tmdbPopularity, 1001.5);
    assert.equal(film.tmdbVoteAverage, 7.2);
    assert.equal(film.tmdbVoteCount, 1101);
    assert.deepEqual(film.credits, []);
    assert.deepEqual(film.studios, []);
    assert.equal(film.likesCount, 0);
    assert.deepEqual(film.manualFields, []);

    assert.equal(await User.countDocuments({}), 0);
    assert.equal(await Action.countDocuments({}), 0);
    assert.equal(await Event.countDocuments({}), 0);

    for (const href of calls) {
      assert.equal(href.includes('append_to_response'), false);
      const pathname = new URL(href).pathname;
      assert.equal(/\/movie\/\d+$/.test(pathname), false, 'полная карточка не запрашивается');
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test('full-карточка не трогается, lite с manualFields обновляется только в безопасных полях', async () => {
  const ownerId = new mongoose.Types.ObjectId();
  const fullCreatedAt = new Date('2024-02-01T00:00:00.000Z');
  const liteCreatedAt = new Date('2024-03-01T00:00:00.000Z');

  await Film.collection.insertOne({
    tmdbId: 101,
    title: 'Полная карточка',
    titleLower: 'полная карточка',
    originalTitle: 'Full Original',
    originalTitleLower: 'full original',
    year: 1999,
    posterPath: '/full-poster.jpg',
    poster: 'legacy-full.jpg',
    description: 'Полное описание',
    genres: ['Драма'],
    director: 'Режиссёр',
    actors: ['Актёр'],
    trailer: 'https://www.youtube.com/embed/abc',
    runtime: 120,
    originalLanguage: 'ru',
    tagline: 'Слоган',
    releaseDate: new Date('1999-01-01T00:00:00.000Z'),
    credits: [{ tmdbPersonId: 5, name: 'Актёр', creditType: 'cast' }],
    studios: [{ tmdbId: 7, name: 'Студия' }],
    media: {
      backdrops: [{ filePath: '/full-backdrop.jpg', width: 1920, height: 1080 }],
      videos: []
    },
    detailLevel: 'full',
    enrichedAt: new Date('2025-01-01T00:00:00.000Z'),
    manualFields: ['title'],
    likesCount: 5,
    stats: { votesCount: 4, vibesCount: 2, fullCount: 4 },
    tmdbPopularity: 1,
    createdAt: fullCreatedAt,
    createdBy: ownerId
  });
  await Film.collection.insertOne({
    tmdbId: 102,
    title: 'Ручное название',
    titleLower: 'ручное название',
    originalTitle: 'Manual Original',
    originalTitleLower: 'manual original',
    year: 2001,
    posterPath: '/old-102.jpg',
    poster: 'legacy-102.jpg',
    description: 'Ручное описание',
    genres: ['Старый жанр'],
    detailLevel: 'lite',
    enrichedAt: null,
    manualFields: ['title', 'description'],
    likesCount: 3,
    tmdbPopularity: 1,
    createdAt: liteCreatedAt,
    createdBy: ownerId
  });

  const fullBefore = await Film.collection.findOne({ tmdbId: 101 });
  const liteBefore = await Film.collection.findOne({ tmdbId: 102 });

  installCatalogMock({
    pages: {
      1: [
        discoverItem(101, { title: 'Новое из TMDB', overview: 'Новое описание' }),
        discoverItem(102, { title: 'Новое из TMDB', overview: 'Новое описание' }),
        discoverItem(103)
      ]
    }
  });

  let result;
  try {
    result = await importCatalogFilms({
      dryRun: false,
      limit: 10,
      startPage: 1,
      pageDelayMs: 0,
      logger: silentLogger
    });
  } finally {
    global.fetch = originalFetch;
  }

  assert.equal(result.skippedFull, 1);
  assert.equal(result.plannedUpdates, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.planned, 1);
  assert.equal(result.created, 1);

  const fullAfter = await Film.collection.findOne({ tmdbId: 101 });
  assert.deepEqual(fullAfter, fullBefore, 'full-карточка должна остаться байт-в-байт');

  const liteAfter = await Film.collection.findOne({ tmdbId: 102 });
  assert.equal(liteAfter.title, 'Ручное название');
  assert.equal(liteAfter.description, 'Ручное описание');
  assert.deepEqual(liteAfter.manualFields, ['title', 'description']);
  assert.equal(liteAfter.posterPath, '/poster-102.jpg');
  assert.deepEqual(liteAfter.genres, ['Боевик', 'Фантастика']);
  assert.equal(liteAfter.tmdbPopularity, 102.5);
  assert.equal(liteAfter.tmdbVoteCount, 202);
  assert.equal(liteAfter.poster, 'legacy-102.jpg');
  assert.equal(liteAfter.likesCount, 3);
  assert.equal(liteAfter.createdAt.getTime(), liteBefore.createdAt.getTime());
  assert.equal(String(liteAfter.createdBy), String(ownerId));
  assert.equal(liteAfter.detailLevel, 'lite');
  assert.equal(liteAfter.enrichedAt, null);

  const created = await Film.findOne({ tmdbId: 103 }).lean();
  assert.ok(created);
  assert.equal(created.detailLevel, 'lite');
  assert.equal(created.title, 'Фильм 103');
});

test('limit и nextPage дают курсор, повторный запуск идемпотентен', async () => {
  installCatalogMock({
    pages: {
      1: makePage(201),
      2: makePage(221)
    }
  });

  let first;
  let second;
  let third;
  try {
    first = await importCatalogFilms({
      dryRun: false,
      limit: 25,
      startPage: 1,
      pageDelayMs: 0,
      logger: silentLogger
    });
    assert.equal(first.created, 25);
    assert.equal(first.pagesFetched, 2);
    assert.equal(first.nextPage, 2, 'остановились посередине страницы 2');
    assert.equal(await Film.countDocuments({}), 25);

    second = await importCatalogFilms({
      dryRun: false,
      limit: 25,
      startPage: first.nextPage,
      pageDelayMs: 0,
      logger: silentLogger
    });
    assert.equal(second.created, 15);
    assert.equal(second.pagesFetched, 1);
    assert.equal(second.nextPage, 3, 'страницы discover закончились');
    assert.equal(await Film.countDocuments({}), 40);

    third = await importCatalogFilms({
      dryRun: false,
      limit: 100,
      startPage: 1,
      pageDelayMs: 0,
      logger: silentLogger
    });
    assert.equal(third.created, 0);
    assert.equal(third.updated, 0);
    assert.equal(await Film.countDocuments({}), 40);
  } finally {
    global.fetch = originalFetch;
  }

  const films = await Film.find({}).select('tmdbId -_id').lean();
  assert.equal(new Set(films.map(film => film.tmdbId)).size, 40);
});

test('дубли tmdbId на странице не создают вторую карточку', async () => {
  installCatalogMock({
    pages: {
      1: [discoverItem(301), discoverItem(301), discoverItem(302)]
    }
  });
  let result;
  try {
    result = await importCatalogFilms({
      dryRun: false,
      limit: 10,
      startPage: 1,
      pageDelayMs: 0,
      logger: silentLogger
    });
  } finally {
    global.fetch = originalFetch;
  }

  assert.equal(result.created, 2);
  assert.equal(result.errorCount, 0);
  assert.equal(await Film.countDocuments({ tmdbId: 301 }), 1);
  assert.equal(await Film.countDocuments({ tmdbId: 302 }), 1);
  assert.equal(await Film.countDocuments({}), 2);
});

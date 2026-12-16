// Тесты выборки B-FILM-бэкфилла credits/media.
// Запуск: node --test tests/backfill-film-credits.test.js
//
// Сеть подменяется моком global.fetch, база — in-memory MongoDB. Проверяем
// именно то, что сломалось в проде: фильм с credits, но без media.backdrops
// должен попадать в бэкфилл, а фильм с кадрами — нет.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.TMDB_API_KEY = 'backfill-test-tmdb-key';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Film = require('../src/models/Film');
const { backfillFilmCredits } = require('../scripts/backfill-film-credits');

let mongod;
let dbPath;
const originalFetch = global.fetch;

const silentLogger = { log() {}, error() {} };

function tmdbBody(tmdbId, language) {
  if (language !== 'ru-RU') return { id: tmdbId, title: `English ${tmdbId}` };

  return {
    id: tmdbId,
    title: `TMDB ${tmdbId}`,
    overview: 'Описание',
    poster_path: '/tmdb-poster.jpg',
    release_date: '2024-01-01',
    credits: {
      cast: [
        {
          id: 9000 + tmdbId,
          name: 'Актёр',
          order: 0,
          profile_path: '/actor.jpg'
        }
      ],
      crew: [
        {
          id: 8000 + tmdbId,
          name: 'Режиссёр',
          job: 'Director',
          department: 'Directing',
          profile_path: '/director.jpg'
        }
      ]
    },
    production_companies: [
      { id: 1, name: 'Студия', logo_path: '/logo.png', origin_country: 'US' }
    ],
    images: {
      backdrops: [
        { file_path: '/bd1.jpg', width: 1920, height: 1080, iso_639_1: null },
        { file_path: '/bd2.jpg', width: 1280, height: 720, iso_639_1: 'en' }
      ]
    }
  };
}

// Возвращает список tmdbId, для которых скрипт реально сходил в TMDB.
function installTmdbMock() {
  const requested = [];
  global.fetch = async url => {
    const parsed = new URL(url.toString());
    const match = parsed.pathname.match(/\/movie\/(\d+)/);
    const tmdbId = match ? Number(match[1]) : null;
    requested.push(tmdbId);
    return {
      ok: true,
      status: 200,
      json: async () => tmdbBody(tmdbId, parsed.searchParams.get('language'))
    };
  };
  return requested;
}

async function seedFilms() {
  await Film.create([
    {
      tmdbId: 101,
      title: 'Только credits',
      credits: [{ tmdbPersonId: 1, name: 'Кто-то', creditType: 'cast' }]
    },
    {
      tmdbId: 102,
      title: 'С кадрами',
      credits: [{ tmdbPersonId: 1, name: 'Кто-то', creditType: 'cast' }],
      media: {
        backdrops: [{ filePath: '/keep.jpg', width: 1280, height: 720, lang: 'en' }]
      }
    }
  ]);
}

before(async () => {
  dbPath = path.join(
    process.cwd(),
    '.mongo-test',
    `backfill-film-credits-${process.pid}-${Date.now()}`
  );
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium');
  await mongoose.connect(process.env.MONGODB_URI);
});

beforeEach(async () => {
  await Film.deleteMany({});
  await seedFilms();
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* остановка уже могла случиться */ }
  }
  if (dbPath) {
    try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* Windows держит файлы */ }
  }
});

test('выбирает фильм с credits без media.backdrops и пропускает фильм с кадрами', async () => {
  const requested = installTmdbMock();
  try {
    const result = await backfillFilmCredits({
      dryRun: true,
      sleepMs: 0,
      logger: silentLogger
    });

    assert.equal(result.films, 1, 'в выборку попадает только фильм без кадров');
    assert.deepEqual([...new Set(requested)], [101], 'в TMDB сходили только за film 101');
  } finally {
    global.fetch = originalFetch;
  }

  const withoutBackdrops = await Film.findOne({ tmdbId: 101 }).lean();
  const withBackdrops = await Film.findOne({ tmdbId: 102 }).lean();

  assert.equal(withoutBackdrops.title, 'Только credits', 'dry-run не пишет документ');
  assert.equal((withoutBackdrops.media?.backdrops || []).length, 0);
  assert.equal(withBackdrops.media.backdrops.length, 1);
  assert.equal(withBackdrops.media.backdrops[0].filePath, '/keep.jpg');
});

test('apply записывает кадры в выбранный фильм и не трогает фильм с кадрами', async () => {
  const requested = installTmdbMock();
  try {
    const result = await backfillFilmCredits({
      dryRun: false,
      sleepMs: 0,
      logger: silentLogger
    });

    assert.equal(result.films, 1);
    assert.equal(result.updated, 1);
    assert.deepEqual([...new Set(requested)], [101]);
  } finally {
    global.fetch = originalFetch;
  }

  const updated = await Film.findOne({ tmdbId: 101 }).lean();
  assert.deepEqual(
    updated.media.backdrops.map(item => item.filePath),
    ['/bd1.jpg', '/bd2.jpg'],
    'бэкфилл записал кадры из TMDB'
  );
  assert.equal(updated.credits[0].tmdbPersonId, 9101, 'person id доехал до credits');

  const untouched = await Film.findOne({ tmdbId: 102 }).lean();
  assert.equal(untouched.media.backdrops.length, 1);
  assert.equal(untouched.media.backdrops[0].filePath, '/keep.jpg');
});

test('afterId позволяет идти дальше, даже если у фильма в TMDB нет кадров', async () => {
  await Film.deleteMany({});
  const [first, second, complete] = await Film.create([
    {
      tmdbId: 201,
      title: 'Без кадров',
      detailLevel: 'lite',
      enrichedAt: null
    },
    {
      tmdbId: 202,
      title: 'С кадрами',
      detailLevel: 'lite',
      enrichedAt: null
    },
    {
      tmdbId: 203,
      title: 'Уже полный',
      detailLevel: 'full',
      credits: [{ tmdbPersonId: 1, name: 'Кто-то', creditType: 'cast' }],
      media: {
        backdrops: [{ filePath: '/keep.jpg', width: 1280, height: 720, lang: 'en' }]
      }
    }
  ]);

  const requested = [];
  global.fetch = async url => {
    const parsed = new URL(url.toString());
    const match = parsed.pathname.match(/\/movie\/(\d+)/);
    const tmdbId = match ? Number(match[1]) : null;
    requested.push({ tmdbId, language: parsed.searchParams.get('language') });
    const body = tmdbBody(tmdbId, parsed.searchParams.get('language'));
    if (tmdbId === 201) body.images = { backdrops: [] };
    return { ok: true, status: 200, json: async () => body };
  };

  try {
    const firstBatch = await backfillFilmCredits({
      dryRun: false,
      limit: 1,
      sleepMs: 0,
      logger: silentLogger
    });

    assert.equal(firstBatch.films, 1);
    assert.equal(firstBatch.updated, 1);
    assert.equal(firstBatch.lastId, String(first._id));
    assert.equal(requested.filter(item => item.tmdbId === 201).length, 2,
      'ru- и en-запросы для 201');

    const firstAfter = await Film.findById(first._id).lean();
    assert.equal(firstAfter.detailLevel, 'full');
    assert.ok(firstAfter.enrichedAt instanceof Date);
    assert.deepEqual(firstAfter.credits.map(item => item.tmdbPersonId), [9201, 8201]);
    assert.deepEqual(firstAfter.studios.map(item => item.name), ['Студия']);
    assert.equal(firstAfter.media.backdrops.length, 0);
    assert.equal(firstAfter.runtime, null);

    // 201 всё ещё подходит под фильтр (нет media.backdrops.0). Без afterId
    // второй запуск снова взял бы его; с курсором — переходит к 202.
    const secondBatch = await backfillFilmCredits({
      dryRun: false,
      limit: 1,
      afterId: firstBatch.lastId,
      sleepMs: 0,
      logger: silentLogger
    });

    assert.equal(secondBatch.films, 1);
    assert.equal(secondBatch.updated, 1);
    assert.equal(secondBatch.lastId, String(second._id));
    assert.equal(requested.filter(item => item.tmdbId === 201).length, 2,
      '201 повторно не запрашивался');
    assert.equal(requested.filter(item => item.tmdbId === 202).length, 2);

    const secondAfter = await Film.findById(second._id).lean();
    assert.equal(secondAfter.detailLevel, 'full');
    assert.equal(secondAfter.media.backdrops.length, 2);
    assert.deepEqual(
      secondAfter.media.backdrops.map(item => item.filePath),
      ['/bd1.jpg', '/bd2.jpg']
    );

    const completeAfter = await Film.findById(complete._id).lean();
    assert.equal(completeAfter.title, 'Уже полный');
    assert.equal(completeAfter.media.backdrops.length, 1);
    assert.equal(completeAfter.media.backdrops[0].filePath, '/keep.jpg');

    await assert.rejects(
      () => backfillFilmCredits({ afterId: 'not-an-object-id', sleepMs: 0 }),
      /afterId/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

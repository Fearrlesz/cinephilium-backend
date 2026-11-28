// C1: денормализованная статистика фильма.
//
// Проверяем три вещи, ради которых денормализация делалась:
//   • stats пересчитывается на всех путях записи оценки (create/update/delete),
//     а не только в роуте;
//   • weight: 0 не попадает ни в средние, ни в счётчики;
//   • чтение (detail/catalog/top) отдаёт те же числа из stats, без $lookup.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'film-stats-test-access';
process.env.JWT_REFRESH_SECRET = 'film-stats-test-refresh';
process.env.TMDB_API_KEY = 'film-stats-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'film-stats-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { reconcileFilmStats } = require('../src/utils/filmStats');

let mongod;
let server;
let baseUrl;
let dbPath;
let Film;
let Rating;
let User;

const SCORES = {
  scenario: { plot: 8, ideas: 8, dialogue: 8 },
  characters: { depth: 8, chemistry: 8, functionality: 8 },
  visual: { composition: 8, cinematography: 8, pacing: 8, tone: 8 },
  sound: { music: 8, design: 8, narrative: 8 },
  style: { originality: 8, boldness: 8 }
};

async function get(endpoint) {
  const response = await fetch(baseUrl + endpoint);
  const data = await response.json();
  return { status: response.status, data };
}

async function createFilm(overrides = {}) {
  return Film.create({
    tmdbId: Math.floor(Math.random() * 1e9),
    title: 'Фильм',
    year: 2021,
    genres: ['Drama'],
    ...overrides
  });
}

async function createFullRating({ userId, filmId, weight = 1, technicalScore = 70, combinedScore = 60 }) {
  return Rating.create({
    userId,
    filmId,
    completeness: 'full',
    scores: SCORES,
    vibe: 7,
    technicalScore,
    combinedScore,
    weight
  });
}

function silent() {}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `film-stats-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });
  mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium');

  await mongoose.connect(process.env.MONGODB_URI);

  const app = require('../src/app');
  Film = require('../src/models/Film');
  Rating = require('../src/models/Rating');
  User = require('../src/models/User');

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Rating.deleteMany({});
  await Film.deleteMany({});
  await User.deleteMany({});
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  if (dbPath) fs.rmSync(dbPath, { recursive: true, force: true });
});

test('Rating.create пересчитывает stats; weight: 0 не участвует', async () => {
  const user = await User.create({ nickname: 'stats-user', password: 'hash' });
  const film = await createFilm();

  await createFullRating({ userId: user._id, filmId: film._id });
  // Другой пользователь: {userId, filmId} уникален, у одного человека на фильм
  // одна оценка.
  await Rating.create({
    userId: new mongoose.Types.ObjectId(),
    filmId: film._id,
    completeness: 'vibe',
    vibe: 9
  });
  // Помеченная анти-накруткой оценка не должна тянуть средние вниз.
  await createFullRating({
    userId: new mongoose.Types.ObjectId(),
    filmId: film._id,
    weight: 0,
    technicalScore: 10,
    combinedScore: 10
  });

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 70);
  assert.equal(stored.stats.averageCombined, 60);
  assert.equal(stored.stats.averageVibe, 8);
  assert.equal(stored.stats.votesCount, 2);
  assert.equal(stored.stats.vibesCount, 1);
  assert.equal(stored.stats.fullCount, 1);
  assert.ok(stored.stats.updatedAt instanceof Date);
});

test('updateMany/deleteOne обновляют stats через хуки модели', async () => {
  const user = await User.create({ nickname: 'stats-user-2', password: 'hash' });
  const film = await createFilm();

  const full = await createFullRating({ userId: user._id, filmId: film._id });
  const vibe = await Rating.create({
    userId: new mongoose.Types.ObjectId(),
    filmId: film._id,
    completeness: 'vibe',
    vibe: 9
  });

  await Rating.updateMany({ _id: vibe._id }, { $set: { weight: 0 } });
  let stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.votesCount, 1);
  assert.equal(stored.stats.averageVibe, 7);

  await Rating.deleteOne({ _id: full._id });
  stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.votesCount, 0);
  assert.equal(stored.stats.averageTechnical, null);
  assert.equal(stored.stats.averageVibe, null);
  assert.equal(stored.stats.fullCount, 0);
});

test('reconcileFilmStats находит и исправляет дрейф', async () => {
  const user = await User.create({ nickname: 'stats-user-3', password: 'hash' });
  const film = await createFilm();
  await createFullRating({ userId: user._id, filmId: film._id });

  await Film.updateOne(
    { _id: film._id },
    { $set: { 'stats.averageTechnical': 99, 'stats.votesCount': 42 } }
  );

  const dry = await reconcileFilmStats({ dryRun: true, logger: { log: silent } });
  assert.equal(dry.mismatched, 1);
  assert.equal(dry.fixed, 0);
  assert.equal((await Film.findById(film._id).lean()).stats.averageTechnical, 99);

  const applied = await reconcileFilmStats({ dryRun: false, logger: { log: silent } });
  assert.equal(applied.mismatched, 1);
  assert.equal(applied.fixed, 1);

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 70);
  assert.equal(stored.stats.votesCount, 1);
});

test('detail, каталог и топ читают stats без $lookup', async () => {
  const user = await User.create({ nickname: 'stats-user-4', password: 'hash' });
  const film = await createFilm({ title: 'Статистика', likesCount: 2 });
  await createFullRating({ userId: user._id, filmId: film._id, technicalScore: 73.4 });

  const detail = await get(`/api/films/${film._id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.averageTechnical, 73.4);
  assert.equal(detail.data.votesCount, 1);

  const catalog = await get('/api/films?limit=10');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.data.films[0].averageTechnical, 73.4);
  assert.equal(catalog.data.films[0].votesCount, 1);

  const top = await get('/api/films/top?sort=technical&limit=5');
  assert.equal(top.status, 200);
  assert.deepEqual(top.data.films.map(item => item.title), ['Статистика']);
  assert.equal(top.data.total, 1);

  // Фильм без оценок в top не участвует, но остаётся в каталоге.
  const unrated = await createFilm({ title: 'Без оценок' });
  const emptyTop = await get('/api/films/top?sort=technical&limit=5');
  assert.deepEqual(emptyTop.data.films.map(item => item.title), ['Статистика']);

  const catalogAll = await get('/api/films?limit=10&sort=new');
  assert.equal(catalogAll.data.films.length, 2);

  const unratedOnly = await get('/api/films?rated=unrated&limit=10');
  assert.deepEqual(unratedOnly.data.films.map(item => item.title), ['Без оценок']);
  assert.equal(unratedOnly.data.films[0].averageTechnical, null);

  const detailUnrated = await get(`/api/films/${unrated._id}`);
  assert.equal(detailUnrated.data.averageTechnical, 0);
  assert.equal(detailUnrated.data.votesCount, 0);
});

// Порядок ключей карточки фиксирован слоями ответа: FILM_CARD_FIELDS →
// shapeFilmAggregates → withPosterUrl (posterUrl и poster добавляются в конце).
// Object.keys проверяет и состав, и порядок, поэтому список задан явно.
const CARD_KEYS = [
  '_id', 'tmdbId', 'title', 'year', 'posterPath', 'genres', 'likesCount',
  'averageTechnical', 'averageRating', 'averageVibe', 'averageCombined',
  'votesCount', 'vibesCount', 'fullCount', 'posterUrl', 'poster'
];

test('каталог с genre/q + sort=technical: те же поля и порядок, что до thin-sort', async () => {
  const user = await User.create({ nickname: 'thin-sort-user', password: 'hash' });
  const alphaDrama = await createFilm({
    title: 'Alpha Drama', year: 2001, genres: ['Drama'], posterPath: '/alpha.jpg'
  });
  const alphaComedy = await createFilm({
    title: 'Alpha Beta', year: 2005, genres: ['Comedy'], posterPath: '/beta.jpg'
  });
  const gammaDrama = await createFilm({
    title: 'Gamma Drama', year: 2010, genres: ['Drama'], posterPath: '/gamma.jpg'
  });

  await createFullRating({ userId: user._id, filmId: alphaDrama._id, technicalScore: 80, combinedScore: 70 });
  await createFullRating({ userId: user._id, filmId: alphaComedy._id, technicalScore: 70, combinedScore: 60 });
  await createFullRating({ userId: user._id, filmId: gammaDrama._id, technicalScore: 90, combinedScore: 80 });

  // genre и q применяются вместе; порядок — по техническому среднему.
  const { status, data } = await get('/api/films?genre=Drama&q=drama&sort=technical&limit=10');
  assert.equal(status, 200);
  assert.deepEqual(data.films.map(film => film.title), ['Gamma Drama', 'Alpha Drama']);
  assert.deepEqual(data.pagination, { page: 1, limit: 10, total: 2, pages: 1 });
  assert.equal(data.sort, 'averageTechnical');

  const [first] = data.films;
  assert.deepEqual(Object.keys(first), CARD_KEYS);
  assert.equal(first.title, 'Gamma Drama');
  assert.equal(first.year, 2010);
  assert.deepEqual(first.genres, ['Drama']);
  assert.equal(first.averageTechnical, 90);
  assert.equal(first.averageRating, 90);
  assert.equal(first.averageCombined, 80);
  assert.equal(first.averageVibe, 7);
  assert.equal(first.votesCount, 1);
  assert.equal(first.vibesCount, 0);
  assert.equal(first.fullCount, 1);
  assert.equal(first.likesCount, 0);
});

test('sort=title и sort=new работают при отсутствии stats', async () => {
  // Легаси-документы до миграции 002: поля stats нет вообще. Сортировка не
  // должна зависеть от него ни в thin-проекции, ни в ответе.
  await Film.collection.insertMany([
    {
      tmdbId: 880001, title: 'Alpha Legacy', year: 1990, genres: ['Drama'],
      createdAt: new Date('2020-01-01T00:00:00.000Z')
    },
    {
      tmdbId: 880002, title: 'Zeta Legacy', year: 1991, genres: ['Drama'],
      createdAt: new Date('2022-01-01T00:00:00.000Z')
    }
  ]);

  const byTitle = await get('/api/films?sort=title&limit=10');
  assert.equal(byTitle.status, 200);
  assert.deepEqual(byTitle.data.films.map(film => film.title), ['Alpha Legacy', 'Zeta Legacy']);
  assert.equal(byTitle.data.sort, 'title');

  const byNew = await get('/api/films?sort=new&limit=10');
  assert.equal(byNew.status, 200);
  assert.deepEqual(byNew.data.films.map(film => film.title), ['Zeta Legacy', 'Alpha Legacy']);
  assert.equal(byNew.data.sort, 'createdAt');

  // Каталог по умолчанию не падает на документах без stats: отсутствие
  // среднего — это null и votesCount 0, а не ошибка сортировки.
  const byTechnical = await get('/api/films?sort=technical&limit=10');
  assert.equal(byTechnical.status, 200);
  assert.equal(byTechnical.data.pagination.total, 2);
  assert.equal(byTechnical.data.films[0].averageTechnical, null);
  assert.equal(byTechnical.data.films[0].votesCount, 0);
});

test('ответ каталога и топа не содержит полей вне карточки', async () => {
  const user = await User.create({ nickname: 'card-keys-user', password: 'hash' });
  const heavy = 'x'.repeat(900);
  const film = await createFilm({
    title: 'Только карточка',
    posterPath: '/card.jpg',
    description: heavy,
    director: 'Режиссёр',
    actors: ['Актёр 1', 'Актёр 2'],
    trailer: 'https://example.com/trailer'
  });
  await createFullRating({ userId: user._id, filmId: film._id, technicalScore: 66 });

  // B-FILM: тяжёлых полей в схеме ещё нет, но Mongo их уже хранит. В ответ
  // они попадать не должны ни из каталога, ни из топа.
  await Film.collection.updateOne(
    { _id: film._id },
    { $set: { credits: [{ name: heavy }], media: [{ url: heavy }] } }
  );

  const forbidden = [
    'description', 'director', 'actors', 'trailer',
    'createdAt', 'stats', 'credits', 'media'
  ];

  const catalog = await get('/api/films?limit=10');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.data.films.length, 1);
  assert.deepEqual(Object.keys(catalog.data.films[0]), CARD_KEYS);
  for (const field of forbidden) {
    assert.equal(Object.prototype.hasOwnProperty.call(catalog.data.films[0], field), false, field);
  }

  const top = await get('/api/films/top?sort=technical&limit=5');
  assert.equal(top.status, 200);
  assert.equal(top.data.films.length, 1);
  assert.deepEqual(Object.keys(top.data.films[0]), CARD_KEYS);
  for (const field of forbidden) {
    assert.equal(Object.prototype.hasOwnProperty.call(top.data.films[0], field), false, field);
  }
});

test('thinSortProjection: карточка и статистика, без тяжёлых полей', () => {
  const { thinSortProjection } = require('../src/utils/filmAggregates');

  const catalog = thinSortProjection('averageTechnical', 'catalog');
  assert.equal(catalog._id, 1);
  assert.equal(catalog.title, 1);
  assert.equal(catalog.createdAt, 1);
  assert.equal(catalog['stats.averageTechnical'], 1);
  assert.equal(catalog['stats.votesCount'], 1);
  // В $sort должны попадать все поля статистики, иначе после $facet карточка
  // потеряет averageVibe/averageCombined/vibesCount/fullCount.
  for (const field of ['averageVibe', 'averageCombined', 'votesCount', 'vibesCount', 'fullCount']) {
    assert.equal(catalog[`stats.${field}`], 1, field);
  }
  for (const heavy of ['description', 'actors', 'trailer', 'credits', 'media']) {
    assert.equal(Object.prototype.hasOwnProperty.call(catalog, heavy), false, heavy);
  }

  // Топу createdAt не нужен: он сортирует только по stats.*.
  const top = thinSortProjection('averageVibe', 'top');
  assert.equal(Object.prototype.hasOwnProperty.call(top, 'createdAt'), false);
  assert.equal(top['stats.averageVibe'], 1);
});

// Регрессия из ревью: $project между $match и $sort снимает с $sort покрытие
// индексом stats.* — топ превращается в отдельную блокирующую стадию по всем
// участникам оси. Поэтому $sort обязан идти сразу после $match, а проекции —
// после $limit. Патчим Film.aggregate, чтобы поймать сам пайплайн маршрута.
test('топ: $sort идёт сразу после $match, проекция — после $limit', async () => {
  const original = Film.aggregate;
  let pipeline;
  Film.aggregate = function patched(stages, ...rest) {
    pipeline = stages;
    return original.call(this, stages, ...rest);
  };
  try {
    const { status } = await get('/api/films/top?sort=technical&limit=5');
    assert.equal(status, 200);
  } finally {
    Film.aggregate = original;
  }

  assert.deepEqual(
    pipeline.map(stage => Object.keys(stage)[0]),
    ['$match', '$sort', '$limit', '$project', '$project']
  );
  assert.deepEqual(pipeline[1].$sort, {
    'stats.averageTechnical': -1,
    'stats.votesCount': -1,
    _id: 1
  });
  // В тонкой проекции — карточка и статистика, без тяжёлых полей.
  assert.equal(pipeline[3].$project['stats.averageTechnical'], 1);
  assert.equal(Object.prototype.hasOwnProperty.call(pipeline[3].$project, 'description'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(pipeline[3].$project, 'credits'), false);
});

// В каталоге тонкая проекция встаёт перед $sort, поэтому индексная сортировка
// недоступна и на объёме $sort может упереться в лимит 100 МБ. Страховка —
// allowDiskUse: превышение сбрасывается на диск, а не отдаёт 500.
test('каталог выполняет aggregate с allowDiskUse', async () => {
  let aggregate;
  const original = Film.aggregate;
  Film.aggregate = function patched(stages, ...rest) {
    aggregate = original.call(this, stages, ...rest);
    return aggregate;
  };
  try {
    const { status } = await get('/api/films?limit=1');
    assert.equal(status, 200);
  } finally {
    Film.aggregate = original;
  }
  assert.equal(aggregate.options.allowDiskUse, true);
});

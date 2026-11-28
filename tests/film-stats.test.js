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
const {
  CONCURRENCY,
  recomputeFilmStats,
  recomputeFilmStatsFor,
  recomputeFilmStatsBulk,
  SKIP_FILM_STATS_HOOKS,
  reconcileFilmStats
} = require('../src/utils/filmStats');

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

// Сырая вставка без хуков: нужен исходный каталог, у которого stats ещё не
// пересчитан, чтобы проверка ниже опиралась именно на запись через bulk.
async function seedRatedFilms(count, { weight = 1 } = {}) {
  const films = await Film.insertMany(
    Array.from({ length: count }, (_, index) => ({
      tmdbId: 1_000_000 + index,
      title: `Фильм ${index}`,
      year: 2020,
      genres: ['Drama']
    }))
  );

  await Rating.collection.insertMany(
    films.map(film => ({
      userId: new mongoose.Types.ObjectId(),
      filmId: film._id,
      completeness: 'full',
      scores: SCORES,
      vibe: 7,
      technicalScore: 80,
      combinedScore: 70,
      weight,
      createdAt: new Date(),
      updatedAt: new Date()
    }))
  );

  return films;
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

test('reconcileFilmStats находит и исправляет дрейф на 3 фильмах', async () => {
  const user = await User.create({ nickname: 'stats-user-3', password: 'hash' });
  const expected = [60, 70, 80];
  const films = [];

  for (let index = 0; index < expected.length; index += 1) {
    const film = await createFilm({ title: `Дрейф ${index}` });
    await createFullRating({
      userId: user._id,
      filmId: film._id,
      technicalScore: expected[index],
      combinedScore: expected[index] - 5
    });
    films.push(film);
  }

  await Film.updateMany(
    { _id: { $in: films.map(film => film._id) } },
    { $set: { 'stats.averageTechnical': 99, 'stats.votesCount': 42 } }
  );

  const dry = await reconcileFilmStats({ dryRun: true, logger: { log: silent } });
  assert.equal(dry.films, 3);
  assert.equal(dry.mismatched, 3);
  assert.equal(dry.fixed, 0);

  const untouched = await Film.find({ _id: { $in: films.map(film => film._id) } }).lean();
  for (const film of untouched) {
    assert.equal(film.stats.averageTechnical, 99);
    assert.equal(film.stats.votesCount, 42);
  }

  const applied = await reconcileFilmStats({ dryRun: false, logger: { log: silent } });
  assert.equal(applied.films, 3);
  assert.equal(applied.mismatched, 3);
  assert.equal(applied.fixed, 3);

  const stored = await Film.find({ _id: { $in: films.map(film => film._id) } }).lean();
  for (const film of stored) {
    const index = films.findIndex(item => String(item._id) === String(film._id));
    assert.equal(film.stats.averageTechnical, expected[index]);
    assert.equal(film.stats.votesCount, 1);
    assert.equal(film.stats.fullCount, 1);
  }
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

// C1/concurrency: массовый пересчёт не должен открывать по агрегации на каждый
// фильм. Проверяем верхнюю границу одновременных Rating.aggregate и то, что
// батчи действительно идут параллельно (иначе тест прошёл бы и на последовательном
// цикле, который тоже не превышает лимит).
test('recomputeFilmStatsFor держит не больше CONCURRENCY одновременных агрегаций', async () => {
  const films = await seedRatedFilms(300);
  const ids = films.map(film => film._id);

  const original = Rating.aggregate;
  let inFlight = 0;
  let maxInFlight = 0;

  Rating.aggregate = function patchedAggregate(...args) {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        Promise.resolve(original.apply(this, args)).then(resolve, reject);
      }, 10);
    }).finally(() => {
      inFlight -= 1;
    });
  };

  let result;
  try {
    result = await recomputeFilmStatsFor(ids);
  } finally {
    Rating.aggregate = original;
  }

  assert.equal(result.ok, 300);
  assert.equal(result.failed, 0);
  assert.equal(result.ids.length, 300);
  assert.ok(
    maxInFlight <= CONCURRENCY,
    `одновременных агрегаций ${maxInFlight}, лимит ${CONCURRENCY}`
  );
  assert.ok(maxInFlight > 1, 'батчи должны выполнять агрегации параллельно');

  const stored = await Film.find({ _id: { $in: ids } }).lean();
  assert.equal(stored.length, 300);
  for (const film of stored) {
    assert.equal(film.stats.votesCount, 1, `votesCount для ${film._id}`);
    assert.equal(film.stats.fullCount, 1, `fullCount для ${film._id}`);
    assert.equal(film.stats.vibesCount, 0, `vibesCount для ${film._id}`);
    assert.equal(film.stats.averageVibe, 7);
    assert.equal(film.stats.averageTechnical, 80);
    assert.equal(film.stats.averageCombined, 70);
  }
});

// C1/bulk: Rating.updateMany на 300 фильмах идёт через recomputeFilmStatsBulk —
// одна агрегация вместо 300 — и пишет корректные stats, включая обнуление,
// когда активных оценок не осталось.
test('Rating.updateMany на 300 фильмах делает одну агрегацию и обновляет stats', async () => {
  const films = await seedRatedFilms(300, { weight: 0 });
  const ids = films.map(film => film._id);

  const original = Rating.aggregate;
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  Rating.aggregate = function patchedAggregate(...args) {
    calls += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return Promise.resolve(original.apply(this, args)).finally(() => {
      inFlight -= 1;
    });
  };

  try {
    await Rating.updateMany({ filmId: { $in: ids } }, { $set: { weight: 1 } });
  } finally {
    Rating.aggregate = original;
  }

  assert.equal(calls, 1, 'bulk-пересчёт должен уложиться в одну агрегацию');
  assert.ok(maxInFlight <= CONCURRENCY);

  const stored = await Film.find({ _id: { $in: ids } }).lean();
  assert.equal(stored.length, 300);
  for (const film of stored) {
    assert.equal(film.stats.votesCount, 1, `stats не пересчитан для ${film._id}`);
    assert.equal(film.stats.fullCount, 1);
    assert.equal(film.stats.vibesCount, 0);
    assert.equal(film.stats.averageVibe, 7);
    assert.equal(film.stats.averageTechnical, 80);
    assert.equal(film.stats.averageCombined, 70);
  }

  // Нет оценок с weight != 0 → средние null, счётчики 0.
  await Rating.updateMany({ filmId: { $in: ids } }, { $set: { weight: 0 } });
  const emptied = await Film.find({ _id: { $in: ids } }).lean();
  for (const film of emptied) {
    assert.equal(film.stats.votesCount, 0);
    assert.equal(film.stats.fullCount, 0);
    assert.equal(film.stats.vibesCount, 0);
    assert.equal(film.stats.averageVibe, null);
    assert.equal(film.stats.averageTechnical, null);
    assert.equal(film.stats.averageCombined, null);
  }
});

test('Rating.updateMany с SKIP_FILM_STATS_HOOKS не пересчитывает stats сам', async () => {
  // B3/sybil-batching: анти-накрутка собирает filmIds и пересчитывает stats
  // явно. Если бы хук сработал ещё и здесь, работа делалась бы дважды, а отчёт
  // не мог бы отличить успешный пересчёт от упавшего.
  const films = await seedRatedFilms(5, { weight: 0 });
  const ids = films.map(film => film._id);

  const original = Rating.aggregate;
  let calls = 0;
  Rating.aggregate = function patchedAggregate(...args) {
    calls += 1;
    return original.apply(this, args);
  };

  try {
    await Rating.updateMany(
      { filmId: { $in: ids } },
      { $set: { weight: 1 } },
      { [SKIP_FILM_STATS_HOOKS]: true }
    );
  } finally {
    Rating.aggregate = original;
  }

  assert.equal(calls, 0, 'хук stats не должен вызываться при skip');

  const untouched = await Film.find({ _id: { $in: ids } }).lean();
  for (const film of untouched) {
    assert.equal(film.stats.votesCount, 0, `stats пересчитан хуком для ${film._id}`);
  }

  const bulk = await recomputeFilmStatsBulk(ids);
  assert.equal(bulk.ok, 5);
  assert.equal(bulk.failed, 0);

  const stored = await Film.find({ _id: { $in: ids } }).lean();
  for (const film of stored) {
    assert.equal(film.stats.votesCount, 1);
    assert.equal(film.stats.fullCount, 1);
    assert.equal(film.stats.averageVibe, 7);
    assert.equal(film.stats.averageTechnical, 80);
    assert.equal(film.stats.averageCombined, 70);
  }
});

test('recomputeFilmStatsFor не бросает ошибки и логирует их одной строкой', async () => {
  const films = await Film.insertMany([
    { tmdbId: 2_000_001, title: 'Ошибка' },
    { tmdbId: 2_000_002, title: 'Успех' }
  ]);

  const originalFind = Film.collection.findOneAndUpdate;
  Film.collection.findOneAndUpdate = function patchedFind(filter, ...rest) {
    if (String(filter._id) === String(films[0]._id)) {
      throw new Error('aggregate failed');
    }
    return originalFind.call(this, filter, ...rest);
  };

  const originalError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args.join(' '));

  let result;
  try {
    result = await recomputeFilmStatsFor(films.map(film => film._id));
  } finally {
    Film.collection.findOneAndUpdate = originalFind;
    console.error = originalError;
  }

  assert.equal(result.ok, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.ids.length, 2);
  assert.equal(logs.length, 1);
  assert.equal(logs[0], '[rating-stats] не удалось пересчитать 1 фильмов');
});

// C1/reconcile-cas: reconcile не должен записывать снимок, посчитанный до
// конкурентного пересчёта. Сценарий: reconcile прочитал испорченный stats и
// старые оценки, во время его агрегации оценка меняется, recompute пишет
// свежий stats и двигает revision — запись reconcile обязана проиграть CAS.
test('reconcile не затирает stats, записанный параллельным recompute', async () => {
  const user = await User.create({ nickname: 'stats-race', password: 'hash' });
  const film = await createFilm({ title: 'Гонка' });
  const rating = await createFullRating({
    userId: user._id,
    filmId: film._id,
    technicalScore: 70,
    combinedScore: 60
  });

  await Film.updateOne(
    { _id: film._id },
    { $set: { 'stats.averageTechnical': 99, 'stats.votesCount': 42 } }
  );

  const originalAggregate = Rating.aggregate;
  let capturedResolve;
  const captured = new Promise(resolve => { capturedResolve = resolve; });
  let release;
  const released = new Promise(resolve => { release = resolve; });
  let first = true;

  Rating.aggregate = function patchedAggregate(...args) {
    if (!first) return originalAggregate.apply(this, args);
    first = false;
    // Агрегация выполняется на старом снимке, но результат держим, пока
    // конкурентный recompute не запишет новый stats.
    return Promise.resolve(originalAggregate.apply(this, args)).then(rows => {
      capturedResolve(rows);
      return released.then(() => rows);
    });
  };

  let reconcile;
  try {
    reconcile = reconcileFilmStats({ dryRun: false, logger: { log: silent } });
    await Promise.race([
      captured,
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('reconcile не дошёл до агрегации')), 5000);
      })
    ]);

    // Оценка меняется в обход хуков: stats сам не пересчитается.
    await Rating.collection.updateOne(
      { _id: rating._id },
      { $set: { technicalScore: 80, combinedScore: 70 } }
    );
    await recomputeFilmStats(film._id);

    release();
    const result = await reconcile;
    assert.equal(result.mismatched, 1);
    assert.equal(result.fixed, 0, 'CAS должен проиграть конкурентному пересчёту');
  } finally {
    release();
    Rating.aggregate = originalAggregate;
    if (reconcile) await reconcile.catch(() => {});
  }

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 80);
  assert.equal(stored.stats.averageCombined, 70);
  assert.equal(stored.stats.votesCount, 1);
});

test('reconcileFilmStats печатает прогресс каждые progressEvery фильмов', async () => {
  const user = await User.create({ nickname: 'stats-progress', password: 'hash' });
  for (let index = 0; index < 3; index += 1) {
    const film = await createFilm({ title: `Прогресс ${index}` });
    await createFullRating({ userId: user._id, filmId: film._id });
  }

  const logs = [];
  const result = await reconcileFilmStats({
    dryRun: true,
    logger: { log: message => logs.push(message) },
    progressEvery: 2
  });

  assert.equal(result.films, 3);
  assert.ok(
    logs.some(line => line.includes('проверено 2 фильмов')),
    `нет строки прогресса, лог: ${logs.join(' | ')}`
  );
  assert.ok(logs.some(line => line.includes('dry-run:')));
});

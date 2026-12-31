// Тесты раннера миграций и миграций индексов films/comments/reviews.
//
// Проверяют идемпотентность (два запуска подряд), наличие всех индексов из
// схемы, замену старого unique-индекса tmdbId без sparse и то, что миграция
// 004 не удаляет ручные индексы. База — in-memory MongoDB.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'film-indexes-test-access';
process.env.JWT_REFRESH_SECRET = 'film-indexes-test-refresh';
process.env.TMDB_API_KEY = 'film-indexes-test-api-key';
process.env.ADMIN_SECRET_KEY = 'film-indexes-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

// DECISION: в этом файле индексы создаёт только миграция. Если оставить
// autoIndex включённым, Mongoose создаст их сам при подключении, и тест
// перестанет отличать работу миграции от автоматики.
mongoose.set('autoIndex', false);

let mongod;
let dbPath;
let Film;
let Comment;
let Review;
let User;
let Person;
let List;
let ListItem;
let Favorite;
let ImportJob;
let runMigrations;

const silent = { log() {} };

const EXPECTED_INDEXES = [
  { tmdbId: 1 },
  { year: 1 },
  { genres: 1 },
  { createdAt: -1 },
  { createdBy: 1 },
  { 'studios.studioId': 1 },
  // B-FILM/P4: точечные фильтры страниц персоны и студии.
  { 'credits.tmdbPersonId': 1 },
  { 'studios.tmdbId': 1 },
  // C1: индексы под top и каталог по денормализованной статистике.
  { 'stats.averageTechnical': -1, 'stats.votesCount': -1 },
  { 'stats.averageCombined': -1, 'stats.votesCount': -1 },
  { 'stats.averageVibe': -1, 'stats.votesCount': -1 },
  // 006: префиксный поиск каталога и sort=title.
  { titleLower: 1, _id: 1 },
  // 008: поиск по оригинальному названию.
  { originalTitleLower: 1 },
  // 012: пул кандидатов рекомендаций по полноте и популярности TMDB.
  { detailLevel: 1, tmdbPopularity: -1 },
  // 013: курсор гостевого пула по votesCount и максимум vibesCount.
  { 'stats.votesCount': -1 },
  { 'stats.vibesCount': -1 }
];

// 004: индексы чтения профильных вкладок и модерации.
const NEW_COMMENT_INDEXES = [
  { userId: 1, createdAt: -1 },
  { parentId: 1, createdAt: 1 },
  { status: 1, createdAt: -1 }
];

const NEW_REVIEW_INDEXES = [
  { userId: 1, createdAt: -1 }
];

const EXPECTED_COMMENT_INDEXES = [
  { filmId: 1, createdAt: -1 },
  { targetType: 1, targetId: 1, createdAt: -1 },
  ...NEW_COMMENT_INDEXES
];

const EXPECTED_REVIEW_INDEXES = [
  { filmId: 1, createdAt: -1 },
  { userId: 1, filmId: 1 },
  ...NEW_REVIEW_INDEXES
];

function keyOf(index) {
  return Object.entries(index.key)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

function createdKeysOf(result) {
  return new Set(result.toCreate.map(keys => keyOf({ key: keys })));
}

async function listIndexes(Model = Film) {
  try {
    return await Model.collection.indexes();
  } catch (error) {
    if (error?.codeName === 'NamespaceNotFound') return [];
    throw error;
  }
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `film-indexes-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-film-indexes');

  await mongoose.connect(process.env.MONGODB_URI);
  Film = require('../src/models/Film');
  Comment = require('../src/models/Comment');
  Review = require('../src/models/Review');
  User = require('../src/models/User');
  Person = require('../src/models/Person');
  List = require('../src/models/List');
  ListItem = require('../src/models/ListItem');
  Favorite = require('../src/models/Favorite');
  ImportJob = require('../src/models/ImportJob');
  ({ runMigrations } = require('../scripts/migrate'));
});

beforeEach(async () => {
  for (const Model of [Film, Comment, Review, User, Person, List, ListItem, Favorite, ImportJob]) {
    await Model.collection.drop().catch(error => {
      if (error?.codeName !== 'NamespaceNotFound') throw error;
    });
  }
  await mongoose.connection.db.collection('migrations').deleteMany({});
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('миграция дважды подряд не падает и пишет манифест один раз', async () => {
  const first = await runMigrations({ logger: silent });
  assert.equal(first.length, 14);
  assert.deepEqual(
    first.map(item => item.name),
    [
      '001-film-indexes',
      '002-film-stats',
      '003-comment-target-backfill',
      '004-comment-review-indexes',
      '005-bfilm-credit-indexes',
      '006-film-title-lower',
      '007-user-read-indexes',
      '008-search-indexes',
      '009-lists-favorites-indexes',
      '010-list-import-jobs',
      '011-list-official-index',
      '012-film-detail-level',
      '013-film-guest-pool-indexes',
      '014-rating-full-rated-at'
    ]
  );
  assert.equal(first[0].status, 'applied');
  assert.equal(first[1].status, 'applied');
  // Третья миграция — бэкфилл targetType/targetId комментариев: её apply
  // вызывает Comment.createIndexes(), а dry-run ничего не пишет.
  assert.equal(first[2].status, 'applied');
  assert.equal(first[3].status, 'applied');
  assert.equal(first[4].status, 'applied');
  assert.equal(first[5].status, 'applied');
  assert.equal(first[6].status, 'applied');
  assert.equal(first[7].status, 'applied');
  assert.equal(first[8].status, 'applied');
  assert.equal(first[9].status, 'applied');
  assert.equal(first[10].status, 'applied');
  assert.equal(first[11].status, 'applied');
  assert.equal(first[12].status, 'applied');
  assert.equal(first[13].status, 'applied');

  const second = await runMigrations({ logger: silent });
  assert.ok(
    second.every(item => item.status === 'skipped'),
    'второй запуск должен пропустить все применённые миграции'
  );

  const manifest = mongoose.connection.db.collection('migrations');
  assert.equal(await manifest.countDocuments({ name: '001-film-indexes' }), 1);

  const doc = await manifest.findOne({ name: '001-film-indexes' });
  assert.ok(doc.appliedAt instanceof Date);
});

test('после миграции в films есть все индексы из схемы', async () => {
  await runMigrations({ logger: silent });
  const indexes = await listIndexes();
  const keys = new Set(indexes.map(keyOf));

  for (const expected of EXPECTED_INDEXES) {
    assert.ok(
      keys.has(keyOf({ key: expected })),
      `нет индекса ${keyOf({ key: expected })}, есть: ${[...keys].join('; ')}`
    );
  }

  const tmdb = indexes.find(index => keyOf(index) === 'tmdbId:1');
  assert.equal(tmdb.unique, true);
  assert.equal(tmdb.sparse, true, 'tmdbId должен быть unique+sparse');
});

test('старый unique-индекс tmdbId без sparse заменяется на unique+sparse', async () => {
  await Film.collection.createIndex({ tmdbId: 1 }, { unique: true });
  const before = await listIndexes();
  assert.equal(before.find(index => keyOf(index) === 'tmdbId:1').sparse, undefined);

  const [result] = await runMigrations({ logger: silent });
  assert.ok(result.result.dropped.includes('tmdbId_1'));
  assert.ok(result.result.created.includes('tmdbId_1'), 'пересозданный индекс должен быть в «создано»');

  const after = await listIndexes();
  const tmdb = after.find(index => keyOf(index) === 'tmdbId:1');
  assert.equal(tmdb.unique, true);
  assert.equal(tmdb.sparse, true);
});

test('после миграции в comments и reviews есть новые индексы', async () => {
  const results = await runMigrations({ logger: silent });
  const m004 = results.find(item => item.name === '004-comment-review-indexes');
  assert.equal(m004.status, 'applied');
  assert.equal(m004.result.dryRun, false);

  // Индексы comments к моменту 004 уже создала миграция 003 — она вызывает
  // Comment.createIndexes() и синхронизирует всю схему. Поэтому план 004 по
  // comments пуст, и итоговое состояние проверяем по фактическим индексам.
  // Reviews до 004 не индексируются никем: их план проверяем явно.
  const toCreate = createdKeysOf(m004.result);
  for (const expected of NEW_REVIEW_INDEXES) {
    assert.ok(
      toCreate.has(keyOf({ key: expected })),
      `004 не планирует создать ${keyOf({ key: expected })}, план: ${[...toCreate].join('; ')}`
    );
  }


  const commentKeys = new Set((await listIndexes(Comment)).map(keyOf));
  for (const expected of EXPECTED_COMMENT_INDEXES) {
    assert.ok(
      commentKeys.has(keyOf({ key: expected })),
      `нет индекса comments ${keyOf({ key: expected })}, есть: ${[...commentKeys].join('; ')}`
    );
  }

  const reviewKeys = new Set((await listIndexes(Review)).map(keyOf));
  for (const expected of EXPECTED_REVIEW_INDEXES) {
    assert.ok(
      reviewKeys.has(keyOf({ key: expected })),
      `нет индекса reviews ${keyOf({ key: expected })}, есть: ${[...reviewKeys].join('; ')}`
    );
  }
});

test('004 не удаляет индексы, которых нет в схеме', async () => {
  // Ручной индекс под конкретный запрос — ровно то, что syncIndexes снёс бы.
  await Comment.collection.createIndex({ text: 1 }, { name: 'manual_comment_text' });

  const results = await runMigrations({ logger: silent });
  const m004 = results.find(item => item.name === '004-comment-review-indexes');
  assert.equal(m004.status, 'applied');
  assert.ok(
    m004.result.toDrop.includes('manual_comment_text'),
    'diffIndexes должен показать ручной индекс в toDrop'
  );

  const indexes = await listIndexes(Comment);
  assert.ok(
    indexes.some(index => index.name === 'manual_comment_text'),
    'миграция удалила ручной индекс'
  );
});

test('dry-run не создаёт индексы и не пишет манифест', async () => {
  const results = await runMigrations({ dryRun: true, logger: silent });
  assert.equal(results.length, 14);
  assert.ok(results.every(item => item.status === 'dry-run'));
  assert.equal(results[0].status, 'dry-run');
  assert.equal(results[1].status, 'dry-run');
  assert.equal(results[2].status, 'dry-run');
  assert.equal(results[3].status, 'dry-run');
  assert.equal(results[4].status, 'dry-run');
  assert.equal(results[5].status, 'dry-run');
  assert.equal(results[6].status, 'dry-run');
  assert.equal(results[11].status, 'dry-run');
  assert.equal(results[12].status, 'dry-run');

  const m004 = results.find(item => item.name === '004-comment-review-indexes');
  const toCreate = createdKeysOf(m004.result);
  for (const expected of [...NEW_COMMENT_INDEXES, ...NEW_REVIEW_INDEXES]) {
    assert.ok(
      toCreate.has(keyOf({ key: expected })),
      `dry-run не показал ${keyOf({ key: expected })} в toCreate`
    );
  }
  assert.deepEqual(await listIndexes(), []);
  assert.deepEqual(await listIndexes(Comment), []);
  assert.deepEqual(await listIndexes(Review), []);
  assert.equal(
    await mongoose.connection.db.collection('migrations').countDocuments(),
    0
  );
});

// B-FILM/P4: 005 создаёт ровно два индекса под страницы персоны/студии.
// Схема объявляет те же индексы, поэтому проверяем миграцию в изоляции:
// коллекция пуста, 001/002 не запускаем.
test('005 создаёт индексы под credits/studios и повторный запуск — no-op', async () => {
  const migration = require('../migrations/005-bfilm-credit-indexes');

  const dryRun = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dryRun.toCreate.length, 2);
  assert.deepEqual(await listIndexes(), [], 'dry-run не должен создавать индексы');

  const applied = await migration.up({ logger: silent });
  assert.deepEqual(
    applied.created.slice().sort(),
    ['credits.tmdbPersonId_1', 'studios.tmdbId_1']
  );

  const keys = new Set((await listIndexes()).map(keyOf));
  assert.ok(keys.has('credits.tmdbPersonId:1'));
  assert.ok(keys.has('studios.tmdbId:1'));

  const again = await migration.up({ logger: silent });
  assert.deepEqual(again.toCreate, [], 'повторный apply не должен ничего создавать');
  assert.deepEqual(again.created, []);
});

// apply не должен трогать документы даже там, где stats заведомо разошёлся.
test('apply 002 синхронизирует индексы, но не пересчитывает stats', async () => {
  const film = await Film.create({
    tmdbId: 3_000_001,
    title: 'Не пересчитывать',
    stats: {
      averageTechnical: 99,
      averageCombined: 98,
      averageVibe: 97,
      votesCount: 42,
      vibesCount: 0,
      fullCount: 0,
      updatedAt: null
    }
  });

  const results = await runMigrations({ logger: silent });
  const m002 = results.find(item => item.name === '002-film-stats');
  assert.equal(m002.status, 'applied');
  assert.ok(Array.isArray(m002.result.toDrop));

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 99);
  assert.equal(stored.stats.votesCount, 42);
});

test('dry-run 002 показывает отчёт reconcile, но не пишет stats', async () => {
  const film = await Film.create({
    tmdbId: 3_000_002,
    title: 'Только отчёт',
    stats: {
      averageTechnical: 99,
      averageCombined: 98,
      averageVibe: 97,
      votesCount: 42,
      vibesCount: 0,
      fullCount: 0,
      updatedAt: null
    }
  });

  const results = await runMigrations({ dryRun: true, logger: silent });
  const m002 = results.find(item => item.name === '002-film-stats');
  assert.equal(m002.status, 'dry-run');
  assert.equal(m002.result.stats.mismatched, 1);
  assert.equal(m002.result.stats.fixed, 0);

  const stored = await Film.findById(film._id).lean();
  assert.equal(stored.stats.averageTechnical, 99);
  assert.equal(stored.stats.votesCount, 42);
});

// 006: старые документы не имеют titleLower. Индекс без backfill находил бы
// только новые фильмы, поэтому сначала проверяем заполнение, потом индекс.
test('006 заполняет titleLower и создаёт индекс; повторный apply — no-op', async () => {
  const migration = require('../migrations/006-film-title-lower');

  await Film.collection.insertMany([
    { tmdbId: 4_000_001, title: 'Alpha', year: 2001, createdAt: new Date() },
    { tmdbId: 4_000_002, title: 'Бета', year: 2002, createdAt: new Date() },
    { tmdbId: 4_000_003, title: 'Gamma', titleLower: 'gamma', year: 2003, createdAt: new Date() }
  ]);

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dry.matched, 2);
  assert.deepEqual(dry.toCreate, [{ titleLower: 1, _id: 1 }]);
  assert.equal(
    (await listIndexes()).some(index => keyOf(index) === 'titleLower:1,_id:1'),
    false,
    'dry-run не должен создавать индекс'
  );

  const applied = await migration.up({ logger: silent });
  assert.equal(applied.matched, 2);
  assert.equal(applied.modified, 2);
  assert.deepEqual(applied.created, ['titleLower_1__id_1']);

  const raw = await Film.collection
    .find({}, { projection: { title: 1, titleLower: 1 } })
    .toArray();
  const byTitle = Object.fromEntries(raw.map(doc => [doc.title, doc.titleLower]));
  assert.equal(byTitle.Alpha, 'alpha');
  assert.equal(byTitle['Бета'], 'бета');
  assert.equal(byTitle.Gamma, 'gamma');

  const keys = new Set((await listIndexes()).map(keyOf));
  assert.ok(keys.has('titleLower:1,_id:1'));

  const again = await migration.up({ logger: silent });
  assert.equal(again.matched, 0);
  assert.deepEqual(again.toCreate, []);
  assert.deepEqual(again.created, []);
});

// 007: partial-индекс должен индексировать только true. Если миграция создаст
// обычный индекс, тест на partialFilterExpression поймает расхождение со схемой.
test('008 заполняет originalTitleLower и nameLower и строит индексы', async () => {
  const migration = require('../migrations/008-search-indexes');

  // Сырые документы в обход хуков модели: миграция обязана починить уже
  // лежащие строки, а не только те, что создаются через save().
  await Film.collection.insertMany([
    { tmdbId: 5_000_001, title: 'Старый фильм', originalTitle: 'Old Film', createdAt: new Date() },
    { tmdbId: 5_000_002, title: 'Без оригинала', createdAt: new Date() }
  ]);
  await Person.collection.insertMany([
    { name: 'Иван Петров', createdAt: new Date() },
    { name: 'Без хука', nameLower: 'без хука', createdAt: new Date() }
  ]);

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dry.films.matched, 1);
  assert.equal(dry.persons.matched, 1);
  assert.ok(dry.films.toCreate.some(index => keyOf({ key: index }) === 'originalTitleLower:1'));
  assert.equal(
    (await listIndexes(Person)).some(index => keyOf(index) === 'nameLower:1'),
    false,
    'dry-run не должен создавать индекс nameLower'
  );

  const applied = await migration.up({ logger: silent });
  assert.equal(applied.films.modified, 1);
  assert.equal(applied.persons.modified, 1);

  const film = await Film.collection.findOne({ tmdbId: 5_000_001 });
  assert.equal(film.originalTitleLower, 'old film');
  const person = await Person.collection.findOne({ name: 'Иван Петров' });
  assert.equal(person.nameLower, 'иван петров');

  assert.ok(new Set((await listIndexes(Film)).map(keyOf)).has('originalTitleLower:1'));
  assert.ok(new Set((await listIndexes(Person)).map(keyOf)).has('nameLower:1'));
});

test('007 создаёт partial-индекс hideFromFeed и totalPoints; повторный apply — no-op', async () => {
  const migration = require('../migrations/007-user-read-indexes');

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dry.toCreate.length, 2);
  assert.deepEqual(await listIndexes(User), [], 'dry-run не должен создавать индексы');

  const applied = await migration.up({ logger: silent });
  assert.deepEqual(
    applied.created.slice().sort(),
    ['privacy.hideFromFeed_1', 'totalPoints_-1']
  );

  const indexes = await listIndexes(User);
  const feed = indexes.find(index => keyOf(index) === 'privacy.hideFromFeed:1');
  assert.deepEqual(feed.partialFilterExpression, { 'privacy.hideFromFeed': true });
  assert.ok(indexes.some(index => keyOf(index) === 'totalPoints:-1'));

  const again = await migration.up({ logger: silent });
  assert.deepEqual(again.toCreate, []);
  assert.deepEqual(again.created, []);
});

// 009: уникальность элемента списка и слота favorites — контракт, а не
// оптимизация. Проверяем именно unique-флаги, иначе дубли пройдут молча.
test('009 создаёт индексы списков и favorites; повторный apply — no-op', async () => {
  const migration = require('../migrations/009-lists-favorites-indexes');

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dry.lists.toCreate.length, 4);
  assert.equal(dry.listitems.toCreate.length, 3);
  assert.equal(dry.favorites.toCreate.length, 3);
  assert.deepEqual(await listIndexes(Favorite), [], 'dry-run не должен создавать индексы');

  const applied = await migration.up({ logger: silent });
  assert.equal(applied.listitems.created.length, 3);
  assert.equal(applied.favorites.created.length, 3);

  const itemKeys = new Map((await listIndexes(ListItem)).map(index => [keyOf(index), index]));
  assert.equal(itemKeys.get('listId:1,filmId:1').unique, true);
  assert.equal(itemKeys.has('listId:1,position:1'), true);

  const favoriteKeys = new Map((await listIndexes(Favorite)).map(index => [keyOf(index), index]));
  assert.equal(favoriteKeys.get('userId:1,slot:1').unique, true);
  assert.equal(favoriteKeys.get('userId:1,filmId:1').unique, true);

  const again = await migration.up({ logger: silent });
  assert.deepEqual(again.lists.toCreate, []);
  assert.deepEqual(again.listitems.toCreate, []);
  assert.deepEqual(again.favorites.toCreate, []);
  assert.deepEqual(again.lists.created, []);
  assert.deepEqual(again.listitems.created, []);
  assert.deepEqual(again.favorites.created, []);
});

// 010: TTL брошенных превью. Без индекса коллекция importjobs растёт
// бесконечно; индекс по userId нужен для истории импортов пользователя.
test('010 создаёт индексы import jobs; повторный apply — no-op', async () => {
  const migration = require('../migrations/010-list-import-jobs');

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dry.importjobs.toCreate.length, 2);
  assert.deepEqual(await listIndexes(ImportJob), [], 'dry-run не должен создавать индексы');

  const applied = await migration.up({ logger: silent });
  assert.equal(applied.importjobs.created.length, 2);

  const keys = new Map((await listIndexes(ImportJob)).map(index => [keyOf(index), index]));
  assert.equal(keys.get('expiresAt:1').expireAfterSeconds, 0, 'TTL превью должен чистить базу');
  assert.ok(keys.has('userId:1,createdAt:-1'));

  const again = await migration.up({ logger: silent });
  assert.deepEqual(again.importjobs.toCreate, []);
  assert.deepEqual(again.importjobs.created, []);
});

// 012: разметка полноты документа по credits. Без неё фильтр { detailLevel:
// 'full' } не находит старые документы, а индекс пула кандидатов не создан.
test('012 размечает detailLevel/enrichedAt и создаёт индекс; повтор — no-op', async () => {
  const migration = require('../migrations/012-film-detail-level');
  const createdAt = new Date('2020-02-03T04:05:06.000Z');

  await Film.collection.insertMany([
    { tmdbId: 6_000_001, title: 'С credits и датой', credits: [{ name: 'Актёр', creditType: 'cast' }], createdAt },
    { tmdbId: 6_000_002, title: 'С credits без даты', credits: [{ name: 'Актёр', creditType: 'cast' }] },
    { tmdbId: 6_000_003, title: 'Пустой credits', credits: [], createdAt },
    { tmdbId: 6_000_004, title: 'Без credits', createdAt }
  ]);

  assert.equal(
    await Film.collection.countDocuments({ detailLevel: { $exists: true } }),
    0,
    'старые документы не имеют detailLevel до миграции'
  );

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dry.full, 2);
  assert.equal(dry.lite, 2);
  assert.deepEqual(dry.toCreate, [{ detailLevel: 1, tmdbPopularity: -1 }]);
  assert.equal(
    (await listIndexes()).some(index => keyOf(index) === 'detailLevel:1,tmdbPopularity:-1'),
    false,
    'dry-run не должен создавать индекс'
  );
  assert.equal(await Film.collection.countDocuments({ detailLevel: { $exists: true } }), 0);

  const applied = await migration.up({ logger: silent });
  assert.equal(applied.fullModified, 2);
  assert.equal(applied.liteModified, 2);
  assert.deepEqual(applied.created, ['detailLevel_1_tmdbPopularity_-1']);
  assert.ok(new Set((await listIndexes()).map(keyOf)).has('detailLevel:1,tmdbPopularity:-1'));

  const fullWithDate = await Film.collection.findOne({ tmdbId: 6_000_001 });
  const fullWithoutDate = await Film.collection.findOne({ tmdbId: 6_000_002 });
  const liteEmpty = await Film.collection.findOne({ tmdbId: 6_000_003 });
  const liteMissing = await Film.collection.findOne({ tmdbId: 6_000_004 });

  assert.equal(fullWithDate.detailLevel, 'full');
  assert.equal(fullWithDate.enrichedAt.getTime(), createdAt.getTime());
  assert.equal(fullWithoutDate.detailLevel, 'full');
  assert.ok(fullWithoutDate.enrichedAt instanceof Date, 'без createdAt enrichedAt — момент миграции');
  assert.equal(liteEmpty.detailLevel, 'lite');
  assert.equal(liteMissing.detailLevel, 'lite');
  assert.equal(liteEmpty.enrichedAt, undefined);
  assert.equal(liteMissing.enrichedAt, undefined);

  const again = await migration.up({ logger: silent });
  assert.equal(again.full, 0);
  assert.equal(again.lite, 0);
  assert.equal(again.fullModified, 0);
  assert.equal(again.liteModified, 0);
  assert.deepEqual(again.toCreate, []);
  assert.deepEqual(again.created, []);
});

// 013: курсор гостевого пула не должен сортировать 50k документов. Проверяем
// только два новых индекса и идемпотентность; dry-run ничего не создаёт.
test('013 создаёт индексы гостевого пула и повторный apply — no-op', async () => {
  const migration = require('../migrations/013-film-guest-pool-indexes');

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.deepEqual(dry.toCreate, [
    { 'stats.votesCount': -1 },
    { 'stats.vibesCount': -1 }
  ]);
  assert.deepEqual(await listIndexes(), [], 'dry-run не должен создавать индексы');

  const applied = await migration.up({ logger: silent });
  assert.deepEqual(
    applied.created.slice().sort(),
    ['stats.vibesCount_-1', 'stats.votesCount_-1']
  );

  const keys = new Set((await listIndexes()).map(keyOf));
  assert.ok(keys.has('stats.votesCount:-1'));
  assert.ok(keys.has('stats.vibesCount:-1'));

  const again = await migration.up({ logger: silent });
  assert.deepEqual(again.toCreate, [], 'повторный apply не должен ничего создавать');
  assert.deepEqual(again.created, []);
});

// 011: витрина «От редакции» не должна сканировать всю коллекцию lists.
test('011 создаёт индекс официальных списков; повторный apply — no-op', async () => {
  const migration = require('../migrations/011-list-official-index');

  const dry = await migration.up({ dryRun: true, logger: silent });
  assert.equal(dry.lists.toCreate.length, 1);
  assert.deepEqual(await listIndexes(List), [], 'dry-run не должен создавать индексы');

  const applied = await migration.up({ logger: silent });
  assert.equal(applied.lists.created.length, 1);

  const keys = new Map((await listIndexes(List)).map(index => [keyOf(index), index]));
  assert.ok(keys.has('isOfficial:1,isPublic:1,updatedAt:-1'));

  const again = await migration.up({ logger: silent });
  assert.deepEqual(again.lists.toCreate, []);
  assert.deepEqual(again.lists.created, []);
});

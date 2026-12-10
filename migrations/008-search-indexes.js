// Миграция 008: денормализованные поля и индексы под единый поиск.
//
// DECISION: 008-search-indexes — поиск по оригинальному названию и по имени
// человека не может идти регистронезависимым regex: btree-индекс такое условие
// не покрывает. Поэтому появляются originalTitleLower (Film) и nameLower
// (Person), а по ним строятся индексы. titleLower и его составной индекс уже
// заведены миграцией 006; здесь они проверяются, чтобы база, пропустившая 006,
// всё равно получила нужный индекс.
//
// DECISION: сначала backfill, потом индекс. Индекс, построенный до заполнения,
// на время миграции содержал бы null-ключи, и поиск не находил бы старые
// документы. Это тот же порядок, что в 006.
//
// DECISION: lower-case считаем в JS, а не $toLower: MongoDB гарантирует $toLower
// только для ASCII, кириллица осталась бы в верхнем регистре и навсегда
// расходилась бы с pre-validate хуком моделей.
//
// DECISION: не syncIndexes. Коллекция films может нести ручные индексы под
// инцидент; миграция добавляет только недостающие ключи и не удаляет чужие.
//
// Как перейти на Atlas Search (если база переедет в Atlas): создать индекс
// `films_search` с mappings для title/originalTitle (analyzer russian), затем
// заменить в src/services/search.js выборки titles на $search.compound
// (must: text, should: fuzzy maxEdits:1) и оставить Mongo-фолбэк. Контракт
// /api/search при этом не меняется — меняется только внутренний запрос.
const Film = require('../src/models/Film');
const Person = require('../src/models/Person');

const name = '008-search-indexes';

const FILM_INDEXES = [
  { titleLower: 1, _id: 1 },
  { originalTitleLower: 1 }
];
const PERSON_INDEXES = [
  { nameLower: 1 }
];

const BATCH_SIZE = 500;

function keySignature(keys = {}) {
  return Object.entries(keys)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

function formatIndexes(indexes) {
  if (!indexes.length) return '(нет)';
  return indexes
    .map(index => `${index.name} {${keySignature(index.key)}}`)
    .join('; ');
}

async function listIndexes(collection, logger) {
  try {
    return await collection.indexes();
  } catch (error) {
    // Коллекции ещё нет — не ошибка: backfill и createIndex её создадут.
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция ${collection.collectionName} ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function backfill(collection, sourceField, targetField, { dryRun }) {
  const cursor = collection.find(
    {},
    { projection: { [sourceField]: 1, [targetField]: 1 } }
  );

  let matched = 0;
  let modified = 0;
  let ops = [];

  const flush = async () => {
    if (dryRun || ops.length === 0) {
      ops = [];
      return;
    }
    const result = await collection.bulkWrite(ops, { ordered: false });
    modified += result.modifiedCount;
    ops = [];
  };

  for await (const doc of cursor) {
    if (typeof doc[sourceField] !== 'string') continue;

    const expected = doc[sourceField].toLowerCase();
    if (doc[targetField] === expected) continue;

    matched += 1;
    if (!dryRun) {
      ops.push({
        updateOne: {
          filter: { _id: doc._id },
          update: { $set: { [targetField]: expected } }
        }
      });
    }
    if (ops.length >= BATCH_SIZE) await flush();
  }
  await flush();

  return { matched, modified };
}

async function ensureIndexes(collection, indexes, { dryRun, logger }) {
  const before = await listIndexes(collection, logger);
  const existing = new Set(before.map(index => keySignature(index.key)));
  const toCreate = indexes.filter(index => !existing.has(keySignature(index)));

  if (dryRun) return { before, toCreate, created: [] };

  for (const index of toCreate) {
    await collection.createIndex(index);
  }

  const after = await listIndexes(collection, logger);
  const created = after
    .filter(index => toCreate.some(key => keySignature(index.key) === keySignature(key)))
    .map(index => index.name);

  return { before, toCreate, created };
}

async function up({ dryRun = false, logger = console } = {}) {
  const filmBackfill = await backfill(
    Film.collection, 'originalTitle', 'originalTitleLower', { dryRun }
  );
  logger.log(`[${name}] films без актуального originalTitleLower: ${filmBackfill.matched}`);

  const personBackfill = await backfill(
    Person.collection, 'name', 'nameLower', { dryRun }
  );
  logger.log(`[${name}] persons без актуального nameLower: ${personBackfill.matched}`);

  const filmIndexes = await ensureIndexes(Film.collection, FILM_INDEXES, { dryRun, logger });
  const personIndexes = await ensureIndexes(Person.collection, PERSON_INDEXES, { dryRun, logger });

  logger.log(`[${name}] создано индексов films: ${filmIndexes.created.length ? filmIndexes.created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] создано индексов persons: ${personIndexes.created.length ? personIndexes.created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] индексы films после: ${formatIndexes(await listIndexes(Film.collection, logger))}`);
  logger.log(`[${name}] индексы persons после: ${formatIndexes(await listIndexes(Person.collection, logger))}`);

  return {
    dryRun,
    films: { ...filmBackfill, ...filmIndexes },
    persons: { ...personBackfill, ...personIndexes }
  };
}

module.exports = { name, up, FILM_INDEXES, PERSON_INDEXES };
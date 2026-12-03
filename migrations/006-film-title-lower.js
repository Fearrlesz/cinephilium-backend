// Миграция 006: titleLower и индекс под поиск/сортировку каталога.
//
// GET /api/films?q= раньше делал регистронезависимый regex по title. Такой
// запрос не может использовать btree-индекс: COLLSCAN по всей коллекции films.
// Теперь каталог ищет по префиксу titleLower, а sort=title идёт по
// {titleLower, _id} — один индекс обслуживает и фильтр, и порядок.
//
// DECISION: backfill и индекс в одной миграции. Индекс, созданный до backfill,
// на время миграции содержал бы null-ключи у старых документов, а поиск по ним
// не находил бы фильмы. Сначала заполняем поле, потом строим индекс.
//
// DECISION: lower-case считаем в JS, а не $toLower. MongoDB гарантирует
// $toLower только для ASCII; кириллица («Бета») остаётся в верхнем регистре,
// и миграция навсегда расходилась бы с pre-validate хуком Film. Курсор и
// bulkWrite пачками дают ту же строку, что и String.prototype.toLowerCase().
//
// DECISION: не syncIndexes и не diffIndexes с удалением. 001 приводила
// коллекцию к схеме целиком; здесь нужен ровно один индекс, а ручные индексы
// под инцидент трогать нельзя.
const Film = require('../src/models/Film');

const name = '006-film-title-lower';

const INDEX_KEY = { titleLower: 1, _id: 1 };
const BATCH_SIZE = 500;

function expectedTitleLower(title) {
  return typeof title === 'string' ? title.toLowerCase() : null;
}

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

async function listIndexes(FilmModel, logger) {
  try {
    return await FilmModel.collection.indexes();
  } catch (error) {
    // Коллекции ещё нет — не ошибка: backfill и createIndex её создадут.
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция films ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function backfill(FilmModel, { dryRun }) {
  const cursor = FilmModel.collection.find(
    {},
    { projection: { title: 1, titleLower: 1 } }
  );

  let matched = 0;
  let modified = 0;
  let ops = [];

  const flush = async () => {
    if (dryRun || ops.length === 0) {
      ops = [];
      return;
    }
    const result = await FilmModel.collection.bulkWrite(ops, { ordered: false });
    modified += result.modifiedCount;
    ops = [];
  };

  for await (const doc of cursor) {
    const expected = expectedTitleLower(doc.title);
    if (expected === null || doc.titleLower === expected) continue;

    matched += 1;
    if (!dryRun) {
      ops.push({
        updateOne: {
          filter: { _id: doc._id },
          update: { $set: { titleLower: expected } }
        }
      });
    }
    if (ops.length >= BATCH_SIZE) await flush();
  }
  await flush();

  return { matched, modified };
}

async function up({ dryRun = false, logger = console, FilmModel = Film } = {}) {
  const before = await listIndexes(FilmModel, logger);
  logger.log(`[${name}] индексы до: ${formatIndexes(before)}`);

  const { matched, modified } = await backfill(FilmModel, { dryRun });
  logger.log(`[${name}] документов без актуального titleLower: ${matched}`);

  const hasIndex = before.some(index => keySignature(index.key) === keySignature(INDEX_KEY));

  if (dryRun) {
    return {
      dryRun: true,
      before,
      matched,
      toCreate: hasIndex ? [] : [INDEX_KEY],
      created: []
    };
  }

  if (!hasIndex) {
    await FilmModel.collection.createIndex(INDEX_KEY);
  }

  const after = await listIndexes(FilmModel, logger);
  const created = hasIndex ? [] : after
    .filter(index => keySignature(index.key) === keySignature(INDEX_KEY))
    .map(index => index.name);

  logger.log(`[${name}] заполнено документов: ${modified}`);
  logger.log(`[${name}] создано: ${created.length ? created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] индексы после: ${formatIndexes(after)}`);

  return {
    dryRun: false,
    before,
    after,
    matched,
    modified,
    toCreate: hasIndex ? [] : [INDEX_KEY],
    created
  };
}

module.exports = { name, up, INDEX_KEY };

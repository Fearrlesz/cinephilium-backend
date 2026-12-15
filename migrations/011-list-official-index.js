// Миграция 011: индекс официальных списков редакции.
//
// DECISION: isOfficial — новый флаг. На проде Mongoose autoIndex выключен после
// 002, поэтому индекс создаётся миграцией, а не только схемой: иначе витрина
// `/lists/official` и общий каталог сортировали бы коллекцию целиком.
//
// DECISION: старые документы не бэкфиллим. Отсутствие поля означает false, а
// официальным список делает только явное действие админа.
//
// DECISION: не syncIndexes: в коллекции могут быть ручные индексы, миграция
// только добавляет недостающие.
const List = require('../src/models/List');

const name = '011-list-official-index';

const LIST_INDEXES = [
  { key: { isOfficial: 1, isPublic: 1, updatedAt: -1 } }
];

function keySignature(keys = {}) {
  return Object.entries(keys)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

async function listIndexes(collection, logger) {
  try {
    return await collection.indexes();
  } catch (error) {
    // Коллекции ещё нет — createIndex её создаст.
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция ${collection.collectionName} ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function up({ dryRun = false, logger = console } = {}) {
  const before = await listIndexes(List.collection, logger);
  const byKey = new Map(before.map(index => [keySignature(index.key), index]));
  const toCreate = LIST_INDEXES.filter(definition => !byKey.has(keySignature(definition.key)));

  if (dryRun) {
    logger.log(`[${name}] dry-run: индексов lists к созданию: ${toCreate.length}`);
    return { dryRun, lists: { before, toCreate, created: [] } };
  }

  for (const definition of toCreate) {
    await List.collection.createIndex(definition.key, definition.options || {});
  }

  const after = await listIndexes(List.collection, logger);
  const created = after
    .filter(index => toCreate.some(definition => keySignature(definition.key) === keySignature(index.key)))
    .map(index => index.name);

  logger.log(`[${name}] создано индексов lists: ${created.length ? created.join(', ') : '(нет)'}`);
  return { dryRun, lists: { before, toCreate, created } };
}

module.exports = { name, up, LIST_INDEXES };

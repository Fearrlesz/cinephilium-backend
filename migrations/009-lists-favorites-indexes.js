// Миграция 009: индексы списков фильмов и любимых фильмов.
//
// DECISION: индексы коллекций lists/listitems/favorites создаются миграцией, а
// не только схемой. На проде Mongoose-схема индексы не строит (autoIndex выключен
// после 002), поэтому без миграции новые коллекции остались бы без уникальных
// ключей: один фильм мог бы дважды попасть в список, а favorites — занять два
// слота одним и тем же фильмом.
//
// DECISION: уникальные индексы (listId, filmId) и (userId, slot)/(userId, filmId)
// — основа корректности, а не оптимизация. Перестановка элементов на время
// допускает одинаковые position, поэтому (listId, position) намеренно НЕ
// уникален.
//
// DECISION: не syncIndexes. В коллекциях могут быть ручные индексы под
// инцидент; миграция только добавляет недостающие и пересоздаёт ключ, если у
// него разошлись unique-опции.
const List = require('../src/models/List');
const ListItem = require('../src/models/ListItem');
const Favorite = require('../src/models/Favorite');

const name = '009-lists-favorites-indexes';

const LIST_INDEXES = [
  { key: { ownerId: 1, updatedAt: -1 } },
  { key: { isPublic: 1, updatedAt: -1 } },
  { key: { isFeatured: 1, isPublic: 1, updatedAt: -1 } },
  { key: { curatorId: 1 } }
];

const LIST_ITEM_INDEXES = [
  { key: { listId: 1, filmId: 1 }, options: { unique: true } },
  { key: { listId: 1, position: 1 } },
  { key: { filmId: 1 } }
];

const FAVORITE_INDEXES = [
  { key: { userId: 1, slot: 1 }, options: { unique: true } },
  { key: { userId: 1, filmId: 1 }, options: { unique: true } },
  { key: { userId: 1 } }
];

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
    // Коллекции ещё нет — createIndex её создаст.
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция ${collection.collectionName} ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function ensureIndexes(collection, definitions, { dryRun, logger }) {
  const before = await listIndexes(collection, logger);
  const byKey = new Map(before.map(index => [keySignature(index.key), index]));

  const toCreate = [];
  const toRecreate = [];

  for (const definition of definitions) {
    const signature = keySignature(definition.key);
    const existing = byKey.get(signature);
    const expectedUnique = definition.options?.unique === true;

    if (!existing) {
      toCreate.push(definition);
      continue;
    }

    // Ключ совпал, но unique-опция разошлась — createIndex упал бы с
    // IndexOptionsConflict. Пересоздаём индекс, сначала удалив старый.
    if (Boolean(existing.unique) !== expectedUnique) {
      toRecreate.push({ definition, existing });
    }
  }

  if (dryRun) {
    return { before, toCreate, toRecreate, created: [] };
  }

  for (const { existing } of toRecreate) {
    await collection.dropIndex(existing.name);
  }

  for (const definition of [...toCreate, ...toRecreate.map(item => item.definition)]) {
    await collection.createIndex(definition.key, definition.options || {});
  }

  const after = await listIndexes(collection, logger);
  const created = after
    .filter(index => [...toCreate, ...toRecreate.map(item => item.definition)]
      .some(definition => keySignature(definition.key) === keySignature(index.key)))
    .map(index => index.name);

  return { before, toCreate, toRecreate, created };
}

async function up({ dryRun = false, logger = console } = {}) {
  const lists = await ensureIndexes(List.collection, LIST_INDEXES, { dryRun, logger });
  const items = await ensureIndexes(ListItem.collection, LIST_ITEM_INDEXES, { dryRun, logger });
  const favorites = await ensureIndexes(Favorite.collection, FAVORITE_INDEXES, { dryRun, logger });

  logger.log(`[${name}] создано индексов lists: ${lists.created.length ? lists.created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] создано индексов listitems: ${items.created.length ? items.created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] создано индексов favorites: ${favorites.created.length ? favorites.created.join(', ') : '(нет)'}`);

  if (!dryRun) {
    logger.log(`[${name}] индексы lists после: ${formatIndexes(await listIndexes(List.collection, logger))}`);
    logger.log(`[${name}] индексы listitems после: ${formatIndexes(await listIndexes(ListItem.collection, logger))}`);
    logger.log(`[${name}] индексы favorites после: ${formatIndexes(await listIndexes(Favorite.collection, logger))}`);
  }

  return {
    dryRun,
    lists,
    listitems: items,
    favorites
  };
}

module.exports = {
  name,
  up,
  LIST_INDEXES,
  LIST_ITEM_INDEXES,
  FAVORITE_INDEXES
};

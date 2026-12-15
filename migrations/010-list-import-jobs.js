// Миграция 010: индексы коллекции importjobs.
//
// DECISION: индексы создаются миграцией, а не только схемой. На проде autoIndex
// выключен после 002, поэтому без этой миграции importjobs осталась бы без
// TTL-индекса: брошенные превью копились бы в базе. TTL не влияет на
// корректность импорта, но без него коллекция растёт бесконечно.
//
// DECISION: TTL 30 минут задаётся в схеме ImportJob; здесь важен сам индекс по
// expiresAt с expireAfterSeconds: 0. Второй индекс — «мои импорты» — нужен,
// чтобы список последних превью не сканировал коллекцию.
//
// DECISION: не syncIndexes: в коллекции могут быть ручные индексы, миграция
// только добавляет недостающие.
const ImportJob = require('../src/models/ImportJob');

const name = '010-list-import-jobs';

const IMPORT_JOB_INDEXES = [
  { key: { userId: 1, createdAt: -1 } },
  { key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } }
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
    if (!existing) {
      toCreate.push(definition);
      continue;
    }

    // TTL-опция не входит в уникальность ключа, но при расхождении
    // expireAfterSeconds индекс нужно пересоздать.
    const expectedTtl = definition.options?.expireAfterSeconds;
    if (expectedTtl !== undefined && existing.expireAfterSeconds !== expectedTtl) {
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
  const result = await ensureIndexes(ImportJob.collection, IMPORT_JOB_INDEXES, { dryRun, logger });

  logger.log(
    `[${name}] создано индексов importjobs: ` +
    `${result.created.length ? result.created.join(', ') : '(нет)'}`
  );
  if (!dryRun) {
    logger.log(`[${name}] индексы importjobs после: ${formatIndexes(await listIndexes(ImportJob.collection, logger))}`);
  }

  return { dryRun, importjobs: result };
}

module.exports = {
  name,
  up,
  IMPORT_JOB_INDEXES
};

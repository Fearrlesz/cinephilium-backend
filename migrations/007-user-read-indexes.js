// Миграция 007: индексы чтения пользователей для ленты и топа.
//
// GET /api/events выбирает авторов с privacy.hideFromFeed: true, а
// GET /api/top/users сортирует по totalPoints. Без индексов оба запроса идут
// COLLSCAN'ом по users (плюс blocking sort в топе), и это растёт вместе с базой.
//
// DECISION: для hideFromFeed — partial-индекс по true. Запрос ищет только
// включивших флаг; индексировать false/отсутствие поля незачем, это раздувает
// индекс на всех пользователях.
//
// DECISION: не syncIndexes: он удалил бы ручные индексы, которых нет в схеме.
// Миграция создаёт только недостающие индексы и не трогает остальные.
const { isDeepStrictEqual } = require('node:util');
const User = require('../src/models/User');

const name = '007-user-read-indexes';

const WANTED = [
  {
    key: { 'privacy.hideFromFeed': 1 },
    options: { partialFilterExpression: { 'privacy.hideFromFeed': true } }
  },
  {
    key: { totalPoints: -1 },
    options: {}
  }
];

function keySignature(keys = {}) {
  return Object.entries(keys)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

function sameIndex(index, wanted) {
  return keySignature(index.key) === keySignature(wanted.key)
    && isDeepStrictEqual(index.partialFilterExpression, wanted.options.partialFilterExpression);
}

function formatIndexes(indexes) {
  if (!indexes.length) return '(нет)';
  return indexes
    .map(index => {
      const partial = index.partialFilterExpression
        ? ` partial=${JSON.stringify(index.partialFilterExpression)}`
        : '';
      return `${index.name} {${keySignature(index.key)}}${partial}`;
    })
    .join('; ');
}

async function listIndexes(UserModel, logger) {
  try {
    return await UserModel.collection.indexes();
  } catch (error) {
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция users ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function up({ dryRun = false, logger = console, UserModel = User } = {}) {
  const before = await listIndexes(UserModel, logger);
  const missing = WANTED.filter(wanted => !before.some(index => sameIndex(index, wanted)));

  logger.log(`[${name}] индексы до: ${formatIndexes(before)}`);
  logger.log(
    `[${name}] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `создать [${missing.map(wanted => `{${keySignature(wanted.key)}}`).join('; ') || 'нет'}]`
  );

  if (dryRun) {
    return {
      dryRun: true,
      before,
      toCreate: missing.map(wanted => wanted.key),
      created: []
    };
  }

  for (const wanted of missing) {
    // Индекс с тем же ключом, но другими опциями createIndex не заменит:
    // он бросит IndexOptionsConflict. Такую ситуацию не разрешаем молча —
    // ручные индексы принадлежат владельцу базы (тот же принцип, что в 004).
    await UserModel.collection.createIndex(wanted.key, wanted.options);
  }

  const after = await listIndexes(UserModel, logger);
  const created = after
    .filter(index => WANTED.some(wanted => sameIndex(index, wanted)))
    .filter(index => !before.some(old => old.name === index.name))
    .map(index => index.name);

  logger.log(`[${name}] создано: ${created.length ? created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] индексы после: ${formatIndexes(after)}`);

  return {
    dryRun: false,
    before,
    after,
    toCreate: missing.map(wanted => wanted.key),
    created
  };
}

module.exports = { name, up, WANTED };

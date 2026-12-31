// Миграция 014: дата становления полной оценки (Rating.fullRatedAt) и индекс
// под выборку полных оценок за календарный год («Итоги года»).
//
// DECISION: год полной оценки определяется моментом, когда она стала полной, а
// не createdAt: vibe мог быть поставлен в декабре, а апгрейд до 15 критериев —
// уже в январе. Для всех существующих полных оценок проставляем fullRatedAt =
// createdAt (другой исторической даты у нас нет); новые записи заполняют поле в
// Rating (pre-save) и в POST /api/ratings. Повторный запуск — no-op.
//
// DECISION: индекс только добавляем через createIndex, не syncIndexes: на проде
// autoIndex выключен и ручные индексы трогать нельзя. Та же пара полей
// объявлена в src/models/Rating.js.
const Rating = require('../src/models/Rating');

const name = '014-rating-full-rated-at';

const INDEX_KEY = { completeness: 1, fullRatedAt: 1 };

function keySignature(keys = {}) {
  return Object.entries(keys)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

async function listIndexes(collection, logger) {
  try {
    return await collection.indexes();
  } catch (error) {
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция ratings ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function up({ dryRun = false, logger = console, RatingModel = Rating } = {}) {
  const collection = RatingModel.collection;
  const before = await listIndexes(collection, logger);

  const needsBackfill = {
    completeness: 'full',
    $or: [
      { fullRatedAt: { $exists: false } },
      { fullRatedAt: null }
    ]
  };

  const toBackfill = await collection.countDocuments(needsBackfill);
  const hasIndex = before.some(index => keySignature(index.key) === keySignature(INDEX_KEY));

  if (dryRun) {
    logger.log(
      `[${name}] dry-run: backfill=${toBackfill}, ` +
      `создать индекс=${hasIndex ? 0 : 1}`
    );
    return {
      dryRun: true,
      before,
      toBackfill,
      toCreate: hasIndex ? [] : [INDEX_KEY],
      created: []
    };
  }

  let backfilled = 0;
  if (toBackfill > 0) {
    const now = new Date();
    const result = await collection.updateMany(needsBackfill, [
      {
        $set: {
          fullRatedAt: { $ifNull: ['$createdAt', now] }
        }
      }
    ]);
    backfilled = result.modifiedCount || 0;
  }

  if (!hasIndex) {
    await collection.createIndex(INDEX_KEY);
  }

  const after = await listIndexes(collection, logger);
  const created = hasIndex ? [] : after
    .filter(index => keySignature(index.key) === keySignature(INDEX_KEY))
    .map(index => index.name);

  logger.log(
    `[${name}] backfill=${backfilled}, ` +
    `создано индексов=${created.length ? created.join(', ') : '(нет)'}`
  );

  return {
    dryRun: false,
    before,
    after,
    toBackfill,
    backfilled,
    toCreate: hasIndex ? [] : [INDEX_KEY],
    created
  };
}

module.exports = { name, up, INDEX_KEY };

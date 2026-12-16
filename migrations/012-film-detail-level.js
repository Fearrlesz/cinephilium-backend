// Миграция 012: признак полноты документа Film (detailLevel) и индекс под
// выборку пула кандидатов рекомендаций.
//
// DECISION: default 'lite' в схеме Film — новая запись без явного уровня это
// недозаполненный документ, а не полноценная карточка. Уровень 'full' и
// enrichedAt = createdAt (или now, если createdAt нет) получают фильмы с
// непустым credits. Существующим их проставляет эта миграция; новым записям
// уровень 'full' и enrichedAt выставляют импорт (detailFieldsFor) и
// scripts/backfill-film-credits.js — код, который реально заполнил credits, а
// не сам факт создания документа.
//
// DECISION: до применения этой миграции запросы с фильтром по detailLevel
// писать нельзя: у старых документов поля нет, и { detailLevel: 'full' } их не
// найдёт. После миграции все существующие документы размечены (full/lite),
// поэтому фильтр по detailLevel безопасен.
//
// DECISION: не читаем весь каталог курсором в Node и не updateMany с $set на
// каждый документ: на 50k фильмов и 256 МБ Layero это лишняя память и трафик.
// Backfill идёт aggregation-pipeline на стороне MongoDB, а фильтры исключают
// уже размеченные документы — повторный запуск ничего не меняет.
//
// DECISION: индекс только добавляем через createIndex, не syncIndexes: в
// коллекции могут быть ручные индексы, а на проде autoIndex выключен и без
// этой миграции {detailLevel, tmdbPopularity} не появится. Та же строка
// объявлена в src/models/Film.js для документации.
const Film = require('../src/models/Film');

const name = '012-film-detail-level';

const INDEX_KEY = { detailLevel: 1, tmdbPopularity: -1 };
const FULL = 'full';
const LITE = 'lite';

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
      logger.log(`[${name}] коллекция films ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function up({ dryRun = false, logger = console, FilmModel = Film } = {}) {
  const collection = FilmModel.collection;
  const before = await listIndexes(collection, logger);

  // Непустой credits — это массив хотя бы с одним элементом: путь credits.0
  // есть только у него (пустой массив, null и отсутствие поля не совпадают).
  const needsFull = {
    'credits.0': { $exists: true },
    $or: [
      { detailLevel: { $ne: FULL } },
      { enrichedAt: null }
    ]
  };
  const needsLite = {
    'credits.0': { $exists: false },
    detailLevel: { $ne: LITE }
  };

  const full = await collection.countDocuments(needsFull);
  const lite = await collection.countDocuments(needsLite);
  const hasIndex = before.some(index => keySignature(index.key) === keySignature(INDEX_KEY));

  if (dryRun) {
    logger.log(
      `[${name}] dry-run: full=${full}, lite=${lite}, ` +
      `создать индекс=${hasIndex ? 0 : 1}`
    );
    return {
      dryRun: true,
      before,
      full,
      lite,
      toCreate: hasIndex ? [] : [INDEX_KEY],
      created: []
    };
  }

  const now = new Date();
  let fullModified = 0;
  if (full > 0) {
    const result = await collection.updateMany(needsFull, [
      {
        $set: {
          detailLevel: FULL,
          // createdAt у старых документов может отсутствовать: тогда метка
          // обогащения — момент миграции. Повтор не перезапишет её, потому
          // что документ с непустым enrichedAt уже не попадает в needsFull.
          enrichedAt: { $ifNull: ['$createdAt', now] }
        }
      }
    ]);
    fullModified = result.modifiedCount || 0;
  }

  let liteModified = 0;
  if (lite > 0) {
    const result = await collection.updateMany(needsLite, [
      { $set: { detailLevel: LITE } }
    ]);
    liteModified = result.modifiedCount || 0;
  }

  if (!hasIndex) {
    await collection.createIndex(INDEX_KEY);
  }

  const after = await listIndexes(collection, logger);
  const created = hasIndex ? [] : after
    .filter(index => keySignature(index.key) === keySignature(INDEX_KEY))
    .map(index => index.name);

  logger.log(
    `[${name}] обновлено: full=${fullModified}, lite=${liteModified}, ` +
    `создано индексов=${created.length ? created.join(', ') : '(нет)'}`
  );

  return {
    dryRun: false,
    before,
    after,
    full,
    lite,
    fullModified,
    liteModified,
    toCreate: hasIndex ? [] : [INDEX_KEY],
    created
  };
}

module.exports = { name, up, INDEX_KEY };

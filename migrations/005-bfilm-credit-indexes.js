// Миграция 005: индексы под страницы персоны и студии (B-FILM/P4).
//
// GET /api/persons/:id, /:id/films и /api/studios/:id, /:id/films матчатся по
// credits.tmdbPersonId / studios.tmdbId. Без индексов это COLLSCAN по всей
// коллекции films на каждый заход: на 500 фильмах незаметно, на 50 000 —
// таймаут. Схема Film уже объявляет индексы, но на проде autoIndex может быть
// выключен, а миграция 001 помечена применённой и повторно не выполнится.
//
// DECISION: не syncIndexes и не diffIndexes с удалением. 001 приводила
// коллекцию к схеме целиком; здесь нужны ровно два новых индекса, а ручные
// индексы, заведённые под инцидент, трогать нельзя. Поэтому:
//   - dry-run только читает collection.indexes() и печатает недостающие;
//   - apply создаёт недостающие через createIndexes({ toCreate });
//   - существующий индекс с тем же ключом — no-op, повторный запуск безопасен.
const Film = require('../src/models/Film');

const name = '005-bfilm-credit-indexes';

// Ровно те пути, по которым фильтруют роуты P4. Составные индексы не нужны:
// запросы точечные, сортировка идёт после выборки.
const WANTED = [
  { key: { 'credits.tmdbPersonId': 1 }, options: {} },
  { key: { 'studios.tmdbId': 1 }, options: {} }
];

function keySignature(keys = {}) {
  return Object.entries(keys)
    .map(([field, direction]) => `${field}:${direction}`)
    .join(',');
}

function indexSignature(index) {
  const flags = [
    index.unique ? 'unique' : '',
    index.sparse ? 'sparse' : ''
  ].filter(Boolean).join(' ');
  return `${keySignature(index.key)}${flags ? ' ' + flags : ''}`;
}

function formatIndexes(indexes) {
  if (!indexes.length) return '(нет)';
  return indexes
    .map(index => `${index.name} {${indexSignature(index)}}`)
    .join('; ');
}

async function listIndexes(FilmModel, logger) {
  try {
    return await FilmModel.collection.indexes();
  } catch (error) {
    // Коллекции ещё нет — не ошибка: createIndexes её создаст.
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция films ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function up({ dryRun = false, logger = console, FilmModel = Film } = {}) {
  const before = await listIndexes(FilmModel, logger);
  const existing = new Set(before.map(index => keySignature(index.key)));
  const missing = WANTED.filter(index => !existing.has(keySignature(index.key)));

  logger.log(`[${name}] индексы до: ${formatIndexes(before)}`);
  logger.log(
    `[${name}] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `создать [${missing.map(index => `{${keySignature(index.key)}}`).join('; ') || 'нет'}]`
  );

  if (dryRun) {
    return {
      dryRun: true,
      before,
      toCreate: missing.map(index => index.key),
      created: []
    };
  }

  if (missing.length) {
    await FilmModel.createIndexes({
      toCreate: missing.map(index => [index.key, index.options])
    });
  }

  const after = await listIndexes(FilmModel, logger);
  const beforeBySignature = new Map(
    before.map(index => [index.name, indexSignature(index)])
  );
  // _id_ появляется вместе с коллекцией, но миграция его не создавала —
  // в отчёт попадают только индексы из WANTED.
  const wanted = new Set(WANTED.map(index => keySignature(index.key)));
  const created = after
    .filter(index => wanted.has(keySignature(index.key)))
    .filter(index => beforeBySignature.get(index.name) !== indexSignature(index))
    .map(index => index.name);

  logger.log(`[${name}] создано: ${created.length ? created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] индексы после: ${formatIndexes(after)}`);

  return {
    dryRun: false,
    before,
    after,
    toCreate: missing.map(index => index.key),
    created
  };
}

module.exports = { name, up };

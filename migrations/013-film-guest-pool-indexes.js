// Миграция 013: индексы под холодный пул гостевой подборки.
//
// GET /api/recommendations/guest при промахе кэша читает фильмы с голосами/
// вайбами в порядке stats.votesCount desc по индексу {stats.votesCount:-1} и
// держит top-K по poolVotes = votesCount + vibesCount; максимум vibesCount
// берётся из {stats.vibesCount:-1}. Без этих индексов Mongo делает blocking
// sort/скан всего каталога (~0.9 с на 50k), а с ними курсор останавливается
// после первых ~1.3k документов. Схема Film объявляет те же индексы, но на
// проде autoIndex выключен, поэтому миграция нужна отдельно.
//
// DECISION: не syncIndexes и не diffIndexes с удалением (как в 005): создаём
// только недостающие индексы, ручные индексы не трогаем; повторный apply —
// no-op. dry-run только читает collection.indexes().
const Film = require('../src/models/Film');

const name = '013-film-guest-pool-indexes';

const WANTED = [
  { key: { 'stats.votesCount': -1 }, options: {} },
  { key: { 'stats.vibesCount': -1 }, options: {} }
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

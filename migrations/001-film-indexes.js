// Миграция 001: индексы коллекции films.
//
// DECISION: syncIndexes, а не createIndexes. Старый индекс tmdbId был unique,
// но не sparse; createIndexes не поменял бы его опции, а syncIndexes сверяет
// коллекцию со схемой целиком — удаляет лишнее и пересоздаёт отличающееся.
// Поэтому повторный запуск безопасен: второй раз расхождений нет.
const Film = require('../src/models/Film');

const name = '001-film-indexes';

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
    // Коллекции ещё нет — это не ошибка для миграции: syncIndexes её создаст.
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция films ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function up({ dryRun = false, logger = console, FilmModel = Film } = {}) {
  const before = await listIndexes(FilmModel, logger);
  logger.log(`[${name}] индексы до: ${formatIndexes(before)}`);

  if (dryRun) {
    // DECISION: dry-run ничего не пишет. diffIndexes только читает схему и
    // текущие индексы, поэтому его можно показывать без риска для коллекции.
    const diff = await FilmModel.diffIndexes();
    const create = diff.toCreate.map(keys => `{${keySignature(keys)}}`);
    logger.log(
      `[${name}] dry-run: удалить [${diff.toDrop.join(', ') || 'нет'}], ` +
      `создать [${create.join('; ') || 'нет'}]`
    );
    return { dryRun: true, before, toDrop: diff.toDrop, toCreate: diff.toCreate };
  }

  const dropped = await FilmModel.syncIndexes();
  const after = await listIndexes(FilmModel, logger);

  // created вычисляем по факту: syncIndexes возвращает только удалённые имена.
  // Сравниваем сигнатуры, а не только имена: пересозданный индекс с тем же
  // именем (tmdbId_1 стал sparse) тоже должен попасть в «создано».
  const beforeBySignature = new Map(
    before.map(index => [index.name, indexSignature(index)])
  );
  const created = after
    .filter(index => beforeBySignature.get(index.name) !== indexSignature(index))
    .map(index => index.name);

  logger.log(`[${name}] удалено: ${dropped.length ? dropped.join(', ') : '(нет)'}`);
  logger.log(`[${name}] создано: ${created.length ? created.join(', ') : '(нет)'}`);
  logger.log(`[${name}] индексы после: ${formatIndexes(after)}`);

  return { dryRun: false, before, after, dropped, created };
}

module.exports = { name, up, indexSignature, formatIndexes };

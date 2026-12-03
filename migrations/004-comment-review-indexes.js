// Миграция 004: индексы чтения для comments и reviews.
//
// Профильные вкладки и модерация уже сейчас ходят по полям без индексов:
//   Comment.find({ userId })              + sort({ createdAt: -1 })
//   Comment.find({ parentId: { $in } })
//   Comment.find({ status: 'pending' })   + sort({ createdAt: -1 })
//   Review.find({ userId, status })       + sort({ createdAt: -1 })
// На 50k комментариев каждый такой запрос — это COLLSCAN и сортировка в
// памяти; после B-FILM (страница персоны, лента активности) запросов по тем
// же коллекциям станет больше, а построить индексы задним числом на проде —
// блокирующий билд внутри деплоя.
//
// DECISION: НЕ syncIndexes. Он приводит коллекцию к схеме целиком, то есть
// удаляет и те индексы, которых в схеме нет: их заводили руками под конкретный
// инцидент/запрос, и для миграции это необратимая потеря. Поэтому:
//   - diffIndexes({ indexOptionsToCreate: true }) только читает и отдаёт
//     toCreate/toDrop — оба списка печатаем явно;
//   - apply создаёт ровно toCreate через createIndexes({ toCreate }), НИЧЕГО
//     не удаляя;
//   - toDrop остаётся в отчёте как «лишнее по схеме», но решение о его судьбе
//     принимает владелец индекса, а не миграция.
// Идемпотентность: на втором прогоне toCreate пуст, createIndexes ничего не
// делает; уже существующий индекс с теми же опциями — no-op.
//
// DECISION: { filmId: 1, weight: 1 } на ratings НЕ добавляем.
// Единственные запросы с filmId+weight — это пересчёт stats
// (src/utils/filmStats.js: `{ filmId, weight: { $ne: 0 } }`) и список оценок
// фильма (src/utils/filmRatings.js). Обоим уже хватает { filmId: 1 }:
// оценок на один фильм десятки/сотни, а не десятки тысяч, поэтому выборка по
// filmId и фильтр weight в документе дешевле ещё одного индекса на самой
// горячей по записи коллекции (каждая оценка уже обновляет 4 индекса).
// `$ne: 0` — это фильтр, а не точка поиска: составной ключ не сократит выборку
// и не даст сортировку. Если понадобится покрывающий count, правильная форма —
// { filmId: 1, weight: 1 } только под countDocuments, но выигрыш на таком
// кардинале не окупает запись. Для листинга же нужен { filmId: 1, createdAt:-1 },
// а не weight: сортировка идёт по createdAt.
const Comment = require('../src/models/Comment');
const Review = require('../src/models/Review');

const name = '004-comment-review-indexes';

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

// diffIndexes с indexOptionsToCreate отдаёт toCreate парами [keys, options] —
// именно в таком виде их принимает createIndexes({ toCreate }).
function formatCreate(toCreate) {
  if (!toCreate.length) return '(нет)';
  return toCreate
    .map(([keys]) => `{${keySignature(keys)}}`)
    .join('; ');
}

async function listIndexes(Model, label, logger) {
  try {
    return await Model.collection.indexes();
  } catch (error) {
    // Коллекции ещё нет — не ошибка: createIndexes её создаст.
    if (error?.code === 26 || error?.codeName === 'NamespaceNotFound') {
      logger.log(`[${name}] коллекция ${label} ещё не создана`);
      return [];
    }
    throw error;
  }
}

async function syncCollection(label, Model, { dryRun, logger }) {
  const before = await listIndexes(Model, label, logger);
  const diff = await Model.diffIndexes({ indexOptionsToCreate: true });
  const toCreateKeys = diff.toCreate.map(([keys]) => keys);

  logger.log(`[${name}] ${label} индексы до: ${formatIndexes(before)}`);
  logger.log(
    `[${name}] ${label} ${dryRun ? 'dry-run' : 'apply'}: ` +
    `удалить [${diff.toDrop.join(', ') || 'нет'}] (не удаляю), ` +
    `создать [${formatCreate(diff.toCreate)}]`
  );

  if (dryRun) {
    return {
      collection: label,
      before,
      toDrop: diff.toDrop,
      toCreate: toCreateKeys,
      created: []
    };
  }

  await Model.createIndexes({ toCreate: diff.toCreate });

  const after = await listIndexes(Model, label, logger);
  // created — по факту, по сигнатурам: пересозданный с другими опциями индекс
  // тоже должен попасть в отчёт, хотя имя у него прежнее.
  const beforeBySignature = new Map(
    before.map(index => [index.name, indexSignature(index)])
  );
  const created = after
    .filter(index => beforeBySignature.get(index.name) !== indexSignature(index))
    .map(index => index.name);

  logger.log(`[${name}] ${label} создано: ${created.length ? created.join(', ') : '(нет)'}`);
  if (diff.toDrop.length) {
    logger.log(
      `[${name}] ${label} не удаляю (нет в схеме, возможно ручные): ` +
      diff.toDrop.join(', ')
    );
  }
  logger.log(`[${name}] ${label} индексы после: ${formatIndexes(after)}`);

  return {
    collection: label,
    before,
    after,
    toDrop: diff.toDrop,
    toCreate: toCreateKeys,
    created
  };
}

async function up({
  dryRun = false,
  logger = console,
  CommentModel = Comment,
  ReviewModel = Review
} = {}) {
  const comments = await syncCollection('comments', CommentModel, { dryRun, logger });
  const reviews = await syncCollection('reviews', ReviewModel, { dryRun, logger });

  return {
    dryRun,
    toDrop: [...comments.toDrop, ...reviews.toDrop],
    toCreate: [...comments.toCreate, ...reviews.toCreate],
    created: [...comments.created, ...reviews.created],
    collections: [comments, reviews]
  };
}

module.exports = { name, up };

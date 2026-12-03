// Миграция 003: бэкфилл targetType/targetId у комментариев, созданных до B8.
//
// До B8 у Comment не было targetType/targetId. pre('validate') дозаполняет их
// только в момент сохранения, поэтому строки, записанные старым кодом, могли
// остаться без targetType и не попадать в индекс
// {targetType, targetId, createdAt}. Явный бэкфилл нужен, чтобы фильтры по
// targetType/targetId работали одинаково для чтения и для записи — в том числе
// когда появится следующий тип цели (person/list/studio).
//
// DECISION: updateMany с aggregation-pipeline, а не $set со строкой '$filmId':
// targetId берётся из поля того же документа. Повторный запуск ничего не
// меняет — документы без targetType уже не находятся, поэтому миграция
// идемпотентна.
//
// DECISION: createIndexes, а не syncIndexes (как в 001/002). Comment — старая
// коллекция с legacy-индексом filmId; syncIndexes удалил бы индексы, которых
// нет в схеме, а здесь достаточно создать недостающий
// {targetType, targetId, parentId} и не трогать остальные.
const Comment = require('../src/models/Comment');

const name = '003-comment-target-backfill';

const MISSING_TARGET_TYPE = {
  $or: [{ targetType: { $exists: false } }, { targetType: null }]
};

const FILM_WITHOUT_TARGET_ID = {
  targetType: 'film',
  $or: [{ targetId: { $exists: false } }, { targetId: null }]
};

async function up({ dryRun = false, logger = console, CommentModel = Comment } = {}) {
  const withoutType = await CommentModel.countDocuments(MISSING_TARGET_TYPE);
  const filmWithoutTargetId = await CommentModel.countDocuments(FILM_WITHOUT_TARGET_ID);

  logger.log(
    `[${name}] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `без targetType=${withoutType}, film без targetId=${filmWithoutTargetId}`
  );

  if (dryRun) {
    // Ничего не пишем: даже createIndexes не вызываем, dry-run только читает.
    return { dryRun: true, withoutType, filmWithoutTargetId };
  }

  const typedResult = await CommentModel.collection.updateMany(MISSING_TARGET_TYPE, [
    { $set: { targetType: 'film', targetId: '$filmId' } }
  ]);
  const targetedResult = await CommentModel.collection.updateMany(FILM_WITHOUT_TARGET_ID, [
    { $set: { targetId: '$filmId' } }
  ]);

  const typed = typedResult.modifiedCount || 0;
  const targeted = targetedResult.modifiedCount || 0;

  logger.log(`[${name}] обновлено: targetType+targetId=${typed}, targetId=${targeted}`);

  // Индекс появился в схеме вместе с полиморфизмом комментариев. Создаём
  // недостающие, не удаляя legacy-индексы.
  //
  // DECISION: createIndexes() в Mongoose 9 возвращает undefined (это
  // обёртка над ensureIndexes, а не драйверный createIndexes), поэтому
  // список индексов берём из схемы, а не из результата вызова.
  await CommentModel.createIndexes();
  const indexes = CommentModel.schema.indexes().map(([fields]) => Object.keys(fields).join('_'));
  logger.log(`[${name}] индексы синхронизированы: ${indexes.join(', ')}`);

  const remaining = await CommentModel.countDocuments(MISSING_TARGET_TYPE);
  return { dryRun: false, withoutType, filmWithoutTargetId, typed, targeted, indexes, remaining };
}

module.exports = { name, up };

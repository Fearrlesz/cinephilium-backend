// Миграция 002: индексы Film.stats и материализация статистики.
//
// DECISION: syncIndexes, как в 001 — он и создаёт недостающие индексы, и
// пересоздаёт отличающиеся. Индексы stats.* описаны в схеме Film, поэтому
// повторный запуск расхождений не находит.
//
// DECISION: после индексов прогоняется reconcileFilmStats. Фильмы, созданные до
// C1, не имеют stats: без материализации они навсегда остались бы в конце
// сортировок и не попадали бы в rated-фильтр каталога (там votesCount > 0).
// dry-run не трогает ни индексы, ни документы.
const Film = require('../src/models/Film');
const { reconcileFilmStats } = require('../src/utils/filmStats');

const name = '002-film-stats';

async function up({ dryRun = false, logger = console, FilmModel = Film } = {}) {
  if (dryRun) {
    const diff = await FilmModel.diffIndexes();
    logger.log(
      `[${name}] dry-run: удалить [${diff.toDrop.join(', ') || 'нет'}], ` +
      `создать ${diff.toCreate.length}`
    );
    const stats = await reconcileFilmStats({ dryRun: true, logger });
    return { dryRun: true, toDrop: diff.toDrop, toCreate: diff.toCreate, stats };
  }

  const dropped = await FilmModel.syncIndexes();
  logger.log(`[${name}] индексы синхронизированы, удалено: ${dropped.length}`);

  const stats = await reconcileFilmStats({ dryRun: false, logger });
  return { dryRun: false, dropped, stats };
}

module.exports = { name, up };

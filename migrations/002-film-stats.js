// Миграция 002: индексы Film.stats.
//
// DECISION: syncIndexes, как в 001 — он и создаёт недостающие индексы, и
// пересоздаёт отличающиеся. Индексы stats.* описаны в схеме Film, поэтому
// повторный запуск расхождений не находит.
//
// DECISION: apply не материализует stats. Полная сверка — это агрегация на
// каждый фильм: на каталоге в 50k фильмов она идёт десятки минут внутри
// деплоя, без прогресса и с риском затереть stats, которые в этот момент
// пишет живой трафик. Материализация вынесена в отдельную команду:
//
//   npm run reconcile:film-stats -- --dry-run
//   npm run reconcile:film-stats
//
// Её запускают после миграции и по cron. dry-run миграции по-прежнему
// показывает отчёт reconcile — он ничего не пишет.
const Film = require('../src/models/Film');
const { reconcileFilmStats } = require('../src/utils/filmStats');

const name = '002-film-stats';

async function up({ dryRun = false, logger = console, FilmModel = Film } = {}) {
  // diffIndexes только читает схему и текущие индексы. Считаем его до
  // syncIndexes: после синхронизации toDrop уже пуст, а в лог нужен явный
  // список того, что будет удалено.
  const diff = await FilmModel.diffIndexes();
  logger.log(
    `[${name}] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `удалить [${diff.toDrop.join(', ') || 'нет'}], создать ${diff.toCreate.length}`
  );

  if (dryRun) {
    const stats = await reconcileFilmStats({ dryRun: true, logger });
    return { dryRun: true, toDrop: diff.toDrop, toCreate: diff.toCreate, stats };
  }

  const dropped = await FilmModel.syncIndexes();
  logger.log(`[${name}] индексы синхронизированы, удалено: ${dropped.length}`);

  // Полного reconcile здесь нет: это отдельная команда (см. DECISION выше).
  return { dryRun: false, dropped, toDrop: diff.toDrop, toCreate: diff.toCreate };
}

module.exports = { name, up };

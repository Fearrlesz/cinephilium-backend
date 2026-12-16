#!/usr/bin/env node
/**
 * B-FILM: бэкфилл credits/studios/media у уже существующих фильмов.
 *
 * До B-FILM/2 маппинг TMDB выбрасывал person id, поэтому у фильмов, добавленных
 * раньше, credits нет физически — страница фильма не показывает состав, а
 * /person/:id не находит фильмов. Скрипт заново запрашивает TMDB по tmdbId и
 * пишет те же поля, что повторный импорт (buildEnrichment), но без upsert:
 * документы уже есть, создавать их не нужно.
 *
 * Запуск:
 *   node scripts/backfill-film-credits.js --dry-run --limit 5   # план
 *   node scripts/backfill-film-credits.js                       # запись
 *
 * Флаги:
 *   --dry-run      показать план, ничего не писать;
 *   --limit <n>    обработать не больше n фильмов;
 *   --after-id <id> продолжить после указанного _id (курсор прошлого запуска);
 *   --sleep <ms>   пауза между фильмами (по умолчанию 250 мс ≈ 4 rps —
 *                  TMDb разрешает 50 rps, запас нужен на два запроса внутри
 *                  fetchFilm и на живые импорты).
 *
 * Прогресс печатается каждые 100 фильмов вместе с последним _id. Отдельный
 * checkpoint не нужен: выборка идемпотентна, поэтому повторный запуск сам
 * продолжает с первого ещё не заполненного _id, а неудачные фильмы честно
 * повторяются.
 *
 * DECISION: в выборку попадают не только фильмы без credits, но и фильмы с
 * credits и без media.backdrops.0. Раньше второй случай пропускался, и после
 * исправления языка TMDB такие документы навсегда остались бы с пустой
 * галереей. Обратная сторона: фильм, у которого в TMDB кадров нет вообще,
 * будет попадать в выборку при каждом запуске — для разового бэкфилла это
 * приемлемо (прогон просто повторно запишет те же непустые поля).
 *
 * Ошибка одного фильма не останавливает прогон: она попадает в массив и
 * печатается списком в конце.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const Film = require('../src/models/Film');
const { fetchFilm, buildEnrichment, detailFieldsFor } = require('../src/services/tmdb/filmPayload');

const DEFAULT_SLEEP_MS = 250;
const PROGRESS_EVERY = 100;

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Числовой флаг вида `--limit 5`. Отсутствие флага — fallback; мусор в
 * значении — ошибка запуска, а не «молча возьмём дефолт»: иначе прогон по
 * всему каталогу может стартовать из-за опечатки в --limit.
 */
function intArg(argv, name, fallback, { min = 0 } = {}) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;

  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name}: нужно целое число >= ${min}`);
  }
  return value;
}

// Строка плана dry-run: видно, что именно будет записано и что person id
// действительно доехали (ради них бэкфилл и затевается).
function planLine(film, enrichment) {
  const credits = Array.isArray(enrichment.credits) ? enrichment.credits : [];
  const cast = credits.filter(credit => credit.creditType === 'cast').length;
  const crew = credits.filter(credit => credit.creditType === 'crew').length;
  const withPersonId = credits.filter(credit => credit.tmdbPersonId).length;
  const studios = Array.isArray(enrichment.studios) ? enrichment.studios.length : 0;
  const backdrops = Array.isArray(enrichment.media?.backdrops)
    ? enrichment.media.backdrops.length
    : 0;

  return (
    `_id=${film._id} tmdbId=${film.tmdbId} «${film.title || ''}»: ` +
    `credits=${credits.length} (cast ${cast}, crew ${crew}, personId ${withPersonId}), ` +
    `studios=${studios}, backdrops=${backdrops}, ` +
    `поля=[${Object.keys(enrichment).join(', ')}]`
  );
}

/**
 * Проходит по фильмам без credits или без кадров и обогащает их из TMDB.
 *
 * Возвращает счётчики прогона и массив ошибок; ошибки не пробрасываются —
 * бэкфилл большого каталога не должен падать из-за одного удалённого фильма.
 */
async function backfillFilmCredits({
  dryRun = false,
  limit = null,
  afterId = null,
  sleepMs = DEFAULT_SLEEP_MS,
  logger = console,
  progressEvery = PROGRESS_EVERY
} = {}) {
  const filter = {
    $or: [
      { 'credits.0': { $exists: false } },
      { 'media.backdrops.0': { $exists: false } }
    ]
  };
  // Курсор для порционных прогонов: фильм, у которого в TMDB нет кадров,
  // навсегда остаётся в выборке, поэтому без afterId он занимал бы место в
  // начале каждой партии. Сортировка по _id и _id > afterId дают движение
  // вперёд; повторные полные проходы по-прежнему идемпотентны.
  if (afterId) {
    if (!mongoose.Types.ObjectId.isValid(String(afterId))) {
      throw new Error('afterId: нужен корректный ObjectId');
    }
    filter._id = { $gt: new mongoose.Types.ObjectId(String(afterId)) };
  }

  // Курсор, а не find().lean(): каталог бывает большим. Сортировка по _id
  // делает прогон детерминированным и возобновляемым (см. шапку файла).
  const query = Film.find(filter)
    .sort({ _id: 1 })
    .select('_id tmdbId title manualFields')
    .lean();
  if (Number.isInteger(limit) && limit > 0) query.limit(limit);

  const width = Math.max(1, Math.floor(Number(progressEvery)) || PROGRESS_EVERY);
  const cursor = query.cursor();

  let films = 0;
  let planned = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];
  let lastId = null;

  for await (const film of cursor) {
    films += 1;
    lastId = film._id;

    if (!film.tmdbId) {
      // Фильм, добавленный вручную (tmdbId sparse): запрашивать нечего.
      errors.push({ id: String(film._id), tmdbId: null, message: 'у фильма нет tmdbId' });
    } else {
      try {
        const payload = await fetchFilm(film.tmdbId);
        // manualFields — те же правила, что у повторного импорта: ручные
        // правки title/description и т.п. бэкфилл не откатывает.
        const enrichment = buildEnrichment(payload, film.manualFields);

        if (Object.keys(enrichment).length === 0) {
          skipped += 1;
          logger.log(
            `[backfill-film-credits] _id=${film._id} tmdbId=${film.tmdbId}: ` +
            'TMDB не вернул непустых полей — пропуск'
          );
        } else {
          // Тот же контракт, что у POST /api/films/import: запись credits
          // поднимает detailLevel до full и ставит enrichedAt.
          Object.assign(enrichment, detailFieldsFor(enrichment));
          planned += 1;
          if (dryRun) {
            logger.log(`[backfill-film-credits] dry-run ${planLine(film, enrichment)}`);
          } else {
            // Без upsert: бэкфилл работает только с уже существующими
            // документами. $set тот же, что у POST /api/films/import, иначе
            // бэкфилл и импорт разошлись бы в трактовке пустых полей.
            const result = await Film.updateOne({ _id: film._id }, { $set: enrichment });
            if ((result.modifiedCount ?? result.nModified ?? 0) > 0) updated += 1;
          }
        }
      } catch (error) {
        errors.push({
          id: String(film._id),
          tmdbId: film.tmdbId,
          message: error.message
        });
      }
    }

    if (logger && films % width === 0) {
      logger.log(
        `[backfill-film-credits] обработано ${films}, к записи ${planned}, ` +
        `обновлено ${updated}, ошибок ${errors.length}, последний _id=${lastId}`
      );
    }

    // Пауза только после реального обращения к TMDB: у фильмов без tmdbId
    // запроса не было. Спим и после ошибки — лимит TMDb всё равно действует.
    if (film.tmdbId) await sleep(sleepMs);
  }

  if (errors.length) {
    logger.error(`[backfill-film-credits] ошибки (${errors.length}) — прогон продолжен:`);
    for (const error of errors) {
      logger.error(`  _id=${error.id} tmdbId=${error.tmdbId ?? '—'}: ${error.message}`);
    }
  }

  logger.log(
    `[backfill-film-credits] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `films=${films}, к записи=${planned}, пропущено=${skipped}, ` +
    `обновлено=${updated}, ошибок=${errors.length}, ` +
    `последний _id=${lastId ?? '—'}`
  );

  return {
    dryRun,
    films,
    planned,
    skipped,
    updated,
    errors,
    lastId: lastId ? String(lastId) : null
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);

  (async () => {
    const dryRun = argv.includes('--dry-run');
    const limit = intArg(argv, '--limit', null, { min: 1 });
    const sleepMs = intArg(argv, '--sleep', DEFAULT_SLEEP_MS, { min: 0 });
    const afterIdIndex = argv.indexOf('--after-id');
    const afterId = afterIdIndex === -1 ? null : argv[afterIdIndex + 1];
    if (afterIdIndex !== -1 && !afterId) {
      throw new Error('--after-id: нужен ObjectId');
    }

    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const result = await backfillFilmCredits({ dryRun, limit, afterId, sleepMs });
    console.log(`[backfill-film-credits] итог: ${JSON.stringify(result)}`);
    await mongoose.disconnect();
  })().catch(async error => {
    console.error('[backfill-film-credits] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { backfillFilmCredits, DEFAULT_SLEEP_MS };

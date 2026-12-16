// Порционное пополнение каталога лёгкими карточками TMDB.
//
// Массовый импорт не должен делать по два полных запроса к TMDB на каждый фильм
// и не должен затирать уже обогащённые карточки. Поэтому здесь:
//   - discover-выдача TMDB (20 фильмов на страницу) + один запрос жанров;
//   - новые документы создаются как detailLevel: 'lite' с TMDB-метриками;
//   - существующие full-карточки не трогаются вообще;
//   - существующие lite-карточки обновляются только безопасными lite-полями и
//     с уважением к manualFields;
//   - detailLevel/enrichedAt/createdAt/createdBy/poster пишутся только через
//     $setOnInsert: upsert не может «понизить» уже существующую карточку;
//   - запуск ограничен limit и страницами, nextPage в ответе — курсор для
//     следующего запуска. Повторный запуск идемпотентен.

const Film = require('../../models/Film');
const {
  fetchGenreMap,
  fetchDiscoverCatalogPage,
  buildEnrichment
} = require('./filmPayload');

const DEFAULT_LIMIT = 200;
const DEFAULT_MIN_VOTES = 20;
const DEFAULT_PAGE_DELAY_MS = 250;
const PROGRESS_EVERY = 100;

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function positiveInt(value, fallback) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function nonNegativeInt(value, fallback) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

// Отдельная lite-карточка не должна перетирать ручные правки и full-данные.
// Используется и для обычного обновления, и для гонки, когда документ появился
// между чтением existingByTmdbId и upsert.
async function updateExistingLite(doc, payload, { dryRun, stats }) {
  if (doc.detailLevel === 'full' || doc.enrichedAt) {
    stats.skippedFull += 1;
    return;
  }

  const enrichment = buildEnrichment(payload, doc.manualFields);
  if (Object.keys(enrichment).length === 0) {
    stats.skippedUnchanged += 1;
    return;
  }

  stats.plannedUpdates += 1;
  if (dryRun) return;

  const result = await Film.updateOne(
    { _id: doc._id, detailLevel: { $ne: 'full' }, enrichedAt: null },
    { $set: enrichment },
    { runValidators: true }
  );
  if ((result.modifiedCount ?? result.nModified ?? 0) > 0) stats.updated += 1;
  else stats.skippedUnchanged += 1;
}

/**
 * Импортирует следующую порцию lite-фильмов из TMDB discover.
 *
 * dryRun=true (по умолчанию) не пишет в базу, но считает, сколько новых карточек
 * было бы создано и сколько существующих lite-карточек обновилось бы.
 * startPage задаёт первую страницу discover; nextPage в ответе можно передать
 * в следующий запуск, чтобы продолжить с места остановки.
 */
async function importCatalogFilms({
  dryRun = true,
  limit = DEFAULT_LIMIT,
  startPage = 1,
  maxPages = null,
  minVoteCount = DEFAULT_MIN_VOTES,
  pageDelayMs = DEFAULT_PAGE_DELAY_MS,
  language = 'ru-RU',
  logger = console,
  progressEvery = PROGRESS_EVERY
} = {}) {
  const targetLimit = positiveInt(limit, DEFAULT_LIMIT);
  const firstPage = positiveInt(startPage, 1);
  const pagesBudget = maxPages === null || maxPages === undefined
    ? null
    : positiveInt(maxPages, 1);
  const minVotes = nonNegativeInt(minVoteCount, DEFAULT_MIN_VOTES);
  const delayMs = nonNegativeInt(pageDelayMs, DEFAULT_PAGE_DELAY_MS);
  const width = positiveInt(progressEvery, PROGRESS_EVERY);
  const now = new Date();

  const stats = {
    dryRun: Boolean(dryRun),
    startPage: firstPage,
    lastPage: firstPage - 1,
    nextPage: firstPage,
    pagesFetched: 0,
    scanned: 0,
    planned: 0,
    created: 0,
    updated: 0,
    plannedUpdates: 0,
    skippedFull: 0,
    skippedUnchanged: 0,
    skippedRace: 0,
    errorCount: 0,
    errors: [],
    sample: []
  };

  const genreMap = await fetchGenreMap(language);

  let page = firstPage;
  let totalPages = Infinity;
  let selectedNew = 0;
  let lastLogged = 0;

  while (
    selectedNew < targetLimit
    && page <= totalPages
    && (pagesBudget === null || stats.pagesFetched < pagesBudget)
  ) {
    let pageData;
    try {
      pageData = await fetchDiscoverCatalogPage({
        page,
        language,
        minVoteCount: minVotes,
        genreMap
      });
    } catch (error) {
      stats.errorCount += 1;
      stats.errors.push({ tmdbId: null, message: `discover page ${page}: ${error.message}` });
      stats.nextPage = page;
      break;
    }

    totalPages = pageData.totalPages > 0 ? pageData.totalPages : page;
    stats.pagesFetched += 1;
    stats.lastPage = page;
    stats.nextPage = page;

    const items = pageData.items;
    if (items.length === 0) {
      stats.nextPage = page + 1;
      break;
    }
    stats.scanned += items.length;

    const tmdbIds = items.map(item => item.tmdbId);
    const existingDocs = await Film.find({ tmdbId: { $in: tmdbIds } })
      .select('_id tmdbId detailLevel enrichedAt manualFields')
      .lean();
    const existingByTmdbId = new Map(
      existingDocs.map(doc => [Number(doc.tmdbId), doc])
    );

    let pageComplete = true;

    for (const payload of items) {
      const existing = existingByTmdbId.get(Number(payload.tmdbId));

      if (existing) {
        try {
          await updateExistingLite(existing, payload, { dryRun, stats });
        } catch (error) {
          stats.errorCount += 1;
          if (stats.errors.length < 20) {
            stats.errors.push({ tmdbId: payload.tmdbId, message: error.message });
          }
        }
        continue;
      }

      if (selectedNew >= targetLimit) {
        pageComplete = false;
        break;
      }
      selectedNew += 1;
      stats.planned += 1;
      if (stats.sample.length < 10) {
        stats.sample.push({
          tmdbId: payload.tmdbId,
          title: payload.title,
          year: payload.year
        });
      }

      if (dryRun) continue;

      const enrichment = buildEnrichment(payload);
      // detailLevel/enrichedAt/createdAt/createdBy/poster — только на вставке.
      // $set здесь содержит лишь безопасные lite-поля из TMDB discover.
      const insertFields = {
        detailLevel: 'lite',
        enrichedAt: null,
        createdAt: now,
        createdBy: null,
        poster: ''
      };

      try {
        // TmdbId + detailLevel + enrichedAt + пустой manualFields не дают
        // upsert'у зацепить full-карточку, карточку с ручными правками или
        // уже обогащённый документ. При гонке будет E11000 — обработаем ниже.
        const result = await Film.updateOne(
          {
            tmdbId: payload.tmdbId,
            detailLevel: { $ne: 'full' },
            enrichedAt: null,
            $or: [
              { manualFields: { $exists: false } },
              { manualFields: null },
              { manualFields: { $size: 0 } }
            ]
          },
          { $set: enrichment, $setOnInsert: insertFields },
          { upsert: true, setDefaultsOnInsert: true, runValidators: true }
        );
        if ((result.upsertedCount ?? 0) > 0) {
          stats.created += 1;
        } else if ((result.matchedCount ?? 0) > 0) {
          // Документ появился между чтением и upsert и не имеет manualFields:
          // безопасные lite-поля обновились, считаем это обновлением.
          stats.skippedRace += 1;
          if ((result.modifiedCount ?? result.nModified ?? 0) > 0) stats.updated += 1;
          else stats.skippedUnchanged += 1;
        }
      } catch (error) {
        if (error?.code === 11000) {
          stats.skippedRace += 1;
          try {
            const raced = await Film.findOne({ tmdbId: payload.tmdbId })
              .select('_id tmdbId detailLevel enrichedAt manualFields')
              .lean();
            if (!raced) throw error;
            await updateExistingLite(raced, payload, { dryRun, stats });
          } catch (nestedError) {
            stats.errorCount += 1;
            if (stats.errors.length < 20) {
              stats.errors.push({ tmdbId: payload.tmdbId, message: nestedError.message });
            }
          }
        } else {
          stats.errorCount += 1;
          if (stats.errors.length < 20) {
            stats.errors.push({ tmdbId: payload.tmdbId, message: error.message });
          }
        }
      }
    }

    if (stats.scanned - lastLogged >= width) {
      lastLogged = stats.scanned;
      if (logger) {
        logger.log(
          `[catalog-import] страница ${page}/${totalPages} (${stats.dryRun ? 'dry-run' : 'apply'}): ` +
          `просмотрено ${stats.scanned}, новых ${stats.planned}, создано ${stats.created}, ` +
          `обновлено ${stats.updated}, full пропущено ${stats.skippedFull}, ошибок ${stats.errorCount}`
        );
      }
    }

    if (!pageComplete) {
      stats.nextPage = page;
      break;
    }

    page += 1;
    stats.nextPage = page;

    const canContinue = selectedNew < targetLimit
      && page <= totalPages
      && (pagesBudget === null || stats.pagesFetched < pagesBudget);
    if (canContinue) await sleep(delayMs);
  }

  if (logger) {
    logger.log(
      `[catalog-import] ${stats.dryRun ? 'dry-run' : 'apply'}: ` +
      `страниц ${stats.pagesFetched}, просмотрено ${stats.scanned}, новых ${stats.planned}, ` +
      `создано ${stats.created}, обновлено ${stats.updated}, ` +
      `full пропущено ${stats.skippedFull}, ошибок ${stats.errorCount}`
    );
  }

  return {
    ...stats,
    errors: stats.errors.slice(0, 20)
  };
}

module.exports = {
  importCatalogFilms,
  DEFAULT_LIMIT,
  DEFAULT_MIN_VOTES,
  DEFAULT_PAGE_DELAY_MS
};

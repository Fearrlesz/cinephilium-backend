#!/usr/bin/env node
/**
 * Детектор аккаунтов-ферм.
 *
 * Ферма выглядит так: несколько аккаунтов регистрируются с одного IP за короткое
 * время и ставят оценки, чтобы раздуть средний балл фильма. Скрипт находит такие
 * кластеры и обнуляет вес их голосов:
 *   User.trustWeight = 0  — новые оценки аккаунта тоже не будут учитываться;
 *   Rating.weight    = 0  — уже поставленные оценки исключаются из агрегатов.
 *
 * Использование:
 *   node scripts/flag-sybil-accounts.js --dry-run
 *   node scripts/flag-sybil-accounts.js --min-accounts=5 --window-hours=1
 *   node scripts/flag-sybil-accounts.js --unflag
 *   node scripts/flag-sybil-accounts.js --unflag --dry-run
 *
 * --progress-every=N (по умолчанию 500) задаёт размер страницы при пагинации и
 * частоту строк прогресса: длинный прогон не выглядит зависшим.
 *
 * DECISION: B3/sybil-batching — stats пересчитывается здесь явно и батчем:
 * filmIds собираются ДО Rating.updateMany, хуки Rating на этом апдейте
 * отключены (SKIP_FILM_STATS_HOOKS), после апдейта идёт
 * recomputeFilmStatsBulk. Иначе Rating.updateMany сам делал бы ту же работу
 * неявно, а отчёт не мог бы отличить успешный пересчёт от упавшего.
 *
 * Порог по умолчанию намеренно консервативный: 5 аккаунтов за 1 час с одного IP.
 * Это не трогает семью/офис, но ловит массовую регистрацию.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const User = require('../src/models/User');
const Rating = require('../src/models/Rating');
const FilmLike = require('../src/models/FilmLike');
const Film = require('../src/models/Film');
const {
  recomputeFilmStatsBulk,
  SKIP_FILM_STATS_HOOKS
} = require('../src/utils/filmStats');

const BATCH_SIZE = 500;

function uniqueIds(ids = []) {
  const unique = new Map();
  for (const id of ids) {
    if (id) unique.set(String(id), id);
  }
  return [...unique.values()];
}

function chunksOf(items, size) {
  const list = Array.from(items);
  const width = Math.max(1, Math.floor(Number(size)) || BATCH_SIZE);
  const chunks = [];
  for (let index = 0; index < list.length; index += width) {
    chunks.push(list.slice(index, index + width));
  }
  return chunks;
}

/**
 * distinct('filmId', filter) страницами по возрастанию filmId.
 *
 * Курсор — последний filmId предыдущей страницы, поэтому в памяти держится
 * страница, а не весь каталог. Update между страницами не мешает: курсор
 * `$gt` не даёт вернуться к уже обработанным фильмам.
 */
async function* filmIdPages(Model, filter, { pageSize = BATCH_SIZE } = {}) {
  const width = Math.max(1, Math.floor(Number(pageSize)) || BATCH_SIZE);
  let lastId = null;

  while (true) {
    const match = lastId
      ? { $and: [filter, { filmId: { $gt: lastId } }] }
      : filter;

    const rows = await Model.aggregate([
      { $match: match },
      { $group: { _id: '$filmId' } },
      { $sort: { _id: 1 } },
      { $limit: width }
    ]);

    if (rows.length === 0) return;

    const ids = rows.map(row => row._id).filter(Boolean);
    if (ids.length === 0) return;

    lastId = ids[ids.length - 1];
    yield ids;

    if (rows.length < width) return;
  }
}

async function collectFilmIds(Model, filter, options = {}) {
  const unique = new Map();
  for await (const ids of filmIdPages(Model, filter, options)) {
    for (const id of ids) unique.set(String(id), id);
  }
  return [...unique.values()];
}

/**
 * Пересчитывает Film.likesCount для перечисленных фильмов: публичный счётчик
 * считает только лайки с weight > 0 (DECISION B7/2A).
 *
 * DECISION: B7/recount — при пометке и снятии пометки выбран ПОЛНЫЙ ПЕРЕСЧЁТ
 * затронутых фильмов, а не инкремент на «количество активных лайков».
 * Причины: операция идемпотентна (повторный прогон не уводит счётчик),
 * не накапливает дрейф при частичных сбоях и совпадает по логике с
 * reconcile-film-likes.js. Фильмов у одного кластера немного, цена пересчёта мала.
 */
async function recomputeLikesCounts(filmIds = [], { logger = null, batchSize = BATCH_SIZE } = {}) {
  let films = 0;
  let changed = 0;
  const width = Math.max(1, Math.floor(Number(batchSize)) || BATCH_SIZE);

  for (const filmId of filmIds) {
    const count = await FilmLike.countDocuments({ filmId, weight: { $gt: 0 } });
    const result = await Film.updateOne({ _id: filmId }, { $set: { likesCount: count } });
    films += 1;
    changed += result.modifiedCount || 0;

    if (logger && films % width === 0) {
      logger.log(`[flag-sybil] likesCount: ${films}/${filmIds.length} фильмов`);
    }
  }

  return { films, changed };
}

/**
 * Явный батч-пересчёт stats. Режем список на пачки, чтобы:
 *  • не держать одну гигантскую агрегацию на весь каталог;
 *  • печатать прогресс каждые N фильмов, а не только в конце.
 */
async function recomputeStatsInChunks(filmIds, { batchSize = BATCH_SIZE, logger = console, label = 'stats' } = {}) {
  const ids = uniqueIds(filmIds);
  let ok = 0;
  let failed = 0;
  let processed = 0;

  if (ids.length === 0) {
    logger.log(`[flag-sybil] ${label}: пересчитывать нечего`);
    return { ok, failed, ids };
  }

  for (const part of chunksOf(ids, batchSize)) {
    const result = await recomputeFilmStatsBulk(part);
    ok += result.ok;
    failed += result.failed;
    processed += part.length;
    logger.log(
      `[flag-sybil] ${label}: ${processed}/${ids.length} фильмов ` +
      `(ok=${ok}, failed=${failed})`
    );
  }

  return { ok, failed, ids };
}

async function findSybilClusters({ minAccounts = 5, windowHours = 1 } = {}) {
  const since = new Date(Date.now() - windowHours * 60 * 60 * 1000);

  return User.aggregate([
    {
      $match: {
        registeredIp: { $nin: ['', null] },
        registeredAt: { $gte: since }
      }
    },
    {
      $group: {
        _id: '$registeredIp',
        userIds: { $push: '$_id' },
        count: { $sum: 1 }
      }
    },
    { $match: { count: { $gte: minAccounts } } },
    { $sort: { count: -1 } }
  ]);
}

async function flagSybilAccounts({
  minAccounts = 5,
  windowHours = 1,
  dryRun = false,
  batchSize = BATCH_SIZE,
  logger = console
} = {}) {
  const clusters = await findSybilClusters({ minAccounts, windowHours });

  const details = [];
  let flaggedUsers = 0;
  let ratingsUpdated = 0;
  let likesUpdated = 0;
  let filmsRecomputed = 0;
  let likesFilmsRecomputed = 0;
  let failed = 0;

  // dry-run: фильмы и оценки, которые будут затронуты. Собираем в Map, чтобы
  // не считать один фильм дважды, если он попал в несколько кластеров.
  const plannedFilmIds = new Map();
  const plannedLikeFilmIds = new Map();
  let plannedRatings = 0;
  let plannedLikes = 0;

  for (const cluster of clusters) {
    const ids = cluster.userIds;
    const detail = { ip: cluster._id, accounts: cluster.count };

    if (dryRun) {
      const filmIds = await collectFilmIds(
        Rating,
        { userId: { $in: ids } },
        { pageSize: batchSize }
      );
      const likeFilmIds = await collectFilmIds(
        FilmLike,
        { userId: { $in: ids } },
        { pageSize: batchSize }
      );
      const ratings = await Rating.countDocuments({ userId: { $in: ids } });
      const likes = await FilmLike.countDocuments({ userId: { $in: ids } });

      for (const id of filmIds) plannedFilmIds.set(String(id), id);
      for (const id of likeFilmIds) plannedLikeFilmIds.set(String(id), id);
      plannedRatings += ratings;
      plannedLikes += likes;

      detail.filmsToRecompute = filmIds.length;
      detail.ratingsToUpdate = ratings;
      detail.likesToUpdate = likes;
      details.push(detail);
      continue;
    }

    // 1. filmIds — ДО апдейта, пока фильтр ещё совпадает с записями.
    const filmIds = await Rating.distinct('filmId', { userId: { $in: ids } });
    const likeFilmIds = await FilmLike.distinct('filmId', { userId: { $in: ids } });

    await User.updateMany(
      { _id: { $in: ids } },
      { $set: { flagged: true, trustWeight: 0 } }
    );

    // 2. Апдейт без неявного пересчёта: stats считаем сами, батчем.
    const result = await Rating.updateMany(
      { userId: { $in: ids } },
      { $set: { weight: 0 } },
      { [SKIP_FILM_STATS_HOOKS]: true }
    );

    // 3. Явный батч-пересчёт сразу после апдейта веса: ошибки не бросаются,
    // они попадают в failed. До лайков — чтобы сбой в likesCount не оставил
    // ratings.weight = 0 при старых stats.
    const stats = await recomputeStatsInChunks(filmIds, { batchSize, logger });

    // B7: третье и четвёртое место — вес лайков и публичный счётчик фильмов.
    // Без этого сердечки фермы остались бы в Film.likesCount навсегда.
    const likesResult = await FilmLike.updateMany(
      { userId: { $in: ids } },
      { $set: { weight: 0 } }
    );
    const recomputedLikes = await recomputeLikesCounts(likeFilmIds, { batchSize });

    const clusterRatingsUpdated = result.modifiedCount || 0;
    const clusterLikesUpdated = likesResult.modifiedCount || 0;
    flaggedUsers += ids.length;
    ratingsUpdated += clusterRatingsUpdated;
    likesUpdated += clusterLikesUpdated;
    filmsRecomputed += stats.ok;
    likesFilmsRecomputed += recomputedLikes.changed;
    failed += stats.failed;

    detail.ratingsUpdated = clusterRatingsUpdated;
    detail.filmsRecomputed = stats.ok;
    detail.failed = stats.failed;
    details.push(detail);

    logger.log(
      `[flag-sybil] кластер ${details.length}/${clusters.length}: ` +
      `accounts=${ids.length}, ratings=${clusterRatingsUpdated}, ` +
      `films=${stats.ok}, failed=${stats.failed}`
    );
  }

  return {
    clusters: clusters.length,
    flaggedUsers,
    ratingsUpdated,
    likesUpdated,
    // Верхнеуровневый filmsRecomputed — это же число, что counts.filmsRecomputed:
    // успешно пересчитанные stats. likesCount считается отдельно.
    filmsRecomputed,
    likesFilmsRecomputed,
    failed,
    counts: { ratingsUpdated, filmsRecomputed, failed },
    dryRun,
    ...(dryRun
      ? {
        planned: {
          clusters: clusters.length,
          accounts: clusters.reduce((sum, cluster) => sum + cluster.count, 0),
          ratingsToUpdate: plannedRatings,
          filmsToRecompute: plannedFilmIds.size,
          likesToUpdate: plannedLikes,
          likeFilmsToRecompute: plannedLikeFilmIds.size
        }
      }
      : {}),
    details
  };
}

async function unflagAll({ dryRun = false, batchSize = BATCH_SIZE, logger = console } = {}) {
  const width = Math.max(1, Math.floor(Number(batchSize)) || BATCH_SIZE);

  // dry-run: только считаем. distinct по filmId идёт страницами, поэтому
  // каталог целиком в памяти не оказывается.
  if (dryRun) {
    const unflaggedUsers = await User.countDocuments({ flagged: true });
    let ratingsToRestore = 0;
    let filmsToRecompute = 0;
    let likesToRestore = 0;
    let likeFilmsToRecompute = 0;

    for await (const filmIds of filmIdPages(Rating, { weight: 0 }, { pageSize: width })) {
      filmsToRecompute += filmIds.length;
      ratingsToRestore += await Rating.countDocuments({
        filmId: { $in: filmIds },
        weight: 0
      });
      logger.log(
        `[flag-sybil] unflag dry-run: ratings=${ratingsToRestore}, ` +
        `films=${filmsToRecompute}`
      );
    }

    for await (const filmIds of filmIdPages(FilmLike, { weight: 0 }, { pageSize: width })) {
      likeFilmsToRecompute += filmIds.length;
      likesToRestore += await FilmLike.countDocuments({
        filmId: { $in: filmIds },
        weight: 0
      });
      logger.log(
        `[flag-sybil] unflag dry-run: likes=${likesToRestore}, ` +
        `likeFilms=${likeFilmsToRecompute}`
      );
    }

    return {
      unflaggedUsers: 0,
      ratingsRestored: 0,
      likesRestored: 0,
      filmsRecomputed: 0,
      likesFilmsRecomputed: 0,
      failed: 0,
      counts: { ratingsUpdated: 0, filmsRecomputed: 0, failed: 0 },
      dryRun: true,
      planned: {
        usersToUnflag: unflaggedUsers,
        ratingsToRestore,
        filmsToRecompute,
        likesToRestore,
        likeFilmsToRecompute
      }
    };
  }

  const users = await User.updateMany(
    { flagged: true },
    { $set: { flagged: false, trustWeight: 1 } }
  );

  let ratingsRestored = 0;
  let filmsRecomputed = 0;
  let failed = 0;
  let statsFilms = 0;

  // B3/sybil-batching: страница filmId — единица работы. Апдейт и явный
  // bulk-пересчёт идут по одной странице, память ограничена batchSize.
  for await (const filmIds of filmIdPages(Rating, { weight: 0 }, { pageSize: width })) {
    const ratings = await Rating.updateMany(
      { filmId: { $in: filmIds }, weight: 0 },
      { $set: { weight: 1 } },
      { [SKIP_FILM_STATS_HOOKS]: true }
    );

    const stats = await recomputeFilmStatsBulk(filmIds);
    ratingsRestored += ratings.modifiedCount || 0;
    filmsRecomputed += stats.ok;
    failed += stats.failed;
    statsFilms += filmIds.length;

    logger.log(
      `[flag-sybil] unflag: ratings=${ratingsRestored}, ` +
      `films=${statsFilms} (ok=${filmsRecomputed}, failed=${failed})`
    );
  }

  let likesRestored = 0;
  let likesFilmsRecomputed = 0;
  let likeFilms = 0;

  for await (const filmIds of filmIdPages(FilmLike, { weight: 0 }, { pageSize: width })) {
    const likes = await FilmLike.updateMany(
      { filmId: { $in: filmIds }, weight: 0 },
      { $set: { weight: 1 } }
    );
    const recomputed = await recomputeLikesCounts(filmIds, { batchSize: width });

    likesRestored += likes.modifiedCount || 0;
    likesFilmsRecomputed += recomputed.changed;
    likeFilms += filmIds.length;

    logger.log(
      `[flag-sybil] unflag: likes=${likesRestored}, ` +
      `likeFilms=${likeFilms}`
    );
  }

  return {
    unflaggedUsers: users.modifiedCount || 0,
    ratingsRestored,
    likesRestored,
    filmsRecomputed,
    likesFilmsRecomputed,
    failed,
    counts: { ratingsUpdated: ratingsRestored, filmsRecomputed, failed },
    dryRun: false
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const has = flag => args.includes(flag);
  const num = (name, fallback) => {
    const arg = args.find(item => item.startsWith(`--${name}=`));
    return arg ? Number(arg.split('=')[1]) : fallback;
  };

  (async () => {
    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }
    await mongoose.connect(process.env.MONGODB_URI);

    const batchSize = num('progress-every', BATCH_SIZE);

    if (has('--unflag')) {
      const result = await unflagAll({
        dryRun: has('--dry-run'),
        batchSize
      });
      console.log(
        result.dryRun ? 'Будет снято (dry-run):' : 'Снято с учёта:',
        JSON.stringify({
          unflaggedUsers: result.dryRun
            ? result.planned.usersToUnflag
            : result.unflaggedUsers,
          counts: result.counts,
          likesRestored: result.likesRestored,
          likesFilmsRecomputed: result.likesFilmsRecomputed,
          ...(result.dryRun ? { planned: result.planned } : {})
        }, null, 2)
      );
    } else {
      const result = await flagSybilAccounts({
        minAccounts: num('min-accounts', 5),
        windowHours: num('window-hours', 1),
        dryRun: has('--dry-run'),
        batchSize
      });
      console.log(
        result.dryRun ? 'Найдено (dry-run):' : 'Помечено:',
        JSON.stringify({
          clusters: result.clusters,
          flaggedUsers: result.dryRun
            ? result.planned.accounts
            : result.flaggedUsers,
          counts: result.counts,
          likesUpdated: result.likesUpdated,
          likesFilmsRecomputed: result.likesFilmsRecomputed,
          ...(result.dryRun ? { planned: result.planned } : {})
        }, null, 2)
      );
    }

    await mongoose.disconnect();
  })().catch(error => {
    console.error('Ошибка:', error.message);
    process.exit(1);
  });
}

module.exports = {
  findSybilClusters,
  flagSybilAccounts,
  unflagAll,
  recomputeLikesCounts,
  filmIdPages,
  collectFilmIds,
  recomputeStatsInChunks
};

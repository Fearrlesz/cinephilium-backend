// Импорт списка из Letterboxd CSV.
//
// Одна точка правды для предпросмотра, применения и отмены. Роуты (обычный и
// админский) только проверяют права и форматируют ответ; вся логика матчинга
// и записи — здесь.
//
// DECISION: предпросмотр ничего не пишет в lists/listitems/films. Он создаёт
// только ImportJob. Поэтому «Отмена» — это удаление job, а не откат списка.
//
// DECISION: матчинг идёт строго по цепочке из задачи:
//   1) локальный Film по tmdbId;
//   2) TMDB /find по imdbID;
//   3) TMDB /search/movie по Title+Year;
//   4) если в CSV есть tmdbID, а локально фильма нет, — доверяем tmdbID и
//      помечаем строку «будет создан». Существование фильма проверит apply.
// Ошибка TMDB не роняет весь импорт: строка получает reason=tmdb_unavailable,
// остальные строки обрабатываются дальше.
const mongoose = require('mongoose');

const List = require('../models/List');
const ListItem = require('../models/ListItem');
const Film = require('../models/Film');
const User = require('../models/User');
const ImportJob = require('../models/ImportJob');

const { parseLetterboxdCsv } = require('../utils/listCsv');
const { assertCanEditList } = require('../utils/listAccess');
const {
  fetchFilm,
  findMovieByImdb,
  searchMovie,
  buildCreateFields,
  buildEnrichment
} = require('./tmdb/filmPayload');
const {
  AppError,
  ValidationError,
  ForbiddenError,
  NotFoundError,
  ConflictError
} = require('../utils/errors');

const PREVIEW_TTL_MS = 30 * 60 * 1000;
const DEFAULT_NEW_LIST_TITLE = 'Импорт Letterboxd';

function viewerOf(req) {
  return { viewerId: req.userId, isAdmin: Boolean(req.isAdmin) };
}

function sameId(left, right) {
  return left != null && right != null && String(left) === String(right);
}

function assertJobAccess(viewer, job) {
  if (sameId(job.userId, viewer.viewerId) || viewer.isAdmin) return job;
  // Чужой job неотличим от несуществующего: не раскрываем его наличие.
  throw new NotFoundError('Импорт не найден');
}

function isTmdbUnavailable(error) {
  return error instanceof AppError && error.code === 'TMDB_UNAVAILABLE';
}

/** Цель импорта: существующий список либо (только админ) новый список. */
async function resolvePreviewTarget({ viewer, body }) {
  if (body.listId) {
    if (!mongoose.Types.ObjectId.isValid(String(body.listId))) {
      throw new ValidationError('Некорректный listId');
    }
    const list = await List.findById(body.listId);
    if (!list) throw new NotFoundError('Список не найден');
    assertCanEditList(viewer, list);
    return { list };
  }

  if (!viewer.isAdmin) {
    throw new ValidationError('Укажите список для импорта (listId)');
  }
  if (!body.ownerUserId || !mongoose.Types.ObjectId.isValid(String(body.ownerUserId))) {
    throw new ValidationError('ownerUserId обязателен для импорта в новый список');
  }
  const owner = await User.findById(body.ownerUserId).select('_id');
  if (!owner) throw new ValidationError('Владелец списка не найден');

  const title = String(body.title || '').trim().slice(0, 120) || DEFAULT_NEW_LIST_TITLE;
  return { ownerUserId: owner._id, title };
}

/**
 * Кэш одного импорта. Повторяющиеся tmdbID/imdbID/поисковые запросы не должны
 * ходить в TMDB дважды: CSV часто содержит один фильм в нескольких строках.
 */
function createMatcher() {
  const localByTmdb = new Map();
  const byImdb = new Map();
  const bySearch = new Map();

  return {
    tmdbDown: false,
    async localFilm(tmdbId) {
      const id = Number(tmdbId);
      if (!Number.isInteger(id) || id <= 0) return null;
      if (localByTmdb.has(id)) return localByTmdb.get(id);
      const film = await Film.findOne({ tmdbId: id })
        .select('_id title year tmdbId')
        .lean();
      localByTmdb.set(id, film || null);
      return film || null;
    },
    async imdb(imdbId) {
      if (this.tmdbDown) return null;
      if (byImdb.has(imdbId)) return byImdb.get(imdbId);
      try {
        const result = await findMovieByImdb(imdbId);
        byImdb.set(imdbId, result || null);
        return result || null;
      } catch (error) {
        // 404 на /find — это «не найдено», а не сбой сервиса: не роняем импорт.
        if (error instanceof NotFoundError) {
          byImdb.set(imdbId, null);
          return null;
        }
        if (isTmdbUnavailable(error)) {
          this.tmdbDown = true;
          throw error;
        }
        throw error;
      }
    },
    async search(title, year) {
      if (this.tmdbDown) return null;
      const key = `${String(title).toLowerCase()}|${year || ''}`;
      if (bySearch.has(key)) return bySearch.get(key);
      try {
        const result = await searchMovie(title, year);
        bySearch.set(key, result || null);
        return result || null;
      } catch (error) {
        if (error instanceof NotFoundError) {
          bySearch.set(key, null);
          return null;
        }
        if (isTmdbUnavailable(error)) {
          this.tmdbDown = true;
          throw error;
        }
        throw error;
      }
    }
  };
}

/**
 * Матчинг одной строки. Возвращает строку ImportJob, ничего не пишет в базу.
 */
async function matchRow(raw, context) {
  const row = {
    row: raw.row,
    title: raw.title || '',
    year: raw.year ?? null,
    tmdbId: raw.tmdbId ?? null,
    imdbId: raw.imdbId || '',
    note: raw.note || '',
    filmId: null,
    match: 'unmatched',
    source: '',
    reason: ''
  };

  if (!raw.tmdbId && !raw.imdbId && !raw.title) {
    row.reason = 'missing_identifiers';
    return row;
  }

  let film = null;
  let tmdb = null;
  let source = '';

  // 1. Локальный фильм по tmdbID.
  if (raw.tmdbId) {
    film = await context.matcher.localFilm(raw.tmdbId);
    if (film) source = 'local_tmdb';
  }

  // TMDB уже ответил ошибкой на предыдущей строке: не ждём таймаутов снова.
  // Если tmdbID есть в CSV, ему можно доверять и без TMDB.
  if (!film && !tmdb && context.matcher.tmdbDown) {
    if (raw.tmdbId) {
      tmdb = { tmdbId: raw.tmdbId, title: raw.title || '', year: raw.year ?? null };
      source = 'tmdb_id';
    } else {
      row.reason = 'tmdb_unavailable';
      return dedupeRow(row, context);
    }
  }

  // 2. TMDB /find по imdbID.
  if (!film && !tmdb && raw.imdbId) {
    try {
      const found = await context.matcher.imdb(raw.imdbId);
      if (found?.tmdbId) {
        tmdb = found;
        source = 'tmdb_imdb';
        film = await context.matcher.localFilm(found.tmdbId);
        if (film) source = 'local_via_imdb';
      }
    } catch (error) {
      if (isTmdbUnavailable(error)) {
        row.reason = 'tmdb_unavailable';
      } else {
        throw error;
      }
    }
  }

  // 3. TMDB /search/movie по Title + Year. Если в CSV есть явный tmdbID,
  //    поиск не нужен: идентификатор авторитетнее названия и экономит запрос.
  if (!film && !tmdb && !raw.tmdbId && raw.title && !context.matcher.tmdbDown) {
    try {
      const found = await context.matcher.search(raw.title, raw.year);
      if (found?.tmdbId) {
        tmdb = found;
        source = 'tmdb_search';
        film = await context.matcher.localFilm(found.tmdbId);
        if (film) source = 'local_via_search';
      }
    } catch (error) {
      if (isTmdbUnavailable(error)) {
        row.reason = 'tmdb_unavailable';
      } else {
        throw error;
      }
    }
  }

  // 4. В CSV есть tmdbID, но локально фильма нет. Доверяем идентификатору:
  //    apply запросит детали и создаст фильм (или честно отметит 404).
  if (!film && !tmdb && raw.tmdbId) {
    tmdb = { tmdbId: raw.tmdbId, title: raw.title || '', year: raw.year ?? null };
    source = 'tmdb_id';
  }

  if (film) {
    row.filmId = film._id;
    row.tmdbId = film.tmdbId ?? row.tmdbId;
    row.title = film.title || row.title;
    row.year = film.year ?? row.year;
    row.source = source;
    row.match = context.existingFilmIds.has(String(film._id))
      ? 'already_in_list'
      : 'matched_local';
    return dedupeRow(row, context);
  }

  if (tmdb?.tmdbId) {
    row.tmdbId = Number(tmdb.tmdbId);
    row.title = tmdb.title || row.title;
    row.year = tmdb.year ?? row.year;
    row.source = source;
    row.match = 'matched_tmdb';
    return dedupeRow(row, context);
  }

  if (!row.reason) row.reason = 'not_found';
  return dedupeRow(row, context);
}

/**
 * Один фильм — одна строка списка. Если tmdbID уже встречался в этом CSV,
 * вторая строка не создаёт дубль, а честно попадает в отчёт как duplicate.
 */
function dedupeRow(row, context) {
  if (!row.tmdbId || row.match === 'unmatched') return row;
  if (!context.seenTmdb.has(row.tmdbId)) {
    context.seenTmdb.set(row.tmdbId, row.row);
    return row;
  }
  row.match = 'duplicate';
  row.reason = 'duplicate_in_import';
  return row;
}

function buildPreviewSummary(rows) {
  const summary = {
    total: rows.length,
    matched: 0,
    willCreate: 0,
    alreadyInList: 0,
    duplicates: 0,
    unmatched: 0
  };
  for (const row of rows) {
    if (row.match === 'matched_local') summary.matched += 1;
    else if (row.match === 'matched_tmdb') summary.willCreate += 1;
    else if (row.match === 'already_in_list') summary.alreadyInList += 1;
    else if (row.match === 'duplicate') summary.duplicates += 1;
    else summary.unmatched += 1;
  }
  return summary;
}

function reportRow(row, status, reason, filmId) {
  return {
    row: row.row,
    title: row.title || '',
    year: row.year ?? null,
    status,
    reason: reason || null,
    tmdbId: row.tmdbId || null,
    filmId: filmId || (row.filmId ? String(row.filmId) : null)
  };
}

function buildPreviewReport(rows, summary) {
  return {
    summary,
    rows: rows.map(row => reportRow(row, row.match, row.reason)),
    unmatched: rows
      .filter(row => row.match === 'unmatched')
      .map(row => ({
        row: row.row,
        title: row.title || '',
        year: row.year ?? null,
        reason: row.reason || 'not_found'
      }))
  };
}

function buildApplyReport(rows, summary) {
  return {
    summary,
    rows,
    unmatched: rows
      .filter(row => row.status === 'unmatched')
      .map(row => ({
        row: row.row,
        title: row.title || '',
        year: row.year ?? null,
        reason: row.reason || 'not_found'
      }))
  };
}

/**
 * Предпросмотр. Разбирает CSV, матчит строки и сохраняет job.
 */
async function previewImport({ viewer, body = {} }) {
  const parsed = parseLetterboxdCsv(body.csv);
  const target = await resolvePreviewTarget({ viewer, body });

  const existingFilmIds = new Set();
  if (target.list) {
    const items = await ListItem.find({ listId: target.list._id })
      .select('filmId')
      .lean();
    for (const item of items) existingFilmIds.add(String(item.filmId));
  }

  const context = {
    matcher: createMatcher(),
    existingFilmIds,
    seenTmdb: new Map()
  };

  const rows = [];
  for (const raw of parsed.rows) {
    rows.push(await matchRow(raw, context));
  }

  const summary = buildPreviewSummary(rows);
  const job = await ImportJob.create({
    userId: viewer.viewerId,
    listId: target.list?._id || null,
    ownerUserId: target.ownerUserId || null,
    title: target.title || '',
    status: 'preview',
    rows,
    summary,
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS)
  });

  return {
    importId: String(job._id),
    status: job.status,
    expiresAt: job.expiresAt,
    listId: job.listId ? String(job.listId) : null,
    report: buildPreviewReport(rows, summary)
  };
}

async function loadJobForViewer({ viewer, importId }) {
  if (!mongoose.Types.ObjectId.isValid(String(importId))) {
    throw new ValidationError('Некорректный importId');
  }
  const job = await ImportJob.findById(importId);
  if (!job) throw new NotFoundError('Импорт не найден');
  assertJobAccess(viewer, job);
  return job;
}

function assertJobPreviewable(job) {
  if (job.status !== 'preview') {
    throw new ConflictError('Импорт уже применяется, применён или отменён');
  }
  if (job.expiresAt && job.expiresAt.getTime() <= Date.now()) {
    throw new ValidationError('Срок действия импорта истёк, загрузите CSV заново');
  }
}

/**
 * Повтор матчинга ненайденных строк без повторной загрузки файла.
 *
 * Нужен, когда TMDB был временно недоступен: preview уже сохранил
 * идентификаторы строк, поэтому их можно перепроверить, не требуя от
 * пользователя выбрать CSV заново. Уже сматченные строки не трогаем.
 */
async function retryImport({ viewer, importId }) {
  const job = await loadJobForViewer({ viewer, importId });
  assertJobPreviewable(job);

  let targetList = null;
  if (job.listId) {
    targetList = await List.findById(job.listId);
    if (!targetList) throw new NotFoundError('Список не найден');
    assertCanEditList(viewer, targetList);
  }

  const existingFilmIds = new Set();
  if (targetList) {
    const items = await ListItem.find({ listId: targetList._id })
      .select('filmId')
      .lean();
    for (const item of items) existingFilmIds.add(String(item.filmId));
  }

  const context = {
    matcher: createMatcher(),
    existingFilmIds,
    seenTmdb: new Map()
  };
  // Уже найденные строки закрепляют tmdbID: повтор ненайденной строки не должен
  // создать дубль фильма, который в этом же CSV уже сматчен.
  for (const row of job.rows) {
    if (row.match !== 'unmatched' && row.tmdbId) {
      context.seenTmdb.set(row.tmdbId, row.row);
    }
  }

  const rows = [];
  for (const row of job.rows) {
    if (row.match !== 'unmatched') {
      rows.push(row);
      continue;
    }
    rows.push(await matchRow({
      row: row.row,
      title: row.title,
      year: row.year,
      tmdbId: row.tmdbId,
      imdbId: row.imdbId,
      note: row.note
    }, context));
  }

  job.rows = rows;
  job.summary = buildPreviewSummary(rows);
  await job.save();

  return {
    importId: String(job._id),
    status: job.status,
    expiresAt: job.expiresAt,
    listId: job.listId ? String(job.listId) : null,
    report: buildPreviewReport(rows, job.summary)
  };
}

/** Отмена предпросмотра: удаляет job, списки и фильмы не трогает. */
async function cancelImport({ viewer, importId }) {
  const job = await loadJobForViewer({ viewer, importId });
  if (job.status === 'applied') {
    throw new ConflictError('Импорт уже применён, отменить его нельзя');
  }
  if (job.status === 'applying') {
    throw new ConflictError('Импорт уже применяется');
  }
  await ImportJob.deleteOne({ _id: job._id });
  return { cancelled: true, importId: String(job._id) };
}

/** Можно ли выполнять транзакции: реплика или mongos. */
let transactionsSupported;
async function supportsTransactions() {
  if (transactionsSupported !== undefined) return transactionsSupported;
  try {
    const info = await mongoose.connection.db.admin().command({ hello: 1 });
    transactionsSupported = Boolean(info.setName) || info.msg === 'isdbgrid';
  } catch {
    transactionsSupported = false;
  }
  return transactionsSupported;
}

async function upsertFilm(payload, userId, session) {
  const existing = await Film.findOne({ tmdbId: payload.tmdbId })
    .select('manualFields')
    .lean()
    .session(session || null);

  const createFields = buildCreateFields(payload, userId);
  const enrichment = buildEnrichment(payload, existing?.manualFields);
  const update = { $setOnInsert: createFields };
  if (Object.keys(enrichment).length > 0) update.$set = enrichment;

  const write = await Film.findOneAndUpdate(
    { tmdbId: payload.tmdbId },
    update,
    {
      upsert: true,
      returnDocument: 'after',
      setDefaultsOnInsert: true,
      includeResultMetadata: true,
      session: session || undefined
    }
  );

  const lastError = write.lastErrorObject || {};
  const created = lastError.upserted != null || lastError.updatedExisting === false;
  return { film: write.value, created };
}

async function rollbackProgress(progress) {
  if (progress.createdItemIds.length > 0) {
    await ListItem.deleteMany({ _id: { $in: progress.createdItemIds } }).catch(() => {});
  }
  if (progress.createdFilmIds.length > 0) {
    await Film.deleteMany({ _id: { $in: progress.createdFilmIds } }).catch(() => {});
  }
  if (progress.createdListId) {
    await List.deleteOne({ _id: progress.createdListId }).catch(() => {});
  }
}

/**
 * Записывает список и элементы. Всё, что можно проверить до записи (наличие
 * локальных фильмов, уже добавленные элементы), проверяется заранее.
 */
async function performWrites({
  job,
  target,
  payloads,
  rowErrors,
  viewer,
  session,
  progress
}) {
  const reports = [];
  const planned = [];

  // Локальные фильмы могли удалить между preview и apply.
  const localFilmIds = job.rows
    .filter(row => row.match === 'matched_local' && row.filmId)
    .map(row => row.filmId);
  const localFilms = localFilmIds.length > 0
    ? await Film.find({ _id: { $in: localFilmIds } })
      .select('_id')
      .lean()
      .session(session || null)
    : [];
  const existingLocal = new Set(localFilms.map(film => String(film._id)));

  let existingFilmIds = new Set();
  if (target.list) {
    const items = await ListItem.find({ listId: target.list._id })
      .select('filmId')
      .lean()
      .session(session || null);
    existingFilmIds = new Set(items.map(item => String(item.filmId)));
  }

  for (const row of job.rows) {
    if (row.match === 'matched_local') {
      if (!row.filmId || !existingLocal.has(String(row.filmId))) {
        reports.push(reportRow(row, 'unmatched', 'film_not_found'));
        continue;
      }
      if (existingFilmIds.has(String(row.filmId))) {
        reports.push(reportRow(row, 'already_in_list', 'already_in_list'));
        continue;
      }
      planned.push({ row, type: 'local', filmId: row.filmId });
      continue;
    }

    if (row.match === 'matched_tmdb') {
      if (!row.tmdbId) {
        reports.push(reportRow(row, 'unmatched', 'missing_tmdb_id'));
        continue;
      }
      const errorReason = rowErrors.get(row.tmdbId);
      if (errorReason) {
        reports.push(reportRow(row, 'unmatched', errorReason));
        continue;
      }
      const payload = payloads.get(row.tmdbId);
      if (!payload) {
        reports.push(reportRow(row, 'unmatched', 'tmdb_unavailable'));
        continue;
      }
      planned.push({ row, type: 'tmdb', payload });
      continue;
    }

    if (row.match === 'already_in_list') {
      reports.push(reportRow(row, 'already_in_list', 'already_in_list'));
      continue;
    }
    if (row.match === 'duplicate') {
      reports.push(reportRow(row, 'duplicate', row.reason || 'duplicate_in_import'));
      continue;
    }
    reports.push(reportRow(row, 'unmatched', row.reason || 'not_found'));
  }

  // Новый список без единого добавляемого фильма создавать незачем: это
  // пустая оболочка, а строки уже объяснены в отчёте.
  if (target.created && planned.length === 0) {
    const summary = summarizeApply(reports);
    return { list: null, report: buildApplyReport(reports, summary) };
  }

  let list = target.list;
  if (target.created) {
    const created = await List.create([{
      ownerId: target.ownerUserId,
      createdBy: viewer.viewerId,
      curatorId: null,
      title: target.title,
      description: '',
      isPublic: false,
      isFeatured: false,
      isOfficial: false
    }], session ? { session } : {});
    list = created[0];
    progress.createdListId = list._id;
  }

  let position = await ListItem.countDocuments({ listId: list._id })
    .session(session || null) + 1;

  for (const item of planned) {
    let filmId = item.filmId;

    if (item.type === 'tmdb') {
      const { film, created } = await upsertFilm(item.payload, viewer.viewerId, session);
      filmId = film._id;
      if (created) progress.createdFilmIds.push(film._id);
    }

    if (existingFilmIds.has(String(filmId))) {
      reports.push(reportRow(item.row, 'already_in_list', 'already_in_list', String(filmId)));
      continue;
    }

    // $setOnInsert + upsert: повторный apply или параллельный импорт не создаст
    // второй элемент с тем же filmId (уникальный индекс listId+filmId).
    const writeResult = await ListItem.updateOne(
      { listId: list._id, filmId },
      {
        $setOnInsert: {
          position,
          note: item.row.note || '',
          addedAt: new Date()
        }
      },
      { upsert: true, session: session || undefined }
    );

    const upsertedId = writeResult?.upsertedId
      || writeResult?.upserted?._id
      || null;

    if (upsertedId) {
      progress.createdItemIds.push(upsertedId);
      position += 1;
      reports.push(reportRow(item.row, 'added', null, String(filmId)));
    } else {
      reports.push(reportRow(item.row, 'already_in_list', 'already_in_list', String(filmId)));
    }
    existingFilmIds.add(String(filmId));
  }

  const summary = summarizeApply(reports);
  return { list, report: buildApplyReport(reports, summary) };
}

function summarizeApply(reports) {
  const summary = {
    total: reports.length,
    added: 0,
    alreadyInList: 0,
    duplicates: 0,
    unmatched: 0
  };
  for (const report of reports) {
    if (report.status === 'added') summary.added += 1;
    else if (report.status === 'already_in_list') summary.alreadyInList += 1;
    else if (report.status === 'duplicate') summary.duplicates += 1;
    else summary.unmatched += 1;
  }
  return summary;
}

/** Применение предпросмотра. */
async function applyImport({ viewer, importId }) {
  if (!mongoose.Types.ObjectId.isValid(String(importId))) {
    throw new ValidationError('Некорректный importId');
  }

  const job = await ImportJob.findById(importId);
  if (!job) throw new NotFoundError('Импорт не найден');
  assertJobAccess(viewer, job);

  if (job.status === 'applied') {
    return {
      list: job.listId ? await List.findById(job.listId) : null,
      report: job.report,
      alreadyApplied: true
    };
  }
  if (job.status !== 'preview') {
    throw new ConflictError('Импорт уже применяется или был отменён');
  }
  if (job.expiresAt && job.expiresAt.getTime() <= Date.now()) {
    await ImportJob.deleteOne({ _id: job._id });
    throw new ValidationError('Срок действия импорта истёк, загрузите CSV заново');
  }

  // Атомарно забираем job: два одновременных apply не должны оба писать.
  const claimed = await ImportJob.findOneAndUpdate(
    { _id: job._id, status: 'preview' },
    {
      $set: {
        status: 'applying',
        'applyProgress.startedAt': new Date()
      }
    },
    { returnDocument: 'after' }
  );
  if (!claimed) throw new ConflictError('Импорт уже применяется');

  // Цель проверяем ещё раз: список могли удалить, права — отозвать.
  let target;
  try {
    target = await resolveApplyTarget(claimed, viewer);
  } catch (error) {
    await ImportJob.updateOne(
      { _id: claimed._id },
      { $set: { status: 'failed', error: error.message, updatedAt: new Date() } }
    ).catch(() => {});
    throw error;
  }

  // Все обращения к TMDB — до записи. Ошибка на отдельном фильме не должна
  // откатывать уже готовые строки: она попадает в отчёт как unmatched.
  const payloads = new Map();
  const rowErrors = new Map();
  for (const row of claimed.rows) {
    if (row.match !== 'matched_tmdb' || !row.tmdbId) continue;
    if (payloads.has(row.tmdbId) || rowErrors.has(row.tmdbId)) continue;
    try {
      payloads.set(row.tmdbId, await fetchFilm(row.tmdbId));
    } catch (error) {
      if (error instanceof NotFoundError) {
        rowErrors.set(row.tmdbId, 'not_found_in_tmdb');
      } else if (isTmdbUnavailable(error)) {
        rowErrors.set(row.tmdbId, 'tmdb_unavailable');
      } else {
        rowErrors.set(row.tmdbId, 'tmdb_error');
      }
    }
  }

  const useTransaction = await supportsTransactions();
  const session = useTransaction ? await mongoose.startSession() : null;
  const progress = {
    createdFilmIds: [],
    createdItemIds: [],
    createdListId: null
  };

  let outcome;
  try {
    if (session) {
      await session.withTransaction(async () => {
        outcome = await performWrites({
          job: claimed,
          target,
          payloads,
          rowErrors,
          viewer,
          session,
          progress
        });
        await ImportJob.updateOne(
          { _id: claimed._id },
          {
            $set: {
              status: 'applied',
              report: outcome.report,
              listId: outcome.list?._id || claimed.listId,
              appliedAt: new Date(),
              updatedAt: new Date()
            }
          },
          { session }
        );
      });
    } else {
      outcome = await performWrites({
        job: claimed,
        target,
        payloads,
        rowErrors,
        viewer,
        session: null,
        progress
      });
      await ImportJob.updateOne(
        { _id: claimed._id },
        {
          $set: {
            status: 'applied',
            report: outcome.report,
            listId: outcome.list?._id || claimed.listId,
            appliedAt: new Date(),
            updatedAt: new Date()
          }
        }
      );
    }
  } catch (error) {
    if (!session) await rollbackProgress(progress);
    await ImportJob.updateOne(
      { _id: claimed._id },
      { $set: { status: 'failed', error: error.message, updatedAt: new Date() } }
    ).catch(() => {});
    throw error;
  } finally {
    if (session) await session.endSession();
  }

  return {
    list: outcome.list,
    report: outcome.report,
    alreadyApplied: false
  };
}

async function resolveApplyTarget(job, viewer) {
  if (job.listId) {
    const list = await List.findById(job.listId);
    if (!list) throw new NotFoundError('Список не найден');
    assertCanEditList(viewer, list);
    return { list, created: false };
  }

  if (!viewer.isAdmin) {
    throw new ForbiddenError('Создавать список при импорте может только админ');
  }
  if (!job.ownerUserId) {
    throw new ValidationError('Не указан владелец нового списка');
  }
  const owner = await User.findById(job.ownerUserId).select('_id');
  if (!owner) throw new ValidationError('Владелец списка не найден');

  return {
    ownerUserId: owner._id,
    title: job.title || DEFAULT_NEW_LIST_TITLE,
    created: true
  };
}

module.exports = {
  viewerOf,
  previewImport,
  retryImport,
  applyImport,
  cancelImport
};

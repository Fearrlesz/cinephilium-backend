// Списки фильмов: каталог, CRUD, элементы, клонирование и CSV-экспорт.
//
// DECISION: ownerId и createdBy не меняются через PATCH. Владение — не поле
// формы; перенос списка другому пользователю потребует отдельной операции с
// аудитом, а не «случайного» поля в PATCH.
//
// DECISION: перестановка — только «переместить на позицию N» (1-based).
// Drag-and-drop и отдельная библиотека не нужны: клиент присылает position,
// сервер сдвигает соседей и нормализует нумерацию 1..n.
const express = require('express');
const mongoose = require('mongoose');

const List = require('../models/List');
const ListItem = require('../models/ListItem');
const Film = require('../models/Film');
const User = require('../models/User');

const { authenticate } = require('../middleware/auth');
const { validateObjectId } = require('../middleware/validate');
const { writeLimiter } = require('../middleware/security');
const { resolveViewer } = require('../utils/viewer');
const {
  assertCanViewList,
  assertCanEditList
} = require('../utils/listAccess');
const {
  fetchLists,
  fetchListItems
} = require('../utils/listQuery');
const {
  LIST_FILM_SELECT,
  toListDetail,
  toListItem
} = require('../utils/listView');
const { buildLetterboxdCsv, exportFilename } = require('../utils/listCsv');
const {
  previewImport,
  retryImport,
  applyImport,
  cancelImport
} = require('../services/listImport');

const asyncHandler = require('../utils/asyncHandler');
const {
  NotFoundError,
  ValidationError,
  ForbiddenError,
  ConflictError
} = require('../utils/errors');
const { checkValidation } = require('../utils/validate');

const router = express.Router();

const TITLE_MAX = 120;
const DESCRIPTION_MAX = 2000;
const NOTE_MAX = 1000;

function authViewer(req) {
  return { viewerId: req.userId, isAdmin: Boolean(req.isAdmin) };
}

function isBoolean(value) {
  return typeof value === 'boolean';
}

function readTitle(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError('title должен быть непустой строкой');
  }
  const title = value.trim();
  if (title.length > TITLE_MAX) {
    throw new ValidationError(`title не должен превышать ${TITLE_MAX} символов`);
  }
  return title;
}

function readDescription(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ValidationError('description должен быть строкой');
  }
  if (value.length > DESCRIPTION_MAX) {
    throw new ValidationError(`description не должен превышать ${DESCRIPTION_MAX} символов`);
  }
  return value.trim();
}

function readNote(value) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw new ValidationError('note должен быть строкой');
  }
  if (value.length > NOTE_MAX) {
    throw new ValidationError(`note не должен превышать ${NOTE_MAX} символов`);
  }
  return value.trim();
}

function readPosition(value) {
  if (value === undefined || value === null) return undefined;
  const position = Number(value);
  if (!Number.isInteger(position) || position < 1) {
    throw new ValidationError('position должен быть целым числом от 1');
  }
  return position;
}

async function readCuratorId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (!mongoose.Types.ObjectId.isValid(String(value))) {
    throw new ValidationError('Некорректный curatorId');
  }
  const user = await User.findById(value).select('_id');
  if (!user) throw new ValidationError('Куратор не найден');
  return user._id;
}

function readFilmId(value) {
  if (!value || !mongoose.Types.ObjectId.isValid(String(value))) {
    throw new ValidationError('Некорректный filmId');
  }
  return value;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

async function loadListOr404(id) {
  const list = await List.findById(id);
  if (!list) throw new NotFoundError('Список не найден');
  return list;
}

async function listDetail(list, viewer, req) {
  const [items, owner, curator] = await Promise.all([
    fetchListItems(list._id),
    User.findById(list.ownerId).select('nickname avatar').lean(),
    list.curatorId ? User.findById(list.curatorId).select('nickname avatar').lean() : null
  ]);

  return toListDetail(list, {
    owner,
    curator,
    items,
    viewer,
    req
  });
}

/**
 * Сдвигает позиции соседей и ставит элемент на target. 1-based.
 * Возвращает актуальную позицию (после возможного clamp).
 */
async function moveItemToPosition(listId, item, requested) {
  const count = await ListItem.countDocuments({ listId });
  if (count === 0) return 1;
  const target = clamp(requested, 1, count);
  if (target === item.position) return target;

  const operations = [];
  if (target < item.position) {
    operations.push({
      updateMany: {
        filter: { listId, position: { $gte: target, $lt: item.position } },
        update: { $inc: { position: 1 } }
      }
    });
  } else {
    operations.push({
      updateMany: {
        filter: { listId, position: { $gt: item.position, $lte: target } },
        update: { $inc: { position: -1 } }
      }
    });
  }
  operations.push({
    updateOne: {
      filter: { _id: item._id },
      update: { $set: { position: target } }
    }
  });

  await ListItem.bulkWrite(operations, { ordered: true });
  item.position = target;
  return target;
}

/** Убирает дыры и дубли нумерации после удаления/перестановки. */
async function normalizePositions(listId) {
  const items = await ListItem.find({ listId })
    .select('_id position')
    .sort({ position: 1, _id: 1 })
    .lean();

  const operations = [];
  items.forEach((item, index) => {
    const expected = index + 1;
    if (item.position !== expected) {
      operations.push({
        updateOne: {
          filter: { _id: item._id },
          update: { $set: { position: expected } }
        }
      });
    }
  });

  if (operations.length) {
    await ListItem.bulkWrite(operations, { ordered: false });
  }
}

// ─────────────────────────── КАТАЛОГ ───────────────────────────

// GET /api/lists — свои и публичные. Гость видит только публичные.
router.get('/', asyncHandler(async (req, res) => {
  const viewer = await resolveViewer(req);
  res.json(await fetchLists({ viewer, query: req.query }));
}));

// GET /api/lists/featured — публичная featured-подборка.
// Объявлен ДО /:id, иначе "featured" попадёт в :id.
router.get('/featured', asyncHandler(async (req, res) => {
  const viewer = await resolveViewer(req);
  res.json(await fetchLists({ viewer, query: req.query, featuredOnly: true }));
}));

// GET /api/lists/official — официальные списки редакции.
// Объявлен ДО /:id, иначе "official" попадёт в :id.
router.get('/official', asyncHandler(async (req, res) => {
  const viewer = await resolveViewer(req);
  res.json(await fetchLists({ viewer, query: req.query, officialOnly: true }));
}));

// ─────────────────────────── ИМПОРТ ИЗ LETTERBOXD ───────────────────────────
//
// Три шага: preview → apply | cancel. Preview создаёт только ImportJob и
// ничего не пишет в список; apply — единственная операция, меняющая lists/
// listitems/films. Объявлены ДО /:id, чтобы "import" не попал в :id.

// POST /api/lists/import/preview — разобрать CSV и показать матчинг.
router.post('/import/preview', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  const result = await previewImport({
    viewer: authViewer(req),
    body: req.body || {}
  });
  res.status(200).json(result);
}));

// POST /api/lists/import/:importId/retry — повторить матчинг ненайденных строк.
router.post('/import/:importId/retry', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  res.json(await retryImport({
    viewer: authViewer(req),
    importId: req.params.importId
  }));
}));

// POST /api/lists/import/:importId/apply — применить предпросмотр.
router.post('/import/:importId/apply', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  const result = await applyImport({
    viewer: authViewer(req),
    importId: req.params.importId
  });

  res.json({
    list: result.list ? await listDetail(result.list, authViewer(req), req) : null,
    report: result.report,
    alreadyApplied: result.alreadyApplied === true
  });
}));

// DELETE /api/lists/import/:importId — отменить предпросмотр.
router.delete('/import/:importId', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  res.json(await cancelImport({
    viewer: authViewer(req),
    importId: req.params.importId
  }));
}));

// POST /api/lists — создать список. Владелец — текущий пользователь.
router.post('/', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const title = readTitle(body.title);
  const description = readDescription(body.description) ?? '';

  if (body.isPublic !== undefined && !isBoolean(body.isPublic)) {
    throw new ValidationError('isPublic должен быть true или false');
  }
  if (body.isFeatured !== undefined && !isBoolean(body.isFeatured)) {
    throw new ValidationError('isFeatured должен быть true или false');
  }
  if (body.isFeatured === true && !req.isAdmin) {
    throw new ForbiddenError('Featured-списки может создавать только админ');
  }
  if (body.isOfficial !== undefined && !isBoolean(body.isOfficial)) {
    throw new ValidationError('isOfficial должен быть true или false');
  }
  if (body.isOfficial === true && !req.isAdmin) {
    throw new ForbiddenError('Официальные списки редакции может создавать только админ');
  }

  const curatorId = (await readCuratorId(body.curatorId)) ?? null;

  const list = await List.create({
    ownerId: req.userId,
    createdBy: req.userId,
    curatorId,
    title,
    description,
    // Официальный список — публичная витрина редакции: приватность ему
    // не положена, иначе гость увидел бы пустой раздел «От редакции».
    isPublic: body.isPublic === true || body.isOfficial === true,
    isFeatured: body.isFeatured === true,
    isOfficial: body.isOfficial === true
  });

  const viewer = authViewer(req);
  res.status(201).json({ list: await listDetail(list, viewer, req) });
}));

// GET /api/lists/:id — список с фильмами.
router.get('/:id', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const viewer = await resolveViewer(req);
  const list = await loadListOr404(req.params.id);
  assertCanViewList(viewer, list);

  res.json({ list: await listDetail(list, viewer, req) });
}));

// PATCH /api/lists/:id — title/description/isPublic/curatorId (+isFeatured/isOfficial админу).
// ownerId/createdBy не меняются: даже если клиент прислал их, они игнорируются.
router.patch('/:id', writeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const list = await loadListOr404(req.params.id);
  const viewer = authViewer(req);
  assertCanEditList(viewer, list);

  const body = req.body || {};
  const updates = { updatedAt: new Date() };

  if (body.title !== undefined) updates.title = readTitle(body.title);
  if (body.description !== undefined) updates.description = readDescription(body.description);

  if (body.isPublic !== undefined) {
    if (!isBoolean(body.isPublic)) throw new ValidationError('isPublic должен быть true или false');
    updates.isPublic = body.isPublic;
  }

  if (body.curatorId !== undefined) {
    updates.curatorId = await readCuratorId(body.curatorId);
  }

  if (body.isFeatured !== undefined) {
    if (!isBoolean(body.isFeatured)) throw new ValidationError('isFeatured должен быть true или false');
    if (!req.isAdmin) {
      throw new ForbiddenError('Featured-списками управляет только админ');
    }
    updates.isFeatured = body.isFeatured;
  }

  if (body.isOfficial !== undefined) {
    if (!isBoolean(body.isOfficial)) throw new ValidationError('isOfficial должен быть true или false');
    if (!req.isAdmin) {
      throw new ForbiddenError('Официальными списками редакции управляет только админ');
    }
    updates.isOfficial = body.isOfficial;
  }

  const nextOfficial = updates.isOfficial !== undefined ? updates.isOfficial : list.isOfficial === true;
  if (nextOfficial && updates.isPublic === false) {
    throw new ValidationError('Официальный список не может быть приватным');
  }
  if (nextOfficial) updates.isPublic = true;

  const updated = await List.findByIdAndUpdate(
    list._id,
    { $set: updates },
    { new: true, runValidators: true }
  );

  res.json({ list: await listDetail(updated, viewer, req) });
}));

// DELETE /api/lists/:id — удалить список и его элементы.
router.delete('/:id', writeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const list = await loadListOr404(req.params.id);
  assertCanEditList(authViewer(req), list);

  await ListItem.deleteMany({ listId: list._id });
  await List.deleteOne({ _id: list._id });

  res.json({ deleted: true, id: list._id });
}));

// POST /api/lists/:id/clone — бесплатная копия для любого авторизованного.
router.post('/:id/clone', writeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const source = await loadListOr404(req.params.id);
  assertCanViewList(authViewer(req), source);

  const title = `${source.title} (копия)`.slice(0, TITLE_MAX);
  const clone = await List.create({
    ownerId: req.userId,
    createdBy: req.userId,
    curatorId: null,
    title,
    description: source.description || '',
    // Копия приватна: клонирование публичного списка не должно само публиковать
    // чужую подборку от вашего имени.
    isPublic: false,
    isFeatured: false,
    // Официальный статус не наследуется: копия — личный список клонировавшего.
    isOfficial: false
  });

  const sourceItems = await ListItem.find({ listId: source._id }).sort({ position: 1, _id: 1 }).lean();
  if (sourceItems.length) {
    try {
      await ListItem.insertMany(sourceItems.map(item => ({
        listId: clone._id,
        filmId: item.filmId,
        position: item.position,
        note: item.note || ''
      })));
    } catch (error) {
      await ListItem.deleteMany({ listId: clone._id });
      await List.deleteOne({ _id: clone._id });
      throw error;
    }
  }

  res.status(201).json({ list: await listDetail(clone, authViewer(req), req) });
}));

// GET /api/lists/:id/export — CSV в формате Letterboxd import.
router.get('/:id/export', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const viewer = await resolveViewer(req);
  const list = await loadListOr404(req.params.id);
  assertCanViewList(viewer, list);

  const items = await fetchListItems(list._id);
  const csv = buildLetterboxdCsv(items.map(item => ({
    film: item.filmId,
    note: item.note
  })));

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${exportFilename(list)}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(csv);
}));

// ─────────────────────────── ЭЛЕМЕНТЫ ───────────────────────────

// POST /api/lists/:id/items — добавить фильм.
router.post('/:id/items', writeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const list = await loadListOr404(req.params.id);
  assertCanEditList(authViewer(req), list);

  const body = req.body || {};
  const filmId = readFilmId(body.filmId);
  const note = readNote(body.note) ?? '';
  const requestedPosition = readPosition(body.position);

  const film = await Film.findById(filmId).select('_id');
  if (!film) throw new NotFoundError('Фильм не найден');

  const existing = await ListItem.findOne({ listId: list._id, filmId: film._id }).select('_id');
  if (existing) throw new ConflictError('Фильм уже есть в списке');

  const count = await ListItem.countDocuments({ listId: list._id });
  const position = clamp(requestedPosition ?? count + 1, 1, count + 1);

  if (position <= count) {
    await ListItem.updateMany(
      { listId: list._id, position: { $gte: position } },
      { $inc: { position: 1 } }
    );
  }

  let item;
  try {
    item = await ListItem.create({
      listId: list._id,
      filmId: film._id,
      position,
      note
    });
  } catch (error) {
    if (error?.code === 11000) throw new ConflictError('Фильм уже есть в списке');
    throw error;
  }

  const populated = await ListItem.findById(item._id)
    .populate('filmId', LIST_FILM_SELECT);

  res.status(201).json({ item: toListItem(populated, req) });
}));

// PATCH /api/lists/:id/items/:itemId — заметка и/или «переместить на позицию N».
router.patch('/:id/items/:itemId', writeLimiter, authenticate, validateObjectId('id'), validateObjectId('itemId'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const list = await loadListOr404(req.params.id);
  assertCanEditList(authViewer(req), list);

  const item = await ListItem.findOne({ _id: req.params.itemId, listId: list._id });
  if (!item) throw new NotFoundError('Элемент списка не найден');

  const body = req.body || {};
  const note = readNote(body.note);
  const position = readPosition(body.position);

  if (note !== undefined) item.note = note;
  if (position !== undefined) {
    await moveItemToPosition(list._id, item, position);
    await normalizePositions(list._id);
  }
  if (note !== undefined) {
    await ListItem.updateOne({ _id: item._id }, { $set: { note: item.note } });
  }

  const populated = await ListItem.findById(item._id)
    .populate('filmId', LIST_FILM_SELECT);

  res.json({ item: toListItem(populated, req) });
}));

// DELETE /api/lists/:id/items/:itemId — убрать фильм и сомкнуть нумерацию.
router.delete('/:id/items/:itemId', writeLimiter, authenticate, validateObjectId('id'), validateObjectId('itemId'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const list = await loadListOr404(req.params.id);
  assertCanEditList(authViewer(req), list);

  const item = await ListItem.findOne({ _id: req.params.itemId, listId: list._id });
  if (!item) throw new NotFoundError('Элемент списка не найден');

  await ListItem.deleteOne({ _id: item._id });
  await normalizePositions(list._id);

  res.json({ deleted: true, id: item._id });
}));

module.exports = router;

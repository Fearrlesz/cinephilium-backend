const express = require('express');
const mongoose = require('mongoose');
const Watch = require('../models/Watch');
const Film  = require('../models/Film');
const User  = require('../models/User');
const { authenticate } = require('../middleware/auth');
const { validateObjectId } = require('../middleware/validate');
const { writeLimiter, extractBearer } = require('../middleware/security');
const { verifyAccessToken } = require('../utils/jwt');
const { incCounter } = require('../utils/counters');
const { canViewProfile, hiddenProfileStub } = require('../utils/privacy');
const { listDiary, presentWatch } = require('../utils/diaryQuery');

const asyncHandler = require('../utils/asyncHandler');
const { NotFoundError, ValidationError, AppError } = require('../utils/errors');
const { checkValidation } = require('../utils/validate');

const router = express.Router();

const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 30;

// Нормализация тегов: trim, выкинуть пустые, схлопнуть дубли без учёта регистра,
// сохранив первое написание. Превышение лимитов — 400, а не молчаливое обрезание:
// иначе пользователь не поймёт, почему теги пропали.
function normalizeTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return [];
  if (!Array.isArray(rawTags)) throw new ValidationError('tags должен быть массивом строк');

  const result = [];
  const seen = new Set();

  for (const raw of rawTags) {
    if (typeof raw !== 'string') throw new ValidationError('Каждый тег должен быть строкой');
    const tag = raw.trim();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) {
      throw new ValidationError(`Тег длиннее ${MAX_TAG_LENGTH} символов`);
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }

  if (result.length > MAX_TAGS) throw new ValidationError(`Не больше ${MAX_TAGS} тегов на запись`);
  return result;
}

// Дата просмотра: прошлое — норма (люди заносят старые просмотры задним числом),
// будущего не бывает. Разрешаем любой момент сегодняшнего дня по серверному
// времени, запрещаем начиная с завтрашнего: «отметил, что посмотрю завтра» —
// это watchlist, а не дневник.
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function localDateKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function parseWatchedAt(value, now = new Date()) {
  if (value === undefined || value === null || value === '') return new Date(now);

  const raw = typeof value === 'string' ? value.trim() : value;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) throw new ValidationError('Некорректная дата просмотра');

  // date-only не несёт часового пояса и парсится как UTC-полночь. Сравнивать его
  // с концом серверных суток нельзя: в UTC+3 «сегодня» после полуночи выглядело
  // бы будущим, а в UTC-8 «завтра» проходило бы как сегодня. Сравниваем даты.
  if (typeof raw === 'string' && DATE_ONLY_PATTERN.test(raw)) {
    if (raw > localDateKey(now)) {
      throw new ValidationError('Дата просмотра не может быть в будущем');
    }
    return date;
  }

  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  if (date.getTime() > endOfToday.getTime()) {
    throw new ValidationError('Дата просмотра не может быть в будущем');
  }

  return date;
}

function parseBoolean(value, field) {
  if (value === undefined) return false;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new ValidationError(`${field} должен быть true или false`);
}

async function loadViewer(req) {
  let viewerId = null;
  let isAdmin = false;

  const token = extractBearer(req);
  if (token) {
    try {
      const decoded = verifyAccessToken(token);
      viewerId = decoded.userId;
      const viewer = await User.findById(viewerId).select('isAdmin');
      isAdmin = viewer?.isAdmin || false;
    } catch { /* игнор: публичный дневник доступен и без токена */ }
  }

  return { viewerId, isAdmin };
}

// POST /api/watches — отметить просмотр.
// Не гейтится ничем: это самое дешёвое действие в системе, дешевле vibe.
// DECISION: B-PRIVACY/retro-fit — приватность профиля на это не влияет: свой
// дневник доступен владельцу всегда, флаги скрывают чужие глаза, а не свои руки.
// DECISION: B5/8 — оценка НЕ создаёт запись дневника автоматически: дата
// «сегодня» была бы ложью о реальном просмотре. Связь появляется только
// по явному watchId при создании оценки/рецензии (B5/2).
// DECISION: B5/5 — событие в общую ленту не создаётся: дневник — память,
// а не сигнал, и пересмотры не должны забивать поток.
// DECISION: B6/3B — автоудаления из watchlist при создании Watch НЕТ: бэк watchlist
// здесь не трогает вообще. Фильм остаётся в «Хочу посмотреть» до явного удаления;
// предложение убрать его — задача F-серии, а не молчаливое действие сервера.
router.post('/', writeLimiter, authenticate, asyncHandler(async (req, res, next) => {
  const body = req.body || {};
  const { filmId } = body;

  if (!filmId || !mongoose.Types.ObjectId.isValid(String(filmId))) {
    throw new ValidationError('Некорректный filmId');
  }

  const film = await Film.findById(filmId);
  if (!film) throw new NotFoundError('Фильм не найден');

  const watch = await Watch.create({
    userId: req.userId,
    filmId,
    watchedAt: parseWatchedAt(body.watchedAt),
    // DECISION: B5/4 — пересмотр ставит пользователь.
    isRewatch: parseBoolean(body.isRewatch, 'isRewatch'),
    tags: normalizeTags(body.tags)
  });

  await incCounter(req.userId, 'watches', 1);

  res.status(201).json(presentWatch(watch, req));
}));

// GET /api/watches/me — свой дневник. Приватность не гейтит (см. DECISION выше).
router.get('/me', authenticate, asyncHandler(async (req, res, next) => {
  const result = await listDiary(req.userId, req.query, req);
  res.json(result);
}));

// GET /api/watches/user/:userId — публичный дневник (алиас: GET /api/users/:id/watches).
// DECISION: B-PRIVACY/retro-fit — сначала скрытый профиль (404, личный раздел),
// потом настройка дневника (403 DIARY_PRIVATE). Закрытый дневник — не 404:
// профиль виден, просто дневник убран, и фронт должен показать плашку.
router.get('/user/:userId', validateObjectId('userId'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const target = await User.findById(req.params.userId).select('privacy diaryPrivate nickname avatar');
  if (!target) throw new NotFoundError('Пользователь не найден');

  const { viewerId, isAdmin } = await loadViewer(req);
  const viewer = viewerId ? { userId: viewerId, isAdmin } : null;

  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  const isOwner = Boolean(viewerId) && String(viewerId) === String(target._id);
  if (target.diaryPrivate && !isOwner && !isAdmin) {
    throw new AppError('DIARY_PRIVATE', 'Пользователь закрыл свой дневник', 403);
  }

  const result = await listDiary(target._id, req.query, req);
  res.json({ ...result, private: target.diaryPrivate === true });
}));

// GET /api/watches/:filmId/count — «N просмотров» фильма.
// DECISION: B-PRIVACY/retro-fit — не фильтрует скрытых: это публичное число
// по фильму, а не страница профиля (F1 — данные скрытых участвуют в публичном).
router.get('/:filmId/count', validateObjectId('filmId'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const count = await Watch.countDocuments({ filmId: req.params.filmId });
  res.json({ filmId: req.params.filmId, count });
}));

// PATCH /api/watches/settings — открыть/закрыть дневник.
router.patch('/settings', authenticate, asyncHandler(async (req, res, next) => {
  const value = req.body?.private;
  if (value === undefined) throw new ValidationError('Нужно поле private');

  const isPrivate = parseBoolean(value, 'private');
  await User.updateOne({ _id: req.userId }, { $set: { diaryPrivate: isPrivate } });

  res.json({ private: isPrivate });
}));

// DELETE /api/watches/:id — удалить свою запись.
// Чужую отдаём как 404, чтобы не подтверждать существование записи.
// Каскада нет: удаление записи дневника не трогает связанную оценку/рецензию —
// это разные сущности со своим жизненным циклом.
// DECISION: B-PRIVACY/retro-fit — не гейтится приватностью: своё удаление
// не должно зависеть от того, скрыт профиль или нет.
router.delete('/:id', writeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const watch = await Watch.findById(req.params.id);
  if (!watch || String(watch.userId) !== String(req.userId)) {
    throw new NotFoundError('Запись дневника не найдена');
  }

  await Watch.deleteOne({ _id: watch._id });
  await incCounter(req.userId, 'watches', -1);

  res.json({ deleted: true, id: watch._id });
}));

module.exports = router;
// Экспорт для тестов границы суток: парсер принимает точку отсчёта, чтобы
// проверять date-only независимо от реального времени и часового пояса машины.
module.exports.parseWatchedAt = parseWatchedAt;

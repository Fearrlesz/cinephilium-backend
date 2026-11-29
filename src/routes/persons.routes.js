// Страница персоны (B-FILM/P4). READ-ONLY: здесь ничего не создаётся и не
// обновляется — Person/Studio заводит P8, а до него данные берутся из
// денормализованных Film.credits (см. src/utils/creditDirectory.js).
//
// Контракт зафиксирован фронтом:
//   GET /api/persons?q=&limit=   -> { items: [{ id, tmdbId, name, profilePath }] }
//   GET /api/persons/:id         -> { id, tmdbId, name, originalName, profilePath,
//                                     department, filmographyCount }
//   GET /api/persons/:id/films   -> { items: [карточки], pagination }
//
// :id — числовой tmdbId ИЛИ 24-символьный ObjectId. Оба варианта дают одну и ту
// же персону: до P8 personId в credits равен null, и фронт строит ссылки по
// tmdbPersonId; после P8 те же ссылки продолжат работать по ObjectId.
const express = require('express');
const Film = require('../models/Film');
const asyncHandler = require('../utils/asyncHandler');
const { AppError } = require('../utils/errors');
const { parsePaging } = require('../utils/paging');
const {
  PERSON_DIRECTORY,
  parseDirectoryId,
  directoryMatch,
  findDirectoryEntry,
  listDirectoryFilms,
  searchPersons
} = require('../utils/creditDirectory');

const router = express.Router();

// DECISION: поиск ограничен сверху двадцатью: это подсказка «начни вводить имя»,
// а не страница каталога персон. Лимит в P5 будет отдельным решением.
const SEARCH_LIMIT_DEFAULT = 10;
const SEARCH_LIMIT_MAX = 20;

// Код ошибки машиночитаемый: фронт различает «персона не найдена» и сбой сети,
// а не парсит русский текст (тот же принцип, что PROFILE_HIDDEN/FILM_NOT_FOUND).
function personNotFound() {
  return new AppError('PERSON_NOT_FOUND', 'Персона не найдена', 404);
}

function publicPerson(entry, filmographyCount) {
  const tmdbId = entry.tmdbPersonId ?? null;

  return {
    id: entry.personId ? String(entry.personId) : (tmdbId ? String(tmdbId) : null),
    tmdbId,
    name: entry.name || '',
    originalName: entry.originalName || '',
    profilePath: entry.profilePath || '',
    department: entry.department || '',
    filmographyCount
  };
}

function parsedOrThrow(rawId) {
  const parsed = parseDirectoryId(rawId);
  if (!parsed) throw personNotFound();
  return parsed;
}

// GET /api/persons?q= — автодополнение по именам из credits.
router.get('/', asyncHandler(async (req, res) => {
  // req.query может прийти массивом (?q[]=a): иначе Mongoose/RegExp упадут в 500.
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const limit = Math.min(
    SEARCH_LIMIT_MAX,
    Math.max(1, parseInt(req.query.limit, 10) || SEARCH_LIMIT_DEFAULT)
  );

  // Пустой q — не ошибка: поиск ещё не начали, показывать нечего.
  res.json({ items: await searchPersons(q, limit) });
}));

// GET /api/persons/:id/films — фильмография. ОБЯЗАТЕЛЬНО до /:id по смыслу
// (Express и так различит два сегмента, но порядок фиксируем явно, как в
// films.routes.js:45).
router.get('/:id/films', asyncHandler(async (req, res) => {
  const parsed = parsedOrThrow(req.params.id);
  const match = directoryMatch(parsed, PERSON_DIRECTORY);
  const paging = parsePaging(req.query);

  const { items, pagination } = await listDirectoryFilms(match, req, paging);

  // Пустая фильмография означает, что такой персоны нет: credit-строка без
  // фильма не существует, поэтому 404 честнее пустого списка с total: 0.
  if (pagination.total === 0) throw personNotFound();

  res.json({ items, pagination });
}));

// GET /api/persons/:id
router.get('/:id', asyncHandler(async (req, res) => {
  const parsed = parsedOrThrow(req.params.id);
  const match = directoryMatch(parsed, PERSON_DIRECTORY);

  const [entry, filmographyCount] = await Promise.all([
    findDirectoryEntry(match, parsed, PERSON_DIRECTORY),
    Film.countDocuments(match)
  ]);

  if (!entry) throw personNotFound();

  res.json(publicPerson(entry, filmographyCount));
}));

module.exports = router;

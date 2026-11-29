// Страница студии (B-FILM/P4). READ-ONLY, по тем же правилам, что и
// persons.routes.js: источник — Film.studios, справочник Studio заполнит P8.
//
// Контракт:
//   GET /api/studios/:id       -> { id, tmdbId, name, logoPath, country, filmsCount }
//   GET /api/studios/:id/films -> { items: [карточки], pagination }
//
// :id — числовой tmdbId ИЛИ 24-символьный ObjectId; оба ключа дают одну студию.
const express = require('express');
const Film = require('../models/Film');
const asyncHandler = require('../utils/asyncHandler');
const { AppError } = require('../utils/errors');
const { parsePaging } = require('../utils/paging');
const {
  STUDIO_DIRECTORY,
  parseDirectoryId,
  directoryMatch,
  findDirectoryEntry,
  listDirectoryFilms
} = require('../utils/creditDirectory');

const router = express.Router();

function studioNotFound() {
  return new AppError('STUDIO_NOT_FOUND', 'Студия не найдена', 404);
}

function publicStudio(entry, filmsCount) {
  const tmdbId = entry.tmdbId ?? null;

  return {
    id: entry.studioId ? String(entry.studioId) : (tmdbId ? String(tmdbId) : null),
    tmdbId,
    name: entry.name || '',
    logoPath: entry.logoPath || '',
    country: entry.country || '',
    filmsCount
  };
}

function parsedOrThrow(rawId) {
  const parsed = parseDirectoryId(rawId);
  if (!parsed) throw studioNotFound();
  return parsed;
}

router.get('/:id/films', asyncHandler(async (req, res) => {
  const parsed = parsedOrThrow(req.params.id);
  const match = directoryMatch(parsed, STUDIO_DIRECTORY);
  const paging = parsePaging(req.query);

  const { items, pagination } = await listDirectoryFilms(match, req, paging);

  if (pagination.total === 0) throw studioNotFound();

  res.json({ items, pagination });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const parsed = parsedOrThrow(req.params.id);
  const match = directoryMatch(parsed, STUDIO_DIRECTORY);

  const [entry, filmsCount] = await Promise.all([
    findDirectoryEntry(match, parsed, STUDIO_DIRECTORY),
    Film.countDocuments(match)
  ]);

  if (!entry) throw studioNotFound();

  res.json(publicStudio(entry, filmsCount));
}));

module.exports = router;

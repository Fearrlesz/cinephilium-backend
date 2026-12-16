// Публичный поиск: фильмы, люди, студии.
//
// GET /api/search?q=&limit=8
// GET /api/search/suggest?q=
//
// Роут только валидирует вход и передаёт работу сервису: вся нормализация,
// ранжирование и кэш живут в src/services/search.js, чтобы каталог и палитра
// получали одинаковый ответ.
const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const { ValidationError } = require('../utils/errors');
const {
  clampLimit,
  parseFilmFilter,
  searchAllCached,
  getSuggest
} = require('../services/search');
const { QUERY_MAX } = require('../utils/searchText');

const router = express.Router();

// req.query.q может быть массивом (?q[]=a&q[]=b) или объектом — Mongoose на
// таком входе бросает CastError и отдаёт 500. Явная проверка типа превращает
// это в понятный 400, как в /films/search-by-title.
function parseQueryParam(raw) {
  if (typeof raw !== 'string') {
    throw new ValidationError('Поисковый запрос не указан');
  }

  const query = raw.trim();
  if (!query) throw new ValidationError('Поисковый запрос не указан');

  return query.slice(0, QUERY_MAX);
}

// /suggest объявлен раньше корневого маршрута: express 5 различает точные пути,
// но порядок оставлен очевидным для читателя.
router.get('/suggest', asyncHandler(async (req, res) => {
  const query = parseQueryParam(req.query.q);
  res.json(await getSuggest(query));
}));

router.get('/', asyncHandler(async (req, res) => {
  const query = parseQueryParam(req.query.q);
  const limit = clampLimit(req.query.limit);
  // Фильтры те же, что у GET /api/films: поиск в пикере списка умеет
  // сочетать жанр/годы/оценки с «умным» поиском по названию.
  const filmFilter = parseFilmFilter(req.query);

  res.json(await searchAllCached(query, { limit, req, filmFilter }));
}));

module.exports = router;
// Общая выборка оценок фильма для GET /films/:id/ratings и /films/:id/users.
// Оба роута показывают один и тот же набор (weight != 0), но разные проекции,
// поэтому populate/select/sort/count живут здесь, а форматирование — в роутах.
const Rating = require('../models/Rating');
const { parsePaging, paginationMeta } = require('./paging');

const FILM_RATINGS_FILTER = { weight: { $ne: 0 } };

/**
 * DECISION: сортировка фиксированная — createdAt:-1. «Сортировка оценок»
 * (по баллам, полезности и т.п.) — отдельная задача, здесь её не добавляем.
 *
 * extraFilter позволяет вызвавшему роуту сузить выборку (например, «Все оценки»
 * исключает скрытые профили) — и find, и countDocuments получают его вместе
 * с базовым фильтром, поэтому pagination.total остаётся честным.
 */
async function listFilmRatings(filmId, req, { select, populate, extraFilter = {}, paging } = {}) {
  // paging задаётся вызывающим, когда страница приходит не из req.query:
  // бандл страницы фильма берёт отдельные commentPage/reviewPage/usersPage.
  const { page, limit, skip } = paging || parsePaging(req?.query);
  const filter = { filmId, ...FILM_RATINGS_FILTER, ...extraFilter };

  const [ratings, total] = await Promise.all([
    Rating.find(filter)
      .populate(populate)
      .select(select)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    // total считается тем же фильтром, что и find: иначе pages обещает
    // страницы, которых нет (weight: 0 в выдачу не попадает).
    Rating.countDocuments(filter)
  ]);

  return { ratings, pagination: paginationMeta({ page, limit, total }) };
}

module.exports = { listFilmRatings, FILM_RATINGS_FILTER };

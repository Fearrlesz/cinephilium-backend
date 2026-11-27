// Публичная проекция Film для ответа POST /api/films/import.
//
// Наружу уходит явный список полей, а не документ целиком: createdBy — это
// ObjectId автора импорта, и он не нужен клиенту для перехода на страницу
// фильма. Новое поле схемы само не утечёт — его придётся добавить сюда
// осознанно (как в src/utils/ratingView.js).
const PUBLIC_FILM_FIELDS = [
  '_id',
  'tmdbId',
  'title',
  'year',
  'posterPath',
  'poster',
  'description',
  'genres',
  'director',
  'actors',
  'trailer',
  'createdAt',
  'likesCount'
];

function toPublicFilm(film) {
  if (!film) return null;
  const source = typeof film.toObject === 'function' ? film.toObject() : film;

  const result = {};
  for (const field of PUBLIC_FILM_FIELDS) {
    if (source[field] !== undefined) result[field] = source[field];
  }
  return result;
}

module.exports = { PUBLIC_FILM_FIELDS, toPublicFilm };

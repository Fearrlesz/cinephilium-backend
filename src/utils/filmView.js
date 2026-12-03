// Публичная проекция Film для ответа POST /api/films/import.
//
// Список полей живёт в src/utils/filmFields.js (PUBLIC_FIELDS): новое поле
// фильма добавляется ТОЛЬКО там, иначе ответ импорта и страница фильма начнут
// расходиться. createdBy наружу не уходит: это ObjectId автора импорта, клиенту
// он не нужен.
const { PUBLIC_FIELDS, pickFields } = require('./filmFields');

function toPublicFilm(film) {
  if (!film) return null;
  return pickFields(film, 'public');
}

module.exports = { PUBLIC_FIELDS, toPublicFilm };

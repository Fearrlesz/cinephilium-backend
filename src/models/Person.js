const mongoose = require('mongoose');

// DECISION: B-FILM/1-person — персона существует отдельно от credit-строки.
// В Film.credits имя и profilePath продублированы денормализованно (страница
// фильма не делает populate), но personId остаётся: по нему строятся будущие
// страницы персон, фильтр каталога и переимпорт. Источник истины — эта
// коллекция; денормализация в Film — снимок на момент импорта (P8 сверяет).
const personSchema = new mongoose.Schema({
  // DECISION: sparse, как у Film.tmdbId: персону можно завести вручную
  // (без TMDB), и такие записи не должны конфликтовать между собой.
  tmdbId:             { type: Number, unique: true, sparse: true },
  name:               { type: String, required: true },
  originalName:       { type: String, default: '' },
  profilePath:        { type: String, default: '' },
  knownForDepartment: { type: String, default: '' },
  birthday:           { type: Date, default: null },
  deathday:           { type: Date, default: null },
  biography:          { type: String, default: '' },
  createdAt:          { type: Date, default: Date.now }
});

module.exports = mongoose.model('Person', personSchema);

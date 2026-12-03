const mongoose = require('mongoose');

// DECISION: B-FILM/1-studio — студия-справочник для Film.studios.
// Film.studios хранит name/logoPath/country денормализованно рядом со
// studioId: карточке и странице фильма не нужен populate, а ссылка остаётся
// для фильтра каталога (?studio=) и будущей страницы студии.
const studioSchema = new mongoose.Schema({
  // DECISION: sparse — ручная студия без TMDB не блокирует другие такие же.
  tmdbId:   { type: Number, unique: true, sparse: true },
  name:     { type: String, required: true },
  logoPath: { type: String, default: '' },
  country:  { type: String, default: '' }
});

module.exports = mongoose.model('Studio', studioSchema);

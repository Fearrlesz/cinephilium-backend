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
  // DECISION: 008 — денормализованное имя для поиска. select: false и хуки
  // повторяют контракт Film.titleLower: наружу поле не уходит, но по индексу
  // работает единый /api/search.
  nameLower:          { type: String, select: false },
  originalName:       { type: String, default: '' },
  profilePath:        { type: String, default: '' },
  knownForDepartment: { type: String, default: '' },
  birthday:           { type: Date, default: null },
  deathday:           { type: Date, default: null },
  biography:          { type: String, default: '' },
  createdAt:          { type: Date, default: Date.now }
});

personSchema.index({ nameLower: 1 });

function withNameLower(doc) {
  if (typeof doc.name === 'string') doc.nameLower = doc.name.toLowerCase();
}

personSchema.pre('validate', function () {
  withNameLower(this);
});

personSchema.pre('insertMany', function (docs) {
  for (const doc of docs) withNameLower(doc);
});

// P8 будет писать справочник через upsert: без этого хука nameLower остался
// бы пустым, и поиск по людям молча перестал бы находить новые записи.
personSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], function () {
  const update = this.getUpdate();
  if (!update || typeof update !== 'object' || Array.isArray(update)) return;

  const name = update.$set?.name ?? (
    this.getOptions()?.upsert ? update.$setOnInsert?.name : undefined
  );
  if (typeof name !== 'string') return;

  this.setUpdate({ ...update, $set: { ...(update.$set || {}), nameLower: name.toLowerCase() } });
});

module.exports = mongoose.model('Person', personSchema);

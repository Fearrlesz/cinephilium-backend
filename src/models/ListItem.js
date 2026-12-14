const mongoose = require('mongoose');

// Элемент списка: фильм + позиция + заметка.
//
// DECISION: position — 1-based и хранится явно. Уникального индекса на
// (listId, position) НЕТ: перестановка «на позицию N» двигает соседей и на
// короткое время допускает одинаковые номера. Уникальность фильма в списке
// важнее и обеспечивается индексом (listId, filmId).
const listItemSchema = new mongoose.Schema({
  listId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'List',
    required: true
  },
  filmId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Film',
    required: true
  },
  position: {
    type: Number,
    required: true,
    min: 1
  },
  note: {
    type: String,
    default: '',
    trim: true,
    maxlength: 1000
  },
  addedAt: {
    type: Date,
    default: Date.now
  }
});

// Один фильм — одна строка списка. Защита от двойного добавления и гонки.
listItemSchema.index({ listId: 1, filmId: 1 }, { unique: true });
// Чтение списка в порядке позиций.
listItemSchema.index({ listId: 1, position: 1 });
// «Входит в списки» на странице фильма и будущие агрегаты.
listItemSchema.index({ filmId: 1 });

module.exports = mongoose.model('ListItem', listItemSchema);

const mongoose = require('mongoose');

// Любимые фильмы профиля: ровно 5 слотов.
//
// DECISION: слоты — отдельные документы, а не массив из 5 элементов в User.
// Уникальные индексы (userId, slot) и (userId, filmId) делают состояние
// самокорректирующимся: один фильм не может стоять в двух слотах, а два
// параллельных PUT не создадут шестой слот.
const favoriteSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  filmId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Film',
    required: true
  },
  slot: {
    type: Number,
    required: true,
    min: 1,
    max: 5
  },
  addedAt: {
    type: Date,
    default: Date.now
  }
});

// Ровно один фильм на слот.
favoriteSchema.index({ userId: 1, slot: 1 }, { unique: true });
// Один фильм не может занимать два слота.
favoriteSchema.index({ userId: 1, filmId: 1 }, { unique: true });
// Публичный профиль читает все слоты пользователя.
favoriteSchema.index({ userId: 1 });

module.exports = mongoose.model('Favorite', favoriteSchema);

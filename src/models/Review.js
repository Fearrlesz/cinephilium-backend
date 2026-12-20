const mongoose = require('mongoose');

const reviewSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User',   required: true },
  filmId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Film',   required: true },
  ratingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Rating', required: true },
  title:    { type: String, required: true, maxlength: 100 },
  text:     { type: String, required: true, minlength: 350, maxlength: 15000 },
  // Спойлер — флаг, а не отдельный статус: модерация идёт как обычно.
  // DECISION: B4/migration — миграция не нужна: default false, а старые документы
  // Mongoose дочитывает как false при гидрации.
  isSpoiler: { type: Boolean, default: false },
  // Причина отклонения от модерации: видна автору в профиле и в уведомлении.
  // Пустая строка у одобренных/ожидающих — очищается при approve.
  rejectionReason: { type: String, default: '', maxlength: 500 },
  likes:    [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  status:   { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

reviewSchema.index({ filmId: 1, createdAt: -1 });
reviewSchema.index({ userId: 1, filmId: 1 }, { unique: true });
// Вкладка «рецензии» в профиле: find({ userId, status }).sort({ createdAt: -1 }).
// Уникальный { userId, filmId } покрывает только равенство userId, сортировку
// по createdAt он не даёт — поэтому отдельный составной индекс.
reviewSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model('Review', reviewSchema);

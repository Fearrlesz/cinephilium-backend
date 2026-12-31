const mongoose = require('mongoose');

// «Итоги года»: личная подборка за календарный год.
//
// Одна запись на пару пользователь+год. Черновик существует до явной
// публикации: числовой снимок в черновике можно пересобрать, а после
// публикации он замораживается. Слово года и текст «После титров» правятся
// отдельно и снимок не пересчитывают — иначе любой чих в письме менял бы
// цифры и категории, которые человек уже показал друзьям.
//
// Текст письма — UGC: проходит модерацию (noteStatus) и наружу посторонним
// отдаётся только в approved. Пустое письмо статуса не требует ('none').
// Слово года — короткое поле до 40 знаков, хранится как ввёл пользователь
// (кроме внешних пробелов/переводов строк), без автозамены.
const yearReviewSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  year:   { type: Number, required: true, min: 1900, max: 2200 },

  // Замороженный снимок расчётов. В черновике может быть null — тогда GET
  // считает витрину заново. Mixed: форма снимка описана в services/yearReview.
  snapshot:        { type: mongoose.Schema.Types.Mixed, default: null },
  snapshotBuiltAt: { type: Date, default: null },
  publishedAt:     { type: Date, default: null },

  word:      { type: String, maxlength: 40, default: 'Осмысление' },
  note:      { type: String, maxlength: 4000, default: '' },
  noteQuote: { type: String, maxlength: 180, default: '' },

  // Модерация письма и цитаты (UGC). Пока текст не одобрен, публично он не
  // отдаётся; владелец и админ видят его всегда.
  noteStatus:      { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' },
  rejectionReason: { type: String, maxlength: 500, default: '' },

  // Обновляется при правке слова/письма/цитаты и при модерации: ключ версии
  // для OG-картинок и признак, что их кэш надо сбросить.
  noteUpdatedAt: { type: Date, default: null }
}, { timestamps: true });

// Один снимок на пользователя и год.
yearReviewSchema.index({ userId: 1, year: 1 }, { unique: true });
// Очередь модерации писем: pending, новые сверху.
yearReviewSchema.index({ noteStatus: 1, updatedAt: -1 });

module.exports = mongoose.model('YearReview', yearReviewSchema);

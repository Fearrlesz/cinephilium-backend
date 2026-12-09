'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Реакции на рекомендации: «скрыть» и «не моё».
 *
 * Зачем хранить снимок признаков: через полгода фильм может измениться,
 * а решение пользователя должно оставаться объяснимым. modelVersion говорит,
 * какой версией модели был порождён сигнал и когда сигнал пора пересчитать.
 */
const recommendationFeedbackSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    filmId: { type: Schema.Types.ObjectId, ref: 'Film', required: true },
    action: { type: String, enum: ['dismiss', 'not_my_taste'], required: true },
    // Снимок признаков фильма на момент реакции.
    featuresSnapshot: { type: Schema.Types.Mixed, default: undefined },
    modelVersion: { type: String, default: null },
    // Для dismiss — срок скрытия. not_my_taste — null (навсегда).
    expiresAt: { type: Date, default: null },
    // Отмена реакции. Запись не удаляем: история важна для аудита.
    undoneAt: { type: Date, default: null },
    cleanInModelVersion: { type: String, default: null },
  },
  { timestamps: true }
);

recommendationFeedbackSchema.index({ userId: 1, filmId: 1 }, { unique: true });
recommendationFeedbackSchema.index({ userId: 1, action: 1, createdAt: -1 });
recommendationFeedbackSchema.index({ userId: 1, expiresAt: 1 });

/**
 * Активен ли сигнал сейчас: не отменён и не истёк.
 * @param {any} feedback
 * @param {Date} [now]
 * @returns {boolean}
 */
recommendationFeedbackSchema.methods.isActive = function isActive(now = new Date()) {
  if (this.undoneAt) return false;
  if (this.expiresAt && this.expiresAt.getTime() <= now.getTime()) return false;
  return true;
};

module.exports = mongoose.model('RecommendationFeedback', recommendationFeedbackSchema);

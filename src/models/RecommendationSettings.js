'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;

const weightFields = {
  scenario: { type: Number, min: 0, max: 100 },
  characters: { type: Number, min: 0, max: 100 },
  visual: { type: Number, min: 0, max: 100 },
  sound: { type: Number, min: 0, max: 100 },
  style: { type: Number, min: 0, max: 100 },
};

/**
 * Явная единая весовая схема для canonicalTech.
 *
 * По умолчанию НЕ используется: веса выводятся из оценок пользователя
 * (робастная recency-weighted центральная тенденция). Документ нужен, когда
 * пользователь или админ сознательно фиксирует схему, и когда надо объяснить,
 * откуда взялись веса. Меняется только осознанной командой.
 */
const recommendationSettingsSchema = new Schema(
  {
    key: { type: String, default: 'global', unique: true },
    weights: weightFields,
    source: { type: String, default: 'manual' },
    note: { type: String, default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

recommendationSettingsSchema.methods.hasValidWeights = function hasValidWeights() {
  if (!this.weights) return false;
  const values = ['scenario', 'characters', 'visual', 'sound', 'style'].map((block) => Number(this.weights[block]));
  if (values.some((value) => !Number.isFinite(value) || value < 0)) return false;
  const sum = values.reduce((acc, value) => acc + value, 0);
  return Math.abs(sum - 100) <= 0.5;
};

module.exports = mongoose.model('RecommendationSettings', recommendationSettingsSchema);

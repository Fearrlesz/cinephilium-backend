const mongoose = require('mongoose');

const actionSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  actorId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // rating_upgrade — доплата за апгрейд vibe → full. Отдельный тип нужен,
  // чтобы уникальный ключ не считал её тем же действием, что и +2 за vibe.
  type:      {
    type: String,
    enum: ['rating', 'rating_upgrade', 'review', 'comment', 'like', 'import', 'admin_bonus'],
    required: true
  },
  points:    { type: Number, required: true },
  refId:     { type: mongoose.Schema.Types.ObjectId },
  createdAt: { type: Date, default: Date.now }
});

// DECISION: C-3/unique — уникальность действия на уровне БД, а не в коде:
// именно она отсекает двойное начисление при параллельных запросах.
// Перед деплоем нужен scripts/dedupe-actions.js — иначе индекс не соберётся
// на базе, где дубли уже накопились.
actionSchema.index({ userId: 1, actorId: 1, refId: 1, type: 1 }, { unique: true });

module.exports = mongoose.model('Action', actionSchema);

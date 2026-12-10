const mongoose = require('mongoose');

// Ребро социального графа: кто на кого подписан.
//
// DECISION: B-SOCIAL/follow-model — отдельная коллекция, а не массив в User.
// Подписки читаются по обеим сторонам (лента «мои подписки», списки
// подписчиков/подписок), поэтому массив в User быстро стал бы горячим
// документом и мешал бы параллельным записям. Счётчики в User остаются
// денормализацией для карточки профиля, источник истины — Follow.
const followSchema = new mongoose.Schema({
  followerId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  followingId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt:   { type: Date, default: Date.now }
});

// DECISION: B-SOCIAL/unique — повторная подписка идемпотентна на уровне БД.
// Роут делает upsert, и даже при гонке двух запросов второй упрётся в E11000,
// который роут считает штатным «уже подписан».
followSchema.index({ followerId: 1, followingId: 1 }, { unique: true });
// Подписки пользователя: GET /:id/following и лента «только мои».
followSchema.index({ followerId: 1, createdAt: -1 });
// Подписчики пользователя: GET /:id/followers и reconcile-скрипт.
followSchema.index({ followingId: 1, createdAt: -1 });

module.exports = mongoose.model('Follow', followSchema);

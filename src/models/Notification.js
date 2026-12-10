const mongoose = require('mongoose');

// Типы уведомлений.
//
// DECISION: B-SOCIAL/notification-types — закрытый enum. `like_rating` остаётся
// зарезервированным под будущие лайки оценок (сейчас такого действия нет),
// `like_comment` добавлен отдельно: у лайка рецензии и лайка комментария
// разные ссылки и разный текст, «like_review» для обоих был бы ложью.
const NOTIFICATION_TYPES = [
  'like_rating',
  'like_review',
  'like_comment',
  'comment',
  'reply',
  'follow',
  'achievement',
  'moderation'
];

// Окно склейки серии: непрочитанное уведомление по той же цели моложе 15 минут
// не дублируется, а увеличивает count.
const NOTIFICATION_BATCH_WINDOW_MS = 15 * 60 * 1000;
// TTL: уведомления старше 90 дней удаляет MongoDB (индекс ниже).
const NOTIFICATION_TTL_SECONDS = 90 * 24 * 60 * 60;

const notificationSchema = new mongoose.Schema({
  // Получатель. Имя поля — userId, чтобы не смешивать с actorId.
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // Кто вызвал событие. null — системное уведомление (модерация, достижение).
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  type: {
    type: String,
    required: true,
    enum: {
      values: NOTIFICATION_TYPES,
      message: `type должен быть одним из: ${NOTIFICATION_TYPES.join(', ')}`
    }
  },
  // Фильм, к которому ведёт уведомление (для ссылки). Опционально.
  filmId: { type: mongoose.Schema.Types.ObjectId, ref: 'Film', default: null },
  // Цель действия: рецензия, комментарий или пользователь.
  targetType: {
    type: String,
    enum: ['review', 'comment', 'user', null],
    default: null
  },
  targetId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // Сколько однотипных действий склеено в этой записи (1 у одиночных).
  count: { type: Number, default: 1, min: 1 },
  // Статус прочтения. Date, а не boolean: по нему видно, когда уведомление
  // было закрыто, и не нужна миграция при добавлении «прочитано до».
  readAt: { type: Date, default: null },
  // Аддитивные данные для текста: status модерации, список достижений.
  payload: { type: mongoose.Schema.Types.Mixed, default: {} },
  createdAt: { type: Date, default: Date.now }
});

// Лента уведомлений и непрочитанные: сортировка по createdAt + tie-breaker _id.
notificationSchema.index({ userId: 1, createdAt: -1, _id: -1 });
// Счётчик и фильтр unread=1.
notificationSchema.index({ userId: 1, readAt: 1, createdAt: -1 });
// Склейка серии: поиск непрочитанного по той же цели за окно.
notificationSchema.index({
  userId: 1,
  type: 1,
  targetType: 1,
  targetId: 1,
  readAt: 1,
  createdAt: -1
});
// TTL 90 дней. MongoDB удаляет документы по createdAt.
notificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: NOTIFICATION_TTL_SECONDS }
);

notificationSchema.statics.NOTIFICATION_TYPES = NOTIFICATION_TYPES;
notificationSchema.statics.NOTIFICATION_BATCH_WINDOW_MS = NOTIFICATION_BATCH_WINDOW_MS;
notificationSchema.statics.NOTIFICATION_TTL_SECONDS = NOTIFICATION_TTL_SECONDS;

module.exports = mongoose.model('Notification', notificationSchema);
module.exports.NOTIFICATION_TYPES = NOTIFICATION_TYPES;
module.exports.NOTIFICATION_BATCH_WINDOW_MS = NOTIFICATION_BATCH_WINDOW_MS;
module.exports.NOTIFICATION_TTL_SECONDS = NOTIFICATION_TTL_SECONDS;

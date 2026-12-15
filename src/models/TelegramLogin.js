const mongoose = require('mongoose');

// Одноразовая попытка входа/регистрации через Telegram-бота.
//
// Сайт создаёт документ и получает raw-токен (в базе лежит только его хеш —
// как у инвайтов и refresh-сессий). Токен уходит в deep-link t.me/<bot>?start=...
// Дальше бот последовательно переводит статус:
//   pending → awaiting_subscription → awaiting_nickname → ready → claimed.
// Пока токен не «claimed», сайт опрашивает статус и в конце получает сессию.
const telegramLoginSchema = new mongoose.Schema({
  tokenHash: { type: String, required: true, unique: true },
  status: {
    type: String,
    enum: ['pending', 'awaiting_subscription', 'awaiting_nickname', 'ready', 'claimed'],
    default: 'pending'
  },
  // Согласия фиксируются в момент старта на сайте — до создания аккаунта.
  consent: {
    personalData: { type: Boolean, default: false },
    cookies: { type: Boolean, default: false },
    version: { type: String, default: '1.0' },
    acceptedAt: Date,
    ip: String
  },
  chatId: { type: Number, default: null },
  telegramUserId: { type: Number, default: null },
  telegramUsername: { type: String, default: '' },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // true, если аккаунт создан именно этой попыткой (для аналитики/ответа сайту).
  createdNewUser: { type: Boolean, default: false },
  claimedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true }
});

// TTL-индекс: Mongo сама убирает просроченные попытки (с точностью ~минута).
// В коде срок всё равно проверяется явно — TTL-монотор не гарантирует
// мгновенное удаление.
telegramLoginSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
telegramLoginSchema.index({ chatId: 1, status: 1, createdAt: -1 });

module.exports = mongoose.model('TelegramLogin', telegramLoginSchema);

const crypto = require('node:crypto');
const express = require('express');
const bot = require('../services/telegramBot');
const telegramLogin = require('../services/telegramLogin');

const router = express.Router();

function tokensEqual(a, b) {
  const digest = value => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

// POST /api/telegram/webhook — сюда Telegram присылает обновления бота.
//
// Защита: Telegram передаёт секрет из setWebhook(secret_token) в заголовке
// X-Telegram-Bot-Api-Secret-Token. Без настроенного секрета маршрут отвечает
// 404, как неизвестный путь: подделывать обновления с улицы нельзя.
//
// Всегда отвечаем 200 после обработки (даже если внутри что-то упало):
// иначе Telegram будет бесконечно ретраить одно и то же обновление. Ошибка
// логируется, а пользователь в чате просто не получит ответа до повтора.
router.post('/webhook', async (req, res) => {
  const secret = bot.webhookSecret();
  const provided = req.get('x-telegram-bot-api-secret-token') || '';

  if (!secret || !tokensEqual(provided, secret)) {
    return res.status(404).json({
      error: { code: 'NOT_FOUND', message: 'Маршрут не найден' }
    });
  }

  try {
    await telegramLogin.handleUpdate(req.body);
  } catch (error) {
    console.error('[telegram] ошибка обработки webhook:', error?.message || error);
  }

  return res.json({ ok: true });
});

module.exports = router;

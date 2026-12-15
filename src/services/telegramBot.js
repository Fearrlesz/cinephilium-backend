// Тонкая обёртка над Telegram Bot API для входа/регистрации через бота.
//
// Все настройки читаются из process.env в момент вызова, а не при загрузке
// модуля: так тесты могут подменять окружение без перезапуска процесса, а
// отсутствие переменных не роняет сервер (просто вход через Telegram выключен).

const BOT_API_TIMEOUT_MS = 8000;

function botToken() {
  return String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
}

function botUsername() {
  return String(process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@+/, '');
}

function webhookSecret() {
  return String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
}

function rawChannel() {
  return String(process.env.TELEGRAM_CHANNEL || '').trim();
}

// Канал можно задать как @username, username или числовой id (-100...).
function channelChatId() {
  const raw = rawChannel();
  if (!raw) return '';
  if (/^-?\d+$/.test(raw)) return raw;
  return `@${raw.replace(/^@+/, '')}`;
}

function channelUrl() {
  const explicit = String(process.env.TELEGRAM_CHANNEL_URL || '').trim();
  if (explicit) return explicit;
  const raw = rawChannel();
  if (!raw) return '';
  if (/^-?\d+$/.test(raw)) return '';
  return `https://t.me/${raw.replace(/^@+/, '')}`;
}

function channelLabel() {
  const raw = rawChannel();
  if (!raw) return '';
  // У числового id нет человекочитаемого имени: в текстах скажем просто
  // «канал сообщества», а не «канал канал сообщества».
  if (/^-?\d+$/.test(raw)) return '';
  return `@${raw.replace(/^@+/, '')}`;
}

// Вход через Telegram включается только когда настроены все четыре части:
// токен бота, username бота (для deep-link), секрет webhook и канал для
// проверки подписки. Иначе сайт не показывает кнопку и не создаёт «зависшие»
// попытки входа.
function isTelegramLoginEnabled() {
  return Boolean(botToken() && botUsername() && webhookSecret() && rawChannel());
}

function apiBase() {
  return String(process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
}

async function callApi(method, payload) {
  const token = botToken();
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN не задан');

  const response = await fetch(`${apiBase()}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(BOT_API_TIMEOUT_MS)
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    /* не JSON — разберёмся по HTTP-коду */
  }

  if (!response.ok || !data?.ok) {
    const error = new Error(data?.description || `Telegram Bot API HTTP ${response.status}`);
    error.telegram = data;
    throw error;
  }
  return data.result;
}

function sendMessage(chatId, text, options = {}) {
  return callApi('sendMessage', {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...options
  });
}

function editMessageText(chatId, messageId, text, options = {}) {
  return callApi('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
    ...options
  });
}

function answerCallbackQuery(callbackQueryId, text) {
  return callApi('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {})
  });
}

function getChatMember(chatId, userId) {
  return callApi('getChatMember', { chat_id: chatId, user_id: userId });
}

// Подписан ли пользователь на канал. Ошибку Telegram не глотаем: если бот не
// админ канала или канал указан неверно, это должна быть видна в логах и в
// сообщении пользователю, а не тихое «вы не подписаны».
async function isSubscribedToChannel(telegramUserId) {
  const member = await getChatMember(channelChatId(), telegramUserId);
  const status = member?.status;
  if (status === 'creator' || status === 'administrator' || status === 'member') return true;
  if (status === 'restricted' && member?.is_member === true) return true;
  return false;
}

module.exports = {
  botUsername,
  webhookSecret,
  channelChatId,
  channelUrl,
  channelLabel,
  isTelegramLoginEnabled,
  callApi,
  sendMessage,
  editMessageText,
  answerCallbackQuery,
  getChatMember,
  isSubscribedToChannel
};

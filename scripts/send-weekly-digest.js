#!/usr/bin/env node
/**
 * B-SOCIAL: недельный дайджест в Telegram.
 *
 * Получатели — пользователи с указанным telegram и включённой настройкой
 * settings.notifications.telegram (не false). Для каждого собирается топ-5
 * событий недели от тех, на кого он подписан, и отправляется через Telegram Bot
 * API. Скрипт идемпотентен: повторный запуск в ту же неделю не шлёт второй
 * дайджест (отметка settings.lastDigestAt, порог 6 дней).
 *
 * Запуск:
 *   node scripts/send-weekly-digest.js --dry-run
 *   node scripts/send-weekly-digest.js
 *
 * Без TELEGRAM_BOT_TOKEN скрипт всегда работает в dry-run и предупреждает:
 * это безопасно для локальной проверки и CI.
 *
 * ОГРАНИЧЕНИЕ TELEGRAM: в User.telegram хранится @handle, а Bot API умеет
 * писать в чат только по chat_id. Отправка по @handle работает, если
 * пользователь уже запускал бота; иначе Telegram отвечает «chat not found».
 * Ошибка логируется по пользователю и не валит весь прогон.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const User = require('../src/models/User');
const Event = require('../src/models/Event');
const Follow = require('../src/models/Follow');
const Film = require('../src/models/Film');
const { normalizeTelegram, isValidTelegram } = require('../src/utils/telegram');
const { notificationSettingsOf } = require('../src/utils/notificationSettings');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_DIGEST_INTERVAL_MS = 6 * 24 * 60 * 60 * 1000;
const MAX_EVENTS = 5;
const MAX_SCANNED_EVENTS = 200;
const DIGEST_EVENT_TYPES = ['rating', 'vibe', 'review', 'comment', 'film_add'];

const TYPE_WEIGHTS = {
  review: 4,
  comment: 3,
  rating: 2,
  vibe: 2,
  film_add: 1
};

const TYPE_LABELS = {
  rating: 'Оценка',
  vibe: 'Вайб-оценка',
  review: 'Рецензия',
  comment: 'Комментарий',
  film_add: 'Новый фильм в каталоге'
};

function clientBaseUrl() {
  return String(process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

/**
 * Пользователи, которым нужен дайджест в этот запуск.
 * Фильтрация по isValidTelegram в JS: в базе могут остаться мусорные handle.
 */
function chatIdOf(user) {
  const value = Number(user?.telegramChatId);
  return Number.isFinite(value) && value !== 0 ? value : null;
}

async function collectRecipients(now = new Date()) {
  // Получатели — те, у кого есть @handle (старые аккаунты) или chat_id
  // (аккаунты, созданные/привязанные через Telegram-бота).
  const candidates = await User.find({
    $or: [
      { telegram: { $nin: ['', null] } },
      { telegramChatId: { $nin: [null, 0] } }
    ],
    'settings.notifications.telegram': { $ne: false }
  }).select('_id nickname telegram telegramChatId settings').lean();

  return candidates
    .filter(user => {
      const handle = normalizeTelegram(user.telegram);
      if (!chatIdOf(user) && !isValidTelegram(handle)) return false;
      if (!notificationSettingsOf(user).telegram) return false;

      const last = user.settings?.lastDigestAt
        ? new Date(user.settings.lastDigestAt).getTime()
        : 0;
      return !last || now.getTime() - last >= MIN_DIGEST_INTERVAL_MS;
    })
    .map(user => {
      const handle = normalizeTelegram(user.telegram);
      const chatId = chatIdOf(user);
      return {
        ...user,
        telegram: handle || String(chatId),
        telegramChatId: chatId
      };
    });
}

function pickTopEvents(events) {
  return events
    .map((event, index) => ({
      event,
      index,
      weight: TYPE_WEIGHTS[event.type] || 1
    }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index)
    .slice(0, MAX_EVENTS)
    // Внутри топ-5 сохраняем хронологию: дайджест читается сверху вниз.
    .sort((a, b) => a.index - b.index)
    .map(item => item.event);
}

async function buildDigestForUser(user, followingIds, { now, hiddenIds, baseUrl }) {
  if (!followingIds || followingIds.length === 0) return null;

  const eventFilter = {
    userId: { $in: followingIds },
    createdAt: { $gte: new Date(now.getTime() - WEEK_MS) },
    type: { $in: DIGEST_EVENT_TYPES }
  };
  // Подписка не отменяет hideFromFeed — те же правила, что у общей ленты.
  if (hiddenIds.length > 0) eventFilter.userId.$nin = hiddenIds;

  const events = await Event.find(eventFilter)
    .sort({ createdAt: -1 })
    .limit(MAX_SCANNED_EVENTS)
    .lean();
  if (events.length === 0) return null;

  const topEvents = pickTopEvents(events);
  const filmIds = [...new Set(topEvents.map(event => event.filmId).filter(Boolean).map(String))];
  const authorIds = [...new Set(topEvents.map(event => event.userId).filter(Boolean).map(String))];

  const [films, authors] = await Promise.all([
    filmIds.length
      ? Film.find({ _id: { $in: filmIds } }).select('title year').lean()
      : [],
    authorIds.length
      ? User.find({ _id: { $in: authorIds } }).select('nickname').lean()
      : []
  ]);

  const filmById = new Map(films.map(film => [String(film._id), film]));
  const authorById = new Map(authors.map(author => [String(author._id), author]));

  const lines = topEvents.map(event => {
    const film = event.filmId ? filmById.get(String(event.filmId)) : null;
    const author = event.userId ? authorById.get(String(event.userId)) : null;
    const title = film?.title || event.film || 'Фильм';
    const label = TYPE_LABELS[event.type] || 'Событие';
    const by = author?.nickname ? ` — ${author.nickname}` : '';
    const link = event.filmId ? `${baseUrl}/film/${event.filmId}` : `${baseUrl}/catalog`;
    return `${label}: «${title}»${by}\n${link}`;
  });

  return {
    text:
      `Cinephilium: неделя в кино\n` +
      `Здравствуйте, ${user.nickname}.\n\n` +
      `${lines.join('\n\n')}`
  };
}

async function sendTelegramMessage(handleOrChatId, text, token) {
  // chat_id (числовой, в т.ч. отрицательный) надёжнее @handle: работает без
  // публичного username и не требует, чтобы пользователь сам писал боту.
  const raw = String(handleOrChatId);
  const chatId = /^-?\d+$/.test(raw) ? raw : `@${raw}`;
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true
    })
  });

  let payload = null;
  try { payload = await response.json(); } catch { /* не JSON — берём HTTP-код */ }

  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.description || `HTTP ${response.status}`);
  }
}

/**
 * Прогон дайджеста.
 *
 * @param {object} [options]
 * @param {boolean} [options.dryRun] не отправлять и не писать lastDigestAt
 * @param {object} [options.logger] console-совместимый логгер
 * @param {string} [options.token] Telegram Bot API token
 * @param {Date} [options.now] момент прогона (для тестов)
 * @returns {Promise<object>} отчёт
 */
async function sendWeeklyDigest({
  dryRun = false,
  logger = console,
  token = process.env.TELEGRAM_BOT_TOKEN,
  now = new Date()
} = {}) {
  const tokenValue = String(token || '').trim();
  const isDryRun = dryRun || !tokenValue;

  if (!tokenValue) {
    logger.warn('[digest] TELEGRAM_BOT_TOKEN не задан — принудительный dry-run');
  }

  const recipients = await collectRecipients(now);
  const report = {
    dryRun: isDryRun,
    recipients: recipients.length,
    messages: 0,
    sent: 0,
    skipped: 0,
    errors: []
  };

  if (recipients.length === 0) {
    logger.log(`[digest] ${isDryRun ? 'dry-run' : 'send'}: получателей нет`);
    return report;
  }

  const recipientIds = recipients.map(user => user._id);
  const edges = await Follow
    .find({ followerId: { $in: recipientIds } })
    .select('followerId followingId')
    .lean();
  const followingByUser = new Map();
  for (const edge of edges) {
    const key = String(edge.followerId);
    if (!followingByUser.has(key)) followingByUser.set(key, []);
    followingByUser.get(key).push(edge.followingId);
  }

  const hidden = await User.find({ 'privacy.hideFromFeed': true }).select('_id').lean();
  const hiddenIds = hidden.map(user => user._id);
  const baseUrl = clientBaseUrl();

  for (const user of recipients) {
    const followingIds = followingByUser.get(String(user._id)) || [];
    const digest = await buildDigestForUser(user, followingIds, {
      now,
      hiddenIds,
      baseUrl
    });

    if (!digest) {
      report.skipped += 1;
      continue;
    }

    report.messages += 1;

    if (isDryRun) {
      logger.log(`[digest] dry-run для @${user.telegram} (${user.nickname}):`);
      logger.log(digest.text);
      continue;
    }

    try {
      await sendTelegramMessage(user.telegramChatId || user.telegram, digest.text, tokenValue);
      await User.updateOne(
        { _id: user._id },
        { $set: { 'settings.lastDigestAt': now } }
      );
      report.sent += 1;
    } catch (error) {
      report.errors.push({ userId: String(user._id), error: error.message });
      logger.warn(`[digest] не отправлено @${user.telegram}: ${error.message}`);
    }
  }

  logger.log(
    `[digest] ${isDryRun ? 'dry-run' : 'send'}: получателей=${report.recipients}, ` +
    `сообщений=${report.messages}, отправлено=${report.sent}, ` +
    `пропущено=${report.skipped}, ошибок=${report.errors.length}`
  );

  return report;
}

if (require.main === module) {
  const dryRun = process.argv.includes('--dry-run');

  (async () => {
    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const report = await sendWeeklyDigest({ dryRun });
    console.log(`[digest] итог: ${JSON.stringify(report)}`);
    await mongoose.disconnect();
    if (report.errors.length > 0) process.exitCode = 2;
  })().catch(async error => {
    console.error('[digest] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = {
  WEEK_MS,
  MIN_DIGEST_INTERVAL_MS,
  collectRecipients,
  buildDigestForUser,
  sendWeeklyDigest
};

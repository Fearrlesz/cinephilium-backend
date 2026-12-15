process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1/cinephilium-test-auth-telegram';
process.env.JWT_ACCESS_SECRET = 'test-jwt-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';
process.env.TMDB_API_KEY = 'test-tmdb-key';
process.env.ADMIN_SECRET_KEY = 'test-admin-key';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.CLIENT_URL = 'https://front.example.com';
process.env.REGISTRATION_MODE = 'invite';
process.env.TELEGRAM_BOT_TOKEN = '123456:test-bot-token';
process.env.TELEGRAM_BOT_USERNAME = '@cinephilium_bot';
process.env.TELEGRAM_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.TELEGRAM_CHANNEL = '@cinephilium_channel';
process.env.TELEGRAM_LOGIN_TTL_MIN = '15';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');

const app = require('../src/app');
const User = require('../src/models/User');
const Session = require('../src/models/Session');
const TelegramLogin = require('../src/models/TelegramLogin');

const originalFetch = global.fetch;
let server;
let baseUrl;
let ipCounter = 0;

const botCalls = [];
let channelMemberStatus = 'left';
let botApiError = '';

function nextIp() {
  ipCounter += 1;
  return `198.19.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

// Подменяем только запросы к Telegram Bot API; локальный сервер тестов
// продолжаем дёргать настоящим fetch.
function installTelegramMock() {
  global.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.startsWith('https://api.telegram.org/')) {
      const method = href.split('/').pop();
      const payload = options.body ? JSON.parse(options.body) : {};
      botCalls.push({ method, payload });

      if (method === 'getChatMember') {
        if (botApiError) {
          return jsonResponse({ ok: false, description: botApiError }, 400);
        }
        return jsonResponse({
          ok: true,
          result: {
            status: channelMemberStatus,
            is_member: channelMemberStatus === 'member'
          }
        });
      }
      return jsonResponse({ ok: true, result: { message_id: botCalls.length } });
    }
    return originalFetch(url, options);
  };
}

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const requestHeaders = { 'x-forwarded-for': nextIp(), ...headers };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';

  const response = await originalFetch(`${baseUrl}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text };
}

function webhook(update, secret = process.env.TELEGRAM_WEBHOOK_SECRET) {
  const headers = {};
  if (secret !== null) headers['x-telegram-bot-api-secret-token'] = secret;
  return call('/api/telegram/webhook', { method: 'POST', body: update, headers });
}

function startUpdate(token, { id = 555, username = 'viewer', chatId = null } = {}) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      text: `/start ${token}`,
      chat: { id: chatId ?? id, type: 'private' },
      from: { id, is_bot: false, first_name: 'Зритель', username }
    }
  };
}

function textUpdate(text, { id = 555, username = 'viewer', messageId = 20 } = {}) {
  return {
    update_id: 2,
    message: {
      message_id: messageId,
      text,
      chat: { id, type: 'private' },
      from: { id, is_bot: false, first_name: 'Зритель', username }
    }
  };
}

function callbackUpdate(loginId, { id = 555, username = 'viewer' } = {}) {
  return {
    update_id: 3,
    callback_query: {
      id: 'callback-1',
      from: { id, is_bot: false, first_name: 'Зритель', username },
      message: { message_id: 11, chat: { id, type: 'private' } },
      data: `sub:${loginId}`
    }
  };
}

const consent = { personalData: true, cookies: true, version: '1.0' };

async function startLogin() {
  const response = await call('/api/auth/telegram/start', {
    method: 'POST',
    body: { consent }
  });
  assert.equal(response.status, 201, response.text);
  const token = response.json.token;
  assert.ok(token);
  assert.equal(response.json.url, `https://t.me/cinephilium_bot?start=${token}`);
  return { ...response.json, token };
}

function lastMessageTo(chatId) {
  for (let i = botCalls.length - 1; i >= 0; i -= 1) {
    const entry = botCalls[i];
    const target = entry.payload.chat_id ?? entry.payload.chatId;
    if (entry.method === 'sendMessage' && target === chatId) return entry.payload;
  }
  return null;
}

let userSeq = 0;
async function seedUser(overrides = {}) {
  userSeq += 1;
  return User.create({
    nickname: `seed${userSeq}`,
    password: await bcrypt.hash('password123', 4),
    ...overrides
  });
}

before(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  await Promise.all([User.init(), TelegramLogin.init()]);
  installTelegramMock();
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  botCalls.length = 0;
  channelMemberStatus = 'left';
  botApiError = '';
  await Promise.all([User.deleteMany({}), Session.deleteMany({}), TelegramLogin.deleteMany({})]);
});

after(async () => {
  global.fetch = originalFetch;
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await mongoose.disconnect();
});

// ─────────────────── КОНФИГ И СТАРТ ───────────────────

test('config сообщает, что вход через Telegram включён', async () => {
  const response = await call('/api/auth/config');
  assert.equal(response.status, 200);
  assert.equal(response.json.telegramLogin.enabled, true);
  assert.equal(response.json.telegramLogin.botUsername, 'cinephilium_bot');
  assert.equal(response.json.telegramLogin.channelUrl, 'https://t.me/cinephilium_channel');
});

test('старт требует согласия и создаёт deep-link на бота', async () => {
  const noConsent = await call('/api/auth/telegram/start', {
    method: 'POST',
    body: { consent: { personalData: true, cookies: false } }
  });
  assert.equal(noConsent.status, 400);

  const started = await startLogin();
  assert.equal(started.botUsername, 'cinephilium_bot');
  assert.equal(started.channelUrl, 'https://t.me/cinephilium_channel');
  assert.ok(new Date(started.expiresAt).getTime() > Date.now());

  const stored = await TelegramLogin.findOne({});
  assert.ok(stored, 'попытка входа должна сохраниться');
  assert.equal(stored.status, 'pending');
  assert.ok(!stored.tokenHash.includes(started.token), 'в базе должен лежать только хеш токена');
  assert.equal(stored.consent.personalData, true);
});

test('webhook без правильного секрета не принимает обновления', async () => {
  const started = await startLogin();

  const missing = await webhook(startUpdate(started.token), null);
  assert.equal(missing.status, 404);
  const wrong = await webhook(startUpdate(started.token), 'wrong-secret');
  assert.equal(wrong.status, 404);

  assert.equal(botCalls.length, 0);
  const stored = await TelegramLogin.findOne({});
  assert.equal(stored.status, 'pending');
});

// ─────────────────── РЕГИСТРАЦИЯ НОВОГО ПОЛЬЗОВАТЕЛЯ ───────────────────

test('новый пользователь: подписка → никнейм → ready → сессия', async () => {
  const started = await startLogin();

  // /start без подписки: бот просит подписаться и даёт кнопку «Я подписался».
  await webhook(startUpdate(started.token));
  const prompt = lastMessageTo(555);
  assert.ok(prompt, 'бот должен ответить в чат');
  assert.match(prompt.text, /подпишитесь на канал @cinephilium_channel/i);
  const rows = prompt.reply_markup.inline_keyboard.flat();
  assert.ok(rows.some(button => button.text === 'Открыть канал' && button.url === 'https://t.me/cinephilium_channel'));
  const checkButton = rows.find(button => button.text === 'Я подписался');
  assert.ok(checkButton?.callback_data?.startsWith('sub:'));

  const waiting = await call(`/api/auth/telegram/status?token=${started.token}`);
  assert.equal(waiting.status, 200);
  assert.equal(waiting.json.status, 'awaiting_subscription');

  // Нажал «Я подписался», но подписки всё ещё нет.
  await webhook(callbackUpdate(checkButton.callback_data.slice(4)));
  const notYet = botCalls.filter(callItem => callItem.method === 'answerCallbackQuery').pop();
  assert.match(notYet.payload.text, /не найдена/i);
  assert.equal((await TelegramLogin.findOne({})).status, 'awaiting_subscription');

  // Подписался и нажал ещё раз — бот просит никнейм.
  channelMemberStatus = 'member';
  await webhook(callbackUpdate(checkButton.callback_data.slice(4)));
  assert.match(lastMessageTo(555).text, /Придумайте никнейм/);
  const afterSub = await call(`/api/auth/telegram/status?token=${started.token}`);
  assert.equal(afterSub.json.status, 'awaiting_nickname');
  assert.equal(await User.countDocuments({}), 0, 'аккаунт создаётся только после никнейма');

  // Прислал никнейм — аккаунт создан.
  await webhook(textUpdate('Кинолюб'));
  assert.match(lastMessageTo(555).text, /Аккаунт «Кинолюб» создан/);
  const ready = await call(`/api/auth/telegram/status?token=${started.token}`);
  assert.equal(ready.status, 200);
  assert.equal(ready.json.status, 'ready');
  assert.equal(ready.json.created, true);
  assert.ok(ready.json.accessToken);
  assert.equal(ready.json.user.nickname, 'Кинолюб');

  const user = await User.findOne({ nickname: 'Кинолюб' });
  assert.ok(user);
  assert.equal(user.telegramId, 555);
  assert.equal(user.telegramChatId, 555);
  assert.equal(user.telegramUsername, 'viewer');
  assert.equal(user.registeredVia, 'telegram');
  assert.equal(user.consent.personalData, true);
  assert.equal(user.consent.cookies, true);
  assert.ok(await Session.findOne({ userId: user._id }), 'должна создаться сессия');

  // Повторный опрос по тому же токену сессию второй раз не выдаёт.
  const reused = await call(`/api/auth/telegram/status?token=${started.token}`);
  assert.equal(reused.status, 410);
  assert.equal(reused.json.error.code, 'TELEGRAM_LOGIN_USED');

  // Случайный пароль не подходит для входа по паролю (bcrypt-хеш есть, но
  // исходника никто не знает) — проверяем, что поле не пустое и не равно
  // чему-то предсказуемому.
  assert.notEqual(user.password, '');
  assert.ok(await bcrypt.compare('password123', user.password) === false);
});

test('занятый никнейм не создаёт аккаунт и можно прислать другой', async () => {
  await seedUser({ nickname: 'Занятый' });
  const started = await startLogin();

  channelMemberStatus = 'member';
  await webhook(startUpdate(started.token, { id: 556, username: 'second' }));
  assert.match(lastMessageTo(556).text, /Придумайте никнейм/);

  await webhook(textUpdate('Занятый', { id: 556, username: 'second' }));
  assert.match(lastMessageTo(556).text, /уже занят/);
  assert.equal((await TelegramLogin.findOne({})).status, 'awaiting_nickname');
  assert.equal(await User.countDocuments({ nickname: 'Занятый' }), 1);

  await webhook(textUpdate('Свободный', { id: 556, username: 'second' }));
  const ready = await call(`/api/auth/telegram/status?token=${started.token}`);
  assert.equal(ready.json.status, 'ready');
  assert.equal(ready.json.user.nickname, 'Свободный');
});

// ─────────────────── ВХОД СУЩЕСТВУЮЩЕГО ПОЛЬЗОВАТЕЛЯ ───────────────────

test('уже привязанный Telegram входит без вопроса о никнейме', async () => {
  const existing = await seedUser({ nickname: 'Старожил', telegramId: 777, telegramChatId: 777 });
  const started = await startLogin();

  channelMemberStatus = 'member';
  await webhook(startUpdate(started.token, { id: 777, username: 'old' }));
  assert.match(lastMessageTo(777).text, /Вы вошли как «Старожил»/);
  assert.equal(await User.countDocuments({}), 1, 'дубликат аккаунта не создаётся');

  const ready = await call(`/api/auth/telegram/status?token=${started.token}`);
  assert.equal(ready.json.status, 'ready');
  assert.equal(ready.json.created, false);
  assert.equal(ready.json.user.id, String(existing._id));
});

test('чужая кнопка «Я подписался» не подтверждает вход', async () => {
  const started = await startLogin();
  await webhook(startUpdate(started.token, { id: 555 }));
  const login = await TelegramLogin.findOne({});
  channelMemberStatus = 'member';

  await webhook(callbackUpdate(String(login._id), { id: 999, username: 'stranger' }));
  const answer = botCalls.filter(callItem => callItem.method === 'answerCallbackQuery').pop();
  assert.match(answer.payload.text, /другому пользователю/i);
  assert.equal((await TelegramLogin.findOne({})).status, 'awaiting_subscription');
});

// ─────────────────── ОШИБКИ И СРОК ЖИЗНИ ───────────────────

test('просроченная или неизвестная ссылка не даёт сессию', async () => {
  const unknown = await call('/api/auth/telegram/status?token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(unknown.status, 410);
  assert.equal(unknown.json.error.code, 'TELEGRAM_LOGIN_EXPIRED');

  const started = await startLogin();
  await TelegramLogin.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  await webhook(startUpdate(started.token));
  assert.match(lastMessageTo(555).text, /устарела/);

  const expired = await call(`/api/auth/telegram/status?token=${started.token}`);
  assert.equal(expired.status, 410);
});

test('если Telegram не даёт проверить подписку, бот не пускает дальше', async () => {
  const started = await startLogin();
  botApiError = 'Bad Request: member list is inaccessible';
  await webhook(startUpdate(started.token));

  assert.match(lastMessageTo(555).text, /Не получилось проверить подписку/);
  assert.equal((await TelegramLogin.findOne({})).status, 'pending');
  assert.equal(await User.countDocuments({}), 0);
});

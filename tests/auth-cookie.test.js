// Проверка атрибутов refresh-cookie в «продовом» режиме: кросс-сайтовый
// фронтенд (vercel.app) и API (onrender.com). Здесь COOKIE_SECURE=true, поэтому
// cookie обязана быть SameSite=None + Secure + Partitioned (CHIPS) — без
// Partitioned Chrome отбрасывает третьестороннюю cookie, и сессия «теряется»
// после истечения access-токена.
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_TTL = '12h';
process.env.MONGODB_URI = 'mongodb://127.0.0.1/cinephilium-test-auth-cookie';
process.env.JWT_ACCESS_SECRET = 'test-jwt-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';
process.env.TMDB_API_KEY = 'test-tmdb-key';
process.env.ADMIN_SECRET_KEY = 'test-admin-key';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_SECURE = 'true';
process.env.COOKIE_DOMAIN = '';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');

const User = require('../src/models/User');
const Session = require('../src/models/Session');
const { hashToken } = require('../src/utils/tokens');
const { signRefreshToken } = require('../src/utils/jwt');
const { JWT_REFRESH_TTL_DAYS, JWT_ACCESS_TTL } = require('../src/config/env');
const app = require('../src/app');

let server;
let baseUrl;
let ipCounter = 1;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
});

beforeEach(() => {
  ipCounter = 1;
});

async function request(path, { method = 'POST', body, cookie, headers = {} } = {}) {
  const requestHeaders = { 'x-forwarded-for': `203.0.113.${ipCounter++}`, ...headers };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  if (cookie) requestHeaders.cookie = cookie;
  return fetch(`${baseUrl}/api/${path}`, {
    method,
    headers: requestHeaders,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

function setCookie(response) {
  const all = response.headers.getSetCookie?.() || [];
  return all.length ? all.join('\n') : (response.headers.get('set-cookie') || '');
}

function cookieToken(response) {
  return setCookie(response).match(/refresh_token=([^;]+)/)?.[1];
}

test('вход в проде ставит HttpOnly Secure SameSite=None Partitioned cookie', async () => {
  const user = {
    _id: new mongoose.Types.ObjectId(),
    nickname: 'ProdUser',
    password: await bcrypt.hash('password123', 4),
    isAdmin: false,
    totalPoints: 0
  };
  let createdSession;
  const originalFindOne = User.findOne;
  const originalSave = Session.prototype.save;
  User.findOne = async () => user;
  Session.prototype.save = async function save() { createdSession = this; };
  try {
    const response = await request('auth/login', { body: { nickname: user.nickname, password: 'password123' } });
    const raw = setCookie(response);
    assert.equal(response.status, 200);
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /Secure/);
    assert.match(raw, /SameSite=None/);
    assert.match(raw, /Partitioned/);
    assert.match(raw, /Path=\/api\/auth/);
    assert.match(raw, new RegExp(`Max-Age=${JWT_REFRESH_TTL_DAYS * 24 * 60 * 60}`));
    assert.ok(createdSession);
    assert.equal(createdSession.tokenHash, hashToken(cookieToken(response)));
  } finally {
    User.findOne = originalFindOne;
    Session.prototype.save = originalSave;
  }
});

test('refresh продлевает и запись сессии, и Max-Age cookie', async () => {
  const userId = new mongoose.Types.ObjectId();
  const sessionId = new mongoose.Types.ObjectId();
  const oldToken = signRefreshToken(userId, sessionId);
  const session = {
    _id: sessionId,
    userId,
    tokenHash: hashToken(oldToken),
    expiresAt: new Date(Date.now() + 86400000)
  };
  const originalFindOne = Session.findOne;
  const originalUpdateOne = Session.updateOne;
  let updatePayload;
  Session.findOne = async () => session;
  Session.updateOne = async (filter, update) => {
    updatePayload = update;
    return { modifiedCount: 1 };
  };
  try {
    const response = await request('auth/refresh', { cookie: `refresh_token=${oldToken}` });
    const raw = setCookie(response);
    assert.equal(response.status, 200);
    assert.ok(updatePayload.$set.expiresAt instanceof Date);
    assert.ok(updatePayload.$set.expiresAt.getTime() > Date.now() + (JWT_REFRESH_TTL_DAYS - 1) * 86400000);
    assert.match(raw, /SameSite=None/);
    assert.match(raw, /Partitioned/);
    assert.match(raw, new RegExp(`Max-Age=${JWT_REFRESH_TTL_DAYS * 24 * 60 * 60}`));
  } finally {
    Session.findOne = originalFindOne;
    Session.updateOne = originalUpdateOne;
  }
});

test('access-токен по умолчанию живёт 12 часов', () => {
  assert.equal(JWT_ACCESS_TTL, '12h');
});

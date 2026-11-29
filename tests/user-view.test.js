// GET /api/auth/me: белый список полей собственного профиля.
// Запуск: node --test tests/user-view.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'user-view-test-access';
process.env.JWT_REFRESH_SECRET = 'user-view-test-refresh';
process.env.TMDB_API_KEY = 'user-view-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'user-view-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

let mongod;
let server;
let baseUrl;
let dbPath;
let User;
let EXCLUSIVE_NICKNAME;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

async function call(endpoint, { token } = {}) {
  const headers = { 'x-forwarded-for': '203.0.113.10' };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(baseUrl + endpoint, { headers });
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `user-view-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-user-view');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');
  User = require('../src/models/User');
  ({ EXCLUSIVE_NICKNAME } = require('../src/config/env'));

  await User.init();

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await User.deleteMany({});
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('GET /auth/me отдаёт белый список и не отдаёт секреты', async () => {
  const user = await User.create({
    nickname: 'owner',
    email: 'owner@example.com',
    avatar: '/me.png',
    password: await bcrypt.hash('password123', 4),
    passwordReset: { tokenHash: 'super-secret-reset-hash', expiresAt: new Date(Date.now() + 60000) },
    registeredIp: '198.51.100.7',
    consent: { personalData: true, cookies: true, version: '1.0', acceptedAt: new Date() }
  });

  const response = await call('/api/auth/me', { token: signAccessToken(user._id) });
  const json = await response.json();

  assert.equal(response.status, 200);
  assert.equal(json._id, String(user._id));
  assert.equal(json.nickname, 'owner');
  assert.equal(json.email, 'owner@example.com');
  assert.equal(json.avatar, '/me.png');
  assert.equal(json.isAdmin, false);
  assert.equal(json.isExclusive, false);
  assert.ok(json.counters, 'counters не попали в ответ');
  assert.ok(json.privacy, 'privacy не попали в ответ');
  assert.ok(json.registeredAt, 'registeredAt не попал в ответ');

  assert.equal(json.password, undefined);
  assert.equal(json.passwordReset, undefined);
  assert.equal(json.registeredIp, undefined);
  assert.equal(json.consent, undefined);
  assert.equal(JSON.stringify(json).includes('super-secret-reset-hash'), false);
});

test('GET /auth/me выставляет isExclusive для зарезервированного ника', async () => {
  const user = await User.create({
    nickname: EXCLUSIVE_NICKNAME,
    password: await bcrypt.hash('password123', 4)
  });

  const response = await call('/api/auth/me', { token: signAccessToken(user._id) });
  const json = await response.json();

  assert.equal(response.status, 200);
  assert.equal(json.isExclusive, true);
});

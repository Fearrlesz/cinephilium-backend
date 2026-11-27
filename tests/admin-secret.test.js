// POST /api/admin/make: лимит попыток, timing-safe сравнение и чистый ответ.
// Запуск: node --test tests/admin-secret.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'admin-secret-test-access';
process.env.JWT_REFRESH_SECRET = 'admin-secret-test-refresh';
process.env.TMDB_API_KEY = 'admin-secret-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'admin-secret-test-key';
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

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

async function createUser(nickname = 'candidate') {
  return User.create({
    nickname,
    password: await bcrypt.hash('password123', 4)
  });
}

async function callMake(secretKey, token, ip) {
  const response = await fetch(`${baseUrl}/api/admin/make`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip,
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ secretKey })
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `admin-secret-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-admin-secret');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');
  User = require('../src/models/User');

  await Promise.all([User.init()]);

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

test('шестая неверная попытка получает 429, пользователь не становится админом', async () => {
  const user = await createUser('bruteforce');
  const token = signAccessToken(user._id);
  const ip = '203.0.113.71';

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const { status } = await callMake('wrong-secret', token, ip);
    assert.equal(status, 403, `попытка ${attempt} должна быть 403`);
  }

  const sixth = await callMake('wrong-secret', token, ip);
  assert.equal(sixth.status, 429);
  assert.equal(sixth.json.error.code, 'RATE_LIMIT_EXCEEDED');

  const fresh = await User.findById(user._id);
  assert.equal(fresh.isAdmin, false);
});

test('верный ключ делает админом, ответ без эмодзи', async () => {
  const user = await createUser('future-admin');
  const token = signAccessToken(user._id);

  const result = await callMake(process.env.ADMIN_SECRET_KEY, token, '203.0.113.72');
  assert.equal(result.status, 200);
  assert.equal(result.json.isAdmin, true);
  assert.equal(result.text.includes('👑'), false, 'в ответе остался эмодзи');

  const fresh = await User.findById(user._id);
  assert.equal(fresh.isAdmin, true);
});

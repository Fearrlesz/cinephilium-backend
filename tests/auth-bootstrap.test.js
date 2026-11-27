// C-4 (auth): бутстрап первого администратора.
//
// Проверяем, что на пустой базе обычная регистрация не даёт админку, а
// одноразовый токен создаёт ровно одного админа даже при параллельных запросах.
// База — in-memory MongoDB, внешний mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'bootstrap-access';
process.env.JWT_REFRESH_SECRET = 'bootstrap-refresh';
process.env.TMDB_API_KEY = 'bootstrap-tmdb';
process.env.ADMIN_SECRET_KEY = 'bootstrap-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';
process.env.ADMIN_BOOTSTRAP_TOKEN = 'bootstrap-token-0123456789abcdef';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const TOKEN = process.env.ADMIN_BOOTSTRAP_TOKEN;
const PARALLEL = 5;
const consent = { personalData: true, cookies: true };

let mongod;
let server;
let baseUrl;
let app;
let dbPath;
let User;
let Session;
let BootstrapLock;
let createAdminAccount;

function bootstrapBody(overrides = {}) {
  return {
    nickname: 'Первый админ',
    password: 'password123',
    bootstrapToken: TOKEN,
    consent,
    ...overrides
  };
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.18.${(ipSeq % 200) + 1}.${((ipSeq += 1) % 200) + 1}`,
    ...headers
  };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  if (token) requestHeaders.authorization = `Bearer ${token}`;

  const response = await fetch(baseUrl + endpoint, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, json, text };
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `bootstrap-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-bootstrap');

  await mongoose.connect(process.env.MONGODB_URI);
  app = require('../src/app');

  User = require('../src/models/User');
  Session = require('../src/models/Session');
  BootstrapLock = require('../src/models/BootstrapLock');
  ({ createAdminAccount } = require('../src/services/adminBootstrap'));

  await Promise.all([User.init(), Session.init(), BootstrapLock.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  process.env.ADMIN_BOOTSTRAP_TOKEN = TOKEN;
  delete process.env.ADMIN_EMAIL;
  await Promise.all([
    User.deleteMany({}),
    Session.deleteMany({}),
    BootstrapLock.deleteMany({})
  ]);
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─────────────────────────── БУТСТРАП ВЫКЛЮЧЕН ───────────────────────────

test('без ADMIN_BOOTSTRAP_TOKEN роут отвечает 404 и не создаёт аккаунт', async () => {
  delete process.env.ADMIN_BOOTSTRAP_TOKEN;

  const response = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody()
  });

  assert.equal(response.status, 404);
  assert.equal(await User.countDocuments({}), 0);
  assert.equal(await BootstrapLock.countDocuments({}), 0);
});

test('на пустой базе обычная регистрация без инвайта не создаёт админа', async () => {
  const response = await call('/api/auth/register', {
    method: 'POST',
    body: { nickname: 'Основатель', password: 'password123', consent }
  });

  assert.equal(response.status, 403);
  assert.equal(response.json.error.code, 'INVITE_REQUIRED');
  assert.equal(await User.countDocuments({}), 0);
});

// ─────────────────────────── ТОКЕН ───────────────────────────

test('верный токен создаёт админа, повторный бутстрап — 409', async () => {
  const first = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody()
  });

  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.user.isAdmin, true);
  assert.ok(first.json.accessToken, 'админ должен входить сразу');
  assert.equal(await User.countDocuments({ isAdmin: true }), 1);

  const lock = await BootstrapLock.findById('admin-bootstrap');
  assert.ok(lock, 'замок бутстрапа не записан');
  assert.ok(lock.usedBy, 'замок не привязан к созданному админу');

  const second = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody({ nickname: 'Второй админ' })
  });

  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, 'BOOTSTRAP_NOT_AVAILABLE');
  assert.equal(await User.countDocuments({ isAdmin: true }), 1);
});

test('использованный замок не даёт бутстрап даже если админа уже нет', async () => {
  await BootstrapLock.create({ _id: 'admin-bootstrap', ip: 'test' });

  const response = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody()
  });

  assert.equal(response.status, 409);
  assert.equal(response.json.error.code, 'BOOTSTRAP_ALREADY_USED');
  assert.equal(await User.countDocuments({}), 0);
});

test('неверный токен не создаёт аккаунт и не сжигает бутстрап', async () => {
  const wrong = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody({ bootstrapToken: `${TOKEN}-wrong` })
  });

  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.error.code, 'BOOTSTRAP_FORBIDDEN');
  assert.equal(await User.countDocuments({}), 0);
  assert.equal(await BootstrapLock.countDocuments({}), 0);

  const correct = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody()
  });
  assert.equal(correct.status, 201, 'после неверной попытки верный токен должен работать');
});

test('параллельные бутстрапы создают ровно одного админа', async () => {
  const results = await Promise.all(
    Array.from({ length: PARALLEL }, (_, index) =>
      call('/api/auth/bootstrap', {
        method: 'POST',
        body: bootstrapBody({ nickname: `Параллельный ${index}` })
      })
    )
  );

  const created = results.filter(result => result.status === 201);
  const conflicts = results.filter(result => result.status === 409);

  assert.equal(created.length, 1, `должен победить ровно один: ${results.map(r => r.status)}`);
  assert.equal(conflicts.length, PARALLEL - 1);
  assert.equal(await User.countDocuments({ isAdmin: true }), 1);
  assert.equal(await BootstrapLock.countDocuments({}), 1);
});

test('если админ уже есть, бутстрап закрыт', async () => {
  await User.create({
    nickname: 'Старый админ',
    password: await bcrypt.hash('password123', 4),
    isAdmin: true
  });

  const response = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody({ nickname: 'Новый админ' })
  });

  assert.equal(response.status, 409);
  assert.equal(response.json.error.code, 'BOOTSTRAP_NOT_AVAILABLE');
  assert.equal(await User.countDocuments({}), 1);
});

// ─────────────────────────── ADMIN_EMAIL ───────────────────────────

test('если задан ADMIN_EMAIL, почта в запросе обязана совпадать', async () => {
  process.env.ADMIN_EMAIL = 'Boss@Example.com';

  const withoutEmail = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody()
  });
  assert.equal(withoutEmail.status, 403);

  const wrongEmail = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody({ email: 'other@example.com' })
  });
  assert.equal(wrongEmail.status, 403);
  assert.equal(await User.countDocuments({}), 0);

  const correct = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody({ email: 'BOSS@example.com' })
  });
  assert.equal(correct.status, 201, correct.text);

  const stored = await User.findOne({ nickname: 'Первый админ' });
  assert.equal(stored.email, 'boss@example.com', 'email должен нормализоваться');
});

test('без ADMIN_EMAIL почта из запроса сохраняется', async () => {
  const response = await call('/api/auth/bootstrap', {
    method: 'POST',
    body: bootstrapBody({ email: 'Owner@Example.com' })
  });

  assert.equal(response.status, 201, response.text);
  const stored = await User.findOne({ nickname: 'Первый админ' });
  assert.equal(stored.email, 'owner@example.com', 'email должен сохраниться и нормализоваться');
});

// ─────────────────────────── CLI ───────────────────────────

test('createAdminAccount (путь npm run create-admin) создаёт админа', async () => {
  const user = await createAdminAccount({
    nickname: 'cli-admin',
    password: 'password123',
    email: 'cli@example.com',
    registeredIp: 'cli'
  });

  assert.equal(user.isAdmin, true);
  assert.equal(user.email, 'cli@example.com');

  const stored = await User.findById(user._id);
  assert.ok(stored, 'пользователь не сохранён');
  assert.equal(await bcrypt.compare('password123', stored.password), true);
});

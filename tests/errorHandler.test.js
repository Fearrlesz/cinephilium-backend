process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1/cinephilium-test-errors';
process.env.JWT_ACCESS_SECRET = 'test-jwt-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';
process.env.TMDB_API_KEY = 'test-tmdb-key';
process.env.ADMIN_SECRET_KEY = 'test-admin-key';
process.env.CORS_ORIGIN = 'https://film.ru';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const User = require('../src/models/User');
const { signAccessToken } = require('../src/utils/jwt');
const { errorHandler } = require('../src/middleware/errorHandler');
const app = require('../src/app');

let server;
let baseUrl;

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

test('unknown routes use the standard not-found error', async () => {
  const response = await fetch(`${baseUrl}/api/nonexistent`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    error: { code: 'NOT_FOUND', message: 'Маршрут не найден' }
  });
});

test('корень отвечает 200, чтобы health-check не сыпал 404', async () => {
  const response = await fetch(`${baseUrl}/`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.service, 'cinephilium-backend');
  assert.equal(body.health, '/api/health');
});

test('ожидаемые 4xx пишутся в warn без стека', async () => {
  const originalWarn = console.warn;
  const originalError = console.error;
  const warnings = [];
  const errors = [];
  console.warn = (...args) => warnings.push(args);
  console.error = (...args) => errors.push(args);
  try {
    const response = await fetch(`${baseUrl}/api/nonexistent`);
    assert.equal(response.status, 404);
    assert.ok(
      warnings.some(args => JSON.stringify(args).includes('NOT_FOUND')),
      '404 должен попасть в warn'
    );
    assert.ok(!JSON.stringify(warnings).includes('stack'), 'в warn не должно быть стека');
    assert.equal(errors.length, 0, '404 не должен выглядеть как ошибка');
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
});

test('registration validation reports the nickname field', async () => {
  const response = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: '', password: '' })
  });
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.code, 'VALIDATION_ERROR');
  assert.ok(body.error.details.some(detail => detail.field === 'nickname'));
});

test('duplicate registration returns conflict', async () => {
  const originalFindOne = User.findOne;
  User.findOne = async () => ({ _id: 'existing-user', nickname: 'Existing' });
  try {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nickname: 'Existing',
        password: 'password123',
        consent: { personalData: true, cookies: true }
      })
    });
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.equal(body.error.code, 'CONFLICT');
  } finally {
    User.findOne = originalFindOne;
  }
});

test('invalid film IDs return validation errors', async () => {
  const response = await fetch(`${baseUrl}/api/films/not-a-valid-id`);
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.code, 'VALIDATION_ERROR');
});

test('unexpected errors are hidden from clients and logged', async () => {
  const originalConsoleError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const response = await fetch(`${baseUrl}/api/test/internal-error`);
    const body = await response.json();
    assert.equal(response.status, 500);
    assert.equal(body.error.code, 'INTERNAL_ERROR');
    assert.ok(!JSON.stringify(body).includes('boom'));
    assert.ok(!JSON.stringify(body).includes('stack'));
    assert.ok(logged.some(args => JSON.stringify(args).includes('boom')));
  } finally {
    console.error = originalConsoleError;
  }
});

test('E11000 пишет имя поля, но не продублированное значение', () => {
  const originalWarn = console.warn;
  const logged = [];
  console.warn = (...args) => logged.push(args);
  try {
    const err = Object.assign(
      new Error('E11000 duplicate key error collection: db.users index: email_1 dup key: { email: "secret@example.com" }'),
      {
        code: 11000,
        keyPattern: { email: 1 },
        keyValue: { email: 'secret@example.com' }
      }
    );
    const res = {
      headersSent: false,
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      }
    };

    errorHandler(err, { path: '/api/auth/register', method: 'POST' }, res, () => {});

    const text = JSON.stringify(logged);
    assert.ok(!text.includes('secret@example.com'), 'значение дубликата (PII) попало в лог');
    assert.ok(text.includes('email'), 'имя поля должно остаться в логе');
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error.code, 'CONFLICT');
    assert.equal(res.body.error.message, 'Этот email уже используется');
  } finally {
    console.warn = originalWarn;
  }
});

test('E11000 по nickname объясняет, что занят никнейм, а не «ресурс»', () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const err = Object.assign(
      new Error('E11000 duplicate key error collection: db.users index: nickname_1 dup key'),
      { code: 11000, keyPattern: { nickname: 1 }, keyValue: { nickname: 'Nick' } }
    );
    const res = {
      headersSent: false,
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      }
    };

    errorHandler(err, { path: '/api/auth/register', method: 'POST' }, res, () => {});

    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error.message, 'Этот никнейм уже занят');
  } finally {
    console.warn = originalWarn;
  }
});

test('auth-required routes reject requests without a token', async () => {
  const response = await fetch(`${baseUrl}/api/auth/me`);
  const body = await response.json();
  assert.equal(response.status, 401);
  assert.equal(body.error.code, 'UNAUTHORIZED');
});

test('admin routes reject authenticated non-admin users', async () => {
  const originalFindById = User.findById;
  User.findById = () => ({ select: async () => ({ _id: 'regular-user', isAdmin: false }) });
  try {
    const token = signAccessToken('regular-user');
    const response = await fetch(`${baseUrl}/api/admin/pending/comments`, {
      headers: { authorization: `Bearer ${token}` }
    });
    const body = await response.json();
    assert.equal(response.status, 403);
    assert.equal(body.error.code, 'FORBIDDEN');
  } finally {
    User.findById = originalFindById;
  }
});
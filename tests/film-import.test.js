// Тесты POST /api/films/import.
//
// Проверяют то, что ломалось при повторном импорте: Bearer-авторизацию TMDB,
// разделение создания и обогащения (автор/постер/дата создания не
// перезаписываются), устойчивость к пустым полям TMDB и гонку двух
// одновременных импортов. База — in-memory MongoDB.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'film-import-test-access';
process.env.JWT_REFRESH_SECRET = 'film-import-test-refresh';
process.env.TMDB_API_KEY = 'film-import-test-api-key';
process.env.TMDB_READ_TOKEN = 'film-import-test-read-token';
process.env.ADMIN_SECRET_KEY = 'film-import-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.IMAGE_PROXY_BASE_URL = 'https://api.film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const { after, before, beforeEach, afterEach, test } = require('node:test');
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
let Film;
let Action;
let Event;

const originalFetch = global.fetch;
let ruPayload;
let enPayload;
let fetchCalls;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

function tmdbFilm(overrides = {}) {
  return {
    id: 550,
    title: 'Бойцовский клуб',
    release_date: '1999-10-15',
    poster_path: '/poster-ru.jpg',
    overview: 'Описание на русском',
    genres: [{ name: 'Драма' }],
    credits: {
      crew: [{ job: 'Director', name: 'Дэвид Финчер' }],
      cast: [{ name: 'Брэд Питт' }, { name: 'Эдвард Нортон' }]
    },
    videos: { results: [{ type: 'Trailer', site: 'YouTube', key: 'trailer-key' }] },
    ...overrides
  };
}

function installTmdbMock() {
  global.fetch = async (url, options = {}) => {
    const href = String(url);
    if (!href.startsWith('https://api.themoviedb.org/')) {
      return originalFetch(url, options);
    }

    fetchCalls.push({ url: href, options });
    const language = new URL(href).searchParams.get('language');
    const payload = language === 'ru-RU' ? ruPayload : enPayload;

    if (payload === null) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => payload };
  };
}

let userSeq = 0;
async function createUser() {
  userSeq += 1;
  return User.create({
    email: `import${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `import${userSeq}`
  });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.51.100.${(ipSeq++ % 250) + 1}`,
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
  dbPath = path.join(process.cwd(), '.mongo-test', `import-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-import');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Action = require('../src/models/Action');
  Event = require('../src/models/Event');

  await Promise.all([User.init(), Film.init(), Action.init(), Event.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User, Film, Action, Event].map(Model => Model.deleteMany({})));
  ruPayload = tmdbFilm();
  enPayload = {};
  fetchCalls = [];
  installTmdbMock();
});

afterEach(() => {
  global.fetch = originalFetch;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─────────────────────────────── АВТОРИЗАЦИЯ ────────────────────────────────

test('ключ TMDB уходит заголовком Authorization: Bearer, а не в query string', async () => {
  const user = await createUser();

  const { status } = await call('/api/films/import', {
    method: 'POST', token: signAccessToken(user._id), body: { tmdbId: 550 }
  });

  assert.equal(status, 201);
  assert.equal(fetchCalls.length, 2);

  for (const { url, options } of fetchCalls) {
    assert.equal(
      options.headers.Authorization,
      `Bearer ${process.env.TMDB_READ_TOKEN}`,
      'ключ должен передаваться заголовком Authorization: Bearer'
    );
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.has('api_key'), false, 'api_key не должен попадать в URL');
    assert.equal(url.includes('api_key'), false);
  }
});

// ──────────────────────────────── СОЗДАНИЕ ──────────────────────────────────

test('первый импорт создаёт фильм, начисляет баллы и пишет событие', async () => {
  const user = await createUser();

  const { status, json } = await call('/api/films/import', {
    method: 'POST', token: signAccessToken(user._id), body: { tmdbId: 550 }
  });

  assert.equal(status, 201);
  assert.equal(json.alreadyExists, false);
  assert.ok(json.film._id);
  // Белый список: ObjectId автора импорта наружу не отдаётся.
  assert.equal(json.film.createdBy, undefined);

  const film = await Film.findOne({ tmdbId: 550 }).lean();
  assert.ok(film);
  assert.equal(film.title, 'Бойцовский клуб');
  assert.equal(film.year, 1999);
  assert.equal(film.posterPath, '/poster-ru.jpg');
  assert.equal(film.poster, '');
  assert.deepEqual(film.genres, ['Драма']);
  assert.equal(film.director, 'Дэвид Финчер');
  assert.deepEqual(film.actors, ['Брэд Питт', 'Эдвард Нортон']);
  assert.equal(film.trailer, 'https://www.youtube.com/embed/trailer-key');
  assert.equal(film.description, 'Описание на русском');
  assert.equal(String(film.createdBy), String(user._id));
  assert.equal(film.likesCount, 0);

  const freshUser = await User.findById(user._id).select('totalPoints');
  assert.equal(freshUser.totalPoints, 2, 'за импорт начисляется 2 балла');

  assert.equal(
    await Action.countDocuments({ userId: user._id, type: 'import' }),
    1
  );
  assert.equal(
    await Event.countDocuments({ userId: user._id, type: 'film_add' }),
    1
  );
});

// ─────────────────────────────── ПОВТОРНЫЙ ИМПОРТ ───────────────────────────

test('повторный импорт не меняет createdBy, poster, likesCount и не платит дважды', async () => {
  const owner = await createUser();
  const other = await createUser();

  const first = await call('/api/films/import', {
    method: 'POST', token: signAccessToken(owner._id), body: { tmdbId: 550 }
  });
  assert.equal(first.status, 201);

  // Существующий фильм мог получить легаси-постер и лайки до переимпорта.
  await Film.updateOne(
    { tmdbId: 550 },
    { $set: { poster: 'https://image.tmdb.org/t/p/w500/legacy.jpg', likesCount: 7 } }
  );
  const before = await Film.findOne({ tmdbId: 550 }).lean();

  ruPayload = tmdbFilm({
    title: 'Бойцовский клуб (режиссёрская версия)',
    poster_path: '/poster-new.jpg',
    overview: 'Новое описание'
  });

  const second = await call('/api/films/import', {
    method: 'POST', token: signAccessToken(other._id), body: { tmdbId: 550 }
  });

  assert.equal(second.status, 200);
  assert.equal(second.json.alreadyExists, true);

  const after = await Film.findOne({ tmdbId: 550 }).lean();
  assert.equal(String(after.createdBy), String(owner._id), 'автор импорта не перезаписан');
  assert.equal(after.poster, 'https://image.tmdb.org/t/p/w500/legacy.jpg', 'poster не перезаписан');
  assert.equal(after.likesCount, 7, 'лайки не сброшены');
  assert.equal(after.createdAt.getTime(), before.createdAt.getTime(), 'createdAt не перезаписан');
  assert.equal(after.title, 'Бойцовский клуб (режиссёрская версия)');
  assert.equal(after.posterPath, '/poster-new.jpg');
  assert.equal(after.description, 'Новое описание');

  // Второй импорт — не создание: баллов и события film_add быть не должно.
  const freshOther = await User.findById(other._id).select('totalPoints');
  assert.equal(freshOther.totalPoints, 0);
  assert.equal(await Event.countDocuments({ type: 'film_add' }), 1);
});

test('переимпорт не меняет поля из manualFields, но обновляет остальные', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const first = await call('/api/films/import', {
    method: 'POST', token, body: { tmdbId: 550 }
  });
  assert.equal(first.status, 201);

  // Пользователь исправил название и жанры вручную. Метка manualFields
  // должна пережить переимпорт и защитить именно эти два поля; description
  // намеренно не помечен, поэтому свежий overview из TMDB обязан записаться.
  await Film.updateOne(
    { tmdbId: 550 },
    {
      $set: {
        title: 'Ручное название',
        genres: ['Ручной жанр'],
        description: 'Ручное описание',
        manualFields: ['title', 'genres']
      }
    }
  );

  ruPayload = tmdbFilm({
    title: 'Новое из TMDB',
    overview: 'Новое описание из TMDB',
    genres: [{ name: 'Новый жанр' }]
  });

  const second = await call('/api/films/import', {
    method: 'POST', token, body: { tmdbId: 550 }
  });

  assert.equal(second.status, 200);
  assert.equal(second.json.alreadyExists, true);

  const film = await Film.findOne({ tmdbId: 550 }).lean();
  assert.equal(film.title, 'Ручное название', 'ручное название не откатывается TMDB');
  assert.deepEqual(film.genres, ['Ручной жанр'], 'ручной жанр не откатывается TMDB');
  assert.equal(film.description, 'Новое описание из TMDB', 'неотмеченное поле обновляется');
  assert.deepEqual(film.manualFields, ['title', 'genres'], 'метка сохраняется для следующих импортов');
});

test('пустые release_date, overview и trailer не затирают сохранённые значения', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const first = await call('/api/films/import', {
    method: 'POST', token, body: { tmdbId: 550 }
  });
  assert.equal(first.status, 201);

  ruPayload = tmdbFilm({
    release_date: '',
    overview: '',
    poster_path: '',
    genres: [],
    credits: { crew: [], cast: [] },
    videos: { results: [] }
  });
  enPayload = {};

  const second = await call('/api/films/import', {
    method: 'POST', token, body: { tmdbId: 550 }
  });

  assert.equal(second.status, 200);
  const film = await Film.findOne({ tmdbId: 550 }).lean();
  assert.equal(film.year, 1999, 'пустой release_date обнулил год');
  assert.equal(film.description, 'Описание на русском');
  assert.equal(film.trailer, 'https://www.youtube.com/embed/trailer-key');
  assert.equal(film.posterPath, '/poster-ru.jpg');
  assert.deepEqual(film.genres, ['Драма']);
  assert.equal(film.director, 'Дэвид Финчер');
  assert.deepEqual(film.actors, ['Брэд Питт', 'Эдвард Нортон']);
});

// ────────────────────────────────── ГОНКА ───────────────────────────────────

test('переимпорт с credits идемпотентен и не обнуляется пустым ответом TMDB', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const first = await call('/api/films/import', {
    method: 'POST', token, body: { tmdbId: 550 }
  });
  assert.equal(first.status, 201);

  const before = await Film.findOne({ tmdbId: 550 }).lean();
  assert.equal(before.credits.length, 3, '2 cast + 1 режиссёр');
  assert.deepEqual(
    before.credits.map(credit => credit.creditType).sort(),
    ['cast', 'cast', 'crew']
  );

  // Повторный импорт того же ответа: $set, а не $push — массив не должен удвоиться.
  const second = await call('/api/films/import', {
    method: 'POST', token, body: { tmdbId: 550 }
  });
  assert.equal(second.status, 200);

  const afterSame = await Film.findOne({ tmdbId: 550 }).lean();
  assert.equal(afterSame.credits.length, 3, 'credits не должны дублироваться');
  assert.deepEqual(afterSame.credits, before.credits);

  // TMDB временно не отдал credits: пустой массив не попадает в $set и не стирает данные.
  ruPayload = tmdbFilm({ credits: { crew: [], cast: [] } });

  const third = await call('/api/films/import', {
    method: 'POST', token, body: { tmdbId: 550 }
  });
  assert.equal(third.status, 200);

  const afterEmpty = await Film.findOne({ tmdbId: 550 }).lean();
  assert.deepEqual(afterEmpty.credits, before.credits, 'пустой credits не должен затирать сохранённый');
  assert.equal(await Action.countDocuments({ type: 'import' }), 1, 'переимпорт не начисляет баллы повторно');
});

test('квота импорта: 30 запросов в минуту с одного IP, следующий — 429', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);
  // Уникальный IP, чтобы не пересечься с call() из других тестов (198.51.100.x).
  const headers = { 'x-forwarded-for': '192.0.2.77' };
  const statuses = [];
  let last;

  for (let i = 0; i < 31; i += 1) {
    last = await call('/api/films/import', {
      method: 'POST', token, headers, body: { tmdbId: 550 }
    });
    statuses.push(last.status);
  }

  assert.equal(statuses[0], 201);
  assert.deepEqual(statuses.slice(1, 30), Array(29).fill(200), 'первые 30 запросов проходят');
  assert.equal(statuses[30], 429, '31-й запрос упирается в writeLimiter');
  assert.equal(last.json.error.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(await Film.countDocuments({ tmdbId: 550 }), 1);
});

test('два параллельных импорта дают один фильм и оба ответа 2xx', async () => {
  const user = await createUser();
  const token = signAccessToken(user._id);

  const [first, second] = await Promise.all([
    call('/api/films/import', { method: 'POST', token, body: { tmdbId: 550 } }),
    call('/api/films/import', { method: 'POST', token, body: { tmdbId: 550 } })
  ]);

  for (const response of [first, second]) {
    assert.ok(response.status >= 200 && response.status < 300, `ответ ${response.status}`);
  }
  assert.deepEqual(
    [first.status, second.status].sort(),
    [200, 201],
    'ровно один запрос создаёт фильм, второй видит уже существующий'
  );

  assert.equal(await Film.countDocuments({ tmdbId: 550 }), 1);
  assert.equal(await Action.countDocuments({ type: 'import' }), 1, 'баллы начислены один раз');
  assert.equal(await Event.countDocuments({ type: 'film_add' }), 1, 'событие создано один раз');
});

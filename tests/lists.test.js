// Тесты «Списки фильмов» и любимых фильмов профиля.
// Запуск: node --test tests/lists.test.js
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'lists-test-access';
process.env.JWT_REFRESH_SECRET = 'lists-test-refresh';
process.env.TMDB_API_KEY = 'lists-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'lists-test-admin';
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
let Film;
let List;
let ListItem;
let Favorite;

function signAccessToken(userId) {
  return jwt.sign(
    { userId: String(userId), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '15m', algorithm: 'HS256' }
  );
}

let userSeq = 0;
async function createUser(overrides = {}) {
  userSeq += 1;
  return User.create({
    email: `lists${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `lists${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм', overrides = {}) {
  filmSeq += 1;
  return Film.create({
    tmdbId: 700000 + filmSeq,
    title,
    year: 2000 + (filmSeq % 20),
    ...overrides
  });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `198.51.101.${(ipSeq++ % 250) + 1}`,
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
  return { status: response.status, json, text, headers: response.headers };
}

async function createList(owner, overrides = {}) {
  const { status, json } = await call('/api/lists', {
    method: 'POST',
    token: signAccessToken(owner._id),
    body: { title: 'Мой список', ...overrides }
  });
  assert.equal(status, 201);
  return json.list;
}

async function addItem(listId, token, filmId, extra = {}) {
  return call(`/api/lists/${listId}/items`, {
    method: 'POST', token, body: { filmId: String(filmId), ...extra }
  });
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `lists-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-lists');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  List = require('../src/models/List');
  ListItem = require('../src/models/ListItem');
  Favorite = require('../src/models/Favorite');

  await Promise.all([
    User.init(), Film.init(), List.init(), ListItem.init(), Favorite.init()
  ]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([User, Film, List, ListItem, Favorite].map(Model => Model.deleteMany({})));
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ─────────────────────────── СОЗДАНИЕ И ПРАВА ───────────────────────────

test('создание списка: гость 401, владелец 201, featured — только админ', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);

  const guest = await call('/api/lists', { method: 'POST', body: { title: 'Без токена' } });
  assert.equal(guest.status, 401);

  const emptyTitle = await call('/api/lists', { method: 'POST', token, body: { title: '   ' } });
  assert.equal(emptyTitle.status, 400);

  const featured = await call('/api/lists', {
    method: 'POST', token, body: { title: 'Хит', isFeatured: true }
  });
  assert.equal(featured.status, 403);
  assert.equal(featured.json.error.code, 'FORBIDDEN');

  const official = await call('/api/lists', {
    method: 'POST', token, body: { title: 'От редакции', isOfficial: true }
  });
  assert.equal(official.status, 403);
  assert.equal(official.json.error.code, 'FORBIDDEN');

  const list = await createList(owner, { description: 'Описание', isPublic: true });
  assert.equal(list.title, 'Мой список');
  assert.equal(list.isPublic, true);
  assert.equal(list.isFeatured, false);
  assert.equal(list.isOfficial, false);
  assert.equal(list.owner.nickname, owner.nickname);
  assert.equal(list.displayCurator.id, String(owner._id));
  assert.equal(list.canEdit, true);
  assert.deepEqual(list.items, []);

  const admin = await createUser({ isAdmin: true });
  const adminFeatured = await createList(admin, { title: 'Выбор редакции', isFeatured: true, isPublic: true });
  assert.equal(adminFeatured.isFeatured, true);

  const adminOfficial = await createList(admin, {
    title: 'Официальный список', isOfficial: true, isPublic: true
  });
  assert.equal(adminOfficial.isOfficial, true);
  assert.equal(adminOfficial.isFeatured, false);

  // Админ тоже может вести личный список без официального статуса.
  const adminPersonal = await createList(admin, { title: 'Личный список админа', isPublic: true });
  assert.equal(adminPersonal.isOfficial, false);
});

test('видимость: приватный список видит только владелец и админ (404 остальным)', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const admin = await createUser({ isAdmin: true });

  const privateList = await createList(owner, { title: 'Секретный', isPublic: false });
  const publicList = await createList(owner, { title: 'Публичный', isPublic: true });

  const ownerToken = signAccessToken(owner._id);
  const strangerToken = signAccessToken(stranger._id);
  const adminToken = signAccessToken(admin._id);

  assert.equal((await call(`/api/lists/${privateList._id}`)).status, 404);
  assert.equal((await call(`/api/lists/${privateList._id}`, { token: strangerToken })).status, 404);
  assert.equal((await call(`/api/lists/${privateList._id}`, { token: ownerToken })).status, 200);
  assert.equal((await call(`/api/lists/${privateList._id}`, { token: adminToken })).status, 200);
  assert.equal((await call(`/api/lists/${publicList._id}`)).status, 200);

  const guestCatalog = await call('/api/lists');
  assert.equal(guestCatalog.status, 200);
  assert.deepEqual(
    guestCatalog.json.lists.map(item => item.title),
    ['Публичный']
  );

  const strangerCatalog = await call('/api/lists', { token: strangerToken });
  assert.deepEqual(strangerCatalog.json.lists.map(item => item.title), ['Публичный']);

  const ownerCatalog = await call('/api/lists', { token: ownerToken });
  assert.equal(ownerCatalog.json.lists.length, 2);
});

test('редактирование: владелец/админ; ownerId неизменен; curatorId меняет владелец', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const curator = await createUser({ nickname: 'Куратор', avatar: 'https://example.com/a.png' });
  const admin = await createUser({ isAdmin: true });

  const list = await createList(owner, { title: 'Базовый', isPublic: true });
  const ownerToken = signAccessToken(owner._id);
  const strangerToken = signAccessToken(stranger._id);
  const adminToken = signAccessToken(admin._id);

  const denied = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: strangerToken, body: { title: 'Захват' }
  });
  assert.equal(denied.status, 403);

  const deniedFeatured = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: ownerToken, body: { isFeatured: true }
  });
  assert.equal(deniedFeatured.status, 403);

  const deniedOfficial = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: ownerToken, body: { isOfficial: true }
  });
  assert.equal(deniedOfficial.status, 403);

  const patched = await call(`/api/lists/${list._id}`, {
    method: 'PATCH',
    token: ownerToken,
    body: {
      title: 'Новое название',
      description: 'Новое описание',
      curatorId: String(curator._id),
      ownerId: String(stranger._id),
      isPublic: false
    }
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.list.title, 'Новое название');
  assert.equal(patched.json.list.isPublic, false);
  // ownerId молча игнорируется — владение не переносится через PATCH.
  assert.equal(patched.json.list.owner.id, String(owner._id));
  assert.equal(patched.json.list.curator.id, String(curator._id));
  assert.equal(patched.json.list.curator.nickname, 'Куратор');
  assert.equal(patched.json.list.displayCurator.id, String(curator._id));

  const stored = await List.findById(list._id);
  assert.equal(String(stored.ownerId), String(owner._id));

  const curatorCannotEdit = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: signAccessToken(curator._id), body: { title: 'Куратор правит' }
  });
  assert.equal(curatorCannotEdit.status, 403);

  const adminPatch = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: adminToken, body: { isFeatured: true, isOfficial: true }
  });
  assert.equal(adminPatch.status, 200);
  assert.equal(adminPatch.json.list.isFeatured, true);
  assert.equal(adminPatch.json.list.isOfficial, true);

  // Official-списком после назначения управляет только админ.
  const ownerAfterOfficial = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: ownerToken, body: { isOfficial: false }
  });
  assert.equal(ownerAfterOfficial.status, 403);

  // Featured-списком после назначения управляет только админ.
  const ownerAfterFeatured = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: ownerToken, body: { title: 'Снова правит' }
  });
  assert.equal(ownerAfterFeatured.status, 403);

  const badCurator = await call(`/api/lists/${list._id}`, {
    method: 'PATCH', token: adminToken, body: { curatorId: '000000000000000000000000' }
  });
  assert.equal(badCurator.status, 400);
});

test('удаление списка доступно владельцу и удаляет элементы', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const film = await createFilm('Удаляемый');
  const list = await createList(owner, { isPublic: true });
  const token = signAccessToken(owner._id);

  await addItem(list._id, token, film._id);

  const denied = await call(`/api/lists/${list._id}`, {
    method: 'DELETE', token: signAccessToken(stranger._id)
  });
  assert.equal(denied.status, 403);

  const deleted = await call(`/api/lists/${list._id}`, { method: 'DELETE', token });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.deleted, true);
  assert.equal(await List.countDocuments({ _id: list._id }), 0);
  assert.equal(await ListItem.countDocuments({ listId: list._id }), 0);
});

// ─────────────────────────── ЭЛЕМЕНТЫ И ПОРЯДОК ───────────────────────────

test('элементы: добавление, дубль 409, заметка, «на позицию N», удаление', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner, { isPublic: true });
  const [a, b, c] = await Promise.all([
    createFilm('Первый', {
      media: {
        backdrops: [
          { filePath: '/first-en.jpg', lang: 'en' },
          { filePath: '/first-neutral.jpg' }
        ]
      }
    }),
    createFilm('Второй'), createFilm('Третий')
  ]);

  const first = await addItem(list._id, token, a._id);
  assert.equal(first.status, 201);
  assert.equal(first.json.item.position, 1);
  assert.equal(first.json.item.film.title, 'Первый');
  assert.ok(first.json.item.film.posterUrl !== undefined || first.json.item.film.posterPath !== undefined);
  // Шапка списка берёт широкий кадр первого фильма; кадр без языковой
  // метки предпочтительнее, потому что на нём обычно нет надписей.
  assert.equal(first.json.item.film.backdropPath, '/first-neutral.jpg');
  assert.match(String(first.json.item.film.backdropUrl), /first-neutral\.jpg/);

  const duplicate = await addItem(list._id, token, a._id);
  assert.equal(duplicate.status, 409);

  await addItem(list._id, token, b._id);
  await addItem(list._id, token, c._id);

  const outsiderAdd = await addItem(list._id, signAccessToken(stranger._id), a._id);
  assert.equal(outsiderAdd.status, 403);

  const missingFilm = await addItem(list._id, token, new mongoose.Types.ObjectId());
  assert.equal(missingFilm.status, 404);

  // Позиция 3 → 1: C, A, B.
  const moved = await call(`/api/lists/${list._id}/items/${first.json.item._id}`, {
    method: 'PATCH', token, body: { position: 3 }
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.item.position, 3);

  let detail = await call(`/api/lists/${list._id}`, { token });
  assert.deepEqual(detail.json.list.items.map(item => item.film.title), ['Второй', 'Третий', 'Первый']);
  assert.deepEqual(detail.json.list.items.map(item => item.position), [1, 2, 3]);

  // Позиция больше длины прижимается к последней.
  const clamp = await call(`/api/lists/${list._id}/items/${first.json.item._id}`, {
    method: 'PATCH', token, body: { position: 99 }
  });
  assert.equal(clamp.status, 200);
  assert.equal(clamp.json.item.position, 3);

  // На позицию 1 + заметка.
  const toTop = await call(`/api/lists/${list._id}/items/${first.json.item._id}`, {
    method: 'PATCH', token, body: { position: 1, note: '  Важная заметка  ' }
  });
  assert.equal(toTop.status, 200);
  assert.equal(toTop.json.item.position, 1);
  assert.equal(toTop.json.item.note, 'Важная заметка');

  detail = await call(`/api/lists/${list._id}`, { token });
  assert.deepEqual(detail.json.list.items.map(item => item.film.title), ['Первый', 'Второй', 'Третий']);
  assert.deepEqual(detail.json.list.items.map(item => item.position), [1, 2, 3]);
  assert.equal(detail.json.list.items[0].note, 'Важная заметка');
  assert.equal(detail.json.list.itemsCount, 3);

  // Невалидная позиция.
  const invalid = await call(`/api/lists/${list._id}/items/${first.json.item._id}`, {
    method: 'PATCH', token, body: { position: 0 }
  });
  assert.equal(invalid.status, 400);

  // Удаление среднего смыкает нумерацию.
  const middleItem = detail.json.list.items[1];
  const removed = await call(`/api/lists/${list._id}/items/${middleItem._id}`, {
    method: 'DELETE', token
  });
  assert.equal(removed.status, 200);

  detail = await call(`/api/lists/${list._id}`, { token });
  assert.deepEqual(detail.json.list.items.map(item => item.film.title), ['Первый', 'Третий']);
  assert.deepEqual(detail.json.list.items.map(item => item.position), [1, 2]);

  // Добавление после удаления встаёт в конец.
  const other = await createFilm('Четвёртый');
  const appended = await addItem(list._id, token, other._id);
  assert.equal(appended.status, 201);
  assert.equal(appended.json.item.position, 3);
});

test('каталог: previewPosters — первые 4 фильма по позиции с постером', async () => {
  const owner = await createUser();
  const token = signAccessToken(owner._id);
  const list = await createList(owner, { isPublic: true });

  const films = await Promise.all([
    createFilm('Первый', { posterPath: '/p1.jpg', posterColor: '#112233' }),
    createFilm('Второй', {
      poster: 'https://image.tmdb.org/t/p/w500/p2.jpg',
      posterColor: '#223344'
    }),
    createFilm('Третий', { posterPath: '/p3.jpg' }),
    createFilm('Четвёртый', { posterPath: '/p4.jpg' }),
    createFilm('Пятый', { posterPath: '/p5.jpg' })
  ]);
  for (const film of films) {
    const added = await addItem(list._id, token, film._id);
    assert.equal(added.status, 201);
  }

  // Перестановка меняет порядок галереи: четвёртый фильм становится первым.
  const detail = await call(`/api/lists/${list._id}`, { token });
  const fourthItem = detail.json.list.items[3];
  assert.equal(detail.json.list.previewPosters.length, 4);
  const moved = await call(`/api/lists/${list._id}/items/${fourthItem._id}`, {
    method: 'PATCH', token, body: { position: 1 }
  });
  assert.equal(moved.status, 200);

  const catalog = await call('/api/lists');
  assert.equal(catalog.status, 200);
  const summary = catalog.json.lists.find(item => String(item.id) === String(list._id));
  assert.ok(summary);
  assert.equal(summary.itemsCount, 5);
  assert.deepEqual(
    summary.previewPosters.map(item => item.title),
    ['Четвёртый', 'Первый', 'Второй', 'Третий']
  );
  assert.equal(summary.previewPosters[0].posterPath, '/p4.jpg');
  assert.equal(summary.previewPosters[1].posterPath, '/p1.jpg');
  assert.equal(summary.previewPosters[1].posterColor, '#112233');
  // Легаси-ссылка TMDB превращается в путь постера.
  assert.equal(summary.previewPosters[2].posterPath, '/p2.jpg');
  assert.equal(summary.previewPosters[2].posterColor, '#223344');
  assert.ok(summary.previewPosters.every(item => /^[a-f0-9]{24}$/i.test(item.filmId)));

  // Пустой список отдаёт пустую галерею, а не пропущенное поле.
  const empty = await createList(owner, { title: 'Пустой', isPublic: true });
  assert.deepEqual(empty.previewPosters, []);
});

// ─────────────────────────── КЛОНИРОВАНИЕ ───────────────────────────

test('клонирование: любой авторизованный, копия приватная, куратор сброшен, элементы и заметки перенесены', async () => {
  const owner = await createUser();
  const curator = await createUser();
  const cloner = await createUser();
  const token = signAccessToken(owner._id);
  const [a, b] = await Promise.all([createFilm('А'), createFilm('Б')]);

  const source = await createList(owner, {
    title: 'Исходный', description: 'Описание', isPublic: true, curatorId: String(curator._id)
  });
  await addItem(source._id, token, a._id, { note: 'Заметка А' });
  await addItem(source._id, token, b._id);

  const guest = await call(`/api/lists/${source._id}/clone`, { method: 'POST' });
  assert.equal(guest.status, 401);

  const cloned = await call(`/api/lists/${source._id}/clone`, {
    method: 'POST', token: signAccessToken(cloner._id)
  });
  assert.equal(cloned.status, 201);
  const copy = cloned.json.list;
  assert.equal(copy.title, 'Исходный (копия)');
  assert.equal(copy.description, 'Описание');
  assert.equal(copy.isPublic, false);
  assert.equal(copy.isFeatured, false);
  assert.equal(copy.isOfficial, false);
  assert.equal(copy.curator, null);
  assert.equal(copy.owner.id, String(cloner._id));
  assert.equal(copy.canEdit, true);
  assert.deepEqual(copy.items.map(item => item.film.title), ['А', 'Б']);
  assert.deepEqual(copy.items.map(item => item.position), [1, 2]);
  assert.equal(copy.items[0].note, 'Заметка А');
  assert.notEqual(String(copy._id), String(source._id));
  assert.equal(String(copy.items[0].listId), String(copy._id));

  // Клон виден только автору клона и админу, не прежнему владельцу.
  assert.equal((await call(`/api/lists/${copy._id}`)).status, 404);
  assert.equal((await call(`/api/lists/${copy._id}`, { token })).status, 404);
  assert.equal((await call(`/api/lists/${copy._id}`, { token: signAccessToken(cloner._id) })).status, 200);

  // Приватный чужой список клонировать нельзя.
  const privateSource = await createList(owner, { title: 'Приват', isPublic: false });
  const privateClone = await call(`/api/lists/${privateSource._id}/clone`, {
    method: 'POST', token: signAccessToken(cloner._id)
  });
  assert.equal(privateClone.status, 404);

  // Оригинал не изменился.
  assert.equal(await ListItem.countDocuments({ listId: source._id }), 2);
  assert.equal(await ListItem.countDocuments({ listId: copy._id }), 2);
});

// ─────────────────────────── CSV-ЭКСПОРТ ───────────────────────────

test('CSV-экспорт: заголовок Letterboxd, tmdbID/Title/Year/Review, права', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const token = signAccessToken(owner._id);
  const filmA = await createFilm('Фильм, с запятой', { year: 1999 });
  const filmB = await createFilm('Фильм "Б"', { year: 2005 });

  const list = await createList(owner, { title: 'Экспорт', isPublic: true });
  await addItem(list._id, token, filmA._id, { note: 'Мнение, с запятой' });
  await addItem(list._id, token, filmB._id);

  const exported = await call(`/api/lists/${list._id}/export`);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type'), /text\/csv/);
  assert.match(exported.headers.get('content-disposition'), /attachment; filename="cinephilium-list-/);

  const lines = exported.text.trim().split(/\r\n/);
  assert.equal(lines[0], 'tmdbID,Title,Year,Review');
  assert.equal(lines[1], `${filmA.tmdbId},"Фильм, с запятой",1999,"Мнение, с запятой"`);
  assert.equal(lines[2], `${filmB.tmdbId},"Фильм ""Б""",2005,`);

  // Сырые байты начинаются с UTF-8 BOM: иначе Excel покажет кириллицу
  // кракозябрами. fetch().text() BOM срезает, поэтому проверяем arrayBuffer.
  const rawResponse = await fetch(`${baseUrl}/api/lists/${list._id}/export`);
  const rawBytes = Buffer.from(await rawResponse.arrayBuffer());
  assert.deepEqual([...rawBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(rawBytes.toString('utf8').includes('Фильм, с запятой'));

  const privateList = await createList(owner, { title: 'Закрытый', isPublic: false });
  await addItem(privateList._id, token, filmA._id);

  assert.equal((await call(`/api/lists/${privateList._id}/export`)).status, 404);
  assert.equal(
    (await call(`/api/lists/${privateList._id}/export`, { token: signAccessToken(stranger._id) })).status,
    404
  );
  assert.equal((await call(`/api/lists/${privateList._id}/export`, { token })).status, 200);
});

// ─────────────────────────── FEATURED И ФИЛЬТРЫ ───────────────────────────

test('featured-подборка: только публичные featured, сверху в общем каталоге', async () => {
  const owner = await createUser();
  const admin = await createUser({ isAdmin: true });
  const token = signAccessToken(owner._id);

  await createList(owner, { title: 'Обычный', isPublic: true });
  const featured = await createList(admin, {
    title: 'Featured', isPublic: true, isFeatured: true
  });
  await createList(admin, { title: 'Скрытый featured', isPublic: false, isFeatured: true });

  const catalog = await call('/api/lists');
  assert.equal(catalog.json.lists[0].id, String(featured._id));

  const featuredCatalog = await call('/api/lists/featured');
  assert.equal(featuredCatalog.status, 200);
  assert.deepEqual(featuredCatalog.json.lists.map(item => item.title), ['Featured']);

  const adminFeatured = await call('/api/lists/featured', { token: signAccessToken(admin._id) });
  assert.equal(adminFeatured.json.lists.length, 2);

  const film = await createFilm('В списке');
  const filmList = await createList(owner, { title: 'С фильмом', isPublic: true });
  await addItem(filmList._id, token, film._id);

  const byFilm = await call(`/api/lists?filmId=${film._id}`);
  assert.deepEqual(byFilm.json.lists.map(item => item.title), ['С фильмом']);

  const byOwner = await call(`/api/lists?ownerId=${owner._id}`, { token });
  assert.ok(byOwner.json.lists.length >= 2);
});

test('official-витрина: официальные видны гостю, official=1, запрет приватности и прав', async () => {
  const owner = await createUser();
  const admin = await createUser({ isAdmin: true });
  const token = signAccessToken(owner._id);
  const adminToken = signAccessToken(admin._id);

  const userList = await createList(owner, { title: 'Пользовательский', isPublic: true });
  const official = await createList(admin, {
    title: 'От редакции', isPublic: true, isOfficial: true
  });
  // Официальный список не может быть приватным: приватность не должна
  // скрывать витрину редакции от гостя, поэтому isPublic включается сам.
  const second = await createList(admin, {
    title: 'Второй официальный', isPublic: false, isOfficial: true
  });
  assert.equal(second.isPublic, true);

  const guestCatalog = await call('/api/lists/official');
  assert.equal(guestCatalog.status, 200);
  assert.deepEqual(
    guestCatalog.json.lists.map(item => item.title).sort(),
    ['Второй официальный', 'От редакции']
  );
  assert.equal(guestCatalog.json.lists[0].isOfficial, true);

  const adminCatalog = await call('/api/lists/official', { token: adminToken });
  assert.equal(adminCatalog.json.lists.length, 2);

  const byQuery = await call('/api/lists?official=1');
  assert.equal(byQuery.json.lists.length, 2);
  assert.ok(byQuery.json.lists.every(item => item.isOfficial === true));

  // Официальные списки выше обычных в общем каталоге.
  const all = await call('/api/lists');
  assert.equal(all.json.lists[0].isOfficial, true);
  assert.equal(all.json.lists[1].isOfficial, true);
  assert.ok(all.json.lists.findIndex(item => item.id === String(userList._id)) > 1);

  // Фильм, добавленный в официальный список, находится через filmId.
  const film = await createFilm('В официальном');
  await addItem(official._id, adminToken, film._id);
  const byFilm = await call(`/api/lists?filmId=${film._id}`);
  assert.deepEqual(byFilm.json.lists.map(item => item.title), ['От редакции']);

  // Снять официальный статус можно, но сделать официальный список приватным — нет.
  const denyPrivate = await call(`/api/lists/${official._id}`, {
    method: 'PATCH', token: adminToken, body: { isPublic: false }
  });
  assert.equal(denyPrivate.status, 400);
  assert.equal(denyPrivate.json.error.code, 'VALIDATION_ERROR');

  // Пользователь не может пометить свой список официальным.
  const mine = await createList(owner, { title: 'Почти официальный', isPublic: true });
  const denied = await call(`/api/lists/${mine._id}`, {
    method: 'PATCH', token, body: { isOfficial: true }
  });
  assert.equal(denied.status, 403);
});

// ─────────────────────────── ЛЮБИМЫЕ ФИЛЬМЫ ───────────────────────────

test('favorites: 5 слотов, публичное чтение, PUT только владелец/админ, валидация', async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const admin = await createUser({ isAdmin: true });
  const ownerToken = signAccessToken(owner._id);
  const strangerToken = signAccessToken(stranger._id);
  const adminToken = signAccessToken(admin._id);
  const [a, b, c] = await Promise.all([createFilm('А'), createFilm('Б'), createFilm('В')]);

  const initial = await call(`/api/users/${owner._id}/favorites`);
  assert.equal(initial.status, 200);
  assert.equal(initial.json.slots.length, 5);
  assert.ok(initial.json.slots.every(slot => slot.film === null));
  assert.equal(initial.json.canEdit, false);

  const ownGet = await call('/api/users/me/favorites', { token: ownerToken });
  assert.equal(ownGet.status, 200);
  assert.equal(ownGet.json.canEdit, true);

  const guestPut = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT', body: { slots: [String(a._id), null, null, null, null] }
  });
  assert.equal(guestPut.status, 401);

  const strangerPut = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT', token: strangerToken, body: { slots: [String(a._id), null, null, null, null] }
  });
  assert.equal(strangerPut.status, 403);

  const wrongLength = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT', token: ownerToken, body: { slots: [String(a._id), null] }
  });
  assert.equal(wrongLength.status, 400);

  const duplicate = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT', token: ownerToken, body: { slots: [String(a._id), String(a._id), null, null, null] }
  });
  assert.equal(duplicate.status, 400);

  const missingFilm = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT',
    token: ownerToken,
    body: { slots: [String(new mongoose.Types.ObjectId()), null, null, null, null] }
  });
  assert.equal(missingFilm.status, 404);

  const saved = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT',
    token: ownerToken,
    body: { slots: [String(a._id), null, String(b._id), null, String(c._id)] }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.slots.length, 5);
  assert.deepEqual(
    saved.json.slots.map(slot => slot.film?.title || null),
    ['А', null, 'Б', null, 'В']
  );
  assert.equal(saved.json.slots[0].slot, 1);
  assert.equal(String(saved.json.slots[0].filmId), String(a._id));

  // Перестановка — тот же PUT.
  const reordered = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT',
    token: ownerToken,
    body: { slots: [String(c._id), String(a._id), null, null, String(b._id)] }
  });
  assert.equal(reordered.status, 200);
  assert.deepEqual(
    reordered.json.slots.map(slot => slot.film?.title || null),
    ['В', 'А', null, null, 'Б']
  );
  assert.equal(await Favorite.countDocuments({ userId: owner._id }), 3);

  // Админ может менять чужие слоты.
  const adminPut = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT',
    token: adminToken,
    body: { slots: [String(b._id), null, null, null, null] }
  });
  assert.equal(adminPut.status, 200);
  assert.equal(adminPut.json.slots[0].film.title, 'Б');

  // Скрытый профиль — 404 для чужих, владелец видит.
  await User.updateOne({ _id: owner._id }, {
    $set: { privacy: { hideProfile: true, hideFromFeed: false } }
  });
  assert.equal((await call(`/api/users/${owner._id}/favorites`, { token: strangerToken })).status, 404);
  assert.equal((await call(`/api/users/${owner._id}/favorites`, { token: ownerToken })).status, 200);
  // PUT владельцу скрытого профиля по-прежнему доступен.
  const ownHiddenPut = await call(`/api/users/${owner._id}/favorites`, {
    method: 'PUT', token: ownerToken, body: { slots: [null, null, null, null, null] }
  });
  assert.equal(ownHiddenPut.status, 200);
  assert.ok(ownHiddenPut.json.slots.every(slot => slot.film === null));
});

// ─────────────────────────── АДМИНСКИЙ ИМПОРТ ───────────────────────────

test('POST /api/admin/lists/import: 401 гость, 403 не-админ, валидация и preview админу', async () => {
  const owner = await createUser();
  const admin = await createUser({ isAdmin: true });
  const film = await createFilm('Фильм для импорта');

  const guest = await call('/api/admin/lists/import', { method: 'POST', body: {} });
  assert.equal(guest.status, 401);

  const notAdmin = await call('/api/admin/lists/import', {
    method: 'POST', token: signAccessToken(owner._id), body: {}
  });
  assert.equal(notAdmin.status, 403);

  // Без ownerUserId админ не может создать новый список: непонятно, чей он.
  const noOwner = await call('/api/admin/lists/import', {
    method: 'POST',
    token: signAccessToken(admin._id),
    body: { csv: 'tmdbID,Title\n1,Фильм\n' }
  });
  assert.equal(noOwner.status, 400);

  const csv = [
    'tmdbID,Title,Year,Review',
    `${film.tmdbId},Фильм для импорта,2001,Заметка`
  ].join('\n');
  const preview = await call('/api/admin/lists/import', {
    method: 'POST',
    token: signAccessToken(admin._id),
    body: { ownerUserId: String(owner._id), title: 'Список из Letterboxd', csv }
  });
  assert.equal(preview.status, 200);
  assert.ok(preview.json.importId);
  assert.equal(preview.json.status, 'preview');
  assert.equal(preview.json.report.summary.total, 1);
  assert.equal(preview.json.report.rows[0].status, 'matched_local');
});

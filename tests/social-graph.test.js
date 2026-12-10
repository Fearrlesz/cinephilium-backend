// Тесты B-SOCIAL: подписки, лента «только мои», уведомления, батчинг,
// приватность и dry-run недельного дайджеста.
// База — in-memory MongoDB, внешний mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'social-graph-test-access';
process.env.JWT_REFRESH_SECRET = 'social-graph-test-refresh';
process.env.TMDB_API_KEY = 'social-graph-test-tmdb';
process.env.ADMIN_SECRET_KEY = 'social-graph-test-admin';
process.env.CORS_ORIGIN = 'https://film.ru';
process.env.CLIENT_URL = 'https://film.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';
process.env.TELEGRAM_BOT_TOKEN = '';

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
let Event;
let Review;
let Comment;
let Follow;
let Notification;
let sendWeeklyDigest;
let collectRecipients;
let reconcile;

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
    email: `social${userSeq}@example.com`,
    password: await bcrypt.hash('password123', 4),
    nickname: `social${userSeq}`,
    ...overrides
  });
}

let filmSeq = 0;
async function createFilm(title = 'Фильм социального графа') {
  filmSeq += 1;
  return Film.create({ tmdbId: 900000 + filmSeq, title, year: 2020 });
}

const REVIEW_TEXT = 'Рецензия для теста социального графа. '.repeat(20);

async function createReview({ userId, filmId, status = 'approved', title = 'Тестовая рецензия' }) {
  return Review.create({
    userId,
    filmId,
    ratingId: new mongoose.Types.ObjectId(),
    title,
    text: REVIEW_TEXT.slice(0, 500),
    status
  });
}

let ipSeq = 1;
async function call(endpoint, { method = 'GET', body, token, headers = {} } = {}) {
  const requestHeaders = {
    'x-forwarded-for': `203.0.113.${(ipSeq++ % 250) + 1}`,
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

async function getNotification(userId, type) {
  return Notification.findOne({ userId, type }).lean();
}

before(async () => {
  dbPath = path.join(process.cwd(), '.mongo-test', `social-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  mongod = await MongoMemoryServer.create({
    instance: { dbPath, launchTimeout: 180000 }
  });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-social');

  await mongoose.connect(process.env.MONGODB_URI);
  const app = require('../src/app');

  User = require('../src/models/User');
  Film = require('../src/models/Film');
  Event = require('../src/models/Event');
  Review = require('../src/models/Review');
  Comment = require('../src/models/Comment');
  Follow = require('../src/models/Follow');
  Notification = require('../src/models/Notification');
  ({ sendWeeklyDigest, collectRecipients } = require('../scripts/send-weekly-digest'));
  ({ reconcile } = require('../scripts/reconcile-follows'));

  await Promise.all([User.init(), Film.init(), Event.init(), Follow.init(), Notification.init()]);

  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Film.deleteMany({}),
    Event.deleteMany({}),
    Review.deleteMany({}),
    Comment.deleteMany({}),
    Follow.deleteMany({}),
    Notification.deleteMany({})
  ]);
  userSeq = 0;
  filmSeq = 0;
  ipSeq = 1;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  if (mongod) {
    try { await mongod.stop(); } catch { /* mongod на Windows иногда шумит при остановке */ }
  }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('подписка идемпотентна, счётчики двигаются только на фактическое ребро', async () => {
  const alice = await createUser();
  const bob = await createUser();
  const aliceToken = signAccessToken(alice._id);

  const first = await call(`/api/users/${bob._id}/follow`, { method: 'POST', token: aliceToken });
  assert.equal(first.status, 200);
  assert.equal(first.json.following, true);
  assert.equal(first.json.followersCount, 1);

  const second = await call(`/api/users/${bob._id}/follow`, { method: 'POST', token: aliceToken });
  assert.equal(second.status, 200);
  assert.equal(second.json.followersCount, 1);
  assert.equal(await Follow.countDocuments({ followerId: alice._id, followingId: bob._id }), 1);

  const aliceFresh = await User.findById(alice._id).lean();
  const bobFresh = await User.findById(bob._id).lean();
  assert.equal(aliceFresh.counters.following, 1);
  assert.equal(bobFresh.counters.followers, 1);

  const profile = await call(`/api/users/${bob._id}`, { token: aliceToken });
  assert.equal(profile.status, 200);
  assert.equal(profile.json.user.isFollowing, true);
  assert.equal(profile.json.user.followersCount, 1);
  assert.equal(profile.json.user.followingCount, 0);

  const removal = await call(`/api/users/${bob._id}/follow`, { method: 'DELETE', token: aliceToken });
  assert.equal(removal.status, 200);
  assert.equal(removal.json.following, false);
  assert.equal(removal.json.followersCount, 0);

  const repeatRemoval = await call(`/api/users/${bob._id}/follow`, { method: 'DELETE', token: aliceToken });
  assert.equal(repeatRemoval.status, 200);
  assert.equal(repeatRemoval.json.followersCount, 0);

  const aliceAfter = await User.findById(alice._id).lean();
  const bobAfter = await User.findById(bob._id).lean();
  assert.equal(aliceAfter.counters.following, 0);
  assert.equal(bobAfter.counters.followers, 0);
});

test('нельзя подписаться на себя и на скрытый профиль', async () => {
  const alice = await createUser();
  const bob = await createUser({ privacy: { hideProfile: true } });
  const aliceToken = signAccessToken(alice._id);

  const self = await call(`/api/users/${alice._id}/follow`, { method: 'POST', token: aliceToken });
  assert.equal(self.status, 400);
  assert.equal(self.json.error.code, 'VALIDATION_ERROR');

  const hidden = await call(`/api/users/${bob._id}/follow`, { method: 'POST', token: aliceToken });
  assert.equal(hidden.status, 404);
  assert.equal(hidden.json.error.code, 'PROFILE_HIDDEN');
  assert.equal(await Follow.countDocuments({}), 0);
});

test('скрытый профиль не показывает списки не-подписчику, но показывает подписчику', async () => {
  const alice = await createUser();
  const carol = await createUser();
  const bob = await createUser();
  const aliceToken = signAccessToken(alice._id);

  await call(`/api/users/${bob._id}/follow`, { method: 'POST', token: aliceToken });
  await User.updateOne({ _id: bob._id }, { $set: { 'privacy.hideProfile': true } });

  const asFollower = await call(`/api/users/${bob._id}/followers`, { token: aliceToken });
  assert.equal(asFollower.status, 200);
  assert.equal(asFollower.json.items.length, 1);
  assert.equal(asFollower.json.items[0].nickname, alice.nickname);
  assert.equal(asFollower.json.pagination.total, 1);

  const asStranger = await call(`/api/users/${bob._id}/followers`, { token: signAccessToken(carol._id) });
  assert.equal(asStranger.status, 404);
  assert.equal(asStranger.json.error.code, 'PROFILE_HIDDEN');

  // Скрытый профиль по-прежнему отдаёт подписчику только заглушку.
  const profile = await call(`/api/users/${bob._id}`, { token: aliceToken });
  assert.equal(profile.status, 200);
  assert.equal(profile.json.user.isHidden, true);
  assert.equal(profile.json.user.followersCount, undefined);

  // Отписка из скрытого профиля не блокируется: иначе подписчик застрянет.
  const removal = await call(`/api/users/${bob._id}/follow`, { method: 'DELETE', token: aliceToken });
  assert.equal(removal.status, 200);
});

test('GET /api/events?filter=following отдаёт только подписки и уважает hideFromFeed', async () => {
  const alice = await createUser();
  const bob = await createUser();
  const carol = await createUser();
  const hidden = await createUser({ privacy: { hideFromFeed: true } });
  const aliceToken = signAccessToken(alice._id);

  await Follow.create({ followerId: alice._id, followingId: bob._id });
  await Follow.create({ followerId: alice._id, followingId: hidden._id });

  const seenAt = new Date('2024-01-01T10:00:00.000Z');
  await Event.create([
    { type: 'rating', user: bob.nickname, userId: bob._id, film: 'Фильм боба', createdAt: seenAt },
    { type: 'rating', user: carol.nickname, userId: carol._id, film: 'Фильм кэрол', createdAt: seenAt },
    { type: 'rating', user: hidden.nickname, userId: hidden._id, film: 'Скрытый фильм', createdAt: seenAt }
  ]);

  const guest = await call('/api/events?filter=following');
  assert.equal(guest.status, 401);
  assert.equal(guest.json.error.code, 'UNAUTHORIZED');

  const following = await call('/api/events?filter=following', { token: aliceToken });
  assert.equal(following.status, 200);
  assert.equal(following.json.length, 1);
  assert.equal(following.json[0].user, bob.nickname);

  const all = await call('/api/events', { token: aliceToken });
  assert.equal(all.status, 200);
  assert.equal(all.json.length, 2);

  await User.updateOne({ _id: bob._id }, { $set: { 'privacy.hideFromFeed': true } });
  const emptyFollowing = await call('/api/events?filter=following', { token: aliceToken });
  assert.equal(emptyFollowing.status, 200);
  assert.equal(emptyFollowing.json.length, 0);

  const badFilter = await call('/api/events?filter=everyone', { token: aliceToken });
  assert.equal(badFilter.status, 400);
  assert.equal(badFilter.json.error.code, 'VALIDATION_ERROR');
});

test('батчинг лайков: серия по одной рецензии — одно уведомление с count', async () => {
  const author = await createUser();
  const alice = await createUser();
  const carol = await createUser();
  const film = await createFilm();
  const review = await createReview({ userId: author._id, filmId: film._id });

  const firstLike = await call(`/api/reviews/${review._id}/like`, {
    method: 'POST',
    token: signAccessToken(alice._id)
  });
  assert.equal(firstLike.status, 200);

  const secondLike = await call(`/api/reviews/${review._id}/like`, {
    method: 'POST',
    token: signAccessToken(carol._id)
  });
  assert.equal(secondLike.status, 200);

  const notifications = await Notification.find({ userId: author._id, type: 'like_review' }).lean();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].count, 2);
  assert.equal(String(notifications[0].targetId), String(review._id));
  assert.equal(String(notifications[0].filmId), String(film._id));

  const list = await call('/api/notifications', { token: signAccessToken(author._id) });
  assert.equal(list.status, 200);
  const item = list.json.items.find(entry => entry.type === 'like_review');
  assert.ok(item);
  assert.equal(item.count, 2);
  assert.equal(item.actor.nickname, carol.nickname);
  assert.equal(item.href, `/film/${film._id}#${review._id}`);
  assert.match(item.message, /2 раз/);

  const count = await call('/api/notifications/count', { token: signAccessToken(author._id) });
  assert.equal(count.status, 200);
  assert.ok(count.json.unread >= 1);

  const read = await call('/api/notifications/read', {
    method: 'POST',
    token: signAccessToken(author._id),
    body: { ids: [String(notifications[0]._id)] }
  });
  assert.equal(read.status, 200);
  assert.equal(read.json.unread, 0);

  const afterRead = await Notification.findById(notifications[0]._id).lean();
  assert.ok(afterRead.readAt);

  // После прочтения новая серия снова создаёт отдельную запись.
  const third = await createUser();
  await call(`/api/reviews/${review._id}/like`, {
    method: 'POST',
    token: signAccessToken(third._id)
  });
  const fresh = await Notification.find({ userId: author._id, type: 'like_review' }).lean();
  assert.equal(fresh.length, 2);
  const newOne = fresh.find(n => String(n._id) !== String(notifications[0]._id));
  assert.equal(newOne.count, 1);
});

test('уведомления о комментарии и ответе создаются после одобрения', async () => {
  const author = await createUser();
  const commenter = await createUser();
  const replier = await createUser();
  const admin = await createUser({ isAdmin: true });
  const film = await createFilm();
  const review = await createReview({ userId: author._id, filmId: film._id });

  const created = await call('/api/comments', {
    method: 'POST',
    token: signAccessToken(commenter._id),
    body: { targetType: 'review', targetId: String(review._id), text: 'Комментарий к рецензии' }
  });
  assert.equal(created.status, 200);
  assert.equal(await Notification.countDocuments({ userId: author._id, type: 'comment' }), 0);

  const approve = await call(`/api/admin/comments/${created.json._id}/approve`, {
    method: 'PUT',
    token: signAccessToken(admin._id)
  });
  assert.equal(approve.status, 200);

  const commentNotification = await getNotification(author._id, 'comment');
  assert.ok(commentNotification);
  assert.equal(String(commentNotification.actorId), String(commenter._id));
  assert.equal(String(commentNotification.targetId), String(review._id));

  // Ответ на комментарий: родитель уже approved, ответ проходит модерацию.
  await Comment.create({
    userId: author._id,
    filmId: film._id,
    targetType: 'review',
    targetId: review._id,
    text: 'Родительский комментарий',
    status: 'approved'
  });
  const parent = await Comment.findOne({ userId: author._id }).lean();

  const reply = await call('/api/comments', {
    method: 'POST',
    token: signAccessToken(replier._id),
    body: {
      targetType: 'review',
      targetId: String(review._id),
      parentId: String(parent._id),
      text: 'Ответ на комментарий'
    }
  });
  assert.equal(reply.status, 200);

  await call(`/api/admin/comments/${reply.json._id}/approve`, {
    method: 'PUT',
    token: signAccessToken(admin._id)
  });

  const replyNotification = await getNotification(author._id, 'reply');
  assert.ok(replyNotification);
  assert.equal(String(replyNotification.actorId), String(replier._id));
  assert.equal(String(replyNotification.targetId), String(parent._id));
  assert.equal(String(replyNotification.filmId), String(film._id));
});

test('скрытый актор не утекает в уведомлении ни ником, ни ссылкой', async () => {
  const author = await createUser();
  const hidden = await createUser({ nickname: 'СкрытыйНик', privacy: { hideProfile: true } });
  const film = await createFilm();
  const review = await createReview({ userId: author._id, filmId: film._id });

  const like = await call(`/api/reviews/${review._id}/like`, {
    method: 'POST',
    token: signAccessToken(hidden._id)
  });
  assert.equal(like.status, 200);

  const list = await call('/api/notifications', { token: signAccessToken(author._id) });
  const item = list.json.items.find(entry => entry.type === 'like_review');
  assert.ok(item);
  assert.equal(item.actor, null);
  assert.equal(item.href, `/film/${film._id}#${review._id}`);
  assert.equal(list.text.includes('СкрытыйНик'), false);
});

test('модерация рецензии создаёт уведомление и на approve, и на reject', async () => {
  const author = await createUser();
  const admin = await createUser({ isAdmin: true });
  const film = await createFilm();
  // Две рецензии одного автора не могут ссылаться на один фильм:
  // уникальный индекс Review { userId, filmId }.
  const secondFilm = await createFilm('Второй фильм');
  const approvedReview = await createReview({
    userId: author._id,
    filmId: film._id,
    status: 'pending',
    title: 'Одобренная'
  });
  const rejectedReview = await createReview({
    userId: author._id,
    filmId: secondFilm._id,
    status: 'pending',
    title: 'Отклонённая'
  });

  await call(`/api/admin/reviews/${approvedReview._id}/approve`, {
    method: 'PUT',
    token: signAccessToken(admin._id)
  });
  await call(`/api/admin/reviews/${rejectedReview._id}/reject`, {
    method: 'PUT',
    token: signAccessToken(admin._id)
  });

  const moderation = await Notification.find({ userId: author._id, type: 'moderation' }).lean();
  assert.equal(moderation.length, 2);
  assert.equal(moderation.find(n => n.payload.status === 'approved').targetId.toString(), approvedReview._id.toString());
  assert.equal(moderation.find(n => n.payload.status === 'rejected').targetId.toString(), rejectedReview._id.toString());

  // Повторный reject не плодит уведомление.
  await call(`/api/admin/reviews/${rejectedReview._id}/reject`, {
    method: 'PUT',
    token: signAccessToken(admin._id)
  });
  assert.equal(await Notification.countDocuments({ userId: author._id, type: 'moderation' }), 2);
});

test('reconcile-follows находит и исправляет расхождения счётчиков', async () => {
  const alice = await createUser();
  const bob = await createUser();
  const carol = await createUser();

  await Follow.create({ followerId: alice._id, followingId: bob._id });
  await Follow.create({ followerId: carol._id, followingId: bob._id });
  await Follow.create({ followerId: bob._id, followingId: alice._id });

  await User.updateOne({ _id: bob._id }, { $set: { 'counters.followers': 7, 'counters.following': 0 } });

  const logs = [];
  const logger = { log: line => logs.push(line) };

  // Расхождения есть у всех трёх: у alice/carol не проставлен following,
  // у bob — и followers, и following.
  const dry = await reconcile({ dryRun: true, logger });
  assert.equal(dry.mismatched, 3);
  const stillWrong = await User.findById(bob._id).lean();
  assert.equal(stillWrong.counters.followers, 7);

  const applied = await reconcile({ logger });
  assert.equal(applied.mismatched, 3);
  assert.equal(applied.fixed, 3);

  const bobFresh = await User.findById(bob._id).lean();
  assert.equal(bobFresh.counters.followers, 2);
  assert.equal(bobFresh.counters.following, 1);
  assert.ok(logs.some(line => line.includes('расхождений=3')));
});

test('дайджест в dry-run: правильные получатели и текст, повтор не шлётся', async () => {
  const alice = await createUser();
  const bob = await createUser({ telegram: 'weeklycine' });
  const noTelegram = await createUser();
  await Follow.create({ followerId: bob._id, followingId: alice._id });

  const film = await createFilm('Фильм недели');
  await Event.create({
    type: 'review',
    user: alice.nickname,
    userId: alice._id,
    film: film.title,
    filmId: film._id,
    contentId: new mongoose.Types.ObjectId(),
    createdAt: new Date()
  });

  const lines = [];
  const logger = { log: line => lines.push(line), warn: line => lines.push(line) };

  const report = await sendWeeklyDigest({ dryRun: true, logger, token: '' });
  assert.equal(report.dryRun, true);
  assert.equal(report.recipients, 1);
  assert.equal(report.messages, 1);
  assert.equal(report.sent, 0);
  assert.equal(report.errors.length, 0);

  const output = lines.join('\n');
  assert.match(output, /weeklycine/);
  assert.match(output, /Фильм недели/);
  assert.match(output, /https:\/\/film\.ru\/film\//);
  assert.equal(output.includes(noTelegram.nickname), false);

  // Идемпотентность: отметка последнего дайджеста исключает получателя.
  await User.updateOne({ _id: bob._id }, { $set: { 'settings.lastDigestAt': new Date() } });
  const again = await collectRecipients(new Date());
  assert.equal(again.length, 0);
});

test('дайджест не включает события автора с hideFromFeed', async () => {
  const alice = await createUser();
  const bob = await createUser({ telegram: 'weeklycine2' });
  await Follow.create({ followerId: bob._id, followingId: alice._id });

  const film = await createFilm('Скрытый фильм недели');
  await Event.create({
    type: 'review',
    user: alice.nickname,
    userId: alice._id,
    film: film.title,
    filmId: film._id,
    createdAt: new Date()
  });
  await User.updateOne({ _id: alice._id }, { $set: { 'privacy.hideFromFeed': true } });

  const lines = [];
  const logger = { log: line => lines.push(line), warn: line => lines.push(line) };
  const report = await sendWeeklyDigest({ dryRun: true, logger, token: '' });

  assert.equal(report.recipients, 1);
  assert.equal(report.messages, 0);
  assert.equal(report.skipped, 1);
  assert.equal(lines.join('\n').includes('Скрытый фильм недели'), false);
});

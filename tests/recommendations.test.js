// Тесты рекомендаций v1.
// Запуск: node --test tests/recommendations.test.js
// База — in-memory MongoDB, внешний mongod не нужен.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'rec-test-access';
process.env.JWT_REFRESH_SECRET = 'rec-test-refresh';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { calculateTechnicalScore } = require('../src/config/scoring');
const config = require('../src/config/recommendations');
const Rating = require('../src/models/Rating');
const User = require('../src/models/User');
const Film = require('../src/models/Film');
const RecommendationFeedback = require('../src/models/RecommendationFeedback');
const {
  getRecommendations,
  explainRecommendation,
  saveFeedback,
  undoFeedback,
  listFeedback,
  buildEngine,
  scoreAll,
} = require('../src/services/recommendations');
const { checkTechnicalRegression } = require('../src/services/recommendations/canonical');

let mongod;
const BASE_WEIGHTS = { scenario: 30, characters: 25, visual: 20, sound: 15, style: 10 };

let tmdbSeq = 500000;
let userSeq = 0;

/**
 * Синтетические 15 критериев одного уровня.
 * @param {number} value
 * @returns {object}
 */
function makeScores(value) {
  return {
    scenario: { plot: value, ideas: value, dialogue: value },
    characters: { depth: value, chemistry: value, functionality: value },
    visual: { composition: value, cinematography: value, pacing: value, tone: value },
    sound: { music: value, design: value, narrative: value },
    style: { originality: value, boldness: value },
  };
}

/**
 * Фильм с кредитами в той же форме, что и в проде.
 * @param {object} params
 * @returns {Promise<any>}
 */
async function createFilm({ title, genres = ['драма'], directors = [], actors = [], year = 2000, likesCount = 0, stats = {} }) {
  tmdbSeq += 1;
  const credits = [
    ...directors.map((id) => ({ tmdbPersonId: id, name: `Режиссёр ${id}`, creditType: 'crew', job: 'Director', order: 0 })),
    ...actors.map((id, index) => ({ tmdbPersonId: id, name: `Актёр ${id}`, creditType: 'cast', job: null, order: index + 1 })),
  ];
  return Film.create({
    tmdbId: tmdbSeq,
    title,
    year,
    genres,
    director: directors.length ? `Режиссёр ${directors[0]}` : '',
    actors: actors.map((id) => `Актёр ${id}`),
    credits,
    likesCount,
    stats,
  });
}

/**
 * Vibe-only оценка (без критериев) — так проще проверять порядок.
 * @param {any} userId
 * @param {any} film
 * @param {number} vibe
 * @param {Date} [createdAt]
 * @returns {Promise<any>}
 */
async function createVibeRating(userId, film, vibe, createdAt) {
  const rating = await Rating.create({ userId, filmId: film._id, vibe, completeness: 'vibe' });
  if (createdAt) {
    await Rating.updateOne({ _id: rating._id }, { $set: { createdAt } }, { timestamps: false });
  }
  return rating;
}

/**
 * Полная оценка с сохранённым техбаллом.
 * @param {any} userId
 * @param {any} film
 * @param {number} vibe
 * @param {number} criteria
 * @param {object} [weights]
 * @param {number} [drift]
 * @returns {Promise<any>}
 */
async function createFullRating(userId, film, vibe, criteria, weights = BASE_WEIGHTS, drift = 0) {
  const scores = makeScores(criteria);
  const technicalScore = Math.round((calculateTechnicalScore(scores, weights) + drift) * 10) / 10;
  const combinedScore = Math.round((technicalScore * 0.7 + vibe * 3) * 10) / 10;
  return Rating.create({
    userId,
    filmId: film._id,
    vibe,
    completeness: 'full',
    scores,
    blockWeights: weights,
    technicalScore,
    combinedScore,
  });
}

/**
 * Пользователь.
 * @returns {Promise<any>}
 */
async function createUser() {
  userSeq += 1;
  return User.create({
    email: `rec${userSeq}@example.com`,
    password: 'x'.repeat(20),
    nickname: `rec${userSeq}`,
  });
}

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Promise.all([Rating.init(), Film.init(), User.init(), RecommendationFeedback.init()]);
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([
    Rating.deleteMany({}),
    Film.deleteMany({}),
    User.deleteMany({}),
    RecommendationFeedback.deleteMany({}),
  ]);
});

test('свежая оценка авторского фильма меняет топ', async () => {
  const user = await createUser();
  const a = await createFilm({ title: 'Старое A', directors: [101] });
  const b = await createFilm({ title: 'Старое B', directors: [102] });
  const c1 = await createFilm({ title: 'Кандидат от 101', directors: [101] });
  const c2 = await createFilm({ title: 'Кандидат от 102', directors: [102] });

  await createVibeRating(user._id, a, 5);
  await createVibeRating(user._id, b, 5);

  const before = await getRecommendations(user._id, { limit: 10 });
  const beforeRank = before.items.findIndex((item) => item.filmId === String(c2._id));
  const beforeScore = before.items.find((item) => item.filmId === String(c2._id)).score;

  // Свежая десятка на фильм того же режиссёра, что и c2: «сейчас мне заходит вот это».
  const fresh = await createFilm({ title: 'Свежий авторский', directors: [102] });
  await createVibeRating(user._id, fresh, 10, new Date());

  const after = await getRecommendations(user._id, { limit: 10 });
  const afterRank = after.items.findIndex((item) => item.filmId === String(c2._id));
  const afterScore = after.items.find((item) => item.filmId === String(c2._id)).score;

  assert.ok(afterScore > beforeScore, `свежая оценка должна поднять c2: ${beforeScore} → ${afterScore}`);
  assert.ok(afterRank !== -1 && afterRank <= beforeRank, 'позиция c2 не должна ухудшиться');
  assert.ok(!after.items.some((item) => item.filmId === String(c1._id)) || afterRank < after.items.findIndex((item) => item.filmId === String(c1._id)));
});

test('жанровая франшиза не побеждает личную связь', async () => {
  const user = await createUser();

  // Пять высоких оценок «фантастики» от одного режиссёра — это ещё не про вкус.
  const franchise = [];
  for (let i = 0; i < 5; i += 1) {
    franchise.push(await createFilm({ title: `Франшиза ${i}`, directors: [201], genres: ['фантастика'] }));
  }
  const auteur = await createFilm({ title: 'Авторское', directors: [202], genres: ['драма'] });

  // Франшиза — «нормально», авторское — «восторг». Если бы жанр решал, кандидат
  // без общих людей всё равно получил бы высокий прогноз.
  for (const film of franchise) await createVibeRating(user._id, film, 6);
  await createVibeRating(user._id, auteur, 9);

  // Кандидат-«франшиза»: только жанр, ни одного общего человека.
  const candidateFranchise = await createFilm({ title: 'Ещё одна франшиза', directors: [999], genres: ['фантастика'] });
  // Кандидат с личной связью: тот же режиссёр, что у «Авторского».
  const candidateAuteur = await createFilm({ title: 'Ещё одно авторское', directors: [202], genres: ['драма'] });

  const result = await getRecommendations(user._id, { limit: 10 });
  const franchiseItem = result.items.find((item) => item.filmId === String(candidateFranchise._id));
  const auteurItem = result.items.find((item) => item.filmId === String(candidateAuteur._id));

  assert.ok(auteurItem, 'авторский кандидат должен быть в выдаче');
  assert.ok(auteurItem.score > (franchiseItem ? franchiseItem.score : 0), 'личная связь должна весить больше жанра');
  assert.ok((franchiseItem ? franchiseItem.confidence : 0) < config.predict.lowConfidenceThreshold, 'жанр один не даёт уверенности');
});

test('объяснения ссылаются на реальные оценки пользователя', async () => {
  const user = await createUser();
  const anchorA = await createFilm({ title: 'Якорь A', directors: [301] });
  const anchorB = await createFilm({ title: 'Якорь B', directors: [302] });
  await createVibeRating(user._id, anchorA, 9);
  await createVibeRating(user._id, anchorB, 8);

  const candidate = await createFilm({ title: 'Похожий', directors: [301] });
  const result = await getRecommendations(user._id, { limit: 10 });
  const item = result.items.find((entry) => entry.filmId === String(candidate._id));

  assert.ok(item);
  assert.ok(item.anchors.length > 0, 'у кандидата с общим режиссёром обязан быть якорь');
  const ratedIds = new Set([String(anchorA._id), String(anchorB._id)]);
  for (const anchor of item.anchors) {
    assert.ok(ratedIds.has(String(anchor.filmId)), `якорь ${anchor.filmId} должен быть оценённым фильмом`);
  }
  assert.ok(item.explanation.includes('Якорь A'), 'объяснение должно называть реальный фильм');
});

test('averageCombined и likesCount не участвуют в ранжировании', async () => {
  const user = await createUser();
  const rated = await createFilm({ title: 'Оценённый', directors: [401] });
  await createVibeRating(user._id, rated, 8);
  const candidate = await createFilm({ title: 'Кандидат', directors: [401] });

  const before = await getRecommendations(user._id, { limit: 10 });
  await Film.updateMany(
    {},
    { $set: { likesCount: 999999, 'stats.averageCombined': 100, 'stats.averageVibe': 10 } }
  );
  const after = await getRecommendations(user._id, { limit: 10 });

  const beforeItem = before.items.find((item) => item.filmId === String(candidate._id));
  const afterItem = after.items.find((item) => item.filmId === String(candidate._id));
  assert.ok(beforeItem && afterItem);
  assert.equal(afterItem.score, beforeItem.score);
  assert.deepEqual(
    after.items.map((item) => item.filmId),
    before.items.map((item) => item.filmId)
  );
});

test('canonicalTech проходит регрессию и допускает известный дрейф', async () => {
  const user = await createUser();
  const filmA = await createFilm({ title: 'Тех A', directors: [501] });
  const filmB = await createFilm({ title: 'Тех B', directors: [502] });
  const filmC = await createFilm({ title: 'Тех C', directors: [503] });

  await createFullRating(user._id, filmA, 8, 8);
  await createFullRating(user._id, filmB, 7, 6, { scenario: 30, characters: 25, visual: 20, sound: 15, style: 10 }, 0.5);
  await createFullRating(user._id, filmC, 6, 5, { scenario: 30, characters: 25, visual: 20, sound: 15, style: 10 }, 5);

  const ratings = await Rating.find({}).lean();
  const report = checkTechnicalRegression(ratings);

  assert.equal(report.total, 3);
  assert.equal(report.exact, 1);
  assert.equal(report.drifted, 1);
  assert.equal(report.outsideTolerance, 1);
  assert.equal(report.failures.length, 1);
});

test('пересчёт каталога укладывается в бюджет', async () => {
  const user = await createUser();
  const rated = [];
  for (let i = 0; i < 20; i += 1) {
    const film = await createFilm({ title: `Оценённый ${i}`, directors: [600 + i] });
    rated.push(film);
    await createVibeRating(user._id, film, 5 + (i % 5));
  }
  for (let i = 0; i < 300; i += 1) {
    await createFilm({ title: `Каталог ${i}`, directors: [700 + (i % 60)], actors: [800 + (i % 40)] });
  }

  const { loadUserContext } = require('../src/services/recommendations/data');
  const context = await loadUserContext(user._id);
  const startedAt = Date.now();
  const engine = buildEngine(context);
  const scored = scoreAll(engine, { skipExplain: true });
  const duration = Date.now() - startedAt;

  assert.equal(scored.length, context.candidates.length);
  assert.ok(duration < 2000, `пересчёт занял ${duration} мс`);
});

test('«не моё» скрывает фильм и штрафует похожие, undo возвращает', async () => {
  const user = await createUser();
  const rated = await createFilm({ title: 'Оценённый', directors: [901] });
  await createVibeRating(user._id, rated, 9);

  const similar = await createFilm({ title: 'Похожий скрытый', directors: [902] });
  const twin = await createFilm({ title: 'Двойник', directors: [902] });
  const other = await createFilm({ title: 'Другой', directors: [903] });

  const before = await getRecommendations(user._id, { limit: 10 });
  const twinBefore = before.items.find((item) => item.filmId === String(twin._id));

  const feedback = await saveFeedback(user._id, similar._id, 'not_my_taste');
  assert.equal(feedback.action, 'not_my_taste');

  const after = await getRecommendations(user._id, { limit: 10 });
  assert.ok(!after.items.some((item) => item.filmId === String(similar._id)), 'скрытый фильм не должен возвращаться');
  const twinAfter = after.items.find((item) => item.filmId === String(twin._id));
  assert.ok(twinAfter.score < twinBefore.score, 'похожий фильм должен получить ограниченный штраф');
  assert.ok(twinAfter.score > (after.items.find((item) => item.filmId === String(other._id)) || {}).score - 5, 'штраф не должен быть вечным баном');

  const listed = await listFeedback(user._id);
  assert.equal(listed.length, 1);

  await undoFeedback(user._id, similar._id);
  const restored = await getRecommendations(user._id, { limit: 10 });
  assert.ok(restored.items.some((item) => item.filmId === String(similar._id)), 'undo должен вернуть фильм');
});

test('explain отдаёт вклады и честно говорит о нехватке данных', async () => {
  const user = await createUser();
  const rated = await createFilm({ title: 'Единственная оценка', directors: [951] });
  await createVibeRating(user._id, rated, 8);

  const candidate = await createFilm({ title: 'Никак не связан', directors: [952], genres: ['вестерн'] });
  const detail = await explainRecommendation(user._id, candidate._id);

  assert.ok(detail);
  assert.equal(detail.prediction.hasEvidence, false);
  assert.match(detail.explanation, /Мало данных/);
  assert.deepEqual(detail.anchors, []);
});

/**
 * Создаёт фильм с явными detailLevel, tmdb-метриками и stats для проверки пула.
 * @param {object} params
 * @returns {Promise<any>}
 */
async function createPoolFilm({
  title,
  detailLevel = 'lite',
  tmdbPopularity = 0,
  tmdbVoteCount = 0,
  votesCount = 0,
  vibesCount = 0,
  description = 'описание не должно попасть в пул',
  credits = [],
}) {
  tmdbSeq += 1;
  return Film.create({
    tmdbId: tmdbSeq,
    title,
    year: 2000,
    genres: ['драма'],
    description,
    detailLevel,
    tmdbPopularity,
    tmdbVoteCount,
    credits,
    stats: { votesCount, vibesCount },
  });
}

test('пул кандидатов ограничен и ставит full выше lite явным запросом, а не порядком enum', async () => {
  const { loadCandidates } = require('../src/services/recommendations/data');
  assert.ok('full' < 'lite', 'порядок строк совпадает случайно; тест фиксирует, что логика на него не опирается');
  const originalPoolSize = config.candidates.poolSize;
  config.candidates.poolSize = 3;
  const directorCredit = [{ tmdbPersonId: 1, name: 'Режиссёр', creditType: 'crew', job: 'Director', order: 0 }];
  try {
    const fullLow = await createPoolFilm({ title: 'Full low', detailLevel: 'full', tmdbPopularity: 1, votesCount: 1, credits: directorCredit });
    const fullHigh = await createPoolFilm({ title: 'Full high', detailLevel: 'full', tmdbPopularity: 50, votesCount: 1, credits: directorCredit });
    const fullMid = await createPoolFilm({ title: 'Full mid', detailLevel: 'full', tmdbPopularity: 20, votesCount: 1, credits: directorCredit });
    for (let index = 0; index < 4; index += 1) {
      await createPoolFilm({ title: `Lite ${index}`, detailLevel: 'lite', tmdbPopularity: 90 + index, votesCount: 5 });
    }

    const pool = await loadCandidates([]);

    assert.equal(pool.length, 3);
    assert.deepEqual(pool.map((film) => String(film._id)), [
      String(fullHigh._id),
      String(fullMid._id),
      String(fullLow._id),
    ]);
    assert.equal(pool.some((film) => 'description' in film), false, 'пул не тянет description');
    assert.ok(pool.every((film) => film.credits.length > 0 && film.credits[0].tmdbPersonId === 1));
  } finally {
    config.candidates.poolSize = originalPoolSize;
  }
});

test('пул кандидатов: preferFull=false сортирует по popularity/голосам, lite с TMDB-голосами приоритетнее', async () => {
  const { loadCandidates } = require('../src/services/recommendations/data');
  const originalPoolSize = config.candidates.poolSize;
  const originalPreferFull = config.candidates.preferFull;
  try {
    const popular = await createPoolFilm({ title: 'Popular', detailLevel: 'lite', tmdbPopularity: 90, votesCount: 2 });
    const manyVotes = await createPoolFilm({ title: 'Votes', detailLevel: 'lite', tmdbPopularity: 10, votesCount: 50 });
    config.candidates.poolSize = 2;
    config.candidates.preferFull = false;
    const flat = await loadCandidates([]);
    assert.deepEqual(flat.map((film) => String(film._id)), [String(popular._id), String(manyVotes._id)]);

    // Без full и с preferFull=true: lite с TMDB-голосами или голосами сайта идёт раньше,
    // даже если по tmdbPopularity он ниже. Фильм без доказательств — только fallback.
    config.candidates.preferFull = true;
    await Film.deleteMany({});
    const tmdbEvidence = await createPoolFilm({ title: 'TMDB', detailLevel: 'lite', tmdbPopularity: 1, tmdbVoteCount: 50 });
    const siteEvidence = await createPoolFilm({ title: 'Site', detailLevel: 'lite', tmdbPopularity: 2, votesCount: 1 });
    const noEvidence = await createPoolFilm({ title: 'Empty', detailLevel: 'lite', tmdbPopularity: 99 });
    config.candidates.poolSize = 2;
    const preferred = await loadCandidates([]);
    assert.deepEqual(
      new Set(preferred.map((film) => String(film._id))),
      new Set([String(tmdbEvidence._id), String(siteEvidence._id)])
    );
    config.candidates.poolSize = 3;
    const all = await loadCandidates([]);
    assert.ok(all.some((film) => String(film._id) === String(noEvidence._id)), 'fallback добирает lite без свидетельств');
  } finally {
    config.candidates.poolSize = originalPoolSize;
    config.candidates.preferFull = originalPreferFull;
  }
});

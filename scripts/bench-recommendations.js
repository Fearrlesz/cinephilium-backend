/**
 * Замер p95 для рекомендательных эндпоинтов.
 *
 * Не входит в `npm test`: это измерительный инструмент, а не проверка. Запуск:
 *   node scripts/bench-recommendations.js
 *
 * Скрипт поднимает mongodb-memory-server, заливает синтетический каталог
 * (фильмы с жанрами, режиссёрами, актёрами и голосами) и меряет:
 *   GET /api/films/:id/similar   — холодный (пул фильма ещё не считали) и тёплый;
 *   GET /api/recommendations     — холодный и тёплый;
 *   GET /api/recommendations/guest;
 *   GET /api/recommendations/profile-summary.
 *
 * «Холодный» здесь — первый запрос за конкретный фильм/пользователя после
 * сброса кэшей: так честно видно стоимость построения пула и гидратации.
 */
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/placeholder';
process.env.JWT_ACCESS_SECRET = 'bench-access';
process.env.JWT_REFRESH_SECRET = 'bench-refresh';
process.env.TMDB_API_KEY = 'bench-tmdb';
process.env.ADMIN_SECRET_KEY = 'bench-admin';
process.env.CORS_ORIGIN = 'https://bench.ru';
process.env.COOKIE_DOMAIN = 'localhost';
process.env.COOKIE_SECURE = 'false';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const FILMS = 240;
const USER_RATINGS = 25;
const WARM_RUNS = 40;

const GENRES = ['драма', 'комедия', 'триллер', 'фантастика', 'ужасы', 'детектив', 'мелодрама', 'анимация'];
const DECADES = [1960, 1970, 1980, 1990, 2000, 2010, 2020];

function pick(list, index, shift = 0) {
  return list[(index + shift) % list.length];
}

function percentile(values, ratio) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.min(Math.ceil(ratio * sorted.length) - 1, sorted.length - 1);
  return sorted[Math.max(position, 0)];
}

function summarize(name, values) {
  return {
    name,
    runs: values.length,
    p50: Number(percentile(values, 0.5).toFixed(1)),
    p95: Number(percentile(values, 0.95).toFixed(1)),
    max: Number(Math.max(...values).toFixed(1)),
  };
}

async function timeOnce(fn) {
  const started = performance.now();
  await fn();
  return performance.now() - started;
}

async function main() {
  const dbPath = path.join(process.cwd(), '.mongo-test', `bench-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dbPath, { recursive: true });

  const mongod = await MongoMemoryServer.create({ instance: { dbPath, launchTimeout: 180000 } });
  process.env.MONGODB_URI = mongod.getUri('cinephilium-test-bench');
  await mongoose.connect(process.env.MONGODB_URI);

  const app = require('../src/app');
  const User = require('../src/models/User');
  const Film = require('../src/models/Film');
  const Rating = require('../src/models/Rating');
  const { resetRecommendationCaches, invalidateRecommendationCaches } = require('../src/services/recommendations/cache');

  await Promise.all([User.init(), Film.init(), Rating.init()]);
  await Promise.all([User.deleteMany({}), Film.deleteMany({}), Rating.deleteMany({})]);

  const user = await User.create({
    email: 'bench@example.com',
    password: await bcrypt.hash('password123', 4),
    nickname: 'bench',
  });
  const token = jwt.sign(
    { userId: String(user._id), type: 'access' },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: '1h', algorithm: 'HS256' }
  );

  const films = await Film.insertMany(
    Array.from({ length: FILMS }).map((_, index) => {
      const year = pick(DECADES, index, index % 3) + (index % 10);
      const directorId = 1000 + (index % 40);
      const actorIds = [2000 + (index % 60), 3000 + ((index + 7) % 60)];
      return {
        tmdbId: 700000 + index,
        title: `Бенч-фильм ${index}`,
        year,
        genres: [pick(GENRES, index), pick(GENRES, index, 3)],
        director: `Режиссёр ${directorId}`,
        actors: actorIds.map((id) => `Актёр ${id}`),
        credits: [
          { tmdbPersonId: directorId, name: `Режиссёр ${directorId}`, creditType: 'crew', job: 'Director', order: 0 },
          ...actorIds.map((id, order) => ({
            tmdbPersonId: id,
            name: `Актёр ${id}`,
            creditType: 'cast',
            job: null,
            order: order + 1,
          })),
        ],
        stats: {
          votesCount: 5 + (index % 40),
          vibesCount: 2 + (index % 15),
          fullCount: 1 + (index % 10),
          averageVibe: 5 + (index % 5),
          averageTechnical: 5.5 + (index % 4),
          averageCombined: 5.2 + (index % 5),
        },
        likesCount: index % 12,
      };
    })
  );

  for (let index = 0; index < USER_RATINGS; index += 1) {
    await Rating.create({
      userId: user._id,
      filmId: films[index]._id,
      vibe: 6 + (index % 4),
      completeness: 'vibe',
      combinedScore: 6 + (index % 4),
      technicalScore: 6 + (index % 4),
    });
  }

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let ip = 1;
  const call = async (endpoint, { auth = false } = {}) => {
    const response = await fetch(baseUrl + endpoint, {
      headers: {
        'x-forwarded-for': `203.0.113.${(ip++ % 250) + 1}`,
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!response.ok && response.status !== 200) {
      const text = await response.text();
      throw new Error(`${endpoint} → ${response.status}: ${text.slice(0, 160)}`);
    }
    return response.json();
  };

  const targetId = String(films[5]._id);
  const results = [];

  // Холодный /similar: сбрасываем и кэши, и снимок каталога.
  resetRecommendationCaches();
  results.push(summarize('similar (cold)', [await timeOnce(() => call(`/api/films/${targetId}/similar?limit=12`))]));

  const warmSimilar = [];
  for (const film of films.slice(10, 10 + WARM_RUNS)) {
    warmSimilar.push(await timeOnce(() => call(`/api/films/${film._id}/similar?limit=12`)));
  }
  results.push(summarize('similar (warm)', warmSimilar));

  // Персональные рекомендации: холодный расчёт после инвалидации.
  invalidateRecommendationCaches({ userId: String(user._id) });
  results.push(summarize('recommendations (cold)', [await timeOnce(() => call('/api/recommendations?limit=8', { auth: true }))]));

  const warmRecommendations = [];
  for (let index = 0; index < WARM_RUNS; index += 1) {
    // Кэш сервиса общий на пользователя, поэтому «тёплые» вызовы меряют уже
    // посчитанную выдачу.
    warmRecommendations.push(await timeOnce(() => call('/api/recommendations?limit=8', { auth: true })));
  }
  results.push(summarize('recommendations (warm)', warmRecommendations));

  const guest = [];
  for (let index = 0; index < 10; index += 1) {
    guest.push(await timeOnce(() => call('/api/recommendations/guest?limit=12')));
  }
  results.push(summarize('guest (warm)', guest));

  const profile = [];
  for (let index = 0; index < 10; index += 1) {
    profile.push(await timeOnce(() => call('/api/recommendations/profile-summary', { auth: true })));
  }
  results.push(summarize('profile-summary (warm)', profile));

  console.log(`\nКаталог: ${FILMS} фильмов, у пользователя ${USER_RATINGS} оценок.\n`);
  console.log('Эндпоинт                   прогонов   p50, мс   p95, мс   max, мс');
  for (const row of results) {
    console.log(
      `${row.name.padEnd(26)} ${String(row.runs).padStart(8)} ${String(row.p50).padStart(9)} ${String(row.p95).padStart(9)} ${String(row.max).padStart(9)}`
    );
  }

  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  try { await mongod.stop(); } catch { /* ignore */ }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

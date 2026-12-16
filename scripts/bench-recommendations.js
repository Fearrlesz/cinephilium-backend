/**
 * Замер p95 для рекомендательных эндпоинтов.
 *
 * Не входит в `npm test`: это измерительный инструмент, а не проверка. Запуск:
 *   node scripts/bench-recommendations.js
 *   node scripts/bench-recommendations.js --films=5000 --lite-share=0.9
 *
 * Флаги:
 *   --films=N        размер синтетического каталога (по умолчанию 240);
 *   --lite-share=X   доля «lite»-фильмов 0..1: без credits/media и с коротким
 *                    описанием. Остальные — full: credits + media.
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
 *
 * DECISION: на каталоге >= 10k печатаем RSS после прогрева и после каждого
 * сценария. p95 сам по себе не показывает, что процесс уже упёрся в память:
 * на Layero Free весь Node живёт в 256 МБ, и OOM приходит раньше, чем растёт
 * latency. Для 240 фильмов лишние строки не нужны, поэтому старый вывод
 * остаётся байт-в-байт.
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

const DEFAULT_FILMS = 240;
const DEFAULT_LITE_SHARE = 0;
const USER_RATINGS = 25;
const WARM_RUNS = 40;

const GENRES = ['драма', 'комедия', 'триллер', 'фантастика', 'ужасы', 'детектив', 'мелодрама', 'анимация'];
const DECADES = [1960, 1970, 1980, 1990, 2000, 2010, 2020];

function parseArgs(argv) {
  const args = { films: DEFAULT_FILMS, liteShare: DEFAULT_LITE_SHARE };

  for (const raw of argv.slice(2)) {
    const [name, value] = raw.split('=');
    if (name === '--films') {
      const films = Number.parseInt(value, 10);
      if (!Number.isInteger(films) || films < 1) {
        throw new Error(`--films должен быть целым >= 1, получено: ${value}`);
      }
      args.films = films;
    } else if (name === '--lite-share') {
      const liteShare = Number.parseFloat(value);
      if (!Number.isFinite(liteShare) || liteShare < 0 || liteShare > 1) {
        throw new Error(`--lite-share должен быть числом 0..1, получено: ${value}`);
      }
      args.liteShare = liteShare;
    }
  }

  return args;
}

const ARGS = parseArgs(process.argv);
const FILMS = ARGS.films;
const LITE_SHARE = ARGS.liteShare;
const REPORT_MEMORY = FILMS >= 10000;

function pick(list, index, shift = 0) {
  return list[(index + shift) % list.length];
}

function percentile(values, ratio) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.min(Math.ceil(ratio * sorted.length) - 1, sorted.length - 1);
  return sorted[Math.max(position, 0)];
}

function summarize(name, values, rss = null) {
  return {
    name,
    runs: values.length,
    p50: Number(percentile(values, 0.5).toFixed(1)),
    p95: Number(percentile(values, 0.95).toFixed(1)),
    max: Number(Math.max(...values).toFixed(1)),
    ...(rss === null ? {} : { rss }),
  };
}

async function timeOnce(fn) {
  const started = performance.now();
  await fn();
  return performance.now() - started;
}

function rssMb() {
  return Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
}

function plainDocument(doc) {
  return typeof doc?.toObject === 'function' ? doc.toObject() : doc;
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function averageBytes(values) {
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

// DECISION: размеры документов считаем по фактически вставленным документам,
// а не по схеме. default-поля, _id, __v и текущие длины строк входят в JSON —
// иначе экстраполяция на 50k занижает место в Atlas. lite+люди — это тот же
// lite-документ с credits из full: так видно отдельную цену людей без media.
function measureDocumentSizes(films, liteFlags) {
  const liteDocs = films.filter((_, index) => liteFlags[index]);
  const fullDocs = films.filter((_, index) => !liteFlags[index]);
  if (liteDocs.length === 0 || fullDocs.length === 0) return null;

  const sampleSize = 200;
  const liteSample = liteDocs.slice(0, sampleSize);
  const fullSample = fullDocs.slice(0, sampleSize);
  const peopleSample = liteSample.map((doc, index) => ({
    ...plainDocument(doc),
    credits: plainDocument(fullSample[index % fullSample.length]).credits,
  }));

  return {
    lite: averageBytes(liteSample.map(doc => jsonBytes(plainDocument(doc)))),
    litePeople: averageBytes(peopleSample.map(jsonBytes)),
    full: averageBytes(fullSample.map(doc => jsonBytes(plainDocument(doc)))),
    liteCount: liteDocs.length,
    fullCount: fullDocs.length,
    sampleSize,
  };
}

function longDescription(index) {
  return `Фильм ${index}: история о выборе, памяти и цене ошибки. `.repeat(8).trim();
}

function shortDescription(index) {
  return `Короткое описание фильма ${index}.`;
}

function buildMedia(index) {
  return {
    backdrops: Array.from({ length: 5 }, (_, position) => ({
      filePath: `/bench-${index}-${position}.jpg`,
      width: 1920,
      height: 1080,
      lang: position === 0 ? 'ru' : 'en',
    })),
    videos: [{
      key: `bench-${index}`,
      name: 'Официальный трейлер',
      site: 'YouTube',
      type: 'Trailer',
      official: true,
      lang: 'ru',
      publishedAt: new Date('2020-01-01T00:00:00.000Z'),
    }],
  };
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

  const liteCount = Math.round(FILMS * LITE_SHARE);
  const liteFlags = Array.from({ length: FILMS }, (_, index) => index < liteCount);
  const makePayload = (index) => {
    const year = pick(DECADES, index, index % 3) + (index % 10);
    const directorId = 1000 + (index % 40);
    const actorIds = [2000 + (index % 60), 3000 + ((index + 7) % 60)];
    const lite = liteFlags[index];
    return {
      tmdbId: 700000 + index,
      title: `Бенч-фильм ${index}`,
      year,
      genres: [pick(GENRES, index), pick(GENRES, index, 3)],
      director: `Режиссёр ${directorId}`,
      actors: actorIds.map((id) => `Актёр ${id}`),
      description: lite ? shortDescription(index) : longDescription(index),
      // DECISION: lite имитирует будущий уровень без credits/media: у него
      // остаются только дешёвые строки director/actors, по которым
      // рекомендации умеют падать назад. Full — текущий документ с credits и
      // media, чтобы разница в размере была измеримой, а не гипотетической.
      credits: lite ? [] : [
        { tmdbPersonId: directorId, name: `Режиссёр ${directorId}`, creditType: 'crew', job: 'Director', order: 0 },
        ...actorIds.map((id, order) => ({
          tmdbPersonId: id,
          name: `Актёр ${id}`,
          creditType: 'cast',
          job: null,
          order: order + 1,
        })),
      ],
      media: lite ? { backdrops: [], videos: [] } : buildMedia(index),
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
  };

  if (REPORT_MEMORY) {
    console.log(`Готовлю ${FILMS} фильмов (lite ${liteCount}, full ${FILMS - liteCount})...`);
  }

  // DECISION: заливаем чанками, а не одним insertMany на 50k. Один bulk на
  // 50k держит mongod занятым дольше heartbeat-таймаута драйвера, и бенч
  // падает на заливке, так и не дойдя до измеряемых эндпоинтов. Чанк в 1000
  // всё ещё один write, но не превращает подготовку данных в «проверку OOM».
  const INSERT_CHUNK = 1000;
  const films = [];
  for (let start = 0; start < FILMS; start += INSERT_CHUNK) {
    const size = Math.min(INSERT_CHUNK, FILMS - start);
    const chunk = Array.from({ length: size }, (_, offset) => makePayload(start + offset));
    const inserted = await Film.insertMany(chunk);
    films.push(...inserted);
    if (REPORT_MEMORY) {
      console.log(`Залито ${films.length}/${FILMS}, RSS ${rssMb()} МБ`);
    }
  }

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

  const documentSizes = measureDocumentSizes(films, liteFlags);
  if (REPORT_MEMORY) {
    console.log(`RSS после прогрева: ${rssMb()} МБ`);
  }

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const memory = () => (REPORT_MEMORY ? rssMb() : null);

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
  results.push(summarize('similar (cold)', [await timeOnce(() => call(`/api/films/${targetId}/similar?limit=12`))], memory()));

  const warmSimilar = [];
  for (const film of films.slice(10, 10 + WARM_RUNS)) {
    warmSimilar.push(await timeOnce(() => call(`/api/films/${film._id}/similar?limit=12`)));
  }
  results.push(summarize('similar (warm)', warmSimilar, memory()));

  // Персональные рекомендации: холодный расчёт после инвалидации.
  invalidateRecommendationCaches({ userId: String(user._id) });
  results.push(summarize('recommendations (cold)', [await timeOnce(() => call('/api/recommendations?limit=8', { auth: true }))], memory()));

  const warmRecommendations = [];
  for (let index = 0; index < WARM_RUNS; index += 1) {
    // Кэш сервиса общий на пользователя, поэтому «тёплые» вызовы меряют уже
    // посчитанную выдачу.
    warmRecommendations.push(await timeOnce(() => call('/api/recommendations?limit=8', { auth: true })));
  }
  results.push(summarize('recommendations (warm)', warmRecommendations, memory()));

  const guest = [];
  for (let index = 0; index < 10; index += 1) {
    guest.push(await timeOnce(() => call('/api/recommendations/guest?limit=12')));
  }
  results.push(summarize('guest (warm)', guest, memory()));

  const profile = [];
  for (let index = 0; index < 10; index += 1) {
    profile.push(await timeOnce(() => call('/api/recommendations/profile-summary', { auth: true })));
  }
  results.push(summarize('profile-summary (warm)', profile, memory()));

  const catalogLine = LITE_SHARE > 0
    ? `Каталог: ${FILMS} фильмов (lite ${Math.round(LITE_SHARE * 100)}%), у пользователя ${USER_RATINGS} оценок.`
    : `Каталог: ${FILMS} фильмов, у пользователя ${USER_RATINGS} оценок.`;
  console.log(`\n${catalogLine}\n`);
  console.log(`Эндпоинт                   прогонов   p50, мс   p95, мс   max, мс${REPORT_MEMORY ? '   RSS, МБ' : ''}`);
  for (const row of results) {
    console.log(
      `${row.name.padEnd(26)} ${String(row.runs).padStart(8)} ${String(row.p50).padStart(9)} ${String(row.p95).padStart(9)} ${String(row.max).padStart(9)}${REPORT_MEMORY ? ` ${String(row.rss).padStart(9)}` : ''}`
    );
  }

  if (documentSizes) {
    console.log(`\nРазмер документа Film (JSON, байт; среднее по ${documentSizes.sampleSize} документам каждого вида):`);
    console.log('Вид                        lite-док.   lite+люди        full');
    console.log(
      `Размер, байт:               ${String(documentSizes.lite).padStart(9)} ${String(documentSizes.litePeople).padStart(11)} ${String(documentSizes.full).padStart(11)}`
    );
  }

  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  try { await mongod.stop(); } catch { /* ignore */ }
  try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
}

main().catch((error) => {
  // Не печатаем весь error: у MongoBulkWriteError внутри лежит operation с
  // десятками тысяч документов, и терминал превращается в мегабайты шума.
  console.error(error?.stack || error?.message || String(error));
  process.exitCode = 1;
});

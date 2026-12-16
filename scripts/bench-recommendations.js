/**
 * Замер p95 и памяти для рекомендательных эндпоинтов.
 *
 * Не входит в `npm test`: это измерительный инструмент, а не проверка. Запуск:
 *   node --expose-gc scripts/bench-recommendations.js
 *   node --expose-gc scripts/bench-recommendations.js --films=5000 --lite-share=0.9
 *   node --expose-gc scripts/bench-recommendations.js --films=50000 --lite-share=0.9 --memory-limit=256
 *
 * Флаги:
 *   --films=N        размер синтетического каталога (по умолчанию 240);
 *   --lite-share=X   доля «lite»-фильмов 0..1: без credits/media и с коротким
 *                    описанием. Остальные — full: credits + media;
 *   --memory-limit=MB перезапустить скрипт в дочернем процессе с ограничением
 *                    heap V8 (--max-old-space-size=MB) и назвать сценарий падения.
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
 * DECISION: фикстура живёт только до заливки. Массив Mongoose-документов на
 * весь каталог в одном процессе с HTTP-сервером измерял бы саму фикстуру, а не
 * движок рекомендаций: после заливки остаются только нужные сценариям _id и
 * небольшие выборки документов для замера размеров, ссылки обнуляются и
 * вызывается global.gc(). Без --expose-gc число «после GC» честным не считается
 * и явно помечается предупреждением.
 *
 * DECISION: --memory-limit=MB перезапускает скрипт в дочернем процессе с
 * --max-old-space-size=MB и сообщает сценарий, на котором процесс умер. RSS —
 * это не лимит heap: на вопрос «пролезет ли в 256 МБ» отвечает только этот
 * прогон, а не строка RSS.
 *
 * DECISION: на каталоге >= 10k печатаем прогресс заливки и RSS после прогрева.
 * Для 240 фильмов лишние строки не нужны, но итоговый блок памяти и размеров
 * документов печатается всегда: он не зависит от размера каталога.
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
const { fork } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const DEFAULT_FILMS = 240;
const DEFAULT_LITE_SHARE = 0;
const USER_RATINGS = 25;
const WARM_RUNS = 40;
const MB = 1024 * 1024;

const GENRES = ['драма', 'комедия', 'триллер', 'фантастика', 'ужасы', 'детектив', 'мелодрама', 'анимация'];
const DECADES = [1960, 1970, 1980, 1990, 2000, 2010, 2020];

function parseArgs(argv) {
  const args = { films: DEFAULT_FILMS, liteShare: DEFAULT_LITE_SHARE, memoryLimitMb: null };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    const name = eq === -1 ? raw : raw.slice(0, eq);
    let value = eq === -1 ? undefined : raw.slice(eq + 1);

    if (value === undefined && ['--films', '--lite-share', '--memory-limit'].includes(name)) {
      value = argv[index + 1] ?? '';
      index += 1;
    }

    if (name === '--films') {
      const films = Number.parseInt(value, 10);
      if (!Number.isFinite(films) || !Number.isInteger(films) || films < 1) {
        throw new Error(`--films должен быть целым >= 1, получено: ${value || '<пусто>'}`);
      }
      args.films = films;
    } else if (name === '--lite-share') {
      const liteShare = Number.parseFloat(value);
      if (!Number.isFinite(liteShare) || liteShare < 0 || liteShare > 1) {
        throw new Error(`--lite-share должен быть числом 0..1, получено: ${value || '<пусто>'}`);
      }
      args.liteShare = liteShare;
    } else if (name === '--memory-limit') {
      const memoryLimitMb = Number(value);
      if (value === '' || !Number.isInteger(memoryLimitMb) || memoryLimitMb <= 0) {
        throw new Error(`--memory-limit ожидает целое число МБ, получено: ${value || '<пусто>'}`);
      }
      args.memoryLimitMb = memoryLimitMb;
    }
  }

  return args;
}

const ARGS = parseArgs(process.argv.slice(2));
const FILMS = ARGS.films;
const LITE_SHARE = ARGS.liteShare;
const MEMORY_LIMIT_MB = ARGS.memoryLimitMb;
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
    rss: rss === null ? null : Number(rss.toFixed(1)),
  };
}

function rssMb() {
  return Number((process.memoryUsage().rss / MB).toFixed(1));
}

function formatMb(value) {
  return `${value.toFixed(1)} МБ`;
}

function collectGarbage() {
  if (typeof global.gc !== 'function') return false;
  // Двух проходов обычно достаточно, чтобы освободить старые объекты после
  // обнуления ссылок на фикстуру; цена — пауза, но замер и так не про p99.
  global.gc();
  global.gc();
  return true;
}

function childArgsWithoutMemoryLimit(argv) {
  const result = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith('--memory-limit=')) continue;
    if (arg === '--memory-limit') {
      index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

function runWithMemoryLimit(memoryLimitMb) {
  return new Promise((resolve) => {
    // Дочерний процесс получает тот же скрипт без --memory-limit, иначе он
    // бесконечно перезапускал бы сам себя. --expose-gc нужен ему и для замера:
    // без него скрипт обязан предупредить, а не молча выдать нечестное число.
    const child = fork(__filename, childArgsWithoutMemoryLimit(process.argv.slice(2)), {
      execArgv: ['--expose-gc', `--max-old-space-size=${memoryLimitMb}`],
      env: { ...process.env, BENCH_MEMORY_LIMIT_CHILD: '1' },
      stdio: ['inherit', 'pipe', 'pipe', 'ipc'],
    });

    let currentScenario = 'старт процесса / заливка фикстуры';
    let stderrTail = '';
    let settled = false;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error) {
        console.error(`[memory-limit=${memoryLimitMb} МБ] ошибка дочернего процесса: ${error.message}`);
        process.exitCode = 1;
      }
      resolve();
    };

    child.stdout.on('data', (chunk) => process.stdout.write(chunk));
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrTail = `${stderrTail}${text}`.slice(-4000);
      process.stderr.write(chunk);
    });

    child.on('message', (message) => {
      if (message && message.type === 'scenario') {
        currentScenario = message.name;
      }
    });

    child.on('error', finish);
    // DECISION: именно close, а не exit: exit может прийти раньше последнего
    // IPC-сообщения о сценарии, и тогда при OOM был бы назван предыдущий этап.
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0 && !signal) {
        console.log(`\n[memory-limit=${memoryLimitMb} МБ] процесс прошёл все сценарии.`);
        finish();
        return;
      }
      const reason = signal ? `сигнал ${signal}` : `код ${code}`;
      const oom = /heap out of memory|allocation failed|fatal error/i.test(stderrTail);
      console.log(
        `\n[memory-limit=${memoryLimitMb} МБ] процесс умер (${reason}) на сценарии: ${currentScenario}${oom ? ' — похоже на V8 heap out of memory' : ''}`
      );
      process.exitCode = 1;
      finish();
    });
  });
}

function buildFixtureFilm(index) {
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
    detailLevel: 'full',
    enrichedAt: new Date('2020-01-01T00:00:00.000Z'),
    tmdbPopularity: index % 100,
    tmdbVoteAverage: 5 + (index % 40) / 10,
    tmdbVoteCount: index % 500,
  };
}

// DECISION: размеры документов меряются через BSON, а не JSON.stringify:
// Mongo хранит именно BSON, и разница в байтах важна для оценки каталога.
// Фикстурный full — нижняя граница: в нём 3 кредита без originalName/character/
// profilePath, нет backdrops/описания/студий. worst-case full собирается
// программно из 30 cast + 8 crew и 10 backdrops и меряется тем же способом.
function buildWorstCaseFullFilm() {
  const crewJobs = [
    'Director', 'Writer', 'Producer', 'Original Music Composer',
    'Editor', 'Director of Photography', 'Production Design', 'Costume Design',
  ];
  const cast = Array.from({ length: 30 }, (_, index) => ({
    tmdbPersonId: 500000 + index,
    name: `Актёр ${index}`,
    originalName: `Original Actor ${index}`,
    character: `Персонаж ${index}`,
    job: null,
    department: 'Acting',
    order: index,
    profilePath: `/profile/cast-${index}.jpg`,
    creditType: 'cast',
  }));
  const crew = Array.from({ length: 8 }, (_, index) => ({
    tmdbPersonId: 600000 + index,
    name: `Член команды ${index}`,
    originalName: `Original Crew ${index}`,
    character: `Персона ${index}`,
    job: crewJobs[index],
    department: index === 0 ? 'Directing' : 'Production',
    order: index,
    profilePath: `/profile/crew-${index}.jpg`,
    creditType: 'crew',
  }));
  const backdrops = Array.from({ length: 10 }, (_, index) => ({
    filePath: `/worst-backdrop-${index}.jpg`,
    width: 3840,
    height: 2160,
    lang: index % 2 === 0 ? 'ru' : 'en',
  }));
  const description = 'Описание фильма для замера худшего размера документа. '.repeat(40).slice(0, 1000);

  return {
    ...buildFixtureFilm(0),
    description,
    originalTitle: 'Worst Case Full Film',
    originalLanguage: 'en',
    tagline: 'Худший случай документа Film',
    releaseDate: new Date('2020-05-01T00:00:00.000Z'),
    runtime: 180,
    posterPath: '/worst-poster.jpg',
    posterColor: '#123456',
    trailer: 'https://youtube.example/watch?v=worst',
    director: crew[0].name,
    actors: cast.map((person) => person.name),
    credits: [...crew, ...cast],
    studios: [0, 1, 2].map((index) => ({
      tmdbId: 800000 + index,
      name: `Студия ${index}`,
      logoPath: `/studio-${index}.png`,
      country: 'US',
    })),
    media: {
      backdrops,
      videos: [],
    },
    manualFields: [],
  };
}

function measureFilmBytes(Film, data) {
  const doc = data instanceof Film ? data : new Film(data);
  const plain = doc.toObject();
  // DECISION: insertMany дополнительно пишет денормализованные titleLower/
  // originalTitleLower и __v; добавляем их к toObject(), иначе BSON ниже
  // реально сохраняемого документа (особенно заметно на длинных названиях).
  if (plain.titleLower === undefined && typeof plain.title === 'string') {
    plain.titleLower = plain.title.toLowerCase();
  }
  if (plain.originalTitleLower === undefined && typeof plain.originalTitle === 'string') {
    plain.originalTitleLower = plain.originalTitle.toLowerCase();
  }
  if (plain.__v === undefined) plain.__v = 0;
  return mongoose.mongo.BSON.serialize(plain).length;
}

function documentSizeRows(Film) {
  const base = buildFixtureFilm(0);
  const lite = {
    tmdbId: base.tmdbId,
    title: base.title,
    year: base.year,
    genres: base.genres,
    likesCount: base.likesCount,
  };
  const litePeople = {
    ...lite,
    director: base.director,
    actors: base.actors,
    credits: base.credits,
  };
  return [
    { name: 'lite', bytes: measureFilmBytes(Film, lite) },
    { name: 'lite+люди', bytes: measureFilmBytes(Film, litePeople) },
    { name: 'full (фикстура)', bytes: measureFilmBytes(Film, base) },
    { name: 'worst-case full', bytes: measureFilmBytes(Film, buildWorstCaseFullFilm()) },
  ];
}

async function timeOnce(fn) {
  const started = performance.now();
  await fn();
  return performance.now() - started;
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
// Для 50k храним только первые 200 lite и 200 full, чтобы замер не держал
// весь каталог Mongoose-документов в памяти.
function measureDocumentSizes(liteDocs, fullDocs) {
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
  if (MEMORY_LIMIT_MB && process.env.BENCH_MEMORY_LIMIT_CHILD !== '1') {
    await runWithMemoryLimit(MEMORY_LIMIT_MB);
    return;
  }

  // Родительский процесс в режиме --memory-limit не поднимает БД и не держит
  // фикстуру: всю работу делает дочерний процесс с ограниченным heap.
  const reportScenario = typeof process.send === 'function'
    ? (name) => new Promise((resolve) => {
        try {
          process.send({ type: 'scenario', name }, () => resolve());
        } catch {
          resolve();
        }
      })
    : async () => {};

  await reportScenario('старт процесса / заливка фикстуры');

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
  const isLite = (index) => index < liteCount;
  // DECISION: документ фикстуры собирается сразу plain-объектом и пишется
  // Film.collection.insertMany, а не Model.insertMany. Схема не изменилась:
  // здесь те же defaults/titleLower/__v, которые добавил бы Mongoose, но без
  // создания 50k Mongoose-документов и валидации — иначе V8 раздувает
  // old-space high-water mark на заливке, и «RSS после GC» показывает память
  // фикстуры, а не приложения.
  const makePayload = (index) => {
    const year = pick(DECADES, index, index % 3) + (index % 10);
    const directorId = 1000 + (index % 40);
    const actorIds = [2000 + (index % 60), 3000 + ((index + 7) % 60)];
    const lite = isLite(index);
    const title = `Бенч-фильм ${index}`;
    const tmdbPopularity = index % 100;
    const tmdbVoteAverage = 5 + (index % 40) / 10;
    const tmdbVoteCount = index % 500;
    return {
      _id: new mongoose.Types.ObjectId(),
      tmdbId: 700000 + index,
      title,
      titleLower: title.toLowerCase(),
      originalTitle: '',
      originalTitleLower: '',
      year,
      posterPath: '',
      posterColor: '',
      description: lite ? shortDescription(index) : longDescription(index),
      genres: [pick(GENRES, index), pick(GENRES, index, 3)],
      director: `Режиссёр ${directorId}`,
      actors: actorIds.map((id) => `Актёр ${id}`),
      runtime: null,
      originalLanguage: '',
      tagline: '',
      releaseDate: null,
      detailLevel: lite ? 'lite' : 'full',
      enrichedAt: lite ? null : new Date('2020-01-01T00:00:00.000Z'),
      tmdbPopularity,
      tmdbVoteAverage,
      tmdbVoteCount,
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
      studios: [],
      media: lite ? { backdrops: [], videos: [] } : buildMedia(index),
      manualFields: [],
      stats: {
        votesCount: 5 + (index % 40),
        vibesCount: 2 + (index % 15),
        fullCount: 1 + (index % 10),
        averageVibe: 5 + (index % 5),
        averageTechnical: 5.5 + (index % 4),
        averageCombined: 5.2 + (index % 5),
        updatedAt: null,
        revision: 0,
      },
      createdAt: new Date(),
      likesCount: index % 12,
      __v: 0,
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
  const SAMPLE_SIZE = 200;
  const NEEDED_IDS = Math.max(USER_RATINGS, 10 + WARM_RUNS);
  const neededIds = [];
  let liteSamples = [];
  let fullSamples = [];

  for (let start = 0; start < FILMS; start += INSERT_CHUNK) {
    const size = Math.min(INSERT_CHUNK, FILMS - start);
    const chunk = Array.from({ length: size }, (_, offset) => makePayload(start + offset));
    await Film.collection.insertMany(chunk, { ordered: false });
    for (let offset = 0; offset < chunk.length; offset += 1) {
      const index = start + offset;
      const doc = chunk[offset];
      if (index < NEEDED_IDS) neededIds.push(doc._id);
      if (isLite(index)) {
        if (liteSamples.length < SAMPLE_SIZE) liteSamples.push(doc);
      } else if (fullSamples.length < SAMPLE_SIZE) {
        fullSamples.push(doc);
      }
    }
    if (REPORT_MEMORY) {
      console.log(`Залито ${start + size}/${FILMS}, RSS ${rssMb()} МБ`);
    }
    // DECISION: insertMany создаёт Mongoose-документы чанка; без явного GC
    // V8 копит их страницы до high-water mark, и «после GC» показывает память
    // фикстуры, а не приложения. Сбрасываем каждый чанк, чтобы замер памяти
    // мерил движок, а не остатки заливки.
    if (typeof global.gc === 'function') global.gc();
  }

  for (let index = 0; index < USER_RATINGS; index += 1) {
    await Rating.create({
      userId: user._id,
      filmId: neededIds[index],
      vibe: 6 + (index % 4),
      completeness: 'vibe',
      combinedScore: 6 + (index % 4),
      technicalScore: 6 + (index % 4),
    });
  }

  const jsonDocumentSizes = measureDocumentSizes(liteSamples, fullSamples);
  if (REPORT_MEMORY) {
    console.log(`RSS после прогрева: ${rssMb()} МБ`);
  }

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Всё, что нужно сценариям, — строковые _id. Сами Mongoose-документы
  // фикстуры после этого не должны влиять на замер памяти.
  const targetId = String(neededIds[5]);
  const warmSimilarIds = neededIds.slice(10, 10 + WARM_RUNS).map((id) => String(id));
  const rssAfterFill = rssMb();

  liteSamples = null;
  fullSamples = null;
  const gcAvailable = collectGarbage();
  if (!gcAvailable) {
    console.warn('ВНИМАНИЕ: global.gc недоступен — запустите с node --expose-gc; RSS после GC не считается честным замером.');
  }
  const rssAfterGc = rssMb();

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

  const results = [];

  // Холодный /similar: сбрасываем и кэши, и снимок каталога.
  resetRecommendationCaches();
  await reportScenario('similar (cold)');
  results.push(summarize('similar (cold)', [await timeOnce(() => call(`/api/films/${targetId}/similar?limit=12`))], rssMb()));

  await reportScenario('similar (warm)');
  const warmSimilar = [];
  for (const filmId of warmSimilarIds) {
    warmSimilar.push(await timeOnce(() => call(`/api/films/${filmId}/similar?limit=12`)));
  }
  results.push(summarize('similar (warm)', warmSimilar, rssMb()));

  // Персональные рекомендации: холодный расчёт после инвалидации.
  invalidateRecommendationCaches({ userId: String(user._id) });
  await reportScenario('recommendations (cold)');
  results.push(summarize('recommendations (cold)', [await timeOnce(() => call('/api/recommendations?limit=8', { auth: true }))], rssMb()));

  await reportScenario('recommendations (warm)');
  const warmRecommendations = [];
  for (let index = 0; index < WARM_RUNS; index += 1) {
    // Отдельного кэша ответов у персональных рекомендаций нет: «тёплый» вызов —
    // это только прогретые соединения и пул Mongoose, каждый раз каталог
    // читается и движок строится заново. Поэтому RSS здесь и растёт заметнее.
    warmRecommendations.push(await timeOnce(() => call('/api/recommendations?limit=8', { auth: true })));
  }
  results.push(summarize('recommendations (warm)', warmRecommendations, rssMb()));

  await reportScenario('guest (warm)');
  const guest = [];
  for (let index = 0; index < 10; index += 1) {
    guest.push(await timeOnce(() => call('/api/recommendations/guest?limit=12')));
  }
  results.push(summarize('guest (warm)', guest, rssMb()));

  await reportScenario('profile-summary (warm)');
  const profile = [];
  for (let index = 0; index < 10; index += 1) {
    profile.push(await timeOnce(() => call('/api/recommendations/profile-summary', { auth: true })));
  }
  results.push(summarize('profile-summary (warm)', profile, rssMb()));

  const bsonDocumentSizes = documentSizeRows(Film);

  const catalogLine = LITE_SHARE > 0
    ? `Каталог: ${FILMS} фильмов (lite ${Math.round(LITE_SHARE * 100)}%), у пользователя ${USER_RATINGS} оценок.`
    : `Каталог: ${FILMS} фильмов, у пользователя ${USER_RATINGS} оценок.`;
  console.log(`\n${catalogLine}\n`);
  console.log('Эндпоинт                   прогонов   p50, мс   p95, мс   max, мс   RSS, МБ');
  for (const row of results) {
    console.log(
      `${row.name.padEnd(26)} ${String(row.runs).padStart(8)} ${String(row.p50).padStart(9)} ${String(row.p95).padStart(9)} ${String(row.max).padStart(9)} ${String(row.rss).padStart(9)}`
    );
  }

  console.log('\nПамять процесса (RSS):');
  console.log(`  после заливки (фикстура + каркас): ${formatMb(rssAfterFill)}`);
  if (gcAvailable) {
    console.log(`  после GC (приложение + движок, критерий): ${formatMb(rssAfterGc)}`);
  } else {
    console.log(`  после GC (приложение + движок): нечестный замер (gc недоступен; без GC ${formatMb(rssAfterGc)})`);
  }
  for (const row of results) {
    console.log(`  после сценария ${row.name}: ${formatMb(row.rss)}`);
  }

  if (jsonDocumentSizes) {
    console.log(`\nРазмер документа Film (JSON, байт; среднее по ${jsonDocumentSizes.sampleSize} документам каждого вида):`);
    console.log('Вид                        lite-док.   lite+люди        full');
    console.log(
      `Размер, байт:               ${String(jsonDocumentSizes.lite).padStart(9)} ${String(jsonDocumentSizes.litePeople).padStart(11)} ${String(jsonDocumentSizes.full).padStart(11)}`
    );
  }

  console.log('\nРазмеры документа Film (BSON, байт):');
  for (const row of bsonDocumentSizes) {
    console.log(`  ${row.name.padEnd(24)} ${String(row.bytes).padStart(7)} Б`);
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

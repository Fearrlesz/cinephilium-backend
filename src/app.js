const express = require('express');
const mongoose = require('mongoose');
const cookieParser = require('cookie-parser');
const compression = require('compression'); 

// Безопасность 
const {
  helmetMiddleware,
  globalLimiter,
  imageLimiter,
  bodyLimit,
  noSqlSanitizer
} = require('./middleware/security');

// Конфиг
const corsMiddleware = require('./config/cors');

// Роуты
const authRoutes     = require('./routes/auth.routes');
const telegramRoutes = require('./routes/telegram.routes');
const filmsRoutes    = require('./routes/films.routes');
const commentsRoutes = require('./routes/comments.routes');
const reviewsRoutes  = require('./routes/reviews.routes');
const ratingsRoutes  = require('./routes/ratings.routes');
const watchesRoutes  = require('./routes/watches.routes');
const watchlistRoutes = require('./routes/watchlist.routes');
const listsRoutes    = require('./routes/lists.routes');
const usersRoutes    = require('./routes/users.routes');
const adminRoutes    = require('./routes/admin.routes');
const tmdbRoutes     = require('./routes/tmdb.routes');
const eventsRoutes   = require('./routes/events.routes');
const notificationsRoutes = require('./routes/notifications.routes');
const topRoutes      = require('./routes/top.routes');
const contactRoutes  = require('./routes/contact.routes');
const personsRoutes  = require('./routes/persons.routes');
const studiosRoutes  = require('./routes/studios.routes');
const searchRoutes   = require('./routes/search.routes');
const recommendationsRoutes = require('./routes/recommendations.routes');
const adminRecommendationsRoutes = require('./routes/adminRecommendations.routes');
const seoRoutes         = require('./routes/seo.routes');
const shellRoutes       = require('./routes/shell.routes');
const ogRoutes          = require('./routes/og.routes');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const asyncHandler = require('./utils/asyncHandler');

mongoose.set('strictQuery', false);

const app = express();

// ===== TRUST PROXY =====
// Критично для корректной работы express-rate-limit за reverse-proxy (Render).
// Ровно один хоп: `req.ip` — последняя запись `x-forwarded-for`, её дописывает
// edge Render. Всё, что клиент прислал в этом заголовке сам, лежит левее и
// игнорируется. Поднимать число нельзя: при `trust proxy: 2` и запросе в обход
// второго прокси `req.ip` станет значением, которое прислал клиент, и лимиты
// снова будут обходиться подделкой заголовка (C-2). Заголовки прокси
// (`cf-connecting-ip`, `x-real-ip`) принимаются только от проверенных сетей —
// см. `clientIp()` в middleware/security.js.
app.set('trust proxy', 1);

// ===== CORS (до всего остального) =====
app.use(corsMiddleware);

// ===== БЕЗОПАСНОСТЬ (порядок важен!) =====
app.use(helmetMiddleware);                    // 1. заголовки
// gzip для JSON: списки фильмов и лента событий сжимаются в 3–5 раз.
// Картинки compression пропускает сам (image/* несжимаем).
app.use(compression());

// ===== ПРОКСИ ПОСТЕРОВ TMDB =====
// image.tmdb.org недоступен в РФ, поэтому картинки идут через этот сервер.
// Монтируем ДО globalLimiter: на одну страницу уходит 20–40 постеров, и общий
// лимит 200/мин они выжигают за пару экранов — пользователь видит заглушки.
// Свой лимит (imageLimiter) у прокси есть, он заметно выше.
const tmdbImageHandler = require('../api/tmdb-image');

app.get('/api/tmdb-image', imageLimiter, tmdbImageHandler);

// Совместимость с фронтендом, который строит ссылки вида /api/poster/w500/<path>.
// fmt пробрасываем как есть: без него прокси снова уйдёт в `auto` и может
// выбрать более дорогой формат, чем просил клиент.
app.get('/api/poster/:size/*path', imageLimiter, (req, res) => {
  const rawPath = Array.isArray(req.params.path) ? req.params.path.join('/') : req.params.path;
  const compatReq = Object.create(req);
  Object.defineProperty(compatReq, 'query', {
    value: {
      size: req.params.size,
      path: '/' + String(rawPath || '').replace(/^\/+/, ''),
      ...(req.query.fmt === undefined ? {} : { fmt: req.query.fmt })
    },
    enumerable: true,
    configurable: true
  });
  return tmdbImageHandler(compatReq, res);
});

// ===== OG-КАРТИНКИ =====
// Превью ссылок для мессенджеров. Рендер дороже JSON, поэтому ведро лимита —
// как у постеров (imageLimiter), и монтируется до общего: один пост в канале
// дёргает картинку десятки раз, общий лимит 200/мин на этом заканчивается.
app.use('/api/og', imageLimiter, ogRoutes);

// ===== TELEGRAM WEBHOOK =====
// Монтируем ДО globalLimiter: Telegram шлёт обновления с небольшого пула IP,
// и общий лимит на IP (200/мин) при активном боте начал бы отвечать 429 —
// Telegram ретраил бы апдейты и дублировал сообщения. Защита у маршрута своя:
// секрет в X-Telegram-Bot-Api-Secret-Token.
app.use('/api/telegram', express.json({ limit: '256kb' }), telegramRoutes);

app.use(globalLimiter);                       // 2. общий лимит запросов
// Импорт CSV: файл до 1 МБ, но в JSON-обёртке. Отдельный парсер стоит ДО
// глобального 100 КБ — иначе express.json отклонил бы файл раньше, чем роут
// скажет понятное «CSV не должен превышать 1 МБ». Лимит 4 МБ с запасом
// покрывает JSON-экранирование даже файла, целиком состоящего из кавычек;
// реальный размер CSV проверяет сервис импорта.
app.use(
  ['/api/lists/import', '/api/admin/lists/import'],
  express.json({ limit: '4mb' })
);
app.use(express.json({ limit: bodyLimit }));  // 3. парсинг тела с лимитом
app.use(cookieParser());                       // 4. cookie для refresh-токенов
app.use(noSqlSanitizer);                      // 5. санитайз ПОСЛЕ парсинга

// ===== МАРШРУТЫ =====
app.use('/api/auth',     authRoutes);
app.use('/api/films',    filmsRoutes);
app.use('/api/comments', commentsRoutes);
app.use('/api/reviews',  reviewsRoutes);
app.use('/api/ratings',  ratingsRoutes);
app.use('/api/watches',  watchesRoutes);
app.use('/api/watchlist', watchlistRoutes);
app.use('/api/lists',    listsRoutes);
app.use('/api/users',    usersRoutes);
// Рекомендации v1: личные, только для авторизованных. Админский debug
// монтируется ДО /api/admin, чтобы не попасть под его catch-all.
app.use('/api/recommendations', recommendationsRoutes);
app.use('/api/admin/recommendations', adminRecommendationsRoutes);
app.use('/api/admin',    adminRoutes);
app.use('/api/tmdb',     tmdbRoutes);
app.use('/api/events',   eventsRoutes);
// B-SOCIAL: личные уведомления. Не смешиваются с Event (общей лентой).
app.use('/api/notifications', notificationsRoutes);
app.use('/api/top',      topRoutes);
app.use('/api/contact',  contactRoutes);
// B-FILM/P4: справочные страницы персоны/студии. READ-ONLY, данные — из
// денормализованных Film.credits / Film.studios, справочники заполнит P8.
app.use('/api/persons',  personsRoutes);
app.use('/api/studios',  studiosRoutes);
// Единый поиск: одна выдача для шапки, палитры и каталога.
app.use('/api/search',   searchRoutes);
// SEO: sitemap.xml и его части. Публичные URL строятся от CLIENT_URL, на домене
// фронтенда файл доступен через rewrite (vercel.json).
app.use('/api/seo',      seoRoutes);
// SEO: HTML с готовыми метаданными для страниц с ID. Сюда попадают только боты
// (rewrite в vercel.json по user-agent) — человеку нужен работающий SPA.
app.use('/api/seo/shell', shellRoutes);

// ===== HEALTHCHECK =====
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ВРЕМЕННАЯ ДИАГНОСТИКА LAYERO (удалить).
function diagAuthorized(req) {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  const provided = req.headers['x-diag-secret'];
  if (!expected || typeof provided !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && require('node:crypto').timingSafeEqual(a, b);
}

function memoryMb() {
  const mem = process.memoryUsage();
  return {
    rssMb: Number((mem.rss / 1048576).toFixed(1)),
    heapTotalMb: Number((mem.heapTotal / 1048576).toFixed(1)),
    heapUsedMb: Number((mem.heapUsed / 1048576).toFixed(1)),
    externalMb: Number((mem.external / 1048576).toFixed(1))
  };
}

async function catalogCounts() {
  const Film = require('./models/Film');
  const pendingFilter = {
    $or: [
      { 'credits.0': { $exists: false } },
      { 'media.backdrops.0': { $exists: false } }
    ]
  };
  const [catalogCount, fullCount, pendingCount, withCreditsCount, withBackdropsCount, backdropsOver3Count] =
    await Promise.all([
      Film.countDocuments(),
      Film.countDocuments({ detailLevel: 'full' }),
      Film.countDocuments(pendingFilter),
      Film.countDocuments({ 'credits.0': { $exists: true } }),
      Film.countDocuments({ 'media.backdrops.0': { $exists: true } }),
      Film.countDocuments({ 'media.backdrops.3': { $exists: true } })
    ]);
  return {
    catalogCount,
    fullCount,
    liteCount: catalogCount - fullCount,
    pendingCount,
    withCreditsCount,
    withBackdropsCount,
    backdropsOver3Count
  };
}

app.get('/api/health/diag', asyncHandler(async (req, res) => {
  if (!diagAuthorized(req)) return res.status(404).json({ error: 'not found' });
  res.json({
    node: process.version,
    nodeOptions: process.env.NODE_OPTIONS || null,
    pid: process.pid,
    uptime: Math.round(process.uptime()),
    micros: process.cpuUsage(),
    memory: memoryMb(),
    ...(await catalogCounts())
  });
}));

app.post('/api/health/diag/cap-backdrops', asyncHandler(async (req, res) => {
  if (!diagAuthorized(req)) return res.status(404).json({ error: 'not found' });
  const Film = require('./models/Film');
  const cap = 3;
  const overFilter = { 'media.backdrops.3': { $exists: true } };
  const before = memoryMb();
  if (req.query.apply !== '1') {
    return res.json({
      mode: 'dry-run',
      cap,
      wouldTrim: await Film.countDocuments(overFilter),
      counts: await catalogCounts(),
      memory: { before, after: memoryMb() }
    });
  }
  const result = await Film.collection.updateMany(overFilter, [
    { $set: { 'media.backdrops': { $slice: ['$media.backdrops', cap] } } }
  ]);
  res.json({
    mode: 'apply',
    cap,
    matchedCount: result.matchedCount,
    modifiedCount: result.modifiedCount,
    counts: await catalogCounts(),
    memory: { before, after: memoryMb() }
  });
}));

app.post('/api/health/diag/backfill-credits', asyncHandler(async (req, res) => {
  if (!diagAuthorized(req)) return res.status(404).json({ error: 'not found' });

  const rawLimit = req.query.limit;
  let limit = 20;
  if (rawLimit !== undefined && rawLimit !== '') {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({ error: 'limit: целое 1..100' });
    }
  }

  const rawSleep = req.query.sleep;
  let sleepMs = 250;
  if (rawSleep !== undefined && rawSleep !== '') {
    sleepMs = Number(rawSleep);
    if (!Number.isInteger(sleepMs) || sleepMs < 0 || sleepMs > 5000) {
      return res.status(400).json({ error: 'sleep: целое 0..5000' });
    }
  }

  const afterId = req.query.afterId || null;
  if (afterId && !mongoose.Types.ObjectId.isValid(String(afterId))) {
    return res.status(400).json({ error: 'afterId: нужен корректный ObjectId' });
  }

  const dryRun = req.query.apply !== '1';
  const startedAt = Date.now();
  const before = memoryMb();
  const logs = [];
  const logErrors = [];
  const logger = {
    log: (...args) => logs.push(args.join(' ')),
    error: (...args) => logErrors.push(args.join(' '))
  };

  const { backfillFilmCredits } = require('../scripts/backfill-film-credits');
  const result = await backfillFilmCredits({
    dryRun,
    limit,
    afterId,
    sleepMs,
    logger
  });

  res.json({
    mode: dryRun ? 'dry-run' : 'apply',
    durationMs: Date.now() - startedAt,
    memory: { before, after: memoryMb() },
    counts: await catalogCounts(),
    result,
    logs,
    logErrors
  });
}));

// Render и внешние мониторинги дёргают корень домена. Без этого маршрута каждый
// health-check писал в лог 404 со стеком и выглядел как ошибка приложения.
app.get('/', (_req, res) => {
  res.json({
    service: 'cinephilium-backend',
    status: 'ok',
    health: '/api/health'
  });
});

if (process.env.NODE_ENV === 'test') {
  app.get('/api/test/internal-error', asyncHandler(async () => {
    throw new Error('boom');
  }));
}

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;

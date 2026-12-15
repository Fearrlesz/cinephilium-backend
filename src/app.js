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

// ВРЕМЕННАЯ ПРОВЕРКА TMDB ПОСЛЕ ДЕПЛОЯ (удалить).
app.get('/api/health/tmdb-check', asyncHandler(async (req, res) => {
  if (req.headers['x-check-secret'] !== process.env.TELEGRAM_WEBHOOK_SECRET) {
    return res.status(404).json({ error: 'not found' });
  }
  const { searchFilms, searchMovie, findMovieByImdb } = require('./services/tmdb/filmPayload');
  const results = await searchFilms('matrix');
  const movie = await searchMovie('Матрица', 1999);
  const imdb = await findMovieByImdb('tt0133093');
  res.json({
    count: results.length,
    first: results[0] ? `${results[0].tmdbId} ${results[0].title}` : null,
    movie: movie ? `${movie.tmdbId} ${movie.title}` : null,
    imdb: imdb ? `${imdb.tmdbId} ${imdb.title}` : null
  });
}));

// ВРЕМЕННАЯ ДИАГНОСТИКА СЕТИ LAYERO (удалить).
app.get('/api/health/net-check', asyncHandler(async (req, res) => {
  if (req.headers['x-check-secret'] !== process.env.TELEGRAM_WEBHOOK_SECRET) {
    return res.status(404).json({ error: 'not found' });
  }
  const https = require('node:https');
  const dns = require('node:dns').promises;

  const rawHttps = (url, ip) => new Promise(resolve => {
    const started = Date.now();
    const req = https.request(url, {
      headers: { accept: 'application/dns-json', 'accept-encoding': 'identity' },
      servername: new URL(url).hostname,
      lookup: (_hostname, options, callback) => {
        if (typeof options === 'function') { callback = options; options = {}; }
        if (options && options.all) callback(null, [{ address: ip, family: 4 }]);
        else callback(null, ip, 4);
      },
      timeout: 6000
    }, response => {
      let body = '';
      response.on('data', chunk => { if (body.length < 2000) body += chunk.toString('utf8'); });
      response.on('end', () => resolve({
        ms: Date.now() - started,
        status: response.statusCode,
        snippet: body.slice(0, 360)
      }));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', error => resolve({
      ms: Date.now() - started,
      error: error.code || error.name,
      message: String(error.message).slice(0, 160)
    }));
    req.end();
  });

  const probeFetch = async (url, headers = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const started = Date.now();
    try {
      const r = await fetch(url, { headers, signal: controller.signal });
      const ab = await r.arrayBuffer();
      const text = Buffer.from(ab).toString('utf8');
      return {
        ms: Date.now() - started,
        status: r.status,
        bytes: ab.byteLength,
        snippet: text.replace(/[^\x20-\x7e\u0400-\u04ff]+/g, ' ').slice(0, 240)
      };
    } catch (error) {
      const cause = error.cause || error;
      return {
        ms: Date.now() - started,
        error: cause.code || error.name,
        message: String(error.message).slice(0, 160)
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const dohQuery = '?name=api.themoviedb.org&type=A';
  const [dns4, ...entries] = await Promise.all([
    dns.resolve4('api.themoviedb.org').then(ips => ({ ips })).catch(e => ({ error: e.code || e.name })),
    rawHttps(`https://cloudflare-dns.com/dns-query${dohQuery}`, '1.1.1.1').then(r => ['doh_cf_fixed_1111', r]),
    rawHttps(`https://cloudflare-dns.com/dns-query${dohQuery}`, '1.0.0.1').then(r => ['doh_cf_fixed_10001', r]),
    rawHttps('https://api.themoviedb.org/3/configuration', '18.66.233.6').then(r => ['tmdb_direct_ip_cf', r]),
    probeFetch(`https://cloudflare-dns.com/dns-query${dohQuery}`, { accept: 'application/dns-json' }).then(r => ['doh_cf_system', r]),
    probeFetch(`https://dns.sb/dns-query${dohQuery}`, { accept: 'application/dns-json' }).then(r => ['doh_dnssb', r]),
    probeFetch(`https://dns.nextdns.io/dns-query${dohQuery}`, { accept: 'application/dns-json' }).then(r => ['doh_nextdns', r]),
    probeFetch('https://api.themoviedb.org/3/configuration').then(r => ['tmdb_direct_system', r]),
    probeFetch('https://cinephilium-frontendnew.vercel.app/api/tmdb-relay?p=/configuration').then(r => ['vercel_relay', r]),
    probeFetch('https://wsrv.nl/?url=image.tmdb.org%2Ft%2Fp%2Fw92%2FqJ2tW6WMUDux911r6m7haRef0WH.jpg').then(r => ['wsrv_image', r]),
    probeFetch('https://api.allorigins.win/raw?url=https%3A%2F%2Fapi.themoviedb.org%2F3%2Fconfiguration').then(r => ['allorigins', r]),
    probeFetch('https://api.codetabs.com/v1/proxy?quest=https://api.themoviedb.org/3/configuration').then(r => ['codetabs', r]),
    probeFetch('https://corsproxy.io/?url=https%3A%2F%2Fapi.themoviedb.org%2F3%2Fconfiguration').then(r => ['corsproxy', r])
  ]);

  res.json({ dns4, ...Object.fromEntries(entries) });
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

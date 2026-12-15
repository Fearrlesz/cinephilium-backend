// Прокси постеров TMDB.
//
// Зачем он нужен: `image.tmdb.org` в России недоступен (соединение рвётся на
// уровне DPI), поэтому браузер не может загрузить постер напрямую. Сервер же
// (Render, любой зарубежный VPS) картинку достаёт и отдаёт клиенту со своего
// домена. Один и тот же handler использует и Express (`src/app.js`), и Vercel
// (`api/`), поэтому он не зависит от express-специфичных вещей.

const crypto = require('node:crypto');
const { tmdbImageCandidates } = require('../src/utils/tmdbImageCandidates');

// Форматы отдачи. `auto` выбирается по Accept и не хранится в кэше как
// отдельный формат — он разрешается в конкретный (webp/jpg) до ключа.
//
// DECISION: AVIF отключён. На инстансе Render 0.1 vCPU холодное кодирование
// AVIF (effort 4) для одного постера w500 занимает ~13.7 с против ~0.37 с на
// обычной машине, а sharp.concurrency(1) сериализует кодирование. Одна
// страница фильма = 20–30 постеров = минуты 100% CPU: остальные запросы
// встают в очередь, TMDB-таймауты (8 с) срабатывают, инстанс уходит в
// перезапуск. WebP дешевле на порядок и поддерживается всеми целевыми
// браузерами, поэтому он и остаётся единственным сжимающим форматом.
const ALLOWED_FORMATS = new Set(['jpg', 'webp', 'avif', 'auto']);
// `avif` принимаем как псевдоним: у пользователей могли остаться закэшированные
// ссылки со старым `fmt=avif`. Им отдаём webp — картинка важнее формата,
// а 400 сломал бы постеры.
const FORMAT_ALIASES = { avif: 'webp' };
const FORMAT_CONTENT_TYPES = {
  jpg: 'image/jpeg',
  webp: 'image/webp'
};
// Качество подобрано так, чтобы вес был заметно ниже исходного JPEG, но на
// постерах с мелким шрифтом не появлялась «каша».
const ENCODE_OPTIONS = {
  webp: { quality: 78 }
};
// Сколько кодирований sharp может идти одновременно. На 0.1 vCPU два
// параллельных webp-энкода — уже потолок; всё, что сверх, отдаётся исходным
// JPEG без перекодирования (см. `tryAcquireEncodeSlot`). Очередь намеренно
// не растёт: ждать 10 с за картинкой хуже, чем получить jpeg на 30 мс раньше.
const MAX_CONCURRENT_ENCODES = 2;
let maxConcurrentEncodes = MAX_CONCURRENT_ENCODES;
let activeEncodes = 0;

// sharp грузим лениво: старые запросы `?size=w500&path=...` без Accept,
// которым нужен только jpg, не должны платить за инициализацию libvips.
// concurrency(1) и cache(false) — осознанное ограничение памяти на Render:
// один поток кодирования и никакого скрытого кэша libvips поверх нашего LRU.
let sharpModule;
function loadSharp() {
  if (sharpModule !== undefined) return sharpModule;
  try {
    const sharp = require('sharp');
    sharp.concurrency(1);
    sharp.cache(false);
    sharpModule = sharp;
  } catch (error) {
    // Без sharp прокси обязан продолжать отдавать jpg: картинки важнее
    // экономии байтов, а падать из-за отсутствующего бинаря нельзя.
    console.error('[tmdb-image] sharp недоступен, отдаём только jpg:', error.message);
    sharpModule = null;
  }
  return sharpModule;
}

const ALLOWED_SIZES = new Set([
  'w45',
  'w92',
  'w154',
  'w185',
  // w200 нет в таблице размеров TMDB, но CDN его отдаёт, а фронтенд просит
  // именно его для сетки результатов поиска. Без него все постеры поиска
  // получали 400 и превращались в заглушку.
  'w200',
  'w300',
  'w342',
  'w500',
  'w780',
  // w1280 — широкий кадр для фона hero на странице фильма
  // (FilmPage.jsx: getPosterUrl(backdropPath, 'w1280')). Без него прокси
  // отвечал 400 Invalid size, и фон не загружался даже при наличии данных.
  'w1280',
  'original'
]);

const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 5_000_000;

// Постеры одинаковые у всех посетителей, а каждая промашка кэша — это поход
// в TMDB из процесса Render. Держим небольшой LRU в памяти инстанса: он
// экономит и трафик, и время ответа (TTFB падает с ~1 с до единиц мс).
//
// DECISION: 16 МБ на Layero Free (256 МБ RSS на весь процесс). Старые 48 МБ
// на формат вместе с кэшами OG-картинок (по 96 МБ) и постеров OG выводили
// процесс за лимит контейнера: V8 падал на выделении wasm-памяти, Layero
// отвечал 503 без CORS, и браузер показывал «CORS Missing Allow Origin».
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
// Независимый потолок на каждый формат: один «тяжёлый» формат не должен
// вытеснить все jpg. Общий лимит 16 МБ при этом остаётся главным.
const CACHE_MAX_BYTES_PER_FORMAT = 16 * 1024 * 1024;
const cache = new Map();
let cacheBytes = 0;
const formatBytes = new Map();

// Одну и ту же картинку могут запросить параллельно (сетка постеров):
// не гоняем N одинаковых запросов в TMDB, а ждём один.
const inflight = new Map();
// Отдельно от inflight: исходник общий для всех форматов, кодирование — нет.
const downloads = new Map();

// Страница фильма/поиска просит сразу десятки уникальных постеров. Без
// ограничения Node открывает столько TLS-соединений и буферов, сколько
// пришло запросов: на 0.25 vCPU и 256 МБ это CPU-шторм и риск OOM. Шесть
// параллельных загрузок совпадают с лимитом браузера на origin и не дают
// очереди расти бесконечно (ожидающие ждут своей очереди без таймаута).
const MAX_CONCURRENT_DOWNLOADS = 6;
let activeDownloads = 0;
const downloadQueue = [];

function withDownloadSlot(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeDownloads += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeDownloads -= 1;
          const next = downloadQueue.shift();
          if (next) next();
        });
    };

    if (activeDownloads < MAX_CONCURRENT_DOWNLOADS) run();
    else downloadQueue.push(run);
  });
}

// Постеры кэшируются как `immutable` на год, поэтому ошибку прокси нельзя
// отдавать с тем же кэшированием: иначе 502 из-за временного сбоя TMDB
// «залипнет» в браузере навсегда.
function sendError(res, statusCode, message) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  ensureCors(res);
  res.end(JSON.stringify({ error: message }));
}

function headerOf(res, name) {
  return typeof res.getHeader === 'function' ? res.getHeader(name) : undefined;
}

// Ответ прокси одинаков для всех посетителей, поэтому ACAO можно ставить `*`.
// Нужен он затем, что фронтенд грузит постер в canvas с crossOrigin='anonymous'
// (шеринг-карточка): без ACAO картинка не попадает на canvas вовсе.
// Express-путь получает заголовок от общего cors-мидлвара (src/config/cors.js),
// а standalone-ронт Vercel (`api/`) этого мидлвара не проходит — там ставим сами.
function ensureCors(res) {
  if (headerOf(res, 'Access-Control-Allow-Origin')) return;
  res.setHeader('Access-Control-Allow-Origin', '*');
}

// `res.setHeader('Vary', ...)` ЗАТИРАЕТ `Vary: Origin`, который поставил
// cors-мидлвар. Потерянный `Vary: Origin` — это ответ без ACAO, уехавший в
// общий кэш браузера на год (immutable): следующий запрос с `Origin`
// (canvas) получал отравленную запись и падал без единой строчки в консоли.
// Поэтому Vary только дополняем, никогда не перезаписываем.
function appendVary(res, value) {
  const values = [];
  const add = raw => {
    String(raw === undefined || raw === null ? '' : raw)
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
      .forEach(token => {
        if (!values.some(existing => existing.toLowerCase() === token.toLowerCase())) {
          values.push(token);
        }
      });
  };
  add(headerOf(res, 'Vary'));
  add(value);
  res.setHeader('Vary', values.join(', '));
}

function imageError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// Ключ включает формат: один и тот же path в webp и jpg — две разные записи,
// иначе браузер без поддержки webp получил бы чужие байты.
function cacheKey(size, path, format) {
  return `${size}${path}:${format}`;
}

// Ключ загрузки от формата не зависит: исходник с TMDB качаем один раз и
// перекодируем под каждый запрошенный формат.
function sourceKey(size, path) {
  return `${size}${path}`;
}

function etagFor(buffer) {
  return `"${crypto.createHash('sha1').update(buffer).digest('hex')}"`;
}

function isNotModified(req, etag) {
  const header = req.headers?.['if-none-match'];
  if (typeof header !== 'string' || !header) return false;
  return header
    .split(',')
    .map(value => value.trim())
    .some(value => value === etag || value === '*');
}

function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  // Освежаем позицию в LRU: последний ключ — самый «горячий».
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function cacheSet(key, entry) {
  if (entry.buffer.length > MAX_IMAGE_BYTES) return;
  const existing = cache.get(key);
  if (existing) {
    cacheBytes -= existing.buffer.length;
    formatBytes.set(existing.format, (formatBytes.get(existing.format) || 0) - existing.buffer.length);
    cache.delete(key);
  }
  cache.set(key, entry);
  cacheBytes += entry.buffer.length;
  formatBytes.set(entry.format, (formatBytes.get(entry.format) || 0) + entry.buffer.length);

  while (cacheBytes > CACHE_MAX_BYTES && cache.size > 1) {
    const [oldestKey, oldestEntry] = cache.entries().next().value;
    cache.delete(oldestKey);
    cacheBytes -= oldestEntry.buffer.length;
    formatBytes.set(oldestEntry.format, (formatBytes.get(oldestEntry.format) || 0) - oldestEntry.buffer.length);
  }
  while ((formatBytes.get(entry.format) || 0) > CACHE_MAX_BYTES_PER_FORMAT && cache.size > 1) {
    const oldest = [...cache.entries()].find(([, item]) => item.format === entry.format);
    if (!oldest) break;
    cache.delete(oldest[0]);
    cacheBytes -= oldest[1].buffer.length;
    formatBytes.set(oldest[1].format, (formatBytes.get(oldest[1].format) || 0) - oldest[1].buffer.length);
  }
}

function sendImage(res, entry, varyAccept) {
  res.statusCode = 200;
  res.setHeader('Content-Type', entry.contentType);
  res.setHeader('Content-Length', entry.buffer.length);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('ETag', entry.etag);
  ensureCors(res);
  appendVary(res, 'Accept-Encoding');
  // Vary: Accept только при auto: при явном fmt=jpg ответ от Accept не
  // зависит, и лишний Vary дробил бы кэш CDN на пустом месте.
  if (varyAccept) appendVary(res, 'Accept');
  res.end(entry.buffer);
}

function sendNotModified(res, entry, varyAccept) {
  res.statusCode = 304;
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('ETag', entry.etag);
  // 304 браузер склеивает с закэшированным ответом, но CORS-проверка смотрит
  // и на него: без этих заголовков canvas-запрос после ревалидации отвалится.
  ensureCors(res);
  appendVary(res, 'Accept-Encoding');
  if (varyAccept) appendVary(res, 'Accept');
  res.end();
}

/**
 * Отдаёт исходник TMDB без перекодирования.
 *
 * Так выглядит деградация под нагрузкой: кодирование webp не влезло в лимит
 * параллелизма, но картинка нужна сейчас. Короткий max-age, а не immutable:
 * через несколько минут тот же URL снова попробует получить webp.
 */
function sendDegradedImage(req, res, entry, varyAccept) {
  ensureCors(res);
  appendVary(res, 'Accept-Encoding');
  if (varyAccept) appendVary(res, 'Accept');

  if (isNotModified(req, entry.etag)) {
    res.statusCode = 304;
    res.setHeader('Cache-Control', 'public, max-age=180');
    res.setHeader('ETag', entry.etag);
    res.end();
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', entry.contentType);
  res.setHeader('Content-Length', entry.buffer.length);
  res.setHeader('Cache-Control', 'public, max-age=180');
  res.setHeader('ETag', entry.etag);
  res.end(entry.buffer);
}

async function fetchImageCandidate(url, signal) {
  const upstream = await fetch(url, { signal });

  if (!upstream.ok) {
    throw imageError(upstream.status === 404 ? 'NOT_FOUND' : 'UPSTREAM');
  }

  const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('image/')) {
    throw imageError('INVALID_CONTENT');
  }

  const contentLength = upstream.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > MAX_IMAGE_BYTES) {
    throw imageError('TOO_LARGE');
  }

  if (!upstream.body) throw imageError('UPSTREAM');

  const buffer = Buffer.from(await upstream.arrayBuffer());
  if (buffer.length === 0) throw imageError('UPSTREAM');
  if (buffer.length > MAX_IMAGE_BYTES) throw imageError('TOO_LARGE');

  return { buffer, contentType, etag: etagFor(buffer), format: 'jpg' };
}

async function downloadImage(size, path) {
  return withDownloadSlot(async () => {
    let lastError = null;

    for (const url of tmdbImageCandidates(size, path)) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

      try {
        return await fetchImageCandidate(url, controller.signal);
      } catch (error) {
        if (error.code) {
          lastError = error;
        } else if (controller.signal.aborted || error.name === 'AbortError') {
          lastError = imageError('TIMEOUT');
        } else {
          lastError = imageError('UPSTREAM');
        }
        if (lastError.code === 'NOT_FOUND') break;
      } finally {
        clearTimeout(timeout);
      }
    }

    throw lastError || imageError('UPSTREAM');
  });
}

// `auto` разрешается по Accept один раз до кэша. Если sharp не установился,
// auto честно деградирует до jpg, а не отдаёт 500.
function negotiateFormat(req, requested) {
  if (requested !== 'auto') return FORMAT_ALIASES[requested] || requested;
  if (!loadSharp()) return 'jpg';
  const accept = typeof req.headers?.accept === 'string' ? req.headers.accept.toLowerCase() : '';
  // AVIF-клиент (все актуальные браузеры) умеет и webp, поэтому дорогое
  // avif-кодирование не запускаем даже при явном `image/avif` в Accept.
  if (accept.includes('image/webp') || accept.includes('image/avif')) return 'webp';
  return 'jpg';
}

/* ── Гейт кодирования ───────────────────────────────────────────────────────
 *
 * На Render 0.1 vCPU одно webp-кодирование w500 — это ~0.4 с процессорного
 * времени. Без ограничения пачка постеров (страница фильма = 20–30 картинок)
 * ставит их в очередь и выжигает всю квоту: JSON-запросы и TMDB-фетчи ждут.
 * Поэтому одновременно кодируем не больше MAX_CONCURRENT_ENCODES штук, а
 * остальным сразу отдаём исходный JPEG. Постер важнее формата.
 */
function tryAcquireEncodeSlot() {
  if (activeEncodes >= maxConcurrentEncodes) return false;
  activeEncodes += 1;
  return true;
}

function releaseEncodeSlot() {
  if (activeEncodes > 0) activeEncodes -= 1;
}

// Перекодирование без resize: TMDB уже отдал нужный размер, нам важны только
// байты формата. Исходный JPEG при fmt=jpg отдаём как есть — это сохраняет
// байт-в-байт поведение старых ссылок и не тратит CPU на повторное сжатие.
async function encodeEntry(source, format) {
  if (format === 'jpg' && source.contentType === 'image/jpeg') {
    return { ...source, format: 'jpg' };
  }

  const sharp = loadSharp();
  if (!sharp) throw imageError('CONVERT');

  try {
    const pipeline = sharp(source.buffer, { failOn: 'none' });
    const buffer = format === 'jpg'
      ? await pipeline.jpeg({ quality: 82 }).toBuffer()
      : await pipeline.toFormat(format, ENCODE_OPTIONS[format]).toBuffer();

    return {
      buffer,
      contentType: FORMAT_CONTENT_TYPES[format],
      etag: etagFor(buffer),
      format
    };
  } catch (error) {
    if (error.code) throw error;
    throw imageError('CONVERT');
  }
}

function errorResponseFor(code) {
  switch (code) {
    case 'NOT_FOUND':
      return [404, 'Image upstream error'];
    case 'TIMEOUT':
      return [504, 'Upstream timeout'];
    case 'TOO_LARGE':
      return [502, 'Image is too large'];
    case 'INVALID_CONTENT':
      return [502, 'Invalid image response'];
    case 'CONVERT':
      return [502, 'Image conversion failed'];
    default:
      return [502, 'Image upstream error'];
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    sendError(res, 405, 'Method not allowed');
    return;
  }

  const { path } = req.query;
  if (
    typeof path !== 'string' ||
    path.length < 1 ||
    path.length > 200 ||
    !/^\/[A-Za-z0-9/_.-]+$/.test(path) ||
    path.includes('..') ||
    path.startsWith('//')
  ) {
    sendError(res, 400, 'Invalid path');
    return;
  }

  const size = req.query.size === undefined ? 'w500' : req.query.size;
  if (typeof size !== 'string' || !ALLOWED_SIZES.has(size)) {
    sendError(res, 400, 'Invalid size');
    return;
  }

  const requested = req.query.fmt === undefined ? 'auto' : req.query.fmt;
  if (typeof requested !== 'string' || !ALLOWED_FORMATS.has(requested)) {
    sendError(res, 400, 'Invalid format');
    return;
  }
  const format = negotiateFormat(req, requested);
  const varyAccept = requested === 'auto';

  const key = cacheKey(size, path, format);

  const cached = cacheGet(key);
  if (cached) {
    if (isNotModified(req, cached.etag)) sendNotModified(res, cached, varyAccept);
    else sendImage(res, cached, varyAccept);
    return;
  }

  const baseKey = sourceKey(size, path);
  let source = downloads.get(baseKey);
  if (!source) {
    source = downloadImage(size, path).finally(() => downloads.delete(baseKey));
    downloads.set(baseKey, source);
  }

  let pending = inflight.get(key);
  let degraded = false;

  if (!pending) {
    // fmt=jpg и jpeg-исходник: кодировать нечего, слот не нужен.
    if (format === 'jpg') {
      pending = source
        .then(src => encodeEntry(src, 'jpg'))
        .finally(() => inflight.delete(key));
      inflight.set(key, pending);
    } else if (tryAcquireEncodeSlot()) {
      pending = source
        .then(src => encodeEntry(src, format))
        .finally(() => {
          inflight.delete(key);
          releaseEncodeSlot();
        });
      inflight.set(key, pending);
    } else {
      // Лимит занят: отдаём исходник, не вставая в очередь за процессором.
      degraded = true;
    }
  }

  try {
    if (degraded) {
      const entry = await source;
      sendDegradedImage(req, res, entry, varyAccept);
      return;
    }

    const entry = await pending;
    cacheSet(key, entry);
    if (isNotModified(req, entry.etag)) sendNotModified(res, entry, varyAccept);
    else sendImage(res, entry, varyAccept);
  } catch (error) {
    if (res.headersSent || res.destroyed) {
      // Сокет мог умереть между проверкой и destroy — исключение из destroy
      // не должно всплывать как unhandled rejection.
      if (!res.destroyed) {
        try {
          res.destroy(error);
        } catch { /* соединение уже закрыто */ }
      }
      return;
    }
    const [status, message] = errorResponseFor(error.code);
    sendError(res, status, message);
  }
};

// Для тестов: сбросить кэш между сценариями.
module.exports.clearCache = function clearCache() {
  cache.clear();
  inflight.clear();
  downloads.clear();
  cacheBytes = 0;
  formatBytes.clear();
  activeEncodes = 0;
  maxConcurrentEncodes = MAX_CONCURRENT_ENCODES;
};

// Для тестов: детерминированно проверить деградацию (0 = кодирование запрещено).
module.exports.setEncodeConcurrency = function setEncodeConcurrency(value) {
  maxConcurrentEncodes = Math.max(0, Number(value) || 0);
};

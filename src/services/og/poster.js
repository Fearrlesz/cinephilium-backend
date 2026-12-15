// Постер для OG-карточки в виде data URI.
//
// satori не скачивает картинки по URL: в <img src> он принимает только data URI
// (data:image/...;base64,...), иначе кидает ошибку. Поэтому постер тянем сами.
//
// DECISION: источник — image.tmdb.org напрямую, а не наш /api/tmdb-image.
// Прокси живёт на том же процессе, и self-запрос съедал бы общий лимит
// (200/мин на IP) ровно теми же картинками, которые отдаёт. Render ходит в TMDB
// без проблем; там, где TMDB недоступен (локальная разработка в РФ), постер
// просто не появится — карточка соберётся без него, это штатный сценарий.

const { LruCache } = require('./lru');
const { tmdbImageCandidates } = require('../../utils/tmdbImageCandidates');

const TMDB_BASE = 'https://image.tmdb.org/t/p/w500';
const FETCH_TIMEOUT_MS = 2500;
const MAX_BYTES = 4 * 1024 * 1024;

// DECISION: data URI — base64-строка, поэтому ограничиваем и число записей,
// и байты (12 МБ). Без бюджета по байтам кэш постеров рос вместе с числом
// открытых карточек и добавлял процессу десятки мегабайт сверх лимита Layero.
const cache = new LruCache(120, {
  maxBytes: 12 * 1024 * 1024,
  sizeOf: value => (typeof value === 'string' ? value.length : 0)
});

function posterCacheKey(path) {
  return `poster:${path}`;
}

/** TMDB-путь из поля posterPath или легаси-ссылки. */
function normalizePosterPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  const direct = raw.match(/^https?:\/\/image\.tmdb\.org\/t\/p\/(?:w\d+|original)(\/[^?#]+)/i);
  if (direct) return direct[1];

  if (raw.includes('/api/tmdb-image')) {
    const proxied = raw.match(/[?&]path=([^&#]+)/);
    if (proxied) {
      try {
        const decoded = decodeURIComponent(proxied[1]);
        return /^\/[A-Za-z0-9/_.-]+$/.test(decoded) ? decoded : '';
      } catch {
        return '';
      }
    }
    return '';
  }

  if (!raw.startsWith('/')) return '';
  return /^\/[A-Za-z0-9/_.-]+$/.test(raw) ? raw : '';
}

/**
 * Возвращает data URI постера или '' — карточка отрендерится без картинки.
 * Ошибки сети намеренно не всплывают: OG-картинка не должна падать из-за TMDB.
 */
async function loadPosterDataUri(posterPath) {
  const path = normalizePosterPath(posterPath);
  if (!path) return '';

  const key = posterCacheKey(path);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  let dataUri = '';

  for (const url of tmdbImageCandidates('w500', path)) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: 'image/*' }
      });

      if (response.ok) {
        const buffer = Buffer.from(await response.arrayBuffer());
        const contentType = response.headers.get('content-type') || 'image/jpeg';
        if (
          contentType.startsWith('image/') &&
          buffer.length > 0 &&
          buffer.length <= MAX_BYTES
        ) {
          dataUri = `data:${contentType.split(';')[0]};base64,${buffer.toString('base64')}`;
          break;
        }
      }
    } catch {
      // Нет сети до этого адреса — пробуем следующий (или оставляем без постера).
    }
  }

  // Кэшируем и неудачу: иначе каждый запрос к тому же фильму снова ждёт таймаут.
  return cache.set(key, dataUri);
}

function clearPosterCache() {
  cache.clear();
}

module.exports = { loadPosterDataUri, normalizePosterPath, clearPosterCache, posterCacheKey };

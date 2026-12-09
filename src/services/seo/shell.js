// Динамический рендер метаданных для страниц с ID.
//
// ЗАЧЕМ: /film/:id живёт в SPA, и в сыром HTML там общие теги. Telegram,
// WhatsApp и прочие превью-боты JS не выполняют — им нужен готовый <head>.
// Здесь мы отдаём тот же index.html фронтенда, но с подставленными title,
// description, og:* и JSON-LD. Браузер получает работающее SPA (скрипты те же),
// бот — корректную карточку.
//
// ПОЧЕМУ НЕ SSR: полноценный SSR потребовал бы переносить всё приложение на
// серверный рендер и держать Node-процесс под каждую страницу. Для превью
// достаточно подменить <head> — тело всё равно монтируется в браузере.

const CLIENT_URL = String(process.env.CLIENT_URL || process.env.CORS_ORIGIN || 'http://localhost:3000')
  .replace(/\/+$/, '');

const SHELL_TTL_MS = 10 * 60 * 1000;
const SHELL_TIMEOUT_MS = 5000;

let shellCache = { html: '', at: 0 };

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeJson(value) {
  // JSON внутри <script> не должен уметь закрыть тег.
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function truncate(text, limit = 160) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= limit) return clean;
  const slice = clean.slice(0, limit - 1);
  const cut = slice.lastIndexOf(' ');
  return `${(cut > limit * 0.6 ? slice.slice(0, cut) : slice).trim()}…`;
}

/**
 * HTML-оболочка фронтенда. Кэшируется на 10 минут: index.html меняется только
 * при деплое, а ходить за ним на каждый запрос бота незачем.
 */
async function getShell() {
  if (shellCache.html && Date.now() - shellCache.at < SHELL_TTL_MS) {
    return shellCache.html;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SHELL_TIMEOUT_MS);

  try {
    const response = await fetch(`${CLIENT_URL}/index.html`, {
      signal: controller.signal,
      headers: { accept: 'text/html' }
    });
    if (!response.ok) throw new Error(`shell: HTTP ${response.status}`);

    const html = await response.text();
    shellCache = { html, at: Date.now() };
    return html;
  } finally {
    clearTimeout(timer);
  }
}

function resetShellCache() {
  shellCache = { html: '', at: 0 };
}

function metaTag(attr, key, content) {
  return `<meta ${attr}="${key}" content="${escapeHtml(content)}">`;
}

function replaceTag(html, pattern, tag) {
  if (pattern.test(html)) return html.replace(pattern, tag);
  return html.replace('</head>', `  ${tag}\n</head>`);
}

/**
 * Подставляет метаданные в оболочку.
 * @param {string} html index.html фронтенда
 * @param {{title:string,description:string,url:string,image?:string,type?:string,jsonLd?:object}} meta
 */
function injectMeta(html, meta) {
  const title = meta.title || 'Cinephilium';
  let out = html;

  out = out.replace(/<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(title)}</title>`);
  out = replaceTag(out, /<meta name="description"[^>]*>/, metaTag('name', 'description', meta.description || ''));
  out = replaceTag(out, /<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${escapeHtml(meta.url)}">`);
  out = replaceTag(out, /<meta property="og:title"[^>]*>/, metaTag('property', 'og:title', title));
  out = replaceTag(out, /<meta property="og:description"[^>]*>/, metaTag('property', 'og:description', meta.description || ''));
  out = replaceTag(out, /<meta property="og:url"[^>]*>/, metaTag('property', 'og:url', meta.url));
  out = replaceTag(out, /<meta property="og:type"[^>]*>/, metaTag('property', 'og:type', meta.type || 'website'));
  out = replaceTag(out, /<meta name="twitter:title"[^>]*>/, metaTag('name', 'twitter:title', title));
  out = replaceTag(out, /<meta name="twitter:description"[^>]*>/, metaTag('name', 'twitter:description', meta.description || ''));

  if (meta.image) {
    out = replaceTag(out, /<meta property="og:image"[^>]*>/, metaTag('property', 'og:image', meta.image));
    out = replaceTag(out, /<meta name="twitter:image"[^>]*>/, metaTag('name', 'twitter:image', meta.image));
    out = replaceTag(out, /<meta name="twitter:card"[^>]*>/, metaTag('name', 'twitter:card', 'summary_large_image'));
  }

  if (meta.jsonLd) {
    const scripts = `<script type="application/ld+json">${escapeJson(meta.jsonLd)}</script>`;
    out = out.replace('</head>', `  ${scripts}\n</head>`);
  }

  return out;
}

module.exports = {
  CLIENT_URL,
  getShell,
  resetShellCache,
  injectMeta,
  truncate,
  escapeHtml
};

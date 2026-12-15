// Сборка sitemap из базы.
//
// DECISION: sitemap строится по запросу, без кэша в процессе. Данных у проекта
// немного (фильмы, персоны, студии, публичные профили), четыре lean-запроса
// отдают их за десятки миллисекунд, а HTTP-кэш (Cache-Control на час) снимает
// почти всю нагрузку. Кэш в памяти пришлось бы инвалидировать при каждой
// правке, и он бы врал в самую неприятную сторону — отдавал удалённые страницы.
//
// Публичные URL всегда абсолютные и на домене ФРОНТЕНДА: /sitemap.xml живёт там
// через rewrite на API (см. vercel.json), поэтому и ссылки внутри файла должны
// вести на тот же домен, иначе Google Sitemap не пройдёт проверку.

const Film = require('../../models/Film');
const Person = require('../../models/Person');
const Studio = require('../../models/Studio');
const User = require('../../models/User');

// Ограничение протокола sitemap: 50 000 URL на файл. Берём 45 000 — запас на
// будущие статические страницы и на то, чтобы файл оставался вменяемого размера.
const MAX_URLS_PER_FILE = 45000;

const STATIC_PAGES = [
  { path: '/', changefreq: 'daily', priority: '1.0' },
  { path: '/catalog', changefreq: 'daily', priority: '0.9' },
  { path: '/editorial', changefreq: 'weekly', priority: '0.8' },
  { path: '/top', changefreq: 'weekly', priority: '0.8' },
  { path: '/critic', changefreq: 'weekly', priority: '0.6' },
  { path: '/about', changefreq: 'monthly', priority: '0.5' },
  { path: '/privacy', changefreq: 'yearly', priority: '0.3' }
];

/** База публичного сайта: CLIENT_URL без хвостового слэша. */
function clientBaseUrl(req) {
  const configured = String(process.env.CLIENT_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;

  // Фолбэк только для локального запуска: в проде CLIENT_URL обязателен.
  if (req && typeof req.get === 'function' && req.get('host')) {
    return `${req.protocol || 'http'}://${req.get('host')}`;
  }

  return 'http://localhost:3000';
}

/** Экранирование текста для XML: & первым, иначе испортим остальные замены. */
function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Дата для <lastmod>: только календарный день, без времени и зоны. */
function isoDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

/**
 * Идентификатор для публичного URL: tmdbId, если он есть, иначе ObjectId.
 * Фронтенд принимает оба варианта (см. persons.routes.js / studios.routes.js).
 */
function publicId(doc) {
  if (doc && doc.tmdbId !== null && doc.tmdbId !== undefined) return String(doc.tmdbId);
  return String(doc._id);
}

async function loadSourceDocs() {
  const [films, persons, studios, users] = await Promise.all([
    // Для lastmod нужен stats.updatedAt, для URL — только _id. Тяжёлые поля
    // (credits, description) в выборку не попадают.
    Film.find({}).select('_id stats.updatedAt createdAt').lean(),
    Person.find({}).select('_id tmdbId').lean(),
    Studio.find({}).select('_id tmdbId').lean(),
    // Приватность: скрытые профили не индексируются и вообще не упоминаются.
    User.find({ 'privacy.hideProfile': false }).select('_id').lean()
  ]);

  return { films, persons, studios, users };
}

/**
 * Дата документа по ObjectId. У персон, студий и пользователей нет timestamps,
 * но время создания зашито в сам идентификатор — этого достаточно для lastmod.
 */
function objectIdDate(id) {
  if (!id || typeof id.getTimestamp !== 'function') return '';
  return isoDate(id.getTimestamp());
}

/**
 * Полный список URL сайта.
 * @returns {Promise<Array<{loc:string, lastmod?:string, changefreq?:string, priority?:string}>>}
 */
async function collectEntries(req) {
  const base = clientBaseUrl(req);
  const { films, persons, studios, users } = await loadSourceDocs();

  const entries = STATIC_PAGES.map(page => ({
    loc: `${base}${page.path}`,
    changefreq: page.changefreq,
    priority: page.priority
  }));

  for (const film of films) {
    entries.push({
      loc: `${base}/film/${film._id}`,
      lastmod: isoDate(film.stats?.updatedAt || film.createdAt),
      changefreq: 'weekly',
      priority: '0.8'
    });
  }

  for (const person of persons) {
    entries.push({
      loc: `${base}/person/${publicId(person)}`,
      lastmod: objectIdDate(person._id),
      changefreq: 'monthly',
      priority: '0.6'
    });
  }

  for (const studio of studios) {
    entries.push({
      loc: `${base}/studio/${publicId(studio)}`,
      lastmod: objectIdDate(studio._id),
      changefreq: 'monthly',
      priority: '0.6'
    });
  }

  for (const user of users) {
    entries.push({
      loc: `${base}/user/${user._id}`,
      lastmod: objectIdDate(user._id),
      changefreq: 'weekly',
      priority: '0.4'
    });
  }

  return entries;
}

function renderUrlset(entries) {
  const body = entries.map(entry => {
    const parts = [`<loc>${escapeXml(entry.loc)}</loc>`];
    if (entry.lastmod) parts.push(`<lastmod>${entry.lastmod}</lastmod>`);
    if (entry.changefreq) parts.push(`<changefreq>${entry.changefreq}</changefreq>`);
    if (entry.priority) parts.push(`<priority>${entry.priority}</priority>`);
    return `<url>${parts.join('')}</url>`;
  }).join('');

  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    + body
    + '</urlset>';
}

function renderSitemapIndex(base, files) {
  const body = files.map(file => `<sitemap><loc>${escapeXml(`${base}/sitemap-${file}.xml`)}</loc></sitemap>`).join('');

  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    + body
    + '</sitemapindex>';
}

/**
 * Готовит все файлы sitemap.
 * @returns {Promise<{entries:Array, files:string[], chunks:string[][], index:string|null}>}
 */
async function buildSitemaps(req) {
  const entries = await collectEntries(req);
  const chunks = [];

  for (let offset = 0; offset < entries.length; offset += MAX_URLS_PER_FILE) {
    chunks.push(entries.slice(offset, offset + MAX_URLS_PER_FILE));
  }

  // Пустой сайт — всё равно валидный (пустой) urlset, а не битый XML.
  if (chunks.length === 0) chunks.push([]);

  const base = clientBaseUrl(req);
  const files = chunks.map((_, index) => index + 1);
  const index = chunks.length > 1 ? renderSitemapIndex(base, files) : null;

  return { entries, files, chunks, index, base };
}

module.exports = {
  MAX_URLS_PER_FILE,
  STATIC_PAGES,
  buildSitemaps,
  collectEntries,
  renderUrlset,
  renderSitemapIndex,
  clientBaseUrl,
  escapeXml,
  isoDate
};

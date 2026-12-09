// Динамические метаданные страниц с ID — для превью-ботов.
//
// Монтируется как /api/seo/shell/*. vercel.json отправляет сюда только ботов
// (rewrite с условием по user-agent), остальные получают обычный index.html:
// человеку нужен работающий SPA, а не HTML с бэкенда.
//
// Ответ — index.html фронтенда с подставленными title/description/og:*/JSON-LD.
// Скрипты внутри остаются прежними, поэтому если бот всё же выполнит JS,
// приложение смонтируется как обычно.

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const { NotFoundError } = require('../utils/errors');
const Film = require('../models/Film');
const Person = require('../models/Person');
const Studio = require('../models/Studio');
const { CLIENT_URL, getShell, injectMeta, truncate } = require('../services/seo/shell');

const router = express.Router();

const OBJECT_ID = /^[a-f0-9]{24}$/i;

// Тот же список, что в vercel.json. Нужен, чтобы прямой заход на /api/seo/shell
// из браузера не отдавал HTML с бэкенда: человеку там делать нечего.
// Границы слов обязательны: без них «AppleWebKit» в UA Chrome совпал бы с apple.
// curl и wget считаем инструментами: по ним удобно проверять метаданные.
const BOT_AGENT = /\b(?:bot\b|crawler|spider|preview|telegram|whatsapp|discordbot|slackbot|vkshare|linkedinbot|twitterbot|facebookexternalhit|pinterest|skypeuripreview|embedly|redditbot|yandex|googlebot|bingbot|applebot|baidu|duckduckbot|curl|wget)/i;

function isBot(req) {
  return BOT_AGENT.test(String(req.get('user-agent') || ''));
}

function apiOrigin(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function formatScore(averageCombined, fullCount) {
  if (!fullCount || !averageCombined) return null;
  return (Number(averageCombined) / 10).toFixed(1).replace('.', ',');
}

function splitCredits(credits) {
  const list = Array.isArray(credits) ? credits : [];
  return {
    cast: list.filter((item) => item.creditType === 'cast').sort((a, b) => (a.order || 0) - (b.order || 0)),
    crew: list.filter((item) => item.creditType !== 'cast')
  };
}

// JSON-LD собираем здесь, а не на фронтенде: этот HTML отдаётся до JS.
function filmJsonLd(film, canonical) {
  const { cast, crew } = splitCredits(film.credits);
  const director = crew.find((person) => person.job === 'Director');
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Movie',
    name: film.title,
    url: canonical
  };

  if (film.year) data.datePublished = String(film.year);
  if (film.description) data.description = truncate(film.description, 300);
  if (film.genres && film.genres.length) data.genre = film.genres;
  if (film.runtime) data.duration = `PT${film.runtime}M`;
  if (film.posterPath) data.image = `https://image.tmdb.org/t/p/w500${film.posterPath}`;
  if (director) data.director = { '@type': 'Person', name: director.name };
  if (cast.length) {
    data.actor = cast.slice(0, 5).map((person) => ({ '@type': 'Person', name: person.name }));
  }

  const fullCount = Number(film.stats && film.stats.fullCount) || 0;
  const average = Number(film.stats && film.stats.averageCombined) || 0;
  if (fullCount > 0 && average > 0) {
    data.aggregateRating = {
      '@type': 'AggregateRating',
      ratingValue: (average / 10).toFixed(1),
      ratingCount: fullCount,
      bestRating: 10,
      worstRating: 1
    };
  }

  return data;
}

function sendShell(res, html) {
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    // Отдаём свежий HTML, но разрешаем CDN держать час и переспрашивать в фоне.
    'Cache-Control': 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400',
    Vary: 'User-Agent'
  });
  res.send(html);
}

// Общий обработчик: собирает метаданные конкретного типа и отдаёт оболочку.
function shellRoute(type, build) {
  return asyncHandler(async (req, res, next) => {
    if (!isBot(req)) {
      return res.redirect(302, `${CLIENT_URL}/${type}/${encodeURIComponent(req.params.id)}`);
    }

    const meta = await build(req);
    if (!meta) return next();

    let html;
    try {
      html = await getShell();
    } catch (error) {
      // Фронтенд недоступен — не показываем боту ошибку бэкенда,
      // отправляем его туда, где SPA отдаст хотя бы базовые теги.
      return res.redirect(302, meta.url);
    }

    return sendShell(res, injectMeta(html, meta));
  });
}

// GET /api/seo/shell/film/:id
router.get('/film/:id', shellRoute('film', async (req) => {
  const { id } = req.params;
  if (!OBJECT_ID.test(id)) throw new NotFoundError('Фильм не найден');

  const film = await Film.findById(id)
    .select('title year description genres runtime posterPath stats.averageCombined stats.fullCount credits')
    .lean();
  if (!film) throw new NotFoundError('Фильм не найден');

  const url = `${CLIENT_URL}/film/${film._id}`;
  const fullCount = Number(film.stats && film.stats.fullCount) || 0;
  const average = Number(film.stats && film.stats.averageCombined) || 0;
  const score = formatScore(average, fullCount);
  const description = truncate(film.description, 160)
    || `${film.title}${film.year ? ` (${film.year})` : ''} на Cinephilium: оценки по 15 критериям, рецензии и вайб сообщества.`;

  return {
    title: `${film.title}${film.year ? ` (${film.year})` : ''} — оценки и рецензии — Cinephilium`,
    description,
    url,
    image: `${apiOrigin(req)}/api/og/film/${film._id}.png?v=${Math.round(average)}-${fullCount}`,
    type: 'video.movie',
    jsonLd: filmJsonLd(film, url)
  };
}));

// GET /api/seo/shell/person/:id — id может быть ObjectId или tmdbId.
router.get('/person/:id', shellRoute('person', async (req) => {
  const { id } = req.params;
  const query = OBJECT_ID.test(id)
    ? { $or: [{ _id: id }, { tmdbId: Number(id) }] }
    : { tmdbId: Number(id) };

  const person = await Person.findOne(query).select('name originalName profilePath knownForDepartment').lean();
  if (!person) throw new NotFoundError('Персона не найдена');

  const url = `${CLIENT_URL}/person/${person.tmdbId || person._id}`;
  return {
    title: `${person.name} — Cinephilium`,
    description: `${person.name}: фильмография и оценки фильмов на Cinephilium.`,
    url,
    type: 'profile',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Person',
      name: person.name,
      url,
      ...(person.originalName ? { alternateName: person.originalName } : {}),
      ...(person.profilePath ? { image: `https://image.tmdb.org/t/p/w300${person.profilePath}` } : {}),
      ...(person.knownForDepartment ? { jobTitle: person.knownForDepartment } : {})
    }
  };
}));

// GET /api/seo/shell/studio/:id — id может быть ObjectId или tmdbId.
router.get('/studio/:id', shellRoute('studio', async (req) => {
  const { id } = req.params;
  const query = OBJECT_ID.test(id)
    ? { $or: [{ _id: id }, { tmdbId: Number(id) }] }
    : { tmdbId: Number(id) };

  const studio = await Studio.findOne(query).select('name logoPath country').lean();
  if (!studio) throw new NotFoundError('Студия не найдена');

  const url = `${CLIENT_URL}/studio/${studio.tmdbId || studio._id}`;
  return {
    title: `${studio.name} — Cinephilium`,
    description: `Фильмы студии ${studio.name}: оценки, рецензии и вайб на Cinephilium.`,
    url,
    type: 'website',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: studio.name,
      url,
      ...(studio.logoPath ? { logo: `https://image.tmdb.org/t/p/w300${studio.logoPath}` } : {}),
      ...(studio.country ? { address: { '@type': 'PostalAddress', addressCountry: studio.country } } : {})
    }
  };
}));

module.exports = router;

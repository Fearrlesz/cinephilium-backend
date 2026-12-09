// SEO-роуты: sitemap и robots.txt.
//
// Монтируются как /api/seo/*, а на домене фронтенда доступны через rewrite
// (vercel.json: /sitemap.xml → <API>/api/seo/sitemap.xml). Так файл живёт на
// основном домене — этого требует протокол sitemap: все URL внутри должны быть
// на том же хосте, что и сам файл.
//
// robots.txt существует в двух местах: статикой фронтенда (public/robots.txt)
// и здесь. Статика нужна dev-серверу и любому хостингу без rewrite, а роут —
// чтобы директива Sitemap не разъезжалась с CLIENT_URL: домен берётся из
// окружения, а не из ручной правки файла.

const express = require('express');
const asyncHandler = require('../utils/asyncHandler');
const { NotFoundError } = require('../utils/errors');
const { buildSitemaps, renderUrlset, clientBaseUrl } = require('../services/seo/sitemap');

const router = express.Router();

function sendXml(res, xml) {
  res.set({
    'Content-Type': 'application/xml; charset=utf-8',
    // Час кэша: фильмы и профили меняются нечаще, а поисковик ходит за файлом
    // регулярно. Заголовок снимает с базы почти все повторные запросы.
    'Cache-Control': 'public, max-age=3600'
  });
  res.send(xml);
}

// GET /api/seo/sitemap.xml — индекс при >45 000 URL, иначе сразу urlset.
router.get('/sitemap.xml', asyncHandler(async (req, res) => {
  const { chunks, index } = await buildSitemaps(req);
  sendXml(res, index || renderUrlset(chunks[0]));
}));

// GET /api/seo/sitemap-:n.xml — часть индекса, нумерация с единицы.
router.get('/sitemap-:n.xml', asyncHandler(async (req, res) => {
  const number = Number(req.params.n);
  const { chunks } = await buildSitemaps(req);

  if (!Number.isInteger(number) || number < 1 || number > chunks.length) {
    throw new NotFoundError('Файл sitemap не найден');
  }

  sendXml(res, renderUrlset(chunks[number - 1]));
}));

// GET /api/seo/robots.txt — та же политика обхода, что в public/robots.txt
// фронтенда, но с доменом из CLIENT_URL.
router.get('/robots.txt', (req, res) => {
  const body = [
    'User-agent: *',
    'Disallow: /admin',
    'Disallow: /profile',
    'Disallow: /reset-password',
    '',
    `Sitemap: ${clientBaseUrl(req)}/sitemap.xml`,
    ''
  ].join('\n');

  res.set({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600'
  });
  res.send(body);
});

module.exports = router;

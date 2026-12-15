// Адреса, откуда сервер может скачать картинку TMDB.
//
// В России image.tmdb.org заблокирован на уровне DNS (отдаёт 127.0.0.1),
// поэтому на хостинге в РФ прямой запрос падает. Второй кандидат — публичный
// image-прокси wsrv.nl: он забирает картинку со своих серверов и отдаёт её по
// доступному из РФ адресу. На зарубежных хостингах сработает первый адрес,
// и fallback не понадобится.

function tmdbImageCandidates(size, path) {
  const relative = `image.tmdb.org/t/p/${size}${path}`;
  return [
    `https://${relative}`,
    `https://wsrv.nl/?url=${encodeURIComponent(relative)}&output=jpg`
  ];
}

module.exports = { tmdbImageCandidates };

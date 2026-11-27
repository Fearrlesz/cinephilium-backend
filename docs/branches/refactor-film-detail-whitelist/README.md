# Ветка `refactor/film-detail-whitelist`

## Что делает

Страница фильма (`GET /api/films/:id`) больше не отдаёт документ MongoDB целиком. Ответ собирается по явному белому списку.

`FILM_DETAIL_FIELDS`:

`_id`, `tmdbId`, `title`, `year`, `posterPath`, `poster`, `description`, `genres`, `director`, `actors`, `trailer`, `likesCount`, `createdAt`.

`createdBy` в список не входит. Поля `enrichment`, `media`, `studios` зарезервированы комментарием под B-FILM и пока не отдаются.

Средние и счётчики остаются как были: `averageTechnical`, `averageRating`, `averageVibe`, `averageCombined`, `votesCount`, `vibesCount`, `fullCount`.

## Файлы

- `src/utils/filmAggregates.js` — `FILM_DETAIL_FIELDS`, `pickDetailFields`, `shapeFilmDetail`.
- `tests/film-card-fields.test.js` — проверки белого списка.
- `README.md` — описание контракта.
- `CHANGELOG.md` — запись B-FILM/2.

## Решения

- `shapeFilmDetail` собирает объект по списку, без `...film`: иначе новое поле схемы автоматически утекает в публичный ответ.
- `shapeFilmAggregates` и `FILM_CARD_STAGES` не тронуты — списки и топ работают на прежнем `FILM_CARD_FIELDS`.
- Фронтенд проверен: `createdBy` нигде не читается, удаление поля ничего не ломает.

## Тесты

```bash
node --test tests/film-card-fields.test.js
npm test
```

На момент ветки: 4/4 в файле, полный прогон — 372 теста, 0 падений.

## Контракт

`GET /api/films/:id` отдаёт только `FILM_DETAIL_FIELDS` + агрегаты. Новые публичные поля страницы фильма нужно добавлять в список явно.

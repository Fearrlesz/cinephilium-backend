# Ветка `feat/server-pagination`

## Что делает

Переводит списки на странице фильма, рецензии и очереди модерации на серверную пагинацию. Формат ответа: `{ <items>: [...], pagination: { page, limit, total, pages } }`.

- `GET /api/films/:id/ratings` — `limit` по умолчанию 20, максимум 100, сортировка `createdAt: -1`, в выборку и счётчик идёт только `weight != 0`.
- `GET /api/films/:id/users` — та же выборка оценок, лёгкая проекция для модалки «Все оценки».
- `GET /api/reviews/:filmId` — пагинация; `find` и `countDocuments` используют один и тот же фильтр видимости (admin / автор / аноним), иначе `pages` обещал бы скрытые pending.
- `GET /api/reviews/user` — пагинация своих рецензий.
- `GET /api/comments/:filmId` — старый роут: новый контракт `{ comments, pagination }`, default limit 10. Пока сохранены `Deprecation: true`, `Link ... rel="successor-version"` и `?legacy=array` для старого фронта. Удаление — ветка `chore/remove-comments-legacy`.
- `GET /api/admin/pending/comments` и `/pending/reviews` — пагинация, default 20, `try/catch-throw` убраны.
- `src/config/cors.js` — `maxAge: 600`, `optionsSuccessStatus: 204`.

## Файлы

- `src/utils/filmRatings.js` — общий `listFilmRatings`.
- `src/routes/films.routes.js`, `src/routes/reviews.routes.js`, `src/routes/comments.routes.js`, `src/routes/admin.routes.js`.
- `src/config/cors.js`.
- `tests/pagination.test.js` — 7 тестов.
- Обновлены существующие тесты, ожидавшие массивы.

## Решения

- `parsePaging`/`paginationMeta` — единственный способ листать; `limit` жёстко ограничен 100.
- Для комментариев один `rootsFilter` идёт и в `find`, и в `countDocuments`; ответы подгружаются отдельным запросом и в `total` не входят.
- Сортировка списков фиксированная (`createdAt: -1`); «сортировка оценок» — отдельная задача.
- `?legacy=array` — временный флаг обратной совместимости, а не новый контракт.

## Тесты

```bash
node --test tests/pagination.test.js
npm test
```

Покрыто: 25 оценок → 20/5 и `pages: 2`, `limit=500` → 100; видимость рецензий для анонима/автора/админа; `/reviews/user`; legacy-комментарии с заголовками и `?legacy=array`; новый `/comments`; admin pending; CORS preflight для `/api/films` и `/api/tmdb-image`.

На момент ветки: 7/7, полный прогон — 383 теста, 0 падений.

## Связанное

- Frontend-ветка `feat/server-pagination` в `cinephilium-frontend` потребляет эти контракты.
- Админ-панель во фронтенде после этой ветки показывает первую страницу очереди (20); отдельный «Показать ещё» для админки — следующий шаг.

# Ветка `fix/api-hygiene`

## Что делает

Три точечных фикса API без рефакторинга соседнего кода.

1. `GET /api/films/top` — `limit` ограничивается снизу:
   `Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 5))`.
   Раньше `?limit=-1` уходил в `$limit: -1` и Mongo отвечал 500.
2. `GET /api/films/search-by-title` — `title` проверяется на строку:
   массив или объект из query больше не доходят до `Film.findOne` с `CastError`.
   Строка обрезается до 200 символов.
3. `GET /api/tmdb/search` — закрыт авторизацией:
   - `tmdbLimiter` — 60 запросов / 15 минут по IP, стоит до `authenticate`;
   - ключ TMDB уходит заголовком `Authorization: Bearer`, без `api_key` в URL;
   - наружу отдаётся только `{ results: [{ tmdbId, title, year, posterPath, overview }] }`, максимум 20;
   - сырой JSON TMDB и ключ в ответ не попадают.

## Файлы

- `src/routes/films.routes.js` — top и search-by-title.
- `src/routes/tmdb.routes.js` — защищённый поиск.
- `src/middleware/security.js` — `tmdbLimiter`.
- `src/services/tmdb/filmPayload.js` — `searchFilms` и проекция результата.
- `tests/api-hygiene.test.js` — 4 теста.

## Решения

- `tmdbLimiter` стоит до `authenticate`: неавторизованный перебор тоже должен расходовать квоту.
- Отдельное ведро лимитера, а не общий `globalLimiter`: поиск TMDB — внешняя квота, его нельзя смешивать с обычными запросами.
- Проекция `searchFilms` фиксированная: фронту нужны только пять полей, остальное — лишняя поверхность и трафик.

## Тесты

```bash
node --test tests/api-hygiene.test.js
npm test
```

Проверяется: `top?limit=-1` → 200 и `limit: 1`; `title[]=a` → 400; `/api/tmdb/search` без токена → 401; с токеном — ровно 20 результатов, только разрешённые поля, Bearer-заголовок, в URL нет `api_key`.

На момент ветки: 4/4, полный прогон — 376 тестов, 0 падений.

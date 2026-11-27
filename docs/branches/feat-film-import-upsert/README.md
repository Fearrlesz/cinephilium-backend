# Ветка `feat/film-import-upsert`

## Что делает

Переписывает `POST /api/films/import`, чтобы повторный импорт не портил существующий фильм.

- Сборка данных TMDB вынесена в `src/services/tmdb/filmPayload.js`:
  - `fetchFilm(tmdbId)` делает два запроса — `ru-RU` (с `credits,videos`) и `en-US`;
  - ключ уходит заголовком `Authorization: Bearer`, без `api_key` в query string;
  - пустые `overview`, `release_date`, `poster_path`, `videos` не превращаются в затирающие значения;
  - `year` берётся из `release_date` по `/^(\d{4})/`, а не через `new Date`.
- Запись разделена:
  - `$setOnInsert` — только `tmdbId`, `createdBy`, `createdAt`, `poster`;
  - `$set` — только непустые `title`, `year`, `posterPath`, `genres`, `director`, `actors`, `trailer`, `description`.
- Вместо `findOne + findOneAndUpdate` — один `findOneAndUpdate` с `upsert: true`, `new: true`, `setDefaultsOnInsert: true`, `includeResultMetadata: true`.
- `E11000` при гонке не отдаётся как 500: роут дочитывает существующий документ и отвечает `200 { alreadyExists: true }`.
- Очки, событие `film_add` и достижения начисляются только при реальном создании (`lastErrorObject.upserted` / `updatedExisting === false`).
- Ответ фильма собирается по белому списку `src/utils/filmView.js`, без `createdBy`.

## Файлы

- `src/services/tmdb/filmPayload.js` — новый сервис TMDB.
- `src/utils/filmView.js` — новый белый список полей фильма.
- `src/routes/films.routes.js` — новый обработчик импорта.
- `tests/film-import.test.js` — новые тесты.
- `tests/poster.test.js` — мок переведён на `findOneAndUpdate`.
- `.env.example` — добавлен `TMDB_READ_TOKEN`.

## Решения

- `TMDB_READ_TOKEN` — отдельная переменная для v4 Read Access Token. `TMDB_API_KEY` оставлен фолбэком, но v3-ключ в `Bearer` TMDB не принимает.
- Режиссёр без плейсхолдера «Неизвестен»: пустое значение не должно затирать уже сохранённого режиссёра.
- Факт создания определяется по метаданным `findOneAndUpdate`, а не предварительным `findOne` — иначе гонка снова даёт два «создания».

## Тесты

```bash
node --test tests/film-import.test.js
node --test tests/poster.test.js tests/regression.test.js
npm test
```

На момент ветки: `tests/film-import.test.js` — 5/5, полный прогон — 368 тестов, 0 падений.

## Важно

В локальном `.env` лежит v3-ключ `TMDB_API_KEY` (32 символа, не JWT). Для Bearer-импорта нужен v4-токен в `TMDB_READ_TOKEN`. Поиск `/api/tmdb/search` на этой ветке ещё использует v3 `api_key` в query string — это вне scope импорта.

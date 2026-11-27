# Ветка `perf/film-indexes-migrations`

## Что делает

Добавляет индексы каталога `films` и минимальный идемпотентный раннер миграций.

Индексы:

- `tmdbId` — `{ type: Number, unique: true, sparse: true }`;
- `{ year: 1 }` — фильтр по годам;
- `{ genres: 1 }` — фильтр по жанру;
- `{ createdAt: -1 }` — сортировка «новые сначала»;
- `{ createdBy: 1 }` — фильтры по автору;
- `{ 'studios.studioId': 1 }` — заранее под будущее поле B-FILM.

Раннер:

- `scripts/migrate.js` + `migrations/`;
- манифест в коллекции `migrations` (`name`, `appliedAt`), уникальный индекс по `name`;
- повторный запуск пропускает уже применённые миграции;
- `--dry-run` только читает и печатает план;
- `npm run migrate`.

`migrations/001-film-indexes.js` вызывает `syncIndexes()`, логирует индексы до/после и пересоздаёт старый `tmdbId_1`, если тот был `unique` без `sparse`.

## Файлы

- `src/models/Film.js` — схема и индексы.
- `scripts/migrate.js` — раннер.
- `migrations/001-film-indexes.js` — первая миграция.
- `tests/film-indexes-migration.test.js` — 4 теста.
- `package.json` — скрипт `migrate`.

## Решения

- `syncIndexes`, а не `createIndexes`: иначе старый unique-индекс без `sparse` не заменился бы.
- `autoIndex: false` в тестах: индексы должен создавать только раннер, иначе тест не отличит миграцию от автоматики.
- `tmdbId` стал `sparse`, чтобы фильмы без TMDB не конфликтовали друг с другом.

## Проверка

```bash
npm run migrate -- --dry-run
npm run migrate
npm run migrate   # второй раз: skipped
node --test tests/film-indexes-migration.test.js
npm test
```

На момент ветки: миграционные тесты — 4/4, полный прогон — 372 теста, 0 падений.

## Explain

Синтетика 20 000 фильмов, in-memory MongoDB:

- `GET /api/films?year=2020&genre=драма` — `year` роут не читает (он знает только `yearFrom`/`yearTo`), поэтому план идёт по `genres_1`: 9333 документа, ~637 мс.
- `GET /api/films?yearFrom=2020&yearTo=2020&genre=драма` — `IXSCAN year_1`: 571 документ, ~44 мс.

Вывод: индекс `year` работает, но литеральный параметр `year` не поддерживается. Добавлять алиас — отдельное продуктовое решение, в этой ветке его нет.

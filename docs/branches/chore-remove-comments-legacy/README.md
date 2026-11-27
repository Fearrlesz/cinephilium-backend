# Ветка `chore/remove-comments-legacy`

## Что делает

Убирает временную обратную совместимость у старого роута `GET /api/comments/:filmId`:

- удалены заголовки `Deprecation: true` и `Link ... rel="successor-version"`;
- удалён флаг `?legacy=array`, возвращавший старый массив;
- роут всегда отвечает `{ comments, pagination }`, default limit — 10.

Сам роут пока остаётся: его использует старая версия фронтенда и внешние ссылки.

## Файлы

- `src/routes/comments.routes.js` — удалены заголовки и ветка `legacy=array`.
- `tests/pagination.test.js` — тест переименован, проверяются отсутствие заголовков и что `?legacy=array` больше не даёт массив.

## Решения

- Удаление отдельной веткой, а не в `feat/server-pagination`: на проде мог остаться фронт, который ещё вызывает `?legacy=array`; откат — один коммит.
- Параметр `?legacy=array` теперь просто игнорируется, а не отдаёт 400: старый клиент получит конверт и не упадёт на разборе JSON.
- Заголовки `Deprecation`/`Link` не нужны, пока роут не объявлен официально устаревшим: после удаления флага это обычный legacy-роут.

## Тесты

```bash
node --test tests/pagination.test.js
npm test
```

Проверки: default 10 и `pagination {page:1,limit:10,total:15,pages:2}`, отсутствие `Deprecation`/`Link`, `?legacy=array` → `{comments,pagination}` с 10 комментариями, `limit=500` → 100.

На момент ветки: 7/7 в файле, полный прогон — 383 теста, 0 падений.

## Важно

Ветка не задеплоена. Удаление флага безопасно только после проверки, что на проде фронтенд ходит в `GET /api/comments?targetType=film&targetId=...`, а не в старый роут с `?legacy=array`.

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

## Проверка фронтенда (`cinephilium-frontend`)

Grep по `src` (срез: `main` @ `11578b9`, рабочее дерево чистое):

- `legacy` — 1 совпадение, и оно не про API: комментарий к CSS
  `src/pages/FilmPage/FilmPage.css:322` («RATING DETAILS MODAL (legacy markup, новый стиль)»).
  Ни одного `legacy=array` в запросах нет.
- `comments/` — 5 совпадений, все мимо старого `GET`:
  `src/pages/AdminPanel/AdminPanel.jsx:72` и `:82` — `PUT /admin/comments/:id/approve|reject`;
  `src/pages/FilmPage/FilmPage.jsx:128` и
  `src/pages/FilmPage/components/CommentsSection/CommentsSection.jsx:270` — `POST /comments/:id/like`;
  `CommentsSection.jsx:160` — текстовый комментарий, а не вызов.
- Чтение комментариев идёт только через новый роут:
  `src/pages/FilmPage/hooks/useFilmData.js:64` — `GET /comments` с
  `{ targetType: 'film', targetId: filmId, page, limit: 10 }`, ответ разбирается как
  `data.items`; `CommentsSection.jsx:218` и `:235` — `GET /comments` с
  `targetType`/`targetId` (счётчик треда рецензии и его подгрузка).

Вывод: фронт не читает массив напрямую с `GET /api/comments/:filmId` и не передаёт
`legacy=array` — удаление флага и заголовков фронт не ломает.

Отдельно, вне этой ветки: `src/pages/FilmPage/FilmPage.jsx:70` постит
`api.post('/comments', { filmId, text })` — старая форма `POST` без `targetType`.
Бэкенд её понимает (`resolveTarget`, DECISION B8/compat), это не `legacy=array`,
но последний legacy-вызов на фронте; переезд на `{ targetType: 'film', targetId }`
стоит отдельной задачей.

## Важно

Проверка фронтенда выше выполнена — флаг `?legacy=array` на проде больше никто не
вызывает, удаление безопасно. Ветка не задеплоена.

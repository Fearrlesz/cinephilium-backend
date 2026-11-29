# Ветка `fix/review-like-gating`

База — `feat/film-stats` на коммите `c0b4b47`. Ветка содержит только исправление лайков рецензий и тесты к нему.

## Что делает

Закрывает `POST /api/reviews/:id/like` от лайков неопубликованных рецензий.

Раньше роут делал `Review.findById(...).select('userId likes')` без проверки `status`. Поэтому:

- лайк на `pending`/`rejected` рецензию проходил и начислял автору баллы;
- сам ответ подтверждал существование черновика по ObjectId — получался оракул для перебора.

Теперь `status: 'approved'` входит в тот же атомарный `findOneAndUpdate`, что и `$addToSet`:

```js
Review.findOneAndUpdate(
  { _id, status: 'approved', userId: { $ne: liker }, likes: { $ne: liker } },
  { $addToSet: { likes: liker } },
  { returnDocument: 'after' }
)
```

Баллы, `likesReceived` и достижения двигаются только после успешного обновления документа. Повторный лайк не начисляет баллы второй раз.

Поведение:

| Ситуация | Ответ |
|---|---|
| `approved`, первый лайк | `200`, +5 баллов (+20 для админа), `likesReceived +1` |
| `approved`, повторный лайк | `200 {liked:true, likes:N}`, без начисления |
| `pending`, `rejected` или нет рецензии | `404 NOT_FOUND` (статус не раскрывается) |
| автор лайкает свою рецензию | `400` |

## Файлы

- `src/routes/reviews.routes.js` — атомарная проверка статуса и идемпотентный повторный лайк.
- `tests/review-gating.test.js` — четыре теста на лайки: pending, rejected, approved, повторный.
- `tests/concurrency.test.js` — пять параллельных лайков: все `200`, но автор в `likes` один.
- `tests/counters.test.js` — мок `Review.findOneAndUpdate` под новый контракт.
- `CHANGELOG.md` — запись `B4/review-like-gating`.

## Решения

- 404 для `pending`/`rejected` выбран, чтобы статус не отличался от несуществующей рецензии. Ответ и текст ошибки совпадают.
- Повторный лайк отдаёт идемпотентный `200`, как `POST /api/films/:id/like`; прежний `400` отменён.
- Вместо устаревшего в Mongoose 9 `new: true` используется `returnDocument: 'after'` — поведение то же, без deprecation-warning.
- `addPoints` вызывается только после успешного `findOneAndUpdate`, поэтому повторный лайк не создаёт второй Action.

## Тесты

```bash
node tests/review-gating.test.js   # 19/19
node tests/concurrency.test.js     # 14/14
node tests/counters.test.js        # 15/15
```

Тесты поднимают `mongodb-memory-server`; отдельный mongod на `127.0.0.1:27017` не нужен. В среде с запретом pipe-спавна их нужно запускать с полным доступом — иначе `spawn EPERM`.

## Важно

`POST /api/comments/:id/like` (`src/routes/comments.routes.js:313`) по-прежнему не проверяет `status` комментария и на повторный лайк отдаёт `400`. Это отдельная задача, в эту ветку не входит.

## Коммит с фиксом

`406e902` — `fix(reviews): лайк только одобренной рецензии`.

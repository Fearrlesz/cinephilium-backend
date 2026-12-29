# Контекст проекта для следующего агента

**Дата среза:** 15.12.2026  
**Версия:** 6.2.0  
**Ветка:** `main`  
**Репозиторий:** https://github.com/Fearrlesz/cinephilium-backend  
**Фронтенд:** https://github.com/Fearrlesz/cinephilium-frontend

Этот файл — не changelog и не README. Это рабочая карта: что за проект, как он устроен,
что уже сделано в P1/B1, какие решения зафиксированы и что нельзя сломать. Если ты
пришёл сюда без контекста — читай сверху вниз, затем README и CHANGELOG.

---

## 1. Что это за проект

**Cinephilium** — сайт, где фильмы оценивают не одной цифрой, а 15 критериями в 5 блоках
плюс субъективный «вайб». Из критериев считается `technicalScore` (10–100), из него и
вайба — `combinedScore` (10–100).

- Бэкенд: Node.js + Express 5 + MongoDB (Mongoose 9), JWT, bcrypt, TMDB.
- Фронтенд: отдельный репозиторий, React 18 (CRA 5), Vercel.
- Прод: Layero (API, РФ), MongoDB Atlas, Vercel (фронт).
  TMDB API с Layero идёт через релей `api/tmdb-relay` на Vercel (`TMDB_RELAY_URL`
  или выводится из `CLIENT_URL`), фолбэк — DoH через системный DNS (`src/utils/dohFetch.js`).
- Документация версии: backend `README.md` / `CHANGELOG.md` (сейчас 6.2.0).

### Ключевые продуктовые правила

- Регистрация только по инвайт-коду (режим `invite`), без почты и SMTP.
- Оценки, рецензии и комментарии привязаны к пользователю; рецензии/комментарии
  проходят модерацию (`pending` → `approved` / `rejected`).
- Есть анти-накрутка: IP-лимиты, `weight` голоса, детектор ферм.
- Геймификация: баллы, достижения, топ пользователей.

---

## 2. Текущее состояние (что уже произошло)

1. **P1/B1 — двухступенчатая оценка — реализован в этой ветке.**
   - vibe-оценка (одна цифра) → позже апгрейд до полной (15 критериев) на той же записи.
2. **Миграция P1 применена на проде 29.10.2026 (успешно).**
   - Старым `Rating` проставлен `completeness: 'full'`.
   - Всем `User` проставлен `counters.vibes: 0` (если поля не было).
   - Повторно запускать не нужно; скрипт идемпотентен, но смысла нет.
3. **Фронтенд ещё не обновлён под vibe/full.** Это следующая задача (F1).
4. **B2 — агрегаты фильмов — реализован в этой ветке.**
   - Средний вайб считается по **всем** оценкам; `averageTechnical` и `averageCombined` —
     только по `completeness: 'full'`. Vibe-ноль больше не «отравляет» техническое среднее.
   - Три счётчика: `votesCount` (vibe + full), `vibesCount`, `fullCount`.
   - В топах участвуют только те, у кого есть число по оси; `total` в топе считает
     участников. Каталог `/films` по умолчанию показывает все фильмы; с 6.0 он
     фильтруется по `q/genre/yearFrom/yearTo/rated`, `sort=new` — по дате.
   - Отличие намеренное: страница фильма отдаёт `0` как маркер (язык B1), списки и топы —
     `null`, чтобы старый фронт рисовал «—», а не красное «0.0» (DECISION B2/6.1).
5. **B3 — гейтинг комментариев — реализован в этой ветке.**
   - `POST /api/comments` (и корневой комментарий, и ответ) требует оценки фильма —
     любой, vibe или full. Нет оценки → `403 RATING_REQUIRED_FOR_COMMENT`.
   - Проверка стоит до валидации тела и до модерации; лайки не гейтятся.
   - `weight: 0` считается оценкой (гейтинг про «смотрел ли»); админ не исключение.
   - Отдельного `can-post` нет: фронт смотрит на `userRating` в `GET /films/:id`.
   - Legacy-комментарии не тронуты и не помечены, миграции нет (`DECISION B3/1A`).
   - Хелпер `src/utils/ratingGate.js` параметризован по `completeness` — B4 попросит `'full'`.
6. **B4 — гейтинг рецензий — реализован в этой ветке.**
   - `POST /api/reviews` требует `completeness: 'full'`; иначе
     `403 FULL_RATING_REQUIRED_FOR_REVIEW`. Гейт до валидации тела и до модерации.
   - `ratingId` из тела **игнорируется**: сервер берёт `_id` своей оценки (B4/1A).
     Проверка «чужая оценка» удалена как невозможная.
   - `isSpoiler` — новый флаг в `Review`, `default: false`, отдаётся везде, включая
     профиль (там поля перечисляются руками!). Фильтра `?spoiler` на бэке нет (B4/4).
   - В админ-очереди спойлер отдаётся полным текстом (B4/5).
   - Минимум текста **остался 350**: понижение до 10 отклонено заказчиком (B4/2).
   - Миграция не нужна (B4/migration).
7. **B5 — дневник просмотров (Watch) — реализован в этой ветке.**
   - Новая коллекция `watch`, НЕ поле в `Rating`: записей на фильм может быть много
     (пересмотры). Не «упрощать» обратно в `Rating.watchedAt` — это откат идеи.
   - `POST /api/watches` не гейтится; `watchedAt` в прошлом — норма, в будущем — 400;
     `isRewatch` ручной; теги без модерации (лимиты в роуте).
   - `counters.watches` (создание/удаление) + `User.diaryPrivate`; миграция
     `scripts/migrate-b5-watches.js` **нужна** (в отличие от B4).
   - Публичный дневник по умолчанию, закрывается через `PATCH /api/watches/settings`;
     `watchesCount` на фильме считает все записи, включая `weight: 0` (B5/6).
   - Связь с оценкой/рецензией — только явный `watchId` (B5/2); автосоздания записи
     при оценке НЕТ (B5/8); события в ленту нет (B5/5).
8. **B-PRIVACY — приватность профиля и ленты — реализован в этой ветке.**
   - Два независимых флага: `User.privacy.hideProfile` и `hideFromFeed`.
     Управление — `GET/PUT /api/users/me/privacy`, лог в `PrivacyChangeLog` (TTL 180 дней).
   - Скрываются только личные разделы: дневник, оценки, достижения. Рецензии
     и комментарии остаются видимыми (C2), оценки скрытого — в агрегатах (F1).
   - `GET /api/users/:id` и `/nickname/:nickname` отдают заглушку
     `{ id, nickname, avatar, isHidden: true }`; `/achievements` и `/:id/watches` — 404.
   - `GET /api/events` фильтрует по `Event.userId` (вариант A), `GET /api/top/users`
     исключает скрытых.
   - Retro-fit B5: публичный дневник гейтится `canViewProfile` (404), но
     `POST/DELETE`, `GET /api/watches/me` и `GET /api/watches/:filmId/count` — нет.
   - Миграции: `scripts/add-privacy-fields.js` и `scripts/add-event-userid.js` —
     **обе нужны** до деплоя.
9. **B6 — watchlist («хочу посмотреть») — реализован в этой ветке.**
   - Отдельная коллекция `watchlistitem`: **одна** запись на пару user+film (unique),
     не массив в `User` — иначе ломаются пагинация, populate и лимиты.
   - `POST` идемпотентен (первое — 201, повтор — 200), `DELETE` идемпотентен (всегда
     200 `{ inWatchlist: false }`, без `{ deleted }` и без 404 на «уже удалено»).
   - Публичный список `GET /api/users/:id/watchlist` гейтится `canViewProfile` → 404;
     свои эндпоинты и `check` — нет.
   - Не влияет на достижения (2A) и не создаёт событие; создание `Watch` не удаляет
     фильм из watchlist (3B).
   - Лимитер `watchlistLimiter`: 200/час **на аккаунт** (ключ `userId`, после authenticate).
   - `counters.watchlist` считается в `counterMaintenance` (иначе reconcile обнулит!).
   - Миграция `scripts/add-watchlist-counters.js` — нужна до деплоя.
10. **B7 — сердечко фильма — реализован в этой ветке.**
   - Коллекция `filmlike`: **одна** запись на пару user+film, `weight` — снимок
     `trustWeight` на момент лайка (тот же паттерн, что `Rating.weight`).
   - `POST /api/films/:id/like` = «поставить», `DELETE` = «снять»; оба идемпотентны.
     Это не toggle: иначе два одновременных `POST` давали бы разный результат в
     зависимости от планировщика (см. DECISION B7/1A).
   - **Два разных числа:** `Film.likesCount` (публичный агрегат, только `weight > 0`)
     и `User.counters.filmLikes` (личный счётчик, включая `weight: 0`). Не путать.
   - `GET /api/users/:id/likes` гейтится `canViewProfile` → 404; `/me/likes` — нет.
   - `likeLimiter`: 200/час на IP; событие не создаётся; достижения не затрагиваются.
   - `flag-sybil-accounts.js` теперь трогает 4 места и **пересчитывает** `likesCount`
     затронутых фильмов (не инкремент) — идемпотентно. Stats пересчитывается явным
     bulk-проходом (B3/sybil-batching, см. п. 19).
   - Миграции `add-film-likes-fields` и `reconcile-film-likes` — до деплоя.
11. **B8 — полиморфные комментарии (фильм | рецензия) — реализован в этой ветке.**
   - `Comment.targetType` (`film`/`review`) + `targetId`; `filmId` остаётся legacy-полем
     и заполняется сервером (у review — из рецензии). Не удалять: по нему работают
     старый роут, профиль и агрегаты.
   - POST без `targetType` считается `film` (совместимость со старым фронтом).
   - Гейтинг B3 — **только** для `targetType: 'film'`; комментарий к рецензии оценки
     не требует. Премодерация `pending` — для обоих типов.
   - Черновик/отклонённая рецензия: посторонним `404`, автору и админу
     `403 REVIEW_NOT_PUBLISHED`.
   - Старый `GET /api/comments/:filmId` — только комментарии к фильму (иначе треды
     рецензий протекают: у них `filmId` тоже заполнен).
   - Чтение терпит немигрированные документы: отсутствующий `targetType` = `film`.
   - `parentId`: тот же target, родитель `approved`, один уровень вложенности.
   - Событие в ленту — только для комментариев к фильму (B8/7B).
   - Миграция `scripts/migrate-comment-target.js` — до деплоя.
12. **B9 — вкладки профиля и закреплённое достижение — реализован в этой ветке.**
   - `GET /api/users/:id` — только карточка `{ user: { …, counters, pinnedAchievement,
     achievementsCount } }`. Массивы `ratings`, `reviews`, `comments`, `watches`,
     `achievements` удалены (DECISION B9/1B) — осознанно ломающее изменение.
   - Вкладки `GET /api/users/:id/{ratings,reviews,comments}` — `{ items, pagination }`,
     `canViewProfile` → 404, статус-фильтр (approved для чужих, всё для владельца/админа).
     `:id = me` работает для всех трёх.
   - `/ratings` — все оценки (vibe + full) с `completeness`;
     `?sort=new|old|high|low`, default `new`, неизвестный → `new`; `high/low` по
     `combinedScore`, vibe после full. `counters.ratings` (только full) не равен
     `pagination.total` (все) — намеренно.
   - `/comments` — оба `targetType`; у review-комментария `target` — популенная рецензия,
     у film — `null`.
   - `User.pinnedAchievement: String | null` (без индекса) + `PUT/GET
     /api/users/me/pinned-achievement`; `400 ACHIEVEMENT_NOT_EARNED` для неполученного;
     потерянное достижение читается как `null` с `[WARN]`.
   - Миграция `scripts/add-pinned-achievement.js` — нужна до деплоя.
   - **585 тестов, все зелёные** (см. §8).

13. **6.0 — серверные фильтры каталога — реализованы в этой ветке.**
    - `GET /api/films` принимает `q` (экранированный regex по `title`, до 100),
      `genre` (значение `Film.genres`), `yearFrom/yearTo`, `rated`
      (`with|without`, также `1|0`), `sort` (`technical|vibe|combined|new|title`),
      `page`, `limit` (1..100). `pagination.total` считается после фильтров.
    - Ответ: `{ films, pagination: {page,limit,total,pages}, sort }`.
    - `GET /api/films/facets` → `{ genres: [{value,count}], years: {min,max} }`;
      объявлен **до** `/:id`, иначе `facets` перехватывается как id.
    - Регулярка экранируется через `escapeRegex`; фильтр по рейтингу —
      `stats.votesCount > 0` / `= 0` (C1/stats, п. 18).
    - С 16.12.2026: `rated=2` (`many|more`) и `minVotes=N` — порог
      `stats.votesCount >= N` («больше одной оценки» = `minVotes=2`).
    - Тесты: `tests/catalog-filters.test.js` — 7/7.

14. **6.0.2 — отмена вайба — реализована в этой ветке.**
    - `DELETE /api/ratings/:id` (auth, `writeLimiter`): только владелец и
      `completeness: 'vibe'`; full → `400 FULL_RATING_CANNOT_BE_CANCELLED`,
      чужая/нет → `404 NOT_FOUND`.
    - Удаляет `Rating`, `Action` `rating`, `Event` `vibe` с
      `contentId = ratingId`; отвязывает `Watch.ratingId`; `counters.vibes -1`,
      `totalPoints -2`; ответ `{ deleted: true, filmId }`.
    - Событие `vibe` хранит `metadata.vibe` (1–10), `score: null`; фронт
      показывает `вайб N`, а не generic-фразу.
    - Тесты: `tests/vibe-rating.test.js` — 17/17 (отмена, full-запрет, чужая).

15. **C-1 — приватность Rating — реализована в этой ветке.**
    - `Rating.ip` → `select: false`; антифрод продолжает писать его, но читается
      только явно: `.select('+ip')`.
    - Публичные ответы больше не спредят `toObject()`: `utils/ratingView.js`
      (`toPublicRating`, `REVIEW_RATING_SELECT`) в `ratings.routes.js` (vibe,
      повторный vibe, full, `/user`, `/:id/details`) и `films.routes.js`
      (`userRating`). Владельцу `ip`/`weight` тоже не отдаются.
    - `Review.ratingId` populate'ится с явным select (4 места в
      `reviews.routes.js` + `utils/profileTabsQuery.js`), рецензии отдаются
      через `utils/reviewView.js#toPublicReview`.
    - Тесты: `tests/rating-privacy.test.js` — 5/5: рекурсивный обход JSON всех
      11 публичных ответов на ключи `ip`/`weight`/`vibeCreatedAt` и значение IP,
      сохранность контракта фронта (scores/blockWeights/nickname), `ip` в БД.

16. **C-2 — подделка заголовков в лимитерах — реализована в этой ветке.**
    - `clientIp()` больше не читает `cf-connecting-ip`/`x-real-ip` слепо: заголовок
      принимается только если адрес соединения (`req.ip`) лежит в сетях этого прокси.
    - Cloudflare — по встроенному `CLOUDFLARE_PROXY_CIDRS` (update при новых сетях),
      свой nginx — по `TRUSTED_PROXY_CIDRS` (по умолчанию пусто, `x-real-ip` никому
      не верим). Во всех прочих случаях ключ — `req.ip`.
    - `createClientIp({ trustedProxyCidrs })` — фабрика для тестов/нестандартных прокси.
    - `trust proxy` остаётся `1`: поднимать нельзя, иначе ключ станет клиентским XFF.
    - Тесты: `tests/rate-limit-ip.test.js` — 15/15 (без Mongo), включая интеграцию с
      настоящим `express-rate-limit`: ротация cf-заголовков с одного IP даёт 429.

17. **C-3 — гонки при начислениях — реализована в этой ветке.**
    - Награда выдаётся только по переходу, который подтверждает сама БД:
      `Action` с уникальным индексом `{userId, actorId, refId, type}` делает
      `addPoints` идемпотентным (возвращает `true`/`false`), +8 за апгрейд vibe → full
      имеет отдельный тип `rating_upgrade`.
    - Оценки пишутся через `upsertRating()` (`ratings.routes.js`) с
      `includeResultMetadata`; начисление — только при `updatedExisting === false`,
      апгрейд — отдельным `findOneAndUpdate({ completeness: 'vibe' })`.
    - `admin.routes.js`: переход статуса через `findOneAndUpdate({ status: { $ne: ... } })`;
      повторное одобрение не платит, отклонение одобренного снимает баллы, счётчик
      и событие (`removePointsByAction` + `Event.deleteMany`).
    - Лайки — `$addToSet` в одном запросе с условиями «не свой» и «не лайкал»;
      баллы/счётчик только победителю.
    - `updateAchievements` — `$addToSet` + очередь на пользователя (`inUserQueue`),
      события `achievement` только для реально новых.
    - На существующей базе перед деплоем: `node scripts/dedupe-actions.js`
      (dry-run; `--apply` чистит дубли и вычитает лишние баллы).
    - Тесты: `tests/concurrency.test.js` — 14/14 на `mongodb-memory-server`,
      `Promise.all` по 5 параллельных запросов на каждый сценарий.

18. **C1/stats — денормализация статистики фильма — реализована в этой ветке.**
    - `Film.stats` (`filmStatsSchema`, `defaultStats()`): средние
      `averageTechnical`/`averageCombined`/`averageVibe`, счётчики
      `votesCount`/`vibesCount`/`fullCount`, `updatedAt` и `revision`;
      индексы `stats.averageTechnical`+`stats.votesCount`,
      `stats.averageCombined`+`stats.votesCount` и
      `stats.averageVibe`+`stats.votesCount` (по убыванию). `revision` —
      `select: false`, для CAS.
    - `src/utils/filmStats.js`: `computeFilmStats` (агрегация `Rating` с
      `weight > 0`; техническое/комбинированное — только по `full`),
      `recomputeFilmStats` (revision-CAS), `recomputeFilmStatsFor` (батч),
      `reconcileFilmStats` (dry-run/apply, revision-CAS, прогресс каждые 1000
      фильмов, счётчики films/mismatched/fixed).
    - Хуки `Rating`: post `save`/`findOneAndUpdate`/`findOneAndDelete`/`insertMany`;
      pre/post query-middleware для `updateOne`/`updateMany`/`deleteOne`/
      `deleteMany` — filmId собирается `distinct('filmId', filter)`, ошибки
      пересчёта только логируются и не валят запись.
    - `src/utils/filmAggregates.js`: вместо `RATINGS_LOOKUP`, `FULL_RATINGS`,
      `VIBE_RATINGS`, `FILM_STATS_STAGES` — `FILM_CARD_PROJECTION`,
      `FILM_DETAIL_PROJECTION`, `FILM_CARD_STAGES` и `participantFilter(sortField)`
      (`{ 'stats.<field>': { $gt: 0 } }`).
    - `films.routes.js`: `/top`, `/:id` и каталог читают `stats.*`; `rated`
      фильтруется по `stats.votesCount`, сортировка — по `stats.*` до `$facet`;
      `total`/`vibeTotal` — `countDocuments`, без `$lookup`.
    - Миграция `002-film-stats` — **только индексы** (dry-run: `diffIndexes` +
      reconcile в режиме отчёта; apply: `diffIndexes()` в лог + `syncIndexes()`,
      без материализации stats). Материализация — отдельная команда
      `npm run reconcile:film-stats` (`--dry-run`), после миграции и по cron.
    - Тесты: `tests/film-stats.test.js` — 10/10 (create/update/delete/reconcile,
      дрейф на 3 фильмах, прогресс, гонка с параллельным recompute,
      detail/каталог/топ/unrated, bulk + skip-хук), `tests/film-aggregates.test.js` — 14/14,
      `tests/film-indexes-migration.test.js` — 6/6 (ожидает
      `['001-film-indexes','002-film-stats']`; apply не трогает stats, dry-run
      показывает отчёт reconcile).
 19. **B3/sybil-batching — явный батч-пересчёт stats в анти-накрутке — эта ветка.**
    - `flagSybilAccounts`: `Rating.distinct('filmId', filter)` **до** апдейта,
      затем `Rating.updateMany(..., { [SKIP_FILM_STATS_HOOKS]: true })`, затем
      `recomputeFilmStatsBulk` пачками по 500. `FilmLike` — так же для `likesCount`.
    - `unflagAll`: страницы distinct filmId через агрегацию с курсором `$gt`
      (`filmIdPages`), на страницу — `updateMany` со skip-хуком и bulk stats.
      Каталог целиком в памяти не держится.
    - Отчёт: `counts: { ratingsUpdated, filmsRecomputed, failed }`; `--dry-run`
      показывает `planned` до изменений; `--progress-every=N` — размер страницы
      и частота прогресса. `reconcile-film-likes.js` читает `Film` курсором.
    - `Rating` pre/post хуки понимают `SKIP_FILM_STATS_HOOKS`; по умолчанию
      поведение прежнее (тест «300 фильмов — одна агрегация» остаётся зелёным).
 20. **B4/reconcile-cas — сверка stats вне миграции — эта ветка.**
    - `reconcileFilmStats` читает `stats.revision` вместе с документом (сырая
      коллекция: `revision` — `select: false`), пересчитывает и пишет под
      `{ _id, ...revisionCasFilter(revision) }` с `$inc: { 'stats.revision': 1 }`.
      Проигранный CAS не ошибка: конкурентный `recomputeFilmStats` уже записал
      более новый снимок, поэтому `fixed` не растёт.
    - Расхождение — только фактическое несовпадение `sameStats`; `fixed` — только
      при `modifiedCount > 0`. Прогресс (`progressEvery`, по умолчанию 1000)
      печатает films / расхождений / исправлено.
    - Миграция `002-film-stats` больше не материализует stats: на 50k фильмов это
      десятки минут в деплое. Её dry-run оставляет отчёт reconcile (ничего не
      пишет), apply — только индексы. Материализация:
      `npm run reconcile:film-stats -- --dry-run` → `npm run reconcile:film-stats`.
    - Тесты: `tests/film-stats.test.js` — 10/10 (включая гонку: параллельный
      recompute во время reconcile не затирается), `tests/film-indexes-migration.test.js`
      — 6/6 (apply 002 не трогает испорченный stats; dry-run показывает
      `mismatched=1`, `fixed=0`).

 21. **F-AUTH — вход не блокирует сайт, сессия переживает F5 — эта ветка.**
     - `utils/cookies.js`: refresh-cookie ставится с `Partitioned`, когда
       `SameSite=None` (CHIPS). Без этого Chrome режет стороннюю cookie фронта
       (vercel.app) к API (onrender.com): `/auth/refresh` не получает токен,
       сессия «теряется» через 15 минут. Новая env `COOKIE_SAMESITE=lax|strict|none`
       — для схемы «один origin» (rewrite `/api` на фронте). `None` без `Secure`
       понижается до `Lax` с предупреждением в лог.
     - `JWT_ACCESS_TTL` по умолчанию `12h` (было `15m`): запас для браузеров,
       которые блокируют сторонние cookie полностью (Safari ITP, Firefox ETP).
     - `/api/auth/refresh` стал скользящим: `expiresAt` сессии продлевается
       вместе с `tokenHash`, cookie переставляется с новым `Max-Age` — срок
       считается от последней активности, а не от логина.
     - Тесты: `tests/auth-cookie.test.js` — 3/3 (прод-атрибуты cookie,
       продление `expiresAt` и `Max-Age`, TTL 12 ч); `tests/auth-refresh.test.js`
       обновлён — 13/13.
     - Деплой: если в Render задан `JWT_ACCESS_TTL=15m`, заменить на `12h` или
       удалить переменную. Если фронт проксирует `/api` на свой origin —
       поставить `COOKIE_SAMESITE=lax`: cookie станет first-party и переживёт
       любые блокировки сторонних cookie.

 22. **B10 — рекомендации везде: похожее, гость, карта вкуса — эта ветка.**
     - `GET /api/films/:id/similar?limit=12` — item-to-item. Вектор фильма
       (`features.extractFilmFeatures` + `buildVector`) считается против снимка
       каталога: IDF по всем фильмам строится один раз и живёт 10 минут
       (`config.similar.catalogTtlMs`). Score = `0.8 * косинус + 0.2 * популярность`,
       где популярность — байесовская по `stats`, а не по лайкам. Фильмы без
       голосов (`votesCount = 0 && vibesCount = 0`) в основную корзину не
       попадают — только добором по популярности, иначе холодный каталог
       «похожих» состоял бы из случайных пустышек. Авторизованному вычитаются
       уже оценённые и просмотренные (`meta.excluded`). `reasons` — до 3 строк:
       `тот же режиссёр` / `общий актёр` / `общий сценарист` / `общий композитор` /
       `жанр: драма` / `1990-е`.
     - `GET /api/recommendations/guest?limit=12` — публичный, без токена.
       Байесовская популярность × жанровый MMR (`lambda = 0.7`, штраф за жанр
       сверх 2 в выдаче). Ответ безличный: ни `userId`, ни профиля, ни
       предсказаний — только `{ film, score, reasons }`. `Cache-Control:
       public, max-age=600`.
     - `GET /api/recommendations/profile-summary` — «карта вкуса» владельца:
       топ-5 жанров, топ-5 людей (режиссёры/актёры), топ-3 десятилетия, средний
       балл, `generousGenre` / `strictGenre` (жанр с ≥ 3 оценками). Порог
       `minRatings = 10`; ниже — `remainingForPersonal` для прогресса в профиле.
     - Кэши (`services/recommendations/cache.js`): пул «похожих» 1 ч / 500
       ключей, гостевая выдача 10 мин / 8, карта вкуса 5 мин / 500, снимок
       каталога 10 мин. Персональные ответы всегда `no-store`; гостевые —
       публичный кэш; `/similar` для авторизованного — `private, no-store`.
       `X-Recommendation-Cache: hit|miss` для отладки.
     - Инвалидация не блокирует запись: `attachRecommendationInvalidation`
       вешается на `res.once('finish')` в `POST /api/ratings` и
       `DELETE /api/ratings/:id` и сбрасывает пул «похожих» по `filmId`,
       гостевую выдачу и кэш весов; `saveFeedback`/`undoFeedback` делают то же.
       Оценка нового фильма влияет на выдачу сразу, без ожидания TTL.
     - Приватность: «похожее» считается по агрегированным `stats` фильма, не по
       индивидуальным оценкам, поэтому скрытые профили на него не влияют.
     - Тесты: `tests/similar-films.test.js` (7), `tests/profile-summary.test.js`
       (5), `tests/guest-recommendations.test.js` (6) — включая рекурсивную
       проверку отсутствия личных полей в гостевом ответе. Замер p95:
       `node scripts/bench-recommendations.js` (не входит в `npm test`).
     - Миграций нет: новых полей в схемах не появилось.

 23. **Защита Layero и удобство подбора фильмов — 16.12.2026.**
     - `GET /api/films`: `rated=2`/`many`/`more` и `minVotes=N` → `votesCount >= N`
       («больше одной оценки» — минимум две). `rated=1|0` без изменений.
     - `GET /api/search` принимает `genre/yearFrom/yearTo/rated/minVotes` и
       применяет их только к фильмам (люди/студии не фильтруются). Разбор —
       `parseFilmFilter` в `services/search.js`, тот же контракт, что у каталога.
     - In-process кэш `searchAllCached` (TTL 60 с, до 300 ключей, ключ включает
       origin и фильтры; параллельные одинаковые запросы делят Promise).
       `POST /api/films/import` сбрасывает `clearSearchCache()` вместе с фасетами.
     - Тесты: `tests/catalog-filters.test.js` — 7/7, `tests/search.test.js` — 14/14.
     - Миграций нет.

> Важно: миграция уже прошла. Не запускай её на проде «на всякий случай». Для проверки
> достаточно `countDocuments` из §7.

---

## 3. Стек и запуск

| Слой | Что используется |
|---|---|
| Runtime | Node.js >= 20.19 |
| HTTP | Express 5.3 |
| БД | MongoDB + Mongoose 9 |
| Авторизация | JWT HS256: access 12 ч (JWT_ACCESS_TTL) + refresh 30 дней (скользящий) в HttpOnly cookie; в проде SameSite=None + Secure + Partitioned |
| Пароли | bcryptjs |
| Валидация | express-validator + ручные проверки |
| Безопасность | helmet, express-rate-limit, NoSQL-санитайзер, CORS |
| Сжатие | `compression` (gzip JSON) |
| Внешние API | TMDB (поиск/импорт), прокси постеров |
| Тесты | `node:test`; B1-тесты — `mongodb-memory-server` |

Локальный запуск:

```bash
npm ci
cp .env.example .env      # заполнить секреты
npm start                 # http://localhost:3000/api/health
npm test                  # нужен MongoDB на 127.0.0.1:27017
npm run test:vibe         # только B1, поднимает in-memory MongoDB
```

Обязательные env: `MONGODB_URI`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`,
`ADMIN_SECRET_KEY` и хотя бы один из `TMDB_API_KEY` / `TMDB_READ_TOKEN`.
Полный список — `.env.example`.

Деплой: Layero (RF) или Render/любой Node-хостинг, Build `npm ci --omit=dev` (иначе
поставится dev-зависимость `mongodb-memory-server`), Start `npm start`. Env для прода:
`NODE_ENV=production`, `COOKIE_SECURE=true`, `CORS_ORIGIN=https://<фронт>`,
`CLIENT_URL=https://<фронт>`. Для Layero релей TMDB берётся из `CLIENT_URL`
(`<origin>/api/tmdb-relay`), переопределяется `TMDB_RELAY_URL`.
`JWT_ACCESS_TTL` оставить `12h` (или не задавать). Если фронт и API на разных
доменах, refresh-cookie — сторонняя: `SameSite=None + Secure + Partitioned`
(CHIPS, поддерживают Chrome/Edge); Safari/Firefox её всё равно порежут, поэтому
надёжнее отдавать `/api` с того же origin (rewrite на Vercel) и ставить
`COOKIE_SAMESITE=lax`.

---

## 4. Архитектура бэкенда

```
src/server.js          env → Mongo.connect → app.listen, при ошибке exit 1
src/app.js             сборка Express
src/config/            env.js, cors.js, scoring.js
src/middleware/        auth.js, security.js, errorHandler.js, validate.js
src/models/            User, Invite, ContactRequest, Film, Rating, Review, Comment,
                       Event, Action, Session
src/routes/            auth, films, comments, reviews, ratings, users, admin,
                       tmdb, events, top, contact
src/utils/             jwt, cookies, tokens, counters, poster, errors, achievements,
                       validate, helpers, points, telegram, counterMaintenance,
                       asyncHandler
api/tmdb-image.js      прокси постеров (Express + Vercel)
scripts/               миграции и обслуживание
tests/                 node:test
```

Порядок middleware в `src/app.js` (важен):

1. `cors` — до всего;
2. `helmet`;
3. `compression` — gzip JSON, картинки не трогает;
4. прокси постеров `/api/tmdb-image` и алиас `/api/poster/:size/*` — до общего лимита,
   со своим `imageLimiter` (1200/мин); отдаёт `Access-Control-Allow-Origin` (нужен
   canvas в шеринг-карточке) и **дополняет** `Vary`, а не перезаписывает его:
   `Vary: Origin` от `cors` терять нельзя, иначе ответ без ACAO уезжает в кэш
   браузера на год (`immutable`) и ломает последующие CORS-загрузки (фикс кэша постеров).
   Ошибки прокси — `Cache-Control: no-store`;
   **DECISION: AVIF в прокси отключён.** На Render 0.1 vCPU холодное AVIF-кодирование
   (effort 4) одного постера w500 занимает ~13.7 с против ~0.37 с на обычной машине,
   а `sharp.concurrency(1)` сериализует кодирование. Страница фильма (20–30 постеров)
   выжигала всю квоту CPU на минуты: JSON-запросы и TMDB-фетчи ждали, 8-секундные
   таймауты TMDB давали 502 «сервис недоступен». Отдаём webp/jpg: `auto` по Accept
   выбирает webp (avif-клиенты его тоже понимают), `fmt=avif` — псевдоним webp,
   чтобы не ломать закэшированные ссылки. Одновременных кодирований не больше двух;
   сверх лимита отдаётся исходный JPEG (`public, max-age=180`), а не растёт очередь;
5. `globalLimiter` (200/мин на IP);
6. `express.json({ limit: '100kb' })`;
7. `cookieParser()`;
8. `noSqlSanitizer` — после парсинга;
9. роуты;
10. health (`/api/health`) и корень `/`;
11. `notFoundHandler` → `errorHandler`.

`app.set('trust proxy', 1)` — ровно один хоп: `req.ip` это последняя запись
`x-forwarded-for`, её дописывает edge Render; клиентские записи левее не учитываются.
Поднимать число нельзя (C-2). Лимиты считают IP через `clientIp()`, и заголовки
прокси принимаются только от проверенного адреса соединения:
`cf-connecting-ip` — если `req.ip` в сетях Cloudflare (`CLOUDFLARE_PROXY_CIDRS`),
`x-real-ip` — если `req.ip` в `TRUSTED_PROXY_CIDRS` (свой nginx, по умолчанию пусто).
Во всех остальных случаях ключ — `req.ip`: подделать его заголовком нельзя.

### Формат ошибок

`{ "error": { "code", "message", "details?" } }`. Исключение — прокси постеров:
`{ "error": "строка" }`.

---

## 5. Модель данных (самое важное)

### User

- `nickname` (unique), `password` (bcrypt), `email` (optional, legacy), `telegram`,
  `avatar`, `isAdmin`, `invitedBy`, `passwordReset`, `totalPoints`,
  `counters`, `privacy`, `achievements`, `consent`, `registeredIp`, `trustWeight`, `flagged`,
  `diaryPrivate` (B5: закрытый дневник), `vibeWindow` (служебное, `select: false`).
- `privacy` (B-PRIVACY): `hideProfile` и `hideFromFeed` — независимые флаги, default false.
- `counters`: `ratings`, `vibes`, `reviews`, `reviewsApproved`, `comments`,
  `commentsApproved`, `filmLikes`, `watches`, `watchlist`, `followers`, `following`,
  `likesReceived`.
- `counters.ratings` — **только полные** оценки; `counters.vibes` — **только текущие**
  vibe-оценки (при апгрейде уменьшается); `counters.watches` — **все** записи дневника,
  включая пересмотры.

### Rating (главный объект P1)

| Поле | Смысл |
|---|---|
| `userId`, `filmId` | пара уникальна (`{userId, filmId}` unique) |
| `completeness` | `'vibe'` или `'full'`, default `'full'` |
| `vibe` | 1..10, обязателен всегда |
| `scores` | 15 критериев; у vibe отсутствует |
| `genrePreset`, `blockWeights` | только у full |
| `technicalScore`, `combinedScore` | 10..100 у full; `0` у vibe |
| `textReview` | короткий текст к оценке (<=2000), только full |
| `weight` | 0..1, анти-накрутка (наружу не отдаётся) |
| `ip` | IP последнего сохранения, `select: false`, наружу не отдаётся |
| `vibeCreatedAt` | когда создана vibe (для капа), `select: false` |

Правила:

- `completeness: 'vibe'`: `technicalScore = 0`, `combinedScore = 0`, `scores` нет.
- `completeness: 'full'`: 15 критериев + vibe, баллы 10–100.
- Одна запись на пару user+film; апгрейд не создаёт новую.
- `weight` при апгрейде берётся из существующей записи (включая `0`),
  `ip` — текущий, `createdAt` не меняется.
- Даунгрейда нет.
- **C-1 (2026-11-14):** наружу уходит только белый список полей —
  `utils/ratingView.js#toPublicRating` (`_id, userId, filmId, completeness,
  genrePreset, blockWeights, scores, vibe, technicalScore, combinedScore,
  textReview, createdAt`). `ip`, `weight`, `vibeCreatedAt` не отдаются даже
  владельцу и не попадают в `Review.ratingId` (`REVIEW_RATING_SELECT`).
  Новое поле схемы само не утечёт: его надо добавить в список осознанно.

### Остальные коллекции

- `Invite`: `codeHash` (SHA-256), `codePrefix`, `note`, `createdBy`, `usedBy`,
  `usedAt`, `revokedAt`, `expiresAt`.
- `Film`: `tmdbId`, `title`, `year`, `posterPath`, `poster` (legacy), `description`,
  `genres`, `director`, `actors`, `trailer`, `createdBy`.
- `Review`: `text` 350..15000, `ratingId` — своя оценка **того же** фильма,
  `isSpoiler` (default `false`).
- `Watch` (B5): `userId`, `filmId`, `watchedAt` (не в будущем), `isRewatch` (ручной),
  `tags` (1–30 символов, до 10, без модерации), `ratingId`/`reviewId` (опциональные
  ссылки, ставятся только по явному `watchId` при создании оценки/рецензии).
  **Много записей на пару user+film** — это пересмотры, а не дубликаты.
- `Comment` (B8 — полиморфный): `targetType` (`film`/`review`) + `targetId`, `text` <=1000,
  `parentId` — один уровень ответов, `filmId` — legacy-поле, всегда заполнено
  (у review — из рецензии). Индексы: `{filmId, createdAt}` и `{targetType, targetId, createdAt}`.
- `Event`: типы `rating`, `vibe`, `review`, `comment`, `film_add`, `achievement`;
  `userId` — автор (B-PRIVACY, вариант A), `user` — ник для отображения.
  Создаётся **только** через `createEvent`: он требует `userId` и без него событие
  не пишет. Прямых `Event.create` в роутах быть не должно.
- `PrivacyChangeLog` (B-PRIVACY): `userId`, `field`, `oldValue`, `newValue`, `changedAt`, `ip`;
  TTL 180 дней. Пишется только при фактическом изменении флага.
- `WatchlistItem` (B6): `userId`, `filmId`, `addedAt`; **одна** запись на пару
  user+film (`{userId, filmId}` unique). Это состояние, а не история: «пересмотров»
  в watchlist не бывает.
- `FilmLike` (B7): `userId`, `filmId`, `weight` (снимок `trustWeight`), `addedAt`;
  **одна** запись на пару (`unique`). `Film.likesCount` — публичный агрегат по
  `weight > 0`; `User.counters.filmLikes` — личный счётчик по всем лайкам. Это разные
  числа, путать нельзя.
- `Action`: типы `rating`, `rating_upgrade`, `review`, `comment`, `like`, `import`,
  `admin_bonus`; уникальный индекс `{userId, actorId, refId, type}` (C-3) — одно
  действие на ключ, поэтому повторное начисление отсекает сама БД.
- `Session`: `tokenHash`, TTL по `expiresAt`.

---

## 6. P1/B1: как работает двухступенчатая оценка

### API

`POST /api/ratings`:

**Vibe (лайт):**

```json
{ "filmId": "...", "vibe": 8 }
```

→ `201`, в ответе `completeness: "vibe"`, `technicalScore: 0`, `combinedScore: 0`,
`scores: null`, `blockWeights: null`, `genrePreset: null`.

**Full (как раньше):**

```json
{
  "filmId": "...",
  "scores": { "scenario": { "plot": 8, "ideas": 8, "dialogue": 8 }, "...": "..." },
  "vibe": 8,
  "genrePreset": "drama",
  "blockWeights": [25, 20, 20, 15, 20],
  "textReview": "…"
}
```

→ `201`, `completeness: "full"`, баллы 10–100.

**Апгрейд vibe → full:** тот же payload, что full; `_id`/`createdAt` те же,
`completeness` становится `'full'`. Если `vibe` не передан — берётся старый.

**Ошибки:**

- `400 ALREADY_FULL_RATING` — vibe-запрос к уже полной оценке.
- `429 VIBE_LIMIT_REACHED` — больше 50 новых vibe за 24 часа;
  `details: { limit: 50, window: '24h', retryAt: ISO }`.
- `400 VALIDATION_ERROR` — неполный full, лишние поля в лайт-запросе и т.п.

### Зафиксированные решения (ищи `// DECISION` в коде)

- **1A** — даунгрейда нет. Full → vibe нельзя; админского пути тоже нет.
- **2A** — «не вычислено» = `0`, `min: 0`; валидные баллы 10–100.
- **3A** — `vibe` можно изменить при апгрейде; если не пришёл — старый.
- **4C+** — геймификация ниже.
- **5A** — лайт строгий: только `filmId` + `vibe`; `scores`/`textReview`/веса
  без полных 15 критериев → 400.
- **6A** — `completeness` отдаётся везде, где API возвращает рейтинг.

### Кап 50/24ч

- Скользящее окно хранится в `User.vibeWindow` (массив дат, `select: false`).
- Проверка + занятие слота — одна атомарная pipeline-операция
  `User.collection.findOneAndUpdate`: отфильтровать старые даты, проверить размер,
  добавить новую. Mongo сериализует обновления одного документа.
- Кап действует только на **создание** vibe. Повторная правка vibe слот не тратит.
  Апгрейд капом не ограничен.
- Слот занимается до вставки `Rating`. Если вставка упадёт по редкой ошибке БД,
  слот останется израсходованным — транзакций в проекте нет, это сознательный компромисс.
- `Rating.vibeCreatedAt` нужен, чтобы считать созданные vibe, даже если их потом
  апгрейднули; наружу не отдаётся.

### Начисления

| Действие | Баллы | counters | Событие | Достижения |
|---|---|---|---|---|
| Новая vibe | +2 | `vibes +1` | `vibe` (`score: null`) | не пересчитываются |
| Апгрейд vibe → full | +8 (итого 10) | `ratings +1`, `vibes −1` | `rating` | `updateAchievements` |
| Новая full сразу | +10 (+20 админу) | `ratings +1` | `rating` | `updateAchievements` |
| Повторная full / vibe | 0 | 0 | нет | нет |

На апгрейде достижения считаются **до** `vibes −1`, иначе `FIRST_VIBE` не выдался бы
тем, кто сразу апгрейдится.

C-3: каждая строка таблицы выдаётся только по подтверждённому переходу. Vibe и full
начисляются при `updatedExisting === false` из `findOneAndUpdate` с
`includeResultMetadata`, апгрейд — отдельным `findOneAndUpdate({ completeness: 'vibe' })`
и `addPoints(..., 'rating_upgrade', ...)`, поэтому из параллельных запросов платит
ровно один, а `Action` с уникальным индексом не даст записать награду дважды.

### Достижения

- `effective = counters.ratings + counters.vibes / 5`.
- Пороги: 20 / 50 / 100 / 200 (`RATING_20`, `RATING_50`, `RATING_100`, `RATING_200`).
- `FIRST_RATING` («Первый шаг») — только за первую полную.
- `FIRST_VIBE` («💭 Первое впечатление») — за первую vibe.
- `FIRST_FRAME` («Первый кадр») — первые 100 зарегистрированных **и** `ratings >= 1`.
- Уже выданные достижения не отбираются: `updateAchievements` только добавляет.
- UI-строки старых ачивок не менялись; `FIRST_RATING` остался «Первый шаг»
  (фронт может показать «Первый глубокий шаг» — это его дело).

---

## 7. Миграция P1 (уже выполнена)

Скрипт: `scripts/migrate-p1-vibe-ratings.js`.

Что делает:

- `Rating` без `completeness` (или `null`) → `'full'`.
- `User` без `counters.vibes` (или `null`) → `0`.
- Идемпотентно; `--dry-run` только считает.

На проде выполнено 29.10.2026. Контрольные запросы (должны быть нули):

```bash
mongosh "$MONGODB_URI" --quiet --eval 'db.ratings.countDocuments({ completeness: { $exists: false } })'
mongosh "$MONGODB_URI" --quiet --eval 'db.users.countDocuments({ "counters.vibes": { $exists: false } })'
```

Если когда-нибудь понадобится повторить (например, восстановление из старого бэкапа) —
порядок: бэкап → `--dry-run` → боевой прогон → повторный `--dry-run` (нули) → проверка
`mongosh` → деплой. Подробности и ожидаемый вывод — README §11.

---

## 8. Тесты

- Всего **585**: 113 в старых файлах + 17 в `tests/vibe-rating.test.js` (B1)
  + 14 в `tests/film-aggregates.test.js` (B2) + 15 в `tests/comment-gating.test.js` (B3)
  + 15 в `tests/review-gating.test.js` (B4) + 23 в `tests/watch-diary.test.js` (B5)
  + 25 в `tests/privacy.test.js` (B-PRIVACY) + 17 в `tests/watchlist.test.js` (B6)
  + 19 в `tests/film-likes.test.js` (B7) + 23 в `tests/comment-targets.test.js` (B8)
  + 22 в `tests/profile-tabs.test.js` (B9) + 6 в `tests/catalog-filters.test.js` (6.0)
  + 5 в `tests/rating-privacy.test.js` (C-1) + 6 в `tests/poster-cors.test.js`
  (CORS постеров) + 15 в `tests/rate-limit-ip.test.js` (C-2)
  + 14 в `tests/concurrency.test.js` (C-3) + 10 в `tests/auth-bootstrap.test.js` (C-4)
  + 4 в `tests/film-card-fields.test.js` + 3 в `tests/auth-cookie.test.js` (F-AUTH)
  + 7 в `tests/similar-films.test.js` + 5 в `tests/profile-summary.test.js`
  + 6 в `tests/guest-recommendations.test.js` (B10).
- Внешняя Mongo не нужна ни одному файлу ниже: тринадцать поднимают
  `mongodb-memory-server`, `poster-cors` и `rate-limit-ip` работают вообще без БД:

  ```bash
  npm run test:vibe          # 17/17
  npm run test:aggregates    # 14/14
  npm run test:gating        # 15/15
  npm run test:reviews       # 15/15
  npm run test:watches       # 23/23
  npm run test:privacy       # 25/25
  npm run test:watchlist     # 17/17
  npm run test:likes         # 19/19
  npm run test:targets       # 23/23
  npm run test:tabs          # 22/22
  npm run test:rating-privacy # 5/5
  npm run test:poster-cors   # 6/6, Mongo не нужен
  npm run test:rate-limit-ip # 15/15, Mongo не нужен
  npm run test:concurrency   # 14/14
  ```

- Остальные 112 требуют MongoDB на `127.0.0.1:27017`:

  ```bash
  npm test
  ```

  В среде без Mongo их можно прогнать, подняв `mongodb-memory-server` на порту 27017
  и запустив `node --test tests/<file>.test.js`. Важно: для каждого прогона бери
  **свежий `dbPath`** — иначе остатки старой БД ломают auth-тесты (bootstrap-режим
  и инвайты). В этой сессии так и было: 112/112 на чистой in-memory базе.

- Что покрыто B1-тестами: лайт, full, повторный лайт, апгрейд (id/createdAt/weight/ip),
  апгрейд без vibe, запрет даунгрейда, строгий лайт, кап 50/24ч (49/50, скользящее окно),
  достижения, `completeness` во всех выдачах, отсутствие утечки `vibeWindow`/
  `vibeCreatedAt`, повторная full без двойных баллов, миграция.

- Что покрыто B2-тестами (`film-aggregates.test.js`): смешанные оценки (вайб по всем,
  технический только по full), только vibe, только full, фильм без оценок, `weight: 0`
  не влияет ни на что, участники топа по каждой оси, `total` по фильтру, единое
  округление до десятых, алиас `averageRating`, `sort=new`, пустой топ с `fallback`.

- Что покрыто B3-тестами (`comment-gating.test.js`): нет оценки → 403 (и ничего не
  создаётся), vibe-оценка, полная, ответы на чужой и на свой комментарий без оценки,
  админ без оценки, `weight: 0`, лайк без оценки, видимость legacy-комментария,
  приоритет 403 над 400, кривой `filmId`, несуществующий фильм, согласованность
  с `userRating`, повторный запрос после гонки.

- Что покрыто B4-тестами (`review-gating.test.js`): отказ без оценки и с vibe-only,
  full открывает, админ и `weight: 0` (наследуют B3), приоритет 403 над 400, апгрейд
  vibe → full, игнор `ratingId` из тела (включая чужой), запрос без `ratingId`,
  границы 349/350 и 15000/15001, `isSpoiler` во всех выдачах и в профиле, старая
  рецензия без поля читается как false, полный текст в админ-очереди.

- Что покрыто B5-тестами (`watch-diary.test.js`): запись без оценки, пересмотры
  (много записей на фильм), дата в прошлом и в будущем, теги и лимиты, ручной
  `isRewatch`, удаление своё/чужое, пагинация и сортировка, публичный и закрытый
  дневник, `watchesCount` с `weight: 0`, отсутствие события в ленте, привязка
  оценки и рецензии по `watchId`, отсутствие автосоздания записи, миграция.

- Что покрыто B-PRIVACY-тестами (`privacy.test.js`): флаги и partial update, лог только
  при изменении, TTL-индекс, заглушка профиля и `/nickname`, 404 на достижения и дневник,
  права владельца/админа, публичный контент скрытого, участие в агрегатах, топ, лента,
  `canViewProfile` unit, `Event.userId` через `createEvent`, обе миграции (включая стоп
  при >1 несматченных), retro-fit дневника и счётчик без фильтра.

- Что покрыто B6-тестами (`watchlist.test.js`): добавление/повтор/удаление,
  идемпотентность удаления и счётчика, чужое удаление, `check`, пагинация и `posterUrl`,
  публичный список при открытом и скрытом профиле (404/владелец/админ),
  независимость от достижений, событий и создания `Watch`, лимит 201-го запроса
  (с ротацией IP — доказывает, что ключ на аккаунт), миграция.

- Что покрыто B7-тестами (`film-likes.test.js`): два разных счётчика (фильм 2 —
  у каждого в профиле 1), идемпотентные `POST`/`DELETE` и их двойные одновременные
  вызовы, `liked` в карточке фильма для анонима и авторизованного, списки и
  приватность (404/владелец/админ), `weight: 0`, пометка и снятие пометки фермы,
  отсутствие события и влияния на достижения, лимит 201-го запроса, сверка и миграция.

- Что покрыто B8-тестами (`comment-targets.test.js`): гейтинг только для `film`,
  комментарий к рецензии без оценки, `pending`/`rejected` (404 посторонним,
  403 автору/админу), игнор `filmId` из тела, правила `parentId` (другая цель,
  pending-родитель, второй уровень), новый `GET /api/comments` и старый роут,
  изоляция слоёв (комментарии к рецензиям не протекают в список фильма),
  терпимость к немигрированным, лайк, модерация (событие только для film),
  админ-очередь, видимость ника скрытого автора, миграция.

- Что покрыто B9-тестами (`profile-tabs.test.js`): карточка без legacy-массивов,
  пагинация и `completeness` в `/ratings`, сортировка по дате и
  `new/old/high/low`, `counters.ratings`
  против `pagination.total`, status-фильтр в `/reviews` и `/comments`, оба
  `targetType`, `:id = me`, 404 скрытого профиля для всех трёх вкладок,
  pinnedAchievement (установка/снятие/`ACHIEVEMENT_NOT_EARNED`/потерянное достижение),
  порядок роутов, нетронутые `/watches`, `/watchlist`, `/likes`, `/achievements`,
  миграция.

- Счётчики: `tests/counters.test.js` обновлён под `counters.vibes` и
  `completeness`-фильтры.

---

## 9. Анти-накрутка и модерация (не сломать)

- Регистрация: 10/час с IP + одноразовый инвайт.
- Оценки: 40/час с IP; одна пара user+film.
- Vibe: 50/24ч на пользователя.
- `weight` — из `User.trustWeight` при создании; при апгрейде **сохраняется**
  из существующей записи.
- Агрегаты фильмов (`$lookup`) фильтруют `weight: { $ne: 0 }` — это касается всех трёх
  средних и всех трёх счётчиков. Фильтр не убирать.
- Единственное исключение — `watchesCount` на странице фильма (B5): он считает **все**
  записи дневника, включая `weight: 0`. Это намеренно (DECISION B5/6), а не забытый фильтр.
- Списки `/films/:id/ratings` и `/films/:id/users` тоже фильтруют `weight: 0`.
- `/api/top/users` исключает `flagged: true`.
- Детектор: `scripts/flag-sybil-accounts.js`. Он пересчитывает stats **явно и
  батчем** (`counts.filmsRecomputed`), не через хуки `Rating`; `--dry-run`
  показывает `planned` до изменений, `--progress-every` печатает прогресс.
  `unflagAll` идёт страницами по filmId, а не собирает весь каталог в память.
- Рецензии/комментарии: `pending`; публично — `approved`; автор видит свой pending
  в карточке фильма, админ — всё.

---

## 10. Что дальше (roadmap)

### B2 — агрегаты (сделано)

Две оси разведены: `averageVibe` по всем, `averageTechnical`/`averageCombined` только по
`completeness: 'full'`, три счётчика (`votesCount` = vibe + full, `vibesCount`, `fullCount`).
Топы ранжируют только участников оси и считают `total` по фильтру. Каталог показывает все
фильмы, `sort=new` — по дате. `averageRating` — алиас `averageTechnical` (DECISION B2/1A).
Подробности и список решений — CHANGELOG 5.1.

Следующему агенту важно: `0` на странице фильма и `null` в списках/топах — это **намеренно**
(DECISION B2/6.1), не баг и не «недоделка».

### B3 — гейтинг комментариев (сделано)

Комментарий к фильму пишет только тот, кто его оценил — любой оценкой. Проверка стоит
в `POST /api/comments` до валидации тела и до модерации (`403 RATING_REQUIRED_FOR_COMMENT`),
одинаково для корневых комментариев и ответов. Лайки не гейтятся. `weight: 0` считается,
админ не исключение. Legacy-комментарии не помечены и не скрыты, миграции нет.
Подробности — CHANGELOG 5.2.

### B4 — гейтинг рецензий (сделано)

Рецензию пишет только тот, кто прошёл 15 критериев: `403 FULL_RATING_REQUIRED_FOR_REVIEW`,
гейт до валидации тела и до модерации. `ratingId` ставит сервер из своей оценки, из тела
он игнорируется (B4/1A) — поэтому проверка «чужая оценка» удалена. `isSpoiler` —
`default: false`, отдаётся везде, включая профиль (там поля перечислены руками).
Минимум текста **остался 350** — понижение до 10 отклонено заказчиком, не «забыли».
Фильтра `?spoiler` на бэке нет, в админ-очереди текст полный. Подробности — CHANGELOG 5.3.

### B5 — дневник просмотров (сделано)

Отдельная коллекция `watch`, не поле в `Rating`: записей на фильм может быть много
(пересмотры). Создание не гейтится, `watchedAt` в будущем → 400, `isRewatch` ручной,
теги без модерации. Публичный по умолчанию, закрывается через `PATCH /api/watches/settings`
(`User.diaryPrivate`); закрытый отдаётся владельцу и админу, остальным `403 DIARY_PRIVATE`.
`counters.watches` + миграция `scripts/migrate-b5-watches.js`. Связь с оценкой/рецензией —
только явный `watchId`; автосоздания записи при оценке нет. Подробности — CHANGELOG 5.4.

Следующему агенту важно: `watchesCount` на фильме **сознательно** считает записи
пользователей с `weight: 0` (DECISION B5/6) — это не забытый фильтр.

### B-PRIVACY — приватность профиля и ленты (сделано, retro-fit B5 выполнен)

Два независимых флага `User.privacy`: `hideProfile` и `hideFromFeed`. Скрываются только
личные разделы (дневник, оценки, достижения); рецензии и комментарии остаются видимыми,
оценки скрытого участвуют в агрегатах. `canViewProfile(viewer, target)` в
`src/utils/privacy.js` — с веткой-заглушкой под «друзей» (`// TODO: B-SOCIAL`), её же
должен использовать будущий B6/watchlist.

`Event.userId` (вариант A): `createEvent` требует `userId` и без него событие не пишет;
лента фильтруется по `userId`, а не по нику. Миграции `add-privacy-fields` и
`add-event-userid` — обе нужны до деплоя.

Публичный дневник (B5) теперь гейтится: `GET /api/users/:id/watches` и
`GET /api/watches/user/:id` при скрытом профиле отдают `404 PROFILE_HIDDEN`. Свои
эндпоинты дневника и счётчик по фильму не гейтятся. Подробности — CHANGELOG 5.5.

### Лента событий — обогащение для карточек (сделано)

`GET /api/events` отдаёт последние 50 событий и обогащает их пакетно:
`userAvatar` (текущий аватар; ник остаётся снимком события), `film`
(канонический `Film.title`, фолбэк — снимок), `filmPosterPath` (TMDB-путь,
фолбэк `posterPath` → `poster`), `filmYear` (`number | null`), а также
`reviewTitle`/`reviewIsSpoiler` только у `review` и `commentExcerpt`
(≤180 символов + «…») только у `comment`.

Четыре запроса `find(...).$in` по Film/User/Review/Comment, без запросов в
цикле. Рецензии и комментарии берутся только со `status: 'approved'` — если
текст отклонили позже, он не протечёт в ленту. `hideFromFeed` по-прежнему
исключает все события автора. Контракт аддитивный: старый ответ остаётся
валидным, фронт умеет показать событие и без новых полей. `filmYear` при
отсутствующем годе отдаётся `null`, а не `0`. Подробности — CHANGELOG,
«Лента событий — данные для карточек»; тесты — `tests/privacy.test.js` (33).

### B6 — watchlist (сделано)

Отдельная коллекция `watchlistitem`, одна запись на пару user+film. `POST` и `DELETE`
идемпотентны (`{ inWatchlist }` в ответе, без `{ deleted }`), `check` для кнопки,
свой список и публичный `GET /api/users/:id/watchlist` с `canViewProfile` → 404.
Не влияет на достижения и не создаёт события; создание `Watch` фильм не убирает (3B).
Лимит добавлений — 200/час на аккаунт. Подробности — CHANGELOG 5.6.

### B7 — лайк фильма (сделано)

Коллекция `filmlike`, одна запись на пару user+film. `POST` = «поставить»,
`DELETE` = «снять», оба идемпотентны — это **не** toggle (DECISION B7/1A: иначе
два одновременных POST дают разный результат в зависимости от планировщика).
`counters.filmLikes` убран из `unsupportedCounters` и считается по `FilmLike`.
`flag-sybil-accounts.js` трогает четыре места и пересчитывает `likesCount`
затронутых фильмов. Списки: `/api/users/:id/likes` (canViewProfile → 404) и
`/api/users/me/likes`. Лимит — 200/час на IP. Подробности — CHANGELOG 5.7.

Следующему агенту важно: `Film.likesCount` (публичный, только `weight > 0`) и
`User.counters.filmLikes` (личный, все лайки) — **разные числа**. Тест, где у одного
из двух пользователей `filmLikes: 2`, означал бы баг.

### B8 — полиморфные комментарии (сделано)

`Comment` полиморфен: `targetType` (`film`/`review`) + `targetId`, `filmId` остаётся
legacy-полем и заполняется сервером (у review — из рецензии). Гейтинг B3 — только для
`film`; премодерация для обоих типов. Комментировать можно только `approved`-рецензию
(посторонним 404, автору/админу 403 `REVIEW_NOT_PUBLISHED`; `rejected` — так же).
Старый `GET /api/comments/:filmId` отдаёт только комментарии к фильму — иначе треды
рецензий протекают. Событие в ленту — только для film. Подробности — CHANGELOG 5.8.

### B9 — вкладки профиля и закреплённое достижение (сделано)

`GET /api/users/:id` — компактная карточка `{ user: { …, counters, pinnedAchievement,
achievementsCount } }`; массивы `ratings`, `reviews`, `comments`, `watches`,
`achievements` удалены (DECISION B9/1B, фронт ломается осознанно). Вкладки
`GET /api/users/:id/{ratings,reviews,comments}` — `{ items, pagination }`,
`canViewProfile` → `404 PROFILE_HIDDEN`, `approved` для чужих, всё для владельца/админа;
`:id = me` — свои. `/ratings` — vibe + full с `completeness`, сортировка по дате;
`counters.ratings` (только full) намеренно не равен `pagination.total` (все).
`pinnedAchievement` — строка из `achievements`, `PUT/GET /me/pinned-achievement`,
`400 ACHIEVEMENT_NOT_EARNED`, потерянное достижение → `null` + `[WARN]`.
Миграция `scripts/add-pinned-achievement.js` — до деплоя. Подробности — CHANGELOG 5.9.

### «Дуэль вкусов» — сравнение двух оценок (сделано, 6.2.0+)

`GET /api/films/:id/compare/:userId` (access) — сравнение оценок зрителя (`a`)
и пользователя `b` на одном фильме. `:id` и `:userId` — ObjectId; с собой 400;
скрытый профиль → 404 `PROFILE_HIDDEN` (владелец/админ видят); чужая оценка с
`weight: 0` скрыта, своя видна (без `cardUrl`). Если кто-то не оценил — 200,
`ready: false`, `missing: ['a'|'b']`, `comparison: null`. `comparison` считает
`src/utils/filmCompare.js` (чистая функция `compareRatings`): `vibe` всегда;
`technical`/`combined`/`blocks` (5 блоков)/`criteria` (15) — только когда обе
оценки `completeness: 'full'`; `agreement` 0..100 по 16 метрикам (15 критериев +
вайб) для двух полных, иначе по одной оси вайба; `leader` по `combined`, иначе
по `vibe`; `winner: 'a'|'b'|'tie'`; `roundTenth`. `cardUrl` — публичная
OG-карточка `/api/og/duel/:filmId/:aId/:bId.png` (`duelCard.js`, 1200x630,
LRU 8 МБ, `immutable`, ETag/304, постер не тянется); 404, если скрыт профиль,
`weight: 0` или нет оценки. `cardUrl` в compare-ответе `null`, если карточка
недоступна. Тесты — `tests/duel-compare.test.js` (16, `npm run test:duel`).

### F1 — фронтенд

- Лайт-форма: один слайдер vibe.
- Полная форма: vibe предзаполнен из лайта.
- Показывать «только vibe» и «полная», не рисовать 0 как балл: во вкладке оценок
  профиля и в ленте фронт берёт `rating.combinedScore ?? rating.finalScore` и рисует
  `0`, хотя `completeness` рядом уже приходит (DECISION B2/5B — это F1, а не B2).
- Показать три счётчика на странице фильма (`votesCount` / `vibesCount` / `fullCount`).
- Пустой топ: `films: []`, `total: 0`, `fallback.available` — рисовать сообщение и, если
  есть чем заполнить, кнопку перехода на vibe-топ.
- Форма комментария: доступность по `userRating` из `GET /films/:id`, ловить `403
  RATING_REQUIRED_FOR_COMMENT` и показывать CTA «Оцените фильм». Отправлять оценку и
  комментарий **последовательно** — параллельная отправка даёт ложный 403 (DECISION B3/5A).
- Форма рецензии: `ratingId` больше не отправлять (сервер его игнорирует), галочка
  «спойлер» → `isSpoiler`, ловить `403 FULL_RATING_REQUIRED_FOR_REVIEW` и показывать CTA
  «Оцените фильм полностью». На публичной странице спойлер скрывать плашкой «Показать» —
  скрытие делает **только** фронт, бэк отдаёт текст целиком (DECISION B4/4, B4/5).
- Дневник (B5): кнопка «отметить просмотр» (дата в прошлом разрешена, «пересмотр», теги),
  страница «мой дневник» (`GET /api/watches/me`), блок в профиле
  (`GET /api/watches/user/:id`), тумблер приватности (`PATCH /api/watches/settings`),
  плашка «дневник закрыт» на `403 DIARY_PRIVATE`, «N просмотров» из `watchesCount`.
  При создании оценки/рецензии — опционально отправлять `watchId`, если человек пришёл
  из записи дневника.
- Приватность (B-PRIVACY): тумблеры `hideProfile`/`hideFromFeed` через
  `GET/PUT /api/users/me/privacy`; профиль рисует заглушку при `user.isHidden` (ник +
  аватар + «профиль скрыт»); на `404 PROFILE_HIDDEN` у достижений/дневника/вкладок B9 и
  `403 DIARY_PRIVATE` — свои состояния, а не пустой экран.
- Профиль (B9): карточка `GET /api/users/:id` + вкладки
  `GET /api/users/:id/{ratings,reviews,comments}` с пагинацией; `:id = me` для своих.
  Массивов в карточке больше нет — фронт должен перейти на вкладки (1B, ломающее).
  Витрина закреплённого достижения: `user.pinnedAchievement`, настройка через
  `GET/PUT /api/users/me/pinned-achievement`; при скрытом профиле полей нет.
- Событие `vibe` в `ActivityFeed` сейчас падает в fallback-текст («сделал что-то»);
  нужен нормальный текст/иконка.
- README фронтенда/CHANGELOG обновить.

### Прочее

- «Слетели стили табов сортировки» — отдельный баг фронта, ещё не разбирали.
- Админский апгрейд сейчас даёт +8 (как в спецификации P1), а новая full — +20.
  Если для админов нужно +16 — это отдельное решение.
- Нет удаления оценок/рецензий; награды не откатываются.

---

## 11. Соглашения и правила работы

- Код — CommonJS (`require`), без TypeScript.
- Ошибки — через `AppError`/`ValidationError`/`NotFoundError` и т.п., формат
  `{ error: { code, message, details? } }`.
- Комментарии объясняют «почему», особенно анти-накрутку, гонки и cookie.
- Продуктовые решения фиксируются `// DECISION: <вариант>, потому что <...>`.
- Документация: README/CHANGELOG на русском; версия в шапке.
- Тесты — до/вместе с кодом; новые поведения покрывать.
- Не менять формулы `technicalScore`/`combinedScore` без отдельного решения.
- Не трогать `weight`, `trustWeight`, `flag-sybil-accounts.js` без причины.
- Секреты — только в `.env` (в git не попадают; pre-commit проверяет).
- Ветки: `feature/...`; main не пушить напрямую без просьбы.

---

## 12. Карта файлов P1, B2, B3, B4, B5, B-PRIVACY, B6, B7, B8, B9

| Файл | Что важно |
|---|---|
| `src/models/Rating.js` | `completeness`, `vibeCreatedAt`, `min: 0`, pre-validate full |
| `src/models/Review.js` | `isSpoiler` (default false), `text` 350..15000, `ratingId` ставит сервер |
| `src/models/Comment.js` | B8: `targetType`/`targetId`, `filmId` legacy (всегда заполнен), pre-validate, два индекса |
| `src/models/Film.js` | `likesCount` — публичный агрегат сердечек (weight > 0), `min: 0` |
| `src/models/Watch.js` | B5: дневник; много записей на user+film, `tags`, `ratingId`/`reviewId`, три индекса |
| `src/models/WatchlistItem.js` | B6: «хочу посмотреть»; одна запись на user+film (`unique`), три индекса |
| `src/models/FilmLike.js` | B7: сердечко; одна запись на user+film (`unique`), `weight` — снимок trustWeight |
| `src/models/User.js` | `counters.vibes`, `counters.watches`, `counters.watchlist`, `counters.filmLikes`, `privacy`, `diaryPrivate`, `vibeWindow`, B9: `pinnedAchievement` (String \| null, без индекса) |
| `src/models/Event.js` | `userId` автора (B-PRIVACY) + `{userId, createdAt}`; тип `watch` НЕ добавлялся (B5/5) |
| `src/models/PrivacyChangeLog.js` | лог флагов, TTL 180 дней |
| `src/routes/ratings.routes.js` | лайт/full, кап, апгрейд, начисления; необязательный `watchId` (B5/2) |
| `src/utils/filmAggregates.js` | B2: одна цепочка стадий на страницу, каталог и топ; `weight: { $ne: 0 }`, оси, три счётчика, `null` в списках |
| `src/utils/ratingGate.js` | B3/B4: `hasRatingForFilm()`, `findRatingForFilm()`, middleware `requireRatingForFilm({ completeness, code, message, attachAs })` |
| `src/utils/watchLink.js` | B5: `findOwnWatch()`, `setWatchLink()` — привязка по явному `watchId` |
| `src/utils/privacy.js` | B-PRIVACY: `canViewProfile()` (ветка «друзья» — TODO B-SOCIAL), `privacyOf()`, `hiddenProfileStub()` |
| `src/utils/filmCompare.js` | «Дуэль вкусов»: `compareRatings()` — оси, блоки, 15 критериев, `agreement`, `leader`; чистый код без Mongo/Express |
| `src/services/og/duelCard.js` | OG-карточка дуэли 1200x630, кэш 8 МБ, `buildDuelCardElement()`, `renderDuelCard()`, `clearDuelCache()` |
| `src/utils/diaryQuery.js` | общая выдача дневника для `/watches/me`, `/watches/user/:id`, `/users/:id/watches` |
| `src/utils/watchlistQuery.js` | B6: общая выдача watchlist (`/watchlist/user`, `/users/:id/watchlist`) |
| `src/utils/filmLikesQuery.js` | B7: общая выдача «Понравившихся» (`/users/me/likes`, `/users/:id/likes`); `weight` наружу не отдаётся |
| `src/utils/profileTabsQuery.js` | B9: выдача вкладок `/users/:id/{ratings,reviews,comments}`; `{ items, pagination }`, `completeness`, статус-фильтр снаружи, `target` для review-комментария |
| `src/utils/paging.js` | общая пагинация списков (дневник, watchlist, лайки, вкладки B9) |
| `src/utils/cookies.js` | F-AUTH: refresh-cookie `Path=/api/auth`, `Max-Age=REFRESH_TTL_MS`; в проде `SameSite=None + Secure + Partitioned`, `COOKIE_SAMESITE` — для схемы с одним origin |
| `src/routes/films.routes.js` | B2: `/films`, `/films/top`, `/:id` (0 как маркер, `averageRating`, `watchesCount`); B7: `POST`/`DELETE /:id/like`, `liked` и `likesCount` в карточке |
| `src/routes/watches.routes.js` | B5: создание/удаление/списки, `DIARY_PRIVATE`, `/:filmId/count`, гейт скрытого профиля |
| `src/routes/watchlist.routes.js` | B6: идемпотентные `POST`/`DELETE`, `check`, свой список; `watchlistLimiter` |
| `src/routes/reviews.routes.js` | B4: гейт по full, `ratingId` серверный, `isSpoiler`; необязательный `watchId` |
| `src/routes/events.routes.js` | B-PRIVACY: фильтр `hideFromFeed` по `userId`; обогащение ленты (`userAvatar`, `film`, `filmPosterPath`, `filmYear`, `reviewTitle`, `reviewIsSpoiler`, `commentExcerpt`) |
| `src/routes/top.routes.js` | B-PRIVACY: скрытые профили исключены |
| `src/routes/admin.routes.js` | B4/5: спойлер в очереди не скрывается; B8: `targetType` в очереди, событие approve только для film |
| `src/routes/comments.routes.js` | B8: нормализация цели, гейт B3 только для film, `GET /api/comments` с пагинацией, старый `/:filmId` только film, проверки `parentId` |
| `src/routes/users.routes.js` | профиль-карточка (B9: без массивов, `pinnedAchievement`, `achievementsCount`), `/me/privacy`, `/nickname`, достижения 404, `/users/:id/watches` и `/watchlist`, B7: `/me/likes` и `/:id/likes`, B9: вкладки `/:id/{ratings,reviews,comments}` (`:id = me`), `GET/PUT /me/pinned-achievement` |
| `scripts/add-pinned-achievement.js` | B9: `pinnedAchievement: null` всем, у кого поля нет; идемпотентно, `--dry-run` |
| `src/utils/achievements.js` | `effective`, пороги, `FIRST_VIBE`, `FIRST_FRAME` |
| `src/utils/counterMaintenance.js` | `ratings` = full, `vibes` = vibe, `watches` = Watch, `watchlist` = WatchlistItem, `filmLikes` = FilmLike |
| `src/utils/counters.js` | поля `vibes`, `watches`, `filmLikes` в допустимых счётчиках |
| `src/utils/helpers.js` | `createEvent(type, { userId, ... })` — без `userId` событие не пишется |
| `scripts/migrate-p1-vibe-ratings.js` | миграция P1 (выполнена) |
| `scripts/migrate-b5-watches.js` | миграция B5: `counters.watches` по факту + `diaryPrivate` |
| `scripts/add-privacy-fields.js` | B-PRIVACY: `privacy` всем пользователям |
| `scripts/add-event-userid.js` | B-PRIVACY: `Event.userId` по нику; >1 несматченных — стоп |
| `scripts/add-watchlist-counters.js` | B6: `counters.watchlist` по факту |
| `scripts/add-film-likes-fields.js` | B7: `Film.likesCount` + `counters.filmLikes` |
| `scripts/reconcile-film-likes.js` | B7: сверка `Film.likesCount` с `FilmLike` (weight > 0); B3: чтение курсором + прогресс |
| `scripts/flag-sybil-accounts.js` | помечает фермы: `trustWeight`, `Rating.weight`, `FilmLike.weight` + пересчёт `likesCount`; B3: filmId до апдейта, skip-хук, bulk stats, dry-run/planned, пагинация unflag |
| `scripts/migrate-comment-target.js` | B8: `targetType: 'film'` + `targetId = filmId` у старых комментариев |
| `tests/vibe-rating.test.js` | 17 тестов B1 |
| `tests/film-aggregates.test.js` | 14 тестов B2 (in-memory MongoDB) |
| `tests/comment-gating.test.js` | 15 тестов B3 (in-memory MongoDB) |
| `tests/review-gating.test.js` | 15 тестов B4 (in-memory MongoDB) |
| `tests/watch-diary.test.js` | 23 теста B5 (in-memory MongoDB) |
| `tests/privacy.test.js` | 33 теста B-PRIVACY (in-memory MongoDB), включая обогащение ленты |
| `tests/watchlist.test.js` | 17 тестов B6 (in-memory MongoDB) |
| `tests/film-likes.test.js` | 21 тест B7 (in-memory MongoDB), включая B3 dry-run/пагинацию |
| `tests/comment-targets.test.js` | 23 теста B8 (in-memory MongoDB) |
| `tests/profile-tabs.test.js` | 22 теста B9 (in-memory MongoDB) |
| `tests/duel-compare.test.js` | 16 тестов «дуэли вкусов» (in-memory MongoDB) |
| `tests/counters.test.js` | `vibes`/`watches`/`watchlist`/`filmLikes` в ожиданиях; мокает `Rating.exists` (B3) |
| `tests/poster.test.js` | заглушка `Watch.countDocuments`: файл работает без Mongo |
| `tests/rate-limit-ip.test.js` | 15 тестов C-2: `clientIp()` без Mongo + интеграция с `express-rate-limit` |
| `tests/concurrency.test.js` | 14 тестов C-3: гонки наград, счётчиков, событий и достижений (in-memory MongoDB) |
| `tests/auth-cookie.test.js` | 3 теста F-AUTH: атрибуты прод-cookie (`Secure`, `SameSite=None`, `Partitioned`), скользящее продление `expiresAt` + `Max-Age`, TTL access-токена 12 ч |
| `scripts/dedupe-actions.js` | C-3: чистка дублей `Action` перед включением уникального индекса |
| `README.md`, `CHANGELOG.md` | документация 5.9 |

---

## 13. Быстрый чек-лист перед изменениями

1. `git status` — не в чужой ли ветке; ожидаем `feature/p1-vibe-ratings`.
2. `npm run test:vibe` (17/17), `npm run test:aggregates` (14/14), `npm run test:duel` (16/16),
   `npm run test:gating` (15/15), `npm run test:reviews` (15/15),
   `npm run test:watches` (23/23), `npm run test:privacy` (25/25),
   `npm run test:watchlist` (17/17), `npm run test:likes` (21/21),
   `npm run test:targets` (23/23), `npm run test:tabs` (22/22),
   `npm run test:rate-limit-ip` (15/15), `npm run test:concurrency` (14/14) —
   внешняя Mongo не нужна.
3. Если есть Mongo — `npm test` — 348/348; если нет — см. §8.
4. Прочитать `// DECISION` в `Rating.js`, `ratings.routes.js`, `filmAggregates.js`,
   `films.routes.js`, `ratingGate.js`, `comments.routes.js`, `Comment.js`,
   `reviews.routes.js`, `admin.routes.js`, `Watch.js`, `watches.routes.js`,
   `WatchlistItem.js`, `watchlist.routes.js`, `FilmLike.js`, `privacy.js`,
   `profileTabsQuery.js` и `users.routes.js`, чтобы не отменить закрытые решения.
5. Помнить: миграции P1 и B5 уже прошли, B-PRIVACY-, B6-, B7-, B8- и B9-миграции
   выполняются при деплое; B2–B9 и B-PRIVACY закрыты; фронт ещё не знает про vibe/full;
   `0` на странице фильма и `null` в списках — это намеренная разница (6.1), не баг;
   комментарий к фильму без оценки даёт 403 до валидации тела — это намеренно,
   а комментарий к рецензии гейтингом НЕ облагается (B8);
   минимум рецензии 350 — решение заказчика, а не забытый порог;
   `watchesCount` считает и `weight: 0` — тоже намеренно (B5/6);
   событие создаётся только через `createEvent` с `userId`, иначе его не скрыть (B-PRIVACY);
   `counters.watchlist` и `counters.filmLikes` — реальные счётчики, а не `unsupportedCounters`
   (иначе reconcile обнулит: он делает `$set: { counters }` целиком);
   `Film.likesCount` ≠ `User.counters.filmLikes` (публичный агрегат vs личные действия);
   старый `GET /api/comments/:filmId` обязан фильтровать `targetType: 'film'` (B8).

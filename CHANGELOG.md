# Changelog — Cinephilium 6.2.0

**Дата и время среза: 15.12.2026 (Europe/Moscow, UTC+03:00)**

## «Дуэль вкусов» — сравнение двух оценок одного фильма (29.12.2026)

- `GET /api/films/:id/compare/:userId` (access): сравнивает оценку зрителя (`a`)
  с оценкой другого пользователя (`b`) на одном фильме; `Cache-Control: private,
  no-store`. Готовый ответ: `{ film, a, b, ready, missing, comparison, cardUrl }`.
  Если кто-то ещё не оценил — 200 с `ready: false`, `missing: ['a'|'b']`.
  С собой — 400; скрытый профиль — 404 `PROFILE_HIDDEN` (владелец и админ видят);
  чужая оценка с `weight: 0` скрыта, своя — видна без `cardUrl`.
- `comparison` (чистая логика `src/utils/filmCompare.js`): `basis: 'full'|'vibe'`,
  `agreement` 0..100 (16 метрик: 15 критериев + вайб для двух полных оценок,
  1 метрика вайба иначе), оси `vibe`/`technical`/`combined` с `diff` и
  `winner: 'a'|'b'|'tie'`, `blocks` (5 блоков) и `criteria` (15) только при двух
  полных оценках, `leader: { side, diff, basis }`, `compared`, `exact`.
- `GET /api/og/duel/:filmId/:aId/:bId.png`: публичная OG-карточка 1200x630
  (`src/services/og/duelCard.js`, satori + resvg, LRU 8 МБ, `immutable`,
  ETag/304). 404, если фильм/пользователь не найдены, профиль скрыт, оценка с
  `weight: 0` или кто-то не оценил фильм. Постер не тянется — карточка
  текстовая: ники, баллы, совпадение, лидер и (для полных оценок) 5 блоков.
- Тесты: `tests/duel-compare.test.js` (16, `npm run test:duel`), без внешней
  MongoDB; `README.md` обновлён (API, OG, тесты). Новых коллекций и миграций нет.

## Модерация рецензий — правка и причина отклонения (20.12.2026)

- `PATCH /api/admin/reviews/:id`: админ правит `title`/`text` (мат, опечатки) и
  `isSpoiler` без смены статуса; лимиты title 1..100, text 350..15000; только admin.
- `PUT /api/admin/reviews/:id/reject` принимает `{ reason? }` (до 500 символов):
  причина пишется в `Review.rejectionReason`, `payload.reason` уведомления
  `moderation` и отдаётся автору в `/api/reviews/user` и вкладке `/reviews`
  профиля; `approve` очищает причину.
- В админ-очереди `/pending/reviews` у фильма теперь есть `year`; тесты —
  `tests/admin-review-moderation.test.js`.

## Оптимизация под Layero Free — каталог, «похожее» и страница фильма (16.12.2026)

- `GET /api/films`: in-process LRU-кэш на 30 с (до 64 ключей) с coalescing
  одновременных запросов, сброс на оценки/лайки/импорт/полный reset; сырые
  карточки кэшируются без origin-зависимых URL постеров; `Cache-Control` для
  публичной выдачи.
- `GET /api/films/:id/similar`: coalescing сборки снимка и расчёта пула,
  защита поколением от устаревшей записи, предрасчёт популярности/`hasVotes` в
  снимке, причины только для финального пула, параллельная загрузка исключений,
  отсутствие лишнего `User.findById` для `viewerId`; без blocking `$sort`, когда
  каталог помещается в лимит снимка.
- `GET /api/films/:id` и `/:id/page`: параллельные `aggregate` +
  `loadFilmViewerState` + `Watch.countDocuments`; в бандле разрешение зрителя
  не блокирует карточку и список пользователей; гостевой `Cache-Control` на
  карточке и бандле.

## Улучшения — фильтр «больше одной оценки», фильтры поиска и кэш под Layero (16.12.2026)

- `GET /api/films`: `rated=2` (также `many|more`) и `minVotes=N` оставляют только
  фильмы с `stats.votesCount >= N`; «больше одной оценки» — `minVotes=2`.
  Прежние `rated=1|with` и `rated=0|without` не изменились.
- `GET /api/search`: те же фильтры `genre`, `yearFrom`, `yearTo`, `rated`
  (`1|0|2`), `minVotes` ограничивают выдачу фильмов (люди и студии ищутся как
  раньше). Это позволяет пикеру списков сочетать умный поиск с фильтрами
  каталога без отдельного запроса к `/api/films`.
- Кэш `/api/search` в процессе (TTL 60 с, до 300 ключей, ключ включает фильтры и
  origin для постеров; параллельные одинаковые запросы делят Promise). Сбрасывается
  при импорте фильма вместе с кэшем фасетов, чтобы новый фильм не оставался
  невидимым. Меньше нагрузки на бесплатный Layero при повторном вводе и возврате
  в поле поиска.
- Тесты: `tests/catalog-filters.test.js` — 7/7 (`rated=2`, `minVotes`),
  `tests/search.test.js` — 14/14 (фильтры в `/api/search`).

## Исправление — TMDB и стабильность после переезда на Layero (15.12.2026)

- TMDB API: цепочка прямой `fetch` → релей Vercel `api/tmdb-relay` (`TMDB_RELAY_URL`
  или `<origin CLIENT_URL>/api/tmdb-relay`) → DoH-фолбэк. Это чинит поиск/импорт
  на Layero, где `api.themoviedb.org` резолвится в `127.0.0.1`; релей принимает тот же
  `Authorization`/`api_key` и путь `/search/...`.
- `src/utils/dohFetch.js`: DoH-провайдеры (`cloudflare-dns.com`, `dns.nextdns.io`,
  `dns.sb`) резолвятся системным DNS вместо прибитых `1.1.1.1`/`1.0.0.1` (на Layero
  они тоже отдавали отравленный `127.0.0.1`); loopback/private-ответы и TTL-кэш
  сохранены.
- Стабильность Layero Free (256 МБ): кэши `/api/tmdb-image` (48 → 16 МБ), OG-карточек
  (96 → 12 МБ каждая) и OG-постеров (12 МБ) ужаты; загрузки постеров ограничены
  шестью параллельными; `satori`/`resvg` грузятся лениво. Это устраняет wasm OOM,
  из-за которого Layero отдавал 503 без CORS-заголовков (ложный «CORS Missing Allow Origin»).
- Тесты: `tests/tmdb-relay.test.js`, `tests/doh-fetch.test.js`; документация env/деплоя.

## 6.2.0 — списки, карта вкуса на 15 критериях и точное «похожее»

**Дата: 15.12.2026.**

### Смысл

После 6.1.0 закрыли два крупных направления. Рекомендации: карта вкуса считается
по всем 15 критериям и отдаёт веса блоков, заявленные веса сравниваются с
canonical Кадрика, а «похожие фильмы» опираются на сильные якоря. Списки: появился
полноценный API списков с клонированием, CSV-экспортом и импортом из Letterboxd,
официальными списками редакции и «5 любимыми» фильмами.

### Рекомендации и карта вкуса

- `GET /api/recommendations/profile-summary`
  (`src/services/recommendations/tasteMap.js`): карта вкуса на 15 критериях —
  средние и нормированные веса блоков, разброс, сильнейший/слабейший критерий,
  свежесть за 90 дней, доля оценок «только вайбом», жанровые пресеты. Единые шкалы
  `averageScore`/`consistency`/`freshness` — 0–100; `vsAverage` считается внутри
  шкалы критериев 1–10.
- Заявленные веса против canonical: `profile-summary` отдаёт `weightProfile` —
  `declared`, `canonical`, `delta` по блокам, `source`, `confidence` и
  `fallback`-флаг. Canonical берётся из `resolveCanonicalWeights` — той же функции,
  что в движке, с учётом явных весов из `RecommendationSettings`.
- Жанровая матрица, T/M-квадрант (техника/вайб) и весовая энтропия
  (`buildGenreWeightMatrix`, `buildTechVibe`, `buildWeightEntropy`).
- `GET /api/films/:id/similar?limit=12`: сильные якоря (режиссёр, сценарист,
  композитор, актёр), повышенный порог и демпфирование для совпадений только по
  жанру, вес популярности снижен до 0.12.

### Списки

- Модели `List`, `ListItem`, `Favorite`, `ImportJob`; миграции
  `009-lists-favorites-indexes`, `010-list-import-jobs`, `011-list-official-index`.
- `src/routes/lists.routes.js` — `/api/lists`: каталог, `/featured`, `/official`,
  CRUD списка, элементы и «на позицию N», клонирование (`/:id/clone`),
  CSV-экспорт (`/:id/export`, формат Letterboxd: `tmdbID, Title, Year, Review`).
- Импорт из Letterboxd: `/api/lists/import/preview|apply|retry` и `DELETE` —
  preview сохраняет `ImportJob` и ничего не пишет в список; apply создаёт
  недостающие фильмы через TMDB и идемпотентен по `(listId, filmId)`, есть повтор
  матчинга после сбоя TMDB, отмена, админский `ownerUserId`, лимит 1 МБ.
- `GET/PUT /api/users/:id/favorites` — ровно 5 слотов с правами владельца/админа
  (`src/utils/favorites.js`).
- Утилиты `listCsv`, `listQuery`, `listView`, `listAccess`; официальные списки
  редакции и бэкдроп первого фильма в `filmPayload`.

### Проверка

- `tests/recommendations.test.js` — контракт карты вкуса на 6 сценариев;
  `weightProfile` — пустой профиль, расхождение схем, честный fallback.
- `tests/lists.test.js` — CRUD, порядок, клонирование, экспорт и права;
  `tests/list-import.test.js` — preview/apply/повтор/отмена импорта CSV.

## Релизная цепочка — поиск, соцграф, SEO и изображения

**Дата: 10.12.2026.**

Восемь веток собраны в одну линейную цепочку и выкачены одним релизом: от
гигиены baseline до единого поиска и соцграфа. Ниже — что появилось в API и
какие данные/индексы для этого понадобились.

### Единый поиск

- `GET /api/search?q=&limit=8` — фильмы, люди и студии в одном ответе
  (`items` с `type`, `id`, `label`, `meta`; `took`).
- `GET /api/search/suggest?q=` — до 6 подсказок для палитры ⌘K/Ctrl+K.
- Нормализация (регистр, диакритика, транслитерация), ранжирование и кэш живут
  в `services/search.js`; каталог и палитра получают одинаковый контракт.
- Миграция `008-search-indexes`: `Film.titleLower`, `Film.originalTitleLower`,
  `Person.nameLower` и индексы по ним. Lower-case считается в JS, поэтому
  кириллица не расходится с pre-validate хуком моделей.

### Социальный граф и уведомления

- `POST/DELETE /api/users/:id/follow` — идемпотентные подписка/отписка,
  `counters.followers`/`counters.following` синхронизируются; сверка —
  `scripts/reconcile-follows.js`.
- `GET /api/users/:id/followers|following` — списки с учётом приватности
  (`hideProfile`, `hideFromFeed`) и `isFollowing` для зрителя.
- `GET /api/events?filter=following` и `GET /api/events/page` — лента подписок
  с курсором (`before`, `beforeId`, `limit` ≤ 50).
- `GET /api/notifications`, `/notifications/count`, `POST /notifications/read`
  — уведомления о лайках, комментариях, ответах, подписках, модерации и
  достижениях. Ник скрытого актора не отдаётся, `href` на скрытый профиль не
  ведёт. Настройки — `GET/PUT /api/users/me/notifications`.

### Рекомендации и страница фильма

- `GET /api/films/:id/similar?limit=12` — похожие фильмы с причинами и `meta`
  (кэш, версия модели).
- `GET /api/films/:id/page` — один бандл для страницы фильма: `film`, `user`,
  `comments`, `reviews`, `users` с отдельными пагинациями.
- `GET /api/films?ids=<id,id,...>` — батч карточек: `{ films, missing,
  requested }`.
- `GET /api/recommendations/guest` — гостевая подборка; `GET
  /api/recommendations/profile-summary` — карта вкуса.
- `GET /api/films/facets` — жанры и диапазон годов с кэшем 10 минут.

### SEO, OG и изображения

- `GET /api/seo/sitemap.xml`, `/api/seo/sitemap-:n.xml`, `/api/seo/robots.txt`;
  на домене фронтенда — через rewrite в `vercel.json`.
- `GET /api/seo/shell/film|person|studio/:id` — HTML-шелл с метаданными для
  ботов, которые не выполняют JS.
- `GET /api/og/film/:id.png`, `/api/og/review/:id.png` — OG-картинки
  (satori + resvg, кэш `immutable`).
- Прокси постеров снова умеет `webp`/`avif`: `?fmt=auto|webp|avif|jpg`,
  формат выбирается по `Accept`, при отсутствии `sharp` — фолбэк на jpg.
- `Film.posterColor` считается при импорте; для старых фильмов —
  `node scripts/backfill-poster-color.js --dry-run --limit 5`.

### Проверка

- `npm test` — 621/621, включая поиск, соцграф, SEO, OG и постеры.
- `npm ci --dry-run` — lock синхронизирован.
- Миграции: `npm run migrate -- --dry-run` → `npm run migrate`; все 8
  применены, `008-search-indexes` — 10.12.2026.

## 6.1.0 — персоны, студии и контракты страницы фильма

**Дата: 08.12.2026.**

Первый релиз после 6.0.2: добавлены страницы персон и студий, каталог и
страница фильма перешли на белые списки полей, появились денормализованная
статистика фильма и индексы чтения, закрыты дыры приватности и антинакрутки,
а карточка фильма начала отдавать состояние зрителя. Разделы ниже идут от
самого свежего к более раннему.

## Сессия — вход не блокирует сайт и переживает F5

**Дата: 09.12.2026.**

### Смысл

Жалобы «на F5 выкидывает из аккаунта», «вход держится пару минут» и «модалка
входа не даёт пользоваться сайтом анонимно» — это три симптома одной причины:
сторонняя refresh-cookie с `SameSite=None` без `Partitioned` + короткий access-TTL.
Chrome режет такую cookie (значит, `/auth/refresh` не находит токен), а через
15 минут истекает access-токен — и старый фронт на любой 401 отправлял на `/login`.

### Что изменено

- `utils/cookies.js`: при `SameSite=None` cookie ставится с `Partitioned` (CHIPS),
  `Secure` остаётся обязательным. Добавлена env `COOKIE_SAMESITE=lax|strict|none`
  для схемы с одним origin (rewrite `/api` на фронте): cookie становится
  first-party. `None` без `Secure` понижается до `Lax` с предупреждением.
- `JWT_ACCESS_TTL` по умолчанию `12h` вместо `15m`: страница переживает F5 и
  долгие паузы даже там, где сторонние cookie блокируются целиком (Safari, Firefox).
- `/api/auth/refresh` стал скользящим: `expiresAt` сессии продлевается вместе с
  `tokenHash`, cookie переставляется с новым `Max-Age` — 30 дней считаются от
  последней активности. Кто заходит раз в месяц, больше не теряет вход.
- Фронт: 401 больше не редиректит на `/login` (сессия чистится, сайт остаётся
  доступен); модалка входа — подсказка один раз за браузер, остальное —
  добровольные кнопки «Войти» в местах действий.
- Тесты: `tests/auth-cookie.test.js` — 3/3, `tests/auth-refresh.test.js` — 13/13.

## Лента событий — данные для карточек

**Дата: 09.12.2026.**

### Смысл

Фронт переделал ленту из списка строк в карточки с постером, автором и
метрикой. Для этого ему нужны канонический фильм, постер, год, аватар и текст
рецензии/комментария — но `GET /api/events` отдавал только снимок события.
Добирать это на клиенте значило бы делать до 50 запросов на главную и всё
равно не получить отклонённые тексты.

### Что изменено

- `src/routes/events.routes.js`: `enrichEvents` четырьмя пакетными
  `find(...).$in` подтягивает Film, User, Review и Comment. В ответ добавлены
  `userAvatar`, `film` (канонический `Film.title`, фолбэк — снимок),
  `filmPosterPath` (TMDB-путь, фолбэк `posterPath` → `poster`), `filmYear`
  (`number | null`). Только у `review` — `reviewTitle`, `reviewIsSpoiler`;
  только у `comment` — `commentExcerpt` (≤180 символов + «…»).
- Рецензии и комментарии выбираются только со `status: 'approved'`: если текст
  отклонили после создания события, заголовок и фрагмент в ленту не попадут.
  `hideFromFeed` по-прежнему исключает все события автора, ник остаётся
  снимком события.
- `filmYear` при `film.year = null` отдаётся `null`, а не `0`; поля
  аддитивные, старый ответ остаётся валидным.
- `tests/privacy.test.js`: +6 тестов на обогащение — канонический фильм,
  постер и год, аватар, review/comment, отклонённые тексты, legacy-события без
  `userId`, отсутствующий год.

### Проверка

`node --test tests/privacy.test.js` — 33/33, полный `npm test` — 520/520,
0 fail. Фронт проверен на этих ответах в Chrome CDP (1280/390/320).

## Микро-UX — меньше лишних запросов и ложных ошибок

**Дата: 08.12.2026.**

### Смысл

Четыре точечных разрыва в API, которые заставляли фронт делать лишнюю работу
или показывать ошибку там, где пользователь просто повторил действие.

### Что изменено

- `GET /api/films/:id` теперь отдаёт состояние зрителя одним ответом:
  `inWatchlist`, `watchlistItemId`, `watched` (рядом с уже существующими
  `liked` и `userRating`). Раньше страница фильма проходила по
  `/watchlist/user` и `/watches/me` страницами по 100, чтобы узнать эти
  состояния: на большом дневнике — десятки последовательных запросов и
  мигающая кнопка «Проверяем дневник».
- `GET /api/watchlist/check/:filmId` отдаёт `itemId` вместе с `inWatchlist`.
  Удаление из списка больше не требует поиска `_id` записи по страницам.
- `POST /api/comments/:id/like` идемпотентен, как лайки рецензий (B4) и
  фильмов (B7): повторный запрос — `200 { liked: true, likes }` без повторного
  начисления баллов. Двойной клик больше не показывает
  «Вы уже лайкнули этот комментарий».
- `errorHandler` уточняет текст E11000 по полю: `nickname` → «Этот никнейм уже
  занят», `email` → «Этот email уже используется». Гонка двух регистраций
  больше не отвечает безликим «Ресурс уже существует».

### Проверка

`tests/film-viewer-state.test.js` (5) — аноним, новый пользователь, оба
состояния после добавления, изоляция чужого состояния, `itemId` в `check`.
`tests/comment-targets.test.js` — повторный лайк комментария идемпотентен,
баллы один раз. `tests/concurrency.test.js` — пять параллельных лайков
комментария все `200`, автор в массиве один. `tests/errorHandler.test.js` —
тексты E11000 для `nickname`/`email`. Полный `npm test`: 499/499.

## P4 — чтение персон и студий без отдельных коллекций

**Дата: 29.11.2026.**

### Смысл

Фронтенду B-FILM нужны страницы `/person/:id` и `/studio/:id`, но `Person` и
`Studio` пока не заполняются импортом (`personId`/`studioId` в титрах — `null`
до P8). Заводить `$lookup` и ждать P8 нельзя: это заблокировало бы весь UI.
Поэтому чтение идёт из уже денормализованных `Film.credits` и `Film.studios` —
тех же массивов, которые отдаёт страница фильма. Справочники подключатся позже
без смены контракта: `// DECISION` в `creditDirectory.js` фиксирует, что имя и
фото берутся из `Person`, если документ есть, и из титров, если его ещё нет.

### Что изменено

- `src/utils/creditDirectory.js` — общий слой для персон и студий: разбор
  `:id` (24-hex ObjectId или числовой `tmdbId`), `$match` по титрам,
  фильмография через `FILM_CARD_PROJECTION`, поиск персон по имени.
- `src/routes/persons.routes.js` — `GET /api/persons/:id`,
  `/api/persons/:id/films`, `GET /api/persons?q=&limit=`.
- `src/routes/studios.routes.js` — `GET /api/studios/:id`,
  `/api/studios/:id/films`.
- `src/app.js` — монтирование `/api/persons` и `/api/studios` после
  `/api/contact`; новых лимитеров нет, работает общий `globalLimiter`.
- Ошибки — `AppError` с кодами `PERSON_NOT_FOUND` / `STUDIO_NOT_FOUND`;
  пагинация — только `parsePaging`/`paginationMeta`; `allowDiskUse: true`,
  `$lookup` не добавлен.

Вне скоупа намеренно остались фильтры каталога `?person=`/`?studio=` (P5,
нужен индекс `credits.personId`), заполнение `personId`/`studioId` (P8) и
изменения `filmPayload.js`.

### Проверка

`tests/persons-studios.test.js` (16): 404 на неизвестный `tmdbId`; фильмография
отдаёт карточки и честную пагинацию; `limit > 100` зажимается; ObjectId и
числовой `tmdbId` дают один результат; поиск персоны, пустой `q`, массив в
`q`, экранирование regex. Полный прогон: 482 теста, 0 падений.

## B-FILM/comment-target-types — filmId только для комментариев к фильму

**Дата: 29.11.2026.**

### Смысл

`Comment.filmId` был `required: true`, а `targetType` — enum'ом из двух значений,
продублированным в модели и роуте. Комментарий к персоне, списку или студии
нельзя было сохранить без filmId, а расширение типов требовало одновременно
менять схему, бэкфилл и все фильтры — уже на импортированных данных.

Теперь `filmId` обязателен только для `targetType: 'film'`
(`required`-функция + `pre('validate')`), `targetId` обязателен для остальных
типов и по-прежнему дублирует `filmId` у фильма. Список типов вынесен в
`COMMENT_TARGET_TYPES` (`src/models/constants.js`); сам enum пока не расширен.

`pre('validate')` переписан на promise-style: в Mongoose 9 / Kareem 3 хук не
получает `next`, поэтому прежний `next(errors)` падал бы с `TypeError` вместо
`ValidationError`. Хук бросает `mongoose.Error.ValidationError`.

Миграция `003-comment-target-backfill` проставляет `targetType: 'film'` и
`targetId = filmId` существующим документам (aggregation-pipeline,
идемпотентно), затем создаёт недостающий индекс
`{targetType, targetId, parentId}` через `createIndexes()`, не удаляя
legacy-индексы. Два старых индекса (`filmId+createdAt`, `targetType+targetId+createdAt`)
сохранены.

### Проверка

`tests/comment-targets.test.js` (27): film-комментарий создаётся как раньше,
review без filmId создаётся, film без filmId падает с `ValidationError` по
`filmId`, миграция 003 идемпотентна и в dry-run ничего не пишет.
`tests/comment-gating.test.js` (15): гейтинг film-комментариев не изменился.
`tests/film-indexes-migration.test.js` (8): раннер видит четыре миграции, dry-run
не создаёт индексы и не пишет манифест.

## B-FILM/4 — индексы чтения comments и reviews (миграция 004)

**Дата: 29.11.2026.**

### Смысл

Профильные вкладки и модерация читали без индексов:
`Comment.find({ userId }).sort({ createdAt: -1 })`,
`Comment.find({ parentId: { $in } })`,
`Comment.find({ status: 'pending' }).sort({ createdAt: -1 })` и
`Review.find({ userId, status }).sort({ createdAt: -1 })`. На 50k комментариев
это COLLSCAN плюс сортировка в памяти, а после B-FILM (страница персоны, лента
активности) запросов по тем же коллекциям станет больше.

Добавлены индексы `{ userId: 1, createdAt: -1 }`, `{ parentId: 1, createdAt: 1 }`,
`{ status: 1, createdAt: -1 }` в `Comment` и `{ userId: 1, createdAt: -1 }` в
`Review`. Миграция `migrations/004-comment-review-indexes.js` — новая, а не
расширение 001: 001 уже могла быть применена в проде, и её манифест не
перезапустится.

### Решение по syncIndexes

`004` не вызывает `syncIndexes`: он приводит коллекцию к схеме целиком и удаляет
индексы, которых в схеме нет (ручные индексы под конкретный инцидент). Вместо
этого `diffIndexes({ indexOptionsToCreate: true })` только читает и печатает
`toDrop`/`toCreate`, а apply создаёт ровно `toCreate` через
`createIndexes({ toCreate })` и ничего не удаляет. `toDrop` остаётся в отчёте:
судьбу лишнего индекса решает владелец, а не миграция.

### Решение по ratings

`{ filmId: 1, weight: 1 }` на `ratings` не добавляется: пересчёт stats и список
оценок фильма уже покрыты `{ filmId: 1 }`, оценок на фильм десятки/сотни, а
`weight: { $ne: 0 }` — фильтр документа, а не сужение индексного диапазона.
Пятый индекс на самой горячей по записи коллекции не окупается (подробно — в
шапке миграции).

### Проверка

`tests/film-indexes-migration.test.js` (8): набор имён миграций
(`001`, `002`, `003`, `004`), наличие всех новых индексов после прогона, dry-run
показывает `toCreate`, но не создаёт индексы и не пишет манифест, а ручной
`manual_comment_text` переживает apply. Все зелёные на
`mongodb-memory-server`.

## B4/review-like-gating — лайк только одобренной рецензии

**Дата: 29.11.2026.**

### Смысл

`POST /api/reviews/:id/like` делал `Review.findById(...).select('userId likes')`
без проверки `status`: лайк на pending/rejected проходил, начислял автору баллы
и самим ответом подтверждал существование черновика. Теперь
`status: 'approved'` входит в тот же атомарный `findOneAndUpdate`, что и
`$addToSet`: pending/rejected неотличимы от несуществующей рецензии
(404 `NOT_FOUND`), а `addPoints`, `likesReceived` и `updateAchievements`
вызываются только после успешного обновления документа. Повторный лайк
approved идемпотентен: `200 {liked:true, likes:N}` без повторного начисления
(прежний контракт `400` отменён в пользу поведения `POST /api/films/:id/like`).

### Проверка

`tests/review-gating.test.js`: лайк pending и rejected → 404, `likes` пуст,
`totalPoints`/`likesReceived` не изменились, Action не создан; approved → 200,
+5 баллов и `likesReceived = 1`; повторный → 200 без второго начисления.
`tests/concurrency.test.js`: пять параллельных лайков рецензии — все 200, но
`likes.length === 1`, `totalPoints === 5`, `likesReceived === 1`.

## B4/reconcile-cas — сверка stats вне миграции, с CAS и прогрессом

**Дата: 29.11.2026.**

### Смысл

`reconcileFilmStats` делал по одной агрегации на фильм и писал `Film.updateOne`
без условия по `stats.revision`. На живом трафике это могло затереть stats,
посчитанный после чужой оценки: reconcile читал документ, пока пользователь
ставил оценку и запускал `recomputeFilmStats`, и записывал свой старый снимок
поверх нового. Плюс миграция `002-film-stats` запускала полную сверку внутри
`npm run migrate`: на каталоге в 50k фильмов — десятки минут в деплое, без
прогресса, и обрыв оставлял невидимый дрейф.

Теперь reconcile читает `stats.revision` вместе с документом (сырая коллекция:
поле `select: false`), пересчитывает stats и пишет под CAS
`{ _id, ...revisionCasFilter(revision) }` с `$inc: { 'stats.revision': 1 }`.
Проигранный CAS — не ошибка: конкурентный пересчёт уже записал более новый
результат, поэтому такой фильм не считается исправленным. Расхождение
считается только при фактическом несовпадении `sameStats`, `fixed` — только
при `modifiedCount > 0`. Прогресс печатается каждые 1000 фильмов
(`progressEvery`): films / расхождений / исправлено.

Миграция `002-film-stats` теперь только индексы: `diffIndexes()` до
`syncIndexes()`, явный список `toDrop` в лог; apply не материализует stats.
Dry-run по-прежнему прогоняет reconcile в режиме отчёта и ничего не пишет.
Материализация — отдельная команда `npm run reconcile:film-stats` (после
миграции и по cron), у неё есть `--dry-run`.

### Проверка

`tests/film-stats.test.js` (10): дрейф на 3 фильмах (dry-run не пишет, apply
исправляет), прогресс каждые N фильмов и гонка — параллельный
`recomputeFilmStats` во время reconcile не затирается (CAS проигран,
`fixed=0`, в базе свежие 80/70). `tests/film-indexes-migration.test.js` (6):
apply 002 синхронизирует индексы, но не трогает испорченный stats; dry-run 002
показывает `mismatched=1`, `fixed=0` и не пишет. Оба файла зелёные на
`mongodb-memory-server`.

## B3/sybil-batching — анти-накрутка пересчитывает stats явным батчем

**Дата: 28.11.2026.**

### Смысл

После C1/stats `Rating.updateMany` внутри `flagSybilAccounts` и `unflagAll` сам
пересчитывал stats через хуки модели. На большом каталоге это тысячи
параллельных агрегаций, а `unflagAll` ещё и собирал все filmId в память. Обрыв
в середине оставлял дрейф: в `Rating.weight` уже `1`, в `Film.stats` ещё `0`,
и заметить его можно было только ручным reconcile.

Теперь скрипт собирает filmId **до** апдейта (`Rating.distinct` в пометке,
страницы агрегации по возрастанию filmId в `unflagAll`), отключает неявный
хук опцией `{ skipFilmStatsHooks: true }` (константа `SKIP_FILM_STATS_HOOKS`)
и после апдейта вызывает `recomputeFilmStatsBulk` пачками по 500. Отчёт
содержит `counts: { ratingsUpdated, filmsRecomputed, failed }`; `--dry-run`
печатает `planned` (сколько фильмов, оценок и лайков будет затронуто) **до**
изменений; `--progress-every=N` задаёт размер страницы и частоту строк
прогресса. `reconcile-film-likes.js` тоже читает фильмы курсором, без
`find().lean()` на весь каталог.

### Проверка

`tests/film-stats.test.js` (8): добавлен тест на `skipFilmStatsHooks` — хук не
вызывается, stats обновляет только явный bulk. `tests/film-likes.test.js` (21):
dry-run-план, `counts` после пометки, пагинация `unflagAll` с `batchSize: 1` и
прогресс в логе. `tests/regression.test.js` требует внешнюю MongoDB.

## API — удалён legacy-контракт комментариев к фильму

**Дата: 28.11.2026.**

### Смысл

Старый роут `GET /api/comments/:filmId` держал две временные совместимости:
заголовки `Deprecation: true` и `Link ... rel="successor-version"` и флаг
`?legacy=array`, возвращавший непагинированный массив. Фронт уже читает
комментарии через `GET /api/comments?targetType=film&targetId=...`, поэтому обе
ветки удалены: роут всегда отвечает `{ comments, pagination }`, default limit — 10.

Это **breaking** изменение для тех, кто читал массив с этого роута, но
внутрипроектное. По `cinephilium-frontend` (`main` @ `11578b9`) grep по `src`
не нашёл ни `legacy=array`, ни GET на `/api/comments/:filmId`: чтение идёт только
через `GET /api/comments` с `targetType`/`targetId`
(`useFilmData.js:64`, `CommentsSection.jsx:218` и `:235`), а из `comments/`
на фронте — лишь `POST /comments/:id/like` и админские
`PUT /admin/comments/:id/{approve,reject}`.
`?legacy=array` теперь игнорируется, а не отдаёт 400: старый клиент получит
конверт и не упадёт на разборе JSON. Сам роут оставлен — на него ведут внешние
ссылки, — но массив с него больше не отдаётся.

Порядок деплоя: фронт `11578b9` (локальный `main`, ещё не в `origin/main`) должен
уехать раньше бэкенда. Задеплоенный сейчас `origin/main` фронта (`f83e532`) ходит
в этот роут **без** флага и ждёт массив (`useFilmData.js:43`:
`setComments(response.data || [])`, дальше `comments.map`), поэтому пагинированный
ответ его сломает. Это следствие серверной пагинации (`1b30096`), а не удаления
флага: флаг эта версия никогда не передавала.

### Проверка

`tests/pagination.test.js` и `tests/comment-targets.test.js` — 30/30 зелёные:
`Deprecation`/`Link` отсутствуют, `?legacy=array` → `{ comments, pagination }`
(10 из 15), `limit=500` → 100, старый роут отдаёт только комментарии к фильму.

## C1/stats — денормализация статистики фильма

**Дата: 28.11.2026.**

### Смысл

`GET /api/films`, `/api/films/top` и `/api/films/:id` считали средние и счётчики
из всех `Rating` через `$lookup`/`$facet` на каждый запрос: `FILM_STATS_STAGES`,
`RATINGS_LOOKUP`, `FULL_RATINGS`, `VIBE_RATINGS`. На больших фильмах это дорого
и растёт вместе с числом оценок.

Теперь у `Film` есть денормализованный `stats`: средние (technical/combined/vibe),
счётчики (votes/vibes/full) и `revision`. Хуки `Rating` пересчитывают его после
save/update/delete (включая `updateMany`/`deleteMany` через `distinct`), а
`recomputeFilmStats` делает revision-CAS, чтобы параллельные пересчёты не
затирали друг друга. Списки и страница читают `stats.*` через проекции
`FILM_CARD_PROJECTION`/`FILM_DETAIL_PROJECTION`, топ фильтрует
`participantFilter` — без `$lookup`.

### Проверка

`tests/film-stats.test.js` (4), `tests/film-aggregates.test.js` (14),
`tests/film-indexes-migration.test.js` (4) — все зелёные; миграция
`002-film-stats` и `scripts/reconcile-film-stats.js` (dry-run) добавляют индексы
`stats.*` и пересчитывают существующие фильмы.

## B-FILM/2 — страница фильма отдаёт белый список

**Дата: 28.11.2026.**

### Смысл

`GET /api/films/:id` собирал ответ через `...film`: наружу уходили `createdBy`,
`__v` и любое новое поле схемы. С B-FILM это снова потянуло бы credits/медиа,
хотя странице нужен предсказуемый контракт.

Теперь у страницы свой белый список `FILM_DETAIL_FIELDS`: `_id`, `tmdbId`,
`title`, `year`, `posterPath`, `poster`, `description`, `genres`, `director`,
`actors`, `trailer`, `likesCount`, `createdAt` плюс средние и счётчики.
`createdBy` в него не входит. `shapeFilmAggregates` не менялся; `FILM_CARD_STAGES`
в C1/stats заменён на `FILM_CARD_PROJECTION` (см. выше).

### Проверка

`tests/film-card-fields.test.js` (4): каталог/топ — только карточка, `sort=new`,
страница отдаёт все поля `FILM_DETAIL_FIELDS`, не отдаёт `createdBy`/`__v`,
средние `null → 0`. Всего **372 теста**, все зелёные.

## B-FILM — списки фильмов отдают только карточку

**Дата: 27.11.2026.**

### Смысл

`shapeFilmAggregates` собирал ответ через `...film`, поэтому `GET /api/films` и
`GET /api/films/top` отдавали документ целиком: `createdBy`, `description`,
`director`, `actors`, `trailer`. С B-FILM в каждый список попали бы ещё и
credits/медиа, которые нужны только странице фильма. Это не только лишний
трафик: списки — самый частый запрос, и они тянули из Mongo поля, которые
никто не читает.

Теперь у карточки есть явный белый список `FILM_CARD_FIELDS`: `_id`, `tmdbId`,
`title`, `year`, `posterPath`, `poster`, `genres`, `likesCount` плюс средние и
счётчики. Белый список стоит в двух местах: `$project` в пайплайне
(`FILM_CARD_STAGES`, в C1/stats — `FILM_CARD_PROJECTION`) не даёт тяжёлым полям
приехать из Mongo, а
`shapeFilmAggregates` собирает ответ только из разрешённых полей. `createdAt`
остаётся внутри пайплайна для `sort=new`, но наружу не выходит.

`GET /api/films/:id` — единственное место, где документ отдаётся целиком:
`description`, `director`, `actors`, `trailer`, `createdBy` и будущие
credits/медиа B-FILM.

### Проверка

`tests/film-card-fields.test.js` (4): каталог и топ не содержат
`createdBy`/`description`/`director`/`actors`/`trailer`, `sort=new` не ломается,
страница фильма отдаёт полный документ. Всего **363 теста**, все зелёные.

## C-4 (auth) — бутстрап-админ на пустой базе

**Дата: 27.11.2026.**

### Смысл

Регистрация сама решала, кому дать админку: `User.estimatedDocumentCount() === 0`
превращал первого зарегистрировавшегося в администратора без инвайта и без
подтверждения. Это ломалось в двух местах. Во-первых, после пересоздания или
восстановления базы «как пусто» первый внешний пользователь получал полный
админ-доступ — достаточно было успеть зарегистрироваться раньше оператора.
Во-вторых, два параллельных первых запроса оба видели `0` и оба становились
админами: подсчёт документов не является атомарным решением.

Теперь регистрация вообще не смотрит на количество пользователей и никогда не
выставляет `isAdmin`. На пустой базе без инвайта она отвечает 403 `INVITE_REQUIRED`,
как и на любой другой. Первого админа создаёт оператор одним из двух способов:

- `npm run create-admin -- <никнейм>` — CLI с доступом к `MONGODB_URI`, пароль
  вводится скрыто (или через `--password-stdin`/`ADMIN_PASSWORD`);
- `POST /api/auth/bootstrap` — аварийный HTTP-путь для случая, когда терминала под
  рукой нет.

HTTP-бутстрап включается только `ADMIN_BOOTSTRAP_TOKEN` длиной от 32 символов;
пока переменная пуста или коротка, роут отвечает 404 как неизвестный путь.
Токен сверяется в постоянное время (`crypto.timingSafeEqual` по SHA-256), а
успешная попытка оставляет документ `BootstrapLock` с фиксированным `_id`.
Уникальность `_id` и есть атомарный замок: из параллельных запросов `create()`
проходит ровно у одного, остальные получают duplicate key и 409. Повторный
бутстрап невозможен даже с тем же токеном. Если аккаунт или сессия не создались,
замок и пользователь откатываются, чтобы оператор мог повторить.

### API

`POST /api/auth/bootstrap`

```json
{
  "nickname": "Дмитрий",
  "password": "минимум 8 символов",
  "bootstrapToken": "значение ADMIN_BOOTSTRAP_TOKEN",
  "email": "необязательно",
  "consent": { "personalData": true, "cookies": true }
}
```

- `201` — `{ accessToken, user, message: 'Аккаунт администратора создан' }`,
  сразу выдаются access-токен и refresh-cookie;
- `403 BOOTSTRAP_FORBIDDEN` — токен неверен или `email` не совпал с `ADMIN_EMAIL`;
- `409 BOOTSTRAP_NOT_AVAILABLE` — в базе уже есть администратор;
- `409 BOOTSTRAP_ALREADY_USED` — замок уже израсходован (в том числе если админа
  потом сняли или удалили);
- `404` — `ADMIN_BOOTSTRAP_TOKEN` не задан или короче 32 символов.

Если задан `ADMIN_EMAIL`, поле `email` обязано совпадать с ним без учёта регистра;
это защищает от создания админа на чужой адрес одним украденным токеном.
Регистрация (`POST /api/auth/register`) больше не возвращает `isAdmin: true`
первому пользователю и не требует счётчика документов.

### Проверка

`npm run test:bootstrap` — 10/10: регистрация на пустой базе без инвайта даёт 403 и
не создаёт пользователя; верный токен создаёт ровно одного админа и замок; повтор
и пять параллельных запросов дают 409; неверный токен не сжигает замок; уже
существующий админ закрывает бутстрап; `ADMIN_EMAIL` сверяется без учёта регистра;
почта из запроса сохраняется и нормализуется; CLI-путь `createAdminAccount` пишет bcrypt-хеш. Обновлены `auth-invite.test.js` и
`regression.test.js`: старые тесты «первый пользователь — админ» заменены на
проверку «первый пользователь — обычный пользователь».

## C-4 — на странице «Связь с админами» оставался снятый админ

**Дата: 27.11.2026.**

### Смысл

Список контактов собирался из двух независимых источников: телеграмы действующих
админов из базы и «запасные» из переменной окружения `ADMIN_TELEGRAMS`. Переменная
жила своей жизнью и не знала о правах: человеку снимали админку на сайте, но его
телеграм продолжал висеть на публичной странице, пока кто-нибудь не вспомнит про
`.env` и не передеплоит бэкенд. Получалось, что снятый админ по-прежнему принимал
заявки на доступ, а настоящий список контактов расходился с реальным списком админов.

Теперь источник правды один — база. `GET /api/contact/admins` отдаёт телеграмы
только тех пользователей, у кого прямо сейчас `isAdmin: true` и заполнен `telegram`.
Снял права — контакт исчез со страницы сразу, без правок окружения и деплоя ради
одной строки. Переменная `ADMIN_TELEGRAMS` удалена из `src/config/env.js`,
`.env.example`, README и тестов; в проде её можно просто убрать, код её больше не читает.

### API

`GET /api/contact/admins` — формат ответа прежний (`{ admins: [{ nickname, telegram }] }`),
но без записей с `nickname: null` из окружения. Телеграм задаётся в админке
(«Пользователи» → телеграм) или командой `node scripts/set-telegram.js <ник> <@телеграм>`.

### Проверка

`node --test tests/contact.test.js` — 12/12: контакт действующего админа виден, снятый
с должности админ не показывается даже с заполненным телеграмом, одинаковые телеграмы
не дублируются.

## C-3 — двойные начисления при параллельных запросах (security-фикс)

**Дата: 14.11.2026.**

### Смысл

Награды выдавались не по факту перехода состояния, а после него: код писал оценку,
лайк или статус модерации, а затем отдельными запросами начислял баллы, увеличивал
счётчик и создавал событие. Между записью и начислением не было никакой связи, поэтому
два одновременных запроса оба считали себя первыми.

Что ломалось: параллельный vibe-POST давал +4 балла, +2 к счётчику `vibes` и два
события при одной оценке; параллельный full-POST дважды начислял 10 (или 20) баллов,
потому что решение принималось по `existing`, прочитанному до записи; двойной клик
админа по «одобрить» дважды платил автору, а двойной «отклонить» дважды списывал;
лайки собирали один и тот же `userId` в массив дважды и платили за каждый; `Action`
не имел уникального индекса, так что БД даже не могла отсечь дубль; `addPoints`
выполнял три независимых запроса, а `updateAchievements` перезаписывал массив
достижений по принципу «прочитал — изменил — записал».

Теперь каждое начисление привязано к переходу, который БД подтверждает атомарно:
уникальный индекс `Action` делает награду идемпотентной (ключ —
`userId + actorId + refId + type`), `findOneAndUpdate` с условием на старое состояние
сообщает, состоялся ли переход, лайки ставятся через `$addToSet`, а достижения —
через `$addToSet` плюс очередь на пользователя. Повторный запрос теперь не находит
перехода и молча ничего не начисляет, а не «начисляет второй раз».

### API

- `addPoints(userId, actorId, type, points, refId)` (`src/utils/points.js`) возвращает
  `true`/`false`: сначала `Action.create` (дубль по уникальному индексу → `false`),
  потом `$inc` баллов; если пользователя нет — действие удаляется и возвращается `false`.
  Новый тип действия `rating_upgrade` отделяет +8 за апгрейд от +2 за vibe.
- `removePointsByAction(...)` — `findOneAndDelete` вместо чтения и удаления: списать
  может только тот, кто удалил запись.
- `src/models/Action.js`: индекс `{userId, actorId, refId, type}` стал `unique`.
  На существующей базе перед деплоем нужен `node scripts/dedupe-actions.js`
  (dry-run по умолчанию, `--apply` — почистить дубли и вычесть лишние баллы).
- `POST /api/ratings`: обе ветки используют `includeResultMetadata` и начисляют только
  при `updatedExisting === false`; апгрейд vibe → full идёт отдельным атомарным
  `findOneAndUpdate({ userId, filmId, completeness: 'vibe' })`, поэтому платит ровно
  один из параллельных запросов.
- `PUT /api/admin/reviews/:id/approve|reject`, `.../comments/:id/...`: переход
  доказывается `findOneAndUpdate({ _id, status: { $ne: 'approved' } }, ...)`;
  повторное одобрение не платит. Отклонение одобренного теперь снимает баллы,
  счётчик и событие — иначе после повторного одобрения награда задваивалась бы.
- Лайки (`POST /api/comments/:id/like`, `POST /api/reviews/:id/like`): `$addToSet`
  в одном запросе с условиями «не свой» и «ещё не лайкал»; повторный лайк — тот же
  `400` с прежним текстом, но баллы и счётчик начисляются только победителю.
- `updateAchievements` (`src/utils/helpers.js`): `$addToSet` + последовательная очередь
  на пользователя в рамках процесса, событие `achievement` — только для реально новых.

### Проверка

`node --test tests/concurrency.test.js` — 14/14 на `mongodb-memory-server`: по пять
параллельных vibe/full/upgrade-запросов, двойное одобрение рецензии и комментария
двумя админами, цикл «отклонили → одобрили», два параллельных отклонения, пять
параллельных лайков комментария и рецензии, гонка `addPoints`/`removePointsByAction`,
уникальность `Action` и гонка `updateAchievements`. В каждом сценарии проверяются
баллы, счётчик, количество `Action` и `Event`.

Регрессия: `tests/counters.test.js` 15/15 (заглушки переведены на
`findOneAndUpdate`), `tests/poster.test.js` 17/17 (добавлена заглушка `User.updateOne`).
`scripts/dedupe-actions.js` проверен на временной базе с дублями: dry-run ничего не
удаляет, `--apply` оставляет самую раннюю запись, вычитает 10 баллов за два лишних
`Action`, собирает уникальный индекс и после этого повторная вставка падает с `11000`.
Полный прогон — 348/348.

## C-2 — обход per-IP лимитеров подделкой заголовков (security-фикс)

**Дата: 14.11.2026.**

### Смысл

`clientIp()` подставлял в ключ лимита `cf-connecting-ip` и `x-real-ip` без проверки,
откуда пришёл запрос. Эти заголовки пишет инфраструктура, но приложение их не
различало, поэтому любой клиент, достучавшийся до origin (onrender.com, health-check,
прямой адрес), присылал `cf-connecting-ip: 1.2.3.4` и получал свежее ведро на каждый
запрос. Обходились `authLimiter` 10/15 мин (брутфорс паролей), `registerLimiter`
10/час, `ratingLimiter` 40/час (накрутка), `likeLimiter` 200/час, `contactLimiter`
5/час, `globalLimiter` 200/мин и `imageLimiter` 1200/мин.

Теперь заголовок принимается только от проверенного прокси: адрес соединения
(`req.ip`, а при `trust proxy: 1` это последняя запись `x-forwarded-for`, дописанная
edge Render) должен лежать в сетях этого прокси. Cloudflare опознаётся по списку
`CLOUDFLARE_PROXY_CIDRS`, свой nginx — по `TRUSTED_PROXY_CIDRS` (по умолчанию пусто).
Во всех остальных случаях ключ — `req.ip`: подделать адрес соединения заголовком нельзя.

### API

- `clientIp(req)` (`src/middleware/security.js`): `cf-connecting-ip` — только если
  `req.ip` в сетях Cloudflare; `x-real-ip` — только если `req.ip` в
  `TRUSTED_PROXY_CIDRS`; иначе `ipKeyGenerator(req.ip)`.
- `createClientIp({ trustedProxyCidrs })` — фабрика для тестов и нестандартных прокси.
- Новая переменная окружения `TRUSTED_PROXY_CIDRS` (CIDR через запятую, по умолчанию
  пусто; нужна только для своего nginx).
- `app.set('trust proxy', 1)` не менялся: ровно один хоп, поднимать число нельзя —
  иначе при обходе второго прокси ключ станет клиентским значением XFF.
- Сами лимиты и их окна не изменились; за Cloudflare каждый посетитель по-прежнему
  получает своё ведро (соседи по edge-ноде не страдают).

### Проверка

`node --test tests/rate-limit-ip.test.js` — 15/15: подделка `cf-connecting-ip` /
`x-real-ip` от чужого адреса игнорируется, Cloudflare-путь и `TRUSTED_PROXY_CIDRS`
работают, `::ffff:`-адреса и IPv6, три интеграционных теста на реальном
`express-rate-limit` (ротация cf-заголовков с одного IP даёт 429 на четвёртом запросе,
разные `cf-connecting-ip` за одним edge — разные вёдра, подделка `x-forwarded-for`
не меняет ключ). Mongo не нужен.

## CORS у прокси постеров (фикс кэша и Vary)

**Дата: 14.11.2026.**

### Смысл

Постер не попадал в шеринг-карточку: canvas грузит картинку с
`crossOrigin='anonymous'`, а прокси отдавал её без `Access-Control-Allow-Origin`
и при этом затирал `Vary` значением `Accept-Encoding`. Обычный `<img>` на
странице фильма качал тот же URL без `Origin` (значит, и без ACAO) и клал ответ
в кэш браузера на год — `Cache-Control: immutable`. Дальше canvas-запрос получал
из кэша запись без CORS, `loadImage` молча возвращал `null`, и карточка рисовала
градиент. У всех и всегда, пока кэш не очистят вручную.

Фикс: `Vary` только дополняется (`Vary: Origin, Accept-Encoding`), ACAO ставится
на 200, 304 и ошибки (`*`, если `cors()` не поставил конкретный origin), ошибки
прокси больше не кэшируются (`Cache-Control: no-store`). Фронтенд дополнительно
качает постер через `fetch` → blob и просит его по отдельному
`&variant=card` URL, чтобы старые отравленные записи кэша не мешали.

### API

- `GET /api/tmdb-image`, `GET /api/poster/:size/*path` — `Access-Control-Allow-Origin`
  на 200/304/4xx-5xx; `Vary` больше не теряет `Origin`; `Cache-Control: no-store`
  у ошибок.
- Необязательный query-параметр `variant` (например `variant=card`) игнорируется —
  это только ключ кэша для canvas-загрузки.
- Формат тела, ETag и кэширование успешных ответов (`public, max-age=31536000,
  immutable`) не изменились.

### Проверка

`node --test tests/poster-cors.test.js` — 6/6: связка `cors()` + handler через
настоящий express (`Vary: Origin` не теряется, ACAO равен origin), standalone
режим Vercel (`ACAO: *`), 304 с CORS, отсутствие дублей в `Vary`, `no-store`
у ошибок. `tests/poster.test.js` не менял ожиданий, кроме заглушки `res`
(`getHeader`). Сами постеры на проде не проверялись: постер в живом браузере
нужно перезагрузить один раз, чтобы запись кэша обновилась.

## C-1 — приватность Rating (security-фикс)

**Дата: 14.11.2026.**

### Смысл

`Rating.ip` писался «для антифрода», но уходил наружу: `GET /api/ratings/:id/details`
без авторизации спредил документ вместе с `ip`, `weight`, `likes` и `userId`;
рецензии и публичная вкладка профиля populate'или `ratingId` целиком, поэтому IP
автора получал любой аноним. IP + ник + оценка — готовый датасет для деанона,
нарушение собственной политики `/privacy#personal-data`, 152-ФЗ и GDPR.

Фикс в две линии обороны: `ip` больше не выбирается из Mongo без явного
`.select('+ip')`, а наружу уходит только белый список полей. `weight` остаётся
selectable (на нём держатся гейты и сохранение веса при апгрейде), но в ответы
не попадает.

### API

- `Rating.ip` — `select: false`; запись при vibe/full-апдейте не изменилась.
- `utils/ratingView.js`: `toPublicRating()` и `REVIEW_RATING_SELECT` —
  `_id, userId, filmId, completeness, genrePreset, blockWeights, scores, vibe,
  technicalScore, combinedScore, textReview, createdAt`.
- `POST /api/ratings` (vibe, повторный vibe, full), `GET /api/ratings/user`,
  `GET /api/ratings/:id/details`, `userRating` в `GET /api/films/:id` —
  отвечают DTO, без `ip`, `weight`, `vibeCreatedAt`, `likes`.
- `Review.ratingId` во всех выдачах (`/api/reviews`, `/details/:id`, `/user`,
  `/api/users/:id/reviews`) — явный select + `toPublicReview()`; `__v` больше
  не утекает. `POST /api/reviews` — тоже.
- Формат ответов для фронта не изменился: `scores`, `blockWeights`,
  `genrePreset`, `userId.nickname`, `combinedScore`, `filmId` на месте.

### Проверка

`node --test tests/rating-privacy.test.js` — 5/5: рекурсивный обход JSON всех
11 публичных ответов (ключи `ip`/`weight`/`vibeCreatedAt` и значение IP),
контракт фронта, `ip` в БД под явным `select`, POST-ответы оценок и рецензий.
Регрессия: 196/196 в 11 файлах на `mongodb-memory-server` (`vibe-rating`,
`review-gating`, `comment-gating`, `profile-tabs`, `film-aggregates`,
`film-likes`, `privacy`, `watchlist`, `watch-diary`, `comment-targets`,
`catalog-filters`). Старые 112 в отдельных файлах (`regression`, `auth-invite`,
`auth-refresh`, `contact`, `counters`, `errorHandler`, `poster`) — 112/112 на
локальном `mongod` 127.0.0.1:27017. Итого 303/303. Живой прод не проверялся.

## 6.0.2 — отмена вайба

**Дата: 03.11.2026.**

### Смысл

Вайб можно было поставить, но не снять. Пользователь оставался с оценкой,
которую не хотел, а счётчики/баллы/событие/дневник нельзя было откатить
согласованно. Добавлена отмена только vibe-оценки; полная оценка
по-прежнему не удаляется.

### API

`DELETE /api/ratings/:id` (auth, `writeLimiter`):

- владелец и `completeness: 'vibe'`; иначе `404 NOT_FOUND` / `400
  FULL_RATING_CANNOT_BE_CANCELLED`;
- удаляет `Rating`, `Action` типа `rating`, `Event` типа `vibe` с
  `contentId = ratingId`; отвязывает `Watch.ratingId`;
- `counters.vibes -1`, `totalPoints -2`; ответ `{ deleted: true, filmId }`.

`GET /api/events` для `vibe` отдаёт `metadata.vibe` (1–10) и `score: null`;
фронт показывает `вайб N`.

### Проверка

`node --test tests/vibe-rating.test.js` — 17/17, включая отмену (оценка,
событие, Action, счётчик, баллы, Watch), запрет full и чужую оценку.
`node --check` изменённых файлов — OK. Живой прод не проверялся.

## 6.0.1 — сортировка оценок в профиле

**Дата: 03.11.2026.**

### Смысл

Вкладка `/users/:id/ratings` пагинирована, поэтому клиентская сортировка
«новые/старые/высокие/низкие» не могла работать по всему списку. Сортировка
перенесена в запрос.

### API

`GET /api/users/:id/ratings?sort=new|old|high|low`:

- default `new` — `createdAt desc` (B9/3A), неизвестное значение → `new`;
- `old` — `createdAt asc`;
- `high` / `low` — `combinedScore` по убыванию/возрасту; vibe без балла
  (`combinedScore: 0`) идёт после full-оценок.

### Проверка

`node --test tests/profile-tabs.test.js` — 22/22, включая новый тест на четыре
сортировки и fallback. Живой прод не проверялся.

## 6.0 — серверные фильтры каталога

**Дата: 03.11.2026.**

### Смысл

Фронт получил отдельный каталог всей библиотеки. Чтобы фильтры не были
декоративными, `GET /api/films` теперь фильтрует и считает `total` на сервере,
а не отдаёт всю коллекцию с сортировкой.

### API

| Метод | Путь | Параметры | Ответ |
|---|---|---|---|
| GET | `/api/films` | `q`, `genre`, `yearFrom`, `yearTo`, `rated`, `sort`, `page`, `limit` | `{ films, pagination: {page,limit,total,pages}, sort }` |
| GET | `/api/films/facets` | — | `{ genres: [{value,count}], years: {min,max} }` |

- `q` — экранированный regex по `title` (регистронезависимо), до 100 символов.
- `genre` — точное значение из `Film.genres`.
- `yearFrom/yearTo` — диапазон `Film.year`.
- `rated` — `with|without` (также `1|0`): `votesCount > 0` / `= 0`.
- `sort` — `technical|vibe|combined|new|title`; `title` — новый, по алфавиту.
- `pagination.total` — после всех фильтров.
- `/facets` объявлен до `/:id`, иначе `facets` перехватывается как id.

### Проверка

- `node --test tests/catalog-filters.test.js` — 6/6: q, escaped metacharacters,
  genre+year, rated, title/new sort + pagination, facets.
- Живой прод не проверялся.

## 5.9 — B9: вкладки профиля и закреплённое достижение

**Дата: 29.10.2026.**

### Смысл

Профиль перестаёт быть одним тяжёлым ответом. Карточка — компактная: пользователь,
счётчики, закреплённое достижение и количество достижений. Оценки, рецензии и
комментарии живут на отдельных вкладках с пагинацией, приватностью и статус-фильтром.
Появляется «витрина»: одно достижение можно закрепить на карточке.

### API

| Метод | Путь | Доступ | Описание |
|---|---|---|---|
| GET | `/api/users/:id/ratings` | — (скрытый → 404) | `{ items, pagination }`, vibe + full, `completeness` в каждом, `film` популен |
| GET | `/api/users/:id/reviews` | — (скрытый → 404) | `{ items, pagination }`, `status: approved` для чужих, всё для владельца/админа |
| GET | `/api/users/:id/comments` | — (скрытый → 404) | `{ items, pagination }`, оба `targetType`, `targetType` в каждом |
| GET | `/api/users/me/pinned-achievement` | access | `{ pinnedAchievement }` |
| PUT | `/api/users/me/pinned-achievement` | access | `{ achievement: string \| null }` |

`GET /api/users/:id` теперь отдаёт `{ user: { …, counters, pinnedAchievement,
achievementsCount } }` без массивов `ratings`, `reviews`, `comments`, `watches`,
`achievements`. `GET /api/users/:id/achievements` не менялся.

### Зафиксированные решения

- **B9/1B** — legacy-массивы удалены из `GET /api/users/:id` сразу, без «одного релиза»,
  deprecated-режима и feature-flag. Фронт 3.9 сломается осознанно: так обновление
  нельзя забыть, а двойной формат не тянется через релизы. Вкладки — единственный путь.
- **B9/2B** — `/ratings` отдаёт и vibe, и full одним списком, `completeness` в каждом
  элементе. `counters.vibes` сходится с числом vibe-записей.
- **B9/3A** — сортировка только по дате (`createdAt desc`, затем `_id desc`).
  Параметр `?sort=` не добавлялся: это была бы 3C.
- **B9/4A** — `/ratings` отдаёт **все** оценки, поэтому `counters.ratings` (только full)
  намеренно не равен `pagination.total` (все). Это не исправляется удалением vibe
  из списка; `counters.vibes` — отдельный счётчик.
- **B9/7A** — `:id = me` для своих вкладок. Новых `/me/*` нет, кроме
  `/me/pinned-achievement`; `/me/likes` из B7 остаётся.
- **B9/9A** — `/comments` включает оба `targetType` (`film` и `review`), `targetType`
  есть в каждом элементе. У `review`-комментария `targetId` — id рецензии, а `target` —
  популенная рецензия; у `film` `target: null`, фильм уже в `film`.
- **B9/privacy** — при скрытом профиле без прав **все** вкладки отдают
  `404 PROFILE_HIDDEN`, как дневник, watchlist и «Понравившиеся». Публичные
  эндпоинты контента не меняются: скрыт профиль, а не опубликованный текст.
- **B9/pinned-achievement** — `User.pinnedAchievement: String | null` (default `null`),
  значение — строка из `achievements`, без индекса, без ObjectId и без ссылки.
- **B9/achievement-validation** — `PUT` принимает только достижение, которое уже есть
  в `User.achievements`; иначе `400 ACHIEVEMENT_NOT_EARNED`. `null` снимает закрепление.
- **B9/pinned-lost** — если `pinnedAchievement` отсутствует в `achievements`, чтение
  отдаёт `null` и пишет `[WARN]`, не падая.
- **B9/profile-shape** — `pinnedAchievement` и `achievementsCount` живут в объекте
  `user`, рядом с `counters`: карточка остаётся одним объектом. При скрытом профиле
  заглушка их не содержит.
- **B9/migration** — `scripts/add-pinned-achievement.js`: `pinnedAchievement: null`
  всем, у кого поля нет; идемпотентно, `--dry-run`.

### Тесты и миграция

- `tests/profile-tabs.test.js` — 21 тест.
- Всего 298 тестов, все зелёные.
- `node scripts/add-pinned-achievement.js --dry-run` → apply → повторный `--dry-run`
  даёт `без поля: N → 0`.

## 5.8 — B8: полиморфные комментарии (фильм | рецензия)

**Дата: 29.10.2026.**

### Смысл

Два разных разговора, которые не должны смешиваться:
комментарий к фильму — «финал это сон героя», комментарий к рецензии — «ты пишешь, что
сон, но посмотри на сцену в баре». Рецензия перестаёт быть монологом: под ней появляется
тред, а комментарии к фильму не засоряются обсуждением чужих текстов.

`Comment` стал полиморфным: `targetType: 'film' | 'review'` + `targetId`. Поле `filmId`
**остаётся** legacy-полем: по нему работают старый роут, профиль и агрегаты.

### API

| Метод | Путь | Доступ | Описание |
|---|---|---|---|
| POST | `/api/comments` | access | `{ targetType, targetId, text, parentId? }`; без `targetType` — считается `film` (совместимость) |
| GET | `/api/comments?targetType=film\|review&targetId=…` | — | пагинация `{ items, pagination }`, корни + ответы; без `targetType` → 400 |
| GET | `/api/comments/:filmId` | — | старый роут, формат не менялся: массив, **только** комментарии к фильму |
| POST | `/api/comments/:id/like` | access | без изменений, не гейтится |

Поведение по типам цели:

- `targetType: 'film'` — гейтинг B3 как раньше: нужна любая оценка фильма, иначе
  `403 RATING_REQUIRED_FOR_COMMENT`.
- `targetType: 'review'` — гейтинг **не применяется**, оценки не нужно: обсуждаем текст,
  а не фильм. `filmId` берётся из рецензии, `filmId` из тела игнорируется.
- Оба типа проходят премодерацию `pending` → `approved`/`rejected`.

### Зафиксированные решения

- **B8/schema** — полиморфизм `targetType` + `targetId`; `filmId` не удаляется (по нему
  работают старый роут, профиль и агрегаты). Pre-validate подставляет `targetId = filmId`
  для film-комментариев, поэтому любые пути создания остаются корректными.
- **B8/legacy-read** — отсутствующий `targetType` читается как `'film'` прямо в фильтрах:
  окно «деплой → миграция» не заставляет старые комментарии исчезнуть.
- **B8/1A** — комментировать можно только опубликованную рецензию (`approved`).
  Посторонним — `404` (не раскрываем существование черновика), автору и админу —
  `403 REVIEW_NOT_PUBLISHED`. **`rejected` ведёт себя как `pending`.**
- **B8/2A** — для `targetType: 'review'` `filmId` из тела игнорируется: источник истины —
  `review.filmId` (тот же принцип, что B4/1A с `ratingId`).
- **B8/3A** — старый `GET /api/comments/:filmId` отдаёт **только** `targetType: 'film'`.
  Это не косметика: у комментариев к рецензиям `filmId` тоже заполнен, и без фильтра
  треды под рецензиями протекали бы в список фильма и дублировались.
- **B8/4A** — миграция `scripts/migrate-comment-target.js`: `targetType: 'film'`,
  `targetId = filmId`, идемпотентно, `--dry-run`.
- **B8/5A** — индексы: старый `{ filmId, createdAt }` остаётся (по нему работает старый
  роут), добавлен `{ targetType, targetId, createdAt }`.
- **B8/6A** — `Review.commentsCount` не заводим: количество считается `countDocuments`
  по индексированному полю. Денормализация — обязательство поддерживать консистентность
  во всех путях, а потребителя (тред под рецензией) это не ускоряет.
- **B8/7B** — событие в ленту создаётся только для комментариев к фильму. Комментарий
  к рецензии — ответ автору в треде, а не активность для всех (тот же принцип, что
  B7/event для лайков). Новый тип события не заводился.
- **B8/parent** — ответ обязан совпадать по `targetType`/`targetId` с родителем, родитель
  должен быть `approved` (нельзя отвечать на невидимый pending), вложенность — один
  уровень. Иначе `400`.
- **B8/compat** — POST без `targetType` трактуется как комментарий к фильму,
  `targetId` берётся из `targetId` или `filmId`. Иначе деплой B8 сломал бы комментарии
  до деплоя F-серии.

### Код и тесты

- `src/models/Comment.js` — полиморфизм, pre-validate страховка, второй индекс.
- `src/routes/comments.routes.js` — нормализация цели, гейт только для film,
  новый `GET /api/comments`, старый роут с фильтром по типу, проверки `parentId`.
- `src/routes/admin.routes.js` — в очереди виден `targetType`; `approve` создаёт событие
  только для film-комментариев.
- `src/routes/users.routes.js` — профиль отдаёт `targetType`/`targetId` у комментариев,
  иначе фронт не отличит комментарий к фильму от ответа под рецензией.
- `tests/comment-targets.test.js` — 23 теста: гейтинг только для film, комментарии
  к рецензии без оценки, pending/rejected (404 посторонним, 403 автору/админу),
  игнор `filmId`, правила `parentId`, новый и старый роуты, изоляция слоёв,
  терпимость к немигрированным, лайк, модерация (событие только для film),
  админ-очередь, видимость ника скрытого автора, миграция.
- Итого **277 тестов**, все зелёные.

### Миграция

```bash
node scripts/migrate-comment-target.js --dry-run
node scripts/migrate-comment-target.js
```

## 5.7 — B7: сердечко фильма (FilmLike)

**Дата: 29.10.2026.**

### Смысл

Четвёртая ось после «смотрел», «думаю» и «хочу посмотреть»: «мне нравится».
Сердечко — эмоция, а не суждение: можно оценить на 2/10 и лайкнуть, можно оценить
на 10/10 и не лайкнуть. Отдельная коллекция `filmlike`, одна запись на пару user+film,
не массив в `Film` и не массив в `User` (массив ломает пагинацию, `canViewProfile`
и сверку публичного счётчика).

### API

| Метод | Путь | Доступ | Описание |
|---|---|---|---|
| POST | `/api/films/:id/like` | access | поставить сердечко (идемпотентно) → `200 { liked: true, likesCount }` |
| DELETE | `/api/films/:id/like` | access | снять сердечко (идемпотентно) → `200 { liked: false, likesCount }` |
| GET | `/api/films/:id` | — | добавлены `liked` (для анонима `false`) и `likesCount` |
| GET | `/api/users/:id/likes` | — | публичные «Понравившиеся»; скрытый профиль без прав → `404 PROFILE_HIDDEN` |
| GET | `/api/users/me/likes` | access | свои «Понравившиеся», без гейтинга |

### Зафиксированные решения

- **B7/1A** — «двойной клик не наказывается» реализован **разделением намерения**,
  а не toggle: `POST` = «поставь», `DELETE` = «сними». Причина: с настоящим toggle
  два одновременных `POST` — это два переключения, и второй запрос, увидев созданный
  лайк, снял бы его. Тогда результат зависит от планировщика: тест проходил в общем
  прогоне и падал в одиночном. Разделение намерения делает оба сценария
  детерминированными, без таймеров и скрытого поведения. Клиент выбирает действие
  по `liked`, который он и так получает из карточки фильма.
- **B7/2A** — лайки с `weight: 0` **не** входят в публичный `Film.likesCount`,
  но **входят** в личный `counters.filmLikes`.
- **B7/4A** — достижения не зависят от `counters.filmLikes`: в `effective` он не входит,
  новых ачивок за лайки нет, `updateAchievements` на лайке не вызывается.
- **B7/5C** — `Film.likesCount` денормализован, сверяется `scripts/reconcile-film-likes.js`.
- **B7/6=404** — публичный список при скрытом профиле и зрителе без прав отдаёт 404,
  как дневник (B-PRIVACY) и watchlist (B6). Проверка — через `canViewProfile`,
  без копии логики.
- **B7/7A** — миграция `scripts/add-film-likes-fields.js` (поля `Film.likesCount`
  и `User.counters.filmLikes`).
- **B7/8B** — `likeLimiter`: 200/час **на IP**, по аналогии с `ratingLimiter`;
  висит и на `POST`, и на `DELETE`.
- **B7/not-gated** — `POST`/`DELETE` лайка и `GET /api/users/me/likes` приватностью
  не гейтятся: свой список доступен владельцу всегда.
- **B7/event** — событие в ленту не создаётся: «X лайкнул фильм Y» — шум.
- **B7/weight** — `FilmLike.weight` — снимок `User.trustWeight` на момент лайка
  (тот же паттерн, что `Rating.weight`).
- **B7/unique** — уникальность `(userId, filmId)` это фича, а не ограничение.
- **B7/recount** — при пометке фермы **полный пересчёт** затронутых фильмов, а не
  инкремент «на количество активных лайков»: операция идемпотентна, не накапливает
  дрейф при частичном сбое и совпадает по логике с reconciliation-скриптом.
  Снятие пометки — симметрично.

### Два разных числа — не путать

| Поле | Смысл | Вес |
|---|---|---|
| `Film.likesCount` | сколько сердечек у фильма (публичный агрегат) | только `weight > 0` |
| `User.counters.filmLikes` | сколько лайков поставил человек (личный счётчик) | все, включая `weight: 0` |

Тест «два пользователя лайкнули один фильм» проверяет именно это: у фильма `2`,
у каждого в профиле `1`.

### Код и тесты

- `src/models/FilmLike.js` — индексы `{userId, filmId} unique`, `{userId, addedAt}`,
  `{filmId, weight}`.
- `src/models/Film.js` — `likesCount` (default 0, min 0).
- `src/routes/films.routes.js` — `POST`/`DELETE /:id/like`, `liked` и `likesCount`
  в карточке фильма.
- `src/routes/users.routes.js` — `/me/likes` (до `/:id/likes`!) и `/:id/likes`.
- `src/utils/filmLikesQuery.js` — общая выдача списков (вес лайка наружу не отдаётся).
- `scripts/flag-sybil-accounts.js` — теперь трогает четыре места: `User.trustWeight`,
  `Rating.weight`, `FilmLike.weight`, `Film.likesCount`; в отчёт добавлены
  `likesUpdated`, `likesRestored`, `filmsRecomputed`.
- `src/utils/counterMaintenance.js` — `filmLikes` убран из `unsupportedCounters`
  и считается по `FilmLike` (иначе `$set: { counters }` обнулил бы счётчик).
- `tests/film-likes.test.js` — 19 тестов; прогон трижды подряд без флейков.
- Итого **254 теста**, все зелёные.

### Миграции (до деплоя, обе идемпотентны)

```bash
node scripts/add-film-likes-fields.js --dry-run
node scripts/add-film-likes-fields.js
node scripts/reconcile-film-likes.js --dry-run
node scripts/reconcile-film-likes.js
```

## 5.6 — B6: watchlist («хочу посмотреть»)

**Дата: 29.10.2026.**

### Смысл

Третья ось после «смотрю» (дневник) и «думаю» (оценка): «собираюсь увидеть».
Самое дешёвое действие в системе — один клик, без оценки, дневника и текста.
Watchlist — **состояние**, а не история: на пару user+film ровно одна запись,
в отличие от дневника с пересмотрами. Это отдельная коллекция, а не массив в `User`:
массив ломает пагинацию, `populate` и лимиты.

Не гейтится ничем: ни vibe/full (B3/B4), ни модерацией, ни приватностью.
Свой список доступен владельцу всегда.

### API

| Метод | Путь | Доступ | Описание |
|---|---|---|---|
| POST | `/api/watchlist` | access | `{ filmId }`; первое добавление → `201`, повторное → `200`; `{ inWatchlist: true }` |
| DELETE | `/api/watchlist/:id` | access | своё; несуществующее/удалённое → `200 { inWatchlist: false }`; чужое → `404` |
| GET | `/api/watchlist/check/:filmId` | access | `{ inWatchlist: bool }` для кнопки на странице фильма |
| GET | `/api/watchlist/user` | access | свой список, `page`, `limit` (<=100), populate + `posterUrl` |
| GET | `/api/users/:id/watchlist` | — | публичный список; при скрытом профиле без прав → `404 PROFILE_HIDDEN` |

### Зафиксированные решения

- **B6/1A** — удаление идемпотентно: несуществующая запись даёт `200` и
  `{ inWatchlist: false }`, никакого `404` и никакого `{ deleted: bool }`.
  Счётчик не уходит в минус (`incCounter` это гарантирует).
- **B6/2A** — watchlist не влияет на достижения: `updateAchievements` не вызывается,
  в `effective` не входит, отдельной ачивки нет. Намерение не кормит геймификацию.
- **B6/3B** — автоудаления из watchlist при создании `Watch` **нет**: бэк watchlist
  при этом не трогает вообще. Фильм остаётся в списке до явного удаления;
  предложение «убрать из «Хочу посмотреть»?» — задача F-серии.
- **B6/4=404** — публичный watchlist скрытого профиля без прав отдаёт `404`, как дневник
  в B-PRIVACY; проверка через `canViewProfile` из `utils/privacy.js`, без копии логики.
- **B6/5A** — миграция `scripts/add-watchlist-counters.js` явная, идемпотентная,
  с `--dry-run`; счётчик выставляется по факту из коллекции.
- **B6/6B** — лимитер `watchlistLimiter`: 200 добавлений в час **на аккаунт**
  (`keyGenerator` → `userId`, лимитер стоит после `authenticate`). Переделка на IP
  не понадобилась; `validate: false`, потому что стандартные проверки библиотеки
  рассчитаны на IP-ключ.
- **B6/not-gated** — `POST`, `DELETE`, `GET /api/watchlist/user` и
  `GET /api/watchlist/check/:filmId` приватностью не гейтятся.
- **B6/event** — событие в ленту при добавлении не создаётся: намерение, а не действие.
- **B6/unique** — уникальность `(userId, filmId)` это фича: двойной клик не наказывается,
  а гонка двух `POST` разрешается уникальным индексом (второй получает `200`, а не `409`).

### Счётчик и обслуживание

`counters.watchlist` инкрементится при создании и декрементится при удалении.
Важная находка: в `counterMaintenance` этот счётчик лежал в `unsupportedCounters`
как всегда-ноль, а `processUsers` делает `$set: { counters }` **целиком** — то есть
ближайший `migrate-counters.js` / `reconcile-counters.js` обнулил бы новый счётчик.
Поэтому `watchlist` убран из `unsupportedCounters` и считается через
`WatchlistItem.countDocuments`.

### Код и тесты

- `src/models/WatchlistItem.js` — `userId`, `filmId`, `addedAt`; индексы
  `{userId, filmId} unique`, `{userId, addedAt}`, `{filmId}`.
- `src/routes/watchlist.routes.js` — API; `src/utils/watchlistQuery.js` — общая выдача;
  `src/utils/paging.js` — общая пагинация (вынесена из дневника).
- `tests/watchlist.test.js` — 17 тестов: добавление/повтор/удаление/идемпотентность,
  чужое удаление, `check`, пагинация и `posterUrl`, приватность во всех вариантах,
  отсутствие влияния на достижения и события, независимость от `Watch`,
  лимит 201-го запроса (с ротацией IP — доказывает, что ключ на аккаунт), миграция.
- `tests/counters.test.js` — `watchlist` в ожиданиях и стаб `WatchlistItem`.
- Итого **235 тестов**, все зелёные.

### Миграция

```bash
node scripts/add-watchlist-counters.js --dry-run
node scripts/add-watchlist-counters.js
```

Коллекция `watchlistitems` новая, данных для переноса нет — создаются только индексы.

## 5.5 — B-PRIVACY: приватность профиля и ленты, Event.userId, retro-fit B5

**Дата: 29.10.2026.**

### Смысл

Два независимых флага (D1): `hideProfile` — скрыть страницу профиля, `hideFromFeed` — не
мелькать в общей ленте. Скрываются только **личные** разделы (A2): дневник, оценки,
достижения (и watchlist, когда появится). Рецензии и комментарии остаются видимыми там,
где опубликованы (C2), оценки скрытого пользователя продолжают участвовать в средних
фильмов (F1). Ник и аватар видны всегда — они и так светятся в рецензиях и комментариях.

### API

Новое:

| Метод | Путь | Что делает |
|---|---|---|
| GET | `/api/users/me/privacy` | текущее состояние флагов |
| PUT | `/api/users/me/privacy` | partial update `{ hideProfile?, hideFromFeed? }`, лог только при фактическом изменении |

Изменено:

| Путь | Поведение при скрытом профиле и зрителе без прав |
|---|---|
| `GET /api/users/:id` | `200` с заглушкой `{ user: { id, nickname, avatar, isHidden: true } }` |
| `GET /api/users/nickname/:nickname` | `200` с `{ id, nickname, avatar, isHidden: true }` |
| `GET /api/users/:id/achievements` | `404 PROFILE_HIDDEN` |
| `GET /api/users/:id/watches` | `404 PROFILE_HIDDEN` |
| `GET /api/events` | события авторов с `hideFromFeed` исключены |
| `GET /api/top/users` | скрытые профили исключены |

Добавлены два пути, которых не хватало B5 относительно спецификации:
`GET /api/users/:id/watches` (алиас публичного дневника) и `GET /api/watches/:filmId/count`
(`{ filmId, count }`, без фильтрации скрытых).

Скрытыми правами обладают владелец, админ и — в будущем — «друзья»
(`canViewProfile`, ветка-заглушка с `// TODO: B-SOCIAL`).

### Event.userId (вариант A)

- `Event.userId` + индекс `{ userId, createdAt }`. `user` (ник) остаётся для отображения:
  фильтровать приватность по нику нельзя, ник — отображаемое имя, а не связь.
- `createEvent` переведён на параметры-объектом, `userId` обязателен. Без автора событие
  **не создаётся** и пишет ошибку в лог: иначе появилась бы запись, которую невозможно
  скрыть по приватности.
- Обновлены все места создания событий: `rating` (новая и апгрейд), `vibe`,
  `film_add`, `comment` (одобрение), `review` (одобрение), `achievement`.
  Мест, создающих `Event` в обход `createEvent`, **не было** — единственный `Event.create`
  живёт внутри `createEvent`.
- `scripts/add-event-userid.js` — миграция по нику, идемпотентна, `--dry-run`, печатает
  число несматченных. Правило: 0 — норма, ровно 1 — осиротевшее событие пропускается
  с логом, **больше 1 — стоп** без записи и с кодом 1 (нужен разбор).

### Зафиксированные решения

- **B-PRIVACY/A2** — скрываются только личные разделы; рецензии и комментарии видны.
- **B-PRIVACY/B3+** — скрытый профиль видят владелец, админ, в будущем «друзья»;
  `canViewProfile` написан с веткой-заглушкой под B-SOCIAL.
- **B-PRIVACY/C2** — скрытие профиля не отзывает опубликованное.
- **B-PRIVACY/D1** — два независимых флага, partial update не сбрасывает второй.
- **B-PRIVACY/E2** — заглушка: только ник и аватар, без счётчиков и разделов.
- **B-PRIVACY/F1** — оценки скрытого участвуют в агрегатах фильмов.
- **B-PRIVACY/G2** — лог в отдельной коллекции `PrivacyChangeLog`, TTL 180 дней.
- **B-PRIVACY/H1** — флаги в `User.privacy`.
- **B-PRIVACY/I1** — `hideFromFeed` скрывает все события автора; фильтрация на чтении.
- **B-PRIVACY/retro-fit** — дневник при скрытом профиле отдаёт 404 (личный раздел, а не
  «страница профиля»), но `POST /api/watches`, `DELETE /api/watches/:id`,
  `GET /api/watches/me` и `GET /api/watches/:filmId/count` приватностью не гейтятся:
  свой дневник доступен владельцу всегда, а счётчик по фильму — публичное число.
- **B-PRIVACY/alias** — `GET /api/users/:id/watches` добавлен как алиас публичного
  дневника: спецификация и фронт ожидали именно этот путь, а B5 отдавал его на
  `GET /api/watches/user/:userId`.

### Миграции (обе — до деплоя, идемпотентны)

```bash
node scripts/add-privacy-fields.js --dry-run   # затем без флага
node scripts/add-event-userid.js --dry-run     # затем без флага
```

`add-privacy-fields` проставляет `privacy: { hideProfile: false, hideFromFeed: false }`,
`add-event-userid` матчит события по нику. Порядок не важен, но оба нужны до деплоя:
без второго старые события не скрываются, без первого `privacy` читается как «открыт».

### Код и тесты

- `src/utils/privacy.js` — `canViewProfile`, `privacyOf`, `hiddenProfileStub`.
- `src/models/PrivacyChangeLog.js` — лог с TTL.
- `src/utils/diaryQuery.js` — общая выдача дневника для трёх точек входа.
- `tests/privacy.test.js` — 25 тестов: флаги и лог, TTL-индекс, заглушки, права,
  404 на достижения и дневник, публичный контент скрытого, агрегаты, лента, топ,
  `canViewProfile` unit, `Event.userId`, миграции (включая стоп при >1 несматченных),
  retro-fit B5.
- Итого **218 тестов**, все зелёные.

## 5.4 — B5: дневник просмотров (Watch)

**Дата: 29.10.2026.**

### Смысл

«Просмотрено» ≠ «оценено». Дневник — история, а не состояние: одна запись это «я посмотрел
этот фильм такого-то числа», и на один фильм их может быть сколько угодно (пересмотры).
Поэтому это **отдельная коллекция**, а не поле в `Rating`: у оценки одна запись на пару
user+film (`unique`), у дневника множественность — фича, а не дубликаты.

Дневник не гейтится ничем: это самое дешёвое действие в системе, дешевле vibe. Vibe даёт
право комментировать (B3), full — право писать рецензию (B4), дневник открыт любому
авторизованному.

### API

| Метод | Путь | Доступ | Что делает |
|---|---|---|---|
| POST | `/api/watches` | access | отметить просмотр: `{ filmId, watchedAt?, isRewatch?, tags? }` → `201` |
| GET | `/api/watches/me` | access | свой дневник, `page`, `limit` (<=100), сортировка по `watchedAt` |
| GET | `/api/watches/user/:userId` | — | публичный дневник; закрытый → `403 DIARY_PRIVATE` |
| PATCH | `/api/watches/settings` | access | `{ private: true\|false }` — закрыть/открыть дневник |
| DELETE | `/api/watches/:id` | access | удалить свою запись; чужая → 404 |
| GET | `/api/films/:id` | — | добавлено `watchesCount` — «N просмотров» |

Создание и удаление меняют `counters.watches`. Событие в общую ленту **не** создаётся.

### Зафиксированные решения

- **B5/1** — теги не проходят премодерацию: это классификация, а не высказывание.
  Лимиты: 1–30 символов, до 10 уникальных на запись, `trim`, дедуп без учёта регистра,
  пустые отбрасываются; превышение — 400, а не молчаливое обрезание.
- **B5/2** — связь с оценкой/рецензией ставится только по явному `watchId` в теле запроса
  на создание оценки или рецензии. Автопривязки нет: при нескольких просмотрах непонятно,
  к какому приклеивать. Ссылки живут в `Watch` (`ratingId`, `reviewId`), схемы `Rating`
  и `Review` не меняются. Одна цель — одна запись: прежняя привязка у других записей
  этого фильма снимается.
- **B5/3** — дневник публичный по умолчанию, но владелец может его закрыть
  (`PATCH /api/watches/settings`). Закрытый отдаётся только владельцу и админу.
- **B5/3b** — счётчик `watchesCount` на фильме при закрытом дневнике **продолжает
  считать** эти записи: это агрегатное число без имён, и приватность закрывает список,
  а не глобальную статистику. Решение принято агентом по умолчанию; если нужно иначе —
  это один фильтр в `films.routes.js`.
- **B5/4** — `isRewatch` ставит пользователь. Автоопределение ломалось бы на вводе старых
  просмотров задним числом: «уже есть запись» там ничего не значит.
- **B5/5** — событие `watch` в ленту не создаётся: дневник — память, а не сигнал,
  и пересмотры не должны забивать поток. `Event.type` расширять не понадобилось.
- **B5/6** — `watchesCount` публичный и считает **все** записи, включая пользователей
  с `weight: 0`: дневник не гейтится и не взвешивается, анти-накрутка живёт в агрегатах
  оценок, а сортировки по просмотрам нет. Это единственное место, где мы сознательно
  не применяем `weight`-фильтр, и это записано явно.
- **B5/7** — миграция нужна: `counters.watches` проставляется явно. Дополнительно
  `counterMaintenance` пришлось научить считать `watches`, иначе `$set: { counters }`
  в `migrate-counters`/`reconcile-counters` молча стёр бы поле.
- **B5/8** — оценка **не** создаёт запись дневника автоматически: дата «сегодня» была бы
  ложью о реальном просмотре, а ложные данные хуже отсутствующих. Симптом «оценил, а в
  дневнике пусто» закрывается в F-серии черновиком с подтверждением даты.
- **«Лист» из пометки B4** — имелся в виду дневник (это B5/8 выше). Watchlist — это B6,
  и там автодобавление просмотренного было бы багом; в B5 watchlist не трогали.
- **Индексы `Watch`** — `{ userId, watchedAt: -1 }` (своя лента), `{ filmId }` (счётчик
  фильма), `{ userId, filmId }` (проверки `watchId`).

### Код и тесты

- `src/models/Watch.js` — новая коллекция; `src/routes/watches.routes.js` — API;
  `src/utils/watchLink.js` — привязка к оценке/рецензии.
- `src/models/User.js` — `counters.watches` и `diaryPrivate`; `src/utils/counters.js` —
  `watches` в белом списке; `src/utils/counterMaintenance.js` — считает дневник.
- `scripts/migrate-b5-watches.js` — идемпотентная миграция с `--dry-run`.
- `tests/watch-diary.test.js` — 23 теста: создание без оценки, пересмотры, дата в прошлом
  и будущем, удаление своё/чужое, пагинация, публичность и приватность, теги и лимиты,
  отсутствие события, привязка оценки и рецензии, чужой `watchId`, `watchesCount`
  с `weight: 0`, миграция. Запуск: `npm run test:watches`.
- `tests/counters.test.js` — в ожиданиях появился `watches`; `tests/poster.test.js` —
  счётчик дневника заглушён (файл работает без Mongo).
- Итого **193 теста**, все зелёные.

### Миграция

```bash
node scripts/migrate-b5-watches.js --dry-run   # только считает
node scripts/migrate-b5-watches.js             # проставляет counters.watches и diaryPrivate
```

Счётчик выставляется по факту — по количеству записей `Watch`, а не просто в ноль,
поэтому скрипт безопасно запускать и после появления первых записей.

## 5.3 — B4: гейтинг рецензий, серверный ratingId, isSpoiler

**Дата: 29.10.2026.**

### Смысл

Рецензия — ступень выше комментария. Vibe даёт право комментировать (B3), full — право
писать рецензию: одна цифра → комментарий, 15 критериев → рецензия. Гейт стоит до
валидации тела и до модерации, как в B3: vibe-only пользователь получает 403, а не 400
«текст короткий».

### API

- `POST /api/reviews` требует `Rating` с `{ userId, filmId, completeness: 'full' }`.
  Нет — **403 `FULL_RATING_REQUIRED_FOR_REVIEW`**.
- `ratingId` больше не принимается из тела: сервер берёт `_id` своей оценки. Старый
  фронт, который его присылает, продолжает работать — значение игнорируется.
- `isSpoiler` — булево, `default: false`; сохраняется и отдаётся везде, где отдаётся
  рецензия: создание, `GET /reviews/:filmId`, `GET /reviews/details/:id`,
  `GET /reviews/user`, профиль пользователя, админ-очередь.
- Минимум текста остался **350 символов**: понижение до 10 отклонено заказчиком.
  Максимум 15000 — как было.
- Статус создания остался `200` (не `201`): поведение не менялось, тесты и фронт
  на него опираются.

### Зафиксированные решения

- **B4/1A** — `ratingId` из тела игнорируется всегда. У пары user+film оценка одна
  (`unique`), поэтому у корректного клиента значение совпало бы; а для некорректного
  сервер всё равно берёт своё. Проверка «чужая оценка» стала невозможной и удалена.
- **B4/2** — минимум текста 350. Ниже — это комментарий, для него есть отдельная форма.
- **B4/3** — планка длины едина для создания и будущего редактирования: она живёт
  в схеме `Review`, поэтому правка унаследует её без отдельного кода. Редактирования
  рецензий сейчас нет.
- **B4/4** — фильтра `?spoiler` на бэке нет: `isSpoiler` отдаётся у каждого элемента,
  фильтрует фронт. Параметр можно добавить позже аддитивно.
- **B4/5** — в админ-очереди `isSpoiler` ничего не скрывает: модератор обязан видеть
  текст целиком. Скрытие существует только на публичном фронте.
- **B4/migration** — миграция не нужна: `default: false` в схеме, старые документы
  читаются как `false` при гидрации; в профиле флаг приводится явно (`=== true`).
- **B5/out-of-scope** — автоотметка «просмотрено» и добавление фильма в лист при
  наличии оценки в B4 **не реализованы**: это дневник (B5). Важный факт: такой логики
  в коде не было и нет — существует только числовой счётчик `counters.watchlist`,
  никакой привязки watch к `Rating`. Схема `Review` и `reviews.routes.js` под это
  не трогались.

### Код и тесты

- `src/utils/ratingGate.js` — `findRatingForFilm()` и режим `attachAs` у middleware:
  B4 берёт из найденной оценки `_id` для `Review.ratingId`, а не ищет её второй раз.
- `src/models/Review.js` — добавлено `isSpoiler`, остальное не тронуто.
- `src/routes/users.routes.js` — `isSpoiler` в выдаче профиля: там поля перечисляются
  руками, иначе флаг терялся бы только на профиле.
- `tests/review-gating.test.js` — 15 тестов: отказ без оценки, vibe-only, full, админ,
  `weight: 0`, приоритет 403 над 400, апгрейд vibe → full, игнор `ratingId`, запрос без
  `ratingId`, границы 349/350 и 15000/15001, спойлер во всех выдачах, старая рецензия
  без поля, полный текст в админ-очереди. Запуск: `npm run test:reviews`.
- `tests/regression.test.js` — тест «рецензия не принимает оценку другого фильма»
  заменён: теперь он проверяет 403 без своей full-оценки, потому что подстановка
  чужой оценки больше невозможна.
- Итого **170 тестов**, все зелёные.

### Миграция

Не нужна.

## 5.2 — B3: гейтинг комментариев

**Дата: 29.10.2026.**

### Смысл

Комментировать может только тот, кто оценил фильм — любой оценкой, vibe или full.
Одна цифра 1–10 уже означает «смотрел, у меня есть мнение»; требовать 15 критериев
значило бы превратить обсуждение в клуб избранных. Ответы подчиняются тому же правилу,
иначе обход: «не могу начать тред, зато могу ответить в чужом».

Гейтинг стоит до модерации, а не вместо неё: сначала «есть ли оценка», потом обычный
`pending` → `approved`/`rejected`.

### API

- `POST /api/comments` (и корневой комментарий, и ответ) перед созданием проверяет
  `Rating.exists({ userId, filmId })`. Оценки нет → **403 `RATING_REQUIRED_FOR_COMMENT`**.
- Проверка идёт до валидации тела: без оценки ответ 403, а не 400 «текст длинный».
  Кривой `filmId` остаётся 400 — гейт не подменяет ошибку валидации.
- Валидный, но несуществующий фильм: без оценки 403, с оценкой 404. Порядок намеренный:
  проверка оценки дешевле и для неоценившего верна в любом случае.
- `POST /api/comments/:id/like` не гейтится: лайк — реакция, а не высказывание.
- Отдельного «can-post» эндпоинта нет: фронт смотрит на `userRating` в
  `GET /api/films/:id` (он есть с B1), а 403 — честный fallback при рассинхроне.
- Оценка не обязана быть полной и не обязана иметь `weight > 0`.

### Зафиксированные решения

- **B3/1A** — комментарии, написанные до гейтинга, не трогаем: видимость не меняется,
  поле `legacy` не заводим (схема `Comment` заморожена до B8), миграции нет.
- **B3/2A** — оценка с `weight: 0` считается входом в обсуждение: гейтинг про «смотрел ли»,
  анти-накрутка — про агрегаты. Помеченный аккаунт не получает молчаливого бана на всё.
  Спам в этом случае ловит очередь модерации, а не гейт.
- **B3/3A** — админ не исключение. Цена решения: служебный ответ требует оценки, и она
  войдёт в агрегаты обычным голосом.
- **B3/4A** — фронт определяет доступность формы по `userRating`; отдельного эндпоинта нет.
- **B3/5A** — гонка «vibe и комментарий одновременно» — задача фронта: сначала
  `POST /api/ratings`, потом `POST /api/comments`. Бэк не ждёт и не ретраит, он отвечает
  правду на момент запроса.

### Код и тесты

- `src/utils/ratingGate.js` — `hasRatingForFilm()` и middleware `requireRatingForFilm()`.
  Фильтр по `completeness` параметризован: B4 переиспользует его со значением `'full'`.
- `tests/comment-gating.test.js` — 15 тестов: нет оценки, vibe, full, ответы, свой тред,
  админ, `weight: 0`, лайк, legacy-комментарий, приоритет 403 над 400, кривой `filmId`,
  несуществующий фильм, согласованность с `userRating`, повтор после гонки.
  Запуск: `npm run test:gating`.
- `tests/regression.test.js` и `tests/counters.test.js` — три теста создавали комментарии
  от пользователей без оценки; теперь они сначала ставят оценку (а мок-тест счётчиков
  стабит `Rating.exists`).
- Итого **155 тестов**, все зелёные.

### Миграция

Не нужна: решение B3/1A оставляет историю как есть.

## 5.1 — B2: агрегаты фильма по двум осям

**Дата: 29.10.2026.**

### Смысл

Vibe и полная оценка — две разные оси, и агрегаты этого больше не путают. Средний
вайб считается по всем оценкам: vibe есть у обоих типов. Технический и комбинированный
— только по `completeness: 'full'`: у vibe-оценки там `0`, это маркер «не вычислено»
(DECISION 2A), а не результат. Раньше `$avg` складывал маркер с баллами, и фильм с
тремя полными по 75 и одной vibe показывал средний технический 56.

Ноль остаётся маркером и не превращается в `null`: если полных оценок нет, средний
технический и комбинированный равны `0`, и фронт показывает «пока никто не разобрал
подробно». В списках и топах, наоборот, отсутствующее число отдаётся `null` — там
старый фронт рисует `null` как «—», а `0` нарисовал бы красное «0.0», что читается
как «плохо», а не «не оценено».

### Что изменилось

| Эндпоинт | Изменения |
|---|---|
| `GET /api/films/:id` | `averageVibe` — по всем оценкам; `averageTechnical` и `averageCombined` — только по полным; полных нет → `0`. Новые `vibesCount` (только vibe) и `fullCount`; `votesCount` = все. `averageRating` — алиас `averageTechnical`. |
| `GET /api/films` | те же три средних и счётчики; отсутствующее среднее — `null`; каталог по-прежнему показывает **все** фильмы, неоценённые идут в конце; `sort=new` — по дате добавления. |
| `GET /api/films/top` | в топе только участники оси: по техническому/комбинированному — фильмы с полной оценкой, по вайбу — с любой. Новые `total` (считает участников, а не всю базу) и `fallback` для пустого топа. |
| `GET /api/films/:id/ratings`, `/:id/users` | без изменений: `completeness` отдаётся с B1. |

`weight: { $ne: 0 }` остаётся: оценки с нулевым весом не входят ни в одно среднее,
ни в один счётчик и ни в один топ.

### Округление

Все три средних округляются до десятых одной функцией `roundTenth` — одинаково на
странице фильма, в каталоге и в топе. Раньше каталог и топ отдавали сырое `$avg`.

### Зафиксированные решения

- **B2/1A** — `averageRating` остаётся алиасом `averageTechnical` (им он и был).
  Удаление — вместе с F1, когда новый фронт перестанет его читать.
- **B2/2B** — `sort=new` в `/films` как точка входа для свежих импортов. Nice-to-have:
  решение 6A делает такие фильмы видимыми и без него, поэтому снять `sort=new` можно
  без дыры в контракте.
- **B2/3C** — пустой топ отдаётся пустым (`films: []`, `total: 0`) плюс
  `fallback: { sort: 'vibe', available }`; молчаливой подмены на vibe-топ нет.
- **B2/4A** — `votesCount` = все оценки (vibe + full); разделение — `vibesCount` и
  `fullCount`.
- **B2/5B** — профиль и лента вне B2: бэкенд уже отдаёт `completeness`, «ноль как балл»
  — дефект отрисовки, задача F1. `0` на `null` там не меняем: это отменило бы 2A.
- **B2/6A** — каталог показывает все фильмы, фильтр «есть число по оси» действует только
  в топах; `total` честен относительно фильтра своего эндпоинта.
- **B2/6.1** — отличие намеренное: страница фильма отдаёт `0`, списки и топы — `null`.

### Код и тесты

- `src/utils/filmAggregates.js` — одна цепочка стадий на все три эндпоинта, чтобы
  средние не разъезжались между страницей, каталогом и топом.
- `tests/film-aggregates.test.js` — 14 тестов: смешанный набор, только vibe, только
  full, пусто, `weight: 0`, участники топа по каждой оси, `total` по фильтру,
  округление, алиас `averageRating`, `sort=new`, пустой топ с подсказкой.
  Запуск: `npm run test:aggregates`.
- `tests/poster.test.js` — 4 теста переведены со стаба `Film.findById` на
  `Film.aggregate`: страница фильма теперь читает документ и средние одним запросом.
- Итого **140 тестов**, все зелёные.

### Миграция

Не нужна: после P1 (29.10.2026) данные в правильной форме, агрегаты считаются на лету.

## 5.0 — P1: двухступенчатая оценка (vibe → full)

**Дата: 29.10.2026.**

### Модель

- `Rating.completeness`: `'vibe' | 'full'`, по умолчанию `'full'` для обратной совместимости.
- `Rating.scores` больше не `required` на уровне схемы: полноту по-прежнему проверяет
  роут, а pre-validate не даёт сохранить full без 15 критериев.
- `technicalScore` и `combinedScore`: `min: 0`; `0` — маркер «не вычислено»
  (`// DECISION: 2A`).
- `Rating.vibeCreatedAt` + индекс `{userId, vibeCreatedAt}` для дневного капа.
- `User.counters.vibes`; служебное `User.vibeWindow` (не отдаётся наружу).
- `Event.type` расширен значением `'vibe'`.

### API

- `POST /api/ratings` принимает два вида payload:
  - `{ filmId, vibe }` — vibe-оценка (`technicalScore = 0`, `combinedScore = 0`,
    `scores` отсутствует);
  - полный payload, как раньше; старый фронт работает без изменений.
- Апгрейд vibe → full — та же запись (`_id`, `createdAt`, уникальность `(userId, filmId)`);
  `completeness` меняется на `'full'`.
- `// DECISION: 1A` — даунгрейда нет: vibe-запрос к full-оценке → `400 ALREADY_FULL_RATING`.
- `// DECISION: 3A` — `vibe` можно изменить при апгрейде; если поле не пришло,
  берётся вайб из существующей записи.
- `weight` при апгрейде сохраняется из существующей записи (включая `0`),
  `ip` обновляется, `createdAt` не меняется.
- Дневной кап: 50 новых vibe за скользящие 24 часа, проверяется атомарной
  pipeline-операцией по `User.vibeWindow` до создания; 51-й → `429 VIBE_LIMIT_REACHED`
  с `details: { limit, window: '24h', retryAt }`. Апгрейд капом не ограничен.
- `completeness` отдаётся везде, где API возвращает рейтинг: создание/обновление,
  `userRating`, `/ratings/user`, `/films/:id/ratings`, `/films/:id/users`,
  `/ratings/:id/details`, профиль пользователя.

### Геймификация

- Vibe: **+2** балла, `counters.vibes +1`, событие `type: 'vibe'`
  (`score: null`, `metadata: { vibe, completeness: 'vibe' }`), достижения не пересчитываются.
- Full: **+8** при апгрейде (суммарно 10), `counters.ratings +1`, `counters.vibes −1`,
  событие `'rating'`, `updateAchievements`. Новая полная оценка — как раньше: +10 (+20 админу).
- Прогресс достижений: `effective = counters.ratings + counters.vibes / 5`;
  пороги 20 / 50 / 100 / 200 (константы `RATING_20`, `RATING_50`, `RATING_100`, `RATING_200`).
- Новая ачивка `FIRST_VIBE` («Первое впечатление»); `FIRST_RATING` — только за первую
  полную; `FIRST_FRAME` — первые 100 зарегистрированных **и** хотя бы одна полная.
- Существующие достижения не отбираются: `updateAchievements` только добавляет новые.

### Миграция

- `scripts/migrate-p1-vibe-ratings.js`: `Rating` без `completeness` → `'full'`,
  `User` без `counters.vibes` → `0`. Идемпотентно, есть `--dry-run`.
- Запускать до деплоя; порядок и ожидаемый вывод — в README, §11.

### Тесты

- Добавлен `tests/vibe-rating.test.js` (14 тестов) на `mongodb-memory-server`:
  лайт, full, повторный лайт, апгрейд с сохранением `weight`/обновлением `ip`,
  запрет даунгрейда, строгий лайт, кап 50/24ч (включая границу 49/50 и скользящее окно),
  достижения, выдача `completeness`, повторная full без двойных баллов, миграция.
- Всего 126 тестов; старый набор (112) проходит на in-memory MongoDB.

## 4.3 — рецензии, свои черновики и вес голосов

**Дата: 28.10.2026.**

- Минимальная длина рецензии снижена с 450 до 350 символов — в модели `Review`,
  валидаторе `POST /api/reviews` и тестах.
- `POST /api/reviews` проверяет, что `ratingId` принадлежит тому же фильму: раньше
  можно было приложить оценку другого фильма.
- Автор видит свой `pending` в `GET /api/reviews/:filmId` и `GET /api/comments/:filmId`;
  чужие черновики по-прежнему скрыты.
- `GET /api/films/:id/ratings` и `GET /api/films/:id/users` не показывают оценки
  с `weight: 0`, как и агрегаты.
- Подключён `compression`: JSON-ответы API уходят gzip, картинки не пережимаются.
- Тесты: +5 регрессий (граница 350 символов, чужой `ratingId`, видимость своих
  черновиков рецензии и комментария, `weight: 0` в списках), всего 112.

## 4.2 — постеры в результатах поиска

**Дата: 27.10.2026.** После перевода всех картинок на прокси заглушки остались только
в результатах поиска по TMDB. Причина: фронтенд для сетки поиска просит
`/api/tmdb-image?size=w200`, а в белом списке размеров прокси был `w185`, `w300`, но не
`w200`. Прокси отвечал `400 {"error":"Invalid size"}`, `<img onError>` подменял картинку
заглушкой. Остальные страницы используют `w500` и работали.

- `api/tmdb-image.js`: `w200` добавлен в `ALLOWED_SIZES` (CDN TMDB отдаёт этот размер,
  проверено: `200 image/jpeg`).
- `tests/poster.test.js`: два регрессионных теста — прямой `w200` и алиас
  `/api/poster/w200/...`.
- Проверено на проде: `w200` отдавал `400`, `w500` — `200`; после фикса оба размера
  отдают `200 image/jpeg`.

---

## 4.1 — постеры перестают быть заглушками

**Дата: 26.10.2026.** Симптом: у пользователей из России вместо постеров заглушка, хотя
прокси на бэкенде «настроен». Разбор показал три независимые причины — каждой хватило бы
для пустых карточек.

### Что было не так

| Причина | Как проявлялась |
|---|---|
| В проде `IMAGE_PROXY_BASE_URL=https://cinephilium-frontendnew.vercel.app` (домен фронтенда) | `posterUrl` вёл на `/api/tmdb-image` **Vercel**, где такого маршрута нет: SPA отвечает `200 text/html`, браузер не получает картинку |
| Легаси-поле `poster` хранило прямой `https://image.tmdb.org/...` | Старый клиент (и любой потребитель API) рендерил его напрямую; в РФ `image.tmdb.org` отдаёт обрыв соединения |
| Прокси постеров стоял **после** `globalLimiter` (200/мин), а ключом лимита был `req.ip` = IP edge-ноды Cloudflare | Один лимит на тысячи людей: 20–40 картинок на страницу выжигали квоту, и постеры получали `429` вместе с API. Проверка: `remaining` в заголовке `ratelimit` менялся от запроса к запросу при одном и том же клиенте |

### Что сделано

- `src/utils/poster.js`: база прокси нормализуется (хвостовой `/`, случайный `/api`); если
  `IMAGE_PROXY_BASE_URL` не задан — берётся origin входящего запроса (всегда бэкенд), а если
  в переменной оказался домен фронтенда и запрос пришёл с другого домена — тоже origin запроса.
  Легаси-`poster` с прямой ссылкой TMDB конвертируется в прокси-адрес, `posterPath`
  восстанавливается на лету.
- `src/config/env.js`: значение проверяется и нормализуется на старте, при совпадении с
  доменом фронтенда в логах появляется предупреждение.
- `src/middleware/security.js`: `clientIp()` для всех лимитов — `cf-connecting-ip` →
  `x-real-ip` → `req.ip`; добавлен отдельный `imageLimiter` (1200/мин).
- `src/app.js`: прокси постеров (`/api/tmdb-image`, `/api/poster/:size/*`) монтируется
  **до** `globalLimiter` и общий лимит не выжигает.
- `api/tmdb-image.js`: LRU-кэш байтов в памяти инстанса (48 МБ), склейка одновременных
  запросов одной картинки, `ETag` + `If-None-Match` → `304`, `Content-Length`.
  Повторный постер отдаётся за миллисекунды и не идёт в TMDB.
- `tests/poster.test.js`: 15 тестов — нормализация базы, конвертация легаси-постера,
  origin из запроса, домен фронтенда в переменной, кэш/`304`, 210 запросов к прокси без `429`.
- Логи: `GET /` теперь отвечает `200` (Render и мониторинги дёргают корень, раньше каждый
  health-check писал 404 со стеком), а ожидаемые `4xx` (истёкший токен, битый id, лимит)
  пишутся компактным `[WARN]` без стека. `5xx` по-прежнему `[ERROR]` со стеком.

### Проверено

- `image.tmdb.org` из РФ (ноды check-host ru1–ru3, kz1): `Connection refused`;
  тот же постер через `https://<бэкенд>/api/tmdb-image` — `200 image/jpeg` из ru1–ru3.
- Локально: `200 image/jpeg`, повторный запрос `304`, `ratelimit: limit=1200`.
- Лимит по-прежнему режет злоупотребления: 201-й запрос с одного `cf-connecting-ip`
  к API получает `429`, соседний IP — `200`.

### Что сделать на проде

1. В Render **удалить** `IMAGE_PROXY_BASE_URL` (или поставить `https://cinephilium-backend.onrender.com`).
2. Задеплоить бэкенд, затем фронтенд (ссылки на постеры приходят из API).
3. Проверить: `curl -I "https://<бэкенд>/api/tmdb-image?size=w500&path=%2F<файл>.jpg"` → `200 image/jpeg`.
4. `node scripts/migrate-posters.js` не обязателен: `posterPath` теперь чинится на чтении,
   но прогнать его всё равно полезно, чтобы база была в порядке.

---

## 3.5 — вход без почты

Причина: SMTP требует денег и подтверждённого домена, а «подтверждение почтой» всё равно
не мешало заводить аккаунты на выдуманные адреса. Почта убрана из аутентификации целиком.

### Что удалено

| Было | Стало |
|---|---|
| `POST /api/auth/verify-email`, `/resend-verification` | удалены — аккаунт активен сразу |
| `POST /api/auth/forgot-password` | удалён — ссылку сброса выдаёт админ |
| `src/services/mailer.js`, `nodemailer`, `scripts/send-test-email.js` | удалены |
| `scripts/backfill-email-verified.js` | удалён — подтверждать нечего |
| `User.emailVerified`, `User.emailVerification` | удалены |
| `requireVerified` в `/ratings`, `/reviews`, `/comments` | удалён |
| `SMTP_*`, `EMAIL_*` в `.env.example` | заменены на `REGISTRATION_MODE`, `INVITE_TTL_DAYS`, `PASSWORD_RESET_TTL_MIN` |

### Что появилось

- `POST /api/auth/register` принимает `nickname`, `password`, `inviteCode`, `consent` и сразу
  возвращает `accessToken` + refresh-cookie. Ответ `201`, никакого промежуточного экрана.
- `GET /api/auth/config` → `{ registrationMode, inviteRequired }`, чтобы фронт знал, нужен ли код.
- Модель `Invite`: `codeHash` (SHA-256), `codePrefix`, `note`, `usedBy`, `revokedAt`, `expiresAt`.
  Сам код показывается один раз при создании, в списке виден только префикс.
- Админские роуты: `GET/POST /api/admin/invites`, `DELETE /api/admin/invites/:id`,
  `GET /api/admin/users?query=`, `POST /api/admin/users/:id/reset-link`.
- `POST /api/auth/login` принимает `nickname`; почта осталась запасным логином для старых аккаунтов.
- Первый пользователь пустой базы создаётся без инвайта и сразу админом (бутстрап).
- `node scripts/new-invite.js [N] [--note …] [--days …]` — выдача кодов без админки.

### Защита секретов

- `.gitignore`: `.env` + `.env.*` с исключением `.env.example`; добавлены `.tooling/`, `.cache/`,
  `.npm-cache/`.
- `.githooks/pre-commit` → `scripts/check-secrets.js`: блокирует коммит, если в индексе есть
  env-файл или строка вида `mongodb+srv://user:pass@…`, приватный ключ, AWS/GitHub-токен.
  Включается один раз: `npm run hooks:install`.
- История обоих репозиториев проверена — `.env` в ней никогда не было.

### Постеры из России

`image.tmdb.org` в РФ недоступен, поэтому браузер не мог загрузить постеры, даже когда
прокси на бэкенде работал: большинство карточек брали `film.poster` напрямую. Теперь фронтенд
прогоняет любой вариант постера (прямая ссылка TMDB, «голый» путь, локальный адрес из
dev-конфига) через `getPosterUrl()` и грузит картинку только с бэкенда `/api/tmdb-image`.
Проверено на реальном постере: `HTTP 200, image/jpeg`; обход и чужие размеры по-прежнему
отклоняются.

### Связь с админами

- Публичная страница `/contact` на фронтенде: контакты админов в Telegram + форма заявки
  на доступ (ник, контакт, сообщение).
- `GET /api/contact/admins` отдаёт телеграмы из базы и запасные из `ADMIN_TELEGRAMS`.
- `POST /api/contact/request` кладёт заявку в `contactrequests`: без почты, с лимитом
  5 в час на IP и скрытым полем-ловушкой для ботов.
- Админка: очередь заявок с кнопками «Выдать инвайт» (код показывается один раз)
  и «Отклонить», плюс поле для телеграма в поиске пользователей.
- `User.telegram` + `POST /api/admin/users/:id/telegram` + `scripts/set-telegram.js`.

### Тесты

- `tests/auth-email.test.js` заменён на `tests/auth-invite.test.js` (12 тестов): выдача и отзыв
  кодов, отказ без инвайта, повторное использование, вход по никнейму, одноразовая ссылка сброса.
- `tests/regression.test.js` переписан под инвайты (28 тестов), `errorHandler` — под никнейм.
- Итого 97 тестов, все зелёные (добавлен `tests/contact.test.js` на 11 проверок).

---

# Changelog — Cinephilium 3.0

**Дата и время среза: 25.10.2026, 14:23 (Europe/Moscow, UTC+03:00)**

Репозитории:

- backend — `Fearrlesz/cinephilium-backend`, ветка `feat/integration-v3` → `main`
- frontend — `Fearrlesz/cinephilium-frontend`, ветка `feat/api-v3-compat` → `main`

Документ описывает **все** изменения, сделанные в этой итерации, с привязкой к реальному коду.
Формат: «было → стало → где именно».

---

## 0. С чего начинали

`main` бэкенда стоял на коммите `c346077` («Update comments.routes.js») и содержал
версию API без подтверждения email, без refresh-токенов, без единого обработчика ошибок
и без тестов. В ветках `codespace-*` лежал незамёрженный слой разработки (~3.5 тыс. строк):
он и стал основой интеграции.

Порядок работ:

1. Ветка `feat/integration-v3` создана от `main`.
2. Влит `codespace-bookish-carnival` (авторизация, счётчики, ошибки, тесты).
3. Из `codespace-curly-acorn` перенесён **только** коммит `468bdcf` (прокси постеров);
   коммит `204bd12` намеренно не брался — он удалял security/CORS/зависимости.
4. Исправлены баги, найденные тестами (см. §2.10).
5. Добавлена совместимость с текущим фронтендом (§2.9).
6. Добавлены согласия и анти-накрутка (§2.7, §2.8).
7. Фронтенд переведён на новый контракт (§3).

---

## 1. Бэкенд

### 1.1 Единый обработчик ошибок

**Было:** ошибки разлетались как попало — 404 от Express в HTML, `CastError` из Mongo давал 500,
`ValidationError` тоже 500, тело ошибки в разных роутах имело разную форму (`{ error: '...' }`,
`{ message: '...' }`).

**Стало:** `src/middleware/errorHandler.js` + `src/utils/errors.js`.

- `AppError` и наследники (`ValidationError`, `UnauthorizedError`, `ForbiddenError`,
  `NotFoundError`, `ConflictError`) несут `statusCode` и машиночитаемый `code`.
- Ответ всегда: `{ "error": { "code", "message", "details?" } }`.
- `CastError` → 400, дубликат `11000` → 409, `JsonWebTokenError` → 401,
  `entity.parse.failed` (битый JSON) → 400 `INVALID_JSON`, `entity.too.large` → 413.
- 404 на неизвестный маршрут — JSON (`notFoundHandler`).

Ключевой фрагмент (`src/middleware/errorHandler.js`):

```js
} else if (err.type === 'entity.parse.failed') {
  statusCode = 400;
  code = 'INVALID_JSON';
  message = 'Некорректный JSON в теле запроса';
}
```

### 1.2 Аутентификация v3: access + refresh + сессии

**Было:** один JWT на 7 дней в `localStorage`, без отзыва, без обновления.

**Стало:**

- `utils/jwt.js` — два разных секрета и два типа токенов:
  `signAccessToken()` (`expiresIn: JWT_ACCESS_TTL`, по умолчанию 15m, `type: 'access'`) и
  `signRefreshToken()` (`JWT_REFRESH_TTL_DAYS`, по умолчанию 30 дней, `type: 'refresh'`, `jti`).
  Оба подписываются `HS256`, `verify*` проверяют `type` — access нельзя подсунуть вместо refresh.
- `models/Session.js` — серверная сессия: `tokenHash` (SHA-256 refresh-токена), `userAgent`, `ip`,
  `expiresAt` с TTL-индексом (`expireAfterSeconds: 0`).
- `routes/auth.routes.js` — `issueTokens()` создаёт сессию, кладёт refresh в HttpOnly cookie
  (`utils/cookies.js`) и возвращает только `accessToken`.
- `POST /api/auth/refresh` — ротация: старый хеш атомарно заменяется новым
  (`Session.updateOne({ _id, tokenHash: old }, { $set: { tokenHash: new } })`), при
  `modifiedCount !== 1` сессия считается отозванной → 401. Повторное использование старой
  cookie не проходит.
- `POST /api/auth/logout` — удаляет сессию и чистит cookie, `POST /api/auth/logout-all` — все сессии.
- Cookie: `httpOnly`, `path=/api/auth`, `SameSite=None` в проде (cross-site vercel → onrender),
  `Secure` при `NODE_ENV=production`. `COOKIE_DOMAIN` больше не хардкодится как `localhost`.

### 1.3 Подтверждение email и сброс пароля

**Было:** регистрация сразу выдавала токен.

**Стало:**

- `POST /api/auth/register` создаёт пользователя с `emailVerified: false` и отправляет
  6-значный код (`updateVerification()` → `mailer.sendVerificationCode`). В БД лежит только
  `hashToken(code)` (SHA-256), TTL `EMAIL_CODE_TTL_MIN` (10 минут), 5 попыток ввода,
  повторная отправка с cooldown `EMAIL_RESEND_COOLDOWN_SEC` (60 с) и лимитом
  `EMAIL_RESEND_MAX_PER_HOUR` (3 в час).
- `POST /api/auth/verify-email` сверяет хеш кода и выдаёт пару токенов.
- `POST /api/auth/resend-verification` — повторная отправка с теми же лимитами.
- `POST /api/auth/forgot-password` — генерирует 32-байтный токен, хранит только его SHA-256,
  TTL 30 минут, письмо со ссылкой `${CLIENT_URL}/reset-password?token=...`.
  Ответ всегда одинаковый (`Если email существует, письмо отправлено`) — нет user enumeration.
- `POST /api/auth/reset-password` — принимает `token` + `newPassword`, проверяет срок и
  одноразовость, меняет пароль и **удаляет все сессии** (`Session.deleteMany`).
- `middleware/auth.js`: `requireVerified` пускает к записи только `emailVerified: true`.

Письма отправляет `src/services/mailer.js` (nodemailer). Если SMTP не настроен:
в dev ссылка/код печатаются в консоль (`[DEV] password reset link ...`), в production
бросается `EMAIL_SEND_FAILED` и ошибка уходит в лог.

### 1.4 Модерация

Требования к правам переехали в middleware (`authenticate` + `isAdmin`). Исправлены две дыры:

- `GET /api/reviews/details/:id` отдавал рецензию на модерации любому, кто знал id
  (`src/routes/reviews.routes.js`). Теперь `status !== 'approved'` виден только автору и админу,
  остальным — 404.
- `GET /api/users/:id` отдавал чужие черновики рецензий и комментариев. Теперь
  `statusFilter = isOwnProfile || isAdmin ? {} : { status: 'approved' }`
  (`src/routes/users.routes.js`).

Повторное одобрение больше не фармит награды: в `src/routes/admin.routes.js` побочные эффекты
(очки, событие, достижения, счётчик) выполняются только при переходе статуса
`before.status !== 'approved'`.

### 1.5 Счётчики

**Было:** количество оценок/рецензий считалось `countDocuments` в каждом запросе, топ пользователей
делал три `$lookup` на каждый профиль.

**Стало:** денормализованные счётчики `User.counters` (`ratings`, `reviews`, `reviewsApproved`,
`comments`, `commentsApproved`, `likesReceived`, …), инкремент через `utils/counters.js`:

```js
const path = `counters.${field}`;
if (delta < 0) {
  return User.updateOne(
    { _id: userId, [path]: { $gte: Math.abs(delta) } },   // не уходим в минус
    { $inc: { [path]: delta } }
  );
}
```

Топ пользователей (`src/routes/top.routes.js`) больше не делает `$lookup` — читает `counters`.

### 1.6 Постеры

**Было:** в БД хранился полный URL `poster` на `image.tmdb.org`.

**Стало:** хранится `posterPath` (например `/abc.jpg`), URL собирается на чтении
(`src/utils/poster.js`):

```js
const base = process.env.IMAGE_PROXY_BASE_URL;
if (!base) return `https://image.tmdb.org/t/p/${size}${posterPath}`;
return `${base}/api/tmdb-image?size=${size}&path=${encodeURIComponent(posterPath)}`;
```

- `api/tmdb-image.js` — прокси с белым списком размеров, проверкой `path`
  (запрет `..`, `//`, не-ASCII), таймаутом 10 с и лимитом 5 МБ.
- Прокси смонтирован и в Express (`src/app.js`), и как Vercel-функция.
- Для старого фронта оставлено legacy-поле `poster` — оно заполняется тем же URL.
- `scripts/migrate-posters.js` переносит старые записи `poster` → `posterPath`.

### 1.7 Согласия при регистрации

**Требование:** данные не должны попадать в БД до согласия на обработку персональных данных и cookie.

**Реализация:**

- `src/models/User.js` — вложенная схема `consent` (`personalData`, `cookies`, `version`,
  `acceptedAt`, `ip`) и поле `registeredIp`.
- `src/routes/auth.routes.js` — проверка стоит **до** первого обращения к БД:

```js
const consent = req.body.consent;
if (!consent || consent.personalData !== true || consent.cookies !== true) {
  throw new ValidationError('Нужно согласие на обработку персональных данных и использование cookie');
}
const { email, password, nickname } = req.body;
const existingEmail = await User.findOne({ email });   // только после проверки
```

Тест `tests/regression.test.js` проверяет не только 400, но и что документ не создан
(`User.countDocuments(...) === 0`).

### 1.8 Анти-накрутка оценок

**Проблема:** ферма аккаунтов могла раздуть среднюю оценку. Воспроизведение до фикса: 10 аккаунтов
с одного IP → средняя 100, фильм №1 в топе.

Причины:

1. `authLimiter` имел `skipSuccessfulRequests: true` — успешные регистрации вообще не считались,
   лимит видел только ошибки.
2. На оценки не было лимита по IP.
3. Все голоса были равны, никакой «подозрительности» не существовало.

Что сделано:

- `middleware/security.js` — `registerLimiter` (10 регистраций/час на IP, считает и успешные)
  и `ratingLimiter` (40 оценок/час на IP).
- `models/User.js` — `trustWeight` (0..1, по умолчанию 1), `flagged`, `registeredIp`
  + индексы `{ registeredIp, registeredAt }` и `{ flagged }`.
- `models/Rating.js` — `weight` (0..1) и `ip`. Вес копируется из аккаунта при сохранении:

```js
weight: typeof req.user?.trustWeight === 'number' ? req.user.trustWeight : 1,
ip: req.ip || ''
```

- Агрегаты игнорируют помеченные голоса. В `src/routes/films.routes.js` `$lookup` переписан на
  пайплайн с фильтром:

```js
{
  $lookup: {
    from: 'ratings',
    let: { filmId: '$_id' },
    pipeline: [
      { $match: { $expr: { $eq: ['$filmId', '$$filmId'] }, weight: { $ne: 0 } } },
      { $project: { technicalScore: 1, vibe: 1, combinedScore: 1, weight: 1 } }
    ],
    as: 'ratings'
  }
}
```

То же для деталей фильма (`$match: { filmId, weight: { $ne: 0 } }`) и для топа пользователей
(`$match: { flagged: { $ne: true } }`).

- `scripts/flag-sybil-accounts.js` — детектор: группирует пользователей по `registeredIp` за окно
  времени, при `count >= 5` за час ставит `trustWeight = 0` и `Rating.weight = 0`.
  Есть `--dry-run` и `--unflag`.

Проверка в тестах: после пометки у фильма `votesCount: 0`, он исчезает из топа, ферма — из топа
пользователей.

### 1.9 Совместимость с текущим фронтендом

Фронт ожидал контракт, части которого в API не существовало. Добавлено без ломки старого:

| Что | Где |
|---|---|
| `GET /api/users/nickname/:nickname` — компактный lookup `{ _id, id, nickname, avatar }` | `src/routes/users.routes.js` |
| `GET /api/users/me/achievements` — `{ earned, possible, totalPoints, progress }` | там же |
| `counters` в ответе профиля | там же |
| legacy-поле `poster` = готовый URL | `src/utils/poster.js` |
| алиас `/api/poster/:size/*` для старой схемы ссылок | `src/app.js` |
| `SameSite=None` при `Secure` для cross-site cookie | `src/utils/cookies.js` |

### 1.10 Исправленные баги (найдены тестами)

1. Поиск по названию собирал `RegExp` из пользовательского ввода: `?title=[` → 500, а `(a+)+$` — ReDoS.
   Теперь `escapeRegex()`.
2. Сбой TMDB в импорте давал 500; теперь 404 «фильм не найден» и 502 «сервис недоступен».
3. `textReview` длиннее 2000 символов → 500 от валидатора Mongoose; теперь 400.
4. Ответ на комментарий можно было привязать к комментарию другого фильма; теперь сверяется `filmId`.
5. `limit` в `/api/films` не был ограничен; теперь максимум 100, `page` чинится от отрицательных.
6. `likesReceived` в топе считался и тут же удалялся `$project` — поля не было в ответе.
   Теперь оно живёт в `counters` и отдаётся.
7. CORS: `origin: 'строка'` не сверялся с запросом (заголовок отдавался всем). Теперь список
   `CORS_ORIGIN` через запятую.
8. `/api/tmdb-image` был только Vercel-функцией, в Express — 404. Смонтирован.
9. Кривой id в админ-роутах (`/admin/comments/not-an-id/approve`) → 500; теперь 400 благодаря
   `CastError` в обработчике.

---

## 2. Фронтенд

### 2.1 HTTP-клиент и обновление токена

`src/api/client.js` переписан:

- `baseURL` из `REACT_APP_API_URL`, `withCredentials: true` (нужно для refresh-cookie).
- access-токен в `accessToken` (+ дублируется в старый ключ `token`, чтобы не править 20 мест
  в компонентах).
- при 401 — single-flight refresh и один ретрай исходного запроса; если refresh не удался,
  сессия чистится и пользователь уходит на `/login`.
- ошибки нормализуются: `{ error: { message } }` превращается в строку, поэтому старые
  `err.response?.data?.error` продолжают показывать текст, а не `[object Object]`.
- `logout()` отзывает сессию на сервере, а не только чистит `localStorage`.

### 2.2 Вход и регистрация

`src/pages/LoginPage.jsx`: три состояния — `login`, `register`, `verify`.

- логин сохраняет `accessToken`;
- регистрация больше не ждёт токен: показывается экран ввода 6-значного кода из письма,
  с кнопкой «Отправить код ещё раз»;
- пароль — минимум 8 символов (как на сервере).

### 2.3 Сброс пароля

- `src/pages/ForgotPasswordPage.jsx` (`/forgot-password`) — email → `POST /api/auth/forgot-password`,
  нейтральное сообщение об отправке.
- `src/pages/ResetPasswordPage.jsx` (`/reset-password?token=…`) — новый пароль + подтверждение,
  проверка длины и совпадения, обработка битой ссылки.
- Ссылка «Забыли пароль?» на странице входа.

### 2.4 Согласия и политика

- В форме регистрации два обязательных чекбокса (персональные данные, cookie) — без них кнопка
  не отправляет запрос; согласия уходят в API (`consent: { personalData, cookies, version }`).
- `src/pages/PrivacyPage.jsx` (`/privacy`) — описание обрабатываемых данных и cookie
  (шаблон, требует юридической вычитки).

### 2.5 Остальное

- `TopUsersPage` — формат `{ items, pagination }` и статистика из `counters`.
- `useActivityEvents` — лента только читается; фронт больше не дублирует события через
  несуществующий `POST /events`.
- `ProfilePage` — достижения из `earned`, выход через серверный `logout`.
- `poster`/`posterUrl` — работают оба, потому что бэкенд заполняет legacy-поле.

---

## 3. Тесты и проверки

Бэкенд, 80 тестов на реальной MongoDB 7.0.14 (`npm test`):

| Файл | Тестов | Что покрывает |
|---|---|---|
| `tests/auth-email.test.js` | 10 | регистрация, коды, сброс пароля |
| `tests/auth-refresh.test.js` | 13 | сессии, ротация, logout, CORS preflight |
| `tests/counters.test.js` | 15 | счётчики, модерация, топ без $lookup |
| `tests/errorHandler.test.js` | 7 | коды ошибок, 404, 409 |
| `tests/poster.test.js` | 9 | buildPosterUrl, миграция, прокси |
| `tests/regression.test.js` | 26 | все фиксы + сквозной сценарий + согласия + анти-накрутка |

У каждого файла своя база (`cinephilium-test-*`), поэтому `npm test` можно запускать параллельно.

Фронтенд: `npm run build` → `Compiled successfully` (CRA 5, React 18).

---

## 4. Миграции

Код переживает отсутствие новых полей (проверки через `$ne`/`$exists`), но для корректных отчётов
и работы детектора данные надо привести к новой форме. Порядок — в README, раздел «Миграции».
Коротко:

1. `node scripts/backfill-email-verified.js` — иначе **старые пользователи не смогут войти**
   (логин требует `emailVerified: true`, а у старых записей этого поля нет).
2. `node scripts/migrate-counters.js` — заполнить `counters`, иначе достижения и топ покажут нули.
3. `node scripts/migrate-posters.js` — перенести `poster` → `posterPath`.
4. `node scripts/backfill-anti-farm.js` — `weight`, `ip`, `trustWeight`, `flagged`, `registeredIp`,
   `consent` + индексы.
5. `node scripts/reconcile-counters.js` — сверка счётчиков с фактическими документами.

Все скрипты идемпотентны, у новых есть `--dry-run`.

---

## 5. Известные ограничения

- Распределённая ферма (много IP, одноразовые почты) детектором по IP не ловится — нужны CAPTCHA
  и репутация домена.
- Баллы помеченных аккаунтов не обнуляются (они просто исчезают из рейтинга).
- Нет удаления оценок/рецензий, поэтому награды не откатываются.
- `updateAchievements` тихо логирует ошибку, если соединение с Mongo ещё не готово.
- `useCriticData` на фронте завязан на захардкоженный никнейм и мок-данные.
- У фронтенда нет автотестов, только сборка.

---

## 6. Откат

```bash
git revert -m 1 <merge-commit>   # откат слияния целиком
# или
git reset --hard <предыдущий-коммит>   # локально, до пуша
```

Cookie-формат и API-контракт несовместимы со старой версией: при откате бэкенда нужно
одновременно откатывать фронтенд (он ждёт `accessToken` и подтверждение email).

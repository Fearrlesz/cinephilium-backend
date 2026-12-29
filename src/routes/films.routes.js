const express = require('express');
const mongoose = require('mongoose');
const { body } = require('express-validator');
const Film    = require('../models/Film');
const Rating  = require('../models/Rating');
const FilmLike = require('../models/FilmLike');
const User    = require('../models/User');
const { authenticate }   = require('../middleware/auth');
const { validateObjectId } = require('../middleware/validate');
const { writeLimiter, likeLimiter } = require('../middleware/security');
const { incCounter } = require('../utils/counters');
const {
  SORT_AXES,
  sortFieldFor,
  FILM_CARD_PROJECTION,
  thinSortProjection,
  participantFilter,
  shapeFilmAggregates
} = require('../utils/filmAggregates');
const { addPoints }  = require('../utils/points');
const { createEvent, updateAchievements } = require('../utils/helpers');
const { fetchFilm, buildCreateFields, buildEnrichment, detailFieldsFor } = require('../services/tmdb/filmPayload');
const { computePosterColor } = require('../services/tmdb/posterColor');
const { withPosterUrl } = require('../utils/poster');
const { toPublicFilm } = require('../utils/filmView');
const { listFilmRatings } = require('../utils/filmRatings');
// Карточка фильма, тред комментариев, страница рецензий и «все оценки» —
// общие с бандлом GET /api/films/:id/page. Роуты ниже только форматируют ответ.
const { loadFilmDetail } = require('../services/filmDetailView');
const { loadFilmCommentPage } = require('../utils/commentPage');
const { loadFilmReviewPage } = require('../utils/reviewPage');
const { loadFilmUsersPage } = require('../utils/filmUsersPage');
const { resolveViewer, resolveViewerId } = require('../utils/viewer');
const recommendations = require('../services/recommendations');
const { registerInvalidator, registerResetHook } = require('../services/recommendations/cache');
const { clearSearchCache } = require('../services/search');

const asyncHandler = require('../utils/asyncHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/errors');
const { checkValidation } = require('../utils/validate');
const { parsePaging, pagingFromQuery } = require('../utils/paging');
const { canViewProfile, privacyOf } = require('../utils/privacy');
const { toPublicRating } = require('../utils/ratingView');
const { compareRatings } = require('../utils/filmCompare');

const router = express.Router();

// ─────────────────────────────────────────────
// Кэш публичной выдачи каталога
//
// Каталог — самый частый экран, а каждый его запрос на 0.25 vCPU делает
// blocking $sort по всему каталогу и $facet с подсчётом total. Страницы
// листаются одними и теми же URL, поэтому держим результат (сырые карточки
// без абсолютных URL постеров) на 30 секунд и объединяем одновременные
// одинаковые запросы одним промисом. Постер-URL накладывается уже на ответ,
// потому что зависит от origin запроса. В NODE_ENV=test кэш выключен: тесты
// меняют базу между запросами и должны видеть свежие данные.
// ─────────────────────────────────────────────
const CATALOG_CACHE_TTL_MS = 30 * 1000;
const CATALOG_CACHE_MAX = 64;
const catalogCache = new Map();

function catalogCacheKey({ sort, page, limit, q, genre, yearFrom, yearTo, rated, minVotes }) {
  return JSON.stringify([
    sort,
    page,
    limit,
    q,
    genre,
    Number.isFinite(yearFrom) ? yearFrom : null,
    Number.isFinite(yearTo) ? yearTo : null,
    rated,
    minVotes
  ]);
}

function clearCatalogCache() {
  catalogCache.clear();
}

async function getCatalogResult(key, compute) {
  if (process.env.NODE_ENV === 'test' || CATALOG_CACHE_TTL_MS <= 0) return compute();

  const now = Date.now();
  const existing = catalogCache.get(key);
  if (existing && existing.expiresAt > now) {
    // Переустановка двигает ключ в конец — LRU.
    catalogCache.delete(key);
    catalogCache.set(key, existing);
    return existing.promise;
  }
  if (existing) catalogCache.delete(key);

  const promise = compute().catch((error) => {
    // Ошибку не кэшируем: следующий запрос должен попробовать снова.
    if (catalogCache.get(key)?.promise === promise) catalogCache.delete(key);
    throw error;
  });
  catalogCache.set(key, { promise, expiresAt: now + CATALOG_CACHE_TTL_MS });
  while (catalogCache.size > CATALOG_CACHE_MAX) {
    catalogCache.delete(catalogCache.keys().next().value);
  }
  return promise;
}

// Оценка/лайк/импорт меняют поля карточки и порядок каталога — сбрасываем.
registerInvalidator('catalog', () => clearCatalogCache());
registerResetHook(() => clearCatalogCache());

// Экранирование пользовательского ввода перед сборкой RegExp:
// без этого "[" / "(" / "+" роняют запрос в 500, а "(a+)+$" даёт ReDoS.
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ─────────────────────────────────────────────
// ВАЖНО: /top и /search-by-title ДОЛЖНЫ быть ДО /:id
// ─────────────────────────────────────────────

// GET /api/films/top
// DECISION: B2/6A — в топе участвуют только фильмы, у которых есть число по
// выбранной оси. Фильм без единой полной оценки не занимает место с нулём на
// дне: у него нет значения, по которому его ранжировать. total считает ровно
// участников, а не все фильмы базы.
router.get('/top', asyncHandler(async (req, res, next) => {
  const sort  = req.query.sort || 'technical';
  // DECISION: нижняя граница обязательна. Раньше сюда попадал ?limit=-1, и
  // $limit:-1 в Mongo — это ошибка выполнения, то есть 500 вместо пустого или
  // короткого топа. Каталог уже ограничивает limit снизу единицей; здесь то же
  // правило: 1 ≤ limit ≤ 20.
  const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 5));
  const sortField = sortFieldFor(sort);

  // DECISION: C1/read — вместо $facet с $lookup внутри: фильтр, сортировка и
  // лимит на уровне коллекции, чтобы Mongo могла воспользоваться индексом
  // stats.*. total и vibeTotal — отдельные countDocuments: они не тянут
  // документы и дают те же числа участников.
  // DECISION: C1/thin-sort — $project стоит ПОСЛЕ $limit, а не перед $sort.
  // $project между $match и $sort снимает с $sort покрытие индексом stats.*:
  // план распадается на $cursor и отдельную $sort-стадию по всем участникам
  // оси. После перестановки $sort и $limit схлопываются в top-k (сортировка
  // держит только limit документов), а проекция срезает тяжёлые поля у уже
  // отобранных. Тонкость: _id в ключе сортировки — tie-breaker, поэтому
  // индекс покрывает порядок не полностью: в explain остаётся SORT и
  // читаются все участники. Без _id план стал бы
  // LIMIT > PROJECTION > FETCH > IXSCAN и читал бы ровно limit документов;
  // _id оставлен ради детерминированного порядка при равных stats.
  const match = participantFilter(sortField);
  const [films, total, vibeTotal] = await Promise.all([
    Film.aggregate([
      { $match: match },
      { $sort: { [`stats.${sortField}`]: -1, 'stats.votesCount': -1, _id: 1 } },
      { $limit: limit },
      { $project: thinSortProjection(sortField, 'top') },
      { $project: FILM_CARD_PROJECTION }
    ]),
    Film.countDocuments(match),
    Film.countDocuments(participantFilter(SORT_AXES.vibe))
  ]);

  // DECISION: B2/3C — пустой топ отдаётся пустым. Молчаливой подмены на
  // vibe-топ нет: иначе пользователь читал бы числа вайба как топ по
  // техническому. Вместо подмены — честный признак, что vibe-топ есть и его
  // можно предложить по явному клику.
  const fallback = {
    sort: 'vibe',
    available: total === 0 && sortField !== SORT_AXES.vibe && vibeTotal > 0
  };

  res.json({
    films: films.map(film => withPosterUrl(shapeFilmAggregates(film), req)),
    sort: sortField,
    limit,
    total,
    fallback
  });
}));

// GET /api/films/search-by-title
// ⚠️ ДОЛЖЕН быть до /:id — иначе :id перехватит "search-by-title"
router.get('/search-by-title', asyncHandler(async (req, res, next) => {
  try {
    // DECISION: req.query.title может быть массивом (?title[]=a) или объектом.
    // Mongoose в таком случае бросает CastError, и запрос падает в 500. Явная
    // проверка типа превращает это в понятный 400. Обрезаем до 200 символов:
    // regex по произвольно длинной строке — лишнее сканирование коллекции.
    const rawTitle = req.query.title;
    if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
      throw new ValidationError('Название фильма не указано');
    }
    const title = rawTitle.trim().slice(0, 200);

    let film = await Film.findOne({ title });
    if (!film) film = await Film.findOne({ title: { $regex: new RegExp(escapeRegex(title), 'i') } });
    if (!film) throw new NotFoundError('Фильм не найден');

    res.json(withPosterUrl(film, req));
  } catch (error) {
    throw error;
  }
}));

// GET /api/films/facets
// ДОЛЖЕН быть до /:id — иначе :id перехватит "facets".
//
// DECISION: фасеты считаются по всей коллекции (два aggregate с $unwind/$group),
// а меняются только при импорте фильма. Держим результат в памяти процесса на
// 10 минут: это убирает повторную агрегацию на каждый заход в каталог, когда
// пользователь ходит по страницам и возвращается.
//
// DECISION: in-process Map, а не Redis. Бэкенд — один инстанс на Render; ключ
// общий на все запросы, потому что форма ответа от query не зависит. При
// горизонтальном масштабировании кэш придётся вынести, но контракт роута при
// этом не изменится.
//
// DECISION: в кэше лежит Promise, а не готовый объект. Два одновременных
// запроса на холодном кэше не запускают две агрегации — второй ждёт первый.
const FACETS_CACHE_TTL_MS = 10 * 60 * 1000;
const FACETS_CACHE_KEY = 'all';
const facetsCache = new Map();

async function computeFacets() {
  const [genreRows, yearRows] = await Promise.all([
    Film.aggregate([
      { $unwind: '$genres' },
      { $group: { _id: '$genres', count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } }
    ]),
    Film.aggregate([
      { $match: { year: { $type: 'number' } } },
      { $group: { _id: null, min: { $min: '$year' }, max: { $max: '$year' } } }
    ])
  ]);

  return {
    genres: genreRows
      .filter(row => row._id)
      .map(row => ({ value: row._id, count: row.count })),
    years: {
      min: yearRows[0]?.min ?? null,
      max: yearRows[0]?.max ?? null
    }
  };
}

function getFacets() {
  const now = Date.now();
  const cached = facetsCache.get(FACETS_CACHE_KEY);

  if (cached && cached.expiresAt > now) return cached.promise;
  // Просроченную запись удаляем сразу: иначе reject внутри промиса оставит
  // в Map запись, которую никто не перезапишет до следующего запроса.
  if (cached) facetsCache.delete(FACETS_CACHE_KEY);

  const promise = computeFacets().catch(error => {
    // Ошибку не кэшируем: следующий запрос должен попробовать снова.
    facetsCache.delete(FACETS_CACHE_KEY);
    throw error;
  });

  facetsCache.set(FACETS_CACHE_KEY, { promise, expiresAt: now + FACETS_CACHE_TTL_MS });
  return promise;
}

function clearFacetsCache() {
  facetsCache.clear();
}

router.get('/facets', asyncHandler(async (req, res) => {
  res.json(await getFacets());
}));

// GET /api/films/:id/page — вся страница фильма одним ответом.
//
// Зачем: экран делал пять параллельных запросов (карточка, люди, комментарии,
// рецензии, /auth/me). Здесь те же данные собираются на сервере теми же
// функциями, что и старые роуты: loadFilmDetail (карточка + состояние зрителя),
// loadFilmCommentPage, loadFilmReviewPage, loadFilmUsersPage. Старые роуты
// остаются как есть — новый не заменяет их контракт, а экономит раунд-трипы.
//
// Пагинация у трёх списков своя (commentPage/commentLimit и т.д.), потому что
// «Загрузить ещё» двигает только один список, не перезагружая остальные.
router.get('/:id/page', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const commentPaging = pagingFromQuery(req.query, {
    pageKey: 'commentPage', limitKey: 'commentLimit', defaultLimit: 10, maxLimit: 50
  });
  const reviewPaging = pagingFromQuery(req.query, {
    pageKey: 'reviewPage', limitKey: 'reviewLimit', defaultLimit: 10, maxLimit: 50
  });
  const usersPaging = pagingFromQuery(req.query, {
    pageKey: 'usersPage', limitKey: 'usersLimit', defaultLimit: 20, maxLimit: 100
  });

  // Зритель разрешается один раз: и комментарии, и рецензии смотрят на
  // isAdmin/viewerId, второй запрос User.findById за тем же флагом не нужен.
  // User.findById для авторизованного гостя не блокирует остальные чтения:
  // карточка, «все оценки» и списки стартуют параллельно с ним.
  const viewerPromise = resolveViewer(req);

  const [film, comments, reviews, users, viewer] = await Promise.all([
    loadFilmDetail({ filmId: req.params.id, req }),
    viewerPromise.then(viewer => loadFilmCommentPage({ filmId: req.params.id, viewer, ...commentPaging })),
    viewerPromise.then(viewer => loadFilmReviewPage({ filmId: req.params.id, req, viewer, ...reviewPaging })),
    loadFilmUsersPage({ filmId: req.params.id, paging: usersPaging }),
    viewerPromise
  ]);

  // Гость видит одинаковый публичный бандл; авторизованному он персонализирован
  // (свои черновики/оценки), поэтому public-кэш ему запрещён.
  res.set('Cache-Control', viewer.viewerId ? 'private, no-store' : 'public, max-age=30');
  res.json({
    film,
    // Состояние зрителя продублировано отдельным объектом: карточка фильма —
    // публичные данные, и фронту удобно держать `user` отдельным кэш-ключом,
    // не инвалидируя публичную часть. Гость получает null/false.
    user: {
      liked: film.liked,
      inWatchlist: film.inWatchlist,
      watchlistItemId: film.watchlistItemId,
      watched: film.watched,
      userRating: film.userRating
    },
    // Три списка — один формат { items, pagination }: фронту не нужны разные
    // имена полей у соседних секций одного ответа. Исходные ответы старых
    // роутов ({ reviews }, { users }, { comments }) не меняются.
    comments: { items: comments.items, pagination: comments.pagination },
    reviews: { items: reviews.reviews, pagination: reviews.pagination },
    users: { items: users.users, pagination: users.pagination }
  });
}));

// GET /api/films/:id/similar?limit=12 — «Похожее» на странице фильма.
//
// Токен не обязателен: гость видит те же соседи, что и все остальные. Если
// токен есть, из выдачи вычитаются уже оценённые и просмотренные фильмы
// зрителя. Сам расчёт от пользователя не зависит (только признаки фильма и
// агрегированные stats), поэтому кэшируется на час.
//
// DECISION: похожесть считается без профиля и без чужих оценок — «Похожее» на
// публичной странице не должно зависеть от приватности чьих-то оценок.
router.get('/:id/similar', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  // «Похожее» персонализируется только исключениями по viewerId, поэтому
  // отдельный запрос User.findById за isAdmin здесь лишний.
  const viewerId = resolveViewerId(req);
  const { items, meta } = await recommendations.findSimilarFilms({
    filmId: req.params.id,
    limit: req.query.limit,
    viewerId,
    req,
  });

  // У гостя ответ одинаков для всех — его можно кэшировать на 5 минут.
  // Авторизованному он персонализирован исключениями: public-кэш запрещён.
  res.set('Cache-Control', viewerId ? 'private, no-store' : 'public, max-age=300');
  res.set('X-Recommendation-Cache', meta.cached ? 'hit' : 'miss');
  return res.json({ items, meta });
}));

// GET /api/films/:id/compare/:userId — «дуэль вкусов»: сравнение оценок
// зрителя (a) и другого пользователя (b) на одном фильме.
//
// Зачем: совместный просмотр превращается в сравнение — две независимые
// оценки одного фильма, разница по осям, блокам и 15 критериям, совпадение
// вкусов в процентах и ссылка на OG-карточку для шеринга в чат.
//
// Правила:
// - :userId — id второго участника; сравнение с самим собой — 400.
// - Скрытый профиль (privacy.hideProfile) для посторонних — 404 PROFILE_HIDDEN,
//   как и остальные личные разделы (B-PRIVACY). Владелец и админ видят.
// - Оценка с weight: 0 («теневой бан») не участвует в публичных выдачах
//   (filmRatings.js). Здесь она скрыта так же, если это оценка второго
//   участника; свою оценку владелец видит всегда.
// - Если кто-то ещё не оценил фильм — не ошибка: 200 с ready: false,
//   missing: ['a'|'b'] и comparison: null. Фронт показывает «ждём оценку».
// - cardUrl — абсолютный адрес публичной OG-карточки. Он null, когда карточка
//   недоступна: сравнение не готово, профиль скрыт или оценка в теневом бане
//   (публичная картинка не должна раскрывать скрытые данные).
router.get('/:id/compare/:userId', authenticate, validateObjectId('id'), validateObjectId('userId'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  if (String(req.userId) === String(req.params.userId)) {
    throw new ValidationError('Нельзя сравнить оценку с самой собой');
  }

  const film = await Film.findById(req.params.id)
    .select('_id tmdbId title year posterPath poster genres')
    .lean();
  if (!film) throw new NotFoundError('Фильм не найден');

  const target = await User.findById(req.params.userId)
    .select('_id nickname avatar privacy')
    .lean();
  if (!target) throw new NotFoundError('Пользователь не найден');

  const viewer = { userId: req.userId, isAdmin: Boolean(req.isAdmin) };
  if (!canViewProfile(viewer, target)) {
    throw new AppError('PROFILE_HIDDEN', 'Профиль скрыт', 404);
  }

  const ratings = await Rating.find({
    filmId: film._id,
    userId: { $in: [req.userId, target._id] }
  }).lean();
  const ratingByUser = new Map(ratings.map(rating => [String(rating.userId), rating]));

  const viewerRating = ratingByUser.get(String(req.userId)) || null;
  const targetRatingRaw = ratingByUser.get(String(target._id)) || null;
  // weight — антифрод-поле: наружу не отдаётся (toPublicRating), но здесь по
  // нему решается видимость чужой оценки в сравнении.
  const targetRating = targetRatingRaw && targetRatingRaw.weight !== 0 ? targetRatingRaw : null;

  const comparison = compareRatings(viewerRating, targetRating);
  const missing = [];
  if (!viewerRating) missing.push('a');
  if (!targetRating) missing.push('b');
  const ready = Boolean(comparison);

  const publicProfiles = !privacyOf(req.user).hideProfile && !privacyOf(target).hideProfile;
  const publicRatings = Boolean(
    viewerRating && targetRating &&
    viewerRating.weight !== 0 && targetRating.weight !== 0
  );
  const cardUrl = ready && publicProfiles && publicRatings
    ? `${req.protocol}://${req.get('host')}/api/og/duel/${film._id}/${req.userId}/${target._id}.png`
    : null;

  res.set('Cache-Control', 'private, no-store');
  res.json({
    film: withPosterUrl(film, req),
    a: {
      user: {
        id: req.user._id,
        nickname: req.user.nickname,
        avatar: req.user.avatar || ''
      },
      rating: viewerRating ? toPublicRating(viewerRating) : null
    },
    b: {
      user: {
        id: target._id,
        nickname: target.nickname,
        avatar: target.avatar || ''
      },
      rating: targetRating ? toPublicRating(targetRating) : null
    },
    ready,
    missing,
    comparison,
    cardUrl
  });
}));

// GET /api/films/:id
// DECISION: B2/6.1 — на странице фильма отсутствующее среднее отдаётся нулём
// (язык B1: 0 = «не вычислено», DECISION 2A), а не null и не отсутствием поля:
// фронт показывает на нём «Нет оценок». В списках и топах то же отсутствие
// отдаётся null, потому что там старый фронт рисует null как «—», а 0 нарисовал
// бы красное «0.0». Разница намеренная.
router.get('/:id', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const film = await loadFilmDetail({ filmId: req.params.id, req });
  // Без токена ответ публичный (только состояние зрителя по умолчанию),
  // с токеном — персонализированный и не кэшируется.
  res.set('Cache-Control', resolveViewerId(req) ? 'private, no-store' : 'public, max-age=60');
  res.json(film);
}));

// POST /api/films/:id/like — поставить сердечко (идемпотентно).
// DELETE /api/films/:id/like — снять сердечко (идемпотентно).
//
// DECISION: B7/1A — «двойной клик не наказывается» реализован разделением
// намерения, а не toggle: повторный POST — это «оставь лайк», повторный DELETE —
// «убери». Только так оба одновременных запроса ДЕТЕРМИНИРОВАННО дают одно
// состояние и один счётчик — без таймеров и скрытого поведения. Клиент выбирает
// действие по `liked` из GET /api/films/:id (он его и так получает).
//
// DECISION: B7/not-gated — не гейтится ни оценкой (B3/B4), ни приватностью:
// сердечко — самое лёгкое действие, а свой список доступен владельцу всегда.
//
// DECISION: B7/event — событие в ленту не создаётся: «X лайкнул фильм Y» — шум.
// DECISION: B7/4A — достижения не затрагиваются: counters.filmLikes не входит
// в effective, новых ачивок за лайки нет, updateAchievements не вызывается.
//
// DECISION: B7/weight — weight лайка — снимок User.trustWeight на момент лайка
// (тот же паттерн, что Rating.weight). В публичный Film.likesCount идут только
// weight > 0 (2A); в counters.filmLikes — все лайки, включая weight: 0.

async function currentLikesCount(filmId) {
  const fresh = await Film.findById(filmId).select('likesCount');
  return fresh?.likesCount || 0;
}

router.post('/:id/like', likeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const film = await Film.findById(req.params.id).select('likesCount');
  if (!film) throw new NotFoundError('Фильм не найден');

  const filmId = film._id;
  const existing = await FilmLike.findOne({ userId: req.userId, filmId });

  // Уже лайкнут — состояние то же, счётчики не трогаем (идемпотентность).
  if (existing) {
    return res.json({ liked: true, likesCount: film.likesCount || 0 });
  }

  const trustWeight = typeof req.user?.trustWeight === 'number' ? req.user.trustWeight : 1;

  try {
    await FilmLike.create({ userId: req.userId, filmId, weight: trustWeight });
  } catch (error) {
    // Параллельный POST успел создать лайк: состояние «лайкнуто», не удваиваем.
    if (error?.code === 11000) {
      return res.json({ liked: true, likesCount: await currentLikesCount(filmId) });
    }
    throw error;
  }

  if (trustWeight > 0) {
    await Film.updateOne({ _id: filmId }, { $inc: { likesCount: 1 } });
  }
  await incCounter(req.userId, 'filmLikes', 1);
  clearCatalogCache();

  res.json({ liked: true, likesCount: await currentLikesCount(filmId) });
}));

router.delete('/:id/like', likeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const film = await Film.findById(req.params.id).select('likesCount');
  if (!film) throw new NotFoundError('Фильм не найден');

  const filmId = film._id;
  const existing = await FilmLike.findOne({ userId: req.userId, filmId });

  // Лайка нет — состояние уже «не лайкнут», счётчики не трогаем (идемпотентность).
  if (!existing) {
    return res.json({ liked: false, likesCount: film.likesCount || 0 });
  }

  const removed = await FilmLike.deleteOne({ _id: existing._id });

  // Двойной DELETE: второй запрос удалил 0 документов — счётчики не двигаем.
  if (removed.deletedCount === 1) {
    if (existing.weight > 0) {
      // $gt: 0 — счётчик не должен уходить в минус, даже если данные разъехались.
      await Film.updateOne({ _id: filmId, likesCount: { $gt: 0 } }, { $inc: { likesCount: -1 } });
    }
    await incCounter(req.userId, 'filmLikes', -1);
    clearCatalogCache();
  }

  res.json({ liked: false, likesCount: await currentLikesCount(filmId) });
}));

// GET /api/films/:id/ratings
// 🐛 ФИКС: добавлена валидация :id
router.get('/:id/ratings', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  try {
    // DECISION: пагинация через общий parsePaging (limit 20, максимум 100).
    // Раньше роут отдавал все оценки фильма разом — на популярном фильме это
    // тяжёлый ответ и лишняя нагрузка; страница фильма грузит первую страницу.
    const { ratings, pagination } = await listFilmRatings(req.params.id, req, {
      populate: { path: 'userId', select: 'nickname avatar isAdmin privacy.hideProfile' },
      select: 'technicalScore combinedScore vibe textReview likes createdAt genrePreset blockWeights scores completeness'
    });

    // DECISION: оценка скрытого профиля остаётся в списке и в среднем — это
    // публичный вклад в агрегат. Прячем только личность: _id/ник/аватар.
    // Фильтровать саму оценку нельзя, иначе средние на странице разойдутся
    // с агрегатом фильма (B-PRIVACY/F1).
    const formattedRatings = ratings.map(r => {
      const hidden = r.userId?.privacy?.hideProfile === true;
      return {
        rating: {
          _id:            r._id,
          technicalScore: r.technicalScore,
          combinedScore:  r.combinedScore,
          finalScore:     r.combinedScore,
          vibe:           r.vibe,
          completeness:   r.completeness || 'full',
          textReview:     r.textReview,
          likes:          r.likes,
          createdAt:      r.createdAt,
          genrePreset:    r.genrePreset,
          blockWeights:   r.blockWeights,
          scores:         r.scores
        },
        user: hidden ? {
          _id:      null,
          nickname: 'Скрытый профиль',
          avatar:   null,
          isAdmin:  false
        } : {
          _id:      r.userId?._id,
          nickname: r.userId?.nickname || 'Пользователь',
          avatar:   r.userId?.avatar,
          isAdmin:  r.userId?.isAdmin || false
        }
      };
    });

    res.json({ ratings: formattedRatings, pagination });
  } catch (err) {
    throw err;
  }
}));

// GET /api/films/:id/users
// 🐛 ФИКС: добавлена валидация :id
router.get('/:id/users', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  // DECISION: «Все оценки» — это список людей, а не вклад в среднее.
  // Скрытый профиль в нём не показываем. Логика (и приватность) — в
  // utils/filmUsersPage: тот же список отдаёт бандл страницы фильма.
  const { users, pagination } = await loadFilmUsersPage({
    filmId: req.params.id,
    paging: parsePaging(req.query)
  });

  res.json({ users, pagination });
}));

// GET /api/films?ids=<id,id,...> — батч-выборка карточек по списку id.
//
// Зачем: страница критика (и любой список «фильмы по id») знает только id и
// делала N+1: по одному GET /films/:id на каждую рецензию — только ради постера.
// Здесь тот же FILM_CARD_PROJECTION, что у каталога, и порядок запроса
// сохраняется: фронт рисует список в порядке метаданных, а не ответа Mongo.
const IDS_BATCH_LIMIT = 50;

function parseIdsParam(raw) {
  const parts = Array.isArray(raw) ? raw : [raw];
  const ids = [];

  for (const part of parts) {
    if (typeof part !== 'string') throw new ValidationError('Параметр ids должен быть строкой');
    for (const chunk of part.split(',')) {
      const id = chunk.trim();
      if (id) ids.push(id);
    }
  }

  return [...new Set(ids)];
}

async function loadFilmCardsByIds({ ids, req }) {
  const valid = [];
  const invalid = [];

  for (const id of ids) {
    if (mongoose.Types.ObjectId.isValid(id)) valid.push(id);
    else invalid.push(id);
  }

  // Лимит проверяется после отбрасывания мусора: 50 валидных id — предел
  // одного ответа. Это защита от «пришли весь каталог одним запросом».
  if (valid.length > IDS_BATCH_LIMIT) {
    throw new ValidationError(`Не больше ${IDS_BATCH_LIMIT} id в одном запросе`);
  }

  if (valid.length === 0) return { films: [], missing: invalid };

  const rows = await Film.aggregate([
    { $match: { _id: { $in: valid.map(id => new mongoose.Types.ObjectId(id)) } } },
    { $project: FILM_CARD_PROJECTION }
  ]);

  const byId = new Map(rows.map(row => [String(row._id), row]));
  const films = [];
  const missing = [...invalid];

  // Порядок — ровно тот, что просил клиент. Ненайденные id попадают в missing,
  // а не молча сдвигают список.
  for (const id of valid) {
    const row = byId.get(String(id));
    if (row) films.push(withPosterUrl(shapeFilmAggregates(row), req));
    else missing.push(id);
  }

  return { films, missing };
}

// GET /api/films
// DECISION: B2/6A — каталог показывает ВСЕ фильмы, включая неоценённые: иначе
// только что импортированный фильм исчезает из выдачи. Неоценённые идут в конце
// с averageTechnical = null и votesCount = 0, а total считает все фильмы — это
// и есть фильтр каталога, поэтому total честен относительно него.
// DECISION: B2/2B — sort=new даёт точку входа для свежих импортов. Это
// nice-to-have, а не затычка: 6A делает такие фильмы видимыми и без него,
// поэтому убрать sort=new можно без дыры в контракте.
// F8/catalog: q/genre/yearFrom/yearTo/rated фильтруют реальную выдачу,
// total считается после фильтров, а не по всей коллекции.
router.get('/', asyncHandler(async (req, res, next) => {
  // Ветка батча не пересекается с каталогом: либо ids, либо фильтры/пагинация.
  if (req.query.ids !== undefined) {
    const ids = parseIdsParam(req.query.ids);
    if (ids.length === 0) throw new ValidationError('Параметр ids пуст');
    const { films, missing } = await loadFilmCardsByIds({ ids, req });
    return res.json({ films, missing, requested: ids.length });
  }

  const sort  = req.query.sort || 'technical';
  const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

  const q = String(req.query.q || '').trim().slice(0, 100);
  const genre = String(req.query.genre || '').trim().slice(0, 80);
  const yearFrom = parseInt(req.query.yearFrom, 10);
  const yearTo = parseInt(req.query.yearTo, 10);
  const ratedParam = String(req.query.rated || '').toLowerCase();
  const rated = ['1', 'with', 'rated'].includes(ratedParam)
    ? 'rated'
    : ['0', 'without', 'unrated'].includes(ratedParam) ? 'unrated' : null;

  // «Больше одной оценки» — не путать с «есть хотя бы одна»: rated=2 (или
  // «many/more») и minVotes=2 требуют минимум две оценки. minVotes — отдельный
  // параметр на будущее, чтобы порог можно было поднять без нового значения rated.
  let minVotes = null;
  if (['2', 'many', 'more'].includes(ratedParam)) minVotes = 2;
  const rawMinVotes = parseInt(req.query.minVotes, 10);
  if (Number.isFinite(rawMinVotes) && rawMinVotes > 0) {
    minVotes = Math.min(Math.max(minVotes || 0, rawMinVotes), 100000);
  }

  const match = {};
  // Префикс по titleLower: только такой regex планировщик покрывает индексом.
  if (q) match.titleLower = { $regex: `^${escapeRegex(q.toLowerCase())}` };
  if (genre) match.genres = genre;
  if (Number.isFinite(yearFrom) || Number.isFinite(yearTo)) {
    match.year = {};
    if (Number.isFinite(yearFrom)) match.year.$gte = yearFrom;
    if (Number.isFinite(yearTo)) match.year.$lte = yearTo;
  }

  const isNew = sort === 'new';
  const isTitle = sort === 'title';
  const sortField = sortFieldFor(sort);

  // DECISION: C1/read — сортировка стоит ДО $facet: $sort внутри $facet
  // планировщик не покрывает индексом.
  // DECISION: C1/thin-sort — для stats.*/createdAt $project стоит перед $sort:
  // в blocking sort приходят только поля карточки и статистика, без
  // description/actors и будущих credits/media. Плата за это — индексная
  // сортировка для этих осей не используется: $project между $match и $sort
  // снимает покрытие индекса. Размен осознанный — на объёме важнее не держать
  // полные документы в лимите 100 МБ. Чтобы превышение лимита сбрасывалось на
  // диск, а не отдавало 500, aggregate выполняется с allowDiskUse.
  // DECISION: sort=title — обратный порядок: $sort идёт сразу после $match,
  // чтобы {titleLower:1,_id:1} обслуживал и префиксный поиск, и порядок.
  // Тонкая проекция стоит уже после сортировки и индексу не мешает.
  const pipeline = [{ $match: match }];
  if (minVotes !== null) {
    pipeline.push({ $match: { 'stats.votesCount': { $gte: minVotes } } });
  } else if (rated === 'rated') {
    pipeline.push({ $match: { 'stats.votesCount': { $gt: 0 } } });
  } else if (rated === 'unrated') {
    // $in [0, null] — фильмы, созданные до появления stats, тоже «без оценок».
    pipeline.push({ $match: { 'stats.votesCount': { $in: [0, null] } } });
  }

  const sortStage = isTitle
    ? { $sort: { titleLower: 1, _id: 1 } }
    : isNew
      ? { $sort: { createdAt: -1, _id: -1 } }
      // Неоценённые (нет stats или votesCount = 0) остаются в конце/null —
      // это контракт B2/6A, денормализация его не меняет.
      : { $sort: { [`stats.${sortField}`]: -1, 'stats.votesCount': -1, _id: 1 } };

  const facetStage = {
    $facet: {
      films: [
        { $skip: (page - 1) * limit },
        { $limit: limit },
        { $project: FILM_CARD_PROJECTION }
      ],
      total: [{ $count: 'total' }]
    }
  };

  if (isTitle) {
    pipeline.push(
      sortStage,
      { $project: thinSortProjection(sortField, 'catalog') },
      facetStage
    );
  } else {
    pipeline.push(
      { $project: thinSortProjection(sortField, 'catalog') },
      sortStage,
      facetStage
    );
  }

  const cacheKey = catalogCacheKey({ sort, page, limit, q, genre, yearFrom, yearTo, rated, minVotes });
  const cached = await getCatalogResult(cacheKey, async () => {
    const [result = {}] = await Film.aggregate(pipeline).option({ allowDiskUse: true });
    const films = result.films || [];
    const total = result.total?.[0]?.total || 0;
    // Формируем карточки внутри кэша, а withPosterUrl (зависит от origin
    // запроса) накладываем на каждый ответ отдельно.
    return { films: films.map(film => shapeFilmAggregates(film)), total };
  });

  res.set('Cache-Control', 'public, max-age=30');
  res.json({
    films: cached.films.map(film => withPosterUrl(film, req)),
    pagination: { page, limit, total: cached.total, pages: Math.ceil(cached.total / limit) },
    sort: isNew ? 'createdAt' : isTitle ? 'title' : sortField
  });
}));

// POST /api/films/import
router.post('/import', writeLimiter, authenticate, [
  body('tmdbId').isInt({ min: 1 }).withMessage('Некорректный ID фильма')
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  // Любой импорт может изменить набор жанров и границы годов (новый фильм или
  // обогащение старого), поэтому кэш фасетов, каталога и поиска сбрасываем до
  // записи. Сброс до ошибки безвреден: следующий запрос просто пересчитает
  // данные. Кэш поиска тоже чистим, чтобы новый/обновлённый фильм не оставался
  // 60 секунд невидимым в /api/search.
  clearFacetsCache();
  clearCatalogCache();
  clearSearchCache();

  const filmData = await fetchFilm(req.body.tmdbId);

  // DECISION: создание и обогащение разделены. $setOnInsert срабатывает
  // только на вставке, поэтому poster (легаси-ссылка), createdBy и createdAt
  // существующего фильма не перезаписываются никогда. В $set попадают только
  // непустые значения: пустой overview/release_date/trailer не затирает то,
  // что уже сохранено.
  //
  // DECISION: B-FILM/3 — до upsert читаем только manualFields: поля, которые
  // правили вручную, переимпорт не трогает. Это не возврат к findOne +
  // findOneAndUpdate: решение «создан или обогащён» по-прежнему принимает сам
  // upsert по метаданным (C-3), а гонка двух импортов не открывается — оба
  // увидят один и тот же список.
  //
  // DECISION: read-then-write, а не update-pipeline с $cond. Окно гонки — один
  // запрос: если админ выставит manualFields между findOne и upsert, ручная
  // правка всё же затрётся. Для админских правок это приемлемо; пайплайн
  // потребовал бы отказаться от $setOnInsert и schema-defaults. Атомарный
  // вариант для сравнения — consumeVibeSlot (User.collection.findOneAndUpdate
  // с pipeline). Не «оптимизировать» это молча в обратную сторону.
  //
  // Цена: импорт делает два обращения к Mongo вместо одного — для P7 (backfill
  // 200+ фильмов) это удвоение запросов, учесть в оценке времени.
  const existing = await Film.findOne({ tmdbId: filmData.tmdbId })
    .select('manualFields posterColor')
    .lean();
  const createFields = buildCreateFields(filmData, req.userId);
  const enrichment = buildEnrichment(filmData, existing?.manualFields);
  // DECISION: detailLevel/enrichedAt выставляем после buildEnrichment — по
  // тому, что реально уйдёт в $set, а не по сырому ответу TMDB. $setOnInsert
  // и createFields не меняются: уровень — часть обогащения, а не создания.
  Object.assign(enrichment, detailFieldsFor(enrichment));

  // DECISION: posterColor считается только когда его ещё нет. Повторный
  // импорт не должен делать лишний запрос в TMDB, а ручной цвет (если он
  // когда-нибудь появится) — затираться усреднённым. Пишем через $set, а не
  // $setOnInsert: на вставке $set тоже создаёт поле, а два оператора с одним
  // путём дали бы конфликт.
  if (filmData.posterPath && !existing?.posterColor) {
    const posterColor = await computePosterColor(filmData.posterPath);
    if (posterColor) enrichment.posterColor = posterColor;
  }

  let write;
  try {
    // DECISION: один upsert вместо findOne + findOneAndUpdate закрывает гонку
    // двух одновременных импортов: уникальный индекс tmdbId решает, кто
    // создаёт документ, а второй запрос обогащает его же.
    write = await Film.findOneAndUpdate(
      { tmdbId: filmData.tmdbId },
      { $setOnInsert: createFields, $set: enrichment },
      { upsert: true, new: true, setDefaultsOnInsert: true, includeResultMetadata: true }
    );
  } catch (error) {
    // DECISION: E11000 — проигранная гонка, а не ошибка сервера. Документ уже
    // создан параллельным запросом, поэтому отвечаем тем же 200, что и на
    // обычный повторный импорт, и не начисляем баллы второй раз.
    if (error?.code !== 11000) throw error;

    const existing = await Film.findOne({ tmdbId: filmData.tmdbId });
    if (!existing) throw error;

    return res.status(200).json({
      film: withPosterUrl(toPublicFilm(existing), req),
      alreadyExists: true,
      message: 'Фильм уже есть в каталоге, данные обновлены'
    });
  }

  const savedFilm = write.value;

  // DECISION: факт создания берём из метаданных самой записи, а не из
  // предварительного findOne (C-3): при гонке предварительное чтение может
  // не увидеть документ, который вставил соседний запрос. upserted или
  // updatedExisting === false доказывают, что это была вставка.
  const lastErrorObject = write.lastErrorObject || {};
  const created = lastErrorObject.upserted != null || lastErrorObject.updatedExisting === false;

  // Баллы, событие и достижения — только за реально созданный фильм.
  if (created) {
    const points = req.isAdmin ? 5 : 2;
    await addPoints(req.userId, req.userId, 'import', points, savedFilm._id);
    await createEvent('film_add', {
      userId: req.userId,
      nickname: req.user.nickname,
      film: savedFilm.title,
      filmId: savedFilm._id
    });
    await updateAchievements(req.userId);
  }

  res.status(created ? 201 : 200).json({
    film: withPosterUrl(toPublicFilm(savedFilm), req),
    alreadyExists: !created,
    message: created ? 'Фильм успешно добавлен' : 'Фильм уже есть в каталоге, данные обновлены'
  });
}));

module.exports = router;

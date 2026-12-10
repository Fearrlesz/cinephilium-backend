const express = require('express');
const mongoose = require('mongoose');
const Event   = require('../models/Event');
const User    = require('../models/User');
const Film    = require('../models/Film');
const Review  = require('../models/Review');
const Comment = require('../models/Comment');
const Follow  = require('../models/Follow');

const { posterPathFromUrl } = require('../utils/poster');
const asyncHandler = require('../utils/asyncHandler');
const { ValidationError, UnauthorizedError } = require('../utils/errors');
const { resolveViewer } = require('../utils/viewer');

const router = express.Router();

// Длина фрагмента комментария для карточки ленты. Карточка показывает две
// строки, но запас нужен на десктопе и на случай длинного слова без пробелов.
const COMMENT_EXCERPT_LIMIT = 180;

// Курсорная пагинация ленты. Раньше роут всегда отдавал 50 событий: лента
// листалась только «показать ещё» на клиенте, а старые события были недоступны.
const DEFAULT_EVENT_LIMIT = 30;
const MAX_EVENT_LIMIT = 50;

function excerpt(value, limit = COMMENT_EXCERPT_LIMIT) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;

  const cut = text.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');

  // Режем по слову, если до него есть смысл: обрубок в середине слова
  // выглядит как баг, а не как сокращение.
  const safe = lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${safe.trimEnd()}…`;
}

function byId(docs) {
  return new Map(docs.map(doc => [String(doc._id), doc]));
}

/**
 * Обогащает события данными для карточек ленты.
 *
 * DECISION: B-FEED/cards — обогащение живёт в GET /api/events, а не в N запросах
 * с фронтенда. На 50 событий это три выборки по _id (фильмы, авторы, тексты),
 * зато клиент получает готовый слайд одним запросом и не зависит от того,
 * успел ли он подгрузить каждый фильм. Поля аддитивные: старый ответ остаётся
 * валидным, а новый фронтенд умеет показать карточку и без них.
 *
 * DECISION: B-FEED/canonical — название и год берём из Film, а не из снимка
 * Event.film: если фильм переименовали, лента не должна врать. Снимок остаётся
 * фолбэком для удалённых фильмов и для legacy-событий без filmId.
 */
async function enrichEvents(events) {
  const filmIds = [...new Set(events.map(event => event.filmId).filter(Boolean).map(String))];
  const authorIds = [...new Set(events.map(event => event.userId).filter(Boolean).map(String))];
  const reviewIds = [...new Set(events
    .filter(event => event.type === 'review' && event.contentId)
    .map(event => String(event.contentId)))];
  const commentIds = [...new Set(events
    .filter(event => event.type === 'comment' && event.contentId)
    .map(event => String(event.contentId)))];

  const [films, authors, reviews, comments] = await Promise.all([
    filmIds.length
      ? Film.find({ _id: { $in: filmIds } }).select('title year posterPath poster').lean()
      : [],
    authorIds.length
      ? User.find({ _id: { $in: authorIds } }).select('nickname avatar').lean()
      : [],
    reviewIds.length
      // Событие создаётся при одобрении. Проверяем статус ещё раз: если рецензию
      // позже отклонили, не показываем её заголовок в ленте.
      ? Review.find({ _id: { $in: reviewIds }, status: 'approved' }).select('title isSpoiler').lean()
      : [],
    commentIds.length
      ? Comment.find({ _id: { $in: commentIds }, status: 'approved' }).select('text').lean()
      : []
  ]);

  const filmById = byId(films);
  const authorById = byId(authors);
  const reviewById = byId(reviews);
  const commentById = byId(comments);

  return events.map(event => {
    const eventObject = typeof event.toObject === 'function' ? event.toObject() : event;
    const film = eventObject.filmId ? filmById.get(String(eventObject.filmId)) : null;
    const author = eventObject.userId ? authorById.get(String(eventObject.userId)) : null;
    const review = eventObject.type === 'review' && eventObject.contentId
      ? reviewById.get(String(eventObject.contentId))
      : null;
    const comment = eventObject.type === 'comment' && eventObject.contentId
      ? commentById.get(String(eventObject.contentId))
      : null;

    const posterPath = film
      ? (film.posterPath || posterPathFromUrl(film.poster) || '')
      : '';

    return {
      ...eventObject,
      // Автор: ник остаётся снимком события (он и есть подпись), аватар —
      // текущий из профиля. Пока загрузки аватаров нет, это почти всегда '',
      // и фронтенд рисует инициал; поле уже готово к будущим аватарам.
      userAvatar: author ? (author.avatar || '') : '',
      // Фильм: канонические название/год + путь постера. Пустые значения —
      // нормальный случай (достижение, удалённый фильм, legacy-событие).
      film: film ? (film.title || eventObject.film || '') : (eventObject.film || ''),
      filmPosterPath: posterPath,
      filmYear: film && film.year != null && Number.isFinite(Number(film.year))
        ? Number(film.year)
        : null,
      // Текст события. Для рецензии — заголовок, для комментария — фрагмент.
      // Поля появляются только у своего типа, чтобы не раздувать остальные.
      ...(eventObject.type === 'review'
        ? {
            reviewTitle: review ? (review.title || '') : '',
            reviewIsSpoiler: Boolean(review && review.isSpoiler)
          }
        : {}),
      ...(eventObject.type === 'comment'
        ? { commentExcerpt: comment ? excerpt(comment.text) : '' }
        : {})
    };
  });
}

/**
 * Разбирает limit из query.
 *
 * DECISION: невалидный limit — это 400, а не тихое приведение к дефолту.
 * Клиент, который прислал limit=-1 или limit=abc, должен узнать об ошибке в
 * своём коде, а не получить 30 событий и решить, что так и задумано. Старые
 * клиенты limit не передают вовсе — для них значение остаётся дефолтным.
 */
function parseEventLimit(raw) {
  if (raw === undefined || raw === '') return DEFAULT_EVENT_LIMIT;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new ValidationError('limit должен быть целым числом от 1 до 50');
  }
  const limit = Number(raw);
  if (limit < 1 || limit > MAX_EVENT_LIMIT) {
    throw new ValidationError('limit должен быть целым числом от 1 до 50');
  }
  return limit;
}

function parseBefore(raw) {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new ValidationError('Курсор before должен быть датой в формате ISO');
  }
  const before = new Date(raw);
  if (Number.isNaN(before.getTime())) {
    throw new ValidationError('Курсор before должен быть датой в формате ISO');
  }
  return before;
}

// Необязательный tie-breaker. Без него два события, созданные в одну
// миллисекунду, на границе страницы можно потерять: before — строгий $lt.
function parseBeforeId(raw) {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !/^[0-9a-fA-F]{24}$/.test(raw)) {
    throw new ValidationError('Курсор beforeId должен быть идентификатором события');
  }
  return new mongoose.Types.ObjectId(raw);
}

/**
 * Разбирает ?filter.
 *
 * DECISION: B-SOCIAL/feed-filter — неизвестное значение — 400, а не тихий
 * «все события»: клиент, опечатавшийся в following, иначе получал бы общую
 * ленту и не понял, почему подписки не работают. Гость с filter=following
 * получает 401 из loadEventsPage, а не пустой список.
 */
function parseFeedFilter(raw) {
  if (raw === undefined || raw === '') return 'all';
  if (typeof raw !== 'string' || !['all', 'following'].includes(raw)) {
    throw new ValidationError('filter должен быть all или following');
  }
  return raw;
}

/**
 * Собирает фильтр страницы событий: приватность + курсор.
 *
 * DECISION: ответ GET /api/events остаётся массивом (обратная совместимость),
 * а курсоры наружу отдаёт только /api/events/page. Поэтому в массиве нет
 * nextBefore — клиент берёт createdAt и _id последнего элемента сам.
 */
function buildCursorFilter(before, beforeId) {
  if (!before) return {};

  // Курсор без tie-breaker — строгий $lt по createdAt: событие, созданное
  // ровно в before, уже было на предыдущей странице.
  if (!beforeId) return { createdAt: { $lt: before } };

  return {
    $or: [
      { createdAt: { $lt: before } },
      { createdAt: before, _id: { $lt: beforeId } }
    ]
  };
}

async function loadEventsPage(query, viewer = null) {
  const limit = parseEventLimit(query.limit);
  const before = parseBefore(query.before);
  const beforeId = parseBeforeId(query.beforeId);
  const filter = parseFeedFilter(query.filter);

  // DECISION: B-SOCIAL/feed-following — «только мои подписки» — это userId
  // событий из Follow.followerId=viewerId. Автор, скрывший ленту, исключается
  // ниже тем же $nin, что и в общей ленте: подписка не отменяет приватность.
  let followingIds = null;
  if (filter === 'following') {
    if (!viewer?.viewerId) {
      throw new UnauthorizedError('Лента подписок доступна только авторизованным');
    }

    const edges = await Follow
      .find({ followerId: viewer.viewerId })
      .select('followingId')
      .lean();
    followingIds = edges.map(edge => String(edge.followingId));

    // Ни на кого не подписан — пустая страница без запроса к Event.
    if (followingIds.length === 0) {
      return {
        items: [],
        limit,
        hasMore: false,
        nextBefore: null,
        nextBeforeId: null,
        filter
      };
    }
  }

  // DECISION: B-PRIVACY/I1 — hideFromFeed скрывает ВСЕ события автора
  // (vibe, rating, review, comment, achievement, film_add). Фильтрация на чтении:
  // снял флаг — события вернулись.
  // Фильтруем по userId, а не по нику: ник — отображаемое имя, а не связь
  // (DECISION B-PRIVACY/event-userid, вариант A).
  const hidden = await User.find({ 'privacy.hideFromFeed': true }).select('_id').lean();

  // DECISION: legacy-события без userId остаются видимыми осознанно: скрытость
  // автора по ним определить нечем, а исчезновение всей старой ленты хуже.
  // Это долг данных, а не код: если scripts/check-legacy-events.js показывает
  // count > 0 на проде, записи нужно дотянуть add-event-userid.js, а не менять
  // выдачу. Миграция add-event-userid закрывает этот разрыв.
  const userIdFilter = {};
  if (followingIds) userIdFilter.$in = followingIds;
  if (hidden.length > 0) userIdFilter.$nin = hidden.map(user => user._id);

  const visibility = Object.keys(userIdFilter).length > 0
    ? { userId: userIdFilter }
    : {};

  // limit + 1 — дешёвый признак «есть ли следующая страница»: отдельный
  // countDocuments по ленте не нужен, а лишний документ не отдаём.
  const events = await Event.find({ ...visibility, ...buildCursorFilter(before, beforeId) })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .lean();

  const hasMore = events.length > limit;
  const pageEvents = hasMore ? events.slice(0, limit) : events;
  const last = pageEvents[pageEvents.length - 1] || null;

  return {
    items: await enrichEvents(pageEvents),
    limit,
    hasMore,
    nextBefore: hasMore && last ? new Date(last.createdAt).toISOString() : null,
    nextBeforeId: hasMore && last ? String(last._id) : null,
    filter
  };
}

// GET /api/events
// Ответ — массив, как и раньше: старый фронтенд ничего не заметит.
// Новые параметры (before, beforeId, limit) аддитивны.
router.get('/', asyncHandler(async (req, res) => {
  const viewer = await resolveViewer(req);
  const page = await loadEventsPage(req.query, viewer);
  res.json(page.items);
}));

// GET /api/events/page — тот же список плюс курсор следующей страницы.
// Порядок объявления не важен (у / нет параметра), но /page стоит первым,
// чтобы маршрут читался как основной API пагинации.
router.get('/page', asyncHandler(async (req, res) => {
  const viewer = await resolveViewer(req);
  const page = await loadEventsPage(req.query, viewer);
  res.json({
    items: page.items,
    nextBefore: page.nextBefore,
    // Аддитивное поле: без него события с одинаковым createdAt теряются
    // на границе страницы. Клиент, который его не знает, работает как раньше.
    nextBeforeId: page.nextBeforeId,
    limit: page.limit,
    filter: page.filter
  });
}));

module.exports = router;

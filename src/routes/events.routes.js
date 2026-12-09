const express = require('express');
const Event   = require('../models/Event');
const User    = require('../models/User');
const Film    = require('../models/Film');
const Review  = require('../models/Review');
const Comment = require('../models/Comment');

const { posterPathFromUrl } = require('../utils/poster');
const asyncHandler = require('../utils/asyncHandler');

const router = express.Router();

// Длина фрагмента комментария для карточки ленты. Карточка показывает две
// строки, но запас нужен на десктопе и на случай длинного слова без пробелов.
const COMMENT_EXCERPT_LIMIT = 180;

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

// GET /api/events
// DECISION: B-PRIVACY/I1 — hideFromFeed скрывает ВСЕ события автора
// (vibe, rating, review, comment, achievement, film_add). Фильтрация на чтении:
// снял флаг — события вернулись.
// Фильтруем по userId, а не по нику: ник — отображаемое имя, а не связь
// (DECISION B-PRIVACY/event-userid, вариант A).
router.get('/', asyncHandler(async (req, res, next) => {
  const hidden = await User.find({ 'privacy.hideFromFeed': true }).select('_id').lean();

  // DECISION: legacy-события без userId остаются видимыми осознанно: скрытость
  // автора по ним определить нечем, а исчезновение всей старой ленты хуже.
  // Это долг данных, а не код: если scripts/check-legacy-events.js показывает
  // count > 0 на проде, записи нужно дотянуть add-event-userid.js, а не менять
  // выдачу. Миграция add-event-userid закрывает этот разрыв.
  const filter = hidden.length > 0
    ? { userId: { $nin: hidden.map(user => user._id) } }
    : {};

  const events = await Event.find(filter).sort({ createdAt: -1 }).limit(50);
  res.json(await enrichEvents(events));
}));

module.exports = router;

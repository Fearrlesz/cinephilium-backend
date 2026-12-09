// Общая выборка страницы комментариев.
//
// Зачем отдельный модуль: GET /api/comments, GET /api/comments/:filmId и новый
// бандл GET /api/films/:id/page показывают один и тот же тред фильма. Логика
// фильтров/видимости/подгрузки ответов живёт здесь, чтобы бандл не копировал
// её и правила модерации не разъехались между роутами.
const Comment = require('../models/Comment');
const { paginationMeta } = require('./paging');

// DECISION: B8/legacy-read — у документов до B8 нет targetType/targetId. Считаем
// их комментариями к фильму прямо в фильтрах, чтобы окно «деплой → миграция»
// не заставляло старые комментарии исчезнуть с сайта.
//
// DECISION: B-FILM/target-types — фильтр по filmId намеренно не полагается на
// targetType: комментарий к персоне/списку/студии не должен попасть в тред
// фильма, даже если у него когда-нибудь появится filmId. Неизвестный targetType
// сюда не проходит по $or, поэтому новые типы безопасны.
const FILM_TARGET_FILTER = {
  $or: [{ targetType: 'film' }, { targetType: { $exists: false } }]
};

// Фильтр по цели. Для фильма идём по legacy-полю filmId (он равен targetId
// и проиндексирован), плюс отсекаем комментарии к рецензиям того же фильма.
// Для остальных типов адрес цели — {targetType, targetId}: хардкод 'review'
// здесь не нужен и молча сломался бы на первом 'person'.
function targetFilter(targetType, targetId) {
  if (targetType === 'film') return { filmId: targetId, ...FILM_TARGET_FILTER };
  return { targetType, targetId };
}

// $or из фильтра цели и $or из видимости нельзя склеивать одним spread —
// второй затрёт первый. Собираем через $and.
function withVisibility(filter, visibility) {
  return Object.keys(visibility).length > 0 ? { $and: [filter, visibility] } : filter;
}

// Свой pending автор видит сразу, чужие — только после одобрения (правило 3.0).
function visibilityFor({ viewerId, isAdmin }) {
  if (isAdmin) return {};
  if (viewerId) return { $or: [{ status: 'approved' }, { status: 'pending', userId: viewerId }] };
  return { status: 'approved' };
}

/**
 * Одна страница корневых комментариев + ответы к ним.
 *
 * DECISION: и find, и countDocuments идут по одному rootsFilter. Иначе
 * pagination.total считал бы невидимые pending и обещал лишние страницы.
 */
async function loadCommentPage({ filter, visibility, page, limit, skip }) {
  const rootsFilter = withVisibility({ ...filter, parentId: null }, visibility);

  const [roots, total] = await Promise.all([
    Comment.find(rootsFilter)
      .populate('userId', 'nickname isAdmin')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Comment.countDocuments(rootsFilter)
  ]);

  const commentIds = roots.map(comment => comment._id);
  const replies = commentIds.length > 0
    ? await Comment.find({ parentId: { $in: commentIds }, ...visibility })
      .populate('userId', 'nickname isAdmin')
      .sort({ createdAt: 1 })
    : [];

  const items = roots.map(comment => ({
    ...comment.toObject(),
    replies: replies.filter(reply => String(reply.parentId) === String(comment._id))
  }));

  return { items, pagination: paginationMeta({ page, limit, total }) };
}

/**
 * Страница комментариев к фильму — ровно то, что отдают оба существующих роута
 * и что нужно бандлу страницы фильма.
 */
async function loadFilmCommentPage({ filmId, viewer, page, limit, skip }) {
  const visibility = visibilityFor(viewer);
  const filter = targetFilter('film', String(filmId));
  return loadCommentPage({ filter, visibility, page, limit, skip });
}

module.exports = {
  FILM_TARGET_FILTER,
  targetFilter,
  withVisibility,
  visibilityFor,
  loadCommentPage,
  loadFilmCommentPage
};

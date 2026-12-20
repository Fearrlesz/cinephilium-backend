// Выдача вкладок профиля (B9): оценки, рецензии, комментарии.
//
// Один формат для всех трёх вкладок — `{ items, pagination }` (P0-2), одна
// пагинация `utils/paging.js`, как у дневника (B5), watchlist (B6) и лайков (B7).
// Приватность здесь не проверяется: её проверяет вызывающий роут через
// canViewProfile, а статус-фильтр (approved для чужих) приходит снаружи.
const Rating  = require('../models/Rating');
const Review  = require('../models/Review');
const Comment = require('../models/Comment');
const { withPosterUrl } = require('./poster');
const { REVIEW_RATING_SELECT, toPublicRating } = require('./ratingView');
const { parsePaging, paginationMeta } = require('./paging');

const FILM_FIELDS = 'title poster posterPath year';

function presentRating(rating, req) {
  return {
    id: rating._id,
    film: withPosterUrl(rating.filmId, req),
    // DECISION: B9/2B+4A — публичная вкладка отдаёт и vibe, и full одним списком.
    // completeness есть в каждом элементе, поэтому «ноль как балл» отличим от
    // настоящей низкой оценки. counters.ratings (только full) намеренно не равен
    // pagination.total этой вкладки (все оценки) — см. README/CHANGELOG.
    technicalScore: rating.technicalScore,
    combinedScore:  rating.combinedScore,
    vibe:           rating.vibe,
    completeness:   rating.completeness || 'full',
    genrePreset:    rating.genrePreset,
    blockWeights:   rating.blockWeights,
    scores:         rating.scores,
    textReview:     rating.textReview,
    createdAt:      rating.createdAt
  };
}

function presentReview(review, req) {
  const film = withPosterUrl(review.filmId, req);
  return {
    _id: review._id,
    id: review._id,
    film,
    filmId: film,
    // C-1: вкладка публичная, поэтому ratingId — белый список полей, а не
    // populate-документ целиком (в нём были ip и weight автора).
    ratingId: toPublicRating(review.ratingId),
    title: review.title,
    text: review.text,
    // B4: профиль перечисляет поля руками, поэтому флаг обязателен и здесь —
    // иначе на вкладке рецензий он бы тихо терялся.
    isSpoiler: review.isSpoiler === true,
    // Владелец и админ видят pending/rejected, поэтому статус нужен для UI.
    status: review.status,
    // Причина отклонения нужна автору в профиле (у approved всегда пустая).
    rejectionReason: review.rejectionReason || '',
    likes: review.likes,
    createdAt: review.createdAt
  };
}

function presentComment(comment, req, rawTargetId = null) {
  const targetType = comment.targetType || 'film';
  const populatedTarget = comment.targetId;

  // targetId у комментария к рецензии популен объектом Review (см. listComments).
  // У комментария к фильму это ObjectId — объект не подменяем, чтобы тип поля
  // не зависел от targetType.
  const isReviewTarget = targetType === 'review'
    && populatedTarget
    && typeof populatedTarget === 'object'
    && populatedTarget.title !== undefined;

  // populate с match: { status: 'approved' } не нашёл цель: рецензия на
  // модерации, отклонена или удалена. Mongoose в этом случае затирает
  // targetId в null, поэтому исходный id приходит из listComments отдельным
  // аргументом — без него targetId подменился бы id фильма и форма ответа
  // «поехала» бы вместе с типом цели.
  const isHiddenReviewTarget = targetType === 'review' && !isReviewTarget;

  return {
    id: comment._id,
    film: withPosterUrl(comment.filmId, req),
    text: comment.text,
    // DECISION: B9/9A — вкладка отдаёт оба типа комментариев, targetType есть
    // в каждом элементе: без него комментарий к фильму не отличить от ответа
    // под рецензией (у обоих filmId заполнен).
    targetType,
    targetId: isReviewTarget
      ? populatedTarget._id
      : (isHiddenReviewTarget
        ? (rawTargetId || null)
        : (comment.targetId || comment.filmId?._id || comment.filmId || null)),
    // Для targetType: 'review' — популенная рецензия, к которой написан ответ.
    // Для targetType: 'film' — null, сама цель уже в `film`.
    //
    // DECISION: B9/comments-target-privacy — text и status цели здесь не
    // отдаются вовсе (их нет и в select). Для неодобренной цели — нейтральная
    // заглушка { hidden: true, title: null }: факт ответа на рецензию виден,
    // а её заголовок и текст — нет. Правило одинаково для всех зрителей:
    // владелец и админ тоже получают заглушку, потому что статус своей
    // рецензии и её полный текст они читают во вкладке /reviews, а не в
    // чужом/публичном списке комментариев.
    target: isReviewTarget
      ? {
          id: populatedTarget._id,
          title: populatedTarget.title,
          isSpoiler: populatedTarget.isSpoiler === true,
          createdAt: populatedTarget.createdAt
        }
      : (isHiddenReviewTarget ? { hidden: true, title: null } : null),
    parentId: comment.parentId || null,
    likes: comment.likes || [],
    status: comment.status,
    createdAt: comment.createdAt
  };
}

// DECISION: F8 follow-up — вернули сортировку оценок в профиле.
// `sort=new|old|high|low`; неизвестное значение безопасно падает в `new`
// (B9/3A остаётся дефолтом). Для high/low vibe-оценки без combinedScore
// идут после full-оценок: completeness 'full' < 'vibe' лексикографически,
// поэтому сортировка по completeness ascending не смешивает «—» с баллами.
const RATING_SORTS = {
  new:  { createdAt: -1, _id: -1 },
  old:  { createdAt: 1, _id: 1 },
  high: { completeness: 1, combinedScore: -1, createdAt: -1, _id: -1 },
  low:  { completeness: 1, combinedScore: 1, createdAt: -1, _id: -1 }
};

async function listRatings(userId, query, req) {
  const { page, limit, skip } = parsePaging(query);
  const filter = { userId };
  const sortKey = String(query.sort || 'new').toLowerCase();
  const sort = RATING_SORTS[sortKey] || RATING_SORTS.new;

  const [items, total] = await Promise.all([
    Rating.find(filter)
      .populate('filmId', FILM_FIELDS)
      .sort(sort)
      .skip(skip)
      .limit(limit),
    Rating.countDocuments(filter)
  ]);

  return {
    items: items.map(rating => presentRating(rating, req)),
    pagination: paginationMeta({ page, limit, total })
  };
}

async function listReviews(userId, query, statusFilter, req) {
  const { page, limit, skip } = parsePaging(query);
  const filter = { userId, ...statusFilter };

  const [items, total] = await Promise.all([
    Review.find(filter)
      .populate('filmId', FILM_FIELDS)
      .populate('ratingId', REVIEW_RATING_SELECT)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit),
    Review.countDocuments(filter)
  ]);

  return {
    items: items.map(review => presentReview(review, req)),
    pagination: paginationMeta({ page, limit, total })
  };
}

async function listComments(userId, query, statusFilter, req) {
  const { page, limit, skip } = parsePaging(query);
  const filter = { userId, ...statusFilter };

  const [items, total] = await Promise.all([
    Comment.find(filter)
      .populate('filmId', FILM_FIELDS)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit),
    Comment.countDocuments(filter)
  ]);

  // targetId у комментария к рецензии — это Review; у комментария к фильму —
  // Film. Популируем только review-подмножество, чтобы не подменять ObjectId
  // film-комментариев пустым результатом поиска в чужой коллекции.
  //
  // DECISION: B9/comments-target-privacy — populate идёт ТОЛЬКО по approved.
  // Иначе через публичный профиль утекал черновик чужой рецензии (её title и
  // text) после ухода на ре-модерацию, а с новыми targetType эта же утечка
  // размножилась бы на Person/list.
  //
  // Исходные id снимаем ДО populate: `match` несовпавшую цель обнуляет, и
  // восстановить id из документа после этого уже нельзя (см. presentComment).
  const reviewTargetIds = new Map();
  const reviewTargets = [];
  for (const comment of items) {
    if ((comment.targetType || 'film') !== 'review' || !comment.targetId) continue;
    reviewTargetIds.set(String(comment._id), comment.targetId);
    reviewTargets.push(comment);
  }

  if (reviewTargets.length > 0) {
    await Comment.populate(reviewTargets, {
      path: 'targetId',
      match: { status: 'approved' },
      model: 'Review',
      // text не выбираем вовсе: публичная вкладка не должна отдавать до 15 000
      // символов чужой рецензии. title/isSpoiler/createdAt — достаточно для UI.
      select: 'title isSpoiler createdAt'
    });
  }

  return {
    items: items.map(comment =>
      presentComment(comment, req, reviewTargetIds.get(String(comment._id)) || null)),
    pagination: paginationMeta({ page, limit, total })
  };
}

module.exports = {
  presentRating,
  presentReview,
  presentComment,
  listRatings,
  listReviews,
  listComments
};

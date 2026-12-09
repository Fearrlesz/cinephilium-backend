// Общая выборка страницы рецензий фильма.
//
// Зачем отдельный модуль: GET /api/reviews/:filmId и бандл страницы фильма
// (GET /api/films/:id/page) показывают один список с одними правилами
// видимости черновиков. Логика живёт здесь, чтобы бандл не дублировал роут.
const Review = require('../models/Review');
const { withPosterUrl } = require('../utils/poster');
const { REVIEW_RATING_SELECT } = require('../utils/ratingView');
const { toPublicReview } = require('../utils/reviewView');
const { paginationMeta } = require('../utils/paging');
const { resolveViewer } = require('./viewer');

/**
 * Одна страница рецензий фильма.
 *
 * DECISION: один и тот же filter идёт в find и countDocuments. Иначе count
 * считал бы все рецензии фильма, включая чужие pending, и pages обещал бы
 * страницы, которых зритель не увидит.
 *
 * viewer можно передать снаружи: бандл уже разрешил зрителя для комментариев,
 * второй запрос User.findById за тем же флагом isAdmin не нужен.
 */
async function loadFilmReviewPage({ filmId, req, viewer, page, limit, skip }) {
  const { viewerId, isAdmin } = viewer || await resolveViewer(req);

  // Свой черновик автор должен видеть в карточке фильма сразу после отправки,
  // иначе он «исчезает» до модерации. Чужие pending по-прежнему скрыты.
  const visibility = isAdmin
    ? {}
    : viewerId
      ? { $or: [{ status: 'approved' }, { status: 'pending', userId: viewerId }] }
      : { status: 'approved' };

  const filter = { filmId, ...visibility };

  const [reviews, total] = await Promise.all([
    Review.find(filter)
      .populate('userId', 'nickname isAdmin')
      .populate('filmId', 'title poster posterPath')
      .populate('ratingId', REVIEW_RATING_SELECT)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Review.countDocuments(filter)
  ]);

  return {
    reviews: reviews.map(review => ({
      ...toPublicReview(review),
      filmId: withPosterUrl(review.filmId, req)
    })),
    pagination: paginationMeta({ page, limit, total })
  };
}

module.exports = { loadFilmReviewPage };

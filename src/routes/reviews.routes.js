const express = require('express');
const mongoose = require('mongoose');
const { body } = require('express-validator');
const Review  = require('../models/Review');
const Film    = require('../models/Film');
const User    = require('../models/User');
const { authenticate } = require('../middleware/auth');
const { validateObjectId } = require('../middleware/validate');
const { writeLimiter, extractBearer } = require('../middleware/security');
const { verifyAccessToken } = require('../utils/jwt');
const { addPoints } = require('../utils/points');
const { incCounter } = require('../utils/counters');
const { updateAchievements } = require('../utils/helpers');
const { withPosterUrl } = require('../utils/poster');
const { REVIEW_RATING_SELECT } = require('../utils/ratingView');
const { toPublicReview } = require('../utils/reviewView');
const { requireRatingForFilm } = require('../utils/ratingGate');
const { findOwnWatch, setWatchLink } = require('../utils/watchLink');
const { parsePaging, paginationMeta } = require('../utils/paging');

const asyncHandler = require('../utils/asyncHandler');
const { NotFoundError, ValidationError } = require('../utils/errors');
const { checkValidation } = require('../utils/validate');

const router = express.Router();

// POST /api/reviews
// Гейтинг: рецензию пишет только тот, кто прошёл 15 критериев. Vibe даёт право
// комментировать (B3), full — право писать рецензию: это иерархия вклада, а не
// произвол. Гейт стоит до валидации тела и до модерации, как в B3.
//
// DECISION: B4/1A — ratingId из тела игнорируется всегда: сервер берёт _id своей
// оценки. У пары user+film оценка одна (unique), поэтому у корректного клиента
// значение совпало бы, а старый фронт, который его присылает, продолжает работать.
// DECISION: B4/2 — минимум текста остаётся 350 символов: понижение до 10 отклонено
// заказчиком. Максимум 15000 — как было.
// DECISION: B4/3 — планка длины едина для создания и будущего редактирования: она
// живёт в схеме Review, поэтому правка унаследует её без отдельного кода.
// DECISION: B4/4 — фильтра ?spoiler на бэке нет: isSpoiler отдаётся у каждого
// элемента, фильтрует фронт. Параметр можно добавить позже аддитивно.
// DECISION: B4/5 — в админ-очереди isSpoiler ничего не скрывает: модератор обязан
// видеть текст целиком, иначе не сможет оценить. Скрытие — только публичный фронт.
// DECISION: B5/out-of-scope — автоотметка «просмотрено» и добавление фильма в лист
// при наличии оценки в B4 не реализуются: это дневник (B5). В коде такой логики
// сейчас нет, схему Review и этот роут под неё не трогаем.
router.post('/', writeLimiter, [
  body('filmId').isMongoId().withMessage('Некорректный ID фильма'),
  body('title').notEmpty().isLength({ max: 100 }).withMessage('Заголовок не длиннее 100 символов'),
  body('text')
    .notEmpty().withMessage('Текст рецензии обязателен')
    .isLength({ min: 350 }).withMessage('Текст рецензии должен быть не короче 350 символов')
    .isLength({ max: 15000 }).withMessage('Текст рецензии не длиннее 15000 символов'),
  body('isSpoiler').optional().isBoolean().withMessage('isSpoiler должен быть true или false'),
  // B5/2: необязательная ссылка на запись дневника — только явным watchId.
  body('watchId').optional().isMongoId().withMessage('Некорректный watchId')
], authenticate, requireRatingForFilm({
  completeness: 'full',
  code: 'FULL_RATING_REQUIRED_FOR_REVIEW',
  message: 'Рецензия доступна только после полной оценки фильма (15 критериев)',
  attachAs: 'reviewRating'
}), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  try {
    const { filmId, title, text, isSpoiler } = req.body;

    const film = await Film.findById(filmId);
    if (!film) throw new NotFoundError('Фильм не найден');

    const existing = await Review.findOne({ userId: req.userId, filmId });
    if (existing) throw new ValidationError('Вы уже написали рецензию на этот фильм');

    // DECISION: B5/2 — связь с дневником ставится только по явному watchId.
    let watchToLink = null;
    if (req.body.watchId !== undefined && req.body.watchId !== null && req.body.watchId !== '') {
      watchToLink = await findOwnWatch(req.body.watchId, req.userId, filmId);
      if (!watchToLink) {
        throw new ValidationError('Запись дневника не найдена или относится к другому фильму');
      }
    }

    const review = new Review({
      userId: req.userId,
      filmId,
      // DECISION B4/1A: id оценки ставит сервер, из тела он не читается.
      ratingId: req.reviewRating._id,
      title,
      text,
      // Приводим явно: фронт может прислать булево, а строка 'true' из формы
      // не должна стать true случайно.
      isSpoiler: isSpoiler === true || isSpoiler === 'true',
      status: 'pending'
    });
    await review.save();
    await incCounter(req.userId, 'reviews', 1);

    if (watchToLink) {
      await setWatchLink({
        watchId: watchToLink._id,
        userId: req.userId,
        filmId,
        field: 'reviewId',
        targetId: review._id
      });
    }

    const reviewWithUser = await Review.findById(review._id)
      .populate('userId', 'nickname isAdmin')
      .populate('filmId', 'title poster posterPath')
      .populate('ratingId', REVIEW_RATING_SELECT);

    res.json({
      // C-1: белый список полей вместо ...toObject(); ratingId уже урезан.
      ...toPublicReview(reviewWithUser),
      filmId: withPosterUrl(reviewWithUser.filmId, req)
    });
  } catch (error) {
    throw error;
  }
}));

// GET /api/reviews/user
router.get('/user', authenticate, asyncHandler(async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePaging(req.query);

    const [reviews, total] = await Promise.all([
      Review.find({ userId: req.userId })
        .populate('userId', 'nickname isAdmin')
        .populate('filmId', 'title poster posterPath year')
        .populate('ratingId', REVIEW_RATING_SELECT)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Review.countDocuments({ userId: req.userId })
    ]);

    res.json({
      reviews: reviews.map(review => ({
        ...toPublicReview(review),
        filmId: withPosterUrl(review.filmId, req)
      })),
      pagination: paginationMeta({ page, limit, total })
    });
  } catch (error) {
    throw error;
  }
}));

// GET /api/reviews/details/:id
router.get('/details/:id', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  try {
    const review = await Review.findById(req.params.id)
      .populate('userId', 'nickname isAdmin')
      .populate('filmId', 'title poster posterPath description director actors genres year')
      .populate('ratingId', REVIEW_RATING_SELECT);

    if (!review) throw new NotFoundError('Рецензия не найдена');

    // Черновик и отклонённая рецензия не должны утекать по прямому id.
    let isAdmin = false;
    let viewerId = null;
    const token = extractBearer(req);
    if (token) {
      try {
        const decoded = verifyAccessToken(token);
        viewerId = decoded.userId;
        const viewer = await User.findById(decoded.userId);
        isAdmin = viewer?.isAdmin || false;
      } catch { /* игнор */ }
    }
    const isAuthor = Boolean(viewerId) && String(review.userId?._id) === String(viewerId);
    if (review.status !== 'approved' && !isAdmin && !isAuthor) {
      throw new NotFoundError('Рецензия не найдена');
    }

    res.json({
      ...toPublicReview(review),
      filmId: withPosterUrl(review.filmId, req)
    });
  } catch (error) {
    throw error;
  }
}));

// GET /api/reviews/:filmId
router.get('/:filmId', validateObjectId('filmId'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  try {
    let isAdmin = false;
    let viewerId = null;
    const token = extractBearer(req);
    if (token) {
      try {
        const decoded = verifyAccessToken(token);
        viewerId = decoded.userId;
        const user = await User.findById(viewerId).select('isAdmin');
        isAdmin = user?.isAdmin || false;
      } catch { /* игнор */ }
    }

    // Свой черновик автор должен видеть в карточке фильма сразу после отправки,
    // иначе он «исчезает» до модерации. Чужие pending по-прежнему скрыты.
    const visibility = isAdmin
      ? {}
      : viewerId
        ? { $or: [{ status: 'approved' }, { status: 'pending', userId: viewerId }] }
        : { status: 'approved' };

    const { page, limit, skip } = parsePaging(req.query);

    // DECISION: один и тот же filter идёт в find и countDocuments. Иначе
    // count считал бы все рецензии фильма, включая чужие pending, и pages
    // обещал бы страницы, которых зритель не увидит.
    const filter = { filmId: req.params.filmId, ...visibility };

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

    res.json({
      reviews: reviews.map(review => ({
        ...toPublicReview(review),
        filmId: withPosterUrl(review.filmId, req)
      })),
      pagination: paginationMeta({ page, limit, total })
    });
  } catch (error) {
    throw error;
  }
}));

// POST /api/reviews/:id/like
// DECISION: статус проверяется в том же атомарном запросе, что и добавление в
// likes. Раньше findById отдавал черновик, и лайк на pending/rejected проходил:
// это и накручивало баллы, и работало оракулом существования рецензии по ObjectId.
router.post('/:id/like', writeLimiter, validateObjectId('id'), authenticate, asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const liker = new mongoose.Types.ObjectId(String(req.userId));

  // DECISION: C-3/like — условие `status: 'approved'` и атомарный $addToSet в
  // одном findOneAndUpdate: два параллельных лайка не задвоят автора в массиве,
  // а лайк на неопубликованную рецензию не пройдёт. Очки и счётчики двигаются
  // только после успешного обновления документа.
  const updated = await Review.findOneAndUpdate(
    {
      _id: req.params.id,
      status: 'approved',
      userId: { $ne: liker },
      likes: { $ne: liker }
    },
    { $addToSet: { likes: liker } },
    // Mongoose 9: `new: true` устарел, но смысл тот же — вернуть документ после $addToSet.
    { returnDocument: 'after' }
  );

  if (!updated) {
    // Запрос ниже читает только approved, поэтому pending/rejected неотличимы
    // от несуществующей рецензии (404) — статус наружу не утекает.
    const approved = await Review.findOne({
      _id: req.params.id,
      status: 'approved'
    }).select('userId likes');

    if (!approved) throw new NotFoundError('Рецензия не найдена');
    if (approved.userId.equals(liker)) {
      throw new ValidationError('Нельзя лайкать себя');
    }
    if (approved.likes.some(id => id.equals(liker))) {
      // Повторный лайк идемпотентен, как POST /api/films/:id/like: баллы
      // повторно не начисляются, потому что addPoints здесь не вызывается.
      return res.json({ liked: true, likes: approved.likes.length });
    }
    // Недостижимо: все причины неуспеха выше разобраны явно.
    throw new NotFoundError('Рецензия не найдена');
  }

  const points = req.isAdmin ? 20 : 5;
  const awarded = await addPoints(updated.userId, liker, 'like', points, updated._id);

  if (awarded) {
    await incCounter(updated.userId, 'likesReceived', 1);
    await updateAchievements(updated.userId);
  }

  res.json({ liked: true, likes: updated.likes.length });
}));

module.exports = router;

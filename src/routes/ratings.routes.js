const express  = require('express');
const mongoose = require('mongoose');
const Rating  = require('../models/Rating');
const Film    = require('../models/Film');
const User    = require('../models/User');
const Event   = require('../models/Event');
const Watch   = require('../models/Watch');
const { authenticate } = require('../middleware/auth');
const { validateObjectId } = require('../middleware/validate');
const { writeLimiter, ratingLimiter } = require('../middleware/security');
const {
  BLOCK_CRITERIA,
  GENRE_PRESETS,
  DEFAULT_WEIGHTS_ARRAY,
  TECHNICAL_WEIGHT,
  VIBE_WEIGHT,
  roundTenth,
  calculateTechnicalScore,
  weightsArrayToObject,
  weightsObjectToArray
} = require('../config/scoring');
const { addPoints, removePointsByAction } = require('../utils/points');
const { incCounter } = require('../utils/counters');
const { withPosterUrl } = require('../utils/poster');
const { toPublicRating } = require('../utils/ratingView');
const { createEvent, updateAchievements } = require('../utils/helpers');
const { findOwnWatch, setWatchLink } = require('../utils/watchLink');
const { invalidateRecommendationCaches } = require('../services/recommendations/cache');

const asyncHandler = require('../utils/asyncHandler');
const { NotFoundError, ValidationError, AppError } = require('../utils/errors');
const { checkValidation } = require('../utils/validate');

const router = express.Router();

// vibe-оценок можно создать не больше 50 за скользящие 24 часа.
const VIBE_DAILY_LIMIT = 50;
const VIBE_WINDOW_MS = 24 * 60 * 60 * 1000;
const FULL_PAYLOAD_FIELDS = ['scores', 'genrePreset', 'blockWeights', 'textReview'];

function hasFullPayload(body = {}) {
  return FULL_PAYLOAD_FIELDS.some(field => body[field] !== undefined);
}

/**
 * Сброс кэшей рекомендаций после записи оценки.
 *
 * DECISION: инвалидация висит на `finish`, а не на коде обработчика. Ответ уже
 * отправлен, поэтому (а) сбой инвалидации физически не может превратить
 * успешное сохранение в 500, (б) клиент не ждёт пересчёта. filmId на POST есть
 * в теле, на DELETE в URL стоит id оценки — обработчик кладёт его в res.locals.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Function} next
 */
function attachRecommendationInvalidation(req, res, next) {
  res.once('finish', () => {
    if (res.statusCode >= 400) return;
    const filmId = res.locals?.ratingFilmId || (req.body && req.body.filmId);
    if (!filmId) return;
    try {
      invalidateRecommendationCaches({ userId: String(req.userId || ''), filmId: String(filmId) });
    } catch (error) {
      console.warn(`[recs] инвалидация после оценки не удалась: ${error.message}`);
    }
  });
  next();
}

/**
 * Апсерт оценки с защитой от гонки на уникальном индексе {userId, filmId}.
 *
 * DECISION: C-3/upsert — два параллельных upsert'а одного ключа дают E11000.
 * Вместо 500 повторяем тот же апдейт без upsert: документ уже создан соседним
 * запросом, и мы просто обновляем его. `includeResultMetadata` нужен, чтобы
 * отличить вставку от обновления и не начислить баллы дважды.
 */
async function upsertRating(filter, update, options = {}) {
  try {
    return await Rating.findOneAndUpdate(filter, update, { upsert: true, ...options });
  } catch (error) {
    if (error && error.code === 11000) {
      return Rating.findOneAndUpdate(filter, update, { ...options, upsert: false });
    }
    throw error;
  }
}

/**
 * Атомарно занимает слот vibe-оценки в скользящем окне пользователя.
 * Одна pipeline-операция: отфильтровать старые отметки, проверить размер,
 * добавить новую. Mongo сериализует обновления одного документа, поэтому
 * два параллельных запроса не смогут оба пройти при 49/50.
 */
async function consumeVibeSlot(userId) {
  const now = new Date();
  const since = new Date(now.getTime() - VIBE_WINDOW_MS);

  const raw = await User.collection.findOneAndUpdate(
    { _id: new mongoose.Types.ObjectId(String(userId)) },
    [
      {
        $set: {
          vibeWindow: {
            $filter: {
              input: { $ifNull: ['$vibeWindow', []] },
              as: 'at',
              cond: { $gte: ['$$at', since] }
            }
          }
        }
      },
      {
        $set: {
          vibeAccepted: { $lt: [{ $size: '$vibeWindow' }, VIBE_DAILY_LIMIT] }
        }
      },
      {
        $set: {
          vibeWindow: {
            $cond: [
              '$vibeAccepted',
              { $concatArrays: ['$vibeWindow', [now]] },
              '$vibeWindow'
            ]
          }
        }
      }
    ],
    {
      returnDocument: 'after',
      projection: { vibeWindow: 1, vibeAccepted: 1 }
    }
  );

  const quota = raw?.value ?? raw;
  if (!quota || quota.vibeAccepted !== true) {
    const oldest = quota?.vibeWindow?.[0];
    const retryAt = oldest
      ? new Date(new Date(oldest).getTime() + VIBE_WINDOW_MS)
      : new Date(now.getTime() + VIBE_WINDOW_MS);
    return { accepted: false, retryAt };
  }
  return { accepted: true };
}

// POST /api/ratings
router.post('/', attachRecommendationInvalidation, writeLimiter, ratingLimiter, authenticate, asyncHandler(async (req, res, next) => {
  try {
    const body = req.body || {};
    const { filmId, vibe } = body;

    if (!filmId || !mongoose.Types.ObjectId.isValid(filmId)) {
      throw new ValidationError('Некорректный filmId');
    }

    const film = await Film.findById(filmId);
    if (!film) throw new NotFoundError('Фильм не найден');

    const existing = await Rating.findOne({ userId: req.userId, filmId });
    const trustWeight = typeof req.user?.trustWeight === 'number' ? req.user.trustWeight : 1;

    // DECISION: B5/2 — связь с дневником ставится только по явному watchId.
    // Автопривязки нет: при нескольких просмотрах непонятно, к какому приклеивать.
    let watchToLink = null;
    if (body.watchId !== undefined && body.watchId !== null && body.watchId !== '') {
      if (!mongoose.Types.ObjectId.isValid(String(body.watchId))) {
        throw new ValidationError('Некорректный watchId');
      }
      watchToLink = await findOwnWatch(body.watchId, req.userId, filmId);
      if (!watchToLink) {
        throw new ValidationError('Запись дневника не найдена или относится к другому фильму');
      }
    }

    const linkWatch = async ratingId => {
      if (!watchToLink) return;
      await setWatchLink({
        watchId: watchToLink._id,
        userId: req.userId,
        filmId,
        field: 'ratingId',
        targetId: ratingId
      });
    };

    // ── Лайт: только vibe. Любое полное поле переводит запрос в полную ветку.
    if (!hasFullPayload(body)) {
      if (!Number.isFinite(vibe) || vibe < 1 || vibe > 10) {
        throw new ValidationError('vibe должен быть от 1 до 10');
      }

      if (existing && (existing.completeness || 'full') === 'full') {
        // DECISION: 1A — full-оценка не упрощается: ни через API, ни в обход.
        throw new AppError(
          'ALREADY_FULL_RATING',
          'Полная оценка уже стоит — упростить её нельзя',
          400
        );
      }

      // Повторный vibe — просто правка вайба, без новых баллов и счётчика.
      if (existing) {
        const updated = await Rating.findOneAndUpdate(
          { _id: existing._id },
          { $set: { vibe, ip: req.ip || '' } },
          { new: true, runValidators: true }
        );
        await linkWatch(updated._id);
        // C-1: никакого ...toObject() — только белый список полей.
        const presented = toPublicRating(updated);
        presented.scores = null;
        presented.blockWeights = null;
        presented.genrePreset = null;
        return res.status(201).json({
          rating: presented,
          technicalScore: 0,
          combinedScore: 0,
          vibe,
          finalScore: 0,
          completeness: 'vibe'
        });
      }

      const slot = await consumeVibeSlot(req.userId);
      if (!slot.accepted) {
        throw new AppError(
          'VIBE_LIMIT_REACHED',
          'Слишком много vibe-оценок за сутки',
          429,
          {
            limit: VIBE_DAILY_LIMIT,
            window: '24h',
            retryAt: slot.retryAt.toISOString()
          }
        );
      }

      // DECISION: C-3/transition — «создал ли оценку я» доказывает сам апсерт
      // (lastErrorObject.updatedExisting), а не предварительное чтение: при
      // гонке pre-read врёт, и оба запроса начисляли баллы и счётчик.
      // `completeness: { $ne: 'full' }` не даёт параллельной полной оценке
      // молча превратиться в vibe и потерять 15 критериев.
      const write = await upsertRating(
        { userId: req.userId, filmId, completeness: { $ne: 'full' } },
        {
          $set: {
            completeness: 'vibe',
            vibe,
            technicalScore: 0,
            combinedScore: 0,
            textReview: '',
            weight: trustWeight,
            ip: req.ip || '',
            vibeCreatedAt: new Date()
          },
          $unset: { scores: 1, blockWeights: 1, genrePreset: 1 }
        },
        { new: true, runValidators: true, setDefaultsOnInsert: true, includeResultMetadata: true }
      );

      const rating = write && write.value;
      if (!rating) {
        // Пока занимали слот, соседний запрос поставил полную оценку.
        throw new AppError(
          'ALREADY_FULL_RATING',
          'Полная оценка уже стоит — упростить её нельзя',
          400
        );
      }

      if (write.lastErrorObject?.updatedExisting === false) {
        const awarded = await addPoints(req.userId, req.userId, 'rating', 2, rating._id);
        if (awarded) {
          await incCounter(req.userId, 'vibes', 1);
          await createEvent('vibe', {
            userId: req.userId,
            nickname: req.user?.nickname || 'Пользователь',
            film: film.title,
            filmId: film._id,
            contentId: rating._id,
            metadata: { vibe, completeness: 'vibe' }
          });
        }
      }
      // Иначе оценку создал параллельный запрос — он же начислил баллы, счётчик
      // и событие. Свой слот не возвращаем: лимит — грубая защита, и лишний
      // «сгоревший» слот дешевле рассинхрона счётчиков.
      // updateAchievements на vibe не вызывается — только на полной оценке.

      await linkWatch(rating._id);

      const presented = toPublicRating(rating);
      presented.scores = null;
      presented.blockWeights = null;
      presented.genrePreset = null;
      return res.status(201).json({
        rating: presented,
        technicalScore: 0,
        combinedScore: 0,
        vibe,
        finalScore: 0,
        completeness: 'vibe'
      });
    }

    // ── Полная оценка: 15 критериев + vibe.
    const { scores, genrePreset, blockWeights, textReview } = body;

    if (!scores || typeof scores !== 'object') {
      throw new ValidationError('scores обязателен и должен быть объектом');
    }

    for (const [block, crits] of Object.entries(BLOCK_CRITERIA)) {
      if (!scores[block] || typeof scores[block] !== 'object') {
        throw new ValidationError(`Блок ${block} отсутствует или некорректен`);
      }
      for (const crit of crits) {
        const val = scores[block][crit];
        if (!Number.isFinite(val) || val < 1 || val > 10) {
          throw new ValidationError(`Некорректное значение ${block}.${crit} (нужно 1–10)`);
        }
      }
    }

    // DECISION: 3A — на апгрейде vibe можно изменить; если поле не пришло,
    // остаётся вайб из лайт-оценки.
    let effectiveVibe = vibe;
    if (effectiveVibe === undefined && existing && Number.isFinite(existing.vibe)) {
      effectiveVibe = existing.vibe;
    }
    if (!Number.isFinite(effectiveVibe) || effectiveVibe < 1 || effectiveVibe > 10) {
      throw new ValidationError('vibe должен быть от 1 до 10');
    }

    if (textReview !== undefined && textReview !== null) {
      if (typeof textReview !== 'string') {
        throw new ValidationError('textReview должен быть строкой');
      }
      if (textReview.length > 2000) {
        throw new ValidationError('textReview не длиннее 2000 символов');
      }
    }

    let weightsArray;

    if (genrePreset && GENRE_PRESETS[genrePreset] && genrePreset !== 'hybrid') {
      weightsArray = GENRE_PRESETS[genrePreset];
    } else if (Array.isArray(blockWeights) && blockWeights.length === 5) {
      const allValid = blockWeights.every(w => Number.isFinite(w) && w >= 0 && w <= 100);
      const sum = blockWeights.reduce((a, b) => a + b, 0);
      if (!allValid || sum !== 100) {
        throw new ValidationError('Сумма весов блоков должна быть строго 100');
      }
      weightsArray = blockWeights;
    } else if (blockWeights && typeof blockWeights === 'object') {
      const arr = weightsObjectToArray(blockWeights);
      const allValid = arr.every(w => Number.isFinite(w) && w >= 0 && w <= 100);
      const sum = arr.reduce((a, b) => a + b, 0);
      if (!allValid || sum !== 100) {
        throw new ValidationError('Сумма весов блоков должна быть строго 100');
      }
      weightsArray = arr;
    } else {
      weightsArray = DEFAULT_WEIGHTS_ARRAY;
    }

    const weights = weightsArrayToObject(weightsArray);

    let technicalScore;
    try {
      technicalScore = calculateTechnicalScore(scores, weights);
    } catch (e) {
      throw new ValidationError(e.message);
    }

    const combinedScore = roundTenth(technicalScore * TECHNICAL_WEIGHT + effectiveVibe * VIBE_WEIGHT);
    const weight = existing && typeof existing.weight === 'number'
      ? existing.weight
      : trustWeight;
    // Первая полная оценка (новая или апгрейд vibe→full) получает текущий
    // момент. Правка уже полной оценки не переносит её в другой год.
    const fullRatedAt = existing && (existing.completeness || 'full') === 'full'
      ? (existing.fullRatedAt || existing.createdAt || new Date())
      : new Date();

    const fullUpdate = {
      $set: {
        completeness: 'full',
        genrePreset: genrePreset || null,
        blockWeights: weights,
        scores,
        vibe: effectiveVibe,
        technicalScore,
        combinedScore,
        fullRatedAt,
        textReview: textReview || '',
        // Анти-накрутка: вес существующей записи не пересчитываем,
        // иначе помеченная оценка могла бы «ожиреть» при апдейте.
        weight,
        ip: req.ip || ''
      }
    };

    // DECISION: C-3/transition — переход состояния доказывает фильтр, а не
    // предварительное чтение. Апгрейд vibe → full ловится отдельным фильтром
    // по completeness, поэтому +8 достаётся ровно одному из параллельных
    // запросов; вставку новой оценки отмечает lastErrorObject.updatedExisting.
    const upgrade = await Rating.findOneAndUpdate(
      { userId: req.userId, filmId, completeness: 'vibe' },
      fullUpdate,
      { new: true, runValidators: true }
    );

    let rating = upgrade;
    let inserted = false;

    if (!upgrade) {
      const write = await upsertRating(
        { userId: req.userId, filmId },
        fullUpdate,
        { new: true, runValidators: true, setDefaultsOnInsert: true, includeResultMetadata: true }
      );
      rating = write.value;
      inserted = write.lastErrorObject?.updatedExisting === false;
    }

    if (!rating) {
      throw new AppError('RATING_WRITE_FAILED', 'Не удалось сохранить оценку', 500);
    }

    if (inserted) {
      const points = req.isAdmin ? 20 : 10;
      // Награда — единственный «переключатель» перехода: только тот, кто
      // вставил Action, двигает счётчик, ленту и достижения.
      const awarded = await addPoints(req.userId, req.userId, 'rating', points, rating._id);

      if (awarded) {
        await incCounter(req.userId, 'ratings', 1);

        await createEvent('rating', {
          userId: req.userId,
          nickname: req.user?.nickname || 'Пользователь',
          film: film.title,
          filmId: film._id,
          score: rating.combinedScore,
          contentId: rating._id,
          metadata: {
            technicalScore: rating.technicalScore,
            combinedScore:  rating.combinedScore,
            vibe:           rating.vibe
          }
        });

        await updateAchievements(req.userId);
      }
    } else if (upgrade) {
      // Апгрейд: доплачиваем до 10 (2 уже было за vibe) и пересчитываем достижения.
      // +8 — ровно по спецификации P1; админский множитель остаётся только
      // у новой полной оценки (старый фронт), апгрейд его не получает.
      const awarded = await addPoints(req.userId, req.userId, 'rating_upgrade', 8, rating._id);

      if (awarded) {
        await incCounter(req.userId, 'ratings', 1);
        // Достижения считаем до снятия vibe со счётчика, иначе «Первое впечатление»
        // никогда не выдастся тем, кто сразу апгрейдится.
        await updateAchievements(req.userId);
        await incCounter(req.userId, 'vibes', -1);

        await createEvent('rating', {
          userId: req.userId,
          nickname: req.user?.nickname || 'Пользователь',
          film: film.title,
          filmId: film._id,
          score: rating.combinedScore,
          contentId: rating._id,
          metadata: {
            technicalScore: rating.technicalScore,
            combinedScore:  rating.combinedScore,
            vibe:           rating.vibe,
            upgradedFrom:   'vibe'
          }
        });
      }
    }

    await linkWatch(rating._id);

    res.status(201).json({
      // C-1: полная оценка тоже отдаётся белым списком, а не документом.
      rating: toPublicRating(rating),
      technicalScore,
      combinedScore,
      vibe: effectiveVibe,
      finalScore: combinedScore,
      completeness: 'full'
    });
  } catch (err) {
    throw err;
  }
}));

// DELETE /api/ratings/:id — отмена vibe-оценки.
// DECISION: F10/1A — отменять можно только vibe: full-оценка не удаляется,
// иначе пользователь теряет 15 критериев и текст одним кликом. Отмена
// возвращает счётчик vibe, снимает 2 балла, удаляет событие ленты и отвязывает
// запись дневника; комментарии и рецензии не трогаем — это отдельные сущности.
router.delete('/:id', attachRecommendationInvalidation, writeLimiter, authenticate, validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const rating = await Rating.findOne({ _id: req.params.id, userId: req.userId });

  if (!rating) {
    throw new NotFoundError('Оценка не найдена');
  }

  // В URL — id оценки, а рекомендациям нужен id фильма. Инвалидатор читает
  // именно res.locals.ratingFilmId.
  res.locals.ratingFilmId = String(rating.filmId);

  if ((rating.completeness || 'full') !== 'vibe') {
    throw new AppError(
      'FULL_RATING_CANNOT_BE_CANCELLED',
      'Полную оценку нельзя отменить',
      400
    );
  }

  await Watch.updateMany(
    { userId: req.userId, filmId: rating.filmId, ratingId: rating._id },
    { $set: { ratingId: null } }
  );
  await Event.deleteMany({
    userId: req.userId,
    type: 'vibe',
    contentId: rating._id
  });
  await Rating.deleteOne({ _id: rating._id });
  await incCounter(req.userId, 'vibes', -1);
  await removePointsByAction(req.userId, req.userId, rating._id, 'rating');

  res.json({ deleted: true, filmId: rating.filmId });
}));

// GET /api/ratings/user
router.get('/user', authenticate, asyncHandler(async (req, res, next) => {
  try {
    const ratings = await Rating.find({ userId: req.userId })
      .populate('filmId')
      .sort({ createdAt: -1 });

    res.json(ratings.map(rating => {
      const presented = toPublicRating(rating);
      presented.filmId = withPosterUrl(rating.filmId, req);
      return presented;
    }));
  } catch (error) {
    throw error;
  }
}));

// GET /api/ratings/:id/details
router.get('/:id/details', validateObjectId('id'), asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  try {
    const rating = await Rating.findById(req.params.id)
      .populate('userId', 'nickname isAdmin')
      .populate('filmId', 'title poster posterPath');

    if (!rating) throw new NotFoundError('Оценка не найдена');

    // Роут публичный, поэтому отдаём только белый список: ip/weight/likes
    // и служебные поля наружу не уходят даже под видом «деталей оценки».
    const presented = toPublicRating(rating);
    presented.filmId = withPosterUrl(rating.filmId, req);
    res.json(presented);
  } catch (error) {
    throw error;
  }
}));

module.exports = router;

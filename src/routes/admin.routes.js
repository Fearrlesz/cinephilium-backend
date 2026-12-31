const express = require('express');
const crypto = require('node:crypto');
const { body } = require('express-validator');
const mongoose = require('mongoose');
const User    = require('../models/User');
const Invite  = require('../models/Invite');
const Comment = require('../models/Comment');
const Review  = require('../models/Review');
const YearReview = require('../models/YearReview');
const Event   = require('../models/Event');
const { authenticate, isAdmin } = require('../middleware/auth');
const { adminSecretLimiter, writeLimiter } = require('../middleware/security');
const { addPoints, removePointsByAction } = require('../utils/points');
const { incCounter } = require('../utils/counters');
const { createEvent, updateAchievements } = require('../utils/helpers');
const { createNotification } = require('../utils/notifications');
const { generateInviteCode, hashToken, generateResetToken } = require('../utils/tokens');
const { normalizeTelegram, isValidTelegram } = require('../utils/telegram');
const ContactRequest = require('../models/ContactRequest');
const Film = require('../models/Film');
const { previewImport } = require('../services/listImport');
const { ENRICHABLE_FIELDS } = require('../services/tmdb/filmPayload');
const { PASSWORD_RESET_TTL_MIN, INVITE_TTL_DAYS } = require('../config/env');
const { parsePaging, paginationMeta } = require('../utils/paging');

const asyncHandler = require('../utils/asyncHandler');
const { NotFoundError, ForbiddenError, AppError, ValidationError } = require('../utils/errors');
const { checkValidation } = require('../utils/validate');

const router = express.Router();

/**
 * Уведомление автору после одобрения комментария.
 *
 * DECISION: B-SOCIAL/hook-comment-approve — комментарии создаются в pending,
 * поэтому уведомлять при POST /comments нельзя: получатель увидел бы ссылку на
 * невидимый текст. Событие происходит ровно на переходе в approved; повторное
 * «одобрить» (before = null) уведомление не создаёт.
 */
async function notifyCommentApproved(comment) {
  const actorId = comment.userId?._id || comment.userId;
  if (!actorId) return;

  const filmId = comment.filmId?._id || comment.filmId || null;

  if (comment.parentId) {
    const parent = await Comment.findById(comment.parentId).select('userId');
    if (!parent) return;
    await createNotification({
      userId: parent.userId,
      actorId,
      type: 'reply',
      filmId,
      targetType: 'comment',
      targetId: comment.parentId
    });
    return;
  }

  if ((comment.targetType || 'film') === 'review' && comment.targetId) {
    const review = await Review.findById(comment.targetId).select('userId');
    if (!review) return;
    await createNotification({
      userId: review.userId,
      actorId,
      type: 'comment',
      filmId,
      targetType: 'review',
      targetId: review._id
    });
  }
}

// POST /api/admin/lists/import — предпросмотр импорта CSV от имени ownerUserId.
//
// DECISION: админский роут — тонкая обёртка над общим сервисом. Он нужен,
// чтобы админ мог создать новый список для пользователя (ownerUserId), не
// входя в его аккаунт. Для существующего списка достаточно /api/lists/import/
// preview: админ и так проходит assertCanEditList. Применение и отмена — те же
// /api/lists/import/:id/apply и DELETE.
router.post('/lists/import', writeLimiter, authenticate, isAdmin, asyncHandler(async (req, res) => {
  const result = await previewImport({
    viewer: { viewerId: req.userId, isAdmin: true },
    body: req.body || {}
  });
  res.status(200).json(result);
}));

// POST /api/admin/make — активация админа через секретный ключ
// DECISION: секрет сравнивается timingSafeEqual по sha256-хешам: длины строк
// могут отличаться, а timingSafeEqual требует одинаковой длины буферов.
// Хеширование уравнивает длину и не даёт тайминговой утечки по префиксу.
router.post('/make', adminSecretLimiter, [
  body('secretKey').notEmpty().withMessage('Введите секретный ключ')
], authenticate, asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  try {
    const { secretKey } = req.body;
    const adminSecret = process.env.ADMIN_SECRET_KEY;

    if (!adminSecret) {
      throw new AppError('ADMIN_SECRET_NOT_CONFIGURED', 'Секретный ключ не настроен', 500);
    }

    const providedHash = crypto.createHash('sha256').update(String(secretKey)).digest();
    const expectedHash = crypto.createHash('sha256').update(String(adminSecret)).digest();

    if (!crypto.timingSafeEqual(providedHash, expectedHash)) {
      throw new ForbiddenError('Неверный секретный ключ');
    }

    const user = await User.findById(req.userId);
    if (!user) throw new NotFoundError('Пользователь не найден');

    if (user.isAdmin) {
      return res.json({ message: 'Вы уже являетесь администратором', isAdmin: true });
    }

    user.isAdmin = true;
    await user.save();

    await addPoints(req.userId, req.userId, 'admin_bonus', 100, user._id);
    await updateAchievements(req.userId);

    const updatedUser = await User.findById(req.userId).select('totalPoints');
    res.json({
      message: 'Поздравляю! Вы теперь администратор!',
      isAdmin: true,
      totalPoints: updatedUser.totalPoints
    });
  } catch (error) {
    throw error;
  }
}));

// ─── МОДЕРАЦИЯ ───────────────────────────────────────────

// GET /api/admin/pending/comments
// B8: в ответе есть targetType/targetId — у комментария к рецензии filmId тоже
// заполнен (сервер берёт его из рецензии), поэтому заголовок фильма остаётся
// в контексте, а модератор видит, к какому слою относится комментарий.
router.get('/pending/comments', authenticate, isAdmin, asyncHandler(async (req, res, next) => {
  // DECISION: очередь модерации тоже листается — pending может накопиться,
  // и отдавать всё разом дорого. Лимит 20 (максимум 100) как у остальных списков.
  const { page, limit, skip } = parsePaging(req.query);

  const [comments, total] = await Promise.all([
    Comment.find({ status: 'pending' })
      .populate('userId', 'nickname')
      .populate('filmId', 'title')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Comment.countDocuments({ status: 'pending' })
  ]);

  res.json({ comments, pagination: paginationMeta({ page, limit, total }) });
}));

// GET /api/admin/pending/reviews
// DECISION: B4/5 — рецензия со isSpoiler здесь отдаётся полным текстом: модератор
// обязан прочитать её целиком, иначе не сможет принять решение. Скрытие спойлера —
// только публичный фронт.
router.get('/pending/reviews', authenticate, isAdmin, asyncHandler(async (req, res, next) => {
  // DECISION: тот же пагинированный контракт, что и у pending/comments;
  // сортировка createdAt:-1 — модератор видит новые заявки первыми,
  // хвост очереди доступен через page.
  const { page, limit, skip } = parsePaging(req.query);

  const [reviews, total] = await Promise.all([
    Review.find({ status: 'pending' })
      .populate('userId', 'nickname')
      .populate('filmId', 'title year')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit),
    Review.countDocuments({ status: 'pending' })
  ]);

  res.json({ reviews, pagination: paginationMeta({ page, limit, total }) });
}));

// PUT /api/admin/comments/:id/approve
router.put('/comments/:id/approve', authenticate, isAdmin, asyncHandler(async (req, res, next) => {
  try {
    // DECISION: C-3/transition — переход статуса доказывает сам атомарный
    // фильтр: только один из параллельных approve получит документ в статусе
    // «до перехода», остальные увидят null и ничего не начислят.
    const before = await Comment.findOneAndUpdate(
      { _id: req.params.id, status: { $ne: 'approved' } },
      { $set: { status: 'approved' } },
      { new: false }
    ).select('status userId');

    if (!before) {
      const exists = await Comment.exists({ _id: req.params.id });
      if (!exists) throw new NotFoundError('Комментарий не найден');
    }

    const comment = await Comment.findById(req.params.id)
      .populate('userId', 'nickname isAdmin')
      .populate('filmId', 'title');

    // Награда начисляется только при переходе в approved, иначе повторное
    // нажатие «одобрить» бесконечно фармит баллы и события. Переход уже
    // доказан фильтром, осталось не начислить дважды сам Action.
    if (before) {
      const authorIsAdmin = comment.userId?.isAdmin || false;
      await notifyCommentApproved(comment);
      const authorPoints = authorIsAdmin ? 10 : 2;

      const awarded = await addPoints(comment.userId._id, comment.userId._id, 'comment', authorPoints, comment._id);

      if (awarded) {
        await incCounter(comment.userId._id, 'commentsApproved', 1);

        // DECISION: B8/7B — событие в ленту только для комментариев к ФИЛЬМУ.
        // Комментарий к рецензии — ответ автору в треде, а не активность для всех:
        // лента не должна забиваться тредами под рецензиями (тот же принцип, что
        // B7/event для лайков). Новый тип события тоже не заводим.
        if ((comment.targetType || 'film') === 'film') {
          await createEvent('comment', {
            userId: comment.userId._id,
            nickname: comment.userId.nickname,
            film: comment.filmId.title,
            filmId: comment.filmId._id,
            contentId: comment._id
          });
        }

        await updateAchievements(comment.userId._id);
      }
    }

    res.json(comment);
  } catch (error) {
    throw error;
  }
}));

// PUT /api/admin/comments/:id/reject
router.put('/comments/:id/reject', authenticate, isAdmin, asyncHandler(async (req, res, next) => {
  try {
    const before = await Comment.findOneAndUpdate(
      { _id: req.params.id, status: { $ne: 'rejected' } },
      { $set: { status: 'rejected' } },
      { new: false }
    ).select('status userId');

    if (!before) {
      const exists = await Comment.exists({ _id: req.params.id });
      if (!exists) throw new NotFoundError('Комментарий не найден');
    }

    const comment = await Comment.findById(req.params.id).populate('userId', 'nickname');

    // DECISION: C-3/reject — отклонение отменяет награду за одобрение (баллы,
    // счётчик, событие). Иначе «одобрил → отклонил → одобрил» фармило баллы
    // бесконечно. removePointsByAction удаляет Action атомарно, поэтому два
    // параллельных reject спишут баллы ровно один раз.
    if (before && before.status === 'approved') {
      const removed = await removePointsByAction(before.userId, before.userId, before._id, 'comment');

      if (removed) {
        await incCounter(before.userId, 'commentsApproved', -1);
        await Event.deleteMany({ userId: before.userId, type: 'comment', contentId: before._id });
      }
    }

    res.json(comment);
  } catch (error) {
    throw error;
  }
}));

// PATCH /api/admin/reviews/:id — правка текста/заголовка и флаг спойлера.
// Нужно модератору, чтобы исправить мат/опечатки или пометить спойлер, не
// отклоняя рецензию. Статус и автор не меняются; лимиты длины — как в схеме
// Review (350..15000 и заголовок до 100), чтобы правка не сохранила документ,
// который потом не пройдёт валидацию Mongoose.
router.patch('/reviews/:id', authenticate, isAdmin, asyncHandler(async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new AppError('REVIEW_NOT_FOUND', 'Рецензия не найдена', 404);
  }

  const body = req.body || {};
  const updates = {};

  if (body.title !== undefined) {
    if (typeof body.title !== 'string') {
      throw new ValidationError('Заголовок должен быть строкой');
    }
    const title = body.title.trim();
    if (!title || title.length > 100) {
      throw new ValidationError('Заголовок должен быть от 1 до 100 символов');
    }
    updates.title = title;
  }

  if (body.text !== undefined) {
    if (typeof body.text !== 'string') {
      throw new ValidationError('Текст рецензии должен быть строкой');
    }
    const text = body.text.trim();
    if (text.length < 350 || text.length > 15000) {
      throw new ValidationError('Текст рецензии должен быть от 350 до 15000 символов');
    }
    updates.text = text;
  }

  if (body.isSpoiler !== undefined) {
    if (typeof body.isSpoiler === 'boolean') {
      updates.isSpoiler = body.isSpoiler;
    } else if (body.isSpoiler === 'true' || body.isSpoiler === 'false') {
      updates.isSpoiler = body.isSpoiler === 'true';
    } else {
      throw new ValidationError('isSpoiler должен быть true или false');
    }
  }

  if (Object.keys(updates).length === 0) {
    throw new ValidationError('Укажите, что изменить: title, text или isSpoiler');
  }

  updates.updatedAt = new Date();

  const review = await Review.findByIdAndUpdate(
    req.params.id,
    { $set: updates },
    { returnDocument: 'after', runValidators: true }
  )
    .populate('userId', 'nickname isAdmin')
    .populate('filmId', 'title year');

  if (!review) {
    throw new AppError('REVIEW_NOT_FOUND', 'Рецензия не найдена', 404);
  }

  console.info('[admin] review edited', {
    reviewId: String(review._id),
    fields: Object.keys(updates).filter(key => key !== 'updatedAt'),
    by: String(req.userId)
  });

  res.json(review);
}));

// PUT /api/admin/reviews/:id/approve
router.put('/reviews/:id/approve', authenticate, isAdmin, asyncHandler(async (req, res, next) => {
  try {
    const before = await Review.findOneAndUpdate(
      { _id: req.params.id, status: { $ne: 'approved' } },
      { $set: { status: 'approved', rejectionReason: '', updatedAt: new Date() } },
      { new: false }
    ).select('status userId');

    if (!before) {
      const exists = await Review.exists({ _id: req.params.id });
      if (!exists) throw new NotFoundError('Рецензия не найдена');
    }

    const review = await Review.findById(req.params.id)
      .populate('userId', 'nickname isAdmin')
      .populate('filmId', 'title');

    if (before) {
      const authorIsAdmin = review.userId?.isAdmin || false;
      const authorPoints = authorIsAdmin ? 50 : 30;

      // DECISION: B-SOCIAL/hook-moderation — actorId не заполняется: уведомление
      // системное, личность модератора не раскрывается. Событие привязано к
      // рецензии и фильму, status лежит в payload.
      await createNotification({
        userId: review.userId._id,
        actorId: null,
        type: 'moderation',
        filmId: review.filmId?._id || null,
        targetType: 'review',
        targetId: review._id,
        payload: { status: 'approved' }
      });

      const awarded = await addPoints(review.userId._id, review.userId._id, 'review', authorPoints, review._id);

      if (awarded) {
        await incCounter(review.userId._id, 'reviewsApproved', 1);

        await createEvent('review', {
          userId: review.userId._id,
          nickname: review.userId.nickname,
          film: review.filmId.title,
          filmId: review.filmId._id,
          contentId: review._id
        });
        await updateAchievements(review.userId._id);
      }
    }

    res.json(review);
  } catch (error) {
    throw error;
  }
}));

// PUT /api/admin/reviews/:id/reject
// Тело: { reason? } — необязательная причина отклонения (до 500 символов).
// Она сохраняется в Review.rejectionReason, уходит автору в уведомлении
// payload.reason и показывается в его профиле рядом со статусом.
router.put('/reviews/:id/reject', authenticate, isAdmin, asyncHandler(async (req, res, next) => {
  const rawReason = req.body?.reason ?? req.body?.rejectionReason;
  let reason = '';
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== 'string') {
      throw new ValidationError('Причина отклонения должна быть строкой');
    }
    reason = rawReason.trim();
    if (reason.length > 500) {
      throw new ValidationError('Причина отклонения не длиннее 500 символов');
    }
  }

  // DECISION: B-SOCIAL/hook-reject — уведомляем до перехода статуса, потому
  // что отклонение чаще всего идёт из pending и не попадает в ветку
  // «было approved». Повторный reject уже отклонённой рецензии ничего не шлёт.
  const rejecting = await Review.findById(req.params.id).select('status userId filmId');
  if (rejecting && rejecting.status !== 'rejected') {
    await createNotification({
      userId: rejecting.userId,
      actorId: null,
      type: 'moderation',
      filmId: rejecting.filmId,
      targetType: 'review',
      targetId: rejecting._id,
      payload: { status: 'rejected', reason }
    });
  }
  try {
    const before = await Review.findOneAndUpdate(
      { _id: req.params.id, status: { $ne: 'rejected' } },
      { $set: { status: 'rejected', rejectionReason: reason, updatedAt: new Date() } },
      { new: false }
    ).select('status userId');

    if (!before) {
      const exists = await Review.exists({ _id: req.params.id });
      if (!exists) throw new NotFoundError('Рецензия не найдена');
    }

    const review = await Review.findById(req.params.id)
      .populate('userId', 'nickname')
      .populate('filmId', 'title year');

    if (before && before.status === 'approved') {
      const removed = await removePointsByAction(before.userId, before.userId, before._id, 'review');

      if (removed) {
        await incCounter(before.userId, 'reviewsApproved', -1);
        await Event.deleteMany({ userId: before.userId, type: 'review', contentId: before._id });
      }
    }

    res.json(review);
  } catch (error) {
    throw error;
  }
}));

// ─── ИНВАЙТЫ ─────────────────────────────────────────────
// Почта не используется: доступ выдаётся одноразовым кодом вручную.

function inviteStatus(invite, now) {
  if (invite.revokedAt) return 'revoked';
  if (invite.usedAt) return 'used';
  if (invite.expiresAt && invite.expiresAt <= now) return 'expired';
  return 'active';
}

// GET /api/admin/invites — список без самих кодов (в базе только хеши).
router.get('/invites', authenticate, isAdmin, asyncHandler(async (req, res) => {
  const now = new Date();
  const invites = await Invite.find({})
    .sort({ createdAt: -1 })
    .limit(200)
    .populate('usedBy', 'nickname')
    .lean();

  res.json(invites.map(invite => ({
    id: invite._id,
    prefix: invite.codePrefix,
    note: invite.note,
    status: inviteStatus(invite, now),
    usedBy: invite.usedBy?.nickname || null,
    usedAt: invite.usedAt,
    expiresAt: invite.expiresAt,
    createdAt: invite.createdAt
  })));
}));

// POST /api/admin/invites — выдать новые коды.
// Сами коды возвращаются один раз: в базе хранится только SHA-256.
router.post('/invites', authenticate, isAdmin, [
  body('quantity').optional().isInt({ min: 1, max: 50 }).withMessage('Можно выдать от 1 до 50 кодов'),
  body('note').optional({ nullable: true }).isLength({ max: 200 }).withMessage('Заметка не длиннее 200 символов'),
  body('expiresInDays').optional({ nullable: true }).isInt({ min: 1, max: 365 })
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;

  const quantity = Number(req.body.quantity || 1);
  const note = String(req.body.note || '').trim();
  const days = Number(req.body.expiresInDays || INVITE_TTL_DAYS || 0);
  const expiresAt = days > 0 ? new Date(Date.now() + days * 24 * 60 * 60 * 1000) : null;

  const codes = [];
  const docs = [];
  for (let i = 0; i < quantity; i += 1) {
    const code = generateInviteCode();
    codes.push(code);
    docs.push({
      codeHash: hashToken(code.replace('-', '')),
      codePrefix: code.slice(0, 4),
      note,
      createdBy: req.userId,
      expiresAt
    });
  }

  await Invite.insertMany(docs);
  res.status(201).json({
    invites: codes.map(code => ({ code, note, expiresAt })),
    message: 'Коды показываются один раз — сохраните их сейчас'
  });
}));

// DELETE /api/admin/invites/:id — отозвать ещё не использованный код.
router.delete('/invites/:id', authenticate, isAdmin, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new NotFoundError('Инвайт не найден');

  const invite = await Invite.findById(req.params.id);
  if (!invite) throw new NotFoundError('Инвайт не найден');
  if (invite.usedAt) throw new AppError('INVITE_USED', 'Код уже использован — отозвать нельзя', 409);
  if (invite.revokedAt) return res.json({ message: 'Код уже отозван' });

  invite.revokedAt = new Date();
  await invite.save();
  res.json({ message: 'Код отозван' });
}));

// ─── ЗАЯВКИ С САЙТА ─────────────────────────────────────
// Человек оставляет заявку на странице «Связь с админами», админ выдаёт код вручную.

// GET /api/admin/contact-requests?status=new — очередь заявок.
router.get('/contact-requests', authenticate, isAdmin, asyncHandler(async (req, res) => {
  const allowed = ['new', 'approved', 'rejected'];
  const status = allowed.includes(req.query.status) ? req.query.status : 'new';

  const requests = await ContactRequest.find({ status })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  res.json(requests.map(request => ({
    id: request._id,
    nickname: request.nickname,
    contact: request.contact,
    message: request.message,
    status: request.status,
    createdAt: request.createdAt,
    reviewedAt: request.reviewedAt
  })));
}));

// POST /api/admin/contact-requests/:id/approve — выдать инвайт по заявке.
// Код возвращается один раз: админ копирует его и отправляет по контакту из заявки.
router.post('/contact-requests/:id/approve', authenticate, isAdmin, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new NotFoundError('Заявка не найдена');

  const request = await ContactRequest.findById(req.params.id);
  if (!request) throw new NotFoundError('Заявка не найдена');
  if (request.status !== 'new') throw new AppError('REQUEST_ALREADY_REVIEWED', 'Заявка уже обработана', 409);

  const code = generateInviteCode();
  const expiresAt = INVITE_TTL_DAYS > 0 ? new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000) : null;
  const invite = await Invite.create({
    codeHash: hashToken(code.replace('-', '')),
    codePrefix: code.slice(0, 4),
    note: `заявка: ${request.nickname}`,
    createdBy: req.userId,
    expiresAt
  });

  request.status = 'approved';
  request.inviteId = invite._id;
  request.reviewedBy = req.userId;
  request.reviewedAt = new Date();
  await request.save();

  res.json({
    code,
    nickname: request.nickname,
    contact: request.contact,
    expiresAt,
    message: 'Код показывается один раз — отправь его по контакту из заявки'
  });
}));

// POST /api/admin/contact-requests/:id/reject — отклонить заявку.
router.post('/contact-requests/:id/reject', authenticate, isAdmin, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new NotFoundError('Заявка не найдена');

  const request = await ContactRequest.findById(req.params.id);
  if (!request) throw new NotFoundError('Заявка не найдена');
  if (request.status !== 'new') throw new AppError('REQUEST_ALREADY_REVIEWED', 'Заявка уже обработана', 409);

  request.status = 'rejected';
  request.reviewedBy = req.userId;
  request.reviewedAt = new Date();
  await request.save();

  res.json({ id: request._id, status: request.status });
}));

// ─── ФИЛЬМЫ: РУЧНОЕ ПЕРЕОПРЕДЕЛЕНИЕ ПОЛЕЙ ────────────────
// DECISION: P3.5 — писатель для Film.manualFields. Без него метка ставилась
// только прямой записью в БД, а после переноса manualFields в
// SERVICE_SCHEMA_FIELDS (B-FILM/3) пропало и чтение: админ не видел, что
// заморожено. Оба эндпоинта — админские; в публичный контракт фильма
// manualFields не возвращается.

// Белый список замороженных полей — подмножество ENRICHABLE_FIELDS из
// src/services/tmdb/filmPayload.js. credits/studios/media сюда сознательно НЕ
// входят: заморозка credits означала бы, что новые актёры/студии из TMDB не
// приедут никогда, а чинится такое переимпортом, а не ручной правкой.
const MANUAL_FIELD_WHITELIST = Object.freeze([
  'title',
  'year',
  'description',
  'genres',
  'posterPath',
  'director',
  'actors',
  'trailer'
]);

// Проверка на загрузке, а не в рантайме: если из ENRICHABLE_FIELDS уберут поле,
// заморозка станет бессмысленной, и приложение должно упасть сразу, а не
// молча разрешать метку, которую buildEnrichment никогда не увидит.
for (const field of MANUAL_FIELD_WHITELIST) {
  if (!ENRICHABLE_FIELDS.includes(field)) {
    throw new Error(`MANUAL_FIELD_WHITELIST: поле "${field}" отсутствует в ENRICHABLE_FIELDS`);
  }
}

function parseManualFields(raw) {
  if (!Array.isArray(raw)) {
    throw new ValidationError('manualFields должен быть массивом строк');
  }

  for (const field of raw) {
    if (typeof field !== 'string' || !MANUAL_FIELD_WHITELIST.includes(field)) {
      throw new ValidationError(
        `Поле "${field}" нельзя заморозить. Разрешены: ${MANUAL_FIELD_WHITELIST.join(', ')}`
      );
    }
  }

  // Дубль в списке ничего не меняет: Set убирает его до записи в Mongo.
  return [...new Set(raw)];
}

// GET /api/admin/films/:id/fields — какие поля заморожены от переимпорта.
router.get('/films/:id/fields', authenticate, isAdmin, asyncHandler(async (req, res) => {
  // Код FILM_NOT_FOUND, а не общий NOT_FOUND: админский UI должен отличать
  // «фильма нет» от «нет прав»/«нет такого роута» по коду, а не по тексту.
  if (!mongoose.isValidObjectId(req.params.id)) throw new AppError('FILM_NOT_FOUND', 'Фильм не найден', 404);

  const film = await Film.findById(req.params.id).select('title manualFields').lean();
  if (!film) throw new AppError('FILM_NOT_FOUND', 'Фильм не найден', 404);

  res.json({ id: film._id, title: film.title, manualFields: film.manualFields || [] });
}));

// PATCH /api/admin/films/:id/fields — заменить список заморозок целиком.
// DECISION: $set без чтения-изменения-сохранения. Список — единственное поле,
// конфликтующих правок тут нет: последний PATCH и есть намерение админа,
// OPTIMISTIC_CONCURRENCY не нужен.
// DECISION: отдельной модели аудита в проекте нет, а PrivacyChangeLog про
// приватность, а не про контент. Поэтому пишем console.info и фиксируем это
// здесь: журнал осознанно минимальный, а не забытый.
router.patch('/films/:id/fields', authenticate, isAdmin, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new AppError('FILM_NOT_FOUND', 'Фильм не найден', 404);

  const manualFields = parseManualFields(req.body?.manualFields);

  const film = await Film.findByIdAndUpdate(
    req.params.id,
    { $set: { manualFields } },
    { new: true, projection: 'title manualFields' }
  ).lean();

  if (!film) throw new AppError('FILM_NOT_FOUND', 'Фильм не найден', 404);

  console.info('[admin] manualFields', {
    filmId: String(film._id),
    fields: film.manualFields,
    by: String(req.userId)
  });

  res.json({ id: film._id, manualFields: film.manualFields });
}));

// ─── ПОЛЬЗОВАТЕЛИ И СБРОС ПАРОЛЯ ─────────────────────────

// GET /api/admin/users?query= — поиск по никнейму, чтобы найти кому выдать ссылку.
router.get('/users', authenticate, isAdmin, asyncHandler(async (req, res) => {
  const query = String(req.query.query || '').trim();
  const filter = query
    ? { nickname: { $regex: query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }
    : {};

  const users = await User.find(filter)
    .sort({ registeredAt: -1 })
    .limit(20)
    .select('nickname isAdmin email telegram registeredAt flagged')
    .lean();

  res.json(users.map(user => ({
    id: user._id,
    nickname: user.nickname,
    isAdmin: user.isAdmin,
    telegram: user.telegram || '',
    hasEmail: Boolean(user.email),
    flagged: Boolean(user.flagged),
    registeredAt: user.registeredAt
  })));
}));

// POST /api/admin/users/:id/telegram — задать телеграм пользователя.
// Именно он показывается на странице «Связь с админами».
router.post('/users/:id/telegram', authenticate, isAdmin, [
  body('telegram').optional({ nullable: true }).isString()
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;
  if (!mongoose.isValidObjectId(req.params.id)) throw new NotFoundError('Пользователь не найден');

  const handle = normalizeTelegram(req.body.telegram);
  if (handle && !isValidTelegram(handle)) {
    throw new AppError('INVALID_TELEGRAM', 'Телеграм должен быть вида @nickname (3–32 символа)', 400);
  }

  const user = await User.findById(req.params.id);
  if (!user) throw new NotFoundError('Пользователь не найден');

  user.telegram = handle;
  await user.save();

  res.json({ id: user._id, nickname: user.nickname, telegram: user.telegram });
}));

// POST /api/admin/users/:id/admin — выдать или снять права администратора.
// Действует только админ; снять права с самого себя нельзя, как и оставить сайт без админов.
router.post('/users/:id/admin', authenticate, isAdmin, [
  body('isAdmin').optional().isBoolean().withMessage('isAdmin должен быть true или false')
], asyncHandler(async (req, res, next) => {
  if (checkValidation(req, next)) return;
  if (!mongoose.isValidObjectId(req.params.id)) throw new NotFoundError('Пользователь не найден');

  const target = await User.findById(req.params.id);
  if (!target) throw new NotFoundError('Пользователь не найден');

  const makeAdmin = req.body.isAdmin !== false;

  if (!makeAdmin) {
    if (String(target._id) === String(req.userId)) {
      throw new AppError('CANNOT_DEMOTE_SELF', 'Нельзя снять права с самого себя', 400);
    }
    const admins = await User.countDocuments({ isAdmin: true });
    if (admins <= 1) {
      throw new AppError('LAST_ADMIN', 'Это последний администратор — снять права нельзя', 400);
    }
  }

  if (target.isAdmin !== makeAdmin) {
    target.isAdmin = makeAdmin;
    await target.save();
  }

  res.json({ id: target._id, nickname: target.nickname, isAdmin: target.isAdmin });
}));

// POST /api/admin/users/:id/reset-link — одноразовая ссылка сброса пароля.
// Админ копирует её и передаёт пользователю любым способом: почта не участвует.
router.post('/users/:id/reset-link', authenticate, isAdmin, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new NotFoundError('Пользователь не найден');

  const user = await User.findById(req.params.id);
  if (!user) throw new NotFoundError('Пользователь не найден');

  const token = generateResetToken();
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MIN * 60 * 1000);
  user.passwordReset = {
    tokenHash: hashToken(token),
    expiresAt,
    sentAt: new Date(),
    usedAt: null,
    issuedBy: req.userId
  };
  await user.save();

  const clientUrl = (process.env.CLIENT_URL || process.env.CORS_ORIGIN || 'http://localhost:3000').replace(/\/$/, '');
  res.json({
    nickname: user.nickname,
    url: `${clientUrl}/reset-password?token=${encodeURIComponent(token)}`,
    expiresAt,
    message: `Ссылка действует ${PASSWORD_RESET_TTL_MIN} минут и срабатывает один раз`
  });
}));

// ===== МОДЕРАЦИЯ ПИСЕМ «ИТОГОВ ГОДА» =====
// Письмо «После титров» — UGC: до одобрения публичная страница и OG-картинка
// показывают только слово года и цифры, без текста. Одобрение/отклонение
// двигает noteUpdatedAt, чтобы у мессенджеров сменился URL OG-картинки.

router.get('/pending/year-reviews', authenticate, isAdmin, asyncHandler(async (req, res) => {
  const { page, limit, skip } = parsePaging(req.query);
  const [reviews, total] = await Promise.all([
    YearReview.find({ noteStatus: 'pending' })
      .populate('userId', 'nickname')
      .sort({ noteUpdatedAt: -1, updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    YearReview.countDocuments({ noteStatus: 'pending' })
  ]);
  res.json({ reviews, pagination: paginationMeta({ page, limit, total }) });
}));

router.put('/year-reviews/:id/approve', authenticate, isAdmin, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new NotFoundError('Итоги года не найдены');
  }
  const updated = await YearReview.findByIdAndUpdate(
    req.params.id,
    { $set: { noteStatus: 'approved', rejectionReason: '', noteUpdatedAt: new Date() } },
    { new: true }
  ).lean();
  if (!updated) throw new NotFoundError('Итоги года не найдены');
  res.json({ id: String(updated._id), noteStatus: updated.noteStatus });
}));

router.put('/year-reviews/:id/reject', authenticate, isAdmin, asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    throw new NotFoundError('Итоги года не найдены');
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  const updated = await YearReview.findByIdAndUpdate(
    req.params.id,
    { $set: { noteStatus: 'rejected', rejectionReason: reason, noteUpdatedAt: new Date() } },
    { new: true }
  ).lean();
  if (!updated) throw new NotFoundError('Итоги года не найдены');
  res.json({ id: String(updated._id), noteStatus: updated.noteStatus, rejectionReason: updated.rejectionReason });
}));

module.exports = router;

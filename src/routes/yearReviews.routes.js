'use strict';

const express = require('express');
const mongoose = require('mongoose');
const YearReview = require('../models/YearReview');
const User = require('../models/User');
const { authenticate, optionalAuthenticate } = require('../middleware/auth');
const { writeLimiter } = require('../middleware/security');
const asyncHandler = require('../utils/asyncHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/errors');
const { canViewProfile } = require('../utils/privacy');
const {
  REQUIRED_FULL_RATINGS,
  buildSnapshot,
  decorateSnapshot
} = require('../services/yearReview/build');
const {
  DEFAULT_WORD,
  normalizeWord,
  normalizeNote,
  normalizeQuote
} = require('../services/yearReview/text');

const router = express.Router();
const OBJECT_ID = /^[a-f0-9]{24}$/i;

function setNoStore(res) {
  res.set('Cache-Control', 'private, no-store');
}

function parseYear(raw) {
  const year = Number(raw);
  if (!Number.isInteger(year) || year < 1900 || year > 2200) {
    throw new ValidationError('Некорректный год');
  }
  return year;
}

function assertObjectId(id, message = 'Итоги года не найдены') {
  if (!OBJECT_ID.test(String(id || ''))) throw new NotFoundError(message);
}

function requestOrigin(req) {
  const host = typeof req.get === 'function' ? req.get('host') : '';
  if (!host) return '';
  return `${req.protocol || 'http'}://${host}`;
}

function clientUrl() {
  return String(process.env.CLIENT_URL || process.env.CORS_ORIGIN || '')
    .replace(/\/+$/, '');
}

function versionToken(doc) {
  const date = doc.noteUpdatedAt || doc.snapshotBuiltAt || doc.publishedAt || doc.updatedAt;
  const stamp = date ? new Date(date).getTime() : 0;
  return `${Number.isFinite(stamp) ? stamp.toString(36) : '0'}`;
}

function shareInfo(doc, req) {
  const origin = requestOrigin(req);
  const base = clientUrl();
  const version = versionToken(doc);
  return {
    url: base ? `${base}/year-review/${doc._id}` : `/year-review/${doc._id}`,
    publicApiUrl: origin ? `${origin}/api/year-reviews/public/id/${doc._id}` : `/api/year-reviews/public/id/${doc._id}`,
    ogImageUrl: origin
      ? `${origin}/api/og/year-review/${doc._id}.png?v=${version}`
      : `/api/og/year-review/${doc._id}.png?v=${version}`,
    version
  };
}

async function upsertDraftSnapshot(userId, year, snapshot) {
  const now = new Date();
  const update = {
    $set: {
      snapshot,
      snapshotBuiltAt: now
    },
    $setOnInsert: {
      userId,
      year
    }
  };
  try {
    return await YearReview.findOneAndUpdate(
      { userId, year },
      update,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    if (error?.code === 11000) {
      return YearReview.findOneAndUpdate(
        { userId, year },
        { $set: update.$set },
        { new: true }
      );
    }
    throw error;
  }
}

async function ensureEditableDocument(userId, year) {
  const existing = await YearReview.findOne({ userId, year });
  if (existing) return existing;

  const snapshot = await buildSnapshot({ userId, year });
  if (!snapshot.eligible) {
    throw new AppError(
      'YEAR_REVIEW_NOT_ELIGIBLE',
      `Итоги года доступны после ${REQUIRED_FULL_RATINGS} полных оценок за год`,
      400,
      {
        threshold: REQUIRED_FULL_RATINGS,
        fullRatingsCount: snapshot.fullRatingsCount
      }
    );
  }
  return upsertDraftSnapshot(userId, year, snapshot);
}

function publicNoteFields(doc, { privileged = false } = {}) {
  const approved = doc.noteStatus === 'approved';
  const visible = approved || privileged || doc.noteStatus === 'none';
  return {
    noteVisible: visible,
    noteApproved: approved,
    note: visible ? (doc.note || '') : null,
    noteQuote: visible ? (doc.noteQuote || '') : null
  };
}

// Общее завершающее обращение к пользователям: одобренное письмо любого
// администратора (сейчас это основатель проекта). Показываем его в конце
// каждого отчёта — и личного, и публичного — независимо от публикации самого
// админского итога. Текст уже прошёл модерацию (noteStatus: approved).
async function loadClosingAddress() {
  const admins = await User.find({ isAdmin: true })
    .select('_id nickname')
    .lean();
  if (admins.length === 0) return null;

  const byId = new Map(admins.map(admin => [String(admin._id), admin]));
  const doc = await YearReview.findOne({
    userId: { $in: admins.map(admin => admin._id) },
    noteStatus: 'approved',
    note: { $type: 'string', $ne: '' }
  })
    .sort({ noteUpdatedAt: -1, updatedAt: -1 })
    .lean();
  if (!doc || typeof doc.note !== 'string' || doc.note.trim() === '') return null;

  const author = byId.get(String(doc.userId)) || {};
  return {
    year: doc.year,
    word: doc.word || DEFAULT_WORD,
    note: doc.note,
    noteQuote: doc.noteQuote || '',
    author: {
      id: String(doc.userId),
      nickname: author.nickname || 'Cinephilium'
    }
  };
}

function ownerResponse(doc, snapshot, req, closing) {
  return {
    id: String(doc._id),
    year: doc.year,
    eligible: true,
    draft: !doc.publishedAt,
    published: Boolean(doc.publishedAt),
    publishedAt: doc.publishedAt || null,
    word: doc.word || DEFAULT_WORD,
    note: doc.note || '',
    noteQuote: doc.noteQuote || '',
    noteStatus: doc.noteStatus || 'none',
    rejectionReason: doc.rejectionReason || '',
    noteUpdatedAt: doc.noteUpdatedAt || null,
    snapshot,
    closing: closing || null,
    share: doc.publishedAt ? shareInfo(doc, req) : null
  };
}

async function ownerView(doc, req) {
  const [snapshot, closing] = await Promise.all([
    decorateSnapshot(doc.snapshot, { userId: doc.userId }),
    loadClosingAddress()
  ]);
  return ownerResponse(doc, snapshot, req, closing);
}

async function publicView(doc, targetUser, req) {
  if (!doc.publishedAt) throw new NotFoundError('Итоги года не найдены');

  const viewer = req.userId
    ? { userId: req.userId, isAdmin: Boolean(req.isAdmin) }
    : null;
  if (!canViewProfile(viewer, targetUser)) {
    throw new NotFoundError('Итоги года не найдены');
  }

  const isOwner = Boolean(req.userId && String(req.userId) === String(doc.userId));
  const privileged = isOwner || Boolean(req.isAdmin);
  const [snapshot, closing] = await Promise.all([
    decorateSnapshot(doc.snapshot, { userId: doc.userId }),
    loadClosingAddress()
  ]);

  return {
    id: String(doc._id),
    year: doc.year,
    publishedAt: doc.publishedAt,
    author: {
      id: String(targetUser._id),
      nickname: targetUser.nickname,
      avatar: targetUser.avatar || ''
    },
    word: doc.word || DEFAULT_WORD,
    ...publicNoteFields(doc, { privileged }),
    snapshot,
    closing: closing || null,
    share: shareInfo(doc, req)
  };
}

// ===== ПУБЛИЧНЫЕ ССЫЛКИ =====

// GET /api/year-reviews/public/id/:id
// Важно: id-маршрут объявлен раньше /public/:userId/:year, иначе слово «id»
// попадёт в параметр userId, а id документа — в параметр года.
router.get('/public/id/:id', optionalAuthenticate, asyncHandler(async (req, res) => {
  assertObjectId(req.params.id);

  const doc = await YearReview.findById(req.params.id).lean();
  if (!doc || !doc.publishedAt) throw new NotFoundError('Итоги года не найдены');

  const targetUser = await User.findById(doc.userId)
    .select('_id nickname avatar privacy')
    .lean();
  if (!targetUser) throw new NotFoundError('Итоги года не найдены');

  const view = await publicView(doc, targetUser, req);
  setNoStore(res);
  res.json(view);
}));

// GET /api/year-reviews/public/:userId/:year
router.get('/public/:userId/:year', optionalAuthenticate, asyncHandler(async (req, res) => {
  const year = parseYear(req.params.year);
  assertObjectId(req.params.userId);
  const userId = new mongoose.Types.ObjectId(req.params.userId);

  const [doc, targetUser] = await Promise.all([
    YearReview.findOne({ userId, year }).lean(),
    User.findById(userId).select('_id nickname avatar privacy').lean()
  ]);
  if (!targetUser) throw new NotFoundError('Итоги года не найдены');
  if (!doc) throw new NotFoundError('Итоги года не найдены');

  const view = await publicView(doc, targetUser, req);
  setNoStore(res);
  res.json(view);
}));

// ===== ЛИЧНЫЕ ЭНДПОИНТЫ =====

// GET /api/year-reviews/:year — черновик (пересчитывается) или замороженная публикация
router.get('/:year', authenticate, asyncHandler(async (req, res) => {
  const year = parseYear(req.params.year);
  const userId = req.userId;

  let doc = await YearReview.findOne({ userId, year });

  if (doc?.publishedAt) {
    const view = await ownerView(doc, req);
    setNoStore(res);
    return res.json(view);
  }

  const snapshot = await buildSnapshot({ userId, year });
  if (!snapshot.eligible) {
    setNoStore(res);
    return res.json({
      id: doc ? String(doc._id) : null,
      year,
      eligible: false,
      draft: true,
      published: false,
      threshold: snapshot.threshold,
      fullRatingsCount: snapshot.fullRatingsCount,
      required: REQUIRED_FULL_RATINGS
    });
  }

  doc = await upsertDraftSnapshot(userId, year, snapshot);
  const view = await ownerView(doc, req);
  setNoStore(res);
  res.json(view);
}));

// PATCH /api/year-reviews/:year — слово года, письмо и цитата.
// Снимок при этом не пересчитывается: даже после публикации правка текста не
// должна менять цифры и категории, которые человек уже показал друзьям.
router.patch('/:year', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  const year = parseYear(req.params.year);
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const hasWord = Object.prototype.hasOwnProperty.call(body, 'word');
  const hasNote = Object.prototype.hasOwnProperty.call(body, 'note');
  const hasQuote = Object.prototype.hasOwnProperty.call(body, 'noteQuote');

  if (!hasWord && !hasNote && !hasQuote) {
    throw new ValidationError('Нужно передать word, note или noteQuote');
  }

  const nextWord = hasWord ? normalizeWord(body.word) : null;
  const nextNote = hasNote ? normalizeNote(body.note) : null;
  const nextQuote = hasQuote ? normalizeQuote(body.noteQuote) : null;

  const doc = await ensureEditableDocument(req.userId, year);

  const changes = {};
  let textChanged = false;

  if (hasWord && nextWord !== (doc.word || '')) {
    changes.word = nextWord;
    textChanged = true;
  }
  const noteChanged = hasNote && nextNote !== (doc.note || '');
  const quoteChanged = hasQuote && nextQuote !== (doc.noteQuote || '');
  if (noteChanged) changes.note = nextNote;
  if (quoteChanged) changes.noteQuote = nextQuote;
  if (noteChanged || quoteChanged) textChanged = true;

  if (noteChanged || quoteChanged) {
    const finalNote = noteChanged ? nextNote : (doc.note || '');
    const finalQuote = quoteChanged ? nextQuote : (doc.noteQuote || '');
    if (finalNote || finalQuote) {
      changes.noteStatus = 'pending';
      changes.rejectionReason = '';
    } else {
      changes.noteStatus = 'none';
      changes.rejectionReason = '';
    }
  }

  if (textChanged) {
    changes.noteUpdatedAt = new Date();
  }

  let updated = doc;
  if (Object.keys(changes).length > 0) {
    updated = await YearReview.findByIdAndUpdate(
      doc._id,
      { $set: changes },
      { new: true, runValidators: true }
    );
  }

  const snapshot = await decorateSnapshot(updated.snapshot, { userId: updated.userId });
  setNoStore(res);
  res.json(ownerResponse(updated, snapshot, req));
}));

// POST /api/year-reviews/:year/publish — явная публикация и фиксация снимка.
router.post('/:year/publish', writeLimiter, authenticate, asyncHandler(async (req, res) => {
  const year = parseYear(req.params.year);
  const userId = req.userId;

  const existing = await YearReview.findOne({ userId, year });
  if (existing?.publishedAt) {
    const view = await ownerView(existing, req);
    setNoStore(res);
    return res.json(view);
  }

  const snapshot = await buildSnapshot({ userId, year });
  if (!snapshot.eligible) {
    throw new AppError(
      'YEAR_REVIEW_NOT_ELIGIBLE',
      `Итоги года доступны после ${REQUIRED_FULL_RATINGS} полных оценок за год`,
      400,
      {
        threshold: REQUIRED_FULL_RATINGS,
        fullRatingsCount: snapshot.fullRatingsCount
      }
    );
  }

  const now = new Date();
  let doc;
  try {
    doc = await YearReview.findOneAndUpdate(
      { userId, year, publishedAt: null },
      {
        $set: {
          snapshot,
          snapshotBuiltAt: now,
          publishedAt: now
        },
        $setOnInsert: { userId, year }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    if (error?.code === 11000) {
      doc = await YearReview.findOne({ userId, year });
    } else {
      throw error;
    }
  }

  if (!doc) {
    // Гонка с параллельной публикацией: возвращаем уже замороженный снимок.
    doc = await YearReview.findOne({ userId, year });
  }
  if (!doc) throw new AppError('YEAR_REVIEW_PUBLISH_FAILED', 'Не удалось опубликовать итоги года', 500);

  const view = await ownerView(doc, req);
  setNoStore(res);
  res.json(view);
}));

module.exports = router;

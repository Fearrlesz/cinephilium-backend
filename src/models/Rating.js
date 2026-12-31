const mongoose = require('mongoose');
const { BLOCK_CRITERIA } = require('../config/scoring');
const {
  recomputeFilmStatsFor,
  recomputeFilmStatsBulk,
  SKIP_FILM_STATS_HOOKS
} = require('../utils/filmStats');

const ratingSchema = new mongoose.Schema({
  userId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  filmId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Film', required: true },
  // vibe — первое впечатление; full — 15 критериев + vibe.
  // DECISION: 1A — даунгрейда нет, full-запись не упрощается.
  completeness: { type: String, enum: ['vibe', 'full'], default: 'full' },
  genrePreset:  { type: String, default: null },
  blockWeights: {
    scenario:   Number,
    characters: Number,
    visual:     Number,
    sound:      Number,
    style:      Number
  },
  // Для vibe-оценки scores нет, поэтому required снимается: полноту
  // гарантирует pre-validate ниже и валидация в роуте.
  scores: {
    scenario: {
      plot:     { type: Number, min: 1, max: 10 },
      ideas:    { type: Number, min: 1, max: 10 },
      dialogue: { type: Number, min: 1, max: 10 }
    },
    characters: {
      depth:         { type: Number, min: 1, max: 10 },
      chemistry:     { type: Number, min: 1, max: 10 },
      functionality: { type: Number, min: 1, max: 10 }
    },
    visual: {
      composition:    { type: Number, min: 1, max: 10 },
      cinematography: { type: Number, min: 1, max: 10 },
      pacing:         { type: Number, min: 1, max: 10 },
      tone:           { type: Number, min: 1, max: 10 }
    },
    sound: {
      music:     { type: Number, min: 1, max: 10 },
      design:    { type: Number, min: 1, max: 10 },
      narrative: { type: Number, min: 1, max: 10 }
    },
    style: {
      originality: { type: Number, min: 1, max: 10 },
      boldness:    { type: Number, min: 1, max: 10 }
    }
  },
  vibe:           { type: Number, min: 1, max: 10, required: true },
  // DECISION: 2A — 0 означает «не вычислено», валидные баллы начинаются с 10.
  technicalScore: { type: Number, min: 0, max: 100 },
  combinedScore:  { type: Number, min: 0, max: 100 },
  textReview:     { type: String, maxlength: 2000, default: '' },
  likes:          [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  // Анти-накрутка: вес голоса и IP, с которого ставилась оценка.
  // weight намеренно остаётся selectable: полная оценка сохраняет вес
  // существующей записи (ratings.routes.js), а гейты ищут weight: 0.
  weight:         { type: Number, default: 1, min: 0, max: 1 },
  // DECISION C-1: IP — персональные данные, наружу не отдаётся никогда.
  // select: false — страховка второго уровня: даже `...toObject()` в новом
  // роуте не вынесет его наружу. Читать явно: `.select('+ip')` в аудите.
  ip:             { type: String, default: '', select: false },
  // Когда именно поставлена vibe-оценка. Нужно для дневного капа и не
  // сбрасывается при апгрейде: создание vibe уже израсходовало слот.
  vibeCreatedAt:  { type: Date, default: null, select: false },
  // DECISION: «Итоги года» привязывают полную оценку к календарному году по
  // моменту, когда она стала полной. Не createdAt: vibe мог быть поставлен в
  // декабре, а апгрейд до полной — уже в январе. При повторном сохранении
  // полной оценки дата не переписывается. Для старых записей бэкфилл — 014.
  fullRatedAt:    { type: Date, default: null }
}, { timestamps: true });

ratingSchema.pre('save', function setFullRatedAt() {
  if ((this.completeness || 'full') === 'full' && !this.fullRatedAt) {
    this.fullRatedAt = this.isNew ? new Date() : (this.createdAt || new Date());
  }
});

ratingSchema.pre('validate', function ensureFullScores() {
  if (this.completeness !== 'full') return;
  for (const [block, criteria] of Object.entries(BLOCK_CRITERIA)) {
    for (const criterion of criteria) {
      const value = this.scores?.[block]?.[criterion];
      if (!Number.isFinite(value) || value < 1 || value > 10) {
        throw new Error(`Полная оценка требует ${block}.${criterion} (1–10)`);
      }
    }
  }
});

// DECISION: C1/hooks — любая запись оценки обновляет денормализованную
// статистику фильма. Хуки висят на модели, а не на роуте: оценку пишут ещё
// апгрейд vibe→full, админские/анти-накрутка-скрипты и тесты, и каждый такой
// путь иначе оставлял бы stats устаревшими.
//
// Ошибки пересчёта не валят запись оценки: stats чинится reconcile-скриптом,
// а потеря сохранённой оценки — нет.
ratingSchema.post('save', function refreshFilmStats(doc) {
  return recomputeFilmStatsFor([doc.filmId]);
});

// findOneAndUpdate с includeResultMetadata в Mongoose 9 отдаёт в post-хук
// обёртку { value, lastErrorObject, ok }, без него — сам документ.
ratingSchema.post('findOneAndUpdate', function refreshFilmStats(result) {
  const doc = result?.value ?? result;
  return recomputeFilmStatsFor([doc?.filmId]);
});

ratingSchema.post('findOneAndDelete', function refreshFilmStats(result) {
  const doc = result?.value ?? result;
  return recomputeFilmStatsFor([doc?.filmId]);
});

// Query-middleware для массовых операций: до записи запоминаем затронутые
// filmId (distinct по тому же фильтру), после — пересчитываем их. Так
// Rating.updateMany/deleteMany (анти-накрутка, чистка) не оставляют stats
// устаревшими.
//
// DECISION: B3/sybil-batching — скрипт анти-накрутки сам собирает filmIds и
// пересчитывает их одним bulk-проходом, поэтому ему неявный пересчёт не нужен.
// Опция SKIP_FILM_STATS_HOOKS отключает оба хука, чтобы одна и та же работа не
// делалась дважды; остальные пути записи продолжают пересчитывать stats.
function skipsStatsHooks(query) {
  if (typeof query.getOptions !== 'function') return false;
  return Boolean(query.getOptions()?.[SKIP_FILM_STATS_HOOKS]);
}

async function rememberFilmIds(query) {
  try {
    const filter = typeof query.getFilter === 'function' ? query.getFilter() : {};
    query._statsFilmIds = await query.model.distinct('filmId', filter);
  } catch (error) {
    console.error('[rating-stats] не удалось определить фильмы для пересчёта:', error.message);
    query._statsFilmIds = [];
  }
}

function refreshRememberedFilms(query, bulk) {
  const ids = query._statsFilmIds || [];
  // Массовые операции затрагивают сотни фильмов: одиночный пересчёт дал бы
  // столько же одновременных агрегаций. Bulk — одна агрегация + bulkWrite.
  return bulk ? recomputeFilmStatsBulk(ids) : recomputeFilmStatsFor(ids);
}

for (const op of ['updateOne', 'updateMany', 'deleteOne', 'deleteMany']) {
  const bulk = op === 'updateMany' || op === 'deleteMany';
  ratingSchema.pre(op, { document: false, query: true }, function remember() {
    if (skipsStatsHooks(this)) return;
    return rememberFilmIds(this);
  });
  ratingSchema.post(op, { document: false, query: true }, function refresh() {
    if (skipsStatsHooks(this)) return;
    return refreshRememberedFilms(this, bulk);
  });
}

ratingSchema.post('insertMany', function refreshFilmStats(docs) {
  return recomputeFilmStatsFor((docs || []).map(doc => doc.filmId));
});

ratingSchema.index({ userId: 1, filmId: 1 }, { unique: true });
// «Итоги года»: выборка полных оценок за диапазон года по всем пользователям
// (персентиль активности) и по конкретному пользователю.
ratingSchema.index({ completeness: 1, fullRatedAt: 1 });
// DECISION: составной { filmId: 1, weight: 1 } не заводим — обоснование в
// migrations/004-comment-review-indexes.js. filmId — ведущий ключ всех выборок
// по фильму, а weight: { $ne: 0 } фильтрует документы, а не сужает индексный
// диапазон; на горячей по записи коллекции пятый индекс не окупается.
ratingSchema.index({ filmId: 1 });
ratingSchema.index({ userId: 1 });
ratingSchema.index({ userId: 1, vibeCreatedAt: -1 });

module.exports = mongoose.model('Rating', ratingSchema);

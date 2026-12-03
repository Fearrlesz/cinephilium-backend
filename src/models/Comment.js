const mongoose = require('mongoose');
const { COMMENT_TARGET_TYPES } = require('./constants');

// Комментарий — полиморфная сущность (B8): к фильму или к рецензии.
//
// DECISION: B8/schema — `filmId` остаётся legacy-полем и НЕ удаляется: по нему
// работают старый GET /api/comments/:filmId, профиль и агрегаты. Для targetType
// 'film' он равен targetId; для 'review' сервер проставляет filmId из рецензии,
// чтобы «все комментарии фильма» оставались возможными.
//
// DECISION: B-FILM/schema — `filmId` больше не required на уровне схемы:
// комментарий к персоне/списку/студии фильма может не иметь вовсе. Обязательность
// перенесена в required-функцию (только для targetType 'film') и в pre('validate').
//
// DECISION: B8/legacy-read — отсутствующий targetType читается как 'film'
// (см. фильтры в роутах), чтобы окно «деплой → миграция» не ломало старые данные.
const commentSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  filmId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Film',
    // Обязателен только комментарию к фильму. Функция, а не boolean: на момент
    // валидации targetType уже проставлен default'ом или pre('validate').
    required: function filmIdRequired() { return this.targetType === 'film'; }
  },
  // DECISION: B8/polymorphism — тип цели и её id. У старых документов поля нет,
  // миграция 003-comment-target-backfill проставит их идемпотентно.
  targetType: {
    type: String,
    enum: {
      values: COMMENT_TARGET_TYPES,
      message: `targetType должен быть одним из: ${COMMENT_TARGET_TYPES.join(', ')}`
    },
    default: 'film'
  },
  targetId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
    // Для всего, кроме фильма, targetId — единственный адрес цели. У фильма
    // он дублирует filmId и дозаполняется в pre('validate') ниже.
    required: function targetIdRequired() { return this.targetType !== 'film'; }
  },
  text:       { type: String, required: true, maxlength: 1000 },
  likes:      [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  parentId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Comment', default: null },
  status:     { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  createdAt:  { type: Date, default: Date.now },
  updatedAt:  { type: Date, default: Date.now }
});

// Страховка для любых путей создания (включая тесты и старый код): у комментария
// к фильму targetId всегда равен filmId. Так новые выборки по targetId находят
// и документы, созданные без явного targetId.
//
// DECISION: B8/target-types — здесь же проверяется допустимость targetType.
// Список типов живёт в COMMENT_TARGET_TYPES: добавление 'person'/'list' —
// правка одной константы, а не enum'а в модели и фильтров в роутах по отдельности.
//
// DECISION: B8/mongoose9 — pre('validate') в Mongoose 9 promise-style: Kareem 3
// не передаёт `next`, а пробрасывает ошибку из хука. Поэтому здесь throw,
// а не next(errors): с next(errors) валидация падала бы с TypeError.
commentSchema.pre('validate', function fillTarget() {
  if (!this.targetType) this.targetType = 'film';

  const errors = new mongoose.Error.ValidationError(this);

  if (!COMMENT_TARGET_TYPES.includes(this.targetType)) {
    errors.addError('targetType', new mongoose.Error.ValidatorError({
      path: 'targetType',
      message: `targetType должен быть одним из: ${COMMENT_TARGET_TYPES.join(', ')}`,
      value: this.targetType,
      type: 'enum'
    }));
  }

  if (this.targetType === 'film') {
    if (!this.targetId && this.filmId) this.targetId = this.filmId;
    if (!this.filmId) {
      errors.addError('filmId', new mongoose.Error.ValidatorError({
        path: 'filmId',
        message: 'filmId обязателен для комментария к фильму',
        value: this.filmId,
        type: 'required'
      }));
    }
  } else if (!this.targetId) {
    errors.addError('targetId', new mongoose.Error.ValidatorError({
      path: 'targetId',
      message: 'targetId обязателен для комментария не к фильму',
      value: this.targetId,
      type: 'required'
    }));
  }

  if (Object.keys(errors.errors).length > 0) throw errors;
});

// Старый роут и профиль работают по filmId — индекс остаётся (DECISION B8/5A).
commentSchema.index({ filmId: 1, createdAt: -1 });
// Новый GET /api/comments по targetType+targetId (DECISION B8/5A).
commentSchema.index({ targetType: 1, targetId: 1, createdAt: -1 });
// Корневые комментарии и ответы одного треда: выборка parentId по цели.
commentSchema.index({ targetType: 1, targetId: 1, parentId: 1 });

// Вкладка «комментарии» в профиле: find({ userId }).sort({ createdAt: -1 }).
// Без составного индекса Mongo сортирует в памяти все комментарии пользователя.
commentSchema.index({ userId: 1, createdAt: -1 });
// Ответы в треде: find({ parentId: { $in } }) по возрастанию createdAt.
commentSchema.index({ parentId: 1, createdAt: 1 });
// Очередь модерации: find({ status: 'pending' }).sort({ createdAt: -1 }).
commentSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('Comment', commentSchema);

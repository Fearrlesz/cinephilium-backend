const mongoose = require('mongoose');

// Список фильмов (кураторская подборка).
//
// DECISION: списки — отдельная коллекция, а не массив в User/Film: у списка
// есть владелец, куратор, публичность, featured-флаг и порядок элементов.
// Массив в User сломал бы пагинацию и права, массив в Film — порядок.
//
// ownerId — владелец и единственный, кто может менять список (или админ).
// createdBy — автор создания; сейчас всегда совпадает с ownerId, но остаётся
// отдельным полем, чтобы будущий перенос владения не терял историю.
// curatorId — необязательная атрибуция: на карточке показываем куратора, если
// он задан, иначе владельца. Куратор НЕ получает прав на редактирование.
// isOfficial — официальный список команды (редакции). Флаг ставит только админ,
// но владение остаётся у конкретного аккаунта: личный список админа и список
// «от редакции» — разные вещи. isFeatured независим: официальный список тоже
// может попасть в «Выбор редакции».
const listSchema = new mongoose.Schema({
  ownerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  curatorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 120
  },
  description: {
    type: String,
    default: '',
    trim: true,
    maxlength: 2000
  },
  isPublic: {
    type: Boolean,
    default: false
  },
  // Featured-списки создаёт и редактирует только админ (проверка в роуте).
  isFeatured: {
    type: Boolean,
    default: false
  },
  // Официальный список редакции. Флаг ставит только админ (проверка в роуте).
  isOfficial: {
    type: Boolean,
    default: false
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
});

// «Мои списки» и публичный каталог списков.
listSchema.index({ ownerId: 1, updatedAt: -1 });
listSchema.index({ isPublic: 1, updatedAt: -1 });
// Featured-подборка: isFeatured + isPublic, сортировка по свежести.
listSchema.index({ isFeatured: 1, isPublic: 1, updatedAt: -1 });
// Официальные списки редакции: isOfficial + isPublic, сортировка по свежести.
listSchema.index({ isOfficial: 1, isPublic: 1, updatedAt: -1 });
// Карточка куратора (на будущее) и проверка существования пользователя.
listSchema.index({ curatorId: 1 });

module.exports = mongoose.model('List', listSchema);

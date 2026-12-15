const mongoose = require('mongoose');

// Задача импорта списка из Letterboxd CSV.
//
// DECISION: предпросмотр и применение — две операции, поэтому результат
// матчинга хранится между ними в отдельной коллекции, а не в памяти процесса.
// Причина: Render может перезапустить инстанс между «Показать превью» и
// «Применить», а также между вкладками фронтенда. CSV в job не храним — только
// разобранные строки и идентификаторы, этого достаточно для отчёта.
//
// DECISION: TTL 30 минут. Превью — короткоживущая сущность: за это время
// пользователь либо применяет импорт, либо загружает файл заново. TTL-индекс
// чистит брошенные превью, не оставляя мусор в базе.
const importRowSchema = new mongoose.Schema({
  // Номер строки в исходном CSV (2 — первая строка после заголовка).
  row: { type: Number, required: true },
  title: { type: String, default: '' },
  year: { type: Number, default: null },
  tmdbId: { type: Number, default: null },
  imdbId: { type: String, default: '' },
  note: { type: String, default: '' },
  filmId: { type: mongoose.Schema.Types.ObjectId, ref: 'Film', default: null },
  // matched_local  — фильм уже есть в каталоге;
  // matched_tmdb   — TMDB нашёл фильм, локально его ещё нет (создадим);
  // already_in_list — фильм уже есть в целевом списке;
  // duplicate      — этот же фильм встретился в CSV раньше;
  // unmatched      — матч не найден, причина в reason.
  match: {
    type: String,
    enum: ['matched_local', 'matched_tmdb', 'already_in_list', 'duplicate', 'unmatched'],
    required: true
  },
  // Откуда взялся матч: local_tmdb, local_via_imdb, local_via_search,
  // tmdb_imdb, tmdb_search, tmdb_id.
  source: { type: String, default: '' },
  reason: { type: String, default: '' }
}, { _id: false });

const importJobSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  // Существующий список. null — админ создаёт новый список на apply.
  listId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'List',
    default: null
  },
  // Владелец нового списка (только для админского импорта).
  ownerUserId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  title: { type: String, default: '' },
  status: {
    type: String,
    enum: ['preview', 'applying', 'applied', 'failed', 'cancelled'],
    default: 'preview'
  },
  rows: { type: [importRowSchema], default: [] },
  summary: {
    total: { type: Number, default: 0 },
    matched: { type: Number, default: 0 },
    willCreate: { type: Number, default: 0 },
    alreadyInList: { type: Number, default: 0 },
    duplicates: { type: Number, default: 0 },
    unmatched: { type: Number, default: 0 }
  },
  // Итоговый отчёт apply. В preview здесь null.
  report: { type: mongoose.Schema.Types.Mixed, default: null },
  // Прогресс применения для компенсации на standalone MongoDB, где нет
  // транзакций. На реплике/шарде этот путь не используется.
  applyProgress: {
    listCreated: { type: Boolean, default: false },
    createdFilmIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Film' }],
    createdItemIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'ListItem' }],
    startedAt: { type: Date, default: null }
  },
  error: { type: String, default: '' },
  appliedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true }
}, {
  // createdAt/updatedAt ведёт сам mongoose: ручной pre('save') в mongoose 9
  // не получает next() и падает при сохранении.
  timestamps: true
});

importJobSchema.index({ userId: 1, createdAt: -1 });
// TTL: Mongo сам удаляет просроченные превью (монитор раз в ~60 секунд).
importJobSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('ImportJob', importJobSchema);

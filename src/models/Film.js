const mongoose = require('mongoose');

// DECISION: C1/stats — агрегаты оценок денормализованы на фильм.
// Раньше каталог/топ/страница фильма делали $lookup всех ratings фильма и
// считали $avg/$size на каждый запрос: стоимость чтения росла линейно от числа
// оценок, а не от числа фильмов. Теперь чтение идёт по этим полям, а запись
// оценки пересчитывает их (src/utils/filmStats.js).
//
// Средние хранятся несокруглёнными: округление до десятых делает слой ответа
// (shapeFilmAggregates/shapeFilmDetail), иначе повторное округление накапливало
// бы расхождение. null — «числа нет» (нет полных оценок), 0 — валидное значение.
const filmStatsSchema = new mongoose.Schema({
  averageTechnical: { type: Number, default: null },
  averageCombined:  { type: Number, default: null },
  averageVibe:      { type: Number, default: null },
  votesCount:       { type: Number, default: 0, min: 0 },
  vibesCount:       { type: Number, default: 0, min: 0 },
  fullCount:        { type: Number, default: 0, min: 0 },
  updatedAt:        { type: Date, default: null },
  // DECISION: C1/revision — номер последнего начатого пересчёта. Служебный:
  // select:false, чтобы не попадал в ответы и в выборки. Пересчёты одного
  // фильма могут пересечься; запись результата проходит только если ревизия
  // не изменилась, поэтому в stats не остаётся значения по устаревшему снимку.
  revision:         { type: Number, default: 0, min: 0, select: false }
}, { _id: false });

function defaultStats() {
  return {
    averageTechnical: null,
    averageCombined: null,
    averageVibe: null,
    votesCount: 0,
    vibesCount: 0,
    fullCount: 0,
    updatedAt: null
  };
}

const filmSchema = new mongoose.Schema({
  // DECISION: sparse — фильм, добавленный вручную (без TMDB), не должен
  // блокировать других таких же фильмов: уникальность нужна только там, где
  // tmdbId вообще есть.
  tmdbId:      { type: Number, unique: true, sparse: true },
  title:       { type: String, required: true },
  year:        Number,
  posterPath:  { type: String, default: '' },
  poster:      String, // Deprecated; retained for migration compatibility.
  description: { type: String, maxlength: 1000 },
  genres:      [String],
  director:    { type: String, maxlength: 100 },
  actors:      [String],
  trailer:     String,
  createdAt:   { type: Date, default: Date.now },
  createdBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // DECISION: B7/5C — денормализованный публичный счётчик сердечек.
  // Считает только лайки с weight > 0 (B7/2A); сверяется reconcile-film-likes.js.
  // Это НЕ то же самое, что User.counters.filmLikes (сколько лайков поставил человек).
  likesCount:  { type: Number, default: 0, min: 0 },
  stats:       { type: filmStatsSchema, default: defaultStats }
});

// DECISION: индексы под фильтры каталога (год, жанр) и сортировки
// (свежие/автор). studios.studioId появится позже — индекс создаётся заранее,
// чтобы миграция не понадобилась ещё раз; на пустом поле он ничего не стоит.
filmSchema.index({ year: 1 });
filmSchema.index({ genres: 1 });
filmSchema.index({ createdAt: -1 });
filmSchema.index({ createdBy: 1 });
filmSchema.index({ 'studios.studioId': 1 });
// DECISION: C1/indexes — индексы под top и sort=technical/combined/vibe.
// Второй ключ votesCount повторяет тай-брейкер сортировки: при равном среднем
// выше тот, у кого больше голосов. _id в индекс не входит — он остаётся третьим
// ключом сортировки для детерминированной пагинации; это blocking sort по уже
// отфильтрованным фильмам, а не по оценкам.
filmSchema.index({ 'stats.averageTechnical': -1, 'stats.votesCount': -1 });
filmSchema.index({ 'stats.averageCombined': -1, 'stats.votesCount': -1 });
filmSchema.index({ 'stats.averageVibe': -1, 'stats.votesCount': -1 });

module.exports = mongoose.model('Film', filmSchema);

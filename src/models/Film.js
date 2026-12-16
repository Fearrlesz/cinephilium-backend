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

// ───────────────────────── B-FILM/1: credits / studios / media ─────────────
// DECISION: B-FILM/1-no-lookup — строки credits и studios денормализованы:
// имя, роль и profilePath лежат рядом со ссылкой на справочник. Странице фильма
// они нужны всегда, а populate/$lookup на каждый показ дал бы N+1 — ровно то,
// что B-FILM убирает из чтения. personId/studioId остаются для будущих
// переходов и фильтра каталога; при расхождении со справочником источник истины
// — Person/Studio, сверка — P8, а не чтение.
const creditSchema = new mongoose.Schema({
  personId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Person' },
  tmdbPersonId: Number,
  name:         String,
  originalName: String,
  character:    String,
  job:          String,
  department:   String,
  order:        Number,
  profilePath:  String,
  // Тип задаёт ответ TMDB: у актёра нет job, у сценариста не бывает character.
  // Выводить cast/crew из job на чтении нельзя — получим «режиссёра в касте».
  creditType:   { type: String, enum: ['cast', 'crew'], required: true }
}, { _id: false });

const studioRefSchema = new mongoose.Schema({
  studioId: { type: mongoose.Schema.Types.ObjectId, ref: 'Studio' },
  tmdbId:   Number,
  name:     String,
  logoPath: String,
  country:  String
}, { _id: false });

// DECISION: B-FILM/1-backdrops-limit — TMDB отдаёт десятки кадров, а странице
// фильма хватает ограниченной галереи. Режем на записи (setter), а не на
// чтении: иначе лишние пути занимают место в каждом документе и тянутся через
// $project в ответ, который их всё равно отбросит. 3 кадра — компромисс между
// галереей/фоном карточки и памятью Layero Free.
const MEDIA_BACKDROPS_LIMIT = 3;

const backdropSchema = new mongoose.Schema({
  filePath: String,
  width:    Number,
  height:   Number,
  lang:     String
}, { _id: false });

const videoSchema = new mongoose.Schema({
  key:         String,
  name:        String,
  site:        String,
  type:        String,
  official:    Boolean,
  lang:        String,
  publishedAt: Date
}, { _id: false });

const mediaSchema = new mongoose.Schema({
  backdrops: {
    type: [backdropSchema],
    default: [],
    set: value => (Array.isArray(value) ? value.slice(0, MEDIA_BACKDROPS_LIMIT) : value)
  },
  videos: { type: [videoSchema], default: [] }
}, { _id: false });

const filmSchema = new mongoose.Schema({
  // DECISION: sparse — фильм, добавленный вручную (без TMDB), не должен
  // блокировать других таких же фильмов: уникальность нужна только там, где
  // tmdbId вообще есть.
  tmdbId:      { type: Number, unique: true, sparse: true },
  title:       { type: String, required: true },
  // Денормализованный title в нижнем регистре. Поиск каталога идёт префиксом
  // по этому полю: регистронезависимый regex по title индекс не использует.
  // select: false — поле служебное: фильтр по нему работает, но в ответах
  // (включая старый /search-by-title, который отдаёт документ целиком) его нет.
  titleLower:  { type: String, select: false },
  // DECISION: 008 — денормализованный originalTitle для поиска по оригинальному
  // названию. Тот же контракт, что у titleLower: служебное, select: false,
  // поддерживается хуками и миграцией.
  originalTitleLower: { type: String, select: false },
  year:        Number,
  posterPath:  { type: String, default: '' },
  poster:      String, // Deprecated; retained for migration compatibility.
  // Доминирующий цвет постера (#rrggbb) для плейсхолдера на фронтенде.
  // Пустая строка — цвета ещё нет (старые фильмы до бэкфилла, постер без
  // картинки). Валидация жёсткая: фронтенд подставляет значение в CSS,
  // поэтому всё, что не hex, должно отсекаться на записи, а не в браузере.
  posterColor: {
    type: String,
    default: '',
    validate: {
      validator: value => value === '' || /^#[0-9a-f]{6}$/.test(value),
      message: 'posterColor должен быть пустым или в формате #rrggbb'
    }
  },
  description: { type: String, maxlength: 1000 },
  genres:      [String],
  director:    { type: String, maxlength: 100 },
  actors:      [String],
  trailer:     String,
  // B-FILM/1: страница фильма. Наружу уходит только через FILM_FIELDS.detail —
  // в карточку каталога не попадает ничего из этого блока.
  // Скалярные поля с default, а не undefined: страница отдаёт стабильный набор
  // полей и для фильма, у которого TMDB их не вернул (null/'' — «нет данных»).
  runtime:          { type: Number, default: null, min: 0 },
  originalTitle:    { type: String, default: '' },
  originalLanguage: { type: String, default: '' },
  tagline:          { type: String, default: '' },
  releaseDate:      { type: Date, default: null },
  credits:          { type: [creditSchema], default: [] },
  studios:          { type: [studioRefSchema], default: [] },
  // Пустой media — валидное состояние, но ключ media обязан существовать:
  // иначе $project страницы и pickFields молча выкинут его из ответа.
  media:            { type: mediaSchema, default: () => ({}) },
  // DECISION: B-FILM/3-manualFields — список полей, которые правились вручную.
  // Переимпорт TMDB пропускает перечисленные здесь поля (buildEnrichment):
  // hasValue() отсекает только пустые значения, поэтому без этой метки ручная
  // правка title/genres/description откатывалась бы ответом TMDB при каждом
  // повторном импорте. Хранится массивом в самом Film, а не отдельной
  // коллекцией: это метка на документе, и читается она тем же запросом.
  // Пустой массив — валидное состояние: фильм не правили руками.
  manualFields:     { type: [String], default: [] },
  // DECISION: 012 — служебный признак полноты документа. default 'lite':
  // новая запись без явного уровня — недозаполненный документ, а не готовая
  // карточка. 'full' и enrichedAt выставляет код, который заполнил credits:
  // импорт через detailFieldsFor (POST /api/films/import) и
  // scripts/backfill-film-credits.js; существующим фильмам их проставила
  // миграция 012. До миграции 012 у старых документов поля нет, поэтому
  // запросы с фильтром по detailLevel нельзя писать раньше неё (иначе
  // { detailLevel: 'full' } не найдёт ни одного старого фильма). tmdb* —
  // popularity/reputation для сортировки пула кандидатов и fallback
  // популярности lite; наружу через FILM_FIELDS не отдаются.
  detailLevel:     { type: String, enum: ['lite', 'full'], default: 'lite' },
  enrichedAt:      { type: Date, default: null },
  tmdbPopularity:  { type: Number, default: 0 },
  tmdbVoteAverage: { type: Number, default: 0 },
  tmdbVoteCount:   { type: Number, default: 0 },
  createdAt:   { type: Date, default: Date.now },
  createdBy:   { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  // DECISION: B7/5C — денормализованный публичный счётчик сердечек.
  // Считает только лайки с weight > 0 (B7/2A); сверяется reconcile-film-likes.js.
  // Это НЕ то же самое, что User.counters.filmLikes (сколько лайков поставил человек).
  likesCount:  { type: Number, default: 0, min: 0 },
  stats:       { type: filmStatsSchema, default: defaultStats }
});

// DECISION: индексы под фильтры каталога (год, жанр) и сортировки
// (свежие/автор). Индекс studios.studioId заведён заранее под фильтр ?studio=
// (P5): поле появилось в B-FILM/1, второй миграции под него не будет.
filmSchema.index({ year: 1 });
filmSchema.index({ genres: 1 });
filmSchema.index({ createdAt: -1 });
filmSchema.index({ createdBy: 1 });
filmSchema.index({ 'studios.studioId': 1 });
// DECISION: B-FILM/P4-indexes — страницы /person/:id и /studio/:id матчатся по
// этим путям (creditDirectory.js), поэтому без индексов каждый заход — COLLSCAN
// по всей коллекции films. Индексы создаёт миграция 005: на проде autoIndex
// может быть выключен, а 001 уже помечена применённой и не перезапустится.
filmSchema.index({ 'credits.tmdbPersonId': 1 });
filmSchema.index({ 'studios.tmdbId': 1 });
// DECISION: C1/indexes — индексы под top и sort=technical/combined/vibe.
// Второй ключ votesCount повторяет тай-брейкер сортировки: при равном среднем
// выше тот, у кого больше голосов. _id в индекс не входит — он остаётся третьим
// ключом сортировки для детерминированной пагинации; это blocking sort по уже
// отфильтрованным фильмам, а не по оценкам.
filmSchema.index({ 'stats.averageTechnical': -1, 'stats.votesCount': -1 });
filmSchema.index({ 'stats.averageCombined': -1, 'stats.votesCount': -1 });
filmSchema.index({ 'stats.averageVibe': -1, 'stats.votesCount': -1 });
// DECISION: 013 — гостевая подборка читает пул в порядке stats.votesCount desc
// и держит top-K по poolVotes = votesCount + vibesCount. Индекс по votesCount
// даёт курсор без blocking sort по 50k; индекс по vibesCount — максимум вайбов
// для ранней остановки. Схема объявляет их для документации и autoIndex, а на
// проде с выключенным autoIndex их создаёт миграция 013.
filmSchema.index({ 'stats.votesCount': -1 });
filmSchema.index({ 'stats.vibesCount': -1 });
filmSchema.index({ originalTitleLower: 1 });
// DECISION: 012 — пул кандидатов рекомендаций выбирается по detailLevel и
// сортируется по tmdbPopularity. На проде autoIndex выключен, поэтому без
// миграции 012 этот индекс не появится; строка должна совпадать с ней.
filmSchema.index({ detailLevel: 1, tmdbPopularity: -1 });
// DECISION: titleLower впереди — префиксный поиск и sort=title обслуживаются
// одним индексом. _id в индексе — детерминированный тай-брейкер пагинации:
// без него Mongo не может отдать сортировку из индекса и делает blocking sort.
filmSchema.index({ titleLower: 1, _id: 1 });

function withLowercaseFields(doc) {
  if (typeof doc.title === 'string') doc.titleLower = doc.title.toLowerCase();
  if (typeof doc.originalTitle === 'string') doc.originalTitleLower = doc.originalTitle.toLowerCase();
}

// save() и insertMany() не проходят через один и тот же набор middleware,
// поэтому производное поле поддерживается в обоих путях.
filmSchema.pre('validate', function () {
  withLowercaseFields(this);
});

filmSchema.pre('insertMany', function (docs) {
  for (const doc of docs) withLowercaseFields(doc);
});

// Импорт пишет через findOneAndUpdate/upsert, где save-хуки не выполняются.
// $setOnInsert.title учитываем только при upsert: на существующем документе
// Mongo его игнорирует, и titleLower разошёлся бы с фактическим title.
function withLowercaseInUpdate(update, { upsert = false } = {}) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return null;

  const title = update.$set?.title ?? (upsert ? update.$setOnInsert?.title : undefined);
  const originalTitle = update.$set?.originalTitle ?? (upsert ? update.$setOnInsert?.originalTitle : undefined);
  if (typeof title !== 'string' && typeof originalTitle !== 'string') return null;

  const lowercaseFields = {};
  if (typeof title === 'string') lowercaseFields.titleLower = title.toLowerCase();
  if (typeof originalTitle === 'string') lowercaseFields.originalTitleLower = originalTitle.toLowerCase();

  update.$set = { ...(update.$set || {}), ...lowercaseFields };
  return update;
}

filmSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], function () {
  const update = withLowercaseInUpdate(this.getUpdate(), {
    upsert: Boolean(this.getOptions()?.upsert)
  });
  // setUpdate, а не мутация объекта из getUpdate(): Mongoose не гарантирует,
  // что изменения копии увидят сериализация запроса.
  if (update) this.setUpdate(update);
});

module.exports = mongoose.model('Film', filmSchema);

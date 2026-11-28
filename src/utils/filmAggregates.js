// Общие агрегаты фильма: две оси оценки, счётчики и сортировка.
//
// Vibe и полная оценка — две разные оси. Вайб есть у всех, у кого есть мнение,
// поэтому средний вайб считается по всем оценкам. Технический и комбинированный
// баллы существуют только у полных оценок: у vibe там 0 — маркер «не вычислено»
// (DECISION 2A), а не результат. Поэтому эти два средних считаются только по
// completeness: 'full'. Иначе vibe-нули тянут их вниз — баг, который чинит B2.
//
// Средние и счётчики хранятся на Film.stats (C1) и пересчитываются при записи
// оценки. Каталог, топ и страница фильма читают одни и те же поля — поэтому
// числа не разъезжаются между эндпоинтами.

const { roundTenth } = require('../config/scoring');

// Оси сортировки: параметр запроса → поле ответа.
const SORT_AXES = {
  technical: 'averageTechnical',
  combined:  'averageCombined',
  vibe:      'averageVibe'
};

function sortFieldFor(sort) {
  return SORT_AXES[sort] || SORT_AXES.technical;
}

// DECISION: C1/read — статистика больше не считается на чтении. Раньше здесь
// был $lookup всех ratings фильма (weight != 0), и каталог/топ платили за каждую
// оценку каждого фильма в выборке. Теперь Film.stats пересчитывается при записи
// оценки (src/utils/filmStats.js), а чтение только проецирует готовые поля.
// Фильтр weight != 0 живёт в пересчёте: дублировать его здесь нельзя — иначе
// легко получить расхождение между stats и ответом.

// Белый список полей карточки фильма. Списки и топы не отдают документ
// целиком: `createdBy` — служебная ссылка, а у B-FILM появятся credits/медиа,
// которые нужны только странице фильма. Всё, чего нет в этом списке, в списки
// не попадает — ни из Mongo, ни из shapeFilmAggregates.
const FILM_CARD_FIELDS = Object.freeze([
  '_id',
  'tmdbId',
  'title',
  'year',
  'posterPath',
  'poster',      // legacy-поле, его читает старый фронтенд
  'genres',
  'likesCount'
]);

// Белый список страницы фильма. Отличие от карточки — текстовые и справочные
// поля, которые нужны только ей. createdBy сюда сознательно не входит: это
// служебная ссылка на автора импорта, фронтенд её не читает (ему нужен только
// _id). B-FILM: enrichment/media/studios появятся позже — добавлять их сюда
// осознанно, иначе они снова начнут утекать из документа целиком.
const FILM_DETAIL_FIELDS = Object.freeze([
  '_id',
  'tmdbId',
  'title',
  'year',
  'posterPath',
  'poster',      // legacy-поле, его читает старый фронтенд
  'description',
  'genres',
  'director',
  'actors',
  'trailer',
  'likesCount',
  'createdAt'
  // B-FILM: enrichment, media, studios — зарезервировано, в схеме пока нет.
]);

const FILM_STAT_FIELDS = Object.freeze([
  'averageTechnical',
  'averageVibe',
  'averageCombined',
  'votesCount',
  'vibesCount',
  'fullCount'
]);

// Поля статистики проецируются из stats под теми же именами, которые уже
// читают shape-функции: контракт ответа не меняется, меняется источник.
// DECISION: B2/4A — votesCount означает «сколько людей оценили фильм», то есть
// vibe + full; разделение живёт в vibesCount и fullCount. Это считается в
// filmStats.computeFilmStats, здесь только проекция.
const FILM_STAT_PROJECTION = Object.fromEntries(
  FILM_STAT_FIELDS.map(field => [field, `$stats.${field}`])
);

// createdAt нужен только сортировке sort=new и наружу не выходит:
// shapeFilmAggregates собирает ответ по FILM_CARD_FIELDS.
const FILM_CARD_PROJECTION = Object.fromEntries([
  ...FILM_CARD_FIELDS.map(field => [field, 1]),
  ...Object.entries(FILM_STAT_PROJECTION),
  ['createdAt', 1]
]);

// Страница фильма: её белый список + та же статистика. Отдельная проекция,
// потому что detail отдаёт description/actors/trailer, а списку они не нужны.
// B-FILM: новые поля страницы добавлять в FILM_DETAIL_FIELDS, а не сюда.
const FILM_DETAIL_PROJECTION = Object.fromEntries([
  ...FILM_DETAIL_FIELDS.map(field => [field, 1]),
  ...Object.entries(FILM_STAT_PROJECTION)
]);

// Стадии карточки: из сырого документа фильма получить ровно поля карточки.
// Раньше здесь были $lookup + $addFields; теперь достаточно проекции.
const FILM_CARD_STAGES = [
  { $project: FILM_CARD_PROJECTION }
];

// Поля карточки, которые проецируются как есть (значение 1), без переименования.
// Берём их из FILM_CARD_PROJECTION, а не из FILM_CARD_FIELDS: если в проекцию
// карточки добавят поле, оно автоматически попадёт и в тонкую проекцию.
const FILM_CARD_INCLUSIONS = Object.freeze(
  Object.fromEntries(
    Object.entries(FILM_CARD_PROJECTION).filter(([, value]) => value === 1)
  )
);

/**
 * Тонкая проекция для стадии $sort (DECISION: C1/thin-sort).
 *
 * Blocking sort держит в памяти входные документы целиком: пока в каталог и
 * топ приезжал весь документ фильма, $sort тянул description/actors, а после
 * B-FILM потянет ещё credits[] и media[]. На объёме это упирается в лимит
 * 100 МБ и отдаёт 500. Поэтому $sort ставится ПОСЛЕ проекции.
 *
 * В проекцию входят поля карточки и статистика — то есть ровно то, что нужно
 * ответу. Это важнее буквального «только ключи сортировки и _id»: следующий
 * $project после $facet собирает карточку из этих же документов, и если
 * выкинуть year/genres/posterPath, они не вернутся — контракт ответа
 * сломается. Тяжёлых полей (description/actors/credits/media) здесь нет —
 * ради этого проекция и нужна.
 *
 * mode:
 *   'catalog' — нужен createdAt для sort=new;
 *   'top'     — сортировка только по stats.*, createdAt не нужен.
 */
function thinSortProjection(sortField, mode = 'catalog') {
  const projection = { ...FILM_CARD_INCLUSIONS };
  if (mode === 'top') delete projection.createdAt;

  // Карточке нужны все поля статистики, а не только ось сортировки: ответ
  // отдаёт averageVibe/averageCombined/vibesCount/fullCount.
  for (const field of FILM_STAT_FIELDS) {
    projection[`stats.${field}`] = 1;
  }

  // Ось сортировки обязана быть в проекции, даже если её добавят в SORT_AXES
  // раньше, чем в FILM_STAT_FIELDS: иначе $sort молча сравнивает null.
  projection[`stats.${sortField}`] = 1;

  return projection;
}

/**
 * Фильтр участника оси: в топ попадает только тот, у кого есть число по ней.
 * В stats отсутствие числа — null, поэтому $gt: 0 закрывает и «нет оценок
 * вообще», и «нет полных оценок» (DECISION B2/6A).
 */
function participantFilter(sortField) {
  return { [`stats.${sortField}`]: { $gt: 0 } };
}

function participantMatch(sortField) {
  return { $match: participantFilter(sortField) };
}

function roundNullable(value) {
  return value === null || value === undefined ? null : roundTenth(value);
}

// Собирает только поля карточки. own-property проверка важна для mongoose-
// документов: отсутствующее поле не должно появиться в ответе со значением
// undefined (JSON его всё равно выбросит, но ключ успеет попасть в Object.keys).
function pickCardFields(film) {
  const source = typeof film?.toObject === 'function' ? film.toObject() : film;
  if (!source) return {};

  const card = {};
  for (const field of FILM_CARD_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      card[field] = source[field];
    }
  }
  return card;
}

/**
 * Форма фильма для списков и топов.
 * DECISION: B2/6.1 — в списках отсутствующее среднее отдаётся null, а не нулём:
 * старый фронт рисует null как «—», а 0 нарисовал бы красное «0.0», что читается
 * как «плохо», а не «не оценено». На странице фильма — наоборот, 0 (см. ниже).
 */
function shapeFilmAggregates(film) {
  const averageTechnical = roundNullable(film.averageTechnical);

  // Никакого ...film: документ может содержать служебные и тяжёлые поля,
  // которые списку не нужны. Белый список — единственный источник полей.
  return {
    ...pickCardFields(film),
    averageTechnical,
    // DECISION: B2/1A — легаси-поле averageRating остаётся алиасом среднего
    // технического, которым оно и было. Удаление — вместе с F1, когда новый
    // фронт перестанет его читать; сейчас удаление сломало бы прод-фронт.
    averageRating: averageTechnical,
    averageVibe: roundNullable(film.averageVibe),
    averageCombined: roundNullable(film.averageCombined),
    votesCount: film.votesCount || 0,
    vibesCount: film.vibesCount || 0,
    fullCount: film.fullCount || 0,
    likesCount: film.likesCount || 0
  };
}

// Собирает только поля страницы. Та же own-property проверка, что в
// pickCardFields: отсутствующее в документе поле не должно появляться ключом
// со значением undefined.
function pickDetailFields(film) {
  const source = typeof film?.toObject === 'function' ? film.toObject() : film;
  if (!source) return {};

  const detail = {};
  for (const field of FILM_DETAIL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      detail[field] = source[field];
    }
  }
  return detail;
}

/**
 * Форма страницы фильма. Отличие от списков ровно одно: отсутствующее среднее
 * здесь 0, а не null — «ноль как маркер» это уже язык B1 (DECISION 2A), и фронт
 * показывает на нём «Нет оценок». Не падаем и не отдаём null.
 *
 * DECISION: страница больше не спредит документ целиком. Раньше ...film отдавал
 * createdBy и всё, что появится в схеме; теперь ответ собирается по
 * FILM_DETAIL_FIELDS, как карточка. Новое поле не утечёт само — его нужно
 * добавить в список.
 */
function shapeFilmDetail(film) {
  const averageTechnical = roundNullable(film.averageTechnical) ?? 0;
  const averageVibe = roundNullable(film.averageVibe) ?? 0;
  const averageCombined = roundNullable(film.averageCombined) ?? 0;

  return {
    ...pickDetailFields(film),
    averageTechnical,
    averageRating: averageTechnical,
    averageVibe,
    averageCombined,
    votesCount: film.votesCount || 0,
    vibesCount: film.vibesCount || 0,
    fullCount: film.fullCount || 0
  };
}

module.exports = {
  SORT_AXES,
  sortFieldFor,
  FILM_CARD_FIELDS,
  FILM_DETAIL_FIELDS,
  FILM_CARD_PROJECTION,
  FILM_DETAIL_PROJECTION,
  FILM_CARD_STAGES,
  thinSortProjection,
  participantFilter,
  participantMatch,
  shapeFilmAggregates,
  shapeFilmDetail
};

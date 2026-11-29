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
const { buildProjection, pickFields } = require('./filmFields');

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

// Белые списки полей живут в src/utils/filmFields.js — единственном месте, куда
// добавляется новое поле фильма. Здесь только готовые Mongo-проекции.
//
// DECISION: B2/4A — votesCount означает «сколько людей оценили фильм», то есть
// vibe + full; разделение живёт в vibesCount и fullCount. Это считается в
// filmStats.computeFilmStats, buildProjection только проецирует stats.*.
//
// createdAt в card-проекции нужен исключительно сортировке sort=new: наружу он
// не выходит, потому что shapeFilmAggregates собирает ответ через pickFields.
const FILM_CARD_PROJECTION = buildProjection('card');
const FILM_DETAIL_PROJECTION = buildProjection('detail');

// Стадии карточки: из сырого документа фильма получить ровно поля карточки.
// Раньше здесь были $lookup + $addFields; теперь достаточно проекции.
const FILM_CARD_STAGES = [
  { $project: FILM_CARD_PROJECTION }
];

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
    ...pickFields(film, 'card'),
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

/**
 * Форма страницы фильма. Отличие от списков ровно одно: отсутствующее среднее
 * здесь 0, а не null — «ноль как маркер» это уже язык B1 (DECISION 2A), и фронт
 * показывает на нём «Нет оценок». Не падаем и не отдаём null.
 *
 * DECISION: страница больше не спредит документ целиком. Раньше ...film отдавал
 * createdBy и всё, что появится в схеме; теперь ответ собирается по
 * FILM_FIELDS.detail (src/utils/filmFields.js), как карточка. Новое поле не
 * утечёт само — его нужно добавить в декларацию.
 */
function shapeFilmDetail(film) {
  const averageTechnical = roundNullable(film.averageTechnical) ?? 0;
  const averageVibe = roundNullable(film.averageVibe) ?? 0;
  const averageCombined = roundNullable(film.averageCombined) ?? 0;

  return {
    ...pickFields(film, 'detail'),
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
  FILM_CARD_PROJECTION,
  FILM_DETAIL_PROJECTION,
  FILM_CARD_STAGES,
  participantFilter,
  participantMatch,
  shapeFilmAggregates,
  shapeFilmDetail
};

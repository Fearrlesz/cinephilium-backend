// Общие агрегаты фильма: две оси оценки, счётчики и сортировка.
//
// Vibe и полная оценка — две разные оси. Вайб есть у всех, у кого есть мнение,
// поэтому средний вайб считается по всем оценкам. Технический и комбинированный
// баллы существуют только у полных оценок: у vibe там 0 — маркер «не вычислено»
// (DECISION 2A), а не результат. Поэтому эти два средних считаются только по
// completeness: 'full'. Иначе vibe-нули тянут их вниз — баг, который чинит B2.
//
// Одна и та же цепочка стадий используется страницей фильма, каталогом и топом,
// чтобы средние не разъезжались между эндпоинтами.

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

// Оценки фильма, участвующие в агрегатах.
// weight: { $ne: 0 } — анти-накрутка: помеченные оценки не входят ни в одно
// среднее и ни в один счётчик. Фильтр не убирать.
// completeness нормализуется через $ifNull: миграция P1 проставила поле, но
// восстановление из старого бэкапа не должно превращать полные оценки в vibe.
const RATINGS_LOOKUP = {
  $lookup: {
    from: 'ratings',
    let: { filmId: '$_id' },
    pipeline: [
      { $match: { $expr: { $eq: ['$filmId', '$$filmId'] }, weight: { $ne: 0 } } },
      {
        $project: {
          technicalScore: 1,
          combinedScore: 1,
          vibe: 1,
          completeness: { $ifNull: ['$completeness', 'full'] }
        }
      }
    ],
    as: 'ratings'
  }
};

const FULL_RATINGS = {
  $filter: {
    input: '$ratings',
    as: 'rating',
    cond: { $eq: ['$$rating.completeness', 'full'] }
  }
};

const VIBE_RATINGS = {
  $filter: {
    input: '$ratings',
    as: 'rating',
    cond: { $eq: ['$$rating.completeness', 'vibe'] }
  }
};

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

// createdAt нужен только сортировке sort=new и наружу не выходит:
// shapeFilmAggregates собирает ответ по FILM_CARD_FIELDS.
const FILM_CARD_PROJECTION = Object.fromEntries([
  ...FILM_CARD_FIELDS.map(field => [field, 1]),
  ...FILM_STAT_FIELDS.map(field => [field, 1]),
  ['createdAt', 1]
]);

const FILM_STATS_STAGES = [
  RATINGS_LOOKUP,
  {
    $addFields: {
      // Вайб — по всем оценкам: его ставят и те, кто прошёл 15 критериев.
      averageVibe: { $avg: '$ratings.vibe' },
      // Технический и комбинированный — только по полным. $avg по пустому
      // массиву даёт null, а не ноль: это «числа нет», а не «ноль баллов».
      averageTechnical: {
        $avg: { $map: { input: FULL_RATINGS, as: 'rating', in: '$$rating.technicalScore' } }
      },
      averageCombined: {
        $avg: { $map: { input: FULL_RATINGS, as: 'rating', in: '$$rating.combinedScore' } }
      },
      // DECISION: B2/4A — votesCount означает «сколько людей оценили фильм»,
      // то есть vibe + full. Разделение живёт в vibesCount и fullCount, иначе
      // подпись «N оценок» врала бы про фильм, у которого есть только вайб.
      votesCount: { $size: '$ratings' },
      vibesCount: { $size: VIBE_RATINGS },
      fullCount: { $size: FULL_RATINGS }
    }
  },
  { $project: { ratings: 0 } }
];

// Версия стадий для списков: после агрегатов оставляем только карточку.
// Так из Mongo не приезжают description/actors/trailer/createdBy и будущие
// credits/медиа B-FILM. Страница фильма использует FILM_STATS_STAGES и
// получает документ целиком.
const FILM_CARD_STAGES = [
  ...FILM_STATS_STAGES,
  { $project: FILM_CARD_PROJECTION }
];

/**
 * Фильтр участника оси: в топ попадает только тот, у кого есть число по ней.
 * null > 0 в агрегации не проходит, поэтому одна проверка закрывает и «нет
 * оценок вообще», и «нет полных оценок» (DECISION B2/6A).
 */
function participantMatch(sortField) {
  return { $match: { $expr: { $gt: [`$${sortField}`, 0] } } };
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
  FILM_STATS_STAGES,
  FILM_CARD_STAGES,
  participantMatch,
  shapeFilmAggregates,
  shapeFilmDetail
};

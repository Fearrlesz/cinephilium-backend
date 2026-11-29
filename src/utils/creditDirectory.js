// Чтение справочных страниц (персона, студия) из денормализованных массивов Film.
//
// DECISION: B-FILM/P4-credits-source — на этом шаге единственный источник данных
// для страницы персоны/студии — снимок в Film.credits / Film.studios. Коллекции
// Person и Studio заполнит P8, и до него запрос в них возвращал бы пустоту.
// DECISION: B-FILM/P4-precedence — когда Person/Studio появятся, источником имени
// и фото становится документ справочника, а credits остаётся fallback для ещё не
// разрешённых строк (ровно как Film.poster и Comment.filmId: legacy-поле живёт
// рядом с новым). Здесь это зафиксировано заранее, чтобы P8 не завёл второй
// независимый путь чтения.
//
// Никаких $lookup: страница собирается теми же денормализованными полями, что
// уже отдаёт страница фильма (Film.js:40-45, filmPayload.js:201-202).
const mongoose = require('mongoose');
const Film = require('../models/Film');
const { FILM_CARD_PROJECTION, shapeFilmAggregates } = require('./filmAggregates');
const { withPosterUrl } = require('./poster');
const { paginationMeta } = require('./paging');

// Те же каталоги, что описаны в схемах Film. Поля нужны, чтобы один и тот же
// код обслуживал и персон, и студии, не дублируя агрегации.
const PERSON_DIRECTORY = Object.freeze({
  arrayField: 'credits',
  idField: 'personId',
  tmdbField: 'tmdbPersonId'
});

const STUDIO_DIRECTORY = Object.freeze({
  arrayField: 'studios',
  idField: 'studioId',
  tmdbField: 'tmdbId'
});

const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const SEARCH_QUERY_MAX = 100;

// Экранирование пользовательского ввода перед RegExp — тот же приём, что в
// films.routes.js:40: без него "(" или "+" роняют запрос, а "(a+)+$" даёт ReDoS.
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Разбирает :id в один из двух ключей, которые принимает контракт:
 * 24-символьный ObjectId ссылки справочника либо числовой tmdbId.
 * Возвращает null для всего остального — вызывающий отвечает 404, а не 500.
 */
function parseDirectoryId(raw) {
  if (typeof raw !== 'string') return null;

  const value = raw.trim();
  if (!value) return null;

  if (OBJECT_ID_PATTERN.test(value)) {
    return { kind: 'objectId', value: new mongoose.Types.ObjectId(value) };
  }

  const tmdbId = Number(value);
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return null;

  return { kind: 'tmdbId', value: tmdbId };
}

/**
 * Фильтр по фильмам, в которых встречается ссылка. ObjectId ищет по personId/
 * studioId, число — по tmdbPersonId/tmdbId. Индексов под эти пути пока нет:
 * фильтр ?person=/?studio= — это P5 со своим индексом, здесь точечный поиск.
 */
function directoryMatch(parsed, directory) {
  return parsed.kind === 'objectId'
    ? { [`${directory.arrayField}.${directory.idField}`]: parsed.value }
    : { [`${directory.arrayField}.${directory.tmdbField}`]: parsed.value };
}

// Условие выбора нужной строки из массива после $match: массив может содержать
// десятки credits, поэтому берём не [0], а первый совпавший.
function entryCondition(parsed, directory) {
  const path = parsed.kind === 'objectId' ? directory.idField : directory.tmdbField;
  // Именно $$entry: в $filter.cond переменная цикла — $$entry, а $entry был бы
  // путём поля документа, которого нет, и $filter молча вернул бы пустой массив.
  return { $eq: [`$$entry.${path}`, parsed.value] };
}

/**
 * Первая подходящая строка справочника (credit или studio) любого фильма.
 * $limit: 1 стоит до $project: имя и профиль одинаковы во всех снимках, а
 * сортировать ради «самого свежего» нечего — даты у credit нет.
 */
async function findDirectoryEntry(match, parsed, directory) {
  const [row] = await Film.aggregate([
    { $match: match },
    { $limit: 1 },
    {
      $project: {
        _id: 0,
        entry: {
          $arrayElemAt: [
            {
              $filter: {
                input: `$${directory.arrayField}`,
                as: 'entry',
                cond: entryCondition(parsed, directory)
              }
            },
            0
          ]
        }
      }
    }
  ]).option({ allowDiskUse: true });

  return row?.entry || null;
}

/**
 * Фильмография: карточки в формате каталога и честная пагинация.
 * Сортировка по году убывания — единственный осмысленный порядок без дат
 * добавления: у фильма нет «даты роли». _id добивает порядок при равных годах,
 * иначе страницы могли бы переставляться между запросами.
 */
async function listDirectoryFilms(match, req, paging) {
  const [films, total] = await Promise.all([
    Film.aggregate([
      { $match: match },
      { $sort: { year: -1, _id: 1 } },
      { $skip: paging.skip },
      { $limit: paging.limit },
      { $project: FILM_CARD_PROJECTION }
    ]).option({ allowDiskUse: true }),
    Film.countDocuments(match)
  ]);

  return {
    items: films.map(film => withPosterUrl(shapeFilmAggregates(film), req)),
    pagination: paginationMeta({ page: paging.page, limit: paging.limit, total })
  };
}

/**
 * Поиск персон по имени среди credits. Группировка по (personId, tmdbId, name)
 * склеивает одного человека из разных фильмов; имени без идентификаторов тоже
 * находится место — ссылку на такую персону фронт не построит, но покажет имя.
 */
async function searchPersons(rawQuery, limit) {
  const query = typeof rawQuery === 'string' ? rawQuery.trim().slice(0, SEARCH_QUERY_MAX) : '';
  if (!query) return [];

  const rows = await Film.aggregate([
    { $unwind: '$credits' },
    {
      $match: {
        'credits.name': { $regex: escapeRegex(query), $options: 'i' }
      }
    },
    {
      $group: {
        _id: {
          personId: '$credits.personId',
          tmdbId: '$credits.tmdbPersonId',
          name: '$credits.name'
        },
        profilePath: { $first: '$credits.profilePath' }
      }
    },
    // Детерминированный порядок: иначе две страницы поиска могут пересечься.
    { $sort: { '_id.name': 1, '_id.tmdbId': 1 } },
    { $limit: limit }
  ]).option({ allowDiskUse: true });

  return rows.map(row => {
    const tmdbId = row._id?.tmdbId ?? null;
    const objectId = row._id?.personId ? String(row._id.personId) : null;

    return {
      id: objectId || (tmdbId ? String(tmdbId) : null),
      tmdbId,
      name: row._id?.name || '',
      profilePath: row.profilePath || ''
    };
  });
}

module.exports = {
  PERSON_DIRECTORY,
  STUDIO_DIRECTORY,
  parseDirectoryId,
  directoryMatch,
  findDirectoryEntry,
  listDirectoryFilms,
  searchPersons
};

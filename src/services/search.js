// Единый поиск по фильмам, людям и студиям.
//
// Контракт:
//   GET /api/search?q=&limit=8  -> { films, persons, studios, total, took }
//   GET /api/search/suggest?q=  -> { items, took } (кэш 60 с, до 6 подсказок)
//
// DECISION: поиск не переписывает коллекцию во вторую поисковую систему.
// Для 1k фильмов обычный Mongo + индексы даёт p95 заметно ниже бюджета, а
// Atlas Search добавил бы зависимость от облака и внешний сервис. Как перейти
// на Atlas — описано в README миграции 008.
//
// DECISION: ранжирование — tier совпадения, а не оценка «похожести».
// exact (0) > prefix (1) > substring (2) > опечатка (3) > фильмы человека из
// credits (4). Внутри tier — популярность (stats.votesCount), затем год и
// название: без последних двух выдача между запросами переставлялась бы.

const Film = require('../models/Film');
const Person = require('../models/Person');
const Studio = require('../models/Studio');
const { withPosterUrl } = require('../utils/poster');
const {
  normalizeSearchText,
  queryVariants,
  escapeRegex,
  matchesFuzzy,
  fuzzyPrefixes,
  FUZZY_WORD_MIN
} = require('../utils/searchText');

const SEARCH_LIMIT_DEFAULT = 8;
const SEARCH_LIMIT_MAX = 20;
const PERSON_LIMIT_MAX = 5;
const STUDIO_LIMIT_MAX = 3;
const CREDIT_FILMS_LIMIT = 5;

// Пул кандидатов ограничен: нечёткое сравнение идёт в JS, а не в Mongo, поэтому
// цена запроса определяется не размером коллекции, а этим числом.
const TITLE_POOL = 120;
const PERSON_POOL = 40;
const STUDIO_POOL = 30;
const FUZZY_POOL = 400;

const TITLE_TIER = Object.freeze({ exact: 0, prefix: 1, substring: 2, fuzzy: 3 });
const CREDIT_TIER = 4;

// Ровно то, что нужно строке результата: без description/credits/media и без
// createdBy. titleLower/originalTitleLower участвуют только в ранжировании.
const FILM_SEARCH_PROJECTION = Object.freeze({
  title: 1,
  year: 1,
  posterPath: 1,
  poster: 1,
  titleLower: 1,
  originalTitleLower: 1,
  'stats.averageCombined': 1,
  'stats.votesCount': 1
});

const PERSON_SEARCH_PROJECTION = Object.freeze({
  tmdbId: 1,
  name: 1,
  originalName: 1,
  profilePath: 1,
  knownForDepartment: 1,
  nameLower: 1
});

const SUGGEST_TTL_MS = 60 * 1000;
const SUGGEST_CACHE_MAX = 500;
const suggestCache = new Map();

function clampLimit(raw) {
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return SEARCH_LIMIT_DEFAULT;
  return Math.min(SEARCH_LIMIT_MAX, Math.max(1, parsed));
}

// Фильтры фильмов для поиска — тот же контракт, что у GET /api/films:
// genre/yearFrom/yearTo/rated (1 — есть оценки, 0 — без оценок, 2 — больше
// одной оценки), плюс явный порог minVotes. Поиск по людям и студиям они не
// ограничивают: это фильтр выдачи фильмов, а не всего ответа.
function parseFilmFilter(query = {}) {
  const filter = {};
  const genre = String(query.genre || '').trim().slice(0, 80);
  if (genre) filter.genres = genre;

  const yearFrom = parseInt(query.yearFrom, 10);
  const yearTo = parseInt(query.yearTo, 10);
  if (Number.isFinite(yearFrom) || Number.isFinite(yearTo)) {
    filter.year = {};
    if (Number.isFinite(yearFrom)) filter.year.$gte = yearFrom;
    if (Number.isFinite(yearTo)) filter.year.$lte = yearTo;
  }

  const ratedParam = String(query.rated || '').toLowerCase();
  let minVotes = null;
  if (['1', 'with', 'rated'].includes(ratedParam)) minVotes = 1;
  else if (['2', 'many', 'more'].includes(ratedParam)) minVotes = 2;
  else if (['0', 'without', 'unrated'].includes(ratedParam)) {
    filter['stats.votesCount'] = { $in: [0, null] };
  }

  const rawMinVotes = parseInt(query.minVotes, 10);
  if (Number.isFinite(rawMinVotes) && rawMinVotes > 0) {
    minVotes = Math.min(Math.max(minVotes || 0, rawMinVotes), 100000);
  }
  if (minVotes !== null) {
    filter['stats.votesCount'] = { $gte: minVotes };
  }

  return filter;
}

function combineFilter(condition, filmFilter) {
  if (!filmFilter || Object.keys(filmFilter).length === 0) return condition;
  return condition ? { $and: [condition, filmFilter] } : filmFilter;
}

function escapeValue(value) {
  return escapeRegex(value);
}

// Один $or на поле и набор вариантов. anchor=true — префикс (индекс), иначе
// подстрока (полный скан, поэтому вызывается только когда префикс недобрал).
function regexCondition(field, variants, anchor) {
  return {
    $or: variants.map(value => ({
      [field]: { $regex: `${anchor ? '^' : ''}${escapeValue(value)}` }
    }))
  };
}

function fieldsOr(fields, variants, anchor) {
  const conditions = [];
  for (const field of fields) {
    for (const value of variants) {
      conditions.push({ [field]: { $regex: `${anchor ? '^' : ''}${escapeValue(value)}` } });
    }
  }
  return { $or: conditions };
}

function wordPrefixCondition(field, prefixes, options) {
  // Опечатка может быть во втором слове («Кристофер Нолан» → «ноолан»), поэтому
  // пул ограничивается началом любого слова, а не началом строки.
  const regex = `(^|\\s)(?:${prefixes.map(escapeValue).join('|')})`;
  return { [field]: options ? { $regex: regex, $options: options } : { $regex: regex } };
}

function filmTier(film, variants) {
  const fields = [film.titleLower, film.originalTitleLower]
    .map(normalizeSearchText)
    .filter(Boolean);

  let best = Infinity;
  for (const field of fields) {
    for (const variant of variants) {
      if (field === variant) return TITLE_TIER.exact;
      if (field.startsWith(variant)) best = Math.min(best, TITLE_TIER.prefix);
      else if (field.includes(variant)) best = Math.min(best, TITLE_TIER.substring);
      else if (matchesFuzzy(field, variant)) best = Math.min(best, TITLE_TIER.fuzzy);
    }
  }
  return best;
}

function popularityOf(film) {
  return Number(film?.stats?.votesCount) || 0;
}

function compareFilmRank(a, b) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  const votes = popularityOf(b.film) - popularityOf(a.film);
  if (votes !== 0) return votes;
  const year = (Number(b.film.year) || 0) - (Number(a.film.year) || 0);
  if (year !== 0) return year;
  return String(a.film.title || '').localeCompare(String(b.film.title || ''), 'ru');
}

function shapeFilm(film, req) {
  return withPosterUrl({
    _id: film._id,
    title: film.title || '',
    year: film.year ?? null,
    posterPath: film.posterPath || '',
    poster: film.poster || '',
    averageCombined: film.stats?.averageCombined ?? null
  }, req);
}

function shapePerson(person) {
  const tmdbId = person.tmdbId ?? null;
  return {
    id: person._id ? String(person._id) : (tmdbId ? String(tmdbId) : null),
    tmdbId,
    name: person.name || '',
    originalName: person.originalName || '',
    profilePath: person.profilePath || '',
    department: person.department || person.knownForDepartment || ''
  };
}

function shapeStudio(studio) {
  const tmdbId = studio.tmdbId ?? null;
  return {
    id: studio._id ? String(studio._id) : (tmdbId ? String(tmdbId) : null),
    tmdbId,
    name: studio.name || '',
    logoPath: studio.logoPath || '',
    country: studio.country || ''
  };
}

/**
 * Кандидаты по названию: exact + prefix одним заходом, подстрока — только если
 * прямые совпадения не добрали лимит. Так обычный запрос с популярным префиксом
 * не платит за неиндексируемый regex.
 */
async function findTitleFilms(variants, limit, filmFilter = null) {
  const fields = ['titleLower', 'originalTitleLower'];
  const exact = combineFilter({
    $or: fields.flatMap(field => ([{ [field]: { $in: variants } }]))
  }, filmFilter);

  const [exactRows, prefixRows] = await Promise.all([
    Film.find(exact).select(FILM_SEARCH_PROJECTION).limit(TITLE_POOL).lean(),
    Film.find(combineFilter(fieldsOr(fields, variants, true), filmFilter))
      .select(FILM_SEARCH_PROJECTION)
      .limit(TITLE_POOL)
      .lean()
  ]);

  const byId = new Map();
  for (const film of [...exactRows, ...prefixRows]) {
    byId.set(String(film._id), film);
  }

  if (byId.size < limit) {
    const substringRows = await Film.find(combineFilter(fieldsOr(fields, variants, false), filmFilter))
      .select(FILM_SEARCH_PROJECTION)
      .limit(TITLE_POOL)
      .lean();
    for (const film of substringRows) byId.set(String(film._id), film);
  }

  return rankTitleFilms([...byId.values()], variants, limit);
}

function rankTitleFilms(films, variants, limit) {
  return films
    .map(film => ({ film, tier: filmTier(film, variants) }))
    .filter(row => row.tier !== Infinity)
    .sort(compareFilmRank)
    .slice(0, limit);
}

/**
 * Опечатки. Пул берётся по префиксу первых трёх символов (индекс), а если по
 * нему не нашлось — по двум: «атрица»/«ноолан» теряют символ в начале слова, и
 * трёхбуквенный префикс уже не совпадает. Оба пула ограничены FUZZY_POOL.
 */
async function findFuzzyFilms(variants, limit, excludeIds, filmFilter = null) {
  const fields = ['titleLower', 'originalTitleLower'];
  const longVariants = variants.filter(value => value.length >= FUZZY_WORD_MIN);
  if (longVariants.length === 0) return [];

  const collect = async prefixes => {
    const rows = await Film.find(combineFilter(fieldsOr(fields, prefixes, true), filmFilter))
      .select(FILM_SEARCH_PROJECTION)
      .limit(FUZZY_POOL)
      .lean();

    return rows
      .filter(film => !excludeIds.has(String(film._id)))
      .filter(film => fields.some(field => (
        longVariants.some(variant => matchesFuzzy(film[field], variant))
      )));
  };

  let rows = await collect(fuzzyPrefixes(longVariants, 3));
  if (rows.length === 0) {
    const fallback = [...new Set(longVariants.map(value => value.slice(0, 2)))];
    rows = await collect(fallback);
  }

  return rankTitleFilms(rows, variants, limit);
}

/**
 * Люди из справочника Person. Группируем по tier и имени. Если справочник ещё
 * не заполнен (P8 не выполнен), вызывающий код уходит в fallback по credits —
 * ровно как страница персоны (creditDirectory.js).
 */
async function findDirectoryPersons(variants, limit) {
  const [exactRows, prefixRows] = await Promise.all([
    Person.find({ nameLower: { $in: variants } })
      .select(PERSON_SEARCH_PROJECTION)
      .limit(PERSON_POOL)
      .lean(),
    Person.find(regexCondition('nameLower', variants, true))
      .select(PERSON_SEARCH_PROJECTION)
      .limit(PERSON_POOL)
      .lean()
  ]);

  let rows = dedupeByKey([...exactRows, ...prefixRows]);
  if (rows.length < limit) {
    const substringRows = await Person.find(regexCondition('nameLower', variants, false))
      .select(PERSON_SEARCH_PROJECTION)
      .limit(PERSON_POOL)
      .lean();
    rows = dedupeByKey([...rows, ...substringRows]);
  }

  if (rows.length < limit) {
    const fuzzyRows = await findFuzzyPersons(variants);
    rows = dedupeByKey([...rows, ...fuzzyRows]);
  }

  return rankPersons(rows, variants, limit);
}

function personTier(person, variants) {
  const name = normalizeSearchText(person.nameLower ?? person.name);
  if (!name) return Infinity;

  let best = Infinity;
  for (const variant of variants) {
    if (name === variant) return 0;
    if (name.startsWith(variant)) best = Math.min(best, 1);
    else if (name.includes(variant)) best = Math.min(best, 2);
    else if (matchesFuzzy(name, variant)) best = Math.min(best, 3);
  }
  return best;
}

function rankPersons(persons, variants, limit) {
  return persons
    .map(person => ({ person, tier: personTier(person, variants) }))
    .filter(row => row.tier !== Infinity)
    .sort((a, b) => (
      a.tier - b.tier || String(a.person.name || '').localeCompare(String(b.person.name || ''), 'ru')
    ))
    .slice(0, limit)
    .map(row => row.person);
}

function dedupeByKey(rows) {
  const seen = new Set();
  const result = [];
  for (const row of rows) {
    const key = String(row.tmdbId ?? row._id ?? row.name);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(row);
  }
  return result;
}

/**
 * Нечёткий пул имён: кандидаты по началу любого слова (3 символа, затем 2),
 * сравнение — в JS. Пул ограничен FUZZY_POOL, поэтому стоимость не зависит от
 * размера справочника. Fallback по credits объявлен отдельной функцией ниже.
 */
async function findFuzzyPersons(variants) {
  const longVariants = variants.filter(value => value.length >= FUZZY_WORD_MIN);
  if (!longVariants.length) return [];

  let pool = [];
  for (const length of [3, 2]) {
    const prefixes = [...new Set(longVariants.map(value => value.slice(0, length)))];
    const rows = await Person.find(wordPrefixCondition('nameLower', prefixes))
      .select(PERSON_SEARCH_PROJECTION)
      .limit(FUZZY_POOL)
      .lean();
    pool = dedupeByKey([...pool, ...rows]);
    if (pool.some(person => longVariants.some(value => matchesFuzzy(person.nameLower ?? person.name, value)))) {
      break;
    }
  }

  return pool.filter(person => longVariants.some(value => matchesFuzzy(person.nameLower ?? person.name, value)));
}

async function findCreditPersons(variants, limit) {
  const regexes = variants.map(value => new RegExp(escapeValue(value), 'i'));

  const rows = await Film.aggregate([
    { $unwind: '$credits' },
    { $match: { $or: regexes.map(regex => ({ 'credits.name': regex })) } },
    {
      $group: {
        _id: {
          personId: '$credits.personId',
          tmdbId: '$credits.tmdbPersonId',
          name: '$credits.name',
          originalName: '$credits.originalName',
          profilePath: '$credits.profilePath',
          department: '$credits.department'
        }
      }
    },
    { $limit: PERSON_POOL }
  ]).option({ allowDiskUse: true });

  const persons = rows.map(row => ({
    _id: row._id?.personId || null,
    tmdbId: row._id?.tmdbId ?? null,
    name: row._id?.name || '',
    originalName: row._id?.originalName || '',
    profilePath: row._id?.profilePath || '',
    department: row._id?.department || ''
  }));

  if (persons.length === 0) {
    return rankPersons(await findFuzzyCreditPersons(variants), variants, limit);
  }
  return rankPersons(persons, variants, limit);
}

async function findFuzzyCreditPersons(variants) {
  const longVariants = variants.filter(value => value.length >= FUZZY_WORD_MIN);
  if (!longVariants.length) return [];

  // Сравнение — тем же matchesFuzzy, что и у справочника Person.
  let pool = [];
  for (const length of [3, 2]) {
    const prefixes = [...new Set(longVariants.map(value => value.slice(0, length)))];
    const rows = await Film.aggregate([
      { $unwind: '$credits' },
      { $match: wordPrefixCondition('credits.name', prefixes, 'i') },
      { $limit: FUZZY_POOL },
      {
        $group: {
          _id: {
            personId: '$credits.personId',
            tmdbId: '$credits.tmdbPersonId',
            name: '$credits.name',
            originalName: '$credits.originalName',
            profilePath: '$credits.profilePath',
            department: '$credits.department'
          }
        }
      },
      { $limit: PERSON_POOL }
    ]).option({ allowDiskUse: true });

    const persons = rows.map(row => ({
      _id: row._id?.personId || null,
      tmdbId: row._id?.tmdbId ?? null,
      name: row._id?.name || '',
      originalName: row._id?.originalName || '',
      profilePath: row._id?.profilePath || '',
      department: row._id?.department || ''
    }));

    pool = dedupeByKey([...pool, ...persons]);
    if (pool.some(person => longVariants.some(value => matchesFuzzy(person.name, value)))) {
      break;
    }
  }

  return pool.filter(person => longVariants.some(value => matchesFuzzy(person.name, value)));
}

async function findPersons(variants, limit) {
  const fromDirectory = await findDirectoryPersons(variants, limit);
  if (fromDirectory.length > 0) return fromDirectory;
  return findCreditPersons(variants, limit);
}

/**
 * Фильмы человека: сначала по идентификаторам (индекс credits.tmdbPersonId /
 * personId), затем по имени — для ещё не разрешённых credit-строк.
 */
async function findFilmsByPersons(persons, limit, excludeIds, filmFilter = null) {
  if (!persons.length) return [];

  const tmdbIds = persons.map(person => person.tmdbId).filter(Number.isInteger);
  const objectIds = persons
    .map(person => person._id)
    .filter(id => id && typeof id === 'object' && String(id).match(/^[0-9a-f]{24}$/i));
  const names = persons.map(person => person.name).filter(Boolean);

  const conditions = [];
  if (tmdbIds.length) conditions.push({ 'credits.tmdbPersonId': { $in: tmdbIds } });
  if (objectIds.length) conditions.push({ 'credits.personId': { $in: objectIds } });
  if (names.length) conditions.push({ 'credits.name': { $in: names } });
  if (!conditions.length) return [];

  const rows = await Film.find(combineFilter({ $or: conditions }, filmFilter))
    .select(FILM_SEARCH_PROJECTION)
    .sort({ 'stats.votesCount': -1 })
    .limit(CREDIT_FILMS_LIMIT + excludeIds.size + limit)
    .lean();

  return rows
    .filter(film => !excludeIds.has(String(film._id)))
    .slice(0, Math.min(limit, CREDIT_FILMS_LIMIT))
    .map(film => ({ film, tier: CREDIT_TIER }));
}

/**
 * Студии. Отдельного nameLower у Studio нет: справочник маленький, и
 * регистронезависимый regex по нему дешевле, чем ещё одно денормализованное
 * поле и миграция. Если справочник пуст — fallback по Film.studios.
 */
async function findDirectoryStudios(variants, limit) {
  const regexes = variants.map(value => new RegExp(
    `${escapeValue(value)}`,
    'i'
  ));

  const rows = await Studio.find({
    $or: regexes.map(regex => ({ name: regex }))
  })
    .limit(STUDIO_POOL)
    .lean();

  const ranked = rankStudios(rows, variants, limit);
  if (ranked.length < limit) {
    return rankStudios([...rows, ...await findFuzzyStudios(variants)], variants, limit);
  }
  return ranked;
}

function studioTier(studio, variants) {
  const name = normalizeSearchText(studio.name);
  if (!name) return Infinity;

  let best = Infinity;
  for (const variant of variants) {
    if (name === variant) return 0;
    if (name.startsWith(variant)) best = Math.min(best, 1);
    else if (name.includes(variant)) best = Math.min(best, 2);
    else if (matchesFuzzy(name, variant)) best = Math.min(best, 3);
  }
  return best;
}

function rankStudios(studios, variants, limit) {
  return studios
    .map(studio => ({ studio, tier: studioTier(studio, variants) }))
    .filter(row => row.tier !== Infinity)
    .sort((a, b) => (
      a.tier - b.tier || String(a.studio.name || '').localeCompare(String(b.studio.name || ''), 'ru')
    ))
    .slice(0, limit)
    .map(row => row.studio);
}

async function findFuzzyStudios(variants) {
  const longVariants = variants.filter(value => value.length >= FUZZY_WORD_MIN);
  if (!longVariants.length) return [];

  let pool = [];
  for (const length of [3, 2]) {
    const prefixes = [...new Set(longVariants.map(value => value.slice(0, length)))];
    const rows = await Studio.find(wordPrefixCondition('name', prefixes, 'i'))
      .limit(FUZZY_POOL)
      .lean();
    pool = [...pool, ...rows];
    if (pool.some(studio => longVariants.some(value => matchesFuzzy(studio.name, value)))) break;
  }

  return pool.filter(studio => longVariants.some(value => matchesFuzzy(studio.name, value)));
}

async function findCreditStudios(variants, limit) {
  const regexes = variants.map(value => new RegExp(escapeValue(value), 'i'));
  const rows = await Film.aggregate([
    { $unwind: '$studios' },
    { $match: { $or: regexes.map(regex => ({ 'studios.name': regex })) } },
    {
      $group: {
        _id: {
          studioId: '$studios.studioId',
          tmdbId: '$studios.tmdbId',
          name: '$studios.name',
          logoPath: '$studios.logoPath',
          country: '$studios.country'
        }
      }
    },
    { $limit: STUDIO_POOL }
  ]).option({ allowDiskUse: true });

  const studios = rows.map(row => ({
    _id: row._id?.studioId || null,
    tmdbId: row._id?.tmdbId ?? null,
    name: row._id?.name || '',
    logoPath: row._id?.logoPath || '',
    country: row._id?.country || ''
  }));

  return rankStudios(studios, variants, limit);
}

async function findStudios(variants, limit) {
  const fromDirectory = await findDirectoryStudios(variants, limit);
  if (fromDirectory.length > 0) return fromDirectory;
  return findCreditStudios(variants, limit);
}

/**
 * Полный поиск. Тяжёлые стадии (подстрока, опечатки, credits) включаются только
 * если прямой поиск не добрал лимит — так типичный запрос остаётся в трёх
 * индексных выборках.
 */
async function searchAll(rawQuery, {
  limit = SEARCH_LIMIT_DEFAULT,
  req = null,
  filmFilter = null
} = {}) {
  const startedAt = process.hrtime.bigint();
  const variants = queryVariants(rawQuery);
  const personLimit = Math.min(limit, PERSON_LIMIT_MAX);
  const studioLimit = Math.min(limit, STUDIO_LIMIT_MAX);

  const allPersonsPromise = findPersons(variants, PERSON_POOL);
  const [titleRows, allPersons, studios] = await Promise.all([
    findTitleFilms(variants, limit, filmFilter),
    allPersonsPromise,
    findStudios(variants, studioLimit)
  ]);
  const persons = allPersons.slice(0, personLimit);

  const films = [...titleRows];
  const seen = new Set(films.map(row => String(row.film._id)));

  if (films.length < limit) {
    const fuzzyRows = await findFuzzyFilms(variants, limit - films.length, seen, filmFilter);
    for (const row of fuzzyRows) {
      const key = String(row.film._id);
      if (seen.has(key)) continue;
      seen.add(key);
      films.push(row);
    }
  }

  // Фильмы человека ищем по его совпадению с запросом, а не по уже усечённой
  // секции «Люди»: иначе шестой Нолан в выдаче людей выпал бы из фильмов.
  if (films.length < limit) {
    const creditRows = await findFilmsByPersons(allPersons, limit - films.length, seen, filmFilter);
    for (const row of creditRows) {
      const key = String(row.film._id);
      if (seen.has(key)) continue;
      seen.add(key);
      films.push(row);
    }
  }

  const ranked = films.sort(compareFilmRank).slice(0, limit).map(row => row.film);
  const took = Number(process.hrtime.bigint() - startedAt) / 1e6;

  const shapedPersons = persons.map(shapePerson).filter(person => person.id);
  const shapedStudios = studios.map(shapeStudio).filter(studio => studio.id);

  return {
    films: ranked.map(film => shapeFilm(film, req)),
    persons: shapedPersons,
    studios: shapedStudios,
    total: ranked.length + shapedPersons.length + shapedStudios.length,
    took: Math.round(took)
  };
}

/**
 * Подсказки: только названия фильмов и имена людей, до шести, с кэшем 60 с.
 * Кэш хранит Promise, а не результат: два одновременных запроса на холодном
 * ключе не запускают две агрегации (тот же приём, что у фасетов каталога).
 */
async function computeSuggest(rawQuery) {
  const startedAt = process.hrtime.bigint();
  const variants = queryVariants(rawQuery);

  const [filmRows, personRows] = await Promise.all([
    Film.find(fieldsOr(['titleLower', 'originalTitleLower'], variants, true))
      .select({ title: 1, year: 1, posterPath: 1 })
      .limit(6)
      .lean(),
    findPersons(variants, 6)
  ]);

  const items = [];
  const seen = new Set();

  for (const film of filmRows) {
    const label = film.title || '';
    if (!label || seen.has(`film:${label}`)) continue;
    seen.add(`film:${label}`);
    items.push({ type: 'film', id: String(film._id), label, meta: film.year ?? null });
  }

  for (const person of personRows) {
    const label = person.name || '';
    const shaped = shapePerson(person);
    if (!shaped.id || !label || seen.has(`person:${label}`)) continue;
    seen.add(`person:${label}`);
    items.push({ type: 'person', id: shaped.id, label, meta: person.department || '' });
  }

  return {
    items: items.slice(0, 6),
    took: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6)
  };
}

function getSuggest(rawQuery) {
  const key = normalizeSearchText(rawQuery);
  const now = Date.now();
  const cached = suggestCache.get(key);

  if (cached && cached.expiresAt > now) return cached.promise;
  // Просроченную запись удаляем сразу: reject внутри промиса иначе оставил бы
  // в Map ключ, который никто не перезапишет до следующего запроса.
  if (cached) suggestCache.delete(key);

  const promise = computeSuggest(rawQuery).catch(error => {
    suggestCache.delete(key);
    throw error;
  });

  suggestCache.set(key, { promise, expiresAt: now + SUGGEST_TTL_MS });

  // Простейшее ограничение памяти: Map хранит порядок вставки, поэтому первым
  // уходит самый старый ключ.
  if (suggestCache.size > SUGGEST_CACHE_MAX) {
    const oldest = suggestCache.keys().next().value;
    if (oldest !== undefined && oldest !== key) suggestCache.delete(oldest);
  }

  return promise;
}

function clearSuggestCache() {
  suggestCache.clear();
}

// Кэш полного поиска: подсказки в пикере/каталоге часто повторяют один и тот
// же запрос (возврат в поле, повторный ввод, несколько вкладок). TTL короткий,
// как у suggest, память ограничена, ключ включает origin — URL постеров в
// ответе зависят от хоста запроса. Как и у suggest, кэшируем Promise, чтобы
// параллельные одинаковые запросы не запускали расчёт дважды.
const SEARCH_CACHE_TTL_MS = 60 * 1000;
const SEARCH_CACHE_MAX = 300;
const searchCache = new Map();

function requestOriginForCache(req) {
  if (!req || typeof req.get !== 'function') return '';
  const host = req.get('host');
  if (!host) return '';
  return `${req.protocol || 'http'}://${host}`;
}

function searchCacheKey(rawQuery, { limit, req, filmFilter }) {
  return JSON.stringify([
    normalizeSearchText(rawQuery),
    limit,
    requestOriginForCache(req),
    filmFilter && Object.keys(filmFilter).length ? filmFilter : null
  ]);
}

function searchAllCached(rawQuery, options = {}) {
  const key = searchCacheKey(rawQuery, options);
  const now = Date.now();
  const cached = searchCache.get(key);

  if (cached && cached.expiresAt > now) return cached.promise;
  if (cached) searchCache.delete(key);

  const promise = searchAll(rawQuery, options).catch(error => {
    searchCache.delete(key);
    throw error;
  });

  searchCache.set(key, { promise, expiresAt: now + SEARCH_CACHE_TTL_MS });

  if (searchCache.size > SEARCH_CACHE_MAX) {
    const oldest = searchCache.keys().next().value;
    if (oldest !== undefined && oldest !== key) searchCache.delete(oldest);
  }

  return promise;
}

function clearSearchCache() {
  searchCache.clear();
}

module.exports = {
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  CREDIT_FILMS_LIMIT,
  clampLimit,
  parseFilmFilter,
  searchAll,
  searchAllCached,
  getSuggest,
  clearSuggestCache,
  clearSearchCache,
  // Экспорт для тестов ранжирования без базы.
  compareFilmRank,
  filmTier
};
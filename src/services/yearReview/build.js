'use strict';

// Расчёт снимка «Итогов года».
//
// DECISION: снимок считается только по полным оценкам, ставшим полными в
// календарном году (Rating.fullRatedAt), и по дневнику Watch за тот же год.
// Vibe-оценки не дают права на итоги и не попадают в категории. Оценки с
// weight: 0 (теневой бан) исключены из всех расчётов и публичных карточек.
//
// DECISION: «Год в цифрах» — объединение просмотров из дневника и полных
// оценок года. Если фильм полной оценкой отмечен, а записи Watch за год у него
// нет, он всё равно считается одним просмотром: оценка без дневника — это
// оценённый фильм, а не ноль. Повторные просмотры берутся из Watch как есть.
// Время = runtime × просмотры; фильм без runtime остаётся в счётчике фильмов
// и просмотров, но не в часах, поэтому часы всегда «≈» и сопровождаются
// покрытием (долей просмотров с известным runtime).

const mongoose = require('mongoose');
const Rating = require('../../models/Rating');
const Watch = require('../../models/Watch');
const Film = require('../../models/Film');
const FilmLike = require('../../models/FilmLike');
const { peopleForFilm } = require('../recommendations/tasteMap');

const REQUIRED_FULL_RATINGS = 10;
// DECISION: на старте проекта пользователей мало, поэтому порог 100 человек
// никогда не достигался. Персентиль считаем с 3 участников — этого достаточно,
// чтобы «верхние N%» не были сравнением с самим собой.
const MIN_USERS_FOR_PERCENTILE = 3;
const SNAPSHOT_VERSION = 2;

function round(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

function toObjectId(value) {
  if (value instanceof mongoose.Types.ObjectId) return value;
  return new mongoose.Types.ObjectId(String(value));
}

function yearRange(year) {
  const numeric = Number(year);
  const start = new Date(Date.UTC(numeric, 0, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(numeric + 1, 0, 1, 0, 0, 0, 0));
  return { start, end };
}

function fullRatingDateFilter(start, end) {
  return {
    $or: [
      { fullRatedAt: { $gte: start, $lt: end } },
      { fullRatedAt: null, createdAt: { $gte: start, $lt: end } },
      { fullRatedAt: { $exists: false }, createdAt: { $gte: start, $lt: end } }
    ]
  };
}

function effectiveFullRatedAt(rating) {
  const value = rating?.fullRatedAt || rating?.createdAt || null;
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

function isoOrNull(value) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * Персентиль активности по числу полных оценок за год.
 *
 * DECISION: N — все пользователи с хотя бы одной полной оценкой за год
 * (weight != 0). При N < MIN_USERS_FOR_PERCENTILE процент не показываем: на
 * базе из одного-двух человек «топ-1%» — это сравнение с самим собой. Ничьи
 * получают худшее место группы: aboveOrEqual включает всех с count >= моего,
 * поэтому при равенстве топ-процент не улучшается.
 */
function computePercentile(counts, myCount, { minUsers = MIN_USERS_FOR_PERCENTILE } = {}) {
  const list = (Array.isArray(counts) ? counts : [])
    .map(value => Number(value))
    .filter(value => Number.isFinite(value) && value > 0);
  const own = Number(myCount);
  const users = list.length;

  if (users < minUsers || !Number.isFinite(own) || own <= 0) {
    return { shown: false, topPercent: null, rank: null, users };
  }

  const aboveOrEqual = list.filter(value => value >= own).length;
  const topPercent = Math.min(100, Math.ceil((aboveOrEqual / users) * 100));
  return { shown: true, topPercent, rank: aboveOrEqual, users };
}

function filmSummary(rating, film) {
  return {
    filmId: String(rating.filmId),
    title: film?.title || 'Без названия',
    year: Number.isFinite(Number(film?.year)) ? Number(film.year) : null,
    posterPath: film?.posterPath || '',
    posterColor: film?.posterColor || '',
    genres: Array.isArray(film?.genres) ? film.genres.filter(Boolean) : [],
    combinedScore: round(rating.combinedScore, 1),
    technicalScore: round(rating.technicalScore, 1),
    vibe: round(rating.vibe, 1),
    fullRatedAt: isoOrNull(effectiveFullRatedAt(rating))
  };
}

function compareRatedFilms(a, b) {
  const byCombined = (b.combinedScore ?? 0) - (a.combinedScore ?? 0);
  if (byCombined !== 0) return byCombined;
  const byTechnical = (b.technicalScore ?? 0) - (a.technicalScore ?? 0);
  if (byTechnical !== 0) return byTechnical;
  const byVibe = (b.vibe ?? 0) - (a.vibe ?? 0);
  if (byVibe !== 0) return byVibe;
  const aDate = a.fullRatedAt ? Date.parse(a.fullRatedAt) : Infinity;
  const bDate = b.fullRatedAt ? Date.parse(b.fullRatedAt) : Infinity;
  if (aDate !== bDate) return aDate - bDate;
  return String(a.title).localeCompare(String(b.title), 'ru');
}

function median(numbers) {
  const list = numbers.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (list.length === 0) return null;
  const middle = Math.floor(list.length / 2);
  if (list.length % 2 === 1) return list[middle];
  return (list[middle - 1] + list[middle]) / 2;
}

function decadeOf(year) {
  const value = Number(year);
  if (!Number.isFinite(value) || value < 1800) return null;
  return Math.floor(value / 10) * 10;
}

function normalizeGenre(value) {
  return String(value || '').trim();
}

function directorsForFilm(film) {
  const result = [];
  const seen = new Set();
  const credits = Array.isArray(film?.credits) ? film.credits : [];
  const directors = credits
    .filter(credit => credit && credit.creditType === 'crew' && credit.job === 'Director')
    .slice(0, 2);

  for (const credit of directors) {
    const name = credit.name || credit.originalName;
    if (!name) continue;
    const key = `d:${credit.personId || credit.tmdbPersonId || name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ key, name: String(name) });
  }
  if (directors.length === 0 && film?.director) {
    const name = String(film.director);
    const key = `d:${name}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ key, name });
    }
  }
  return result;
}

function buildNumbers({ ratings, watches, filmsById }) {
  const watchByFilm = new Map();
  for (const watch of watches) {
    const key = String(watch.filmId);
    const entry = watchByFilm.get(key) || { count: 0, rewatches: 0 };
    entry.count += 1;
    if (watch.isRewatch) entry.rewatches += 1;
    watchByFilm.set(key, entry);
  }

  const ratedFilmIds = new Set(ratings.map(rating => String(rating.filmId)));
  const union = new Set([...watchByFilm.keys(), ...ratedFilmIds]);

  let views = 0;
  let watchesCount = 0;
  let impliedViews = 0;
  let knownViews = 0;
  let unknownViews = 0;
  let runtimeMinutes = 0;

  for (const filmId of union) {
    const watched = watchByFilm.get(filmId);
    const watchCount = watched ? watched.count : 0;
    watchesCount += watchCount;

    const filmViews = watchCount > 0 ? watchCount : 1;
    if (watchCount === 0 && ratedFilmIds.has(filmId)) impliedViews += 1;
    views += filmViews;

    const film = filmsById.get(filmId);
    const runtime = Number(film?.runtime);
    if (Number.isFinite(runtime) && runtime > 0) {
      runtimeMinutes += runtime * filmViews;
      knownViews += filmViews;
    } else {
      unknownViews += filmViews;
    }
  }

  const runtimeCoverage = views > 0 ? knownViews / views : 0;
  return {
    films: union.size,
    fullRatings: ratings.length,
    views,
    watches: watchesCount,
    impliedViews,
    hours: knownViews > 0 ? round(runtimeMinutes / 60, 1) : null,
    runtimeCoverage: round(runtimeCoverage, 3),
    runtimeCoveragePercent: Math.round(runtimeCoverage * 100),
    runtimeKnownViews: knownViews,
    runtimeUnknownViews: unknownViews
  };
}

function buildTopFilms(filmEntries) {
  return filmEntries
    .map(entry => entry.summary)
    .sort(compareRatedFilms)
    .slice(0, 5);
}

function buildGenres(filmEntries) {
  const acc = new Map();
  for (const entry of filmEntries) {
    const seen = new Set();
    for (const rawGenre of entry.film?.genres || []) {
      const genre = normalizeGenre(rawGenre);
      if (!genre || seen.has(genre)) continue;
      seen.add(genre);
      const current = acc.get(genre) || { genre, count: 0, scoreSum: 0, films: [] };
      current.count += 1;
      current.scoreSum += Number(entry.rating.combinedScore) || 0;
      current.films.push(entry.summary);
      acc.set(genre, current);
    }
  }

  const total = filmEntries.length || 1;
  const rows = [...acc.values()]
    .map(item => ({
      genre: item.genre,
      count: item.count,
      share: round(item.count / total, 2),
      averageCombined: round(item.scoreSum / item.count, 1),
      films: item.films.slice().sort(compareRatedFilms).slice(0, 5)
    }))
    .sort((a, b) =>
      b.count - a.count ||
      (b.averageCombined ?? 0) - (a.averageCombined ?? 0) ||
      a.genre.localeCompare(b.genre, 'ru')
    );

  if (rows.length === 0) return null;
  return {
    ...rows[0],
    runnersUp: rows.slice(1, 4)
  };
}

function buildPeople(filmEntries) {
  const acc = new Map();
  for (const entry of filmEntries) {
    for (const person of peopleForFilm(entry.film || {})) {
      const current = acc.get(person.key) || {
        key: person.key,
        name: person.name,
        role: person.role,
        count: 0,
        scoreSum: 0,
        films: []
      };
      current.count += 1;
      current.scoreSum += Number(entry.rating.combinedScore) || 0;
      current.films.push(entry.summary);
      acc.set(person.key, current);
    }
  }

  return [...acc.values()]
    .map(item => ({
      key: item.key,
      name: item.name,
      role: item.role,
      count: item.count,
      averageCombined: round(item.scoreSum / item.count, 1),
      films: item.films.slice().sort(compareRatedFilms).slice(0, 4)
    }))
    .sort((a, b) =>
      b.count - a.count ||
      (b.averageCombined ?? 0) - (a.averageCombined ?? 0) ||
      a.name.localeCompare(b.name, 'ru')
    )
    .slice(0, 5);
}

function buildEra(filmEntries) {
  const total = filmEntries.length || 1;
  const acc = new Map();
  for (const entry of filmEntries) {
    const decade = decadeOf(entry.film?.year);
    if (decade == null) continue;
    const current = acc.get(decade) || { count: 0, films: [] };
    current.count += 1;
    current.films.push(entry.summary);
    acc.set(decade, current);
  }
  const decades = [...acc.entries()]
    .map(([decade, item]) => ({
      decade,
      label: `${decade}-е`,
      count: item.count,
      share: round(item.count / total, 2),
      films: item.films.slice().sort(compareRatedFilms).slice(0, 5)
    }))
    .sort((a, b) => b.count - a.count || b.decade - a.decade);

  return {
    top: decades[0] || null,
    decades: decades.slice(0, 4)
  };
}

function buildCategories({ filmEntries, genreOfYear, watches, filmsById, ratingsById }) {
  // 1. «Исключение из правила»: лучший фильм года вне главного жанра.
  let exception = null;
  if (genreOfYear?.genre) {
    const outside = filmEntries
      .filter(entry => {
        const genres = (entry.film?.genres || []).map(normalizeGenre).filter(Boolean);
        return genres.length > 0 && !genres.includes(genreOfYear.genre);
      })
      .sort((a, b) => compareRatedFilms(a.summary, b.summary));
    if (outside[0]) {
      exception = {
        key: 'exception',
        title: 'Исключение из правила',
        film: outside[0].summary,
        ruleGenre: genreOfYear.genre,
        deltaFromRuleAverage: round(
          (outside[0].summary.combinedScore ?? 0) - (genreOfYear.averageCombined ?? 0),
          1
        )
      };
    }
  }

  // 2. «Режиссёр под микроскопом»: режиссёр, у которого за год 2+ полных
  // оценки; выбираем самого часто оцениваемого, потом по среднему баллу.
  let directorCategory = null;
  const directorAcc = new Map();
  for (const entry of filmEntries) {
    for (const director of directorsForFilm(entry.film)) {
      const current = directorAcc.get(director.key) || {
        key: director.key,
        name: director.name,
        films: [],
        scoreSum: 0
      };
      current.films.push(entry.summary);
      current.scoreSum += Number(entry.rating.combinedScore) || 0;
      directorAcc.set(director.key, current);
    }
  }
  const directors = [...directorAcc.values()]
    .filter(item => item.films.length >= 2)
    .map(item => ({
      key: item.key,
      name: item.name,
      count: item.films.length,
      averageCombined: round(item.scoreSum / item.films.length, 1),
      films: item.films.slice().sort(compareRatedFilms).slice(0, 5),
      bestFilm: item.films.slice().sort(compareRatedFilms)[0] || null
    }))
    .sort((a, b) =>
      b.count - a.count ||
      (b.averageCombined ?? 0) - (a.averageCombined ?? 0) ||
      a.name.localeCompare(b.name, 'ru')
    );
  if (directors[0]) {
    directorCategory = {
      key: 'director',
      title: 'Режиссёр под микроскопом',
      director: directors[0],
      count: directors[0].count,
      averageCombined: directors[0].averageCombined,
      films: directors[0].films,
      bestFilm: directors[0].bestFilm
    };
  }

  // 3. «На двух языках с залом»: самый заметный разрыв личной оценки с
  // оценкой зала (средним по полным оценкам фильма). Зал — только фильмы, у
  // которых набралось хотя бы 5 полных оценок, иначе среднее шумное.
  let twoLanguages = null;
  for (const entry of filmEntries) {
    const stats = entry.film?.stats;
    const audienceCount = Number(stats?.fullCount) || 0;
    const audienceScore = Number(stats?.averageCombined);
    const userScore = Number(entry.rating.combinedScore);
    if (audienceCount < 5 || !Number.isFinite(audienceScore) || audienceScore <= 0) continue;
    if (!Number.isFinite(userScore)) continue;
    const delta = round(userScore - audienceScore, 1);
    if (!twoLanguages || Math.abs(delta) > Math.abs(twoLanguages.delta)) {
      twoLanguages = {
        key: 'twoLanguages',
        title: 'На двух языках с залом',
        film: entry.summary,
        userScore: round(userScore, 1),
        audienceScore: round(audienceScore, 1),
        audienceCount,
        delta,
        direction: delta >= 0 ? 'above' : 'below'
      };
    }
  }

  // 4. «Ось года»: фильм, вокруг которого крутился год, — чаще всего
  // пересматриваемый по дневнику; при равенстве — с лучшей оценкой.
  let axis = null;
  const watchAcc = new Map();
  for (const watch of watches) {
    const key = String(watch.filmId);
    const current = watchAcc.get(key) || { count: 0, rewatches: 0 };
    current.count += 1;
    if (watch.isRewatch) current.rewatches += 1;
    watchAcc.set(key, current);
  }
  if (watchAcc.size > 0) {
    const candidates = [...watchAcc.entries()].map(([filmId, info]) => {
      const film = filmsById.get(filmId);
      const rating = ratingsById.get(filmId);
      return {
        filmId,
        title: film?.title || 'Без названия',
        year: Number.isFinite(Number(film?.year)) ? Number(film.year) : null,
        posterPath: film?.posterPath || '',
        posterColor: film?.posterColor || '',
        genres: Array.isArray(film?.genres) ? film.genres.filter(Boolean) : [],
        watches: info.count,
        rewatches: info.rewatches,
        combinedScore: rating ? round(rating.combinedScore, 1) : null
      };
    }).sort((a, b) =>
      b.watches - a.watches ||
      (b.combinedScore ?? -1) - (a.combinedScore ?? -1) ||
      a.title.localeCompare(b.title, 'ru')
    );
    if (candidates[0]) {
      axis = {
        key: 'axis',
        title: 'Ось года',
        film: candidates[0],
        watches: candidates[0].watches,
        rewatches: candidates[0].rewatches
      };
    }
  }

  // 5. «Что прощает любовь»: максимальная разница между вайбом и техникой
  // (обе шкалы приводим к 1–10): вайб тянет вверх, техника отстаёт.
  let loveForgives = null;
  for (const entry of filmEntries) {
    const rating = entry.rating;
    const vibe = Number(rating.vibe);
    const technical = Number(rating.technicalScore);
    if (!Number.isFinite(vibe) || !Number.isFinite(technical)) continue;
    const gap = round(vibe - technical / 10, 1);
    if (gap <= 0) continue;
    if (!loveForgives || gap > loveForgives.gap ||
        (gap === loveForgives.gap && vibe > loveForgives.vibe)) {
      loveForgives = {
        key: 'loveForgives',
        title: 'Что прощает любовь',
        film: entry.summary,
        vibe: round(vibe, 1),
        technicalScore: round(technical, 1),
        technicalTen: round(technical / 10, 1),
        gap
      };
    }
  }

  return {
    exception,
    director: directorCategory,
    twoLanguages,
    axis,
    loveForgives
  };
}

function buildNoHeart({ filmEntries, likedFilmIds, ratings }) {
  const unliked = filmEntries
    .filter(entry => !likedFilmIds.has(entry.summary.filmId))
    .map(entry => entry.summary)
    .sort(compareRatedFilms);

  if (unliked.length === 0) {
    return {
      state: 'all_liked',
      candidate: null,
      paradox: false
    };
  }

  const best = unliked[0];
  const medianTechnical = median(ratings.map(rating => Number(rating.technicalScore)));
  const paradox = Number(best.vibe) >= 9 &&
    Number.isFinite(medianTechnical) &&
    Number(best.technicalScore) > medianTechnical;

  return {
    state: 'no_heart',
    candidate: {
      ...best,
      paradox
    },
    paradox
  };
}

async function buildSnapshot({ userId, year, now = new Date() }) {
  const numericYear = Number(year);
  const { start, end } = yearRange(numericYear);
  const userObjectId = toObjectId(userId);

  const ratings = await Rating.find({
    userId: userObjectId,
    completeness: 'full',
    weight: { $ne: 0 },
    ...fullRatingDateFilter(start, end)
  })
    .select('filmId vibe technicalScore combinedScore fullRatedAt createdAt')
    .lean();

  const builtAt = new Date(now).toISOString();
  if (ratings.length < REQUIRED_FULL_RATINGS) {
    return {
      eligible: false,
      version: SNAPSHOT_VERSION,
      year: numericYear,
      threshold: REQUIRED_FULL_RATINGS,
      fullRatingsCount: ratings.length,
      builtAt
    };
  }

  const [watches, countRows, likes] = await Promise.all([
    Watch.find({
      userId: userObjectId,
      watchedAt: { $gte: start, $lt: end }
    })
      .select('filmId watchedAt isRewatch')
      .lean(),
    Rating.aggregate([
      {
        $match: {
          completeness: 'full',
          weight: { $ne: 0 },
          ...fullRatingDateFilter(start, end)
        }
      },
      { $group: { _id: '$userId', count: { $sum: 1 } } }
    ]),
    FilmLike.find({
      userId: userObjectId,
      filmId: { $in: ratings.map(rating => rating.filmId) },
      weight: { $ne: 0 }
    })
      .select('filmId addedAt')
      .lean()
  ]);

  const filmIds = new Set();
  for (const rating of ratings) filmIds.add(String(rating.filmId));
  for (const watch of watches) filmIds.add(String(watch.filmId));

  const films = await Film.find({ _id: { $in: [...filmIds].map(toObjectId) } })
    .select('title year posterPath posterColor genres director actors credits runtime stats')
    .lean();
  const filmsById = new Map(films.map(film => [String(film._id), film]));

  const ratingsById = new Map(ratings.map(rating => [String(rating.filmId), rating]));
  const likedFilmIds = new Set(likes.map(like => String(like.filmId)));

  const filmEntries = ratings
    .map(rating => {
      const film = filmsById.get(String(rating.filmId));
      return {
        rating,
        film,
        summary: filmSummary(rating, film)
      };
    })
    .sort((a, b) => compareRatedFilms(a.summary, b.summary));

  const numbers = buildNumbers({ ratings, watches, filmsById });
  const percentile = computePercentile(
    countRows.map(row => row.count),
    ratings.length
  );
  const topFilms = buildTopFilms(filmEntries);
  const genreOfYear = buildGenres(filmEntries);
  const people = buildPeople(filmEntries);
  const era = buildEra(filmEntries);
  const categories = buildCategories({
    filmEntries,
    genreOfYear,
    watches,
    filmsById,
    ratingsById
  });
  const noHeart = buildNoHeart({ filmEntries, likedFilmIds, ratings });

  return {
    eligible: true,
    version: SNAPSHOT_VERSION,
    year: numericYear,
    builtAt,
    threshold: REQUIRED_FULL_RATINGS,
    fullRatingsCount: ratings.length,
    numbers,
    activity: {
      fullRatings: ratings.length,
      usersCount: percentile.users,
      percentile
    },
    filmOfYear: topFilms[0] || null,
    podium: topFilms.slice(0, 3),
    topFilms,
    genreOfYear,
    people,
    era,
    categories,
    noHeart
  };
}

/**
 * Достраивает зависящее от текущего момента состояние карточки без сердечка.
 * Снимок хранит кандидата на момент сборки; если сердечко поставили позже,
 * публичная карточка показывает «сердечко появилось позже» с датой, а не
 * притворяется, что его нет.
 */
async function decorateSnapshot(snapshot, { userId } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  if (snapshot.eligible === false) return snapshot;

  const noHeart = snapshot.noHeart || { state: 'all_liked', candidate: null, paradox: false };
  if (!noHeart.candidate || !userId) return snapshot;

  const like = await FilmLike.findOne({
    userId: toObjectId(userId),
    filmId: toObjectId(noHeart.candidate.filmId),
    weight: { $ne: 0 }
  })
    .select('addedAt')
    .lean();

  const decoratedNoHeart = like
    ? {
        state: 'liked_later',
        candidate: noHeart.candidate,
        paradox: Boolean(noHeart.paradox ?? noHeart.candidate.paradox),
        likedAt: isoOrNull(like.addedAt),
        likedAtBuild: false
      }
    : {
        state: 'no_heart',
        candidate: noHeart.candidate,
        paradox: Boolean(noHeart.paradox ?? noHeart.candidate.paradox),
        likedAt: null,
        likedAtBuild: false
      };

  return {
    ...snapshot,
    noHeart: decoratedNoHeart
  };
}

module.exports = {
  REQUIRED_FULL_RATINGS,
  MIN_USERS_FOR_PERCENTILE,
  SNAPSHOT_VERSION,
  yearRange,
  fullRatingDateFilter,
  computePercentile,
  buildSnapshot,
  decorateSnapshot
};

'use strict';

// «Карта вкуса» для профиля: не рекомендации, а описание того, что человек уже
// оценил. Считается из тех же данных, что и profile.js (loadUserRatings), но
// намеренно проще: это витрина, а не модель. Никаких весов свежести и сжатий —
// пользователь должен узнать себя, а не увидеть результат IDF.
//
// Приватность: агрегаты только по собственным оценкам, эндпоинт авторизован,
// ответ отдаётся с Cache-Control: no-store. Кэш — внутрипроцессный, 5 минут,
// по userId: успеть показать новую оценку и не считать одно и то же на каждый
// переход в профиль.

const config = require('../../config/recommendations');
const { loadUserRatings } = require('./data');
const { tasteMapCache } = require('./cache');

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function decadeOf(year) {
  const value = Number(year);
  if (!Number.isFinite(value) || value < 1800) return null;
  return Math.floor(value / 10) * 10;
}

function decadeLabel(decade) {
  return `${decade}-е`;
}

/**
 * Люди одного фильма, которые идут в карту: режиссёры и главные актёры.
 * Больше 2 режиссёров и 4 актёров на фильм не берём: иначе эпизодическая роль
 * весит столько же, сколько главная.
 * @param {any} film
 * @returns {Array<{key: string, name: string, role: 'режиссёр'|'актёр'}>}
 */
function peopleForFilm(film) {
  const people = [];
  const seen = new Set();
  const credits = Array.isArray(film.credits) ? film.credits : [];

  const directors = credits
    .filter((credit) => credit && credit.creditType === 'crew' && credit.job === 'Director')
    .slice(0, 2);
  for (const credit of directors) {
    const name = credit.name || credit.originalName;
    if (!name) continue;
    const key = `d:${credit.personId || credit.tmdbPersonId || name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push({ key, name, role: 'режиссёр' });
  }
  if (directors.length === 0 && film.director) {
    const key = `d:${film.director}`;
    if (!seen.has(key)) {
      seen.add(key);
      people.push({ key, name: String(film.director), role: 'режиссёр' });
    }
  }

  const cast = credits
    .filter((credit) => credit && credit.creditType === 'cast')
    .sort((a, b) => (Number.isFinite(a.order) ? a.order : 99) - (Number.isFinite(b.order) ? b.order : 99))
    .slice(0, 4);
  for (const credit of cast) {
    const name = credit.name || credit.originalName;
    if (!name) continue;
    const key = `a:${credit.personId || credit.tmdbPersonId || name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push({ key, name, role: 'актёр' });
  }
  if (cast.length === 0 && Array.isArray(film.actors)) {
    for (const name of film.actors.slice(0, 4)) {
      if (!name) continue;
      const key = `a:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      people.push({ key, name: String(name), role: 'актёр' });
    }
  }

  return people;
}

/**
 * Средний балл одной оценки в шкале 0–10: комбинированный, если он есть,
 * иначе — вайб (у vibe-only комбинированного не существует).
 * @param {any} item
 * @returns {number|null}
 */
function scoreOf(item) {
  if (Number.isFinite(item.storedCombinedScore) && item.storedCombinedScore > 0) {
    return item.storedCombinedScore;
  }
  if (Number.isFinite(item.vibe)) return item.vibe;
  return null;
}

/**
 * Считает карту вкуса из уже загруженных оценок. Выделено отдельной функцией,
 * чтобы тесты могли проверить пустой профиль без базы.
 * @param {Array<any>} items результат loadUserRatings().items
 * @returns {object}
 */
function buildTasteMap(items = []) {
  const ratingsCount = items.length;
  const empty = {
    ratingsCount: 0,
    fullRatingsCount: 0,
    averageScore: null,
    averageVibe: null,
    genres: [],
    people: [],
    decades: [],
    generousGenre: null,
    strictGenre: null,
    minRatings: config.tasteMap.minRatings,
    remainingForPersonal: config.tasteMap.minRatings,
    generatedAt: new Date().toISOString(),
  };
  if (ratingsCount === 0) return empty;

  const genreAcc = new Map();
  const peopleAcc = new Map();
  const decadeAcc = new Map();
  let vibeSum = 0;
  let vibeCount = 0;
  let scoreSum = 0;
  let scoreCount = 0;
  let fullRatingsCount = 0;

  for (const item of items) {
    const film = item.film || {};
    const vibe = Number.isFinite(item.vibe) ? item.vibe : null;
    if (vibe != null) {
      vibeSum += vibe;
      vibeCount += 1;
    }
    const score = scoreOf(item);
    if (score != null) {
      scoreSum += score;
      scoreCount += 1;
    }
    if (item.completeness === 'full') fullRatingsCount += 1;

    for (const rawGenre of Array.isArray(film.genres) ? film.genres : []) {
      const genre = String(rawGenre).trim();
      if (!genre) continue;
      const current = genreAcc.get(genre) || { genre, count: 0, vibeSum: 0, vibeCount: 0 };
      current.count += 1;
      if (vibe != null) {
        current.vibeSum += vibe;
        current.vibeCount += 1;
      }
      genreAcc.set(genre, current);
    }

    for (const person of peopleForFilm(film)) {
      const current = peopleAcc.get(person.key) || { name: person.name, role: person.role, count: 0 };
      current.count += 1;
      peopleAcc.set(person.key, current);
    }

    const decade = decadeOf(film.year);
    if (decade) {
      decadeAcc.set(decade, (decadeAcc.get(decade) || 0) + 1);
    }
  }

  const genres = [...genreAcc.values()]
    .map((entry) => ({
      genre: entry.genre,
      count: entry.count,
      share: round(entry.count / ratingsCount, 2),
      averageVibe: entry.vibeCount > 0 ? round(entry.vibeSum / entry.vibeCount, 1) : null,
    }))
    .sort((a, b) => b.count - a.count || (b.averageVibe || 0) - (a.averageVibe || 0))
    .slice(0, config.tasteMap.topGenres);

  const people = [...peopleAcc.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'))
    .slice(0, config.tasteMap.topPeople);

  const decades = [...decadeAcc.entries()]
    .map(([decade, count]) => ({
      decade,
      label: decadeLabel(decade),
      count,
      share: round(count / ratingsCount, 2),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, config.tasteMap.topDecades);

  // «Щедрый» и «строгий» жанр — только по жанрам, где набралось достаточно
  // оценок: один фильм с вайбом 10 не делает драму любимым жанром.
  const eligible = [...genreAcc.values()].filter(
    (entry) => entry.vibeCount >= config.tasteMap.minGenreRatings
  );
  let generousGenre = null;
  let strictGenre = null;
  for (const entry of eligible) {
    const averageVibe = entry.vibeSum / entry.vibeCount;
    const candidate = { genre: entry.genre, averageVibe: round(averageVibe, 1), count: entry.count };
    if (!generousGenre || averageVibe > generousGenre.averageVibe) generousGenre = candidate;
    if (!strictGenre || averageVibe < strictGenre.averageVibe) strictGenre = candidate;
  }

  return {
    ratingsCount,
    fullRatingsCount,
    averageScore: scoreCount > 0 ? round(scoreSum / scoreCount, 2) : null,
    averageVibe: vibeCount > 0 ? round(vibeSum / vibeCount, 2) : null,
    genres,
    people,
    decades,
    generousGenre,
    strictGenre,
    minRatings: config.tasteMap.minRatings,
    remainingForPersonal: Math.max(0, config.tasteMap.minRatings - ratingsCount),
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Карта вкуса пользователя с кэшем на 5 минут.
 * @param {string} userId
 * @returns {Promise<object>}
 */
async function getTasteMap(userId) {
  const key = String(userId);
  const cached = tasteMapCache.get(key);
  if (cached) return { ...cached, cached: true };

  const { items } = await loadUserRatings(userId);
  const summary = buildTasteMap(items);
  tasteMapCache.set(key, summary);
  return { ...summary, cached: false };
}

module.exports = { getTasteMap, buildTasteMap, peopleForFilm };

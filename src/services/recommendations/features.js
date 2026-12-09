'use strict';

const config = require('../../config/recommendations');
const { normalizeGenre, normalizeText, personKey, personLabel } = require('./normalize');

const KIND_WEIGHT = config.features.weights;

// Служебные слова описания: используются только как fallback для бедных метаданных.
const DESCRIPTION_STOPWORDS = new Set([
  'этот', 'эта', 'это', 'эти', 'который', 'которая', 'которое', 'которые', 'после', 'перед',
  'когда', 'чтобы', 'своей', 'своих', 'свой', 'свою', 'себя', 'через', 'между', 'также',
  'герой', 'герои', 'героиня', 'история', 'фильм', 'фильма', 'фильме', 'фильму', 'жизни',
  'жизнь', 'мира', 'мир', 'года', 'году', 'годы', 'снова', 'просто', 'очень', 'более',
  'него', 'нему', 'ним', 'них', 'ими', 'всех', 'всей', 'всём', 'всем', 'этом', 'того',
  'только', 'даже', 'если', 'пока', 'ведь', 'хотя', 'будто', 'почти', 'вместе', 'против',
  'the', 'and', 'with', 'that', 'this', 'from', 'into', 'his', 'her', 'their', 'they',
  'when', 'after', 'before', 'about', 'while', 'film', 'movie', 'story', 'life',
]);

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Токен признака: ключ с неймспейсом, чтобы жанр «драма» и студия «Драма»
 * не склеивались.
 */
function makeToken(kind, rawKey, label, rawWeight) {
  return {
    key: `${kind}:${rawKey}`,
    kind,
    label,
    weight: rawWeight,
  };
}

/**
 * Извлекает персон из credits по ролям. Если credits нет — падаем на легаси
 * строки director/actors, которые заполнены почти везде.
 * @param {any} film
 * @param {string} role
 * @returns {Array<{ key: string, label: string, order?: number }>}
 */
function personsForRole(film, role) {
  const credits = Array.isArray(film?.credits) ? film.credits : [];
  const result = [];
  const seen = new Set();

  const push = (credit, fallbackLabel) => {
    const key = personKey(credit);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push({ key, label: personLabel(credit, fallbackLabel || key), order: credit.order });
  };

  for (const credit of credits) {
    if (!credit || typeof credit !== 'object') continue;
    if (role === 'director' && credit.creditType === 'crew' && credit.job === 'Director') {
      push(credit, 'режиссёр');
    } else if (role === 'writer' && credit.creditType === 'crew' && credit.job === 'Writer') {
      push(credit, 'сценарист');
    } else if (role === 'composer' && credit.creditType === 'crew' && credit.job === 'Original Music Composer') {
      push(credit, 'композитор');
    } else if (role === 'actor' && credit.creditType === 'cast') {
      push(credit, 'актёр');
    }
  }

  // Fallback на легаси-поля: строки, без tmdb id.
  if (result.length === 0) {
    if (role === 'director' && typeof film?.director === 'string' && film.director.trim()) {
      const label = film.director.trim();
      const name = normalizeText(label);
      if (name) result.push({ key: `name:${name}`, label });
    }
    if (role === 'actor' && Array.isArray(film?.actors)) {
      for (const actor of film.actors) {
        if (typeof actor !== 'string') continue;
        const label = actor.trim();
        const name = normalizeText(label);
        if (!name || seen.has(`name:${name}`)) continue;
        seen.add(`name:${name}`);
        result.push({ key: `name:${name}`, label });
      }
    }
  }

  if (role === 'actor') {
    return result
      .slice()
      .sort((a, b) => (Number.isFinite(a.order) ? a.order : 999) - (Number.isFinite(b.order) ? b.order : 999))
      .slice(0, config.features.maxCast);
  }
  if (role === 'writer') return result.slice(0, config.features.maxWriters);
  if (role === 'composer') return result.slice(0, config.features.maxComposers);
  return result.slice(0, config.features.maxDirectors);
}

/**
 * Признаки одного фильма: жанры, персоны по ролям, год, студии, язык.
 * Пропущенные поля не ломают расчёт — просто не дают токенов.
 * @param {any} film
 * @returns {object|null}
 */
function extractFilmFeatures(film) {
  if (!film || !film._id) return null;

  const genres = [];
  for (const genre of Array.isArray(film.genres) ? film.genres : []) {
    const key = normalizeGenre(genre);
    if (!key) continue;
    if (!genres.some((item) => item.key === key)) genres.push({ key, label: String(genre).trim() });
  }

  const directors = personsForRole(film, 'director');
  const writers = personsForRole(film, 'writer');
  const composers = personsForRole(film, 'composer');
  const actors = personsForRole(film, 'actor');

  const tokens = [];
  for (const genre of genres) tokens.push(makeToken('gen', genre.key, genre.label, KIND_WEIGHT.genre));
  for (const person of directors) tokens.push(makeToken('dir', person.key, person.label, KIND_WEIGHT.director));
  for (const person of writers) tokens.push(makeToken('wri', person.key, person.label, KIND_WEIGHT.writer));
  for (const person of composers) tokens.push(makeToken('cmp', person.key, person.label, KIND_WEIGHT.composer));
  for (const person of actors) tokens.push(makeToken('act', person.key, person.label, KIND_WEIGHT.actor));

  if (config.features.includeStudios && Array.isArray(film.studios)) {
    for (const studio of film.studios.slice(0, 2)) {
      const name = normalizeText(studio?.name);
      if (name) tokens.push(makeToken('std', name, studio.name, KIND_WEIGHT.studio));
    }
  }

  const year = Number(film.year);
  const hasYear = Number.isFinite(year) && year > 1880 && year < 2200;
  if (config.features.includeDecade && hasYear) {
    const decade = Math.floor(year / 10) * 10;
    tokens.push(makeToken('dec', String(decade), `${decade}-е`, KIND_WEIGHT.decade));
  }

  if (config.features.includeLanguage && typeof film.originalLanguage === 'string' && film.originalLanguage.trim()) {
    const language = normalizeText(film.originalLanguage);
    tokens.push(makeToken('lng', language, language, KIND_WEIGHT.language));
  }

  // Описание — только когда метаданные бедные: иначе это шум.
  if (tokens.length < 3 && typeof film.description === 'string') {
    const words = normalizeText(film.description).split(' ').filter((word) => word.length >= 5 && !DESCRIPTION_STOPWORDS.has(word));
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    for (const [word] of top) tokens.push(makeToken('desc', word, word, 0.12));
  }

  return {
    filmId: String(film._id),
    title: film.title || 'Без названия',
    year: hasYear ? year : null,
    genres,
    directors,
    writers,
    composers,
    actors,
    hasCredits: directors.length + writers.length + actors.length > 0,
    metaRichness: genres.length + directors.length + writers.length + actors.length,
    tokens,
  };
}

/**
 * IDF по каталогу: редкие признаки важнее частых. Один и тот же режиссёр
 * значит больше, чем «драма» у трети каталога.
 * @param {object[]} features
 * @returns {{ idf: Map<string, number>, size: number }}
 */
function buildIdf(features) {
  const df = new Map();
  for (const feature of features) {
    for (const token of feature.tokens) df.set(token.key, (df.get(token.key) || 0) + 1);
  }
  const size = Math.max(features.length, 1);
  const smoothing = config.features.idfSmoothing;
  const idf = new Map();
  for (const [key, count] of df) {
    idf.set(key, Math.log((size + smoothing) / (count + smoothing)) + 1);
  }
  return { idf, size };
}

/**
 * Вектор признаков с IDF и нормой для косинуса.
 * @param {object} feature
 * @param {Map<string, number>} idf
 * @returns {{ weights: Map<string, number>, norm: number, tokens: object[] }}
 */
function buildVector(feature, idf) {
  const weights = new Map();
  let norm = 0;
  const tokens = [];
  for (const token of feature.tokens) {
    const idfValue = idf.get(token.key) ?? 1;
    const value = token.weight * idfValue;
    if (!Number.isFinite(value) || value <= 0) continue;
    // Один и тот же токен дважды не должен удваивать вес.
    if (weights.has(token.key)) continue;
    weights.set(token.key, value);
    norm += value * value;
    tokens.push({ ...token, idf: Math.round(idfValue * 100) / 100, value: Math.round(value * 100) / 100 });
  }
  return { weights, norm: Math.sqrt(norm), tokens };
}

/**
 * Косинусная близость двух векторов.
 * @param {{ weights: Map<string, number>, norm: number }} a
 * @param {{ weights: Map<string, number>, norm: number }} b
 * @returns {number}
 */
function cosineSimilarity(a, b) {
  if (!a || !b || a.norm === 0 || b.norm === 0) return 0;
  const [small, large] = a.weights.size <= b.weights.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [key, value] of small.weights) {
    const other = large.weights.get(key);
    if (other) dot += value * other;
  }
  return clamp(dot / (a.norm * b.norm), 0, 1);
}

/**
 * Что общего у двух фильмов — для объяснений. Возвращает только реальные
 * совпадения: режиссёр, сценарист, композитор, ведущие актёры, жанры.
 * @param {object} a
 * @param {object} b
 * @returns {Array<{ kind: string, label: string }>}
 */
function sharedAnchors(a, b) {
  const anchors = [];
  const add = (kind, label) => anchors.push({ kind, label });

  for (const person of a.directors) {
    if (b.directors.some((other) => other.key === person.key)) add('director', person.label);
  }
  for (const person of a.writers) {
    if (b.writers.some((other) => other.key === person.key)) add('writer', person.label);
  }
  for (const person of a.composers) {
    if (b.composers.some((other) => other.key === person.key)) add('composer', person.label);
  }
  const sharedActors = a.actors.filter((person) => b.actors.some((other) => other.key === person.key));
  for (const person of sharedActors.slice(0, 2)) add('actor', person.label);
  for (const genre of a.genres) {
    if (anchors.length >= 4) break;
    if (b.genres.some((other) => other.key === genre.key)) add('genre', genre.label);
  }
  return anchors;
}

module.exports = {
  extractFilmFeatures,
  personsForRole,
  buildIdf,
  buildVector,
  cosineSimilarity,
  sharedAnchors,
  clamp,
};

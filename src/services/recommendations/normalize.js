'use strict';

/**
 * Нормализация строк: регистр, пробелы, ё/е, синонимы жанров.
 * Нужна, потому что жанры и имена пришли из TMDB в разном написании.
 */

// Синонимы жанров. Ключи — уже нормализованные строки (см. normalizeText).
const GENRE_SYNONYMS = {
  'sci fi': 'фантастика',
  'sci-fi': 'фантастика',
  'science fiction': 'фантастика',
  'фантастика': 'фантастика',
  'фэнтези': 'фэнтези',
  'fantasy': 'фэнтези',
  'анимация': 'мультфильм',
  'мультипликация': 'мультфильм',
  'мультфильм': 'мультфильм',
  'animation': 'мультфильм',
  'документальное кино': 'документальный',
  'документальный': 'документальный',
  'documentary': 'документальный',
  'детектив': 'детектив',
  'mystery': 'детектив',
  'криминал': 'криминал',
  'crime': 'криминал',
  'приключения': 'приключения',
  'adventure': 'приключения',
  'боевик': 'боевик',
  'action': 'боевик',
  'военный': 'военный',
  'war': 'военный',
  'вестерн': 'вестерн',
  'western': 'вестерн',
  'музыка': 'музыка',
  'music': 'музыка',
  'телевизионный фильм': 'телевизионный фильм',
  'tv movie': 'телевизионный фильм',
  'история': 'история',
  'history': 'история',
  'ужасы': 'ужасы',
  'хоррор': 'ужасы',
  'horror': 'ужасы',
  'семейный': 'семейный',
  'family': 'семейный',
  'мелодрама': 'мелодрама',
  'романтика': 'мелодрама',
  'romance': 'мелодрама',
  'комедия': 'комедия',
  'comedy': 'комедия',
  'триллер': 'триллер',
  'thriller': 'триллер',
  'драма': 'драма',
  'drama': 'драма',
};

/**
 * Приводит строку к сравнимому виду: нижний регистр, ё→е, без пунктуации,
 * одиночные пробелы.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Канонический ключ жанра: 'Sci-Fi' и 'фантастика' дают одно и то же.
 * @param {unknown} genre
 * @returns {string|null}
 */
function normalizeGenre(genre) {
  const normalized = normalizeText(genre);
  if (!normalized) return null;
  return GENRE_SYNONYMS[normalized] || normalized;
}

/**
 * Ключ персоны. Предпочитаем tmdbPersonId: он заполнен у 99.7% фильмов,
 * а personId (ObjectId на Person) — ни у одного.
 * @param {{ tmdbPersonId?: number|string, personId?: unknown, name?: string }} credit
 * @returns {string|null}
 */
function personKey(credit) {
  if (!credit || typeof credit !== 'object') return null;
  const tmdbId = credit.tmdbPersonId;
  if (tmdbId !== undefined && tmdbId !== null && String(tmdbId).trim() !== '') {
    return `tmdb:${String(tmdbId).trim()}`;
  }
  if (credit.personId) return `db:${String(credit.personId)}`;
  const name = normalizeText(credit.name || credit.originalName);
  return name ? `name:${name}` : null;
}

/**
 * Человекочитаемое имя персоны для объяснений.
 * @param {{ name?: string, originalName?: string }} credit
 * @param {string} fallback
 * @returns {string}
 */
function personLabel(credit, fallback) {
  if (!credit) return fallback;
  const name = typeof credit.name === 'string' ? credit.name.trim() : '';
  if (name) return name;
  const original = typeof credit.originalName === 'string' ? credit.originalName.trim() : '';
  return original || fallback;
}

module.exports = {
  GENRE_SYNONYMS,
  normalizeText,
  normalizeGenre,
  personKey,
  personLabel,
};

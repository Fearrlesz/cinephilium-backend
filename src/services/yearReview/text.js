'use strict';

const { ValidationError } = require('../../utils/errors');

const WORD_MAX = 40;
const NOTE_MAX = 4000;
const QUOTE_MAX = 180;
const DEFAULT_WORD = 'Осмысление';

function normalizeNewlines(value) {
  return String(value).replace(/\r\n?/g, '\n');
}

/**
 * Слово года: одна строка до 40 знаков. Внешние пробелы убираем, переводы
 * строк и табуляцию внутри заменяем пробелом — это слово на карточке, а не
 * абзац. Автозамены/регистра нет.
 */
function normalizeWord(raw) {
  if (typeof raw !== 'string') {
    throw new ValidationError('word должен быть строкой');
  }
  const value = normalizeNewlines(raw).replace(/[\n\t]+/g, ' ').trim();
  if (value.length > WORD_MAX) {
    throw new ValidationError(`Слово года не длиннее ${WORD_MAX} символов`);
  }
  return value || DEFAULT_WORD;
}

/**
 * «После титров»: plain text до 4000 знаков. Сохраняем текст как ввёл
 * пользователь (не трогаем регистр, пунктуацию, markdown/HTML-подобные
 * символы), только:
 *   - приводим CRLF к LF;
 *   - схлопываем 3+ пустые строки подряд в одну пустую строку.
 * Начальные/конечные переводы строк не обрезаем — это тоже авторский текст.
 */
function normalizeNote(raw) {
  if (typeof raw !== 'string') {
    throw new ValidationError('note должен быть строкой');
  }
  const value = normalizeNewlines(raw).replace(/\n(?:[ \t]*\n){3,}/g, '\n\n');
  if (value.length > NOTE_MAX) {
    throw new ValidationError(`Письмо не длиннее ${NOTE_MAX} символов`);
  }
  return value;
}

/**
 * Цитата для OG-карточки: отдельное поле до 180 знаков, одна строка.
 * Переводы строк превращаем в пробел, внешние пробелы убираем; остальной
 * текст не редактируем.
 */
function normalizeQuote(raw) {
  if (typeof raw !== 'string') {
    throw new ValidationError('noteQuote должен быть строкой');
  }
  const value = normalizeNewlines(raw).replace(/[ \t]*\n+[ \t]*/g, ' ').trim();
  if (value.length > QUOTE_MAX) {
    throw new ValidationError(`Цитата не длиннее ${QUOTE_MAX} символов`);
  }
  return value;
}

module.exports = {
  WORD_MAX,
  NOTE_MAX,
  QUOTE_MAX,
  DEFAULT_WORD,
  normalizeNewlines,
  normalizeWord,
  normalizeNote,
  normalizeQuote
};

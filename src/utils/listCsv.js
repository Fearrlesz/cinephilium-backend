// Экспорт списка в CSV формата Letterboxd import и разбор такого CSV обратно.
//
// Обязательный минимум Letterboxd: tmdbID, Title, Year, Review. Матчинг идёт
// по tmdbID; Title/Year остаются фолбэком для ручного импорта. Заметка списка
// уезжает в Review — это единственное текстовое поле элемента.

const CSV_COLUMNS = ['tmdbID', 'Title', 'Year', 'Review'];

// Ограничения импорта. 1 МБ — предел загружаемого файла (требование задачи);
// 500 строк — защита от сотен последовательных запросов к TMDB в одном превью.
const MAX_IMPORT_BYTES = 1024 * 1024;
const MAX_IMPORT_ROWS = 500;
const NOTE_MAX = 1000;

/**
 * Экранирование поля CSV: кавычки, запятые и переводы строк. Внешние кавычки
 * ставятся только при необходимости, чтобы файл оставался читаемым.
 */
function escapeCsv(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function csvRow(values) {
  return values.map(escapeCsv).join(',');
}

/**
 * @param {Array<{film?: object, note?: string}>} items
 * @returns {string} CSV с CRLF — так его понимают Excel и Letterboxd.
 *
 * BOM в начале обязателен: без него Excel на Windows открывает UTF-8 CSV как
 * ANSI (cp1251) и русские названия/заметки превращаются в кракозябры.
 * Letterboxd и наш парсер BOM игнорируют.
 */
function buildLetterboxdCsv(items = []) {
  const lines = [csvRow(CSV_COLUMNS)];

  for (const item of items) {
    const film = item?.film || {};
    lines.push(csvRow([
      film.tmdbId ?? '',
      film.title || '',
      film.year ?? '',
      item?.note || ''
    ]));
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function exportFilename(list) {
  const id = list?._id || list?.id || 'list';
  return `cinephilium-list-${id}.csv`;
}

/* ─────────────────────────── ИМПОРТ ─────────────────────────── */

/**
 * Разбирает CSV в записи с учётом кавычек, удвоенных кавычек и переводов
 * строк внутри поля. Реализация намеренно без зависимостей: файл небольшой
 * (≤1 МБ), а библиотека ради одного формата — лишний вес.
 */
function splitCsvRecords(text) {
  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      record.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else {
      field += char;
    }
  }

  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  return records;
}

function normalizeHeader(value) {
  return String(value || '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

// Letterboxd отдаёт tmdbID/imdbID, но пользовательские файлы встречаются с
// tmdb_id, IMDb ID и т.п. Приводим всё к одному виду до сопоставления.
const HEADER_ALIASES = {
  tmdbid: 'tmdbId',
  imdbid: 'imdbId',
  letterboxduri: 'letterboxdUri',
  title: 'title',
  year: 'year',
  directors: 'directors',
  rating: 'rating',
  rating10: 'rating10',
  watcheddate: 'watchedDate',
  rewatch: 'rewatch',
  tags: 'tags',
  review: 'review'
};

const REQUIRED_HEADERS = ['tmdbId', 'imdbId', 'title'];

function parsePositiveInt(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const number = Number(text);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function parseYear(value) {
  const match = String(value ?? '').match(/(\d{4})/);
  if (!match) return null;
  const year = Number(match[1]);
  return year > 0 ? year : null;
}

function normalizeImdbId(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (/^tt\d+$/i.test(text)) return text.toLowerCase();
  // Число без префикса тоже принимаем: TMDB /find ждёт tt-идентификатор.
  if (/^\d+$/.test(text)) return `tt${text}`;
  return '';
}

function cell(record, index) {
  return index >= 0 && index < record.length ? record[index] : '';
}

/**
 * Разбирает Letterboxd CSV.
 *
 * @param {string} text
 * @returns {{ columns: object, rows: Array<object> }}
 * @throws {ValidationError} если файл пуст, больше 1 МБ, нет обязательных
 *   колонок или строк больше лимита.
 */
function parseLetterboxdCsv(text) {
  const { ValidationError } = require('./errors');

  if (typeof text !== 'string' || !text.trim()) {
    throw new ValidationError('CSV пуст');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_IMPORT_BYTES) {
    throw new ValidationError('Файл CSV не должен превышать 1 МБ');
  }

  const records = splitCsvRecords(text);
  // Полностью пустые записи (в конце файла, между блоками) отбрасываем.
  const nonEmpty = records.filter(record => record.some(value => String(value).trim() !== ''));
  if (nonEmpty.length === 0) throw new ValidationError('CSV пуст');

  const headerRecord = nonEmpty[0];
  const columns = {};
  headerRecord.forEach((rawHeader, index) => {
    const field = HEADER_ALIASES[normalizeHeader(rawHeader)];
    if (field && columns[field] === undefined) columns[field] = index;
  });

  if (!REQUIRED_HEADERS.some(field => columns[field] !== undefined)) {
    throw new ValidationError(
      'CSV должен содержать хотя бы одну колонку: tmdbID, imdbID или Title'
    );
  }

  const dataRecords = nonEmpty.slice(1);
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ValidationError(`Не больше ${MAX_IMPORT_ROWS} строк за один импорт`);
  }

  const rows = dataRecords.map((record, index) => ({
    row: index + 2,
    tmdbId: parsePositiveInt(cell(record, columns.tmdbId)),
    imdbId: normalizeImdbId(cell(record, columns.imdbId)),
    title: String(cell(record, columns.title) ?? '').trim(),
    year: parseYear(cell(record, columns.year)),
    // Review — единственное текстовое поле, которое переезжает в ListItem.note.
    note: String(cell(record, columns.review) ?? '').trim().slice(0, NOTE_MAX),
    letterboxdUri: String(cell(record, columns.letterboxdUri) ?? '').trim()
  }));

  return { columns, rows };
}

module.exports = {
  CSV_COLUMNS,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  NOTE_MAX,
  escapeCsv,
  buildLetterboxdCsv,
  exportFilename,
  parseLetterboxdCsv
};

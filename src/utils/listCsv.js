// Экспорт списка в CSV формата Letterboxd import.
//
// Обязательный минимум Letterboxd: tmdbID, Title, Year, Review. Матчинг идёт
// по tmdbID; Title/Year остаются фолбэком для ручного импорта. Заметка списка
// уезжает в Review — это единственное текстовое поле элемента.

const CSV_COLUMNS = ['tmdbID', 'Title', 'Year', 'Review'];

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

  return `${lines.join('\r\n')}\r\n`;
}

function exportFilename(list) {
  const id = list?._id || list?.id || 'list';
  return `cinephilium-list-${id}.csv`;
}

module.exports = { CSV_COLUMNS, escapeCsv, buildLetterboxdCsv, exportFilename };

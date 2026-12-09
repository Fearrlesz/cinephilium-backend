// Шрифты для OG-картинок.
//
// DECISION: satori не умеет читать woff2 (внутри — Brotli-контейнер, а не
// OpenType), поэтому в assets/fonts лежат TTF-версии тех же семейств, что и на
// фронтенде. Обе лицензии — SIL Open Font License 1.1, файлы рядом.
//
// DECISION: Instrument Serif не имеет кириллицы (Google Fonts отдаёт только
// latin/latin-ext). Русское название фильма, набранное этим шрифтом, превратилось
// бы в пустые прямоугольники, поэтому для кириллических заголовков берём Inter —
// ровно как canvas-рендерер share-карточки на фронтенде падает в Georgia.

const fs = require('node:fs');
const path = require('node:path');

const FONT_DIR = path.join(__dirname, '..', '..', '..', 'assets', 'fonts');

const FILES = {
  instrumentSerif: 'InstrumentSerif-Regular.ttf',
  instrumentSerifItalic: 'InstrumentSerif-Italic.ttf',
  interRegular: 'Inter-Regular.ttf',
  interSemiBold: 'Inter-SemiBold.ttf',
  interBold: 'Inter-Bold.ttf'
};

let cachedFonts = null;

function readFont(fileName) {
  const absolute = path.join(FONT_DIR, fileName);
  const buffer = fs.readFileSync(absolute);
  // satori ждёт ArrayBuffer; Buffer — это view над ним, поэтому отрезаем точный
  // диапазон, иначе в шрифт попадёт «соседняя» память пула Node.
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

/**
 * Набор шрифтов для satori. Читается один раз за жизнь процесса: файлы весят
 * ~1 МБ, повторное чтение на каждый рендер бессмысленно.
 */
function loadFonts() {
  if (cachedFonts) return cachedFonts;

  cachedFonts = [
    { name: 'Instrument Serif', data: readFont(FILES.instrumentSerif), weight: 400, style: 'normal' },
    { name: 'Instrument Serif', data: readFont(FILES.instrumentSerifItalic), weight: 400, style: 'italic' },
    { name: 'Inter', data: readFont(FILES.interRegular), weight: 400, style: 'normal' },
    { name: 'Inter', data: readFont(FILES.interSemiBold), weight: 600, style: 'normal' },
    { name: 'Inter', data: readFont(FILES.interBold), weight: 700, style: 'normal' }
  ];

  return cachedFonts;
}

/** Сбрасывает кэш — нужно тестам, которые проверяют поведение без файлов. */
function resetFontCache() {
  cachedFonts = null;
}

module.exports = { loadFonts, resetFontCache, FONT_DIR };

// Визуальный язык OG-карточек.
//
// Палитра и типографика повторяют src/styles/tokens.css и canvas-рендерер
// share-карточки на фронтенде (pages/FilmPage/components/ShareCard):
// бордовый фон, тёплый «бумажный» ink, azure для служебных подписей, cyan для
// цифр. Держим значения здесь, чтобы серверная картинка не разъезжалась с UI.

const COLORS = {
  // Бордовый градиент: #2a1f24 → #1a1418 → почти чёрный.
  bgStart: '#2a1f24',
  bgMiddle: '#1a1418',
  bgEnd: '#0f0b0e',
  ink: '#f0ebe4',
  inkSoft: '#cfc6c6',
  inkMuted: '#a89aa0',
  inkFaint: '#8f8289',
  azure: '#5b9bd5',
  azureBright: '#7eb8ea',
  cyan: '#5fc9d4',
  cyanBright: '#7dd9e3',
  hairline: 'rgba(240, 235, 228, 0.10)'
};

const FONT = {
  serif: 'Instrument Serif',
  sans: 'Inter'
};

// Кириллица в Instrument Serif отсутствует: заголовок с русскими буквами
// набираем Inter, иначе satori нарисует пустые квадраты вместо текста.
const CYRILLIC = /[\u0400-\u04FF]/;

function titleFont(text) {
  return CYRILLIC.test(String(text || '')) ? FONT.sans : FONT.serif;
}

/** Обрезает строку по границе слова, добавляя многоточие. */
function truncate(text, limit) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return '';
  if (value.length <= limit) return value;

  const cut = value.slice(0, limit - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const head = lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${head.trimEnd()}…`;
}

/**
 * Оценка для карточки: 10–100 на бэкенде показываем как 8,4 из 10.
 * null — оценок нет, на картинке будет «—», а не «0».
 */
function formatScore(averageCombined, fullCount) {
  const count = Number(fullCount) || 0;
  const average = Number(averageCombined);
  if (count <= 0 || !Number.isFinite(average) || average <= 0) return null;
  return (average / 10).toFixed(1).replace('.', ',');
}

/** «8,4» → «8,4», 32 → «32»: десятичная часть нужна только когда она есть. */
function formatCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '0';
  return new Intl.NumberFormat('ru-RU').format(number);
}

/** Кегль заголовка подбирается по длине: длинное название не должно вылезать. */
function titleSize(text) {
  const length = String(text || '').length;
  if (length <= 18) return 74;
  if (length <= 30) return 64;
  if (length <= 44) return 54;
  if (length <= 62) return 46;
  return 40;
}

module.exports = {
  COLORS,
  FONT,
  titleFont,
  truncate,
  formatScore,
  formatCount,
  titleSize
};

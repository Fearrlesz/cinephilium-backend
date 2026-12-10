// Доминирующий цвет постера для плейсхолдера на фронтенде.
//
// Зачем: пока постер грузится, карточка показывает не белый прямоугольник, а
// усреднённый цвет будущей картинки — переход в контент перестаёт «мигать»
// на мобильном. Цвет считаем сами при импорте: TMDB такого поля не отдаёт.
//
// Запрос идёт в тот же image.tmdb.org, что и прокси, но за w92 — это самый
// маленький размер, для одного среднего пикселя больше не нужно. Любая ошибка
// (нет сети, TMDB ответил 404, sharp не установился) возвращает '' — импорт
// фильма не должен падать из-за декоративного поля.

const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';
const COLOR_TIMEOUT_MS = 5000;
const MAX_COLOR_IMAGE_BYTES = 512 * 1024;
const HEX_COLOR = /^#[0-9a-f]{6}$/;

function hexOfRedGreenBlue(red, green, blue) {
  return `#${[red, green, blue]
    .map(value => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0'))
    .join('')}`;
}

async function computePosterColor(posterPath) {
  if (typeof posterPath !== 'string' || !posterPath.startsWith('/')) return '';

  let sharp;
  try {
    sharp = require('sharp');
  } catch {
    return '';
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), COLOR_TIMEOUT_MS);

  try {
    const response = await fetch(`${TMDB_IMAGE_BASE}/w92${posterPath}`, { signal: controller.signal });
    if (!response.ok) return '';

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_COLOR_IMAGE_BYTES) return '';

    // resize(1,1) с fit: 'fill' — это среднее по всей площади; RGBA→RGB,
    // иначе альфа-канал даст прозрачный «цвет» на постерах с полями.
    const { data, info } = await sharp(buffer, { failOn: 'none' })
      .resize(1, 1, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    if (info.channels < 3 || data.length < 3) return '';
    const color = hexOfRedGreenBlue(data[0], data[1], data[2]);
    return HEX_COLOR.test(color) ? color : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { computePosterColor, HEX_COLOR };

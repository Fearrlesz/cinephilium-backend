// satori → SVG → PNG.
//
// satori собирает SVG из React-подобного дерева (без DOM: обычные объекты),
// @resvg/resvg-js растеризует его в PNG. Обе библиотеки нативные/без браузера,
// поэтому картинка генерируется за десятки миллисекунд и не требует Chromium —
// важно для Render, где puppeteer не влезает в память инстанса.
//
// DECISION: satori и resvg грузятся лениво, только при первом рендере OG.
// satori тянет за собой wasm-движок раскладки и harfbuzz (плюс компилирует
// wasm-код при первом вызове), а обычные API-запросы OG-картинок не трогают.
// На Layero Free (256 МБ) лишние десятки мегабайт в базовом процессе — это
// запас, которого не хватало при пиковой загрузке постеров.

const { loadFonts } = require('./fonts');

let loadedRenderer = null;

function loadRenderer() {
  if (loadedRenderer) return loadedRenderer;
  loadedRenderer = {
    satori: require('satori').default,
    Resvg: require('@resvg/resvg-js').Resvg
  };
  return loadedRenderer;
}

/**
 * Рендерит элемент в PNG-буфер.
 * @param {object} element дерево satori
 * @param {{width:number,height:number}} size размеры полотна
 * @returns {Promise<Buffer>}
 */
async function renderPng(element, { width, height }) {
  const { satori, Resvg } = loadRenderer();
  let svg;

  try {
    svg = await satori(element, {
      width,
      height,
      fonts: loadFonts(),
      // Кириллица в satori требует явного набора: подставлять системные шрифты
      // он не умеет, а на Render их и нет.
      embedFont: true
    });
  } catch (error) {
    throw new Error(`Не удалось собрать SVG для OG-картинки: ${error.message}`);
  }

  try {
    const resvg = new Resvg(svg, {
      // Шрифты уже переведены satori в кривые: системные не нужны, а их поиск
      // на холодном старте — лишние сотни миллисекунд.
      font: { loadSystemFonts: false },
      fitTo: { mode: 'width', value: width }
    });
    return Buffer.from(resvg.render().asPng());
  } catch (error) {
    throw new Error(`Не удалось растеризовать OG-картинку: ${error.message}`);
  }
}

module.exports = { renderPng };

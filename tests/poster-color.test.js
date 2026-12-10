// posterColor: доминирующий цвет постера для плейсхолдера на фронтенде.
//
// Проверяем не «TMDB отвечает», а контракт: валидный hex при настоящей
// картинке и '' при любой проблеме (нет path, 404, мусор вместо байтов).
// Импорт не должен падать из-за декоративного поля.
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Film = require('../src/models/Film');
const { computePosterColor, HEX_COLOR } = require('../src/services/tmdb/posterColor');

const HEX = /^#[0-9a-f]{6}$/;

async function jpegOf(red, green, blue) {
  return require('sharp')({
    create: { width: 40, height: 60, channels: 3, background: { r: red, g: green, b: blue } }
  }).jpeg().toBuffer();
}

test('считает hex по реальному JPEG и ходит за w92', async () => {
  const originalFetch = global.fetch;
  const jpeg = await jpegOf(51, 102, 153);
  const requested = [];

  global.fetch = async url => {
    requested.push(String(url));
    return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } });
  };

  try {
    const color = await computePosterColor('/abc.jpg');
    assert.match(color, HEX);
    assert.equal(HEX_COLOR.test(color), true);
    // Плейсхолдеру хватает самого мелкого размера — не тянем w500 зря.
    assert.deepEqual(requested, ['https://image.tmdb.org/t/p/w92/abc.jpg']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('возвращает пустую строку без path', async () => {
  assert.equal(await computePosterColor(''), '');
  assert.equal(await computePosterColor(null), '');
  assert.equal(await computePosterColor('abc.jpg'), '');
});

test('404 от TMDB — пустая строка, а не исключение', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response('not found', { status: 404 });

  try {
    assert.equal(await computePosterColor('/gone.jpg'), '');
  } finally {
    global.fetch = originalFetch;
  }
});

test('мусор вместо картинки — пустая строка', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(Buffer.from('not an image'), {
    headers: { 'content-type': 'image/jpeg' }
  });

  try {
    assert.equal(await computePosterColor('/broken.jpg'), '');
  } finally {
    global.fetch = originalFetch;
  }
});

test('схема Film принимает hex и пустую строку, но не произвольный CSS', async () => {
  assert.equal(Film.schema.path('posterColor').options.default, '');
  await new Film({ title: 'x', posterColor: '#336699' }).validate();
  await new Film({ title: 'x', posterColor: '' }).validate();

  await assert.rejects(
    new Film({ title: 'x', posterColor: 'red' }).validate(),
    /posterColor/
  );
  await assert.rejects(
    new Film({ title: 'x', posterColor: 'url(javascript:1)' }).validate(),
    /posterColor/
  );
});

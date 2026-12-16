// Юнит-тесты маппинга ответа TMDB в payload импорта (B-FILM/2).
// Запуск: node tests/film-payload-mapping.test.js
//
// Сети и Mongo здесь нет вообще: global.fetch подменяется моком, а filmPayload
// не обращается к БД (personId/studioId резолвятся позже, на этапе P8).
// Поэтому тест ловит именно то, что ломается чаще всего: структуру credits,
// лимиты cast/backdrops и правило «пустые данные не затирают сохранённое».

// Переменные окружения обязаны быть выставлены ДО require: tmdbAuth() читает
// их в момент вызова, а тест не должен зависеть от .env разработчика.
process.env.TMDB_READ_TOKEN = 'test-read-token';
process.env.NODE_ENV = 'test';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { fetchFilm, fetchFilmMetrics, buildEnrichment, detailFieldsFor } = require('../src/services/tmdb/filmPayload');

const originalFetch = global.fetch;
let fetchCalls = [];

/**
 * Подменяет fetch и отдаёт ru-фикстуру на запрос с language=ru-RU, иначе en-.
 * Возвращает массив вызовов, чтобы тест мог проверить URL и заголовки.
 */
function mockFetch(ruBody, enBody) {
  fetchCalls = [];
  global.fetch = async (url, options) => {
    const href = url.toString();
    const params = new URL(href).searchParams;
    fetchCalls.push({ href, options, params });
    return {
      ok: true,
      status: 200,
      json: async () => (params.get('language') === 'ru-RU' ? ruBody : enBody)
    };
  };
  return fetchCalls;
}

// === Фикстуры ответа TMDB ===

// 35 актёров в cast: после slice(0, 30) в credits остаётся ровно 30.
const RU_CAST = Array.from({ length: 35 }, (_, index) => ({
  id: 1000 + index,
  name: `Актёр ${index + 1}`,
  original_name: `Actor ${index + 1}`,
  character: index === 0 ? 'Главная роль' : `Роль ${index + 1}`,
  order: index,
  // profile_path у последнего (отрезаемого) актёра отсутствует — маппинг
  // обязан пережить пустую аватарку и не превратить её в undefined-мусор.
  profile_path: index === 34 ? null : `/actor${index + 1}.jpg`
}));

// ru-ответ НАРОЧНО без original_title/tagline/original_language: проверяем
// fallback на английский запрос (иначе падение en-запроса осталось бы незамеченным).
const RU_FIXTURE = {
  id: 603,
  title: 'Тестовый фильм',
  overview: 'Обзор на русском',
  poster_path: '/test_poster.jpg',
  runtime: 135,
  release_date: '2023-12-01',
  credits: {
    cast: RU_CAST,
    crew: [
      { id: 1, name: 'Режиссёр Тестовый', original_name: 'Director Name', job: 'Director', department: 'Directing', profile_path: '/director.jpg' },
      { id: 2, name: 'Сценарист Тестовый', job: 'Writer', department: 'Writing', profile_path: '/writer.jpg' },
      { id: 3, name: 'Продюсер Тестовый', job: 'Producer', department: 'Production', profile_path: '/producer.jpg' },
      { id: 4, name: 'Композитор Тестовый', job: 'Original Music Composer', department: 'Sound', profile_path: '/composer.jpg' },
      // Отбрасываются: не входят в CREW_JOBS.
      { id: 5, name: 'Гаффер', job: 'Gaffer', department: 'Camera', profile_path: '/gaffer.jpg' },
      { id: 6, name: 'Исполнительный продюсер', job: 'Executive Producer', department: 'Production', profile_path: '/exec.jpg' },
      { id: 7, name: 'Монтажёр', job: 'Editor', department: 'Editing', profile_path: '/editor.jpg' }
    ]
  },
  production_companies: [
    { id: 1, name: 'Тестовая студия', logo_path: '/test_logo.jpg', origin_country: 'RU' },
    { id: 2, name: 'International Film', logo_path: null, origin_country: 'US' }
  ],
  // 12 кадров: после slice(0, 10) остаётся 10.
  images: {
    backdrops: Array.from({ length: 12 }, (_, index) => ({
      file_path: `/backdrop${index + 1}.jpg`,
      width: index % 2 === 0 ? 1920 : 1280,
      height: index % 2 === 0 ? 1080 : 720,
      iso_639_1: index % 2 === 0 ? 'ru' : 'en'
    }))
  }
};

const EN_FIXTURE = {
  id: 603,
  title: 'Test Movie',
  original_title: 'Original Title',
  original_language: 'en',
  tagline: 'A tagline',
  overview: 'Movie overview',
  poster_path: '/test_poster.jpg',
  runtime: 130,
  release_date: '2023-12-02'
};

// Минимальный ответ: все необязательные блоки пусты или отсутствуют.
const EMPTY_RU = {
  id: 999,
  title: 'Минимальный фильм',
  credits: { cast: [], crew: [] },
  production_companies: [],
  images: { backdrops: [] }
};

const EMPTY_EN = { id: 999, title: 'Minimal Movie' };

beforeEach(() => {
  mockFetch(RU_FIXTURE, EN_FIXTURE);
});

afterEach(() => {
  global.fetch = originalFetch;
});

// === Запрос к TMDB ===

test('fetchFilm делает два запроса: ru-RU с полным append_to_response и en-US', async () => {
  await fetchFilm(603);

  assert.equal(fetchCalls.length, 2, 'ожидаются ровно два запроса: русский и английский');

  const ru = fetchCalls[0].params;
  assert.equal(ru.get('language'), 'ru-RU');
  assert.equal(
    ru.get('append_to_response'),
    'credits,videos,images,release_dates',
    'credits/studios/media/runtime берутся только из расширенного ответа'
  );

  const en = fetchCalls[1].params;
  assert.equal(en.get('language'), 'en-US');
  assert.equal(en.has('append_to_response'), false, 'английский запрос — дешёвый fallback без вложений');
});

test('ru-запрос просит кадры на ru/en/null и получает больше одного backdrop', async () => {
  fetchCalls = [];
  global.fetch = async url => {
    const href = url.toString();
    const params = new URL(href).searchParams;
    fetchCalls.push({ href, params });

    if (params.get('language') !== 'ru-RU') {
      return { ok: true, status: 200, json: async () => ({ id: 550, title: 'Fight Club' }) };
    }

    // Так ведёт себя TMDB: без include_image_language русский ответ отдаёт
    // почти пустую галерею, с ним — кадры на нескольких языках.
    const include = params.get('include_image_language');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: 550,
        title: 'Бойцовский клуб',
        credits: { cast: [], crew: [] },
        images: {
          backdrops: include
            ? [
                { file_path: '/ru.jpg', width: 1920, height: 1080, iso_639_1: 'ru' },
                { file_path: '/en.jpg', width: 1920, height: 1080, iso_639_1: 'en' },
                { file_path: '/none.jpg', width: 1920, height: 1080, iso_639_1: null }
              ]
            : [
                { file_path: '/ru.jpg', width: 1920, height: 1080, iso_639_1: 'ru' }
              ]
        }
      })
    };
  };

  const payload = await fetchFilm(550);

  const ru = fetchCalls.find(call => call.params.get('language') === 'ru-RU');
  assert.equal(ru.params.get('include_image_language'), 'ru,en,null');
  assert.match(
    ru.href,
    /include_image_language=ru%2Cen%2Cnull/,
    'параметр должен реально попасть в URL русского запроса'
  );

  const en = fetchCalls.find(call => call.params.get('language') === 'en-US');
  assert.equal(
    en.params.has('include_image_language'),
    false,
    'английский fallback не запрашивает images — параметр ему не нужен'
  );

  assert.equal(payload.media.backdrops.length, 3, 'маппинг сохраняет все кадры ответа');
  assert.deepEqual(
    payload.media.backdrops.map(item => item.filePath),
    ['/ru.jpg', '/en.jpg', '/none.jpg']
  );
});

test('ключ TMDB уходит заголовком Authorization, а не в query string', async () => {
  await fetchFilm(603);

  for (const call of fetchCalls) {
    assert.equal(call.params.has('api_key'), false, 'токен не должен попадать в URL (логи/кеши)');
    assert.equal(call.options.headers.Authorization, 'Bearer test-read-token');
  }
});

// === credits: cast + crew ===

test('credits: 30 cast (по order) и 4 crew из разрешённых профессий', async () => {
  const payload = await fetchFilm(603);

  const cast = payload.credits.filter(item => item.creditType === 'cast');
  const crew = payload.credits.filter(item => item.creditType === 'crew');

  assert.equal(cast.length, 30, 'cast обрезается до 30 — страница фильма не тянет весь состав');
  assert.deepEqual(
    cast.map(item => item.order),
    Array.from({ length: 30 }, (_, index) => index),
    'cast отсортирован по order, а не по порядку в ответе TMDB'
  );

  assert.deepEqual(cast[0], {
    tmdbPersonId: 1000,
    name: 'Актёр 1',
    originalName: 'Actor 1',
    character: 'Главная роль',
    order: 0,
    profilePath: '/actor1.jpg',
    creditType: 'cast'
  });

  assert.deepEqual(
    crew.map(item => item.job),
    ['Director', 'Writer', 'Producer', 'Original Music Composer'],
    'в crew только профессии из CREW_JOBS, порядок ответа TMDB сохраняется'
  );
  assert.deepEqual(crew[0], {
    tmdbPersonId: 1,
    name: 'Режиссёр Тестовый',
    originalName: 'Director Name',
    job: 'Director',
    department: 'Directing',
    profilePath: '/director.jpg',
    creditType: 'crew'
  });

  // Схема Film не объявляет order у crew — лишнее поле молча отбросилось бы,
  // и обратная связь «порядок титров» потерялась бы незаметно.
  for (const item of crew) {
    assert.equal('order' in item, false, 'у crew нет поля order');
  }
});

test('credits: Gaffer, Executive Producer и Editor не попадают в результат', async () => {
  const payload = await fetchFilm(603);
  const jobs = payload.credits.filter(item => item.creditType === 'crew').map(item => item.job);

  assert.equal(jobs.includes('Gaffer'), false);
  assert.equal(jobs.includes('Executive Producer'), false);
  assert.equal(jobs.includes('Editor'), false);
});

test('director берётся из того же crew, что и массив credits', async () => {
  const payload = await fetchFilm(603);
  const directorCredit = payload.credits.find(item => item.job === 'Director');

  assert.equal(payload.director, 'Режиссёр Тестовый', 'строка director нужна старому фронту');
  assert.equal(
    directorCredit.name,
    payload.director,
    'director и credits не должны разъезжаться: источник один — credits.crew'
  );
});

test('actors — первые пять имён cast (тот же отсортированный порядок)', async () => {
  const payload = await fetchFilm(603);

  assert.deepEqual(payload.actors, ['Актёр 1', 'Актёр 2', 'Актёр 3', 'Актёр 4', 'Актёр 5']);
});

test('credits без id/profile_path в ответе TMDB не роняют маппинг', async () => {
  // Так выглядит ответ из старой фикстуры film-import.test.js: cast/crew без id.
  mockFetch(
    {
      id: 1,
      title: 'Без идентификаторов',
      credits: {
        cast: [{ name: 'Брэд Питт' }],
        crew: [{ job: 'Director', name: 'Дэвид Финчер' }]
      }
    },
    { id: 1, title: 'No ids' }
  );

  const payload = await fetchFilm(1);

  assert.equal(payload.credits[0].tmdbPersonId, undefined, 'tmdbPersonId не выдумывается из undefined');
  assert.equal(payload.credits[0].creditType, 'cast');
  assert.equal(payload.director, 'Дэвид Финчер');
  assert.deepEqual(payload.actors, ['Брэд Питт']);
});

// === studios / media ===

test('studios маппятся из production_companies, включая отсутствующий logo_path', async () => {
  const payload = await fetchFilm(603);

  // Отсутствующий логотип нормализуется в пустую строку (text()), а не в null:
  // так же, как остальные строковые поля документа Film/Studio.
  assert.deepEqual(payload.studios, [
    { tmdbId: 1, name: 'Тестовая студия', logoPath: '/test_logo.jpg', country: 'RU' },
    { tmdbId: 2, name: 'International Film', logoPath: '', country: 'US' }
  ]);
});

test('media.backdrops обрезаются до 10 и маппятся в filePath/width/height/lang', async () => {
  const payload = await fetchFilm(603);

  assert.equal(payload.media.backdrops.length, 10, '12 кадров в TMDB → 10 в документе');
  assert.deepEqual(payload.media.backdrops[0], {
    filePath: '/backdrop1.jpg',
    width: 1920,
    height: 1080,
    lang: 'ru'
  });
  assert.equal(payload.media.backdrops[9].filePath, '/backdrop10.jpg');
});

// === Скалярные поля и fallback на en-US ===

test('runtime, originalTitle, originalLanguage, tagline, releaseDate с fallback на en-US', async () => {
  const payload = await fetchFilm(603);

  assert.equal(payload.runtime, 135, 'runtime берётся из ru-ответа, когда он есть');
  assert.equal(payload.originalTitle, 'Original Title', 'в ru-ответе original_title нет — нужен fallback');
  assert.equal(payload.originalLanguage, 'en', 'original_language тоже приходит из en-ответа');
  assert.equal(payload.tagline, 'A tagline');
  assert.ok(payload.releaseDate instanceof Date);
  // release_date — календарная дата без времени: new Date('YYYY-MM-DD') даёт UTC-полночь,
  // поэтому проверка не зависит от часового пояса машины.
  assert.equal(payload.releaseDate.toISOString(), '2023-12-01T00:00:00.000Z', 'release_date ru приоритетнее en');
});

test('пустой ответ TMDB даёт безопасные дефолты, а не undefined', async () => {
  mockFetch(EMPTY_RU, EMPTY_EN);

  const payload = await fetchFilm(999);

  assert.deepEqual(payload.credits, []);
  assert.deepEqual(payload.studios, []);
  assert.deepEqual(payload.media, { backdrops: [] });
  assert.equal(payload.runtime, null);
  assert.equal(payload.releaseDate, null);
  assert.equal(payload.originalTitle, '');
  assert.equal(payload.originalLanguage, '');
  assert.equal(payload.tagline, '');
  assert.equal(payload.director, '');
  assert.deepEqual(payload.actors, []);
  assert.equal(payload.tmdbPopularity, 0);
  assert.equal(payload.tmdbVoteAverage, 0);
  assert.equal(payload.tmdbVoteCount, 0);
});

test('метрики TMDB берутся из ru, а при отсутствии — fallback на en', async () => {
  mockFetch(
    {
      id: 603,
      title: 'Тестовый фильм',
      popularity: 123.45,
      vote_average: 7.8,
      vote_count: 500,
      credits: { cast: [], crew: [] }
    },
    { id: 603, title: 'Test Movie', popularity: 1, vote_average: 1, vote_count: 1 }
  );

  const ruMetrics = await fetchFilm(603);
  assert.equal(ruMetrics.tmdbPopularity, 123.45);
  assert.equal(ruMetrics.tmdbVoteAverage, 7.8);
  assert.equal(ruMetrics.tmdbVoteCount, 500);

  mockFetch(
    { id: 604, title: 'Без метрик', credits: { cast: [], crew: [] } },
    { id: 604, title: 'No metrics', popularity: 42.5, vote_average: 6.4, vote_count: 90 }
  );

  const enFallback = await fetchFilm(604);
  assert.equal(enFallback.tmdbPopularity, 42.5);
  assert.equal(enFallback.tmdbVoteAverage, 6.4);
  assert.equal(enFallback.tmdbVoteCount, 90);
});

test('fetchFilmMetrics делает один запрос без append_to_response и возвращает метрики', async () => {
  fetchCalls = [];
  global.fetch = async url => {
    const parsed = new URL(url.toString());
    fetchCalls.push({ href: parsed.toString(), params: parsed.searchParams });
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: 550, popularity: 77.7, vote_average: 8.4, vote_count: 26000 })
    };
  };

  const metrics = await fetchFilmMetrics(550);

  assert.equal(fetchCalls.length, 1);
  assert.equal(new URL(fetchCalls[0].href).pathname, '/3/movie/550');
  assert.equal(fetchCalls[0].params.get('language'), 'ru-RU');
  assert.equal(fetchCalls[0].params.has('append_to_response'), false);
  assert.deepEqual(metrics, {
    tmdbPopularity: 77.7,
    tmdbVoteAverage: 8.4,
    tmdbVoteCount: 26000
  });
});

// === buildEnrichment: что уходит в $set ===

test('buildEnrichment кладёт все новые поля при полном payload', () => {
  const releaseDate = new Date('2023-12-01T00:00:00.000Z');
  const enrichment = buildEnrichment({
    tmdbId: 603,
    title: 'Тестовый фильм',
    runtime: 135,
    originalTitle: 'Original Title',
    originalLanguage: 'en',
    tagline: 'A tagline',
    releaseDate,
    credits: [{ tmdbPersonId: 1000, name: 'Актёр 1', creditType: 'cast' }],
    studios: [{ tmdbId: 1, name: 'Тестовая студия' }],
    media: { backdrops: [{ filePath: '/backdrop1.jpg', width: 1920, height: 1080, lang: 'ru' }] }
  });

  assert.deepEqual(Object.keys(enrichment).sort(), [
    'credits',
    'media',
    'originalLanguage',
    'originalTitle',
    'releaseDate',
    'runtime',
    'studios',
    'tagline',
    'title'
  ]);
  assert.equal(enrichment.releaseDate, releaseDate);
  assert.equal(enrichment.credits.length, 1);
});

test('buildEnrichment не пишет пустые данные: пустой payload не затирает сохранённое', () => {
  const enrichment = buildEnrichment({ tmdbId: 603, title: 'Заголовок' });

  // Ключа нет вообще: $set с undefined/[] обнулил бы уже сохранённые credits.
  for (const field of ['runtime', 'originalTitle', 'originalLanguage', 'tagline', 'releaseDate', 'credits', 'studios', 'media']) {
    assert.equal(field in enrichment, false, `пустое поле ${field} не должно попадать в $set`);
  }
  assert.deepEqual(Object.keys(enrichment), ['title']);
});

test('buildEnrichment: runtime 0 и пустые строки — «нет данных», валидное число проходит', () => {
  assert.equal('runtime' in buildEnrichment({ title: 'T', runtime: 0 }), false, '0 — маркер «не вычислено»');
  assert.equal('runtime' in buildEnrichment({ title: 'T', runtime: null }), false);
  assert.equal('runtime' in buildEnrichment({ title: 'T', runtime: 121 }), true);

  const strings = buildEnrichment({ title: 'T', originalTitle: '', tagline: '   ' });
  assert.equal('originalTitle' in strings, false, 'пустая строка не должна стирать originalTitle');
  assert.equal('tagline' in strings, false, 'строка из пробелов — тоже пусто');
});

test('buildEnrichment: пустые credits/studios/media не попадают в $set', () => {
  const enrichment = buildEnrichment({
    title: 'T',
    credits: [],
    studios: [],
    media: { backdrops: [] }
  });

  assert.equal('credits' in enrichment, false);
  assert.equal('studios' in enrichment, false, 'пустой массив студий не должен обнулять studios');
  assert.equal('media' in enrichment, false, 'пустая галерея не должна стирать уже сохранённые кадры');
});

test('buildEnrichment: непустой media с одним кадром проходит, а year=0 не пишется', () => {
  const withMedia = buildEnrichment({
    title: 'T',
    year: 0,
    media: { backdrops: [{ filePath: '/b.jpg', width: 1280, height: 720, lang: 'ru' }] }
  });

  assert.equal(withMedia.media.backdrops.length, 1);
  assert.equal('year' in withMedia, false, 'год 0 не является данными');
});

test('buildEnrichment: метрики TMDB попадают в $set только при положительных значениях', () => {
  const withMetrics = buildEnrichment({
    title: 'T',
    tmdbPopularity: 12.5,
    tmdbVoteAverage: 7.1,
    tmdbVoteCount: 100
  });
  assert.equal(withMetrics.tmdbPopularity, 12.5);
  assert.equal(withMetrics.tmdbVoteAverage, 7.1);
  assert.equal(withMetrics.tmdbVoteCount, 100);

  const zeroMetrics = buildEnrichment({
    title: 'T',
    tmdbPopularity: 0,
    tmdbVoteAverage: 0,
    tmdbVoteCount: 0
  });
  for (const field of ['tmdbPopularity', 'tmdbVoteAverage', 'tmdbVoteCount']) {
    assert.equal(field in zeroMetrics, false, `${field}=0 не должен затирать сохранённое`);
  }
});

test('detailFieldsFor: непустой credits даёт full + enrichedAt, пустой — только lite', () => {
  const now = new Date('2026-12-16T12:00:00.000Z');
  const full = detailFieldsFor({ title: 'T', credits: [{ name: 'Актёр', creditType: 'cast' }] }, now);
  assert.equal(full.detailLevel, 'full');
  assert.equal(full.enrichedAt, now, 'enrichedAt должен браться из now');
  assert.equal(Object.keys(full).sort().join(','), 'detailLevel,enrichedAt');

  const empty = detailFieldsFor({ title: 'T', credits: [] });
  assert.deepEqual(empty, { detailLevel: 'lite' });

  const missing = detailFieldsFor({ title: 'T' });
  assert.deepEqual(missing, { detailLevel: 'lite' });

  const input = { credits: [] };
  detailFieldsFor(input);
  assert.equal('detailLevel' in input, false, 'функция не мутирует enrichment');
});

// === manualFields: ручная правка не откатывается переимпортом ===

test('buildEnrichment пропускает поле из manualFields, но обновляет остальные', () => {
  const payload = { title: 'T', description: 'D', genres: ['A'] };

  // Защищённого ключа нет вообще: даже непустой title из TMDB не должен
  // попасть в $set, иначе затрётся вручную исправленное название. Метка
  // действует точечно — description и genres обязаны обновляться.
  const enrichment = buildEnrichment(payload, ['title']);

  assert.equal('title' in enrichment, false);
  assert.equal(enrichment.description, 'D', 'неотмеченное поле обновляется');
  assert.deepEqual(enrichment.genres, ['A'], 'неотмеченный массив обновляется');
});

test('buildEnrichment без manualFields и с пустым списком ведёт себя как раньше', () => {
  const payload = { title: 'T', description: 'D', genres: ['A'] };

  // Старые вызовы передают только payload. Отсутствие второго аргумента и []
  // значат «ручных правок нет»: title обязан попасть в $set, иначе самый
  // первый импорт потеряет название фильма.
  for (const enrichment of [buildEnrichment(payload), buildEnrichment(payload, [])]) {
    assert.equal(enrichment.title, 'T');
    assert.equal(enrichment.description, 'D');
    assert.deepEqual(enrichment.genres, ['A']);
  }
});

test('buildEnrichment не падает на нестроковых элементах manualFields', () => {
  const payload = { title: 'T', description: 'D', genres: ['A'] };

  // Список приходит из БД, где рядом с меткой могут оказаться число или null.
  // Такой мусор игнорируется, но строковая метка 'title' продолжает защищать
  // поле: импорт не должен ни упасть, ни незаметно откатить ручную правку.
  let enrichment;
  assert.doesNotThrow(() => {
    enrichment = buildEnrichment(payload, ['title', 42, null]);
  });

  assert.equal('title' in enrichment, false, 'мусор не снимает защиту с title');
  assert.equal(enrichment.description, 'D');
  assert.deepEqual(enrichment.genres, ['A']);
});

test('buildEnrichment: метка поля, которого нет в payload, ничего не ломает', () => {
  const payload = { title: 'T', description: 'D', genres: ['A'] };

  // Метка может быть устаревшей (поле убрали из ENRICHABLE_FIELDS) или
  // относиться к полю, которое TMDB не вернул. Такую метку просто игнорируем,
  // остальные поля по-прежнему уходят в $set.
  const enrichment = buildEnrichment(payload, ['tagline', 'deletedField']);

  assert.equal(enrichment.title, 'T');
  assert.equal(enrichment.description, 'D');
  assert.deepEqual(enrichment.genres, ['A']);
  assert.equal('tagline' in enrichment, false, 'отсутствующее поле не появляется в $set');
});

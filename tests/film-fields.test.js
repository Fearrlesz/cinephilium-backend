// Единая декларация полей Film (src/utils/filmFields.js).
//
// Зачем это отдельным unit-тестом, без Mongo:
//   • декларация — единственное место, где перечислены поля ответа, поэтому
//     «добавил поле в схему и забыл объявить» должно ронять тест, а не
//     обнаруживаться глазами в браузере;
//   • projections и pickFields выводятся из декларации, и расхождение между
//     ними — тот самый баг, ради которого модуль и заводился;
//   • здесь только чистые функции и схема Mongoose: соединения с БД нет,
//     поэтому тест работает без Mongo и не зависит от порядка выполнения.
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Film = require('../src/models/Film');
const {
  FILM_FIELDS,
  FILM_STAT_FIELDS,
  PUBLIC_FIELDS,
  buildProjection,
  pickFields
} = require('../src/utils/filmFields');
const filmAggregates = require('../src/utils/filmAggregates');
const filmView = require('../src/utils/filmView');

// Служебные поля верхнего уровня, которые сознательно не отдаются наружу.
// _id сюда не входит: он объявлен в FILM_FIELDS и должен там оставаться.
// manualFields (B-FILM/3) — внутренняя метка ручных правок: импорт читает её
// отдельным запросом, а в публичный detail она не входит.
const SERVICE_SCHEMA_FIELDS = new Set(['createdBy', 'stats', '__v', 'manualFields', 'titleLower', 'originalTitleLower']);
// 012: detailLevel/enrichedAt — служебная разметка полноты документа, tmdb*
// popularity/vote — внутренние сигналы для отбора пула кандидатов. В ответы
// API они не входят и в FILM_FIELDS не объявляются.
for (const field of ['detailLevel', 'enrichedAt', 'tmdbPopularity', 'tmdbVoteAverage', 'tmdbVoteCount']) {
  SERVICE_SCHEMA_FIELDS.add(field);
}

// Служебные поля stats: revision нужен CAS при пересчёте, updatedAt — метка
// времени. Оба внутренние и в ответ не проецируются.
const SERVICE_STAT_FIELDS = new Set(['updatedAt', 'revision']);

function sortedKeys(object) {
  return Object.keys(object).sort();
}

// Ожидаемый точный набор ключей проекции. Считаем его из декларации, а не
// хардкодим: иначе тест пришлось бы править вместе с декларацией и он перестал
// бы ловить расхождение между ними.
function declaredProjectionKeys(kind) {
  const keys = new Set([...FILM_FIELDS[kind], ...FILM_STAT_FIELDS]);
  // createdAt в card-проекции нужен только $sort sort=new; shape-функция его
  // отсекает через pickFields, поэтому в ответе его нет.
  if (kind === 'card') keys.add('createdAt');
  return [...keys].sort();
}

function hasOwn(object, field) {
  return Object.prototype.hasOwnProperty.call(object, field);
}

test('detail включает все поля card, PUBLIC_FIELDS совпадает с detail', () => {
  for (const field of FILM_FIELDS.card) {
    assert.ok(
      FILM_FIELDS.detail.includes(field),
      `поле карточки "${field}" отсутствует в FILM_FIELDS.detail`
    );
  }

  // Дубль в декларации безвреден для проекции, но означает, что список поплыл:
  // дешевле поймать здесь, чем сравнивать ответы глазами.
  for (const kind of Object.keys(FILM_FIELDS)) {
    assert.equal(
      new Set(FILM_FIELDS[kind]).size,
      FILM_FIELDS[kind].length,
      `в FILM_FIELDS.${kind} есть повторяющиеся поля`
    );
  }

  assert.deepEqual(PUBLIC_FIELDS, FILM_FIELDS.detail);
  // filmView обязан отдавать тот же набор наружу, иначе ответ импорта и
  // страница фильма начнут расходиться — ровно то, что чинил этот рефакторинг.
  assert.deepEqual(filmView.PUBLIC_FIELDS, FILM_FIELDS.detail);
});

test('каждое поле схемы Film объявлено в FILM_FIELDS (перебор схемы)', () => {
  const schemaPaths = Object.keys(Film.schema.paths);

  // Защита от вырожденного перебора: если schema.paths опустеет (сменился API
  // Mongoose, модель не скомпилировалась), цикл ниже прошёл бы, ничего не
  // проверив, и тест стал бы вечнозелёным.
  assert.ok(schemaPaths.length > 0, 'Film.schema.paths пуст: перебор не проверил ничего');
  for (const knownPath of ['_id', 'title', 'year']) {
    assert.ok(
      schemaPaths.includes(knownPath),
      `в Film.schema.paths нет "${knownPath}" — перебирается не схема Film`
    );
  }

  // Собираем все нарушения сразу: одно сообщение со списком полезнее, чем
  // падение на первом же поле.
  const undeclared = schemaPaths.filter(
    path => !SERVICE_SCHEMA_FIELDS.has(path) && !FILM_FIELDS.detail.includes(path)
  );

  assert.deepEqual(
    undeclared,
    [],
    `поля есть в схеме Film, но не объявлены в FILM_FIELDS (src/utils/filmFields.js): ${undeclared.join(', ')}`
  );
});

test('объявленные поля detail существуют в схеме Film (опечатка не проходит молча)', () => {
  // Обратная проверка: поле, объявленное в декларации, но отсутствующее в
  // схеме, никогда не появится в ответе — проекция просто не найдёт путь.
  // Без неё опечатка в FILM_FIELDS выглядела бы как «иногда пустое поле».
  const schemaPaths = new Set(Object.keys(Film.schema.paths));
  const ghosts = FILM_FIELDS.detail.filter(field => !schemaPaths.has(field));

  assert.deepEqual(
    ghosts,
    [],
    `FILM_FIELDS.detail обещает поля, которых нет в схеме Film: ${ghosts.join(', ')}`
  );
});

test('новые служебные поля Film имеют дефолты без обращения к БД', () => {
  const film = new Film({ title: 'Фильм без TMDB' });

  // 012: новая запись без явного уровня — недозаполненный документ, а не
  // полноценная карточка. Даты нет — enrichedAt null, счётчики TMDB нулевые.
  assert.equal(film.detailLevel, 'lite');
  assert.equal(film.enrichedAt, null);
  assert.equal(film.tmdbPopularity, 0);
  assert.equal(film.tmdbVoteAverage, 0);
  assert.equal(film.tmdbVoteCount, 0);
});

test('публичные поля stats объявлены в FILM_STAT_FIELDS и наоборот', () => {
  const statsSchema = Film.schema.path('stats').schema;
  assert.ok(statsSchema, 'у Film.stats нет вложенной схемы');

  const statsPaths = Object.keys(statsSchema.paths);
  assert.ok(statsPaths.length > 0, 'statsSchema.paths пуст: перебор не проверил ничего');

  const undeclared = statsPaths.filter(
    path => !SERVICE_STAT_FIELDS.has(path) && !FILM_STAT_FIELDS.includes(path)
  );
  assert.deepEqual(
    undeclared,
    [],
    `stats-поля есть в схеме, но не объявлены в FILM_STAT_FIELDS: ${undeclared.join(', ')}`
  );

  // И в обратную сторону: buildProjection слепо проецирует $stats.<field>,
  // поэтому объявленное, но несуществующее поле молча давало бы null.
  const ghosts = FILM_STAT_FIELDS.filter(field => !statsPaths.includes(field));
  assert.deepEqual(
    ghosts,
    [],
    `FILM_STAT_FIELDS обещает поля, которых нет в Film.stats: ${ghosts.join(', ')}`
  );
});

test('buildProjection("card") — ровно card + stats.* + createdAt', () => {
  const projection = buildProjection('card');

  // Точный набор ключей, а не только «нужные присутствуют»: иначе detail-поле
  // могло бы просочиться в список, а тест бы этого не заметил.
  assert.deepEqual(sortedKeys(projection), declaredProjectionKeys('card'));

  for (const field of FILM_FIELDS.card) {
    assert.equal(projection[field], 1, `card-проекция не содержит ${field}`);
  }
  for (const field of FILM_STAT_FIELDS) {
    assert.equal(
      projection[field],
      `$stats.${field}`,
      `card-проекция не проецирует stats.${field}`
    );
  }

  // createdAt — осознанное исключение: нужен только $sort sort=new, а в JSON
  // не уходит, потому что shapeFilmAggregates собирает ответ через pickFields.
  assert.equal(projection.createdAt, 1);

  for (const field of FILM_FIELDS.detail) {
    if (FILM_FIELDS.card.includes(field) || field === 'createdAt') continue;
    assert.equal(projection[field], undefined, `card-проекция не должна содержать ${field}`);
  }
});

test('buildProjection("detail") — ровно detail + stats.*', () => {
  const projection = buildProjection('detail');

  assert.deepEqual(sortedKeys(projection), declaredProjectionKeys('detail'));

  for (const field of FILM_FIELDS.detail) {
    assert.equal(projection[field], 1, `detail-проекция не содержит ${field}`);
  }
  for (const field of FILM_STAT_FIELDS) {
    assert.equal(
      projection[field],
      `$stats.${field}`,
      `detail-проекция не проецирует stats.${field}`
    );
  }

  // Служебное не должно попадать даже в detail-проекцию.
  assert.equal(projection.createdBy, undefined);
  assert.equal(projection.stats, undefined);
  assert.equal(projection.__v, undefined);
});

test('buildProjection возвращает новый объект и не меняет декларацию', () => {
  const first = buildProjection('detail');
  first.injected = 1;
  first.title = 0;

  const second = buildProjection('detail');
  assert.equal(second.injected, undefined, 'следующий вызов получил испорченную проекцию');
  assert.equal(second.title, 1);

  // Каждый вызов — отдельный объект: вызывающий код не может случайно испортить
  // проекцию для остальных (константы в filmAggregates создаются один раз).
  assert.notStrictEqual(buildProjection('card'), buildProjection('card'));
  assert.notStrictEqual(buildProjection('detail'), buildProjection('detail'));

  assert.throws(() => buildProjection('unknown'), TypeError);
  assert.throws(() => buildProjection(), TypeError);

  // Декларация заморожена: случайная запись не должна переехать в следующие
  // ответы молча.
  assert.ok(Object.isFrozen(FILM_FIELDS.card));
  assert.ok(Object.isFrozen(FILM_FIELDS.detail));
});

test('pickFields отдаёт только поля набора и не спредит документ', () => {
  const createdAt = new Date('2020-01-01T00:00:00.000Z');
  const doc = {
    _id: 'id',
    tmdbId: 1,
    title: 'Фильм',
    year: 2020,
    posterPath: '/p.jpg',
    poster: 'https://legacy.example/p.jpg',
    posterColor: '#336699',
    genres: ['Drama'],
    likesCount: 3,
    description: 'Только страница',
    director: 'Режиссёр',
    actors: ['Актёр'],
    trailer: 'https://youtube.example/trailer',
    createdAt,
    createdBy: 'user-id',
    stats: { votesCount: 1 },
    __v: 0,
    // B-FILM/1: поля, которые раньше были живым примером «нового поля вне
    // декларации» (credits), теперь объявлены в FILM_FIELDS.detail. Смысл теста
    // прежний: pickFields — белый список, а не спред; изменился только ответ на
    // вопрос, что считается объявленным. credits обязан доехать до detail и
    // обязан не доехать до card: иначе каталог потянет тяжёлый массив.
    runtime: 136,
    originalTitle: 'The Matrix',
    originalLanguage: 'en',
    tagline: 'Добро пожаловать в реальный мир',
    releaseDate: new Date('1999-03-31'),
    // credits — массив кредитов: cast и crew строки, объявлен в detail.
    credits: [
      { personId: 'person-id', name: 'Актёр', creditType: 'cast', character: 'Нео', order: 0, profilePath: '/actor.jpg' },
      { personId: 'person-id-2', name: 'Режиссёр', creditType: 'crew', job: 'Director', department: 'Directing', order: 1, profilePath: '' }
    ],
    // studios — денормализованный список студий на фильм.
    studios: [{ studioId: 'studio-id', tmdbId: 1, name: 'Студия', logoPath: '/s.jpg', country: 'US' }],
    // media — галерея и видео; странице отдаётся целиком, каталогу не нужна.
    media: {
      backdrops: [{ filePath: '/b.jpg', width: 1920, height: 1080, lang: 'ru' }],
      videos: []
    },
    // B-FILM/3: служебная метка ручных правок (в SERVICE_SCHEMA_FIELDS).
    // Намеренно лежит в документе: pickFields обязан её вырезать, а не
    // пропустить наружу.
    manualFields: ['title']
  };

  // --- card-проекция: НЕ должен содержать тяжелых/страничных полей ---
  const card = pickFields(doc, 'card');
  // Точный набор ключей карточки из декларации.
  assert.deepEqual(Object.keys(card).sort(), [...FILM_FIELDS.card].sort(),
    'card должен содержать ровно поля FILM_FIELDS.card');
  // forbidden: служебные + новые тяжёлые поля, которых card не должен тянуть.
  for (const forbidden of [
    'createdBy', 'stats', '__v', 'description', 'createdAt',
    'credits', 'studios', 'media', 'runtime', 'tagline',
    'releaseDate', 'originalTitle', 'originalLanguage', 'manualFields'
  ]) {
    assert.equal(hasOwn(card, forbidden), false,
      `карточка не должна отдавать ${forbidden}`);
  }
  assert.deepEqual(card.genres, doc.genres, 'значение genres должно сохраниться');

  // --- detail-проекция: должны проходить все declared fields ---
  const detail = pickFields(doc, 'detail');
  // Точный набор ключей детали из декларации.
  assert.deepEqual(Object.keys(detail).sort(), [...FILM_FIELDS.detail].sort(),
    'detail должен содержать ровно поля FILM_FIELDS.detail');
  // В detail forbidden только служебные поля, credits/media теперь объявлены и проходят.
  // manualFields — тоже служебное: импорт читает его отдельным запросом.
  for (const forbidden of ['createdBy', 'stats', '__v', 'manualFields']) {
    assert.equal(hasOwn(detail, forbidden), false,
      `страница не должна отдавать ${forbidden}`);
  }
  // credits обязан пройти в detail — проверяем совпадение по значению.
  assert.deepEqual(detail.credits, doc.credits, 'detail.credits должен совпадать с исходным массивом');
  // media проходит целиком: это поле страницы, а не карточки. Обрезка
  // backdrops до 10 проверяется на схеме в tests/film-credits.test.js.
  assert.equal(detail.media.backdrops[0].filePath, '/b.jpg',
    'detail.media.backdrops[0].filePath должен сохраниться');
  assert.equal(detail.runtime, doc.runtime, 'detail.runtime должен сохраниться');
  assert.equal(detail.releaseDate, doc.releaseDate, 'detail.releaseDate должен сохраниться');
  // description должен пройти (оно в detail).
  assert.equal(detail.description, 'Только страница');

  // Результат — новый объект на каждый вызов, входной документ не мутируется.
  assert.notStrictEqual(pickFields(doc, 'card'), pickFields(doc, 'card'));
  assert.notStrictEqual(pickFields(doc, 'detail'), pickFields(doc, 'detail'));
  assert.equal(hasOwn(doc, 'credits'), true, 'входной документ не должен мутироваться');

  assert.throws(() => pickFields(doc, 'unknown'), TypeError);
});

test('pickFields не добавляет отсутствующие own-properties и понимает mongoose-документ', () => {
  // Частичный документ: отсутствующие поля не должны появиться ключами со
  // значением undefined — иначе JSON-ответ разрастётся полями-призраками.
  const partial = { title: 'Только название' };
  const picked = pickFields(partial, 'detail');
  assert.deepEqual(picked, { title: 'Только название' });
  for (const field of FILM_FIELDS.detail) {
    if (field === 'title') continue;
    assert.equal(hasOwn(picked, field), false, `${field} добавлено как undefined`);
  }

  // Mongoose-документ: pickFields обязан идти через toObject(), а не читать
  // внутренние поля документа. createdBy/статистика не должны утечь, даже если
  // документ их содержит.
  const mongooseDoc = new Film({
    title: 'Монгос',
    year: 2024,
    description: 'Описание',
    createdBy: '507f1f77bcf86cd799439011'
  });

  const card = pickFields(mongooseDoc, 'card');
  assert.equal(card.title, 'Монгос');
  assert.equal(card.year, 2024);
  assert.ok(card._id, 'у mongoose-документа должен сохраниться _id');
  assert.equal(hasOwn(card, 'description'), false);
  assert.equal(hasOwn(card, 'createdBy'), false);
  assert.equal(hasOwn(card, 'stats'), false);
  // createdAt есть в документе (default), но в набор card не входит.
  assert.equal(hasOwn(card, 'createdAt'), false);

  const detail = pickFields(mongooseDoc, 'detail');
  assert.equal(detail.description, 'Описание');
  assert.equal(hasOwn(detail, 'createdBy'), false);
  assert.equal(hasOwn(detail, 'stats'), false);
});

test('filmAggregates не держит своих списков полей, filmView отдаёт PUBLIC_FIELDS', () => {
  // Регрессия на возврат дублирующих констант: если FILM_CARD_FIELDS или
  // FILM_DETAIL_FIELDS появятся снова, «единственное место» перестанет быть
  // единственным, и поле начнут добавлять в двух местах.
  assert.equal('FILM_CARD_FIELDS' in filmAggregates, false);
  assert.equal('FILM_DETAIL_FIELDS' in filmAggregates, false);

  // Проекции в filmAggregates обязаны быть выведены из декларации, а не
  // захардкожены: сравниваем по значению (константы создаются на require).
  assert.deepEqual(filmAggregates.FILM_CARD_PROJECTION, buildProjection('card'));
  assert.deepEqual(filmAggregates.FILM_DETAIL_PROJECTION, buildProjection('detail'));

  assert.deepEqual(filmView.PUBLIC_FIELDS, FILM_FIELDS.detail);

  // filmView зависит от имени публичного контракта ('public'), а не от detail:
  // если PUBLIC_FIELDS сузят, ответ импорта изменится вместе с ним.
  assert.deepEqual(buildProjection('public'), buildProjection('detail'));
  assert.deepEqual(
    pickFields({ title: 'Фильм', description: 'Описание', createdBy: 'id' }, 'public'),
    pickFields({ title: 'Фильм', description: 'Описание', createdBy: 'id' }, 'detail')
  );
  assert.equal(
    filmView.toPublicFilm({ title: 'Фильм', description: 'Описание', createdBy: 'id' }).createdBy,
    undefined
  );
});

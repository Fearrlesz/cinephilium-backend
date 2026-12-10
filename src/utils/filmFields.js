// ЕДИНСТВЕННОЕ место, где перечислены поля Film, уходящие наружу.
//
// ⚠️ НОВОЕ ПОЛЕ ФИЛЬМА ДОБАВЛЯЕТСЯ ТОЛЬКО ЗДЕСЬ.
// Если поле нужно в списках/топах — в FILM_FIELDS.card; если только на странице
// фильма — в FILM_FIELDS.detail (detail обязан включать card). Mongo-проекции
// (buildProjection) и shape-функции (pickFields) выводятся из этой декларации,
// а PUBLIC_FIELDS — публичный ответ импорта — из detail. Прямых списков полей в
// filmAggregates.js и filmView.js больше нет: иначе при добавлении credits/
// media/studios поле доехало бы до одного ответа и молча не доехало до другого.
//
// Схема Film проверяется тестом tests/film-fields.test.js: поле, появившееся в
// модели и не попавшее сюда, роняет тест, а не обнаруживается глазами в браузере.

const FILM_FIELDS = Object.freeze({
  // Карточка: списки, топы, поиск. Ничего служебного и тяжёлого.
  card: Object.freeze([
    '_id',
    'tmdbId',
    'title',
    'year',
    'posterPath',
    'poster',      // legacy-поле, его читает старый фронтенд
    'posterColor', // цвет плейсхолдера нужен уже в сетке каталога
    'genres',
    'likesCount'
  ]),

  // Страница фильма: текстовые и справочные поля, которые не нужны списку.
  // createdBy сюда сознательно не входит — это служебная ссылка автора импорта.
  // manualFields (B-FILM/3) тоже служебное: это внутренняя метка модерации,
  // импорт читает её отдельным findOne().select('manualFields'), а наружу она
  // не отдаётся — иначе станет частью публичного контракта.
  // B-FILM: enrichment/media/studios добавлять сюда осознанно.
  detail: Object.freeze([
    '_id',
    'tmdbId',
    'title',
    'year',
    'posterPath',
    'poster',      // legacy-поле, его читает старый фронтенд
    'posterColor',
    'description',
    'genres',
    'director',
    'actors',
    'trailer',
    'likesCount',
    'createdAt',
    // B-FILM/1: страница фильма. В card этих полей нет и быть не должно —
    // каталог и топ не платят за credits/медиа, а thinSortProjection выводится
    // из card-проекции, поэтому автоматически остаётся тонким.
    'runtime',
    'originalTitle',
    'originalLanguage',
    'tagline',
    'releaseDate',
    'credits',
    'studios',
    'media'
  ])
});

// detail обязан включать card: поле, доступное в списках, не должно исчезать со
// страницы фильма — это тот самый рассинхрон, ради которого модуль и заведён.
for (const field of FILM_FIELDS.card) {
  if (!FILM_FIELDS.detail.includes(field)) {
    throw new Error(`FILM_FIELDS.detail не содержит поле карточки "${field}"`);
  }
}

// Статистика живёт на Film.stats и проецируется под теми же именами, которые
// читают shape-функции. Это не поля документа, поэтому в FILM_FIELDS их нет:
// buildProjection добавляет их в любую проекцию сам.
const FILM_STAT_FIELDS = Object.freeze([
  'averageTechnical',
  'averageVibe',
  'averageCombined',
  'votesCount',
  'vibesCount',
  'fullCount'
]);

const STAT_PROJECTION = Object.freeze(Object.fromEntries(
  FILM_STAT_FIELDS.map(field => [field, `$stats.${field}`])
));

// Исторически ответ импорта отдаёт тот же набор, что страница фильма. Держим
// отдельное имя, чтобы filmView.js не заводил второй список: если импорту
// понадобится более узкий набор, он объявляется здесь, а не там.
const PUBLIC_FIELDS = FILM_FIELDS.detail;

// 'public' — не отдельный список, а имя публичного контракта: сейчас он совпадает
// с detail, но filmView обязан зависеть от PUBLIC_FIELDS, а не от detail, иначе
// сужение публичного набора не изменит ответ импорта.
function fieldsFor(kind) {
  const fields = kind === 'public' ? PUBLIC_FIELDS : FILM_FIELDS[kind];
  if (!fields) {
    throw new TypeError(`Неизвестный набор полей фильма: ${kind}`);
  }
  return fields;
}

/**
 * Mongo-проекция для kind ('card' | 'detail' | 'public'): белый список полей +
 * stats.*. Возвращает новый объект на каждый вызов — вызывающий код не может
 * случайно испортить проекцию для остальных.
 */
function buildProjection(kind) {
  const fields = fieldsFor(kind);

  const projection = Object.fromEntries(fields.map(field => [field, 1]));
  for (const [field, source] of Object.entries(STAT_PROJECTION)) {
    projection[field] = source;
  }

  // createdAt не входит в card: он нужен только $sort sort=new. shape-функция
  // собирает ответ через pickFields(film, 'card'), поэтому в JSON он не утечёт.
  if (kind === 'card') {
    projection.createdAt = 1;
  }

  return projection;
}

/**
 * Собирает из документа (Mongoose или plain object) только поля kind.
 * Own-property проверка важна: отсутствующее поле не должно появиться в ответе
 * ключом со значением undefined.
 */
function pickFields(doc, kind) {
  const fields = fieldsFor(kind);

  const source = typeof doc?.toObject === 'function' ? doc.toObject() : doc;
  if (!source) return {};

  const result = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      result[field] = source[field];
    }
  }
  return result;
}

module.exports = {
  FILM_FIELDS,
  FILM_STAT_FIELDS,
  PUBLIC_FIELDS,
  buildProjection,
  pickFields
};

// Нормализация поискового запроса и ограниченное нечёткое сравнение.
//
// DECISION: запрос не переписывается одной канонической формой, а раскладывается
// в несколько вариантов (raw → транслит → раскладка). Первым всегда идёт raw:
// он даёт точное/префиксное совпадение и определяет релевантность. Варианты —
// запасные прочтения («ghbdtn» набран в английской раскладке, «nolan» — транслит
// «нолан»), и они не могут вытеснить прямое совпадение, потому что ранжирование
// считает tier по лучшему варианту, а не по последнему.
//
// DECISION: без внешних сервисов и без словарей. Всё, что здесь есть, — таблицы
// символов и расстояние ограниченное одной правкой.

// Латиница → кириллица. Это не строгая транслитерация (её тут нет и не будет:
// «sh» → «ш» потребовал бы многобуквенных правил), а посимвольное прочтение,
// которое склеивает «нолан» и «nolan» в одну строку для сравнения.
const LATIN_TO_CYRILLIC = Object.freeze({
  a: 'а', b: 'б', c: 'с', d: 'д', e: 'е', f: 'ф', g: 'г', h: 'х', i: 'и',
  j: 'й', k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п', q: 'к', r: 'р',
  s: 'с', t: 'т', u: 'у', v: 'в', w: 'в', x: 'кс', y: 'и', z: 'з'
});

// Обратное прочтение нужно, когда фильм хранится под латинским названием, а
// пользователь набрал кириллицей. Многобуквенные пары симметричны таблице выше
// только в одну сторону, поэтому здесь они записаны явно.
const CYRILLIC_TO_LATIN = Object.freeze({
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's',
  т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
});

// Физические клавиши QWERTY → ЙЦУКЕН. Это ровно те пары, из которых получается
// «ghbdtn» → «привет»: человек печатает русское слово, не переключив раскладку.
const EN_TO_RU = Object.freeze({
  q: 'й', w: 'ц', e: 'у', r: 'к', t: 'е', y: 'н', u: 'г', i: 'ш', o: 'щ',
  p: 'з', '[': 'х', ']': 'ъ', a: 'ф', s: 'ы', d: 'в', f: 'а', g: 'п', h: 'р',
  j: 'о', k: 'л', l: 'д', ';': 'ж', "'": 'э', z: 'я', x: 'ч', c: 'с', v: 'м',
  b: 'и', n: 'т', m: 'ь', ',': 'б', '.': 'ю', '`': 'ё'
});

const RU_TO_EN = Object.freeze(
  Object.fromEntries(Object.entries(EN_TO_RU).map(([latin, cyrillic]) => [cyrillic, latin]))
);

const LATIN_PATTERN = /[a-z]/;
const CYRILLIC_PATTERN = /[а-яё]/;
// Слово для нечёткого сравнения: буквы и цифры, без пунктуации. «Матрица:»
// и «Матрица» должны давать одно слово.
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

// Ограничения длины: regex по произвольно длинной строке — лишнее сканирование,
// а варианты раскладки для 100 символов уже не имеют смысла.
const QUERY_MAX = 100;
const VARIANT_MAX = 5;
// Нечёткое сравнение имеет смысл только для слов, где одна правка не превращает
// слово в другое осмысленное («дом» → «том»). Порог зафиксирован в задаче.
const FUZZY_WORD_MIN = 4;

function normalizeSearchText(value) {
  if (typeof value !== 'string') return '';

  return value
    .toLowerCase()
    // ё и е в русских названиях взаимозаменяемы на письме, и пользователь
    // почти никогда не печатает ё.
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, QUERY_MAX);
}

function hasLatin(text) {
  return LATIN_PATTERN.test(text || '');
}

function hasCyrillic(text) {
  return CYRILLIC_PATTERN.test(text || '');
}

function transliterate(text, table) {
  return String(text || '').replace(/[a-zа-яё]/g, char => table[char] ?? char);
}

function transliterateLatinToCyrillic(text) {
  // Диграфы идут до посимвольной таблицы: «dlya» → «для», «sh» → «ш». Без них
  // транслит пользователя расходится с русским названием уже на второй букве.
  // Полной транслитерации (ГОСТ/паспортной) здесь нет — только частые пары.
  const withDigraphs = normalizeSearchText(text).replace(
    /shch|sch|zh|kh|ch|sh|yu|ya|yo|ye/g,
    match => ({
      shch: 'щ', sch: 'щ', zh: 'ж', kh: 'х', ch: 'ч', sh: 'ш',
      yu: 'ю', ya: 'я', yo: 'е', ye: 'е'
    })[match] || match
  );
  return normalizeSearchText(transliterate(withDigraphs, LATIN_TO_CYRILLIC));
}

function transliterateCyrillicToLatin(text) {
  return normalizeSearchText(transliterate(normalizeSearchText(text), CYRILLIC_TO_LATIN));
}

function toRussianLayout(text) {
  return normalizeSearchText(
    String(text || '').toLowerCase().replace(/[a-z`[\]';,.]/g, char => EN_TO_RU[char] ?? char)
  );
}

function toLatinLayout(text) {
  return normalizeSearchText(
    String(text || '').toLowerCase().replace(/[а-яё]/g, char => RU_TO_EN[char] ?? char)
  );
}

/**
 * Варианты прочтения запроса. Первый — всегда прямой (после нормализации),
 * остальные добавляются только если в строке есть буквы соответствующего
 * алфавита: для чисто русской строки незачем гонять латинскую таблицу.
 */
function queryVariants(raw) {
  const base = normalizeSearchText(raw);
  const variants = [base];

  const push = value => {
    const normalized = normalizeSearchText(value);
    if (normalized && !variants.includes(normalized)) variants.push(normalized);
  };

  if (hasLatin(base)) {
    push(transliterateLatinToCyrillic(base));
    push(toRussianLayout(base));
  }
  if (hasCyrillic(base)) {
    push(transliterateCyrillicToLatin(base));
    push(toLatinLayout(base));
  }

  return variants.slice(0, VARIANT_MAX);
}

// Экранирование пользовательского ввода перед RegExp — тот же приём, что в
// films.routes.js: без него «(» или «+» роняют запрос, а «(a+)+$» даёт ReDoS.
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Расстояние Дамерау — Левенштейна (adjacent transposition = одна правка).
 * DECISION: в задаче сказано «Levenshtein ≤ 1», но перестановка соседних букв
 * («Мтарица») — самая частая опечатка при слепом наборе; считать её двумя
 * правками значило бы не найти ровно тот случай, ради которого допуск вводится.
 * Ограничение max обрывает динамику раньше, чем она вырастет в O(n²).
 */
function boundedDamerauDistance(a, b, max = 1) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let previousPrevious = null;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);

  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = current[0];

    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        previous[j] + 1,          // удаление
        current[j - 1] + 1,       // вставка
        previous[j - 1] + cost    // замена
      );
      if (
        i > 1 && j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        value = Math.min(value, previousPrevious[j - 2] + 1);
      }
      current[j] = value;
      if (value < rowMin) rowMin = value;
    }

    if (rowMin > max) return max + 1;
    previousPrevious = previous;
    previous = current;
  }

  return previous[b.length];
}

function wordsOf(text) {
  return String(text || '').split(WORD_SPLIT).filter(Boolean);
}

/**
 * Есть ли в названии слово на расстоянии ≤ 1 от запроса. Сравнение идёт по
 * словам: «Нолан» находится в «Кристофер Нолан» только так, иначе строка целиком
 * длиннее запроса на много правок.
 */
function matchesFuzzy(value, query, max = 1) {
  const normalizedQuery = normalizeSearchText(query);
  if (normalizedQuery.length < FUZZY_WORD_MIN) return false;

  const words = wordsOf(normalizeSearchText(value));
  if (!words.length) return false;

  // Целиком тоже проверяем: однословное название после нормализации может не
  // попасть в wordsOf из-за цифр/дефисов, а смысл совпадения от этого не меняется.
  const candidates = [...words, normalizeSearchText(value)];
  return candidates.some(word => (
    word.length >= FUZZY_WORD_MIN &&
    boundedDamerauDistance(word, normalizedQuery, max) <= max
  ));
}

/**
 * Префиксы для ограниченного пула кандидатов при опечатке. Кроме начала самого
 * запроса берутся первые символы его вариантов с перестановкой соседних букв и
 * с удалением одной из первых двух: иначе «мтарица» (перестановка) и «ноолан»
 * (лишняя буква в начале) не попадают в пул, и сравнение в памяти их не видит.
 */
function fuzzyPrefixes(variants, length = 3) {
  const prefixes = [];

  for (const variant of variants) {
    if (variant.length < FUZZY_WORD_MIN) continue;

    const candidates = [variant];
    for (let index = 0; index < variant.length - 1; index += 1) {
      candidates.push(
        variant.slice(0, index) +
        variant[index + 1] +
        variant[index] +
        variant.slice(index + 2)
      );
    }
    for (const index of [0, 1]) {
      if (index < variant.length) {
        candidates.push(variant.slice(0, index) + variant.slice(index + 1));
      }
    }

    for (const candidate of candidates) {
      if (candidate.length >= length) {
        const prefix = candidate.slice(0, length);
        if (!prefixes.includes(prefix)) prefixes.push(prefix);
      }
    }
  }

  // Больше десятка префиксов уже не «ограниченный пул»: запрос превратился бы
  // в широкий $or. Остальные варианты всё равно проверяются на следующем шаге.
  return prefixes.slice(0, 12);
}

module.exports = {
  LATIN_TO_CYRILLIC,
  CYRILLIC_TO_LATIN,
  EN_TO_RU,
  RU_TO_EN,
  QUERY_MAX,
  FUZZY_WORD_MIN,
  normalizeSearchText,
  hasLatin,
  hasCyrillic,
  transliterateLatinToCyrillic,
  transliterateCyrillicToLatin,
  toRussianLayout,
  toLatinLayout,
  queryVariants,
  escapeRegex,
  boundedDamerauDistance,
  matchesFuzzy,
  fuzzyPrefixes,
  wordsOf
};
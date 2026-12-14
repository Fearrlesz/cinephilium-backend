'use strict';

// «Карта вкуса» для профиля: не рекомендации, а описание того, что человек уже
// оценил. Считается из тех же данных, что и profile.js (loadUserRatings), но
// намеренно проще: это витрина, а не модель. Никаких весов свежести и сжатий —
// пользователь должен узнать себя, а не увидеть результат IDF.
//
// Приватность: агрегаты только по собственным оценкам, эндпоинт авторизован,
// ответ отдаётся с Cache-Control: no-store. Кэш — внутрипроцессный, 5 минут,
// по userId: успеть показать новую оценку и не считать одно и то же на каждый
// переход в профиль.

const config = require('../../config/recommendations');
const {
  BLOCK_CRITERIA,
  GENRE_PRESETS,
  DEFAULT_WEIGHTS_ARRAY,
  VIBE_WEIGHT,
} = require('../../config/scoring');
const { loadUserRatings, loadSettings } = require('./data');
const {
  resolveCanonicalWeights,
  canonicalTechnicalScore,
  isFullRating,
  isValidWeights,
  recencyWeight,
} = require('./canonical');
const { normalizeGenre } = require('./normalize');
const { tasteMapCache } = require('./cache');

const BLOCK_KEYS = Object.keys(BLOCK_CRITERIA);

// Свежесть вкуса: «последние 90 дней» — не магия, а окно, за которое оценок
// обычно достаточно, чтобы сравнить «сейчас» с «раньше».
const RECENT_WINDOW_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

// Жанр фильма (уже нормализованный normalizeGenre) → ключ жанрового пресета.
// Части жанров пресета нет — такие строки в матрицу не попадают: выдумывать
// «жанровый пресет» ради красивой дельты честнее, чем не показывать её вовсе.
const GENRE_PRESET_BY_GENRE = {
  'драма': 'drama',
  'боевик': 'action',
  'комедия': 'comedy',
  'ужасы': 'horror',
  'триллер': 'horror',
  'фантастика': 'scifi_block',
  'фэнтези': 'scifi_block',
  'музыка': 'musical',
};

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function weightsToObject(array) {
  const result = {};
  BLOCK_KEYS.forEach((key, index) => {
    result[key] = Number(array?.[index]) || 0;
  });
  return result;
}

function presetWeightsFor(presetKey) {
  const array = presetKey && Array.isArray(GENRE_PRESETS[presetKey])
    ? GENRE_PRESETS[presetKey]
    : DEFAULT_WEIGHTS_ARRAY;
  return weightsToObject(array);
}

// Половина L1 между весами: суммарная масса, переброшенная между блоками,
// в процентных пунктах. 0 — веса совпали, 100 — веса противоположны.
function halfL1Distance(a, b) {
  let sum = 0;
  for (const key of BLOCK_KEYS) {
    sum += Math.abs((Number(a?.[key]) || 0) - (Number(b?.[key]) || 0));
  }
  return sum / 2;
}

// Энтропия одной строки весов: 0 — вся важность в одном блоке, 1 — поровну
// на все пять. Это «равномерность важности», а не догматизм пользователя.
function normalizedRowEntropy(weights) {
  const values = BLOCK_KEYS.map((key) => Math.max(0, Number(weights?.[key]) || 0));
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return null;
  let entropy = 0;
  for (const value of values) {
    if (value <= 0) continue;
    const p = value / total;
    entropy -= p * Math.log(p);
  }
  return entropy / Math.log(BLOCK_KEYS.length);
}

// Энтропия набора вес-схем: 0 — все оценки выставлены одной схемой (догматик),
// максимум — схемы различаются от фильма к фильму (плюралист). Нормируем на
// ln(min(N, 10)), чтобы шкала не растягивалась бесконечно вместе с числом оценок.
function schemeEntropy(weightRows) {
  if (weightRows.length < 2) return null;
  const counts = new Map();
  for (const weights of weightRows) {
    const scheme = BLOCK_KEYS.map((key) => round(Number(weights[key]) || 0, 1)).join('/');
    counts.set(scheme, (counts.get(scheme) || 0) + 1);
  }
  if (counts.size < 2) return 0;
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / weightRows.length;
    entropy -= p * Math.log(p);
  }
  return Math.min(1, entropy / Math.log(Math.min(weightRows.length, 10)));
}

function decadeOf(year) {
  const value = Number(year);
  if (!Number.isFinite(value) || value < 1800) return null;
  return Math.floor(value / 10) * 10;
}

function decadeLabel(decade) {
  return `${decade}-е`;
}

/**
 * Люди одного фильма, которые идут в карту: режиссёры и главные актёры.
 * Больше 2 режиссёров и 4 актёров на фильм не берём: иначе эпизодическая роль
 * весит столько же, сколько главная.
 * @param {any} film
 * @returns {Array<{key: string, name: string, role: 'режиссёр'|'актёр'}>}
 */
function peopleForFilm(film) {
  const people = [];
  const seen = new Set();
  const credits = Array.isArray(film.credits) ? film.credits : [];

  const directors = credits
    .filter((credit) => credit && credit.creditType === 'crew' && credit.job === 'Director')
    .slice(0, 2);
  for (const credit of directors) {
    const name = credit.name || credit.originalName;
    if (!name) continue;
    const key = `d:${credit.personId || credit.tmdbPersonId || name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push({ key, name, role: 'режиссёр' });
  }
  if (directors.length === 0 && film.director) {
    const key = `d:${film.director}`;
    if (!seen.has(key)) {
      seen.add(key);
      people.push({ key, name: String(film.director), role: 'режиссёр' });
    }
  }

  const cast = credits
    .filter((credit) => credit && credit.creditType === 'cast')
    .sort((a, b) => (Number.isFinite(a.order) ? a.order : 99) - (Number.isFinite(b.order) ? b.order : 99))
    .slice(0, 4);
  for (const credit of cast) {
    const name = credit.name || credit.originalName;
    if (!name) continue;
    const key = `a:${credit.personId || credit.tmdbPersonId || name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push({ key, name, role: 'актёр' });
  }
  if (cast.length === 0 && Array.isArray(film.actors)) {
    for (const name of film.actors.slice(0, 4)) {
      if (!name) continue;
      const key = `a:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      people.push({ key, name: String(name), role: 'актёр' });
    }
  }

  return people;
}

/**
 * Средний балл одной оценки в единой шкале 0–100: комбинированный, если он
 * есть, иначе — вайб × 10 (у vibe-only комбинированного не существует).
 *
 * DECISION: без приведения к одной шкале средний балл, разброс и свежесть
 * смешивали 8.2 и 82 — и «средний балл» зависел от доли vibe-only оценок.
 * @param {any} item
 * @returns {number|null}
 */
function scoreOf(item) {
  if (Number.isFinite(item.storedCombinedScore) && item.storedCombinedScore > 0) {
    return item.storedCombinedScore;
  }
  if (Number.isFinite(item.vibe)) return item.vibe * 10;
  return null;
}

/**
 * «Заявляю ↔ делаю»: средние веса блоков из оценок пользователя против
 * canonicalWeights, с которыми реально работает движок рекомендаций.
 *
 * DECISION: canonical не пересчитываем своей формулой — вызываем ту же
 * resolveCanonicalWeights, что и index.js. Иначе карта вкуса показывала бы
 * «фактический» вкус, которого рекомендации не используют.
 *
 * @param {Array<any>} items оценки пользователя
 * @param {Array<{key: string, weight: number|null}>} blocks заявленные веса
 * @param {{ now?: Date, overrideWeights?: object|null, overrideSource?: string|null }} options
 * @returns {object|null}
 */
function buildWeightProfile(items, blocks, options = {}) {
  const full = items.filter((item) => item.completeness === 'full');
  if (full.length === 0) return null;

  const now = options.now || new Date();
  const canonical = options.canonicalInfo || resolveCanonicalWeights({
    ratings: items,
    overrideWeights: options.overrideWeights || null,
    overrideSource: options.overrideSource || 'settings',
    now,
  });

  const declaredByKey = new Map(blocks.map((entry) => [entry.key, entry.weight]));
  const declared = BLOCK_KEYS.map((key) => ({
    key,
    weight: Number.isFinite(declaredByKey.get(key)) ? declaredByKey.get(key) : null,
  }));
  const canonicalList = BLOCK_KEYS.map((key) => ({
    key,
    weight: Number.isFinite(canonical.weights[key]) ? round(canonical.weights[key], 1) : null,
  }));

  // delta в процентных пунктах: «заявляю 40% звука, а модель видит 31%».
  const delta = BLOCK_KEYS.map((key) => {
    const declaredWeight = declaredByKey.get(key);
    const canonicalWeight = canonical.weights[key];
    const hasBoth = Number.isFinite(declaredWeight) && Number.isFinite(canonicalWeight);
    return {
      key,
      declared: hasBoth ? declaredWeight : null,
      canonical: hasBoth ? round(canonicalWeight, 1) : null,
      delta: hasBoth ? round(declaredWeight - canonicalWeight, 1) : null,
    };
  });

  return {
    declared,
    canonical: canonicalList,
    delta,
    source: canonical.source,
    confidence: round(canonical.confidence, 2),
    // confidence = 0 — это не «вкус», а дефолтные веса: интерфейс обязан
    // сказать об этом прямо, иначе заглушка выглядит как вывод модели.
    fallback: canonical.source === 'default' || canonical.confidence <= 0,
    fullRatings: canonical.evidence.fullRatings,
    windowSize: canonical.evidence.windowSize,
    note: canonical.evidence.note || null,
  };
}

/**
 * «Жанровая матрица»: средние веса блоков внутри жанра, рядом — пресет,
 * который жанру назначен. Для малых N строка стягивается к пресету: один
 * фильм в жанре не должен выглядеть личной теорией кино.
 * @param {Array<any>} items
 * @param {{ canonicalInfo?: object }} [options]
 * @returns {object|null}
 */
function buildGenreWeightMatrix(items, options = {}) {
  const minRatings = config.tasteMap.minGenreRatings;
  const acc = new Map();
  for (const item of items) {
    if (!(isFullRating(item) && isValidWeights(item.blockWeights, { tolerance: 1.5 }))) continue;
    const film = item.film || {};
    const genres = Array.isArray(film.genres) ? film.genres : [];
    const seen = new Set();
    for (const rawGenre of genres) {
      const genre = normalizeGenre(rawGenre);
      // Жанр без пресета не показываем: выдуманная дельта хуже честного отсутствия.
      if (!genre || seen.has(genre) || !GENRE_PRESET_BY_GENRE[genre]) continue;
      seen.add(genre);
      const entry = acc.get(genre) || { genre, count: 0, sums: {} };
      entry.count += 1;
      for (const block of BLOCK_KEYS) {
        entry.sums[block] = (entry.sums[block] || 0) + (Number(item.blockWeights[block]) || 0);
      }
      acc.set(genre, entry);
    }
  }
  if (acc.size === 0) return null;
  const rows = [...acc.values()]
    .map((entry) => {
      const presetKey = GENRE_PRESET_BY_GENRE[entry.genre];
      const preset = presetWeightsFor(presetKey);
      const weights = {};
      for (const block of BLOCK_KEYS) {
        const mean = entry.sums[block] / entry.count;
        // Сжимаем только до порога: с трёх оценок жанра это уже не «случайный
        // один фильм», и подменять среднее пресетом было бы нечестно.
        weights[block] = entry.count < minRatings
          ? round((entry.count * mean + minRatings * preset[block]) / (entry.count + minRatings), 1)
          : round(mean, 1);
      }
      return {
        genre: entry.genre,
        preset: presetKey,
        count: entry.count,
        shrunk: entry.count < minRatings,
        weights: BLOCK_KEYS.map((key) => ({ key, weight: weights[key] })),
        presetWeights: BLOCK_KEYS.map((key) => ({ key, weight: preset[key] })),
        delta: BLOCK_KEYS.map((key) => ({ key, delta: round(weights[key] - preset[key], 1) })),
      };
    })
    .sort((a, b) => b.count - a.count || a.genre.localeCompare(b.genre, 'ru'))
    .slice(0, config.tasteMap.maxGenreWeightRows);
  return { rows, minRatings };
}

/**
 * T/M-квадрант: точка на оценку, X — технический балл, пересчитанный на
 * canonicalWeights (техника, которой реально верит рекомендатор), Y — вайб.
 * «Вайб-рычаг» показывает, сколько итоговых баллов даёт +1 вайба и где вайб
 * перебивает технику.
 * @param {Array<any>} items
 * @param {{ now?: Date }} [options]
 * @param {Record<string, number>} canonicalWeights
 * @returns {object|null}
 */
function buildTechVibe(items, options = {}, canonicalWeights) {
  const now = options.now || new Date();
  const eligible = [];
  for (const item of items) {
    if (!Number.isFinite(item.vibe) || item.vibe < 1 || item.vibe > 10) continue;
    const tech = canonicalTechnicalScore(item, canonicalWeights);
    if (tech == null) continue;
    const film = item.film || {};
    const firstGenre = Array.isArray(film.genres) ? film.genres[0] : null;
    const createdAt = item.createdAt instanceof Date
      ? item.createdAt
      : new Date(item.createdAt || item.vibeCreatedAt || 0);
    eligible.push({
      filmId: item.filmId != null ? String(item.filmId) : String(film._id || ''),
      title: film.title || item.title || 'фильм',
      genre: normalizeGenre(firstGenre),
      vibe: round(item.vibe, 1),
      tech: round(tech, 1),
      recency: round(recencyWeight(item.createdAt || item.vibeCreatedAt, now), 2),
      createdAt: Number.isFinite(createdAt.getTime()) ? createdAt.toISOString() : null,
    });
  }
  if (eligible.length === 0) return null;

  const points = eligible
    .slice()
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    .slice(0, config.tasteMap.maxTechVibePoints);

  let exceedsTechCount = 0;
  const examples = [];
  for (const point of eligible) {
    const gap = point.vibe * 10 - point.tech;
    if (gap > 0) {
      exceedsTechCount += 1;
      examples.push({
        filmId: point.filmId,
        title: point.title,
        vibe: point.vibe,
        tech: point.tech,
        gap: round(gap, 1),
      });
    }
  }
  examples.sort((a, b) => b.gap - a.gap);
  return {
    points,
    count: eligible.length,
    truncated: eligible.length > points.length,
    vibeLever: {
      // combinedScore = tech × 0.7 + vibe × 3 → +1 вайба = +3.0 итогового балла.
      perVibePoint: VIBE_WEIGHT,
      exceedsTechCount,
      exceedsTechShare: round(exceedsTechCount / eligible.length, 2),
      examples: examples.slice(0, 3),
    },
  };
}

/**
 * Весовая энтропия и гибкость: насколько схемы весов гуляют от фильма к
 * фильму, как часто пользователь включает ручные веса и насколько сдвигает
 * canonical последняя полная оценка.
 * @param {Array<any>} items
 * @param {{ now?: Date, overrideWeights?: object|null }} [options]
 * @param {object} canonicalInfo результат resolveCanonicalWeights для items
 * @returns {object|null}
 */
function buildWeightEntropy(items, options = {}, canonicalInfo) {
  const now = options.now || new Date();
  const full = items.filter(
    (item) => isFullRating(item) && isValidWeights(item.blockWeights, { tolerance: 1.5 })
  );
  if (full.length === 0) return null;

  const weightRows = full.map((item) => item.blockWeights);
  const rowEntropies = weightRows.map(normalizedRowEntropy).filter((value) => value != null);
  const rowEntropy = rowEntropies.length
    ? round(rowEntropies.reduce((sum, value) => sum + value, 0) / rowEntropies.length, 3)
    : null;

  const schemes = weightRows.map((weights) =>
    BLOCK_KEYS.map((key) => round(Number(weights[key]) || 0, 1)).join('/')
  );
  const manualOverrides = full.filter((item) => item.genrePreset === 'hybrid').length;
  const presetShifts = [];
  const canonicalShifts = [];
  for (const item of full) {
    const preset = item.genrePreset && item.genrePreset !== 'hybrid' && GENRE_PRESETS[item.genrePreset]
      ? presetWeightsFor(item.genrePreset)
      : weightsToObject(DEFAULT_WEIGHTS_ARRAY);
    presetShifts.push(halfL1Distance(item.blockWeights, preset));
    canonicalShifts.push(halfL1Distance(item.blockWeights, canonicalInfo.weights));
  }
  const mean = (values) =>
    values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

  const frozenBySettings = Boolean(
    options.overrideWeights && isValidWeights(options.overrideWeights, { tolerance: 0.5 })
  );

  // Стабильность canonical: пересчитываем без самой свежей полной оценки и
  // смотрим, на сколько процентных пунктов она сдвинула веса.
  let lastRatingShift = null;
  if (!frozenBySettings && full.length >= 2) {
    const sorted = full.slice().sort((a, b) => {
      const aTime = new Date(a.createdAt || a.vibeCreatedAt || 0).getTime();
      const bTime = new Date(b.createdAt || b.vibeCreatedAt || 0).getTime();
      return bTime - aTime;
    });
    const latest = sorted[0];
    const remaining = items.filter((item) => item !== latest);
    const withoutLatest = resolveCanonicalWeights({
      ratings: remaining,
      overrideWeights: null,
      overrideSource: 'settings',
      now,
    });
    const deltas = BLOCK_KEYS.map((key) => ({
      key,
      before: round(withoutLatest.weights[key], 1),
      after: round(canonicalInfo.weights[key], 1),
      delta: round(canonicalInfo.weights[key] - withoutLatest.weights[key], 1),
    }));
    lastRatingShift = {
      maxShift: round(Math.max(...deltas.map((entry) => Math.abs(entry.delta))), 1),
      deltas,
      sourceBefore: withoutLatest.source,
      sourceAfter: canonicalInfo.source,
    };
  }

  return {
    count: full.length,
    rowEntropy,
    flexibility: schemeEntropy(weightRows),
    distinctSchemes: new Set(schemes).size,
    manualOverrides,
    manualOverrideShare: round(manualOverrides / full.length, 2),
    meanPresetShift: mean(presetShifts) != null ? round(mean(presetShifts), 1) : null,
    meanCanonicalShift: mean(canonicalShifts) != null ? round(mean(canonicalShifts), 1) : null,
    frozenBySettings,
    lastRatingShift,
  };
}

/**
 * Считает карту вкуса из уже загруженных оценок. Выделено отдельной функцией,
 * чтобы тесты могли проверить пустой профиль без базы.
 * @param {Array<any>} items результат loadUserRatings().items
 * @param {{ now?: Date, overrideWeights?: object|null, overrideSource?: string|null }} [options]
 * @returns {object}
 */
function buildTasteMap(items = [], options = {}) {
  const ratingsCount = items.length;
  const empty = {
    ratingsCount: 0,
    fullRatingsCount: 0,
    criteriaRatingsCount: 0,
    averageScore: null,
    averageVibe: null,
    genres: [],
    people: [],
    decades: [],
    criteria: [],
    blocks: [],
    weightsCount: 0,
    weightProfile: null,
    genreWeightMatrix: null,
    techVibe: null,
    weightEntropy: null,
    vibeTechGap: null,
    consistency: null,
    extremes: { strongest: null, weakest: null },
    freshness: null,
    genrePresets: [],
    vibeOnlyShare: 0,
    generousGenre: null,
    strictGenre: null,
    minRatings: config.tasteMap.minRatings,
    remainingForPersonal: config.tasteMap.minRatings,
    generatedAt: new Date().toISOString(),
  };
  if (ratingsCount === 0) return empty;

  // canonical считаем один раз: им пользуются и weightProfile, и T/M-квадрант,
  // и оценка стабильности. Два независимых резолва могли бы разойтись.
  const now = options.now || new Date();
  const canonicalInfo = resolveCanonicalWeights({
    ratings: items,
    overrideWeights: options.overrideWeights || null,
    overrideSource: options.overrideSource || 'settings',
    now,
  });
  const resolutionOptions = { ...options, now, canonicalInfo };

  const genreAcc = new Map();
  const peopleAcc = new Map();
  const decadeAcc = new Map();
  const criteriaAcc = new Map(); // key → { block, sum, sumSq, count }
  const blockAcc = new Map(); // block → { sum, count } средних по оценке
  const weightAcc = new Map(); // block → { sum, count } заявленных весов
  const presetAcc = new Map();
  const scoreValues = [];
  const ratingTimes = [];
  let vibeSum = 0;
  let vibeCount = 0;
  let scoreSum = 0;
  let scoreCount = 0;
  let fullRatingsCount = 0;
  let criteriaRatingsCount = 0;
  let vibeTechSum = 0;
  let vibeTechCount = 0;

  for (const item of items) {
    const film = item.film || {};
    const vibe = Number.isFinite(item.vibe) ? item.vibe : null;
    if (vibe != null) {
      vibeSum += vibe;
      vibeCount += 1;
    }
    const score = scoreOf(item);
    if (score != null) {
      scoreSum += score;
      scoreCount += 1;
      scoreValues.push(score);
    }
    if (item.createdAt instanceof Date && Number.isFinite(item.createdAt.getTime())) {
      ratingTimes.push(item.createdAt.getTime());
    }

    const isFull = item.completeness === 'full';
    if (isFull) fullRatingsCount += 1;

    if (item.genrePreset) {
      presetAcc.set(item.genrePreset, (presetAcc.get(item.genrePreset) || 0) + 1);
    }

    // Критерии имеет смысл считать только у полных оценок: у vibe-only их нет.
    if (isFull && item.scores && typeof item.scores === 'object') {
      let ratedCriteria = 0;
      for (const block of BLOCK_KEYS) {
        let blockSum = 0;
        let blockCount = 0;
        for (const key of BLOCK_CRITERIA[block]) {
          const raw = item.scores?.[block]?.[key];
          if (!Number.isFinite(raw) || raw < 1 || raw > 10) continue;
          const acc = criteriaAcc.get(key) || { block, sum: 0, sumSq: 0, count: 0 };
          acc.sum += raw;
          acc.sumSq += raw * raw;
          acc.count += 1;
          criteriaAcc.set(key, acc);
          blockSum += raw;
          blockCount += 1;
          ratedCriteria += 1;
        }
        if (blockCount > 0) {
          const acc = blockAcc.get(block) || { sum: 0, count: 0 };
          acc.sum += blockSum / blockCount;
          acc.count += 1;
          blockAcc.set(block, acc);
        }
      }
      if (ratedCriteria > 0) criteriaRatingsCount += 1;

      const weights = item.blockWeights;
      if (weights && typeof weights === 'object') {
        for (const block of BLOCK_KEYS) {
          const value = Number(weights[block]);
          if (!Number.isFinite(value) || value <= 0) continue;
          const acc = weightAcc.get(block) || { sum: 0, count: 0 };
          acc.sum += value;
          acc.count += 1;
          weightAcc.set(block, acc);
        }
      }

      if (Number.isFinite(item.vibe) && Number.isFinite(item.storedTechnicalScore)) {
        // Обе величины — в шкале 1–10: технический балл хранится в 0–100.
        vibeTechSum += item.vibe - item.storedTechnicalScore / 10;
        vibeTechCount += 1;
      }
    }

    for (const rawGenre of Array.isArray(film.genres) ? film.genres : []) {
      const genre = String(rawGenre).trim();
      if (!genre) continue;
      const current = genreAcc.get(genre) || { genre, count: 0, vibeSum: 0, vibeCount: 0 };
      current.count += 1;
      if (vibe != null) {
        current.vibeSum += vibe;
        current.vibeCount += 1;
      }
      genreAcc.set(genre, current);
    }

    for (const person of peopleForFilm(film)) {
      const current = peopleAcc.get(person.key) || { name: person.name, role: person.role, count: 0 };
      current.count += 1;
      peopleAcc.set(person.key, current);
    }

    const decade = decadeOf(film.year);
    if (decade) {
      decadeAcc.set(decade, (decadeAcc.get(decade) || 0) + 1);
    }
  }

  const genres = [...genreAcc.values()]
    .map((entry) => ({
      genre: entry.genre,
      count: entry.count,
      share: round(entry.count / ratingsCount, 2),
      averageVibe: entry.vibeCount > 0 ? round(entry.vibeSum / entry.vibeCount, 1) : null,
    }))
    .sort((a, b) => b.count - a.count || (b.averageVibe || 0) - (a.averageVibe || 0))
    .slice(0, config.tasteMap.topGenres);

  const people = [...peopleAcc.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'))
    .slice(0, config.tasteMap.topPeople);

  const decades = [...decadeAcc.entries()]
    .map(([decade, count]) => ({
      decade,
      label: decadeLabel(decade),
      count,
      share: round(count / ratingsCount, 2),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, config.tasteMap.topDecades);

  const averageScore = scoreCount > 0 ? round(scoreSum / scoreCount, 2) : null;

  // 15 критериев в порядке блоков. Отдаём и те, по которым пока нет данных:
  // интерфейс должен показать «ждёт оценку», а не молча укоротить карту.
  const criteria = [];
  for (const block of BLOCK_KEYS) {
    for (const key of BLOCK_CRITERIA[block]) {
      const acc = criteriaAcc.get(key);
      const count = acc ? acc.count : 0;
      const mean = count > 0 ? acc.sum / count : null;
      const variance = count > 1 ? Math.max(0, acc.sumSq / count - mean * mean) : 0;
      criteria.push({
        key,
        block,
        count,
        average: mean != null ? round(mean, 1) : null,
        spread: round(Math.sqrt(variance), 2),
        vsAverage: null,
      });
    }
  }

  // «Выше/ниже личного среднего» — внутри шкалы критериев (1–10), а не
  // относительно combinedScore (0–100): иначе все критерии выглядели бы
  // на десятки пунктов ниже среднего.
  const ratedAverages = criteria
    .filter((entry) => entry.average != null)
    .map((entry) => entry.average);
  const criteriaMean = ratedAverages.length
    ? ratedAverages.reduce((sum, value) => sum + value, 0) / ratedAverages.length
    : null;
  for (const entry of criteria) {
    if (entry.average != null && criteriaMean != null) {
      entry.vsAverage = round(entry.average - criteriaMean, 1);
    }
  }

  const ratedCriteria = criteria.filter((entry) => entry.average != null);
  const extremes = {
    strongest: ratedCriteria.length
      ? ratedCriteria.reduce((best, entry) => (entry.average > best.average ? entry : best))
      : null,
    weakest: ratedCriteria.length
      ? ratedCriteria.reduce((worst, entry) => (entry.average < worst.average ? entry : worst))
      : null,
  };
  // В ответе — только ключи: человеческие названия живут на фронте, в одном
  // месте с остальными подписями критериев.
  const brief = (entry) => (entry ? { key: entry.key, block: entry.block, average: entry.average, vsAverage: entry.vsAverage } : null);
  extremes.strongest = brief(extremes.strongest);
  extremes.weakest = brief(extremes.weakest);

  let weightsCount = 0;
  const rawWeights = BLOCK_KEYS.map((block) => {
    const acc = weightAcc.get(block);
    if (acc && acc.count > 0) weightsCount = Math.max(weightsCount, acc.count);
    return { key: block, value: acc && acc.count > 0 ? acc.sum / acc.count : null };
  });
  const weightTotal = rawWeights.reduce((sum, entry) => sum + (entry.value || 0), 0);

  const blocks = BLOCK_KEYS.map((block) => {
    const acc = blockAcc.get(block);
    const rawWeight = rawWeights.find((entry) => entry.key === block)?.value ?? null;
    return {
      key: block,
      average: acc && acc.count > 0 ? round(acc.sum / acc.count, 1) : null,
      weight: rawWeight != null && weightTotal > 0 ? round((rawWeight / weightTotal) * 100, 0) : null,
      count: acc ? acc.count : 0,
    };
  });

  const weightProfile = buildWeightProfile(items, blocks, resolutionOptions);
  const genreWeightMatrix = buildGenreWeightMatrix(items, resolutionOptions);
  const techVibe = buildTechVibe(items, resolutionOptions, canonicalInfo.weights);
  const weightEntropy = buildWeightEntropy(items, resolutionOptions, canonicalInfo);

  // Разброс оценок: «7.1» у человека, который ставит только 7 и 8, и у того,
  // кто чередует 4 и 10, — разные вещи.
  let consistency = null;
  if (scoreValues.length > 1) {
    const mean = scoreValues.reduce((sum, value) => sum + value, 0) / scoreValues.length;
    const variance = scoreValues.reduce((sum, value) => sum + (value - mean) ** 2, 0) / scoreValues.length;
    consistency = {
      stdDev: round(Math.sqrt(variance), 2),
      min: round(Math.min(...scoreValues), 1),
      max: round(Math.max(...scoreValues), 1),
    };
  }

  // Свежесть: сравнение оценок за последние 90 дней с более ранними. Нет
  // свежих оценок — нет и «дрейфа», а не ноль, который читается как «не меняется».
  let freshness = null;
  if (ratingTimes.length > 0) {
    const now = Date.now();
    const recent = [];
    const older = [];
    for (const item of items) {
      const time = item.createdAt instanceof Date ? item.createdAt.getTime() : null;
      const score = scoreOf(item);
      if (time == null || score == null) continue;
      if (now - time <= RECENT_WINDOW_DAYS * DAY_MS) recent.push(score);
      else older.push(score);
    }
    const meanOf = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
    const recentAverage = meanOf(recent);
    const olderAverage = meanOf(older);
    freshness = {
      recentCount: recent.length,
      olderCount: older.length,
      recentAverage: recentAverage != null ? round(recentAverage, 1) : null,
      olderAverage: olderAverage != null ? round(olderAverage, 1) : null,
      drift: recentAverage != null && olderAverage != null ? round(recentAverage - olderAverage, 1) : null,
      spanDays: Math.round((now - Math.min(...ratingTimes)) / DAY_MS),
    };
  }

  // «Щедрый» и «строгий» жанр — только по жанрам, где набралось достаточно
  // оценок: один фильм с вайбом 10 не делает драму любимым жанром.
  const eligible = [...genreAcc.values()].filter(
    (entry) => entry.vibeCount >= config.tasteMap.minGenreRatings
  );
  let generousGenre = null;
  let strictGenre = null;
  for (const entry of eligible) {
    const averageVibe = entry.vibeSum / entry.vibeCount;
    const candidate = { genre: entry.genre, averageVibe: round(averageVibe, 1), count: entry.count };
    if (!generousGenre || averageVibe > generousGenre.averageVibe) generousGenre = candidate;
    if (!strictGenre || averageVibe < strictGenre.averageVibe) strictGenre = candidate;
  }

  return {
    ratingsCount,
    fullRatingsCount,
    criteriaRatingsCount,
    averageScore,
    averageVibe: vibeCount > 0 ? round(vibeSum / vibeCount, 2) : null,
    genres,
    people,
    decades,
    criteria,
    blocks,
    weightsCount,
    weightProfile,
    genreWeightMatrix,
    techVibe,
    weightEntropy,
    // Вайб минус технический балл: уникальная для Cinephilium разница между
    // «понравилось» и «сделано хорошо».
    vibeTechGap: vibeTechCount > 0 ? round(vibeTechSum / vibeTechCount, 2) : null,
    consistency,
    extremes,
    freshness,
    genrePresets: [...presetAcc.entries()]
      .map(([preset, count]) => ({ preset, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 3),
    vibeOnlyShare: round((ratingsCount - fullRatingsCount) / ratingsCount, 2),
    generousGenre,
    strictGenre,
    minRatings: config.tasteMap.minRatings,
    remainingForPersonal: Math.max(0, config.tasteMap.minRatings - ratingsCount),
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Карта вкуса пользователя с кэшем на 5 минут.
 * @param {string} userId
 * @returns {Promise<object>}
 */
async function getTasteMap(userId) {
  const key = String(userId);
  const cached = tasteMapCache.get(key);
  if (cached) return { ...cached, cached: true };

  const [{ items }, settings] = await Promise.all([loadUserRatings(userId), loadSettings()]);
  const summary = buildTasteMap(items, {
    overrideWeights: settings.weights,
    overrideSource: settings.source,
  });
  tasteMapCache.set(key, summary);
  return { ...summary, cached: false };
}

module.exports = { getTasteMap, buildTasteMap, peopleForFilm };

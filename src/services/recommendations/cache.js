'use strict';

// Единая точка для кэшей рекомендаций.
//
// Зачем отдельный модуль: кэшей теперь три (похожие фильмы, гостевая подборка,
// карта вкуса), и у каждого свой TTL. Если инвалидация будет размазана по
// роутам, рано или поздно один из кэшей забудут — и пользователь увидит
// «Похожее» по старым данным через сутки после оценки.
//
// DECISION: здесь же живёт реестр инвалидаторов. index.js кладёт в него сброс
// кэша весов, similar.js — сброс снимка каталога. Сам cache.js не знает ни про
// mongoose, ни про движок, поэтому не возникает циклических require.

const config = require('../../config/recommendations');

/**
 * LRU с TTL. Размер и время жизни — из конфига, чтобы не плодить магические
 * числа по месту использования.
 *
 * @param {{ ttlMs: number, max: number, name: string }} options
 * @returns {{ get: Function, set: Function, delete: Function, clear: Function, size: number, stats: Function }}
 */
function createLru({ ttlMs, max, name }) {
  const store = new Map();
  let hits = 0;
  let misses = 0;

  function get(key) {
    const entry = store.get(key);
    if (!entry) {
      misses += 1;
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      store.delete(key);
      misses += 1;
      return null;
    }
    // Переустановка ключа двигает его в конец — это и есть LRU.
    store.delete(key);
    store.set(key, entry);
    hits += 1;
    return entry.value;
  }

  function set(key, value) {
    store.delete(key);
    store.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (store.size > max) {
      const oldest = store.keys().next().value;
      store.delete(oldest);
    }
    return value;
  }

  function del(key) {
    return store.delete(key);
  }

  function clear() {
    store.clear();
    hits = 0;
    misses = 0;
  }

  return {
    get,
    set,
    delete: del,
    clear,
    get size() {
      return store.size;
    },
    stats() {
      return { name, size: store.size, max, ttlMs, hits, misses };
    },
  };
}

// «Похожее» на страницу фильма: 1 час, 500 фильмов.
const similarCache = createLru({
  ttlMs: config.similar.cacheTtlMs,
  max: config.similar.cacheMax,
  name: 'similar',
});

// Гостевая подборка не персонализирована, поэтому ключ — только limit.
const guestCache = createLru({
  ttlMs: config.guest.cacheTtlMs,
  max: config.guest.cacheMax,
  name: 'guest',
});

// Карта вкуса — персональные агрегаты: 5 минут, не больше.
const tasteMapCache = createLru({
  ttlMs: config.tasteMap.cacheTtlMs,
  max: config.tasteMap.cacheMax,
  name: 'tasteMap',
});

const invalidators = new Set();
// Хуки полного сброса — для тестов и админских действий. Отдельно от
// инвалидаторов: инвалидатор получает userId/filmId и сбрасывает точечно,
// а хук обязан вернуть процесс в состояние «как будто ничего не считали».
const resetHooks = new Set();

/**
 * Подписка на полный сброс.
 * @param {Function} fn
 * @returns {() => void}
 */
function registerResetHook(fn) {
  resetHooks.add(fn);
  return () => resetHooks.delete(fn);
}

/**
 * Подписка на инвалидацию. Возвращает функцию отписки (нужна тестам).
 * @param {string} name
 * @param {(payload: { userId?: string, filmId?: string }) => void} fn
 * @returns {() => void}
 */
function registerInvalidator(name, fn) {
  const entry = { name, fn };
  invalidators.add(entry);
  return () => invalidators.delete(entry);
}

/**
 * Сбросить всё, что могло устареть после записи оценки или фидбэка.
 *
 * Не бросает исключений: вызывается из обработчиков записи, и упавшая
 * инвалидация не имеет права уронить сохранение оценки.
 *
 * @param {{ userId?: string, filmId?: string }} [payload]
 * @returns {{ cleared: string[] }}
 */
function invalidateRecommendationCaches(payload = {}) {
  const userId = payload.userId ? String(payload.userId) : null;
  const filmId = payload.filmId ? String(payload.filmId) : null;
  const cleared = [];

  try {
    if (filmId) {
      similarCache.delete(filmId);
      cleared.push('similar:film');
    } else {
      similarCache.clear();
      cleared.push('similar:all');
    }
  } catch { /* кэш не должен ронять запрос */ }

  try {
    // Гостевая подборка зависит от агрегатов фильма, а не от пользователя.
    guestCache.clear();
    cleared.push('guest');
  } catch { /* ignore */ }

  try {
    if (userId) {
      tasteMapCache.delete(userId);
      cleared.push('tasteMap:user');
    } else {
      tasteMapCache.clear();
      cleared.push('tasteMap:all');
    }
  } catch { /* ignore */ }

  for (const { name, fn } of invalidators) {
    try {
      fn({ userId, filmId });
      cleared.push(name);
    } catch (error) {
      // Инвалидатор сломался — это повод для лога, но не для 500.
      console.warn(`[recs] инвалидатор ${name} упал: ${error.message}`);
    }
  }

  return { cleared };
}

/**
 * Полный сброс — только для тестов и явных административных действий.
 */
function resetRecommendationCaches() {
  similarCache.clear();
  guestCache.clear();
  tasteMapCache.clear();
  for (const fn of resetHooks) {
    try {
      fn();
    } catch (error) {
      console.warn(`[recs] hook сброса упал: ${error.message}`);
    }
  }
}

module.exports = {
  createLru,
  similarCache,
  guestCache,
  tasteMapCache,
  registerInvalidator,
  registerResetHook,
  invalidateRecommendationCaches,
  resetRecommendationCaches,
};

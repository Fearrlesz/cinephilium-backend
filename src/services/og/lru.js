// Простой LRU-кэш в памяти процесса.
//
// DECISION: без внешней зависимости и без TTL. Ключ картинки включает updatedAt
// фильма и его агрегаты, поэтому устаревшая запись физически недостижима — она
// вытесняется по размеру, а не по времени. Map хранит порядок вставки: при
// чтении перекладываем запись в конец, при переполнении удаляем первую.
//
// Помимо числа записей кэш умеет держать бюджет по байтам: 200 OG-картинок по
// 400–600 КБ — это 100 МБ, а инстанс на Render живёт в 512 МБ. Поэтому сверху
// стоит ещё и лимит памяти, при переполнении вытесняются самые старые записи.

class LruCache {
  /**
   * @param {number} maxEntries максимум записей
   * @param {{maxBytes?:number, sizeOf?:(value:any)=>number}} [options]
   */
  constructor(maxEntries, options = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 1);
    this.maxBytes = Math.max(0, Number(options.maxBytes) || 0);
    this.sizeOf = typeof options.sizeOf === 'function' ? options.sizeOf : null;
    this.map = new Map();
    this.bytes = 0;
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    if (!this.map.has(key)) {
      this.misses += 1;
      return undefined;
    }

    const value = this.map.get(key);
    // Перекладываем в конец: самая свежая запись — самая нужная.
    this.map.delete(key);
    this.map.set(key, value);
    this.hits += 1;
    return value;
  }

  set(key, value) {
    if (this.map.has(key)) {
      const previous = this.map.get(key);
      this.bytes -= this.sizeOf ? this.sizeOf(previous) : 0;
      this.map.delete(key);
    }

    this.map.set(key, value);
    if (this.sizeOf) this.bytes += this.sizeOf(value);

    while (this.map.size > this.maxEntries) {
      this.evictOldest();
    }

    // Бюджет по памяти не должен выкинуть единственную запись: иначе кэш
    // «мигает» и каждый запрос остаётся холодным.
    while (this.maxBytes > 0 && this.bytes > this.maxBytes && this.map.size > 1) {
      this.evictOldest();
    }

    return value;
  }

  evictOldest() {
    const oldestKey = this.map.keys().next().value;
    const oldest = this.map.get(oldestKey);
    this.map.delete(oldestKey);
    if (this.sizeOf) this.bytes -= this.sizeOf(oldest);
  }

  has(key) {
    return this.map.has(key);
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
    this.hits = 0;
    this.misses = 0;
  }

  get size() {
    return this.map.size;
  }
}

module.exports = { LruCache };

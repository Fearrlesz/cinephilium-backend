// OG-картинка страницы фильма: 1200x630.
//
// Композиция переиспользует визуальный язык share-карточки фронтенда: бордовый
// градиент, постер слева, крупная цифра справа. Отличия продиктованы форматом
// 1.91:1 — в Telegram и VK картинка обрезается по центру, поэтому весь смысл
// (название, год, оценка) держится в левых двух третях, а правый край остаётся
// спокойным фоном.

const crypto = require('node:crypto');
const { renderPng } = require('./render');
const { loadPosterDataUri } = require('./poster');
const { LruCache } = require('./lru');
const {
  COLORS: C,
  FONT,
  titleFont,
  truncate,
  formatScore,
  formatCount,
  titleSize
} = require('./theme');

const WIDTH = 1200;
const HEIGHT = 630;

// Меняется вместе с макетом: старые записи кэша становятся недостижимы, и после
// деплоя не приходится ждать, пока истечёт Cache-Control у мессенджеров.
const CARD_VERSION = 1;

// DECISION: 80 карточек / 12 МБ на кэш. Раньше было 200 карточек / 96 МБ;
// вместе filmCard + reviewCard + кэш постеров это выходило за 256 МБ Layero
// Free и роняло процесс (wasm OOM → 503). Карточки редко запрашиваются в
// таком объёме, а immutable-кэш у мессенджеров и CDN всё равно основой.
const cache = new LruCache(80, { maxBytes: 12 * 1024 * 1024, sizeOf: value => value.png.length });

/** Склонение «оценка/оценки/оценок» — на карточке числа небольшие. */
function votesLabel(count) {
  const value = Math.abs(Number(count) || 0);
  const mod10 = value % 10;
  const mod100 = value % 100;

  let word = 'оценок';
  if (mod10 === 1 && mod100 !== 11) word = 'оценка';
  else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) word = 'оценки';

  return `${formatCount(value)} ${word}`;
}

function buildMetaLine(film) {
  const parts = [];

  if (film.year) parts.push(String(film.year));

  const genres = Array.isArray(film.genres) ? film.genres.filter(Boolean).slice(0, 3) : [];
  if (genres.length > 0) parts.push(genres.join(' · '));

  if (Number(film.runtime) > 0) parts.push(`${Math.round(Number(film.runtime))} мин`);

  return truncate(parts.join(' · '), 62);
}

/**
 * Дерево для satori. Вынесено отдельно от рендера: макет можно проверять
 * юнит-тестом, не поднимая растеризатор.
 */
function buildFilmCardElement(film, posterDataUri) {
  const title = truncate(film.title || 'Без названия', 74);
  const score = formatScore(film.stats?.averageCombined, film.stats?.fullCount);
  const hasPoster = Boolean(posterDataUri);
  const meta = buildMetaLine(film);

  const scoreValue = score || '—';
  const scoreColor = score ? C.cyanBright : C.inkFaint;
  const scoreCaption = score
    ? `средняя оценка · ${votesLabel(film.stats?.fullCount)}`
    : 'оценок пока нет';

  const rightColumnWidth = hasPoster ? 748 : 1088;

  const eyebrow = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        fontSize: '14px',
        letterSpacing: '3px',
        textTransform: 'uppercase',
        color: C.inkMuted,
        fontFamily: FONT.sans
      },
      children: 'Cinephilium · оценки и рецензии'
    }
  };

  const titleNode = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        marginTop: '16px',
        fontSize: `${titleSize(title)}px`,
        lineHeight: 1.04,
        color: C.ink,
        fontFamily: titleFont(title),
        letterSpacing: titleFont(title) === FONT.serif ? '0.5px' : '-0.5px',
        // Длинное название не должно наезжать на блок оценки: три строки и
        // обрезка по словам держат высоту предсказуемой.
        maxHeight: '232px',
        overflow: 'hidden'
      },
      children: title
    }
  };

  const metaNode = meta
    ? {
        type: 'div',
        props: {
          style: {
            display: 'flex',
            marginTop: '18px',
            fontSize: '21px',
            color: C.inkSoft,
            fontFamily: FONT.sans
          },
          children: meta
        }
      }
    : null;

  const topBlock = {
    type: 'div',
    props: {
      style: { display: 'flex', flexDirection: 'column' },
      children: [eyebrow, titleNode, metaNode].filter(Boolean)
    }
  };

  const scoreBlock = {
    type: 'div',
    props: {
      style: { display: 'flex', flexDirection: 'column', marginTop: '28px' },
      children: [
        {
          type: 'div',
          props: {
            style: { display: 'flex', flexDirection: 'row', alignItems: 'flex-end' },
            children: [
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    fontSize: '108px',
                    lineHeight: 0.86,
                    fontWeight: 700,
                    color: scoreColor,
                    fontFamily: FONT.sans,
                    letterSpacing: '-3px'
                  },
                  children: scoreValue
                }
              },
              {
                type: 'div',
                props: {
                  style: {
                    display: 'flex',
                    fontSize: '26px',
                    color: C.inkMuted,
                    marginLeft: '14px',
                    marginBottom: '10px',
                    fontFamily: FONT.sans
                  },
                  children: score ? '/ 10' : ''
                }
              }
            ]
          }
        },
        {
          type: 'div',
          props: {
            style: {
              display: 'flex',
              marginTop: '14px',
              fontSize: '15px',
              letterSpacing: '1.6px',
              textTransform: 'uppercase',
              color: C.inkMuted,
              fontFamily: FONT.sans
            },
            children: scoreCaption
          }
        }
      ]
    }
  };

  const director = film.director ? truncate(`реж. ${film.director}`, 46) : '';

  const footer = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'flex-end',
        justifyContent: 'space-between',
        width: `${rightColumnWidth}px`
      },
      children: [
        {
          type: 'div',
          props: {
            style: { display: 'flex', fontSize: '19px', color: C.inkSoft, fontFamily: FONT.sans },
            children: director
          }
        },
        {
          type: 'div',
          props: {
            style: {
              display: 'flex',
              fontSize: '30px',
              color: C.inkFaint,
              fontFamily: FONT.serif,
              fontStyle: 'italic',
              letterSpacing: '0.5px'
            },
            children: 'cinephilium'
          }
        }
      ]
    }
  };

  const rightColumn = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: `${rightColumnWidth}px`,
        height: '534px',
        paddingLeft: hasPoster ? '44px' : '0px'
      },
      children: [topBlock, scoreBlock, footer]
    }
  };

  const posterNode = hasPoster
    ? {
        type: 'img',
        props: {
          src: posterDataUri,
          width: 296,
          height: 444,
          style: {
            width: '296px',
            height: '444px',
            objectFit: 'cover',
            borderRadius: '4px'
          }
        }
      }
    : null;

  const children = posterNode
    ? [
        {
          type: 'div',
          props: {
            style: {
              display: 'flex',
              width: '296px',
              height: '444px',
              marginTop: '45px',
              flexShrink: 0
            },
            children: [posterNode]
          }
        },
        rightColumn
      ]
    : [rightColumn];

  return {
    type: 'div',
    props: {
      style: {
        width: `${WIDTH}px`,
        height: `${HEIGHT}px`,
        display: 'flex',
        flexDirection: 'row',
        backgroundImage: `linear-gradient(135deg, ${C.bgStart} 0%, ${C.bgMiddle} 54%, ${C.bgEnd} 100%)`,
        padding: '48px 56px',
        color: C.ink,
        fontFamily: FONT.sans,
        position: 'relative'
      },
      children: [
        // Паспарту: тонкая линия по краю отделяет карточку от белой ленты
        // мессенджера, где она иначе сливается с фоном.
        {
          type: 'div',
          props: {
            style: {
              position: 'absolute',
              top: '20px',
              left: '20px',
              width: '1160px',
              height: '590px',
              border: `1px solid ${C.hairline}`,
              borderRadius: '6px'
            },
            children: ''
          }
        },
        ...children
      ]
    }
  };
}

/** Ключ кэша включает всё, что влияет на картинку. */
function filmCacheKey(film) {
  const updatedAt = film.updatedAt instanceof Date
    ? film.updatedAt.toISOString()
    : String(film.updatedAt || '');
  const average = Number(film.stats?.averageCombined) || 0;
  const fullCount = Number(film.stats?.fullCount) || 0;
  const poster = film.posterPath || film.poster || '';

  return [
    'film',
    CARD_VERSION,
    String(film._id || film.id || ''),
    updatedAt,
    average,
    fullCount,
    poster,
    film.title || '',
    film.year || '',
    film.director || '',
    Array.isArray(film.genres) ? film.genres.join(',') : ''
  ].join('|');
}

/**
 * Готовит PNG для страницы фильма.
 * @returns {Promise<{png: Buffer, etag: string, cached: boolean, durationMs: number}>}
 */
async function renderFilmCard(film) {
  const key = filmCacheKey(film);
  const cachedEntry = cache.get(key);
  if (cachedEntry) {
    return { ...cachedEntry, cached: true, durationMs: 0 };
  }

  const startedAt = Date.now();
  const posterDataUri = await loadPosterDataUri(film.posterPath || film.poster || '');
  const element = buildFilmCardElement(film, posterDataUri);
  const png = await renderPng(element, { width: WIDTH, height: HEIGHT });
  const etag = `"${crypto.createHash('sha1').update(png).digest('base64url')}"`;

  const entry = { png, etag, generatedAt: new Date().toISOString() };
  cache.set(key, entry);

  return { ...entry, cached: false, durationMs: Date.now() - startedAt };
}

function clearOgCache() {
  cache.clear();
}

function ogCacheStats() {
  return { size: cache.size, hits: cache.hits, misses: cache.misses, bytes: cache.bytes };
}

module.exports = {
  WIDTH,
  HEIGHT,
  CARD_VERSION,
  buildFilmCardElement,
  filmCacheKey,
  renderFilmCard,
  clearOgCache,
  ogCacheStats
};

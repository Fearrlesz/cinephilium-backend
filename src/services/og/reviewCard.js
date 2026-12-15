// OG-картинка рецензии: 1200x630, тот же визуальный язык, что у карточки фильма.
//
// Здесь нет большой средней оценки фильма: карточка рассказывает про конкретный
// текст, поэтому крупная цифра — оценка автора, а подпись — его ник. Если оценки
// нет (vibe-рецензия без combinedScore), блок оценки просто не выводится.

const crypto = require('node:crypto');
const { renderPng } = require('./render');
const { LruCache } = require('./lru');
const {
  COLORS: C,
  FONT,
  titleFont,
  truncate
} = require('./theme');

const WIDTH = 1200;
const HEIGHT = 630;
const CARD_VERSION = 1;

// Тот же бюджет, что у filmCard: два кэша по 12 МБ укладываются в 256 МБ
// Layero Free вместе с прокси постеров и базовым процессом.
const cache = new LruCache(80, { maxBytes: 12 * 1024 * 1024, sizeOf: value => value.png.length });

/** Оценка автора: combinedScore уже в шкале 0–100, на карточке — «8,4». */
function formatAuthorScore(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '';
  return (number / 10).toFixed(1).replace('.', ',');
}

function formatDate(value) {  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(date);
}

/** Текст рецензии без markdown-разметки: на картинке нужен чистый абзац. */
function excerpt(text, limit = 300) {
  const clean = String(text || '')
    .replace(/[#*_>`]+/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(clean, limit);
}

function buildReviewCardElement({ review, film, author, score }) {
  const filmTitle = film?.title ? `${film.title}${film.year ? `, ${film.year}` : ''}` : '';
  const reviewTitle = truncate(review?.title || 'Рецензия', 62);
  const body = excerpt(review?.text);
  const authorName = truncate(author?.nickname || 'Участник Cinephilium', 32);
  const dateText = formatDate(review?.createdAt || review?.updatedAt || new Date());
  const combined = formatAuthorScore(score);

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
      children: 'Cinephilium · рецензия'
    }
  };

  const titleNode = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        marginTop: '16px',
        fontSize: '54px',
        lineHeight: 1.06,
        color: C.ink,
        fontFamily: titleFont(reviewTitle),
        overflow: 'hidden',
        maxHeight: '120px'
      },
      children: reviewTitle
    }
  };

  const authorLine = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        marginTop: '14px',
        fontSize: '20px',
        color: C.inkSoft,
        fontFamily: FONT.sans
      },
      children: [authorName, dateText ? ` · ${dateText}` : ''].filter(Boolean).join('')
    }
  };

  const bodyNode = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        marginTop: '26px',
        fontSize: '25px',
        lineHeight: 1.42,
        color: C.inkSoft,
        fontFamily: FONT.sans,
        maxHeight: '150px',
        overflow: 'hidden'
      },
      children: body
    }
  };

  const scoreNode = combined
    ? {
        type: 'div',
        props: {
          style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end' },
          children: [
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  fontSize: '76px',
                  lineHeight: 0.9,
                  fontWeight: 700,
                  color: C.cyanBright,
                  fontFamily: FONT.sans,
                  letterSpacing: '-2px'
                },
                children: combined
              }
            },
            {
              type: 'div',
              props: {
                style: {
                  display: 'flex',
                  marginTop: '10px',
                  fontSize: '13px',
                  letterSpacing: '1.6px',
                  textTransform: 'uppercase',
                  color: C.inkMuted,
                  fontFamily: FONT.sans
                },
                children: 'оценка автора'
              }
            }
          ]
        }
      }
    : null;

  const header = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'flex-start',
        width: '1088px'
      },
      children: [
        { type: 'div', props: { style: { display: 'flex', flexDirection: 'column', width: scoreNode ? '820px' : '1088px' }, children: [eyebrow, titleNode, authorLine] } },
        ...(scoreNode ? [scoreNode] : [])
      ]
    }
  };

  const footer = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'flex-end',
        justifyContent: 'space-between',
        width: '1088px'
      },
      children: [
        {
          type: 'div',
          props: {
            style: { display: 'flex', fontSize: '19px', color: C.inkMuted, fontFamily: FONT.sans },
            children: filmTitle ? truncate(filmTitle, 52) : ''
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

  const textColumn = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '1088px',
        height: '534px'
      },
      children: [header, bodyNode, footer]
    }
  };

  return {
    type: 'div',
    props: {
      style: {
        width: `${WIDTH}px`,
        height: `${HEIGHT}px`,
        display: 'flex',
        backgroundImage: `linear-gradient(135deg, ${C.bgStart} 0%, ${C.bgMiddle} 54%, ${C.bgEnd} 100%)`,
        padding: '48px 56px',
        color: C.ink,
        fontFamily: FONT.sans,
        position: 'relative'
      },
      children: [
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
        textColumn
      ]
    }
  };
}

function reviewCacheKey({ review, film, author, score }) {
  const updatedAt = review?.updatedAt instanceof Date
    ? review.updatedAt.toISOString()
    : String(review?.updatedAt || review?.createdAt || '');

  return [
    'review',
    CARD_VERSION,
    String(review?._id || review?.id || ''),
    updatedAt,
    String(review?.title || ''),
    String(review?.text || '').length,
    Number(score) || 0,
    String(film?._id || film?.id || ''),
    String(film?.title || ''),
    String(author?.nickname || '')
  ].join('|');
}

async function renderReviewCard(payload) {
  const key = reviewCacheKey(payload);
  const cachedEntry = cache.get(key);
  if (cachedEntry) {
    return { ...cachedEntry, cached: true, durationMs: 0 };
  }

  const startedAt = Date.now();
  const element = buildReviewCardElement(payload);
  const png = await renderPng(element, { width: WIDTH, height: HEIGHT });
  const etag = `"${crypto.createHash('sha1').update(png).digest('base64url')}"`;

  const entry = { png, etag, generatedAt: new Date().toISOString() };
  cache.set(key, entry);

  return { ...entry, cached: false, durationMs: Date.now() - startedAt };
}

function clearReviewCache() {
  cache.clear();
}

module.exports = {
  WIDTH,
  HEIGHT,
  buildReviewCardElement,
  reviewCacheKey,
  renderReviewCard,
  clearReviewCache
};

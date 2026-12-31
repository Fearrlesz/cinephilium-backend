'use strict';

// OG-картинка «Итогов года»: карточка-цитата 1200x630.
//
// Вверху — слово года, под ним цитата из «После титров» (или запасная строка,
// если автор не оставил одобренной цитаты), внизу — ник и подпись сервиса.
// Текст на картинку попадает только после модерации: роут не передаёт
// неодобренные noteQuote/note, поэтому публичная картинка не может утечь
// черновик.

const crypto = require('node:crypto');
const { renderPng } = require('./render');
const { LruCache } = require('./lru');
const {
  COLORS: C,
  FONT,
  titleFont,
  truncate
} = require('./theme');
const { DEFAULT_WORD } = require('../yearReview/text');

const WIDTH = 1200;
const HEIGHT = 630;
const CARD_VERSION = 1;

// Тот же бюджет, что у reviewCard: держим память под контролем на Layero Free.
const cache = new LruCache(60, {
  maxBytes: 9 * 1024 * 1024,
  sizeOf: value => value.png.length
});

function wordSize(word) {
  const length = String(word || '').length;
  if (length <= 18) return 72;
  if (length <= 28) return 60;
  if (length <= 40) return 50;
  return 44;
}

function buildYearReviewCardElement({ review, author, fallbackLine }) {
  const year = Number.isFinite(Number(review?.year)) ? Number(review.year) : '';
  const word = truncate(review?.word || DEFAULT_WORD, 40) || DEFAULT_WORD;
  const quote = truncate(
    review?.noteQuote || fallbackLine || 'Год, который хочется запомнить',
    180
  );
  const authorName = truncate(author?.nickname || 'Участник Cinephilium', 32);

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
      children: year ? `Cinephilium · итоги ${year}` : 'Cinephilium · итоги года'
    }
  };

  const wordNode = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        marginTop: '12px',
        fontSize: `${wordSize(word)}px`,
        lineHeight: 1.02,
        color: C.ink,
        fontFamily: titleFont(word),
        maxHeight: '132px',
        overflow: 'hidden'
      },
      children: word
    }
  };

  const quoteNode = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        marginTop: '20px',
        fontSize: '29px',
        lineHeight: 1.36,
        color: C.inkSoft,
        fontFamily: titleFont(quote),
        maxHeight: '190px',
        overflow: 'hidden'
      },
      children: quote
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
            style: {
              display: 'flex',
              fontSize: '20px',
              color: C.inkMuted,
              fontFamily: FONT.sans
            },
            children: authorName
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

  const column = {
    type: 'div',
    props: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '1088px',
        height: '534px'
      },
      children: [
        {
          type: 'div',
          props: {
            style: { display: 'flex', flexDirection: 'column' },
            children: [eyebrow, wordNode, quoteNode]
          }
        },
        footer
      ]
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
        column
      ]
    }
  };
}

function timestampKey(review) {
  const value = review?.noteUpdatedAt || review?.publishedAt || review?.updatedAt || '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function yearReviewCacheKey({ review, author, fallbackLine }) {
  return [
    'year-review',
    CARD_VERSION,
    String(review?._id || review?.id || ''),
    review?.year ?? '',
    timestampKey(review),
    String(review?.word || ''),
    String(review?.noteQuote || ''),
    String(fallbackLine || ''),
    String(author?.nickname || '')
  ].join('|');
}

async function renderYearReviewCard(payload) {
  const key = yearReviewCacheKey(payload);
  const cachedEntry = cache.get(key);
  if (cachedEntry) {
    return { ...cachedEntry, cached: true, durationMs: 0 };
  }

  const startedAt = Date.now();
  const element = buildYearReviewCardElement(payload);
  const png = await renderPng(element, { width: WIDTH, height: HEIGHT });
  const etag = `"${crypto.createHash('sha1').update(png).digest('base64url')}"`;

  const entry = { png, etag, generatedAt: new Date().toISOString() };
  cache.set(key, entry);

  return { ...entry, cached: false, durationMs: Date.now() - startedAt };
}

function clearYearReviewCache() {
  cache.clear();
}

module.exports = {
  WIDTH,
  HEIGHT,
  CARD_VERSION,
  buildYearReviewCardElement,
  yearReviewCacheKey,
  renderYearReviewCard,
  clearYearReviewCache
};

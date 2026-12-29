// OG-карточка «дуэли вкусов»: 1200x630, широкая инфографика для шаринга
// в Telegram / VK / чат.
//
// Визуальный язык — тот же Cinephilium: глубокий бордово-графитовый фон,
// тёплый бумажный ink, cyan для первого участника (A) и розовый акцент для
// второго (B), тонкие линии, крупные mono-цифры. Постер не тянется: карточка
// строится целиком из данных сравнения и рендерится за десятки миллисекунд.
//
// Композиция:
//   шапка: бренд, название фильма, год/жанры, тип сравнения;
//   центр: две оценки (ник, балл, вайб/техника/грейд), кольцо совпадения
//          и строка лидера;
//   низ: для двух полных оценок — 5 блоков столбиками (A против B),
//        для вайб-сравнения — шкала 1–10 с двумя маркерами;
//   футер: подпись и бренд.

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
const CARD_VERSION = 3;

// Бюджет меньше, чем у filmCard/reviewCard: дуэль — редкий шаринг, а на
// Layero Free (256 МБ) каждый мегабайт кэшей на счету.
const cache = new LruCache(60, { maxBytes: 8 * 1024 * 1024, sizeOf: value => value.png.length });

const PINK = '#d68aa6';
const PINK_BRIGHT = '#e6a3bd';
const BG = '#0d090c';

const BLOCK_COLORS = {
  scenario: '#7dd9e3',
  characters: '#5fc9d4',
  visual: '#5b9bd5',
  sound: '#8b88d4',
  style: '#d68aa6'
};

function hexToRgba(hex, alpha) {
  const clean = String(hex || '').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map(ch => ch + ch).join('') : clean;
  const int = parseInt(full, 16);
  if (!Number.isFinite(int)) return `rgba(240, 235, 228, ${alpha})`;
  const r = (int >> 16) & 255;
  const g = (int >> 8) & 255;
  const b = int & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function h(type, style, children) {
  const props = {};
  if (style) props.style = style;
  if (children !== undefined) props.children = children;
  return { type, props };
}

function formatTenth(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return number.toFixed(1).replace('.', ',');
}

function formatPlain(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  return Number.isInteger(number) ? String(number) : formatTenth(number);
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function gradeOf(score) {
  const value = num(score);
  if (value === null) return null;
  if (value >= 90) return { letter: 'S', color: PINK };
  if (value >= 80) return { letter: 'A', color: C.cyanBright };
  if (value >= 65) return { letter: 'B', color: C.cyan };
  if (value >= 50) return { letter: 'C', color: C.azure };
  if (value >= 35) return { letter: 'D', color: C.inkFaint };
  return { letter: 'E', color: '#a86a72' };
}

function initialOf(nickname) {
  const clean = String(nickname || '').trim();
  return (clean.match(/[A-Za-zА-Яа-яЁё0-9]/) || ['?'])[0].toUpperCase();
}

function sideModel(side, fallbackName) {
  const nickname = truncate(side?.user?.nickname || fallbackName, 24) || fallbackName;
  const rating = side?.rating || {};
  const completeness = rating.completeness || 'full';
  const isFull = completeness === 'full';
  const vibe = num(rating.vibe);
  const technical = isFull ? num(rating.technicalScore) : null;
  const combined = isFull ? num(rating.combinedScore) : null;
  return {
    nickname,
    initial: initialOf(nickname),
    isFull,
    vibe,
    technical,
    combined,
    grade: combined !== null ? gradeOf(combined) : null
  };
}

function sideScore(side, basis) {
  if (basis === 'combined') {
    // Комбинированный балл — шкала 10..100, не делим его на 10.
    if (side.combined !== null) return formatPlain(side.combined);
    if (side.vibe !== null) return formatPlain(side.vibe);
    return '—';
  }
  return side.vibe !== null ? formatPlain(side.vibe) : '—';
}

function sideScoreMax(side, basis) {
  if (basis === 'combined' && side.combined !== null) return '/ 100';
  return '/ 10';
}

function metaLine(film) {
  const parts = [];
  if (film?.year) parts.push(String(film.year));
  const genres = Array.isArray(film?.genres) ? film.genres.filter(Boolean).slice(0, 3) : [];
  if (genres.length) parts.push(genres.join(' · '));
  return truncate(parts.join(' · '), 70);
}

function titleSizeFor(title) {
  const length = String(title || '').length;
  if (length <= 20) return 42;
  if (length <= 34) return 36;
  if (length <= 48) return 31;
  return 27;
}

// ─────────────────────────── фон ───────────────────────────

function buildBackgroundSvg() {
  const circles = [];
  const rings = [150, 230, 320];
  for (const radius of rings) {
    circles.push({
      type: 'circle',
      props: {
        cx: 600,
        cy: 250,
        r: radius,
        fill: 'none',
        stroke: 'rgba(240, 235, 228, 0.045)',
        strokeWidth: 1
      }
    });
  }

  return {
    type: 'svg',
    props: {
      width: WIDTH,
      height: HEIGHT,
      viewBox: `0 0 ${WIDTH} ${HEIGHT}`,
      children: [
        {
          type: 'defs',
          props: {
            children: [
              {
                type: 'radialGradient',
                props: {
                  id: 'duelGlowA',
                  cx: '50%', cy: '50%', r: '50%',
                  children: [
                    { type: 'stop', props: { offset: '0%', stopColor: C.cyanBright, stopOpacity: '0.22' } },
                    { type: 'stop', props: { offset: '100%', stopColor: C.cyanBright, stopOpacity: '0' } }
                  ]
                }
              },
              {
                type: 'radialGradient',
                props: {
                  id: 'duelGlowB',
                  cx: '50%', cy: '50%', r: '50%',
                  children: [
                    { type: 'stop', props: { offset: '0%', stopColor: PINK, stopOpacity: '0.22' } },
                    { type: 'stop', props: { offset: '100%', stopColor: PINK, stopOpacity: '0' } }
                  ]
                }
              },
              {
                type: 'linearGradient',
                props: {
                  id: 'duelRing',
                  x1: '0', y1: '0', x2: '1', y2: '1',
                  children: [
                    { type: 'stop', props: { offset: '0%', stopColor: C.cyanBright } },
                    { type: 'stop', props: { offset: '100%', stopColor: PINK } }
                  ]
                }
              }
            ]
          }
        },
        { type: 'rect', props: { x: 0, y: 0, width: WIDTH, height: HEIGHT, fill: '#130d12' } },
        { type: 'circle', props: { cx: 120, cy: 270, r: 330, fill: 'url(#duelGlowA)' } },
        { type: 'circle', props: { cx: 1080, cy: 270, r: 330, fill: 'url(#duelGlowB)' } },
        { type: 'circle', props: { cx: 600, cy: 640, r: 420, fill: 'rgba(91, 155, 213, 0.07)' } },
        ...circles
      ]
    }
  };
}

// ─────────────────────────── элементы ───────────────────────────

function buildHeader(film, comparison) {
  const title = truncate(film?.title || 'Без названия', 62);
  const size = titleSizeFor(title);
  const meta = metaLine(film);
  const basis = comparison?.basis === 'full' ? 'full' : 'vibe';

  return [
    h('div', {
      position: 'absolute',
      top: '30px',
      left: '56px',
      display: 'flex',
      flexDirection: 'row',
      alignItems: 'center'
    }, [
      h('div', {
        display: 'flex',
        fontSize: '24px',
        lineHeight: 1,
        color: C.ink,
        fontFamily: FONT.serif,
        letterSpacing: '0.3px'
      }, 'Cinephilium'),
      h('div', {
        display: 'flex',
        width: '4px',
        height: '4px',
        borderRadius: '50%',
        backgroundColor: C.inkFaint,
        marginLeft: '13px',
        marginRight: '13px'
      }, ''),
      h('div', {
        display: 'flex',
        fontSize: '11px',
        lineHeight: 1,
        letterSpacing: '2.4px',
        textTransform: 'uppercase',
        color: C.inkMuted,
        fontFamily: FONT.sans,
        fontWeight: 600
      }, 'дуэль вкусов')
    ]),
    h('div', {
      position: 'absolute',
      top: '28px',
      right: '56px',
      display: 'flex',
      alignItems: 'center',
      padding: '7px 13px',
      border: `1px solid ${hexToRgba(C.ink, 0.14)}`,
      borderRadius: '100px',
      backgroundColor: hexToRgba(C.ink, 0.035),
      fontSize: '9.5px',
      lineHeight: 1,
      letterSpacing: '1.5px',
      textTransform: 'uppercase',
      color: C.inkMuted,
      fontFamily: FONT.sans,
      fontWeight: 600
    }, basis === 'full' ? 'полная оценка · 15 критериев' : 'сравнение по вайбу'),
    h('div', {
      position: 'absolute',
      top: '66px',
      left: '56px',
      width: '770px',
      display: 'flex',
      fontSize: `${size}px`,
      lineHeight: 1.04,
      color: C.ink,
      fontFamily: titleFont(title),
      letterSpacing: titleFont(title) === FONT.serif ? '0.4px' : '-0.6px',
      fontWeight: titleFont(title) === FONT.sans ? 600 : 400,
      maxHeight: `${Math.round(size * 2.12)}px`,
      overflow: 'hidden'
    }, title),
    ...(meta
      ? [h('div', {
          position: 'absolute',
          top: '118px',
          left: '56px',
          display: 'flex',
          fontSize: '14px',
          lineHeight: 1,
          color: C.inkMuted,
          fontFamily: FONT.sans,
          letterSpacing: '0.2px'
        }, meta)]
      : [])
  ];
}

function buildSideBlock(side, { align, color, top, basis }) {
  const isRight = align === 'right';
  const score = sideScore(side, basis);

  const avatar = h('div', {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '46px',
    height: '46px',
    borderRadius: '50%',
    border: `1px solid ${hexToRgba(color, 0.5)}`,
    backgroundColor: hexToRgba(color, 0.12),
    color,
    fontFamily: FONT.sans,
    fontSize: '20px',
    fontWeight: 600,
    lineHeight: 1,
    flexShrink: 0
  }, side.initial);

  const identity = h('div', {
    display: 'flex',
    flexDirection: 'column',
    alignItems: isRight ? 'flex-end' : 'flex-start',
    marginLeft: isRight ? '0' : '12px',
    marginRight: isRight ? '12px' : '0'
  }, [
    h('div', {
      display: 'flex',
      fontSize: '21px',
      lineHeight: 1.1,
      fontWeight: 600,
      color: C.ink,
      fontFamily: FONT.sans,
      maxWidth: '260px',
      overflow: 'hidden'
    }, side.nickname),
    h('div', {
      display: 'flex',
      marginTop: '5px',
      fontSize: '9.5px',
      lineHeight: 1,
      letterSpacing: '1.5px',
      textTransform: 'uppercase',
      color: C.inkFaint,
      fontFamily: FONT.sans,
      fontWeight: 600
    }, side.isFull ? 'полная оценка' : 'только вайб')
  ]);

  const head = h('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: isRight ? 'flex-end' : 'flex-start',
    width: '320px'
  }, isRight ? [identity, avatar] : [avatar, identity]);

  const scoreRow = h('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: isRight ? 'flex-end' : 'flex-start',
    width: '320px',
    marginTop: '16px'
  }, [
    h('div', {
      display: 'flex',
      fontSize: '96px',
      lineHeight: 0.8,
      fontWeight: 700,
      letterSpacing: '-4px',
      color,
      fontFamily: FONT.sans
    }, score),
    h('div', {
      display: 'flex',
      fontSize: '23px',
      lineHeight: 1,
      color: C.inkMuted,
      fontFamily: FONT.sans,
      marginLeft: '10px',
      marginBottom: '7px'
    }, sideScoreMax(side, basis))
  ]);

  const sublineParts = [];
  if (side.vibe !== null) {
    sublineParts.push({ text: `вайб ${formatPlain(side.vibe)}`, color: C.inkMuted });
  }
  if (side.isFull && side.technical !== null) {
    if (sublineParts.length) sublineParts.push({ text: '·', color: C.inkFaint });
    sublineParts.push({ text: `техника ${formatTenth(side.technical)}`, color: C.inkMuted });
  }
  if (side.grade) {
    if (sublineParts.length) sublineParts.push({ text: '·', color: C.inkFaint });
    sublineParts.push({ text: `грейд ${side.grade.letter}`, color: side.grade.color });
  }

  const sublineChildren = [];
  sublineParts.forEach((part, index) => {
    const style = {
      display: 'flex',
      fontSize: '13px',
      lineHeight: 1,
      color: part.color,
      fontFamily: FONT.sans,
      marginLeft: index === 0 ? '0' : '7px'
    };
    sublineChildren.push(h('div', style, part.text));
  });

  const subline = h('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: isRight ? 'flex-end' : 'flex-start',
    width: '320px',
    marginTop: '15px'
  }, sublineChildren);

  return h('div', {
    position: 'absolute',
    top,
    left: isRight ? undefined : '56px',
    right: isRight ? '56px' : undefined,
    width: '320px',
    display: 'flex',
    flexDirection: 'column',
    alignItems: isRight ? 'flex-end' : 'flex-start'
  }, [head, scoreRow, subline]);
}

function buildAgreementRing(agreement, top) {
  const safe = Math.max(0, Math.min(100, Number(agreement) || 0));
  const size = 190;
  const center = size / 2;
  const radius = 72;
  const circumference = 2 * Math.PI * radius;
  const progress = (safe / 100) * circumference;

  const svg = {
    type: 'svg',
    props: {
      width: size,
      height: size,
      viewBox: `0 0 ${size} ${size}`,
      children: [
        {
          type: 'defs',
          props: {
            children: [{
              type: 'linearGradient',
              props: {
                id: 'duelRingArc',
                x1: '0', y1: '0', x2: '1', y2: '1',
                children: [
                  { type: 'stop', props: { offset: '0%', stopColor: C.cyanBright } },
                  { type: 'stop', props: { offset: '100%', stopColor: PINK } }
                ]
              }
            }]
          }
        },
        {
          type: 'circle',
          props: {
            cx: center, cy: center, r: 86,
            fill: 'none',
            stroke: 'rgba(240, 235, 228, 0.10)',
            strokeWidth: 1,
            strokeDasharray: '1 7'
          }
        },
        {
          type: 'circle',
          props: {
            cx: center, cy: center, r: radius,
            fill: 'none',
            stroke: 'rgba(240, 235, 228, 0.12)',
            strokeWidth: 8
          }
        },
        ...(safe > 0
          ? [{
              type: 'circle',
              props: {
                cx: center, cy: center, r: radius,
                fill: 'none',
                stroke: 'url(#duelRingArc)',
                strokeWidth: 8,
                strokeLinecap: 'round',
                strokeDasharray: `${progress} ${circumference}`,
                transform: `rotate(-90 ${center} ${center})`
              }
            }]
          : [])
      ]
    }
  };

  return h('div', {
    position: 'absolute',
    top,
    left: `${center === 95 ? 505 : 505}px`,
    width: `${size}px`,
    height: `${size}px`,
    display: 'flex'
  }, [
    svg,
    h('div', {
      position: 'absolute',
      top: '0',
      left: '0',
      width: `${size}px`,
      height: `${size}px`,
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center'
    }, [
      h('div', {
        display: 'flex',
        fontSize: '46px',
        lineHeight: 0.92,
        fontWeight: 700,
        letterSpacing: '-1.5px',
        color: C.ink,
        fontFamily: FONT.sans
      }, `${safe}%`),
      h('div', {
        display: 'flex',
        marginTop: '5px',
        fontSize: '9px',
        lineHeight: 1,
        letterSpacing: '1.5px',
        textTransform: 'uppercase',
        color: C.inkMuted,
        fontFamily: FONT.sans,
        fontWeight: 600
      }, 'совпадение')
    ])
  ]);
}

function buildLeaderBlock(comparison, sideA, sideB, top) {
  const leader = comparison?.leader || { side: 'tie', diff: 0, basis: 'vibe' };
  const isTie = leader.side === 'tie';
  const leaderSide = leader.side === 'a' ? sideA : sideB;
  const color = leader.side === 'a' ? C.cyanBright : leader.side === 'b' ? PINK_BRIGHT : C.inkSoft;
  const diff = formatPlain(leader.diff);
  const compared = Number(comparison?.compared) || 0;
  const exact = Number(comparison?.exact) || 0;

  return h('div', {
    position: 'absolute',
    top,
    left: '390px',
    width: '420px',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center'
  }, [
    h('div', {
      display: 'flex',
      fontSize: '19px',
      lineHeight: 1,
      fontWeight: 600,
      color,
      fontFamily: FONT.sans
    }, isTie ? 'вровень' : `выше на ${diff}`),
    h('div', {
      display: 'flex',
      marginTop: '8px',
      fontSize: '10px',
      lineHeight: 1,
      letterSpacing: '1.3px',
      textTransform: 'uppercase',
      color: C.inkMuted,
      fontFamily: FONT.sans,
      fontWeight: 600
    }, isTie ? 'оценки совпали' : `лидер · ${truncate(leaderSide.nickname, 22)}`),
    h('div', {
      display: 'flex',
      marginTop: '8px',
      fontSize: '10.5px',
      lineHeight: 1,
      color: C.inkFaint,
      fontFamily: FONT.sans
    }, `метрик совпало: ${exact} из ${compared}`)
  ]);
}

function legendItem(color, nickname, marginLeft) {
  return h('div', {
    display: 'flex',
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft
  }, [
    h('div', {
      display: 'flex',
      width: '7px',
      height: '7px',
      borderRadius: '50%',
      backgroundColor: color,
      marginRight: '7px'
    }, ''),
    h('div', {
      display: 'flex',
      fontSize: '11px',
      lineHeight: 1,
      color: C.inkSoft,
      fontFamily: FONT.sans
    }, truncate(nickname, 16))
  ]);
}

function buildBlocksPanel(comparison, sideA, sideB) {
  const blocks = Array.isArray(comparison?.blocks) ? comparison.blocks : [];
  const cells = blocks.map(block => {
    const valueA = num(block.a);
    const valueB = num(block.b);
    const heightA = valueA === null ? 4 : Math.max(4, Math.round((Math.max(0, Math.min(10, valueA)) / 10) * 58));
    const heightB = valueB === null ? 4 : Math.max(4, Math.round((Math.max(0, Math.min(10, valueB)) / 10) * 58));
    const winnerColor = block.winner === 'a' ? C.cyanBright : block.winner === 'b' ? PINK : C.inkFaint;

    const barColumn = (value, height, color, winner) => h('div', {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'flex-end',
      width: '56px'
    }, [
      h('div', {
        display: 'flex',
        marginBottom: '5px',
        fontSize: '12px',
        lineHeight: 1,
        fontWeight: 600,
        color: hexToRgba(color, winner ? 1 : 0.62),
        fontFamily: FONT.sans
      }, value === null ? '—' : formatTenth(value)),
      h('div', {
        display: 'flex',
        width: '30px',
        height: `${height}px`,
        borderRadius: '6px 6px 2px 2px',
        backgroundImage: `linear-gradient(180deg, ${hexToRgba(color, winner ? 1 : 0.65)} 0%, ${hexToRgba(color, winner ? 0.38 : 0.22)} 100%)`
      }, '')
    ]);

    return h('div', {
      display: 'flex',
      flexDirection: 'column',
      width: '192px'
    }, [
      h('div', {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: '7px'
      }, [
        h('div', {
          display: 'flex',
          width: '5px',
          height: '5px',
          borderRadius: '50%',
          backgroundColor: BLOCK_COLORS[block.key] || winnerColor,
          marginRight: '7px'
        }, ''),
        h('div', {
          display: 'flex',
          fontSize: '11px',
          lineHeight: 1,
          letterSpacing: '1.1px',
          textTransform: 'uppercase',
          color: C.inkSoft,
          fontFamily: FONT.sans,
          fontWeight: 600
        }, block.label)
      ]),
      h('div', {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'flex-end',
        justifyContent: 'center',
        height: '76px',
        paddingBottom: '3px',
        borderBottom: `1px solid ${hexToRgba(C.ink, 0.10)}`
      }, [
        barColumn(valueA, heightA, C.cyanBright, block.winner === 'a' || block.winner === 'tie'),
        h('div', { display: 'flex', width: '14px' }, ''),
        barColumn(valueB, heightB, PINK_BRIGHT, block.winner === 'b' || block.winner === 'tie')
      ])
    ]);
  });

  return h('div', {
    position: 'absolute',
    top: '400px',
    left: '56px',
    width: '1088px',
    height: '166px',
    display: 'flex',
    flexDirection: 'column',
    padding: '14px 20px 12px',
    borderRadius: '14px',
    border: `1px solid ${hexToRgba(C.ink, 0.10)}`,
    backgroundColor: hexToRgba(C.ink, 0.035)
  }, [
    h('div', {
      display: 'flex',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      width: '1048px',
      height: '14px'
    }, [
      h('div', {
        display: 'flex',
        fontSize: '9.5px',
        lineHeight: 1,
        letterSpacing: '1.7px',
        textTransform: 'uppercase',
        color: C.inkMuted,
        fontFamily: FONT.sans,
        fontWeight: 600
      }, 'профиль по блокам'),
      h('div', {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center'
      }, [
        legendItem(C.cyanBright, sideA.nickname, '0'),
        legendItem(PINK_BRIGHT, sideB.nickname, '18px')
      ])
    ]),
    h('div', {
      display: 'flex',
      flexDirection: 'row',
      alignItems: 'flex-end',
      justifyContent: 'space-between',
      width: '1048px',
      marginTop: '12px'
    }, cells)
  ]);
}

function buildVibePanel(comparison, sideA, sideB) {
  const inner = 1048;
  const left = 44;
  const right = inner - 44;
  const span = right - left;
  const lineY = 62;
  const xFor = value => {
    const safe = Math.max(1, Math.min(10, Number(value) || 1));
    return left + ((safe - 1) / 9) * span;
  };
  const xA = xFor(sideA.vibe);
  const xB = xFor(sideB.vibe);
  const labelX = (x, side) => {
    if (side === 'a') return x < 76 ? x + 12 : x - 12;
    return x > inner - 76 ? x - 12 : x + 12;
  };

  const ticks = [];
  for (let i = 1; i <= 10; i += 1) {
    const x = xFor(i);
    ticks.push({
      type: 'line',
      props: {
        x1: x, y1: lineY - 5, x2: x, y2: lineY + 5,
        stroke: i === 1 || i === 10 ? 'rgba(240, 235, 228, 0.34)' : 'rgba(240, 235, 228, 0.16)',
        strokeWidth: 1
      }
    });
    ticks.push({
      type: 'text',
      props: {
        x, y: 92,
        fontSize: 11,
        fontFamily: FONT.sans,
        fontWeight: i === 1 || i === 10 ? 600 : 400,
        fill: i === 1 || i === 10 ? C.inkSoft : C.inkFaint,
        textAnchor: 'middle',
        children: String(i)
      }
    });
  }

  const marker = (value, color, side) => {
    const x = side === 'a' ? xA : xB;
    const labelXPos = labelX(x, side);
    const anchor = side === 'a'
      ? (x < 76 ? 'start' : 'end')
      : (x > inner - 76 ? 'end' : 'start');
    const cy = side === 'a' ? 34 : 48;
    return [
      { type: 'line', props: { x1: x, y1: cy + 8, x2: x, y2: lineY - 2, stroke: hexToRgba(color, 0.55), strokeWidth: 2 } },
      { type: 'circle', props: { cx: x, cy, r: 8, fill: color, stroke: BG, strokeWidth: 2.5 } },
      {
        type: 'text',
        props: {
          x: labelXPos,
          y: side === 'a' ? cy + 4 : cy + 4,
          fontSize: 15,
          fontWeight: 600,
          fontFamily: FONT.sans,
          fill: color,
          textAnchor: anchor,
          children: formatPlain(value)
        }
      }
    ];
  };

  const svg = {
    type: 'svg',
    props: {
      width: inner,
      height: 108,
      viewBox: `0 0 ${inner} 108`,
      children: [
        { type: 'line', props: { x1: left, y1: lineY, x2: right, y2: lineY, stroke: 'rgba(240, 235, 228, 0.14)', strokeWidth: 2, strokeLinecap: 'round' } },
        ...ticks,
        ...marker(sideA.vibe, C.cyanBright, 'a'),
        ...marker(sideB.vibe, PINK_BRIGHT, 'b')
      ]
    }
  };

  return h('div', {
    position: 'absolute',
    top: '400px',
    left: '56px',
    width: '1088px',
    height: '166px',
    display: 'flex',
    flexDirection: 'column',
    padding: '14px 20px 12px',
    borderRadius: '14px',
    border: `1px solid ${hexToRgba(C.ink, 0.10)}`,
    backgroundColor: hexToRgba(C.ink, 0.035)
  }, [
    h('div', {
      display: 'flex',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      width: '1048px',
      height: '14px'
    }, [
      h('div', {
        display: 'flex',
        fontSize: '9.5px',
        lineHeight: 1,
        letterSpacing: '1.7px',
        textTransform: 'uppercase',
        color: C.inkMuted,
        fontFamily: FONT.sans,
        fontWeight: 600
      }, 'вайб по шкале 1–10'),
      h('div', {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center'
      }, [
        legendItem(C.cyanBright, sideA.nickname, '0'),
        legendItem(PINK_BRIGHT, sideB.nickname, '18px')
      ])
    ]),
    h('div', {
      display: 'flex',
      marginTop: '8px',
      width: `${inner}px`,
      height: '108px'
    }, svg),
    h('div', {
      display: 'flex',
      marginTop: '2px',
      fontSize: '11px',
      lineHeight: 1,
      color: C.inkFaint,
      fontFamily: FONT.sans
    }, 'полный разбор 15 критериев откроется, когда оба оценят фильм полностью')
  ]);
}

function buildFooter() {
  return [
    h('div', {
      position: 'absolute',
      bottom: '24px',
      left: '56px',
      display: 'flex',
      fontSize: '10.5px',
      lineHeight: 1,
      letterSpacing: '1.3px',
      textTransform: 'uppercase',
      color: C.inkFaint,
      fontFamily: FONT.sans,
      fontWeight: 600
    }, 'сравните свой вкус с другом'),
    h('div', {
      position: 'absolute',
      bottom: '18px',
      right: '56px',
      display: 'flex',
      fontSize: '26px',
      lineHeight: 1,
      color: C.inkFaint,
      fontFamily: FONT.serif,
      fontStyle: 'italic',
      letterSpacing: '0.4px'
    }, 'cinephilium')
  ];
}

/**
 * Дерево для satori. Вынесено отдельно от рендера: макет проверяется
 * юнит-тестом без растеризатора.
 */
function buildDuelCardElement({ film, a, b, comparison }) {
  const basis = comparison?.basis === 'full' ? 'combined' : 'vibe';
  const sideA = sideModel(a, 'Зритель A');
  const sideB = sideModel(b, 'Зритель B');

  const content = [
    ...buildHeader(film, comparison),
    buildSideBlock(sideA, { align: 'left', color: C.cyanBright, top: '148px', basis }),
    buildSideBlock(sideB, { align: 'right', color: PINK_BRIGHT, top: '148px', basis }),
    buildAgreementRing(comparison?.agreement ?? 0, '142px'),
    buildLeaderBlock(comparison, sideA, sideB, '338px'),
    comparison?.basis === 'full' && Array.isArray(comparison?.blocks)
      ? buildBlocksPanel(comparison, sideA, sideB)
      : buildVibePanel(comparison, sideA, sideB),
    ...buildFooter()
  ];

  return h('div', {
    position: 'relative',
    width: `${WIDTH}px`,
    height: `${HEIGHT}px`,
    display: 'flex',
    overflow: 'hidden',
    backgroundImage: `linear-gradient(135deg, ${C.bgStart} 0%, #171015 46%, ${C.bgEnd} 100%)`,
    color: C.ink,
    fontFamily: FONT.sans
  }, [
    h('div', {
      position: 'absolute',
      top: '0',
      left: '0',
      width: `${WIDTH}px`,
      height: `${HEIGHT}px`,
      display: 'flex'
    }, buildBackgroundSvg()),
    h('div', {
      position: 'absolute',
      top: '18px',
      left: '18px',
      width: '1164px',
      height: '594px',
      display: 'flex',
      border: `1px solid ${hexToRgba(C.ink, 0.09)}`,
      borderRadius: '10px'
    }, ''),
    ...content
  ]);
}

// ─────────────────────────── кэш и рендер ───────────────────────────

/** Ключ кэша включает всё, что влияет на картинку. */
function duelCacheKey({ film, a, b, comparison }) {
  const ratingKey = rating => [
    rating?.completeness || 'full',
    rating?.vibe ?? '',
    rating?.technicalScore ?? '',
    rating?.combinedScore ?? '',
    rating?.scores ? JSON.stringify(rating.scores) : ''
  ].join(':');

  return [
    'duel',
    CARD_VERSION,
    String(film?._id || film?.id || ''),
    film?.title || '',
    film?.year || '',
    Array.isArray(film?.genres) ? film.genres.join(',') : '',
    String(a?.user?._id || a?.user?.id || ''),
    a?.user?.nickname || '',
    String(b?.user?._id || b?.user?.id || ''),
    b?.user?.nickname || '',
    ratingKey(a?.rating),
    ratingKey(b?.rating),
    comparison?.agreement ?? '',
    comparison?.exact ?? '',
    comparison?.basis || ''
  ].join('|');
}

/**
 * Готовит PNG «дуэли вкусов».
 * @returns {Promise<{png: Buffer, etag: string, cached: boolean, durationMs: number}>}
 */
async function renderDuelCard(payload) {
  const key = duelCacheKey(payload);
  const cachedEntry = cache.get(key);
  if (cachedEntry) {
    return { ...cachedEntry, cached: true, durationMs: 0 };
  }

  const startedAt = Date.now();
  const element = buildDuelCardElement(payload);
  const png = await renderPng(element, { width: WIDTH, height: HEIGHT });
  const etag = `"${crypto.createHash('sha1').update(png).digest('base64url')}"`;

  const entry = { png, etag, generatedAt: new Date().toISOString() };
  cache.set(key, entry);

  return { ...entry, cached: false, durationMs: Date.now() - startedAt };
}

function clearDuelCache() {
  cache.clear();
}

module.exports = {
  WIDTH,
  HEIGHT,
  CARD_VERSION,
  buildDuelCardElement,
  duelCacheKey,
  renderDuelCard,
  clearDuelCache
};

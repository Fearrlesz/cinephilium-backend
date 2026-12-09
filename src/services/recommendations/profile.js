'use strict';

const config = require('../../config/recommendations');
const { clamp } = require('./features');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Профиль вкуса пользователя.
 *
 * Три вещи, которые здесь важны и которые легко сделать неправильно:
 *  - полная оценка весит больше, чем vibe-only (у vibe-only нет критериев);
 *  - свежая оценка весит больше старой (half-life из конфига);
 *  - последние оценки работают как «текущий запрос», а не как ещё один голос
 *    из 2024 года.
 *
 * Дневник не используется: он почти не заполнен.
 *
 * @param {object} params
 * @param {Array<any>} params.items подготовленные оценки (с features и canonicalTech)
 * @param {Date} [params.now]
 * @returns {object}
 */
function buildProfile({ items, now = new Date() }) {
  const empty = {
    count: 0,
    fullCount: 0,
    userMeanVibe: 5.5,
    userMeanTech: null,
    techAvailable: false,
    techSpread: 0,
    vibeSpread: 0,
    dataFactor: 0,
    intentFilmIds: new Set(),
    tokenScores: new Map(),
    items: [],
  };
  if (!items || items.length === 0) return empty;

  const halfLife = config.profile.halfLifeDays;
  const nowMs = now.getTime();

  const prepared = items.map((item) => {
    const created = new Date(item.createdAt).getTime();
    const ageDays = Number.isFinite(created) ? Math.max(0, (nowMs - created) / DAY_MS) : 365;
    const freshness = Math.pow(0.5, ageDays / halfLife);
    const isFull = item.isFull !== false && Number.isFinite(item.canonicalTech);
    const completenessShare = isFull ? 1 : config.profile.vibeOnlyShare;
    return {
      ...item,
      freshness,
      isFull,
      itemWeight: freshness * completenessShare,
    };
  });

  const vibeValues = prepared.map((item) => item.vibe).filter((value) => Number.isFinite(value));
  const userMeanVibe = vibeValues.reduce((acc, value) => acc + value, 0) / Math.max(vibeValues.length, 1);

  const techItems = prepared.filter((item) => item.isFull && Number.isFinite(item.canonicalTech));
  let userMeanTech = null;
  let techSpread = 0;
  if (techItems.length > 0) {
    const weightSum = techItems.reduce((acc, item) => acc + Math.max(item.freshness, 0.01), 0);
    userMeanTech = techItems.reduce((acc, item) => acc + item.canonicalTech * Math.max(item.freshness, 0.01), 0) / Math.max(weightSum, 0.01);
    const variance = techItems.reduce((acc, item) => acc + (item.canonicalTech - userMeanTech) ** 2, 0) / techItems.length;
    techSpread = Math.sqrt(variance);
  }

  const vibeVariance = vibeValues.reduce((acc, value) => acc + (value - userMeanVibe) ** 2, 0) / Math.max(vibeValues.length, 1);
  const vibeSpread = Math.sqrt(vibeVariance);

  // «Текущий запрос» — последние N оценок. Их близость к фильму-кандидату
  // усиливается: пользователь сейчас смотрит именно такое.
  const intentFilmIds = new Set(
    prepared
      .slice()
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, config.profile.intentSize)
      .map((item) => item.filmId)
  );

  // Токен-скоры: насколько фильмы с этим режиссёром/жанром/актёром заходят
  // выше личной средней. Это не «качество фильма», это отклонение вкуса.
  const tokenAcc = new Map();
  for (const item of prepared) {
    if (!item.features) continue;
    const deviation = clamp(item.vibe - userMeanVibe, -4, 4);
    const contribution = deviation * item.itemWeight;
    for (const token of item.features.tokens) {
      const current = tokenAcc.get(token.key) || { score: 0, count: 0, label: token.label, kind: token.kind };
      current.score += contribution;
      current.count += 1;
      current.label = token.label || current.label;
      current.kind = token.kind;
      tokenAcc.set(token.key, current);
    }
  }

  const tokenScores = new Map();
  for (const [key, value] of tokenAcc) {
    // Сжатие: одно наблюдение не должно давать сильный вывод.
    tokenScores.set(key, {
      score: value.score / (value.count + 1),
      count: value.count,
      label: value.label,
      kind: value.kind,
    });
  }

  const fullRatio = techItems.length / prepared.length;
  const dataFactor = clamp(prepared.length / 10, 0, 1) * (0.55 + 0.45 * fullRatio);

  return {
    count: prepared.length,
    fullCount: techItems.length,
    userMeanVibe,
    userMeanTech,
    techAvailable: techItems.length > 0,
    techSpread,
    vibeSpread,
    fullRatio,
    dataFactor,
    intentFilmIds,
    tokenScores,
    items: prepared,
  };
}

module.exports = { buildProfile };

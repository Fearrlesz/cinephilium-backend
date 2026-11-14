#!/usr/bin/env node
/**
 * Схлопывание дублей Action и уникальный индекс (security-фикс C-3).
 *
 * Зачем: до C-3 уникальности действия не было ни в коде, ни в БД, поэтому
 * повторные клики и параллельные запросы могли начислить баллы дважды. Теперь
 * источник истины — документ Action с уникальным индексом
 * {userId, actorId, refId, type}. На базе, где дубли уже накопились, индекс
 * просто не соберётся, а баллы останутся завышенными.
 *
 * Что делает:
 *   1. находит группы Action с одинаковым ключом, оставляет самую раннюю запись;
 *   2. из totalPoints каждого пользователя вычитает баллы удалённых дублей;
 *   3. удаляет дубли и пересоздаёт индекс как unique.
 *
 * Использование:
 *   node scripts/dedupe-actions.js              # dry-run: только отчёт
 *   node scripts/dedupe-actions.js --apply      # применить изменения
 *
 * DECISION: по умолчанию dry-run, в отличие от backfill-anti-farm.js —
 * операция необратима и двигает баллы, её нельзя запускать «случайно».
 *
 * После --apply стоит прогнать scripts/reconcile-counters.js: likesReceived
 * считается по числу Action, и дубли его тоже завышали.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const User   = require('../src/models/User');
const Action = require('../src/models/Action');

const UNIQUE_KEY = { userId: 1, actorId: 1, refId: 1, type: 1 };
const UNIQUE_INDEX_NAME = 'userId_1_actorId_1_refId_1_type_1';

function actionKey(action) {
  return [action.userId, action.actorId, action.refId, action.type].map(String).join('|');
}

/**
 * Пересоздаёт индекс под уникальный. Старый неуникальный индекс с тем же именем
 * (он есть на прод-базах) нельзя «обновить» — Mongo ответит IndexOptionsConflict,
 * поэтому сначала удаляем его.
 */
async function ensureUniqueIndex() {
  const indexes = await Action.collection.indexes().catch(() => []);
  const sameName = indexes.find(index => index.name === UNIQUE_INDEX_NAME);

  if (sameName && sameName.unique) return 'уже уникальный';

  const sameKey = indexes.find(index =>
    index.name !== '_id_' &&
    JSON.stringify(index.key) === JSON.stringify(UNIQUE_KEY)
  );

  if (sameKey) await Action.collection.dropIndex(sameKey.name);

  await Action.collection.createIndex(UNIQUE_KEY, { unique: true, name: UNIQUE_INDEX_NAME });
  return 'создан';
}

async function dedupeActions({ dryRun = true } = {}) {
  const actions = await Action.find({}).sort({ createdAt: 1, _id: 1 }).lean();

  const groups = new Map();
  for (const action of actions) {
    const key = actionKey(action);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(action);
  }

  const duplicateIds = [];
  const pointsByUser = new Map();

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [, ...duplicates] = group; // group[0] — самый ранний, его оставляем
    for (const duplicate of duplicates) {
      duplicateIds.push(duplicate._id);
      const userId = String(duplicate.userId);
      pointsByUser.set(userId, (pointsByUser.get(userId) || 0) + duplicate.points);
    }
  }

  const report = {
    dryRun,
    totalActions: actions.length,
    duplicateGroups: [...groups.values()].filter(group => group.length > 1).length,
    duplicateActions: duplicateIds.length,
    pointsToRemove: [...pointsByUser.entries()].map(([userId, points]) => ({ userId, points })),
    index: null
  };

  if (dryRun) return report;

  if (duplicateIds.length > 0) {
    await Action.deleteMany({ _id: { $in: duplicateIds } });

    for (const [userId, points] of pointsByUser.entries()) {
      // Баллы снимаем ровно на сумму удалённых дублей — это та надбавка,
      // которую пользователь получил случайно.
      await User.updateOne({ _id: userId }, { $inc: { totalPoints: -points } });
    }
  }

  report.index = await ensureUniqueIndex();

  return report;
}

if (require.main === module) {
  const dryRun = !process.argv.includes('--apply');

  (async () => {
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI не задан');
    await mongoose.connect(process.env.MONGODB_URI);

    const result = await dedupeActions({ dryRun });

    console.log(`Действий всего: ${result.totalActions}`);
    console.log(`Групп с дублями: ${result.duplicateGroups}`);
    console.log(`Лишних Action: ${result.duplicateActions}`);
    if (result.pointsToRemove.length) console.table(result.pointsToRemove);
    if (dryRun) {
      console.log('Dry-run: изменения не применены. Запустите с --apply.');
    } else {
      console.log(`Уникальный индекс: ${result.index}`);
      console.log('Рекомендуется: node scripts/reconcile-counters.js');
    }

    await mongoose.disconnect();
  })().catch(error => {
    console.error('Ошибка схлопывания Action:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { dedupeActions, ensureUniqueIndex };

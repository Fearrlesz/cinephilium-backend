#!/usr/bin/env node
/**
 * B-SOCIAL: сверка счётчиков подписок.
 *
 * User.counters.followers/following — денормализация для карточки профиля,
 * источник истины — коллекция Follow. Скрипт сравнивает фактическое число рёбер
 * с counters и исправляет расхождения.
 *
 * Запуск:
 *   node scripts/reconcile-follows.js --dry-run
 *   node scripts/reconcile-follows.js
 */
require('dotenv').config();

const mongoose = require('mongoose');
const User = require('../src/models/User');
const Follow = require('../src/models/Follow');

async function reconcile({ dryRun = false, logger = console, progressEvery = 500 } = {}) {
  // Две агрегации: исходящие рёбра (following) и входящие (followers).
  const [followingGroups, followerGroups, totalEdges] = await Promise.all([
    Follow.aggregate([
      { $group: { _id: '$followerId', total: { $sum: 1 } } }
    ]),
    Follow.aggregate([
      { $group: { _id: '$followingId', total: { $sum: 1 } } }
    ]),
    Follow.countDocuments({})
  ]);

  const expectedFollowing = new Map(
    followingGroups.map(group => [String(group._id), group.total])
  );
  const expectedFollowers = new Map(
    followerGroups.map(group => [String(group._id), group.total])
  );

  // Курсор, а не find().lean(): пользователей может быть много, а держать всех
  // в памяти ради двух счётчиков незачем.
  const cursor = User.find().select('_id nickname counters').lean().cursor();
  const width = Math.max(1, Math.floor(Number(progressEvery)) || 500);

  let users = 0;
  let mismatched = 0;
  let fixed = 0;

  for await (const user of cursor) {
    users += 1;
    const id = String(user._id);
    const wantFollowing = expectedFollowing.get(id) || 0;
    const wantFollowers = expectedFollowers.get(id) || 0;
    const actualFollowing = user.counters?.following || 0;
    const actualFollowers = user.counters?.followers || 0;

    if (wantFollowing !== actualFollowing || wantFollowers !== actualFollowers) {
      mismatched += 1;
      if (!dryRun) {
        await User.updateOne(
          { _id: user._id },
          {
            $set: {
              'counters.following': wantFollowing,
              'counters.followers': wantFollowers
            }
          }
        );
        fixed += 1;
      }
    }

    if (logger && users % width === 0) {
      logger.log(`[reconcile-follows] проверено ${users} пользователей, расхождений ${mismatched}`);
    }
  }

  logger.log(
    `[reconcile-follows] ${dryRun ? 'dry-run' : 'apply'}: ` +
    `users=${users}, edges=${totalEdges}, расхождений=${mismatched}` +
    (dryRun ? '' : `, исправлено=${fixed}`)
  );

  return { dryRun, users, edges: totalEdges, mismatched, fixed };
}

if (require.main === module) {
  const dryRun = process.argv.includes('--dry-run');

  (async () => {
    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const result = await reconcile({ dryRun });
    console.log(`[reconcile-follows] итог: ${JSON.stringify(result)}`);
    await mongoose.disconnect();
  })().catch(async error => {
    console.error('[reconcile-follows] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { reconcile };

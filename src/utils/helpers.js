const mongoose = require('mongoose');
const User     = require('../models/User');
const Event    = require('../models/Event');
const { createNotification } = require('./notifications');
const { getUserAchievements } = require('./achievements');

async function existsById(model, id) {
  return (await model.exists({ _id: id })) !== null;
}

/**
 * Создание события ленты.
 *
 * DECISION: B-PRIVACY/event-userid (вариант A) — событие обязано знать автора:
 * без `userId` ленту нельзя отфильтровать по `privacy.hideFromFeed`. Параметры
 * передаются объектом, чтобы пропущенный автор не подставился «по старой памяти»
 * позиционно. `user` (ник) остаётся для отображения — это не связь.
 */
async function createEvent(type, {
  userId,
  nickname,
  film,
  filmId = null,
  score = null,
  contentId = null,
  metadata = {}
} = {}) {
  if (!userId) {
    // Событие без автора невозможно скрыть по приватности — лучше не создавать
    // и громко сообщить в лог, чем тихо получить неуправляемую запись.
    console.error(`[createEvent] пропущено событие "${type}": не передан userId`);
    return;
  }

  try {
    await Event.create({
      type,
      userId,
      user: nickname,
      film: film || '',
      filmId,
      score,
      contentId,
      metadata
    });
  } catch (error) {
    console.error('Ошибка создания события:', error);
  }
}

// DECISION: C-3/achievements — раньше это был read-modify-write: два
// параллельных начисления читали один и тот же массив и второй затирал
// достижения первого. Теперь массив дополняется атомарно через $addToSet,
// а «что именно новое» определяется по состоянию документа ДО апдейта,
// которое возвращает сам findOneAndUpdate. Очередь по userId убирает гонку
// внутри процесса, чтобы не плодить дубли событий в ленте.
const achievementQueues = new Map();

function inUserQueue(userId, task) {
  const key = String(userId);
  const previous = achievementQueues.get(key) || Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => {}, () => {});
  achievementQueues.set(key, tail);
  tail.then(() => {
    if (achievementQueues.get(key) === tail) achievementQueues.delete(key);
  });
  return run;
}

async function grantAchievements(userId) {
  try {
    const countersUser = await User.findById(userId).select('counters').lean();
    if (!countersUser) return;
    const ratingsCount  = countersUser.counters?.ratings || 0;
    const vibesCount    = countersUser.counters?.vibes || 0;
    const reviewsCount  = countersUser.counters?.reviewsApproved || 0;
    const commentsCount = countersUser.counters?.commentsApproved || 0;

    const allPossible = await getUserAchievements(
      userId,
      mongoose.connection.db,
      { ratings: ratingsCount, vibes: vibesCount },
      reviewsCount,
      commentsCount
    );

    if (!allPossible || allPossible.length === 0) return;

    const before = await User.findOneAndUpdate(
      { _id: userId },
      { $addToSet: { achievements: { $each: allPossible } } },
      { new: false }
    ).select('achievements nickname');

    if (!before) return;

    const currentAchievements = before.achievements || [];
    const newAchievements = allPossible.filter(a => !currentAchievements.includes(a));

    if (newAchievements.length > 0) {
      console.log(`🎮 Пользователь ${before.nickname} получил новые достижения: ${newAchievements.join(', ')}`);

      // DECISION: B-SOCIAL/hook-achievement — системное уведомление без актёра.
      // В ленте событий достижение остаётся отдельной записью Event; это
      // личное уведомление владельцу, а не ещё одно событие для всех.
      await createNotification({
        userId: before._id,
        actorId: null,
        type: 'achievement',
        payload: { achievements: newAchievements }
      });

      await createEvent('achievement', {
        userId: before._id,
        nickname: before.nickname,
        film: 'Новое достижение!',
        metadata: { achievements: newAchievements }
      });
    }
  } catch (error) {
    console.error('❌ Ошибка обновления достижений:', error);
  }
}

async function updateAchievements(userId) {
  if (!userId) return;
  return inUserQueue(userId, () => grantAchievements(userId));
}

module.exports = { existsById, createEvent, updateAchievements };

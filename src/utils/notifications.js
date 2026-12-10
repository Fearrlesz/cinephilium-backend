const Notification = require('../models/Notification');

// Типы, для которых серия однотипных событий склеивается в одну запись.
//
// DECISION: B-SOCIAL/batch — склеиваем только повторяемые действия по одной
// цели: лайки, комментарий к рецензии, ответ на комментарий. Follow идемпотентен
// (повторная подписка не создаёт второго события), а approve/reject модерации —
// разные события: общий count и «последний» payload у них были бы ложью.
const BATCHED_TYPES = new Set(['like_review', 'like_comment', 'comment', 'reply']);

const BATCH_WINDOW_MS = Notification.NOTIFICATION_BATCH_WINDOW_MS;

/**
 * Создаёт уведомление, склеивая серию однотипных действий по одной цели.
 *
 * @param {object} params
 * @param {string|object} params.userId получатель
 * @param {string|object|null} [params.actorId] кто вызвал событие
 * @param {string} params.type тип из NOTIFICATION_TYPES
 * @param {string|object|null} [params.filmId] фильм для ссылки
 * @param {string|null} [params.targetType] review|comment|user
 * @param {string|object|null} [params.targetId] id цели
 * @param {object} [params.payload] аддитивные данные для текста
 * @returns {Promise<object|null>}
 */
async function createNotification({
  userId,
  actorId = null,
  type,
  filmId = null,
  targetType = null,
  targetId = null,
  payload = {}
} = {}) {
  try {
    if (!userId) return null;
    if (!Notification.NOTIFICATION_TYPES.includes(type)) {
      console.warn(`[WARN] неизвестный тип уведомления: ${type}`);
      return null;
    }

    const recipient = String(userId);
    const actor = actorId ? String(actorId) : null;
    // Уведомлять себя о собственном действии незачем: лайк себя запрещён, но
    // подписка на себя и ответ на свой комментарий могли бы просочиться.
    if (actor && actor === recipient) return null;

    const now = new Date();

    if (BATCHED_TYPES.has(type) && targetId) {
      // Окно считается от createdAt существующей записи. При склейке createdAt
      // обновляется: серия «живёт», пока лайки идут чаще раза в 15 минут, и
      // не висит внизу списка, когда новые действия продолжают приходить.
      const since = new Date(now.getTime() - BATCH_WINDOW_MS);
      const merged = await Notification.findOneAndUpdate(
        {
          userId,
          type,
          targetType,
          targetId,
          readAt: null,
          createdAt: { $gte: since }
        },
        {
          $inc: { count: 1 },
          $set: {
            actorId: actorId || null,
            filmId: filmId || null,
            payload,
            createdAt: now
          }
        },
        { returnDocument: 'after' }
      );
      if (merged) return merged;
    }

    return await Notification.create({
      userId,
      actorId,
      type,
      filmId,
      targetType,
      targetId,
      payload,
      count: 1,
      createdAt: now
    });
  } catch (error) {
    // DECISION: уведомление — побочный эффект. Его падение не должно отменять
    // лайк или подписку, которые уже записаны: пользователь увидел бы ошибку
    // там, где действие на самом деле прошло.
    console.warn(`[WARN] не удалось создать уведомление (${type}): ${error.message}`);
    return null;
  }
}

module.exports = { BATCHED_TYPES, createNotification };

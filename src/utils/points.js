const User   = require('../models/User');
const Action = require('../models/Action');

/**
 * Начисление баллов ровно один раз на действие.
 *
 * DECISION: C-3/at-most-once — источником истины становится сам документ
 * Action, а не проверка «начислено ли уже» перед записью. Уникальный индекс
 * {userId, actorId, refId, type} превращает начисление в «вставить строку или
 * проиграть гонку»: второй параллельный запрос получает E11000 и выходит с
 * false, не трогая totalPoints. Возвращаемое значение — «я действительно
 * начислил»; по нему вызывающий решает, двигать ли счётчик, ленту и достижения.
 *
 * Порядок важен: Action вставляется первым. Если процесс упадёт между вставкой
 * и $inc, останется «немой» Action без баллов — это видно в counterMaintenance и
 * лечится сверкой, а вот обратный порядок (баллы без Action) не виден никому и
 * повтор уже не отсечь.
 */
async function addPoints(userId, actorId, type, points, refId = null) {
  if (!userId || !Number.isFinite(points)) return false;

  let action;
  try {
    action = await Action.create({ userId, actorId, type, points, refId });
  } catch (error) {
    // 11000 — такой Action уже есть: значит, баллы за это действие начислены.
    if (error && error.code === 11000) return false;
    throw error;
  }

  try {
    const result = await User.updateOne({ _id: userId }, { $inc: { totalPoints: points } });
    if (result.matchedCount === 0) {
      // Пользователя нет — не копим фантомные Action, иначе он заблокирует
      // начисление, если пользователь появится позже.
      await Action.deleteOne({ _id: action._id });
      return false;
    }
  } catch (error) {
    // Ошибка записи баллов: снимаем Action, чтобы повтор мог сработать.
    await Action.deleteOne({ _id: action._id }).catch(() => {});
    throw error;
  }

  return true;
}

/**
 * Снятие баллов по конкретному действию.
 *
 * DECISION: C-3/once — сначала атомарно удаляем Action (findOneAndDelete),
 * и только победитель гонки списывает баллы. Раньше два параллельных reject
 * или DELETE находили один и тот же Action и списывали дважды.
 */
async function removePointsByAction(userId, actorId, refId, type) {
  const action = await Action.findOneAndDelete({ userId, actorId, refId, type });
  if (!action) return false;

  await User.updateOne({ _id: userId }, { $inc: { totalPoints: -action.points } });
  return true;
}

module.exports = { addPoints, removePointsByAction };

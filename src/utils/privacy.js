// Приватность профиля и ленты.
//
// DECISION: B-PRIVACY/A2 — скрываются только личные разделы (дневник, watchlist,
// оценки, достижения). Рецензии и комментарии остаются видимыми там, где опубликованы,
// и в агрегатах фильмов оценки скрытого пользователя тоже участвуют (F1).

const HIDDEN_FIELDS = ['hideProfile', 'hideFromFeed'];

function privacyOf(user) {
  return {
    hideProfile: user?.privacy?.hideProfile === true,
    hideFromFeed: user?.privacy?.hideFromFeed === true
  };
}

/**
 * Может ли зритель видеть профиль целиком.
 *
 * DECISION: B-PRIVACY/B3+ — скрытый профиль видят владелец, админ и в будущем
 * «друзья». Ветка друзей оставлена заглушкой: follow в проекте пока нет,
 * но вызывающий код (retro-fit B5, будущий B6) не должен переделываться.
 *
 * @param {{ userId?: string|object, isAdmin?: boolean }|null} viewer
 * @param {object|null} target документ User (нужны `_id` и `privacy`)
 * @returns {boolean}
 */
function canViewProfile(viewer, target) {
  if (!target) return false;
  if (!privacyOf(target).hideProfile) return true;
  if (!viewer) return false;

  if (viewer.userId && String(viewer.userId) === String(target._id)) return true;
  if (viewer.isAdmin) return true;

  // DECISION: B-SOCIAL/privacy — подписка НЕ открывает скрытый профиль целиком.
  // hideProfile по-прежнему скрывает личные разделы (A2) от всех, кроме владельца
  // и админа. Единственное исключение — списки подписчиков/подписок: см.
  // canViewFollowLists ниже. Так «ник скрытого не утекает» и не появляется
  // второй, более слабый режим видимости профиля.

  return false;
}

/**
 * Видимость списков подписчиков/подписок.
 *
 * DECISION: B-SOCIAL/follow-lists — скрытый профиль не показывает списки
 * не-подписчику (404 в роуте), но подписчику показывает: он уже знает о связи,
 * а список — это оглавление графа, не личные разделы (дневник/оценки). Владелец
 * и админ видят всегда. Проверка «подписан ли зритель» делается в роуте и
 * передаётся сюда флагом: privacy.js не должен зависеть от модели Follow.

 */
function canViewFollowLists(viewer, target, isFollower = false) {
  if (!target) return false;
  if (!privacyOf(target).hideProfile) return true;
  if (!viewer) return false;
  if (viewer.userId && String(viewer.userId) === String(target._id)) return true;
  if (viewer.isAdmin) return true;
  return isFollower === true;
}

/**
 * Заглушка скрытого профиля (E2): ник и аватар видны всегда — они и так
 * светятся в рецензиях и комментариях, поэтому прятать их бессмысленно.
 */
function hiddenProfileStub(user) {
  return {
    id: user._id,
    nickname: user.nickname,
    avatar: user.avatar || '',
    isHidden: true
  };
}

module.exports = {
  HIDDEN_FIELDS,
  privacyOf,
  canViewProfile,
  canViewFollowLists,
  hiddenProfileStub
};

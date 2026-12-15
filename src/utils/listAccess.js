// Права и видимость списков.
//
// Одна точка правды: роуты не должны собирать `ownerId === req.userId || isAdmin`
// руками в каждом обработчике. Куратор (curatorId) — только атрибуция, прав
// на редактирование он не получает.
const { NotFoundError, ForbiddenError } = require('./errors');

function sameId(a, b) {
  return a != null && b != null && String(a) === String(b);
}

function isListOwner(viewer, list) {
  return Boolean(viewer?.viewerId) && sameId(viewer.viewerId, list?.ownerId);
}

function isListAdmin(viewer) {
  return Boolean(viewer?.isAdmin);
}

/**
 * Видимость списка: публичный и официальный — всем, приватный — владельцу и
 * админу. Официальный список — витрина редакции, поэтому приватность его не
 * скрывает: иначе гость увидел бы пустой раздел «От редакции».
 * Скрытый список отвечает 404, а не 403: иначе по коду ответа можно перебирать
 * чужие приватные id.
 */
function canViewList(viewer, list) {
  if (!list) return false;
  if (list.isPublic === true || list.isOfficial === true) return true;
  return isListOwner(viewer, list) || isListAdmin(viewer);
}

function assertCanViewList(viewer, list) {
  if (!canViewList(viewer, list)) throw new NotFoundError('Список не найден');
  return list;
}

/** Редактирование: владелец или админ. Featured- и official-списками управляет только админ. */
function canEditList(viewer, list) {
  if (!list) return false;
  if ((list.isFeatured === true || list.isOfficial === true) && !isListAdmin(viewer)) return false;
  return isListOwner(viewer, list) || isListAdmin(viewer);
}

function assertCanEditList(viewer, list) {
  if (!list) throw new ForbiddenError('Список не найден');
  if (list.isOfficial === true && !isListAdmin(viewer)) {
    throw new ForbiddenError('Официальным списком редакции управляет только админ');
  }
  if (list.isFeatured === true && !isListAdmin(viewer)) {
    throw new ForbiddenError('Featured-списком управляет только админ');
  }
  if (!isListOwner(viewer, list) && !isListAdmin(viewer)) {
    throw new ForbiddenError('Редактировать список может только владелец или админ');
  }
  return list;
}

module.exports = {
  sameId,
  isListOwner,
  isListAdmin,
  canViewList,
  assertCanViewList,
  canEditList,
  assertCanEditList
};

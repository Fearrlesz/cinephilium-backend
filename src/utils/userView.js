// Публичная проекция собственного профиля (GET /api/auth/me).
//
// Наружу уходит явный список полей, а не документ User: в схеме лежат
// password, passwordReset, registeredIp и consent — им не место в ответе,
// даже владельцу аккаунта. `passwordReset.tokenHash` — секрет сброса пароля;
// если он попадёт в JSON, он утечёт через лог, DevTools или XSS, поэтому
// белый список, а не `delete password` (новая колонка сама не утечёт).
const PUBLIC_USER_SELF_FIELDS = [
  '_id',
  'nickname',
  'email',
  'avatar',
  'registeredAt',
  'isAdmin',
  'totalPoints',
  'counters',
  'privacy',
  'settings',
  'diaryPrivate',
  'pinnedAchievement',
  'achievements',
  'trustWeight',
  'flagged'
];

function toPublicSelf(user) {
  if (!user) return null;
  const source = typeof user.toObject === 'function' ? user.toObject() : user;

  const result = {};
  for (const field of PUBLIC_USER_SELF_FIELDS) {
    if (source[field] !== undefined) result[field] = source[field];
  }
  return result;
}

module.exports = { PUBLIC_USER_SELF_FIELDS, toPublicSelf };

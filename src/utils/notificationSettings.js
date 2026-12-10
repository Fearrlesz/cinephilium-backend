// Настройки уведомлений пользователя.
//
// DECISION: B-SOCIAL/settings — хранятся в User.settings.notifications, а не в
// отдельной коллекции: это две булевы настройки, читаемые только вместе с
// пользователем. Старые документы поля не имеют, поэтому дефолты живут здесь:
// inApp включён, telegram включён (ТЗ: дайджест идёт всем, у кого указан
// telegram и флаг не выставлен в false; сам факт указания telegram — согласие,
// а тумблер позволяет отписаться).
const NOTIFICATION_SETTING_FIELDS = ['inApp', 'telegram'];

const DEFAULT_NOTIFICATION_SETTINGS = Object.freeze({
  inApp: true,
  telegram: true
});

function notificationSettingsOf(user) {
  const stored = user?.settings?.notifications || {};
  return {
    inApp: stored.inApp !== false,
    telegram: stored.telegram !== false
  };
}

module.exports = {
  NOTIFICATION_SETTING_FIELDS,
  DEFAULT_NOTIFICATION_SETTINGS,
  notificationSettingsOf
};

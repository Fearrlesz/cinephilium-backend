#!/usr/bin/env node
/**
 * Проверка данных, а не кода: остались ли события без автора.
 *
 * GET /api/events сознательно показывает legacy-события без userId: скрытость
 * автора по ним определить нечем, а исчезновение всей старой ленты было бы хуже.
 * Но если такие записи есть на проде — это долг данных, а не повод менять роут.
 * Чинится прогоном scripts/add-event-userid.js.
 *
 * Запуск:
 *   node scripts/check-legacy-events.js
 *
 * Код возврата 1, если найдены события без userId: проверку удобно ставить
 * в CI/деплой-чеклист.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const Event = require('../src/models/Event');

async function checkLegacyEvents({ logger = console } = {}) {
  // userId: null в Mongo матчит и null, и отсутствующее поле — ровно тот случай,
  // который оставляет миграция add-event-userid.js.
  const count = await Event.countDocuments({ userId: null });

  if (count > 0) {
    logger.error(
      `[check-legacy-events] событий без userId: ${count}. ` +
      'Миграция add-event-userid.js не применена к этим записям: ' +
      'запустите `node scripts/add-event-userid.js --dry-run`, затем без --dry-run.'
    );
  } else {
    logger.log('[check-legacy-events] событий без userId нет — данные в порядке.');
  }

  return count;
}

if (require.main === module) {
  (async () => {
    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI не задан');
    }

    await mongoose.connect(process.env.MONGODB_URI);
    const count = await checkLegacyEvents();
    if (count > 0) process.exitCode = 1;
    await mongoose.disconnect();
  })().catch(async error => {
    console.error('[check-legacy-events] ошибка:', error.message);
    await mongoose.disconnect().catch(() => {});
    process.exitCode = 1;
  });
}

module.exports = { checkLegacyEvents };

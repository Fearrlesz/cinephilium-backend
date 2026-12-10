// Инициализация env ДО всего остального
const { PORT, MONGODB_URI } = require('./config/env');

/* ── Аварийные обработчики процесса ─────────────────────────────────────────
 *
 * DECISION: без них любой «оторвавшийся» reject валит Node (`fromPromise` в
 * логе Render). Самый частый источник — AbortError от таймаутов fetch
 * (5 с posterColor, 8 с TMDB, 10 с прокси постеров): запрос уже завершён
 * по таймауту, а промис отклоняется позже, когда его никто не ждёт.
 * Падать из-за этого нельзя: инстанс перезапускается, все кэши (снимок
 * каталога, постеры, OG-картинки) остывают, и следующий посетитель снова
 * запускает дорогой холодный пересчёт.
 *
 * unhandledRejection только логируем — состояние процесса не повреждено.
 * uncaughtException логируем и выходим: после необработанного исключения
 * процесс в неизвестном состоянии, честный рестарт Render лучше тихой порчи.
 * Обработчики ставятся до `require('./app')`: ошибка загрузки модуля тоже
 * должна попасть в лог, а не в голый стек.
 */
process.on('unhandledRejection', reason => {
  console.error(
    '[process] unhandledRejection:',
    reason && reason.stack ? reason.stack : reason
  );
});

process.on('uncaughtException', error => {
  console.error(
    '[process] uncaughtException:',
    error && error.stack ? error.stack : error
  );
  process.exitCode = 1;
  // Даём логам уйти в stdout и выходим: Render поднимет инстанс заново.
  setTimeout(() => process.exit(1), 1000).unref();
});

const mongoose = require('mongoose');
const app = require('./app');

mongoose.connect(MONGODB_URI)
  .then(() => {
    console.log('✅ Подключено к MongoDB');
    app.listen(PORT, () => {
      console.log(`✅ Сервер запущен на порту ${PORT}`);
    });
  })
  .catch(err => {
    console.error('❌ Ошибка подключения к MongoDB:', err);
    process.exit(1);
  });

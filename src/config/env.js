require('dotenv').config();

const JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET;
const requiredEnv = ['MONGODB_URI', 'ADMIN_SECRET_KEY'];
const tmdbReadToken = (process.env.TMDB_READ_TOKEN || '').trim();
const tmdbApiKey = (process.env.TMDB_API_KEY || '').trim();
const missingEnv = requiredEnv.filter(key => !process.env[key]);
// TMDB нужен хотя бы один ключ: v4-токен (Bearer) или v3-ключ (api_key).
if (!tmdbReadToken && !tmdbApiKey) {
  missingEnv.push('TMDB_READ_TOKEN или TMDB_API_KEY');
}
if (!JWT_ACCESS_SECRET) missingEnv.push('JWT_ACCESS_SECRET');
if (!JWT_REFRESH_SECRET) missingEnv.push('JWT_REFRESH_SECRET');

if (missingEnv.length > 0) {
  console.error(`❌ Отсутствуют обязательные переменные окружения: ${missingEnv.join(', ')}`);
  console.error('   Добавьте их в настройках хостинга (Environment Variables)');
  process.exit(1);
}

if (JWT_ACCESS_SECRET === JWT_REFRESH_SECRET) {
  console.error('❌ JWT_ACCESS_SECRET и JWT_REFRESH_SECRET должны различаться');
  process.exit(1);
}

console.log('✅ Все переменные окружения заданы');
console.log('🔍 CLIENT_URL =', process.env.CLIENT_URL || '❌ НЕ УСТАНОВЛЕНА');
// Не печатаем даже префикс ключа: логи Render доступны команде и часто
// попадают в скриншоты. Достаточно сказать, какой режим аутентификации выбран.
console.log(
  '🔍 TMDB =',
  tmdbReadToken
    ? 'v4 Bearer (TMDB_READ_TOKEN)'
    : tmdbApiKey
      ? 'v3 api_key (TMDB_API_KEY)'
      : '❌ НЕТ'
);
if (tmdbReadToken && tmdbApiKey) {
  console.log('   TMDB_API_KEY останется фолбэком, если v4-токен отклонит запрос');
}

const EXCLUSIVE_NICKNAME = 'Дмитрий';
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI;
// DECISION: 12h вместо 15m. Refresh-cookie восстанавливает сессию молча и в
// штатном случае 15 минут хватило бы, но браузеры, которые режут сторонние
// cookie (Safari, Firefox ETP), вообще не дают дожить до refresh — тогда
// единственный запас прочности это TTL access-токена. 12h — компромисс:
// «сутки за компьютером» переживаются без повторного входа, а токен всё ещё
// не вечный. Меняется переменной JWT_ACCESS_TTL.
const JWT_ACCESS_TTL = process.env.JWT_ACCESS_TTL || '12h';
const JWT_REFRESH_TTL_DAYS = Number(process.env.JWT_REFRESH_TTL_DAYS || 30);
// По умолчанию домен НЕ задаём: host-only cookie корректно работает и на
// localhost, и на onrender.com. Захардкоженный 'localhost' в проде ломает
// refresh-cookie на реальном домене.
const COOKIE_DOMAIN = process.env.COOKIE_DOMAIN || undefined;
const COOKIE_SECURE = process.env.COOKIE_SECURE === undefined
  ? process.env.NODE_ENV === 'production'
  : process.env.COOKIE_SECURE === 'true';
// Пусто — SameSite выбирается от COOKIE_SECURE ('none' для cross-site прода,
// 'lax' локально). COOKIE_SAMESITE=lax нужен, когда фронт и бэк отдаются с
// одного сайта (например, через rewrite на Vercel): там сторонней cookie нет,
// и Lax надёжнее None — его не трогает блокировка сторонних cookie.
const COOKIE_SAMESITE = (() => {
  const raw = String(process.env.COOKIE_SAMESITE || '').trim().toLowerCase();
  return ['lax', 'strict', 'none'].includes(raw) ? raw : undefined;
})();
const CORS_ORIGIN = process.env.CORS_ORIGIN || process.env.CLIENT_URL || 'http://localhost:3000';

// ===== РЕГИСТРАЦИЯ БЕЗ ПОЧТЫ =====
// invite — аккаунт создаётся только по одноразовому коду от администратора;
// open   — свободная регистрация (коды не нужны, но и защита слабее).
const REGISTRATION_MODE = process.env.REGISTRATION_MODE === 'open' ? 'open' : 'invite';
// Сколько дней живёт выданный инвайт. 0 или пусто — бессрочно.
const INVITE_TTL_DAYS = Number(process.env.INVITE_TTL_DAYS || 0);
// Срок жизни одноразовой ссылки сброса пароля, которую выдаёт админ.
const PASSWORD_RESET_TTL_MIN = Number(process.env.PASSWORD_RESET_TTL_MIN || 30);

// ===== ПОСТЕРЫ =====
// База, к которой клеится /api/tmdb-image. Пустое значение — нормальный
// вариант: тогда origin берётся из самого запроса (то есть всегда наш бэкенд).
function normalizeImageProxyBase(value) {
  if (typeof value !== 'string') return '';
  let base = value.trim();
  if (!base) return '';
  base = base.replace(/\/+$/, '').replace(/\/api$/i, '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(base)) {
    console.warn('⚠️ IMAGE_PROXY_BASE_URL не похож на http(s)-адрес, игнорирую:', value);
    return '';
  }
  return base;
}

const FRONTEND_ORIGINS = [process.env.CLIENT_URL, ...String(CORS_ORIGIN || '').split(',')]
  .map(origin => (typeof origin === 'string' ? origin.trim().replace(/\/+$/, '') : ''))
  .filter(Boolean);

let IMAGE_PROXY_BASE_URL = normalizeImageProxyBase(process.env.IMAGE_PROXY_BASE_URL);

if (IMAGE_PROXY_BASE_URL && FRONTEND_ORIGINS.includes(IMAGE_PROXY_BASE_URL)) {
  // Классическая ошибка: в переменную кладут домен фронтенда. Если фронт и
  // бэк — разные домены, /api/tmdb-image там не существует (Vercel отдаёт HTML
  // SPA), поэтому для таких запросов база берётся из origin запроса.
  console.warn('⚠️ IMAGE_PROXY_BASE_URL совпадает с доменом фронтенда:', IMAGE_PROXY_BASE_URL);
  console.warn('   Если фронт и бэк — разные домены, укажите адрес бэкенда или удалите переменную.');
}

if (IMAGE_PROXY_BASE_URL) {
  console.log('🖼  IMAGE_PROXY_BASE_URL =', IMAGE_PROXY_BASE_URL);
} else {
  console.log('🖼  IMAGE_PROXY_BASE_URL не задан — постеры пойдут через origin запроса');
}

// utils/poster.js читает process.env в момент запроса (это же используют
// тесты), поэтому фиксируем там нормализованное/проверенное значение.
process.env.IMAGE_PROXY_BASE_URL = IMAGE_PROXY_BASE_URL;

module.exports = {
  EXCLUSIVE_NICKNAME,
  PORT,
  MONGODB_URI,
  JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET,
  JWT_ACCESS_TTL,
  JWT_REFRESH_TTL_DAYS,
  COOKIE_DOMAIN,
  COOKIE_SECURE,
  COOKIE_SAMESITE,
  CORS_ORIGIN,
  REGISTRATION_MODE,
  INVITE_TTL_DAYS,
  PASSWORD_RESET_TTL_MIN,
  IMAGE_PROXY_BASE_URL
};

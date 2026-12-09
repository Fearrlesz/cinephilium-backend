const {
  COOKIE_DOMAIN,
  COOKIE_SECURE,
  COOKIE_SAMESITE,
  JWT_REFRESH_TTL_DAYS
} = require('../config/env');

const REFRESH_COOKIE_NAME = 'refresh_token';
const REFRESH_COOKIE_PATH = '/api/auth';
const REFRESH_TTL_MS = JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000;

// SameSite=None обязателен для cross-site (frontend на vercel.app, API на
// onrender.com): Lax там просто не отправит cookie. Но браузер выбрасывает
// SameSite=None без Secure, поэтому такую пару молча понижаем до Lax, чтобы
// cookie хотя бы работала на одном сайте, а не исчезала целиком.
const sameSite = (() => {
  const preferred = COOKIE_SAMESITE || (COOKIE_SECURE ? 'none' : 'lax');
  if (preferred === 'none' && !COOKIE_SECURE) {
    console.warn('⚠️ COOKIE_SAMESITE=none требует COOKIE_SECURE=true — использую lax');
    return 'lax';
  }
  return preferred;
})();

// DECISION: третьесторонняя cookie с SameSite=None по умолчанию блокируется
// Chrome (Tracking Protection), если она не Partitioned (CHIPS). Partitioned
// привязывает cookie к паре «сайт верхнего уровня + наш домен», и refresh-cookie
// продолжает жить в iframe/embedded-контексте. Safari и Firefox CHIPS пока не
// поддерживают — для них единственный надёжный путь это один origin (rewrite на
// фронте) плюс COOKIE_SAMESITE=lax, см. README.
const refreshCookieOptions = {
  httpOnly: true,
  secure: COOKIE_SECURE,
  sameSite,
  ...(COOKIE_DOMAIN ? { domain: COOKIE_DOMAIN } : {}),
  path: REFRESH_COOKIE_PATH,
  ...(sameSite === 'none' ? { partitioned: true } : {})
};

function refreshCookieValueOptions() {
  return refreshCookieOptions;
}

function setRefreshCookie(res, token) {
  res.cookie(REFRESH_COOKIE_NAME, token, {
    ...refreshCookieOptions,
    maxAge: REFRESH_TTL_MS
  });
}

function clearRefreshCookie(res) {
  res.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions);
}

module.exports = {
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  REFRESH_TTL_MS,
  refreshCookieValueOptions,
  setRefreshCookie,
  clearRefreshCookie
};

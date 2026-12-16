// Единое определение зрителя по access-токену.
//
// Зачем отдельный модуль: и комментарии, и рецензии, и бандл страницы фильма
// показывают черновики автору и всё — админу. Раньше эта логика была скопирована
// в comments.routes.js и reviews.routes.js; третий потребитель (GET /films/:id/page)
// сделал бы копию третьей. Поведение прежнее: битый/просроченный токен — гость,
// без ошибки.
const User = require('../models/User');
const { extractBearer } = require('../middleware/security');
const { verifyAccessToken } = require('./jwt');

async function resolveViewer(req) {
  let viewerId = null;
  let isAdmin = false;

  const token = extractBearer(req);
  if (token) {
    try {
      const decoded = verifyAccessToken(token);
      viewerId = decoded.userId;
      const user = await User.findById(viewerId).select('isAdmin');
      isAdmin = user?.isAdmin || false;
    } catch { /* игнор */ }
  }

  return { viewerId, isAdmin };
}

/**
 * Только id зрителя по access-токену, без похода в базу за isAdmin.
 * Нужен публичным роутам, которые персонализируют выдачу только исключениями
 * (например, GET /api/films/:id/similar): лишний User.findById там не нужен.
 * Битый/просроченный токен — гость (null), без ошибки.
 * @param {any} req
 * @returns {string|null}
 */
function resolveViewerId(req) {
  const token = extractBearer(req);
  if (!token) return null;
  try {
    return verifyAccessToken(token).userId || null;
  } catch {
    return null;
  }
}

module.exports = { resolveViewer, resolveViewerId };

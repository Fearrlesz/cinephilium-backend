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

module.exports = { resolveViewer };

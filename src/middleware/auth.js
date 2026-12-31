const User = require('../models/User');
const { verifyAccessToken } = require('../utils/jwt');
const { extractBearer } = require('./security');
const { UnauthorizedError, ForbiddenError, AppError } = require('../utils/errors');

// Проекция должна покрывать всё, что читают роуты: nickname/isAdmin/trustWeight
// для проверок и начислений и полный белый список toPublicSelf для GET /auth/me.
// Без последнего /me молча теряет email, avatar, privacy и registeredAt.
const AUTH_USER_FIELDS = [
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
].join(' ');

const authenticate = async (req, res, next) => {
  const token = extractBearer(req);
  if (!token) return next(new UnauthorizedError());

  try {
    const decoded = verifyAccessToken(token);
    const user = await User.findById(decoded.userId).select(AUTH_USER_FIELDS);
    if (!user) return next(new UnauthorizedError('Пользователь не найден'));

    req.userId  = user._id;
    req.user    = user;
    req.isAdmin = user.isAdmin || false;
    return next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return next(new UnauthorizedError('Невалидный токен'));
    }
    return next(error);
  }
};

// Публичные страницы (итоги года, общие ссылки) должны уметь отличить
// владельца/админа, чтобы показать черновик или ещё не одобренный текст, но
// без токена не падать 401. Невалидный токен просто трактуем как аноним.
const optionalAuthenticate = async (req, _res, next) => {
  const token = extractBearer(req);
  if (!token) return next();

  try {
    const decoded = verifyAccessToken(token);
    const user = await User.findById(decoded.userId).select(AUTH_USER_FIELDS);
    if (!user) return next();
    req.userId = user._id;
    req.user = user;
    req.isAdmin = user.isAdmin || false;
  } catch {
    // Анонимный просмотр.
  }
  return next();
};

const isAdmin = async (req, res, next) => {
  if (!req.isAdmin) return next(new ForbiddenError('Требуются права администратора'));
  return next();
};

module.exports = { authenticate, optionalAuthenticate, isAdmin };

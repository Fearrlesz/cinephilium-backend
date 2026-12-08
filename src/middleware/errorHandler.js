const {
  AppError,
  NotFoundError
} = require('../utils/errors');

function notFoundHandler(_req, _res, next) {
  next(new NotFoundError('Маршрут не найден'));
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  let statusCode = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Внутренняя ошибка сервера';
  let details;

  if (err instanceof AppError) {
    statusCode = err.statusCode;
    code = err.code;
    message = err.message;
    details = err.details;
  } else if (err.name === 'ValidationError' && err.errors) {
    statusCode = 400;
    code = 'VALIDATION_ERROR';
    message = 'Ошибка валидации';
    details = Object.entries(err.errors).map(([field, error]) => ({
      field,
      message: error.message
    }));
  } else if (err.name === 'CastError') {
    statusCode = 400;
    code = 'VALIDATION_ERROR';
    message = 'Некорректный ID';
  } else if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
    statusCode = 401;
    code = 'UNAUTHORIZED';
    message = 'Невалидный токен';
  } else if (err.type === 'entity.parse.failed') {
    // Битый JSON от body-parser: без этой ветки уходил как 500.
    statusCode = 400;
    code = 'INVALID_JSON';
    message = 'Некорректный JSON в теле запроса';
  } else if (err.code === 11000) {
    statusCode = 409;
    code = 'CONFLICT';

    const field = Object.keys(err.keyPattern || {})[0] || null;

    // keyValue и err.message содержат само продублированное значение (email,
    // nickname), то есть PII. В лог уходит только имя поля: этого достаточно,
    // чтобы понять, какой индекс сработал.
    console.warn('[WARN] E11000 duplicate key', {
      field,
      path: req.path,
      method: req.method
    });

    message = 'Ресурс уже существует';
    // Конкретное поле важнее общего текста: при гонке двух регистраций
    // пользователь должен увидеть «никнейм занят», а не «ресурс существует».
    if (field === 'nickname') message = 'Этот никнейм уже занят';
    else if (field === 'email') message = 'Этот email уже используется';
  } else if (err.type === 'entity.too.large') {
    statusCode = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Тело запроса слишком велико';
  } else if (err.expose && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
    // Прочие «операционные» 4xx от middleware (например, ограничения body-parser).
    statusCode = err.status;
    code = 'BAD_REQUEST';
    message = err.message;
  }

  // 4xx — ожидаемые ответы (истёк токен, битый id, лимит, 404). Их стек в логах
  // только шумит и на Render выглядит как падение сервиса. 5xx — всегда со стеком.
  if (statusCode >= 500) {
    console.error('[ERROR]', {
      code,
      message,
      stack: err.stack,
      path: req.path,
      method: req.method
    });
  } else {
    console.warn('[WARN]', {
      code,
      message,
      path: req.path,
      method: req.method
    });
  }

  return res.status(statusCode).json({
    error: { code, message, details: details ?? undefined }
  });
}

module.exports = { notFoundHandler, errorHandler };

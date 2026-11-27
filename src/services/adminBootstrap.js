const bcrypt = require('bcryptjs');
const User = require('../models/User');
const { ConflictError } = require('../utils/errors');

// Создание администратора в обход регистрации. Используется одноразовым
// HTTP-бутстрапом и CLI `npm run create-admin`.
//
// Это НЕ регистрация: согласий и инвайта здесь нет, потому что аккаунт заводит
// оператор, у которого уже есть доступ к базе/токену. Пароль всё равно хешируется
// тем же bcrypt(10), что и в обычной регистрации.
async function createAdminAccount({
  nickname,
  password,
  email = null,
  registeredIp = '',
  consent = null
} = {}) {
  const existing = await User.findOne({ nickname });
  if (existing) throw new ConflictError('Этот никнейм уже занят');

  const user = new User({
    nickname,
    password: await bcrypt.hash(password, 10),
    isAdmin: true,
    registeredIp,
    consent
  });
  if (email) user.email = email;

  await user.save();
  return user;
}

module.exports = { createAdminAccount };

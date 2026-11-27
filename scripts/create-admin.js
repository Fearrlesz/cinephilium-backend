#!/usr/bin/env node
/**
 * Создать администратора из терминала — в том числе первого на пустой базе.
 *
 *   npm run create-admin -- Аня
 *   npm run create-admin -- Аня --email anya@example.com
 *   ADMIN_PASSWORD=... npm run create-admin -- Аня
 *
 * Пароль можно передать через ADMIN_PASSWORD (безопаснее всего), ввести в
 * терминале (ввод скрыт) или через --password. Аргумент --password виден в
 * списке процессов, поэтому для прода он не рекомендуется.
 *
 * Это обход обычной регистрации: инвайт и согласия не нужны, потому что
 * команду запускает оператор с доступом к MONGODB_URI.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const { createAdminAccount } = require('../src/services/adminBootstrap');

function parseArgs(argv) {
  const args = { nickname: '', password: '', email: '', passwordStdin: false };
  const rest = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--password') {
      args.password = String(argv[i + 1] || '');
      i += 1;
    } else if (arg === '--email') {
      args.email = String(argv[i + 1] || '');
      i += 1;
    } else if (arg === '--password-stdin') {
      args.passwordStdin = true;
    } else if (!arg.startsWith('--')) {
      rest.push(arg);
    }
  }

  args.nickname = rest.join(' ').trim();
  return args;
}

function readFirstLine() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(String(data).split(/\r?\n/)[0] || ''));
    process.stdin.on('error', reject);
  });
}

// Скрытый ввод пароля в интерактивном терминале. В pipe-режиме (CI, echo)
// читаем одну строку из stdin.
function promptPassword(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return readFirstLine();

  return new Promise(resolve => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    let password = '';

    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const finish = value => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stdout.write('\n');
      resolve(value);
    };

    const onData = chunk => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(password);
        if (char === '\u0003') return finish(null);
        if (char === '\u007f' || char === '\b') password = password.slice(0, -1);
        else password += char;
      }
      return undefined;
    };

    stdin.on('data', onData);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.nickname) {
    console.error('Укажи никнейм: npm run create-admin -- <никнейм> [--email <адрес>]');
    process.exitCode = 1;
    return;
  }
  if (args.nickname.length < 2 || args.nickname.length > 50) {
    console.error('Никнейм должен быть от 2 до 50 символов');
    process.exitCode = 1;
    return;
  }
  if (!process.env.MONGODB_URI) {
    console.error('Не задан MONGODB_URI (проверь .env)');
    process.exitCode = 1;
    return;
  }

  let password = args.password || process.env.ADMIN_PASSWORD || '';
  if (!password && args.passwordStdin) password = await readFirstLine();
  if (!password) password = await promptPassword('Пароль администратора: ');

  if (!password) {
    console.error('Пароль не задан — администратор не создан');
    process.exitCode = 1;
    return;
  }
  if (password.length < 8) {
    console.error('Пароль должен быть минимум 8 символов');
    process.exitCode = 1;
    return;
  }

  await mongoose.connect(process.env.MONGODB_URI);

  try {
    const user = await createAdminAccount({
      nickname: args.nickname,
      password,
      email: args.email || null,
      registeredIp: 'cli'
    });
    console.log(`Администратор создан: ${user.nickname} (id ${user._id})`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(async error => {
  console.error('Ошибка:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});

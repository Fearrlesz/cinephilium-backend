#!/usr/bin/env node
// Единственная точка входа для тестов бэкенда.
//
// До этого запуск жил в .git/run-tests.ps1: git этот файл не видит, поэтому в
// чистом клоне `npm test` падал на отсутствии mongod, а на Windows приходилось
// объяснять, откуда берётся бинарник. Теперь всё в репозитории:
//   1. поднимаем общий mongod на 127.0.0.1:27017 (или переиспользуем живой);
//   2. чистим тестовые БД, чтобы остатки не ломали auth-bootstrap/инвайты;
//   3. запускаем `node --test`;
//   4. чистим БД и гасим mongod, который подняли сами.
//
// Скрипт кросс-платформенный: на Windows его вызывает scripts/run-tests.ps1,
// в CI — `npm test` на ubuntu-latest.

'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const mongo = require('../tests/setup/mongo');

function runNodeTests(extraArgs) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--test', ...extraArgs], {
      cwd: mongo.ROOT,
      env: process.env,
      stdio: 'inherit'
    });

    child.once('exit', code => resolve(code === null ? 1 : code));
    child.once('error', error => {
      console.error('[tests] не удалось запустить node --test:', error.message);
      resolve(1);
    });
  });
}

(async () => {
  let shared = null;
  try {
    shared = await mongo.startSharedMongod();
    if (shared.started) {
      console.log(`[mongo] mongod поднят на 127.0.0.1:${shared.port}, dbPath=${shared.dbPath}`);
    } else {
      console.log(`[mongo] использую уже запущенный mongod на 127.0.0.1:${shared.port}`);
    }

    await mongo.dropTestDatabases();
    process.exitCode = await runNodeTests(process.argv.slice(2));
  } catch (error) {
    console.error('[tests] запуск невозможен:', error.message);
    process.exitCode = 1;
  } finally {
    try {
      await mongo.dropTestDatabases();
    } catch (error) {
      console.warn('[mongo] не удалось очистить тестовые БД:', error.message);
    }
    if (shared) await shared.stop();
  }
})();

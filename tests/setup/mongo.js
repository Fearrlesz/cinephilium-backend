// Общая настройка mongod для тестов.
//
// Зачем отдельный модуль: `npm test` обязан работать в чистом клоне, где нет
// ни node_modules/.cache, ни .git/mongo-db. Большинство файлов поднимает свой
// mongodb-memory-server, но часть (auth-invite, regression, contact, counters,
// errorHandler, poster, auth-refresh) ходит в общий mongod на 127.0.0.1:27017 —
// его поднимает scripts/run-tests.js.
//
// Порядок поиска бинарника:
//   1. MONGOMS_SYSTEM_BINARY — если задан снаружи (CI, машина разработчика);
//   2. node_modules/.cache/mongodb-memory-server — исторический кэш npm;
//   3. .mongo-test/bin — сюда mongodb-memory-server скачает бинарник в чистом
//      клоне. Каталог в .gitignore, поэтому клон остаётся чистым.
//
// dbPath общего mongod: %TEMP%/cinephilium-test-mongo. Если WiredTiger не смог
// открыть каталог (на Windows-машине разработчика так было из-за доступа к
// %TEMP%), падаем в <repo>/.mongo-test/data.

'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const DOWNLOAD_DIR = path.join(ROOT, '.mongo-test', 'bin');
const DEFAULT_PORT = 27017;
// Общие (не in-memory) тесты создают БД только с этим префиксом. Дропаем
// исключительно их: `npm test` не должен стирать рабочие БД на машине, где
// mongod уже запущен для разработки.
const TEST_DB_PREFIX = 'cinephilium-test-';

function looksLikeMongod(fileName) {
  if (!/^mongod/i.test(fileName)) return false;
  // Рядом с бинарником лежат .md5 и .mdmp — они не запускаются. Архивы и
  // недокачанные файлы (*.zip, *.zip.downloading) тоже: раньше «mongod» из
  // имени архива выбирался как MONGOMS_SYSTEM_BINARY, и монга падала с
  // Couldnt find an version from system binary output.
  return !/\.(md5|mdmp|log|txt|zip|tgz|tar|gz|msi|7z|downloading)$/i.test(fileName);
}

function findMongodIn(dir, depth = 3) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    if (entry.isFile() && looksLikeMongod(entry.name)) {
      return path.join(dir, entry.name);
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory() && depth > 0) {
      const found = findMongodIn(path.join(dir, entry.name), depth - 1);
      if (found) return found;
    }
  }
  return null;
}

// Настраивает окружение mongodb-memory-server и возвращает путь к бинарнику,
// если он уже есть на диске. null означает «пусть скачает сам».
function configureMongoBinary() {
  const fromEnv = process.env.MONGOMS_SYSTEM_BINARY;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const knownDirs = [
    // Кэш mongodb-memory-server по умолчанию (MMS 8+): там лежит уже
    // скачанный mongod, не надо тянуть его повторно в репозиторий.
    path.join(os.homedir(), '.cache', 'mongodb-binaries'),
    path.join(ROOT, 'node_modules', '.cache', 'mongodb-memory-server'),
    DOWNLOAD_DIR
  ];
  for (const dir of knownDirs) {
    const found = findMongodIn(dir);
    if (found) {
      process.env.MONGOMS_SYSTEM_BINARY = found;
      return found;
    }
  }

  // Бинарника нет — качаем в репозиторий, а не в node_modules: кэш переживает
  // `npm ci`, а .gitignore не даёт ему попасть в коммит. В CI каталог
  // переопределяется через MONGOMS_DOWNLOAD_DIR и кэшируется workflow'ом.
  if (!process.env.MONGOMS_DOWNLOAD_DIR) {
    process.env.MONGOMS_DOWNLOAD_DIR = DOWNLOAD_DIR;
  }
  return null;
}

function isPortOpen(port = DEFAULT_PORT, host = '127.0.0.1') {
  return new Promise(resolve => {
    const socket = net.connect({ port, host });
    let settled = false;
    const finish = open => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1000);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitForPort(port = DEFAULT_PORT, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortOpen(port)) return true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

function ensureWritableDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.write-probe-${process.pid}`);
  fs.writeFileSync(probe, 'ok');
  fs.rmSync(probe, { force: true });
  return dir;
}

function resolveDbPath() {
  return ensureWritableDir(path.join(os.tmpdir(), 'cinephilium-test-mongo'));
}

function resolveFallbackDbPath() {
  return ensureWritableDir(path.join(ROOT, '.mongo-test', 'data'));
}

// MongoMemoryServer держит кэш «занятых» портов в модуле getport (TTL 10 с).
// После неудачного старта порт остаётся в кэше, и повторный create() с тем же
// port молча выбирает случайный свободный порт — тесты же ждут 127.0.0.1:27017.
// Сброс кэша возвращает повторной попытке именно запрошенный порт.
function resetPortsCache() {
  try {
    const getport = require('mongodb-memory-server-core/lib/util/getport');
    if (typeof getport.resetPortsCache === 'function') getport.resetPortsCache();
  } catch {
    // Внутренний модуль MMS: если его переименуют, просто пробуем ещё раз,
    // а неудачу всё равно поймает waitForPort ниже.
  }
}

// Поднимает общий mongod на 27017. Если порт уже занят (например, демон
// разработчика или старый .git/run-tests.ps1) — переиспользует его и ничего
// не гасит: чужим процессом управляет тот, кто его запустил.
async function startSharedMongod({ port = DEFAULT_PORT } = {}) {
  if (await isPortOpen(port)) {
    return { started: false, port, dbPath: null, stop: async () => {} };
  }

  configureMongoBinary();
  const { MongoMemoryServer } = require('mongodb-memory-server');

  const launch = dbPath => MongoMemoryServer.create({
    instance: { port, dbPath, storageEngine: 'wiredTiger', launchTimeout: 180000 }
  });

  let dbPath;
  let mongod;
  try {
    dbPath = resolveDbPath();
    mongod = await launch(dbPath);
  } catch (error) {
    // %TEMP% на Windows-машине разработчика оказывался недоступен для
    // WiredTiger (права/антивирус), поэтому уходим в каталог репозитория.
    console.warn(`[mongo] не удалось поднять mongod в ${dbPath}: ${error.message}`);
    resetPortsCache();
    dbPath = resolveFallbackDbPath();
    mongod = await launch(dbPath);
  }

  if (!(await waitForPort(port))) {
    try { await mongod.stop({ doCleanup: false }); } catch { /* ignore */ }
    throw new Error(`mongod не ответил на 127.0.0.1:${port}`);
  }

  return {
    started: true,
    port,
    dbPath,
    stop: async () => {
      try {
        await mongod.stop();
      } catch {
        // mongod на Windows иногда шумит при остановке — на результат тестов
        // это не влияет.
      }
    }
  };
}

// Удаляет только тестовые БД. Системные и рабочие базы не трогаются.
async function dropTestDatabases(uri = `mongodb://127.0.0.1:${DEFAULT_PORT}/admin`) {
  const mongoose = require('mongoose');
  const connection = mongoose.createConnection(uri, { serverSelectionTimeoutMS: 10000 });
  await connection.asPromise();
  try {
    const { databases } = await connection.db.admin().listDatabases();
    const client = connection.getClient();
    for (const { name } of databases) {
      if (!name.startsWith(TEST_DB_PREFIX)) continue;
      await client.db(name).dropDatabase();
    }
  } finally {
    await connection.close();
  }
}

module.exports = {
  ROOT,
  DEFAULT_PORT,
  DOWNLOAD_DIR,
  TEST_DB_PREFIX,
  configureMongoBinary,
  isPortOpen,
  waitForPort,
  resolveDbPath,
  resolveFallbackDbPath,
  startSharedMongod,
  dropTestDatabases
};

// Фолбэк TMDB: прямой fetch → релей Vercel → DoH.
//
// В РФ api.themoviedb.org резолвится в 127.0.0.1, поэтому на Layero прямой
// fetch падает ECONNREFUSED. Здесь проверяем, что запрос уходит в релей
// фронтенда (api/tmdb-relay) с тем же Authorization и корректным ?p=, а в
// тестовом окружении внешние фолбэки выключены, чтобы старые тесты не ходили
// в сеть.

process.env.NODE_ENV = 'test';
process.env.TMDB_READ_TOKEN = 'test-read-token';
process.env.TMDB_API_KEY = '';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const {
  searchFilms,
  buildRelayUrl,
  resolveRelayBaseUrl
} = require('../src/services/tmdb/filmPayload');
const { clearDohCache } = require('../src/utils/dohFetch');

const originalFetch = global.fetch;
const ENV_KEYS = ['NODE_ENV', 'TMDB_READ_TOKEN', 'TMDB_API_KEY', 'TMDB_RELAY_URL', 'CLIENT_URL'];
let savedEnv;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.NODE_ENV = 'test';
  process.env.TMDB_READ_TOKEN = 'test-read-token';
  process.env.TMDB_API_KEY = '';
  delete process.env.TMDB_RELAY_URL;
  delete process.env.CLIENT_URL;
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

test('buildRelayUrl переносит путь TMDB без /3 и сохраняет query', () => {
  const relayUrl = buildRelayUrl(
    'https://cinephilium-frontendnew.vercel.app/api/tmdb-relay',
    'https://api.themoviedb.org/3/search/movie?query=%D0%A4%D0%BE%D1%80%D1%81%D0%B0%D0%B6&language=ru-RU'
  );
  const relay = new URL(relayUrl);

  assert.equal(`${relay.origin}${relay.pathname}`, 'https://cinephilium-frontendnew.vercel.app/api/tmdb-relay');
  assert.equal(
    relay.searchParams.get('p'),
    '/search/movie?query=%D0%A4%D0%BE%D1%80%D1%81%D0%B0%D0%B6&language=ru-RU'
  );
  assert.equal(buildRelayUrl('', 'https://api.themoviedb.org/3/search/movie'), '');
});

test('resolveRelayBaseUrl: явный URL важнее, иначе выводится из CLIENT_URL', () => {
  process.env.TMDB_RELAY_URL = 'https://relay.example/api/tmdb-relay';
  process.env.CLIENT_URL = 'https://cinephilium-frontendnew.vercel.app';
  assert.equal(resolveRelayBaseUrl(), 'https://relay.example/api/tmdb-relay');

  delete process.env.TMDB_RELAY_URL;
  assert.equal(
    resolveRelayBaseUrl(),
    'https://cinephilium-frontendnew.vercel.app/api/tmdb-relay'
  );

  process.env.CLIENT_URL = 'http://localhost:3000';
  assert.equal(resolveRelayBaseUrl(), '', 'локальный фронт не получает релей по умолчанию');
});

test('при сетевой ошибке TMDB запрос уходит через релей с тем же Authorization', async () => {
  process.env.NODE_ENV = 'production';
  process.env.TMDB_RELAY_URL = 'https://relay.example/api/tmdb-relay';

  const calls = [];
  global.fetch = async (url, options = {}) => {
    const href = String(url);
    calls.push({ href, options });

    if (href.startsWith('https://api.themoviedb.org/')) {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }

    if (href.startsWith('https://relay.example/api/tmdb-relay')) {
      const p = new URL(href).searchParams.get('p');
      assert.match(p, /^\/search\/movie\?/);
      return new Response(JSON.stringify({
        results: [{
          id: 603,
          title: 'Матрица',
          release_date: '1999-03-30',
          poster_path: '/matrix.jpg',
          overview: 'Описание'
        }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    throw new Error(`неожиданный URL: ${href}`);
  };

  const results = await searchFilms('матрица');

  assert.equal(calls.length, 2, 'сначала прямой fetch, затем релей');
  assert.match(calls[0].href, /^https:\/\/api\.themoviedb\.org\/3\/search\/movie\?/);
  assert.equal(calls[1].options.headers.Authorization, 'Bearer test-read-token');
  assert.equal(results.length, 1);
  assert.equal(results[0].tmdbId, 603);
  assert.equal(results[0].title, 'Матрица');
  assert.equal(results[0].year, 1999);
});

test('релей по умолчанию берётся из CLIENT_URL, если TMDB_RELAY_URL не задан', async () => {
  process.env.NODE_ENV = 'production';
  process.env.CLIENT_URL = 'https://cinephilium-frontendnew.vercel.app';

  const calls = [];
  global.fetch = async url => {
    const href = String(url);
    calls.push(href);
    if (href.startsWith('https://api.themoviedb.org/')) {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }
    return new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  await searchFilms('matrix');

  assert.equal(calls.length, 2);
  assert.match(
    calls[1],
    /^https:\/\/cinephilium-frontendnew\.vercel\.app\/api\/tmdb-relay\?p=/
  );
});

test('5xx от релея переключает запрос на DoH-фолбэк', async () => {
  process.env.NODE_ENV = 'production';
  process.env.TMDB_RELAY_URL = 'https://relay.example/api/tmdb-relay';

  const fetched = [];
  global.fetch = async url => {
    const href = String(url);
    fetched.push(href);
    if (href.startsWith('https://api.themoviedb.org/')) {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }
    if (href.startsWith('https://relay.example/')) {
      return new Response(JSON.stringify({
        error: { code: 'TMDB_RELAY_UNAVAILABLE', message: 'Не удалось обратиться к TMDB через релей' }
      }), { status: 502, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`неожиданный URL: ${href}`);
  };

  const originalRequest = https.request;
  const httpsCalls = [];
  https.request = (options, callback) => {
    httpsCalls.push(options);
    const req = new EventEmitter();
    req.destroy = error => process.nextTick(() => req.emit('error', error));
    req.end = () => {
      process.nextTick(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.statusMessage = 'OK';
        response.headers = { 'content-type': 'application/json' };
        callback(response);

        if (options.hostname === 'cloudflare-dns.com') {
          response.emit('data', Buffer.from(JSON.stringify({
            Status: 0,
            Answer: [{ name: 'api.themoviedb.org', type: 1, TTL: 120, data: '18.66.233.6' }]
          })));
        } else {
          assert.equal(options.hostname, 'api.themoviedb.org');
          assert.equal(options.servername, 'api.themoviedb.org');
          assert.equal(options.lookup && typeof options.lookup, 'function');
          response.emit('data', Buffer.from(JSON.stringify({
            results: [{
              id: 603,
              title: 'Матрица',
              release_date: '1999-03-30',
              poster_path: '/matrix.jpg',
              overview: 'Описание'
            }]
          })));
        }
        response.emit('end');
      });
    };
    return req;
  };

  try {
    clearDohCache();
    const results = await searchFilms('матрица');

    assert.equal(fetched.length, 2, 'сначала прямой fetch, затем релей');
    assert.equal(httpsCalls.length, 2, 'после 502 релея — DoH-резолв и запрос по IP');
    assert.equal(httpsCalls[0].hostname, 'cloudflare-dns.com');
    assert.equal(httpsCalls[0].lookup, undefined);
    assert.equal(httpsCalls[1].headers.Authorization, 'Bearer test-read-token');
    assert.equal(results.length, 1);
    assert.equal(results[0].tmdbId, 603);
    assert.equal(results[0].title, 'Матрица');
  } finally {
    https.request = originalRequest;
    clearDohCache();
  }
});

test('в тестовом окружении сетевой сбой не уходит во внешние фолбэки', async () => {
  process.env.NODE_ENV = 'test';
  process.env.TMDB_RELAY_URL = 'https://relay.example/api/tmdb-relay';

  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  };

  await assert.rejects(
    () => searchFilms('matrix'),
    error => error.code === 'TMDB_UNAVAILABLE' && error.statusCode === 502
  );
  assert.equal(calls, 1, 'в тестах попытка ровно одна — без походов в релей/DoH');
});

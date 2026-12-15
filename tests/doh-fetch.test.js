// DoH-резолв без прибитых bootstrap-IP (регрессия Layero: 1.1.1.1 отдаёт
// отравленный 127.0.0.1). Сети здесь нет: https.request подменяется фейком.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const {
  resolveViaDoh,
  clearDohCache,
  parseDohAnswer,
  isUsableIpv4,
  DOH_PROVIDERS
} = require('../src/utils/dohFetch');

test('parseDohAnswer берёт только публичные A-записи и минимальный TTL', () => {
  const { ips, ttlSec } = parseDohAnswer({
    Status: 0,
    Answer: [
      { name: 'api.themoviedb.org', type: 5, TTL: 10, data: 'cdn.example.' },
      { name: 'api.themoviedb.org', type: 1, TTL: 300, data: '127.0.0.1' },
      { name: 'api.themoviedb.org', type: 1, TTL: 120, data: '18.66.233.6' },
      { name: 'api.themoviedb.org', type: 1, TTL: 60, data: '13.33.67.26' },
      { name: 'api.themoviedb.org', type: 1, TTL: 30, data: '18.66.233.6' }
    ]
  });

  assert.deepEqual(ips, ['18.66.233.6', '13.33.67.26'], 'loopback отброшен, дубликаты схлопнуты');
  assert.equal(ttlSec, 60, 'TTL берётся минимальный из валидных A-записей');
});

test('isUsableIpv4 отбрасывает loopback и внутренние диапазоны', () => {
  for (const ip of ['127.0.0.1', '0.0.0.0', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '203.0.113.7', '224.0.0.1']) {
    assert.equal(isUsableIpv4(ip), false, `${ip} не должен считаться адресом TMDB`);
  }
  for (const ip of ['18.66.233.6', '13.33.67.26', '3.170.103.4']) {
    assert.equal(isUsableIpv4(ip), true, `${ip} — публичный IPv4`);
  }
});

test('resolveViaDoh спрашивает провайдеров по домену через системный DNS и переживает отравленный ответ', async () => {
  clearDohCache();
  const originalRequest = https.request;
  const calls = [];

  https.request = (options, callback) => {
    calls.push(options);
    const req = new EventEmitter();
    req.destroy = error => process.nextTick(() => req.emit('error', error));
    req.end = () => {
      process.nextTick(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.statusMessage = 'OK';
        response.headers = { 'content-type': 'application/dns-json' };
        callback(response);

        // Первый провайдер (cloudflare) отвечает отравленным loopback,
        // второй (nextdns) — настоящим адресом CloudFront.
        const poisoned = options.hostname === 'cloudflare-dns.com';
        const payload = poisoned
          ? {
              Status: 0,
              Answer: [{ name: 'api.themoviedb.org', type: 1, TTL: 300, data: '127.0.0.1' }]
            }
          : {
              Status: 0,
              Answer: [{ name: 'api.themoviedb.org', type: 1, TTL: 120, data: '18.66.233.6' }]
            };
        response.emit('data', Buffer.from(JSON.stringify(payload)));
        response.emit('end');
      });
    };
    return req;
  };

  try {
    const ips = await resolveViaDoh('api.themoviedb.org');

    assert.deepEqual(ips, ['18.66.233.6']);
    assert.deepEqual(
      calls.map(call => call.hostname),
      [DOH_PROVIDERS[0].name, DOH_PROVIDERS[1].name],
      'после пустого после фильтрации ответа пробуется следующий провайдер'
    );

    for (const call of calls) {
      assert.equal(call.lookup, undefined, 'DoH-провайдер резолвится системным DNS, без прибитого IP');
      assert.match(call.path, /^\/dns-query\?name=api\.themoviedb\.org&type=A$/);
    }

    calls.length = 0;
    assert.deepEqual(await resolveViaDoh('api.themoviedb.org'), ['18.66.233.6']);
    assert.equal(calls.length, 0, 'успешный ответ кешируется');
  } finally {
    https.request = originalRequest;
    clearDohCache();
  }
});

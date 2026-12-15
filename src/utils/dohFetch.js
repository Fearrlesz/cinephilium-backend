// HTTPS-запрос в обход подменённого DNS.
//
// В России api.themoviedb.org отдаётся локальными резолверами как 127.0.0.1,
// хотя сам CloudFront-адрес доступен. Поэтому, если обычный fetch упал с
// сетевой ошибкой, резолвим A-записи через DoH и подключаемся к полученному IP,
// сохраняя исходный Hostname для TLS/SNI и заголовка Host.
//
// DECISION: DoH-провайдеры адресуем по доменным именам и даём их резолвить
// системному DNS, а не прибиваем bootstrap-IP (1.1.1.1 / 1.0.0.1). На Layero
// (РФ) обращение к 1.1.1.1 перехватывается и возвращает тот же отравленный
// 127.0.0.1, тогда как cloudflare-dns.com, dns.nextdns.io и dns.sb через
// системный DNS отдают настоящие адреса CloudFront. Список — по убыванию
// надёжности: следующий провайдер пробуется, только если предыдущий не ответил
// или вернул только loopback/private-адреса.

const https = require('node:https');
const net = require('node:net');

const DOH_PROVIDERS = [
  { name: 'cloudflare-dns.com', url: 'https://cloudflare-dns.com/dns-query' },
  { name: 'dns.nextdns.io', url: 'https://dns.nextdns.io/dns-query' },
  { name: 'dns.sb', url: 'https://dns.sb/dns-query' }
];
const DOH_TIMEOUT_MS = 4000;
const RESOLVE_MIN_TTL_MS = 60_000;
const RESOLVE_MAX_TTL_MS = 10 * 60_000;
const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

const resolveCache = new Map();

function isUsableIpv4(value) {
  if (!net.isIPv4(value)) return false;
  const octets = value.split('.').map(Number);
  const [first, second] = octets;
  if (first === 0 || first === 10 || first === 127) return false;
  if (first === 169 && second === 254) return false;
  if (first === 172 && second >= 16 && second <= 31) return false;
  if (first === 192 && second === 168) return false;
  // CGNAT, документационные, benchmark- и multicast/reserved диапазоны:
  // такой ответ DoH — заведомо не публичный адрес TMDB.
  if (first === 100 && second >= 64 && second <= 127) return false;
  if (first === 192 && second === 0 && octets[2] === 2) return false;
  if (first === 198 && (second === 18 || second === 19)) return false;
  if (first === 198 && second === 51 && octets[2] === 100) return false;
  if (first === 203 && second === 0 && octets[2] === 113) return false;
  if (first >= 224) return false;
  return true;
}

function parseDohAnswer(data) {
  const answers = Array.isArray(data?.Answer) ? data.Answer : [];
  const ips = [];
  const ttls = [];
  for (const answer of answers) {
    if (answer?.type !== 1) continue;
    const ip = String(answer.data || '').trim();
    if (!isUsableIpv4(ip) || ips.includes(ip)) continue;
    ips.push(ip);
    if (Number.isFinite(Number(answer.TTL))) ttls.push(Number(answer.TTL));
  }
  const ttlSec = ttls.length ? Math.min(...ttls) : 300;
  return { ips, ttlSec };
}

function fixedLookup(address) {
  return (_hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (options?.all) {
      callback(null, [{ address, family: 4 }]);
    } else {
      callback(null, address, 4);
    }
  };
}

function requestOnce(url, { headers = {}, lookup, timeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }

    const parsed = new URL(url);
    const requestHeaders = {
      ...headers,
      'accept-encoding': 'identity'
    };

    let settled = false;
    let timer = null;
    let onAbort = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
    };

    const req = https.request({
      protocol: 'https:',
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: requestHeaders,
      lookup: lookup || undefined,
      servername: parsed.hostname
    }, response => {
      const chunks = [];
      let size = 0;

      response.on('data', chunk => {
        size += chunk.length;
        if (size > RESPONSE_MAX_BYTES) {
          const error = new Error('Response too large');
          error.code = 'ETOO_LARGE';
          req.destroy(error);
          return;
        }
        chunks.push(chunk);
      });

      response.on('end', () => {
        finish(null, {
          status: response.statusCode || 0,
          statusText: response.statusMessage || '',
          rawHeaders: response.headers,
          body: Buffer.concat(chunks)
        });
      });

      response.on('error', error => finish(error));
    });

    timer = setTimeout(() => {
      const error = new Error('Request timeout');
      error.code = 'ETIMEDOUT';
      req.destroy(error);
    }, timeoutMs);

    onAbort = () => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      req.destroy(error);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.on('error', error => finish(error));
    req.end();
  });
}

async function resolveViaDoh(hostname, { signal } = {}) {
  const now = Date.now();
  const cached = resolveCache.get(hostname);
  if (cached && cached.expiresAt > now) return cached.ips;

  let lastError = null;
  for (const provider of DOH_PROVIDERS) {
    if (signal?.aborted) {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    }

    try {
      const query = new URLSearchParams({ name: hostname, type: 'A' });
      const raw = await requestOnce(
        `${provider.url}?${query.toString()}`,
        {
          headers: { accept: 'application/dns-json' },
          timeoutMs: DOH_TIMEOUT_MS,
          signal
        }
      );

      if (raw.status !== 200) {
        throw new Error(`DoH ${provider.name} HTTP ${raw.status}`);
      }

      const data = JSON.parse(raw.body.toString('utf8'));
      const { ips, ttlSec } = parseDohAnswer(data);
      if (ips.length === 0) {
        throw new Error(`DoH ${provider.name} не вернул публичные A-записи для ${hostname}`);
      }

      const ttlMs = Math.min(
        RESOLVE_MAX_TTL_MS,
        Math.max(RESOLVE_MIN_TTL_MS, ttlSec * 1000)
      );
      resolveCache.set(hostname, { ips, expiresAt: now + ttlMs });
      return ips;
    } catch (error) {
      lastError = error;
      if (signal?.aborted || error?.name === 'AbortError') throw error;
    }
  }

  throw lastError || new Error(`Не удалось разрешить ${hostname} через DoH`);
}

function toResponse(raw) {
  const headerMap = new Map();
  for (const [key, value] of Object.entries(raw.rawHeaders || {})) {
    headerMap.set(
      key.toLowerCase(),
      Array.isArray(value) ? value.join(', ') : String(value ?? '')
    );
  }

  return {
    ok: raw.status >= 200 && raw.status < 300,
    status: raw.status,
    statusText: raw.statusText,
    headers: {
      get(name) {
        return headerMap.get(String(name).toLowerCase()) ?? null;
      }
    },
    text: async () => raw.body.toString('utf8'),
    json: async () => JSON.parse(raw.body.toString('utf8')),
    arrayBuffer: async () => (
      raw.body.buffer.slice(raw.body.byteOffset, raw.body.byteOffset + raw.body.byteLength)
    )
  };
}

async function fetchViaDoh(url, {
  headers = {},
  timeoutMs = 8000,
  signal
} = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new Error('DoH fetch поддерживает только https');
  }

  const ips = net.isIP(parsed.hostname)
    ? [parsed.hostname]
    : await resolveViaDoh(parsed.hostname, { signal });

  let lastError = null;
  for (const ip of ips) {
    try {
      const raw = await requestOnce(url, {
        headers,
        lookup: fixedLookup(ip),
        timeoutMs,
        signal
      });
      return toResponse(raw);
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
    }
  }

  throw lastError || new Error(`Не удалось подключиться к ${parsed.hostname}`);
}

function clearDohCache() {
  resolveCache.clear();
}

module.exports = {
  fetchViaDoh,
  resolveViaDoh,
  clearDohCache,
  parseDohAnswer,
  isUsableIpv4,
  DOH_PROVIDERS
};

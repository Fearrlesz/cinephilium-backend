// Сборка данных фильма из TMDB для POST /api/films/import.
//
// Роут не должен знать ни адреса TMDB, ни формы ответа: здесь фильм
// запрашивается двумя языками и превращается в поля модели Film. Наружу
// уходят только те значения, которые TMDB реально отдал. Пустой overview,
// отсутствующий release_date или пустой список видео не должны затирать
// уже сохранённые данные — это проверяет роут перед $set.

const { AppError, NotFoundError } = require('../../utils/errors');
const { fetchViaDoh } = require('../../utils/dohFetch');

const TMDB_API_BASE = 'https://api.themoviedb.org/3';
const DESCRIPTION_MAX = 1000;
// DECISION: 8 с, а не 5. Импорт делает один запрос с
// append_to_response=credits,videos,images,release_dates: на холодном ответе
// TMDb это 1-3 с, на images ближе к границе 5 с. Таймаут ниже 8 с давал бы
// ложные 502 на живом сервисе. api/tmdb-image.js держит 10 с по той же причине.
const TMDB_TIMEOUT_MS = 8000;
// DECISION: импорт списка делает десятки запросов к TMDB подряд. 429 и 5xx —
// временные ответы, и падать на них значит терять часть CSV. Три попытки с
// экспоненциальной паузой (и Retry-After, если TMDB его прислал) переживают
// короткий rate limit, не превращаясь в минуты ожидания.
const TMDB_MAX_ATTEMPTS = 3;
const TMDB_RETRY_BASE_MS = 500;
const TMDB_RETRY_MAX_MS = 5000;

let dohFallbackLogged = false;
let relayFallbackLogged = false;

// Релей живёт в Vercel-функции фронтенда (api/tmdb-relay.js): оттуда TMDB
// доступен напрямую, в отличие от Layero в РФ. Явный TMDB_RELAY_URL важнее;
// если он не задан — берём <origin CLIENT_URL>/api/tmdb-relay для https-фронта.
// Это избавляет от обязательного ручного добавления переменной в панель хостинга.
function resolveRelayBaseUrl() {
  const explicit = text(process.env.TMDB_RELAY_URL);
  if (explicit) {
    try {
      const url = new URL(explicit);
      return url.protocol === 'https:' || url.protocol === 'http:' ? explicit : '';
    } catch {
      return '';
    }
  }

  const clientUrl = text(process.env.CLIENT_URL);
  if (!clientUrl) return '';
  try {
    const url = new URL(clientUrl);
    if (url.protocol !== 'https:') return '';
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1') {
      return '';
    }
    return `${url.origin}/api/tmdb-relay`;
  } catch {
    return '';
  }
}

function buildRelayUrl(relayBase, targetUrl) {
  const base = text(relayBase);
  if (!base) return '';
  const target = new URL(String(targetUrl));
  const relay = new URL(base);
  const path = target.pathname.replace(/^\/3(?=\/)/, '');
  relay.searchParams.set('p', `${path}${target.search}`);
  return relay.toString();
}

function canFallbackToDoh(error, signal) {
  if (process.env.NODE_ENV === 'test') return false;
  if (!error || error.name === 'AbortError' || signal?.aborted) return false;
  const cause = error.cause || error;
  const code = cause.code || error.code;
  if ([
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT'
  ].includes(code)) {
    return true;
  }
  return /fetch failed/i.test(String(error.message || ''));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function retryDelayMs(response, attempt) {
  const header = response?.headers?.get?.('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) {
      return Math.min(Math.max(0, seconds * 1000), TMDB_RETRY_MAX_MS);
    }
    const date = Date.parse(header);
    if (Number.isFinite(date)) {
      return Math.min(Math.max(0, date - Date.now()), TMDB_RETRY_MAX_MS);
    }
  }
  return Math.min(TMDB_RETRY_BASE_MS * 2 ** attempt, TMDB_RETRY_MAX_MS);
}

function shouldRetryTmdb(status) {
  return status === 429 || status >= 500;
}

// TMDB принимает два несовместимых способа аутентификации:
//   • v4 Read Access Token (JWT, начинается с "eyJ") — только заголовок
//     Authorization: Bearer;
//   • v3 API key (32 символа) — только query-параметр api_key.
//
// DECISION: способ выбираем по тому, какая переменная задана, а не по форме
// значения: TMDB_READ_TOKEN по контракту всегда v4, TMDB_API_KEY — v3. Если
// задан только TMDB_API_KEY (типичный Render), поиск и импорт работают через
// api_key; если есть v4-токен, ключ не попадает в URL.
function tmdbAuth() {
  const readToken = text(process.env.TMDB_READ_TOKEN);
  if (readToken) return { mode: 'bearer', value: readToken };

  const apiKey = text(process.env.TMDB_API_KEY);
  if (apiKey) return { mode: 'api_key', value: apiKey };

  return { mode: 'none', value: '' };
}

/**
 * Общий запрос к TMDB.
 *
 * optional=true означает «не роняй импорт»: сетевые ошибки, не-2xx ответы
 * и невалидный JSON превращаются в пустой объект. Это нужно для английской
 * версии в fetchFilm — её 404/429 не должны ломать импорт, если русская
 * версия уже получена.
 */
async function tmdbGet(path, {
  language,
  appendToResponse,
  includeImageLanguage,
  optional = false
} = {}) {
  const auth = tmdbAuth();
  if (auth.mode === 'none') {
    console.error('❌ TMDB: не задан ни TMDB_READ_TOKEN (v4), ни TMDB_API_KEY (v3)');
    throw new AppError('TMDB_UNAVAILABLE', 'Сервис TMDB не настроен', 503);
  }

  const url = new URL(`${TMDB_API_BASE}${path}`);
  if (language) url.searchParams.set('language', language);
  if (appendToResponse) url.searchParams.set('append_to_response', appendToResponse);
  // DECISION: language=ru-RU заставляет TMDB фильтровать images по языку и
  // отдавать почти пустую галерею. include_image_language расширяет выборку
  // до русских, английских и «нейтральных» кадров. Параметр имеет смысл
  // только рядом с append_to_response=...images, поэтому английский
  // fallback-запрос его не передаёт.
  if (includeImageLanguage) {
    url.searchParams.set('include_image_language', includeImageLanguage);
  }

  const headers = { accept: 'application/json' };
  let mode = auth.mode;
  if (mode === 'bearer') {
    headers.Authorization = `Bearer ${auth.value}`;
  } else {
    url.searchParams.set('api_key', auth.value);
  }

  // Таймаут, чтобы запросы не зависали на Render. В РФ DNS отдаёт
  // api.themoviedb.org как 127.0.0.1, поэтому при сетевой ошибке обычного
  // fetch пробуем релей на Vercel (api/tmdb-relay), а если он не настроен
  // или недоступен — DoH-резолв и подключение по IP (см. dohFetch).
  const fetchViaFallback = async (targetUrl, requestHeaders, signal) => {
    let relayResponse = null;
    const relayUrl = buildRelayUrl(resolveRelayBaseUrl(), targetUrl);
    if (relayUrl) {
      try {
        const response = await fetch(relayUrl, { headers: requestHeaders, signal });
        const contentType = response?.headers?.get?.('content-type') || '';
        const jsonResponse = !contentType || /json/i.test(contentType);
        if (jsonResponse && response.status < 500) {
          if (!relayFallbackLogged) {
            relayFallbackLogged = true;
            console.warn('⚠️ TMDB: прямой fetch не прошёл, использую релей Vercel');
          }
          return response;
        }
        if (jsonResponse) {
          // 5xx самого релея/апстрима: оставляем ответ как запасной вариант,
          // но сначала пробуем DoH — прямой IP может ответить быстрее.
          relayResponse = response;
          console.warn(
            `⚠️ TMDB relay ответил ${response.status}, переключаюсь на DNS-over-HTTPS`
          );
        } else {
          console.warn(
            `⚠️ TMDB relay вернул не JSON (${contentType}), переключаюсь на DNS-over-HTTPS`
          );
        }
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        console.warn(
          `⚠️ TMDB relay недоступен (${error?.code || error?.message}), переключаюсь на DNS-over-HTTPS`
        );
      }
    }

    if (!dohFallbackLogged) {
      dohFallbackLogged = true;
      console.warn('⚠️ TMDB: прямой fetch не прошёл, использую DNS-over-HTTPS');
    }
    try {
      return await fetchViaDoh(targetUrl.toString(), {
        headers: requestHeaders,
        timeoutMs: TMDB_TIMEOUT_MS,
        signal
      });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      if (relayResponse) return relayResponse;
      throw error;
    }
  };

  const fetchTmdb = async (targetUrl, requestHeaders) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TMDB_TIMEOUT_MS);
    try {
      try {
        return await fetch(targetUrl, { headers: requestHeaders, signal: controller.signal });
      } catch (error) {
        if (!canFallbackToDoh(error, controller.signal)) throw error;
        return await fetchViaFallback(targetUrl, requestHeaders, controller.signal);
      }
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const fetchWithRetry = async (targetUrl, requestHeaders) => {
    let attempt = 0;
    while (true) {
      const response = await fetchTmdb(targetUrl, requestHeaders);
      if (!shouldRetryTmdb(response.status) || attempt >= TMDB_MAX_ATTEMPTS - 1) {
        return response;
      }
      const delay = retryDelayMs(response, attempt);
      console.warn(
        `⚠️ TMDB ${response.status}: повтор через ${delay} мс ` +
        `(попытка ${attempt + 2}/${TMDB_MAX_ATTEMPTS}) | Path: ${path}`
      );
      await sleep(delay);
      attempt += 1;
    }
  };

  let response;
  try {
    response = await fetchWithRetry(url, headers);
  } catch (error) {
    // Настоящая ошибка сети: таймаут, DNS, отказ соединения.
    console.error(`❌ TMDB NETWORK ERROR: ${error.message} | Path: ${path}`);
    if (optional) return {};
    throw new AppError(
      'TMDB_UNAVAILABLE',
      'Сервис TMDB временно недоступен (сетевая ошибка)',
      502
    );
  }

  // DECISION: v4-токен могли отозвать или положить в переменную v3-ключ.
  // Один раз пробуем TMDB_API_KEY, чтобы поиск не падал из-за одной устаревшей
  // переменной. Это аварийный путь: ключ попадает в URL, поэтому в лог пишем
  // предупреждение без самого ключа.
  if (response.status === 401 && mode === 'bearer') {
    const fallbackKey = text(process.env.TMDB_API_KEY);
    if (fallbackKey && fallbackKey !== auth.value) {
      console.warn('⚠️ TMDB отклонил TMDB_READ_TOKEN (401), повторяю с TMDB_API_KEY');
      mode = 'api_key';
      url.searchParams.set('api_key', fallbackKey);
      try {
        // Новый объект заголовков: не мутируем тот, что уже ушёл в первый fetch.
        response = await fetchWithRetry(url, { accept: 'application/json' });
      } catch (error) {
        console.error(`❌ TMDB NETWORK ERROR: ${error.message} | Path: ${path}`);
        if (optional) return {};
        throw new AppError(
          'TMDB_UNAVAILABLE',
          'Сервис TMDB временно недоступен (сетевая ошибка)',
          502
        );
      }
    }
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      console.error(
        `❌ TMDB ${response.status}: ключ отклонён (режим ${mode}). ` +
        'Проверьте TMDB_READ_TOKEN (v4) или TMDB_API_KEY (v3).'
      );
    }
    if (optional) return {};
    if (response.status === 404) throw new NotFoundError('Фильм не найден в TMDB');

    // Пытаемся прочитать тело ошибки: TMDB часто пишет там точную причину
    // ("Invalid API key", "Rate limit exceeded" и т.п.).
    let errorBody = 'Не удалось прочитать тело ответа';
    try {
      const errorData = await response.json();
      errorBody = JSON.stringify(errorData);
    } catch {
      errorBody = response.statusText;
    }

    console.error(
      `❌ TMDB HTTP ERROR: Status ${response.status} | Path: ${path} | Body: ${errorBody}`
    );

    // Подсказки для самых частых проблем.
    if (response.status === 401 || response.status === 403) {
      console.error(
        `❌ TMDB ${response.status}: ключ отклонён (режим ${mode}). ` +
        'Проверьте TMDB_READ_TOKEN (v4) или TMDB_API_KEY (v3).'
      );
    } else if (response.status === 429) {
      console.error('⚠️ ПРЕВЫШЕН ЛИМИТ ЗАПРОСОВ (Rate Limit). Проверь настройки tmdbLimiter.');
    }

    throw new AppError(
      'TMDB_UNAVAILABLE',
      `Сервис TMDB вернул ошибку ${response.status}`,
      502
    );
  }

  try {
    return await response.json();
  } catch (error) {
    console.error(`❌ TMDB JSON PARSE ERROR: ${error.message} | Path: ${path}`);
    if (optional) return {};
    throw new AppError(
      'TMDB_UNAVAILABLE',
      'Сервис TMDB временно недоступен (ошибка парсинга)',
      502
    );
  }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function firstText(...values) {
  for (const value of values) {
    const candidate = text(value);
    if (candidate) return candidate;
  }
  return '';
}

// DECISION: год берём из первых четырёх цифр release_date, а не через
// new Date(): неполная или невалидная дата не должна превращаться в 1970
// и затирать настоящий год. Пустая дата даёт null — роут не запишет её.
function yearFromReleaseDate(value) {
  const match = text(value).match(/^(\d{4})/);
  if (!match) return null;
  const year = Number(match[1]);
  return year > 0 ? year : null;
}

function names(list) {
  if (!Array.isArray(list)) return [];
  return list.map(item => text(item?.name)).filter(Boolean);
}

// ───────────────────────── B-FILM/2: credits / studios / media ─────────────
//
// Форма ответа TMDB известна только здесь, поэтому и маппинг живёт здесь.
// credits/studios/media в Film — денормализованный снимок на момент импорта
// (DECISION B-FILM/1-no-lookup в Film.js): имя и profilePath кладём рядом, а
// personId/studioId не заполняем — резолв ссылок на справочник Person/Studio
// это P8, сервис не ходит в базу и не должен.
// DECISION: release_dates запрашиваем заранее, хотя пока не маппим — поля
// сертификата в схеме Film нет (B-FILM/сертификаты). Это осознанная плата:
// вложением он добавляет к ответу единицы килобайт, но второй раунд правок
// «добавить в append_to_response» стоил бы холодного прогона всех импортов.
// Не удалять как «неиспользуемый параметр»: без него не станет дешевле, зато
// появится лишняя правка в самом дорогом запросе проекта.
const APPEND_TO_RESPONSE = 'credits,videos,images,release_dates';
// DECISION: 30 актёров — предел карточки актёров. TMDB отдаёт 50-150 человек,
// остальные не помещаются в UI и зря весят в каждом документе.
const CAST_LIMIT = 30;
// Совпадает со setter'ом media.backdrops в Film.js (MEDIA_BACKDROPS_LIMIT):
// режем на записи, а не на чтении, чтобы лишние кадры не занимали место.
const BACKDROPS_LIMIT = 10;
// DECISION: только ключевые роли. TMDB отдаёт весь съёмочный состав
// (осветители, ассистенты, водители), а странице фильма нужны режиссёр,
// сценарист, продюсер и композитор — остальное шум в документе и в ответе.
const CREW_JOBS = new Set(['Director', 'Writer', 'Producer', 'Original Music Composer']);

function tmdbIdOf(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function positiveIntOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

// DECISION: метрики TMDB — необязательные сигналы: у фильма без голосов
// vote_average = 0, а popularity иногда отсутствует в ответе. 0/пустое значит
// «нет данных», а не валидное значение, поэтому buildEnrichment (hasValue) не
// затрёт ими уже сохранённые метрики. Дробный vote_average не округляем.
function positiveNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

// fallback на en: метрики одинаковы для обоих языков, но если ru-ответ пришёл
// частичным, берём значение из английского, а при отсутствии обоих — 0.
function tmdbMetricsFrom(ru, en) {
  return {
    tmdbPopularity: positiveNumberOrNull(ru?.popularity) ?? positiveNumberOrNull(en?.popularity) ?? 0,
    tmdbVoteAverage: positiveNumberOrNull(ru?.vote_average) ?? positiveNumberOrNull(en?.vote_average) ?? 0,
    tmdbVoteCount: positiveNumberOrNull(ru?.vote_count) ?? positiveNumberOrNull(en?.vote_count) ?? 0
  };
}

// DECISION: release_date проверяем по форме, а не через new Date() вслепую:
// «1999» или мусор не должны превращаться в 1 января и затирать дату релиза.
function releaseDateFrom(value) {
  const raw = text(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

// id персоны — единственное, что связывает credit со справочником Person, но
// в частичных ответах его может не быть. Имя без id всё ещё показывается на
// странице, поэтому обязательным остаётся только оно.
function castFrom(credits) {
  if (!Array.isArray(credits?.cast)) return [];

  return credits.cast
    .map((person, index) => {
      const name = text(person?.name);
      if (!name) return null;

      const credit = {
        name,
        originalName: text(person?.original_name),
        character: text(person?.character),
        order: Number.isInteger(person?.order) ? person.order : index,
        profilePath: text(person?.profile_path),
        creditType: 'cast'
      };
      const tmdbPersonId = tmdbIdOf(person?.id);
      if (tmdbPersonId) credit.tmdbPersonId = tmdbPersonId;
      return credit;
    })
    .filter(Boolean)
    .sort((left, right) => left.order - right.order)
    .slice(0, CAST_LIMIT);
}

function crewFrom(credits) {
  if (!Array.isArray(credits?.crew)) return [];

  return credits.crew
    .map(person => {
      const name = text(person?.name);
      const job = text(person?.job);
      if (!name || !CREW_JOBS.has(job)) return null;

      const credit = {
        name,
        originalName: text(person?.original_name),
        job,
        department: text(person?.department),
        profilePath: text(person?.profile_path),
        creditType: 'crew'
      };
      const tmdbPersonId = tmdbIdOf(person?.id);
      if (tmdbPersonId) credit.tmdbPersonId = tmdbPersonId;
      return credit;
    })
    .filter(Boolean);
}

function studiosFrom(productionCompanies) {
  if (!Array.isArray(productionCompanies)) return [];

  return productionCompanies
    .map(company => {
      const name = text(company?.name);
      if (!name) return null;

      const studio = {
        name,
        logoPath: text(company?.logo_path),
        country: text(company?.origin_country)
      };
      const tmdbId = tmdbIdOf(company?.id);
      if (tmdbId) studio.tmdbId = tmdbId;
      return studio;
    })
    .filter(Boolean);
}

function backdropsFrom(images) {
  if (!Array.isArray(images?.backdrops)) return [];

  return images.backdrops
    .map(image => {
      const filePath = text(image?.file_path);
      if (!filePath) return null;
      return {
        filePath,
        width: positiveIntOrNull(image?.width),
        height: positiveIntOrNull(image?.height),
        lang: text(image?.iso_639_1)
      };
    })
    .filter(Boolean)
    .slice(0, BACKDROPS_LIMIT);
}

// DECISION: плейсхолдера «Неизвестен» больше нет. Он не является данными и
// при повторном импорте затирал бы настоящего режиссёра, если TMDB временно
// не отдал credits. Нет значения — поле не попадает в $set.
//
// director — легаси-строка для старого фронта, но берём её из того же
// crew-массива, что уходит в credits: иначе строка и массив разъедутся,
// как только поменяется фильтр ролей.
function directorFrom(crew) {
  const director = crew.find(person => person.job === 'Director');
  return director ? director.name : '';
}

// actors — легаси-поле фронта: пять имён для карточки. Источник тот же cast,
// что и credits, поэтому оба представления всегда согласованы.
function actorsFrom(cast) {
  return cast.slice(0, 5).map(person => person.name).filter(Boolean);
}

function trailerFrom(videos) {
  if (!Array.isArray(videos?.results)) return '';
  const trailer = videos.results.find(video => video?.type === 'Trailer' && text(video?.key));
  return trailer ? `https://www.youtube.com/embed/${text(trailer.key)}` : '';
}

/**
 * Запрашивает фильм в TMDB двумя языками и маппит ответ в поля Film.
 *
 * Русская версия — основная (название, постер, описание, жанры, credits,
 * videos), английская — запасная для title/poster_path/overview/genres.
 * Возвращает пустые строки/массивы для отсутствующих значений; решение,
 * что из этого записывать, принимает buildEnrichment().
 */
async function fetchFilm(tmdbId) {
  const id = Number(tmdbId);
  const path = `/movie/${encodeURIComponent(id)}`;

  // DECISION: английская версия — только источник запасных значений. Её 404
  // или 429 не должны ронять импорт, если русская версия уже получена,
  // поэтому для неё optional=true.
  const [ru, en] = await Promise.all([
    tmdbGet(path, {
      language: 'ru-RU',
      appendToResponse: APPEND_TO_RESPONSE,
      includeImageLanguage: 'ru,en,null'
    }),
    tmdbGet(path, { language: 'en-US', optional: true })
  ]);

  // DECISION: без названия документ не пройдёт валидацию Film (title
  // required), поэтому это тот же 404, что и отсутствие фильма в TMDB.
  const title = firstText(ru.title, en.title);
  if (!title) throw new NotFoundError('Фильм не найден в TMDB');

  const genres = names(ru.genres);
  const posterPath = firstText(ru.poster_path, en.poster_path);
  const description = firstText(ru.overview, en.overview);

  const cast = castFrom(ru.credits);
  const crew = crewFrom(ru.credits);

  return {
    tmdbId: Number(ru.id) || id,
    title,
    year: yearFromReleaseDate(ru.release_date) ?? yearFromReleaseDate(en.release_date),
    posterPath,
    description: description.slice(0, DESCRIPTION_MAX),
    genres: genres.length > 0 ? genres : names(en.genres),
    director: directorFrom(crew),
    actors: actorsFrom(cast),
    trailer: trailerFrom(ru.videos),
    // B-FILM/2: страница фильма. Пустые значения остаются null/'' — решение,
    // что из этого писать в $set, принимает buildEnrichment().
    runtime: positiveIntOrNull(ru.runtime) ?? positiveIntOrNull(en.runtime),
    originalTitle: firstText(ru.original_title, en.original_title),
    originalLanguage: firstText(ru.original_language, en.original_language),
    tagline: firstText(ru.tagline, en.tagline),
    releaseDate: releaseDateFrom(ru.release_date) ?? releaseDateFrom(en.release_date),
    credits: [...cast, ...crew],
    studios: studiosFrom(ru.production_companies),
    // release_dates в ответе не используется: поля сертификата в Film ещё нет,
    // поэтому запрос идёт «про запас», вторым раундом его добавлять не придётся.
    media: { backdrops: backdropsFrom(ru.images) },
    ...tmdbMetricsFrom(ru, en)
  };
}

// Один дешёвый запрос метрик для backfill-tmdb-metrics: без append_to_response,
// только language=ru-RU. Старый каталог получает popularity/vote для сортировки
// пула, не оплачивая credits/videos/images повторно.
async function fetchFilmMetrics(tmdbId) {
  const id = Number(tmdbId);
  const ru = await tmdbGet(`/movie/${encodeURIComponent(id)}`, { language: 'ru-RU' });
  return tmdbMetricsFrom(ru);
}

// Справочник жанров для массового lite-импорта: discover-выдача отдаёт только
// genre_ids, а карточке Film нужны названия жанров. Один запрос на запуск.
async function fetchGenreMap(language = 'ru-RU') {
  const data = await tmdbGet('/genre/movie/list', { language });
  const map = {};
  if (Array.isArray(data?.genres)) {
    for (const genre of data.genres) {
      const id = Number(genre?.id);
      const name = text(genre?.name);
      if (Number.isInteger(id) && id > 0 && name) map[id] = name;
    }
  }
  return map;
}

// Маппит один элемент discover-выдачи в lite-полезную нагрузку Film.
// Полноценные credits/studios/media здесь не запрашиваются: lite-карточке они
// не нужны, а массовый импорт не должен тянуть полный ответ TMDB на каждый фильм.
function mapCatalogLiteItem(item, genreMap = {}) {
  const tmdbId = tmdbIdOf(item?.id);
  if (!tmdbId) return null;
  if (item?.adult === true || item?.video === true) return null;

  const title = firstText(item?.title, item?.original_title);
  if (!title) return null;

  const genres = [];
  const seenGenres = new Set();
  if (Array.isArray(item?.genre_ids)) {
    for (const rawId of item.genre_ids) {
      const id = Number(rawId);
      const name = genreMap[id] || genreMap[String(rawId)];
      if (!name || seenGenres.has(name)) continue;
      seenGenres.add(name);
      genres.push(name);
    }
  }

  return {
    tmdbId,
    title,
    year: yearFromReleaseDate(item?.release_date),
    posterPath: text(item?.poster_path),
    description: text(item?.overview).slice(0, DESCRIPTION_MAX),
    genres,
    director: '',
    actors: [],
    trailer: '',
    runtime: null,
    originalTitle: text(item?.original_title),
    originalLanguage: text(item?.original_language),
    tagline: '',
    releaseDate: releaseDateFrom(item?.release_date),
    credits: [],
    studios: [],
    media: { backdrops: [] },
    ...tmdbMetricsFrom(item, null)
  };
}

// Одна страница discover-выдачи TMDB (20 фильмов) для порционного пополнения
// каталога. Сортировка по популярности и минимальный порог голосов отсекают
// случайный шум; существующие фильмы обрабатываются вызывающей стороной.
async function fetchDiscoverCatalogPage({
  page = 1,
  language = 'ru-RU',
  minVoteCount = 20,
  genreMap = {}
} = {}) {
  const currentPage = Math.max(1, Math.floor(Number(page) || 1));
  const params = new URLSearchParams({
    sort_by: 'popularity.desc',
    include_adult: 'false',
    include_video: 'false',
    page: String(currentPage)
  });
  const minVotes = Math.max(0, Math.floor(Number(minVoteCount) || 0));
  if (minVotes > 0) params.set('vote_count.gte', String(minVotes));

  const data = await tmdbGet(`/discover/movie?${params.toString()}`, { language });
  const results = Array.isArray(data?.results) ? data.results : [];

  return {
    page: Math.max(1, Number(data?.page) || currentPage),
    totalPages: Math.max(0, Number(data?.total_pages) || 0),
    totalResults: Math.max(0, Number(data?.total_results) || 0),
    items: results
      .map(item => mapCatalogLiteItem(item, genreMap))
      .filter(Boolean)
  };
}

const SEARCH_RESULT_LIMIT = 20;

/**
 * Поиск фильмов в TMDB для GET /api/tmdb/search.
 *
 * DECISION: наружу отдаём не сырой ответ TMDB, а проекцию из пяти полей.
 * page/total_results/adult/genre_ids/vote_average и прочие служебные поля
 * клиенту не нужны и только расширяют контракт, который потом придётся
 * поддерживать. Лимит 20 — размер выдачи на страницу поиска; TMDB по умолчанию
 * отдаёт 20, но полагаться на это нельзя.
 */
async function searchFilms(query) {
  const data = await tmdbGet(
    `/search/movie?query=${encodeURIComponent(query)}`,
    { language: 'ru-RU' }
  );

  const list = Array.isArray(data?.results) ? data.results.slice(0, SEARCH_RESULT_LIMIT) : [];

  return list
    .map(item => {
      const tmdbId = Number(item?.id);
      return {
        tmdbId,
        title: text(item?.title),
        year: yearFromReleaseDate(item?.release_date),
        posterPath: text(item?.poster_path),
        overview: text(item?.overview)
      };
    })
    .filter(item => Number.isInteger(item.tmdbId) && item.tmdbId > 0 && item.title);
}

function normalizeTitle(value) {
  return text(value).toLowerCase().replace(/\s+/g, ' ');
}

function mapSearchResult(item) {
  const tmdbId = Number(item?.id);
  return {
    tmdbId,
    title: firstText(item?.title, item?.original_title),
    year: yearFromReleaseDate(item?.release_date),
    posterPath: text(item?.poster_path)
  };
}

/**
 * Выбор лучшего результата поиска для импорта списка.
 *
 * DECISION: одного «первого результата» мало: по названию «Дюна» TMDB отдаёт
 * и 1984, и 2021. Если год в CSV есть, он важнее порядка выдачи; точное
 * совпадение названия — важнее года. Полное отсутствие совпадений по названию
 * всё равно возвращает первый результат: строка не должна молча пропасть,
 * а решение «создать или нет» принимает пользователь в превью.
 */
function pickBestSearchResult(results, title, year) {
  const candidates = (Array.isArray(results) ? results : [])
    .map(mapSearchResult)
    .filter(item => Number.isInteger(item.tmdbId) && item.tmdbId > 0 && item.title);

  if (candidates.length === 0) return null;

  const wantedTitle = normalizeTitle(title);
  const wantedYear = Number(year) || null;
  const titleMatches = candidate => wantedTitle && normalizeTitle(candidate.title) === wantedTitle;

  return candidates.find(item => titleMatches(item) && (!wantedYear || item.year === wantedYear))
    || (wantedYear ? candidates.find(item => titleMatches(item)) : null)
    || (wantedYear ? candidates.find(item => item.year === wantedYear) : null)
    || candidates.find(titleMatches)
    || candidates[0];
}

/** TMDB /search/movie с названием и годом — шаг 3 импорта списка. */
async function searchMovie(title, year) {
  const query = text(title);
  if (!query) return null;

  const params = new URLSearchParams({ query });
  if (year) params.set('year', String(year));

  const data = await tmdbGet(`/search/movie?${params.toString()}`, { language: 'ru-RU' });
  return pickBestSearchResult(data?.results, query, year);
}

/** TMDB /find по IMDb id — шаг 2 импорта списка. */
async function findMovieByImdb(imdbId) {
  const id = text(imdbId);
  if (!id) return null;

  const data = await tmdbGet(
    `/find/${encodeURIComponent(id)}?external_source=imdb_id`,
    { language: 'ru-RU' }
  );
  const results = Array.isArray(data?.movie_results) ? data.movie_results : [];
  if (results.length === 0) return null;

  const movie = mapSearchResult(results[0]);
  return Number.isInteger(movie.tmdbId) && movie.tmdbId > 0 ? movie : null;
}

// Поля, которые разрешено обогащать у уже существующего фильма.
const ENRICHABLE_FIELDS = [
  'title',
  'year',
  'posterPath',
  'genres',
  'director',
  'actors',
  'trailer',
  'description',
  // B-FILM/2: страница фильма обогащается тем же $set, что и легаси-поля.
  // Пустой ответ TMDB не должен затирать уже сохранённые credits/studios/media —
  // это отсекает hasValue() ниже.
  'runtime',
  'originalTitle',
  'originalLanguage',
  'tagline',
  'releaseDate',
  'credits',
  'studios',
  'media',
  // Метрики TMDB: пишутся тем же $set, что и остальные поля. detailLevel сюда
  // намеренно не входит — его уровень зависит от того, что реально записалось,
  // и выставляется отдельно через detailFieldsFor().
  'tmdbPopularity',
  'tmdbVoteAverage',
  'tmdbVoteCount'
];

// DECISION: пустое вложение — не данные. media с пустыми backdrops/videos не
// должно попадать в $set: иначе переимпорт без images затирал бы уже
// сохранённую галерею (media — подобъект, а $set заменяет его целиком).
function hasValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Date) return Number.isFinite(value.getTime());
  // year/runtime: 0 — «нет данных», а не валидное значение.
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  if (typeof value === 'object') return Object.values(value).some(item => hasValue(item));
  return true;
}

/**
 * Поля, которые пишутся только при создании документа.
 * DECISION: poster (легаси-ссылка), createdBy и createdAt не входят в
 * обогащение никогда — повторный импорт не должен менять автора, дату
 * создания и уже проставленный постер.
 */
function buildCreateFields(payload, userId) {
  return {
    tmdbId: payload.tmdbId,
    createdBy: userId,
    createdAt: new Date(),
    poster: ''
  };
}

/**
 * Только непустые значения: пустой overview/год/трейлер не затирает данные.
 *
 * manualFields — Film.manualFields: поля, исправленные вручную. Их переимпорт
 * не трогает вообще, даже если TMDB вернул непустое значение. hasValue()
 * закрывает только случай «TMDB не отдал данных», а не «человек поправил
 * название/жанры/описание и не хочет, чтобы следующий импорт это откатил».
 * Неизвестные и нестроковые элементы игнорируются: список приходит из БД и не
 * должен ронять импорт из-за мусора.
 */
function buildEnrichment(payload, manualFields = []) {
  const manual = new Set(
    Array.isArray(manualFields) ? manualFields.filter(field => typeof field === 'string') : []
  );

  const fields = {};
  for (const field of ENRICHABLE_FIELDS) {
    if (manual.has(field)) continue;
    if (hasValue(payload[field])) fields[field] = payload[field];
  }
  return fields;
}

// DECISION: уровень полноты считается по enrichment после buildEnrichment, а
// не по ответу TMDB и не по существующему документу: full — только если в этом
// импорте реально записывается непустой credits. Иначе lite; enrichedAt не
// трогаем у lite, чтобы не затирать дату прошлого полного обогащения.
// Функция чистая (не мутирует enrichment) и возвращает ровно те поля, которые
// роут/бэкфилл докидывают в $set.
function detailFieldsFor(enrichment, now = new Date()) {
  const credits = enrichment?.credits;
  if (Array.isArray(credits) && credits.length > 0) {
    return { detailLevel: 'full', enrichedAt: now };
  }
  return { detailLevel: 'lite' };
}

module.exports = {
  fetchFilm,
  fetchFilmMetrics,
  fetchGenreMap,
  fetchDiscoverCatalogPage,
  mapCatalogLiteItem,
  searchFilms,
  searchMovie,
  findMovieByImdb,
  buildCreateFields,
  buildEnrichment,
  detailFieldsFor,
  buildRelayUrl,
  resolveRelayBaseUrl,
  ENRICHABLE_FIELDS
};

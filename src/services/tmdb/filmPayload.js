// Сборка данных фильма из TMDB для POST /api/films/import.
//
// Роут не должен знать ни адреса TMDB, ни формы ответа: здесь фильм
// запрашивается двумя языками и превращается в поля модели Film. Наружу
// уходят только те значения, которые TMDB реально отдал. Пустой overview,
// отсутствующий release_date или пустой список видео не должны затирать
// уже сохранённые данные — это проверяет роут перед $set.

const { AppError, NotFoundError } = require('../../utils/errors');

const TMDB_API_BASE = 'https://api.themoviedb.org/3';
const DESCRIPTION_MAX = 1000;
// DECISION: 8 с, а не 5. Импорт делает один запрос с
// append_to_response=credits,videos,images,release_dates: на холодном ответе
// TMDb это 1-3 с, на images ближе к границе 5 с. Таймаут ниже 8 с давал бы
// ложные 502 на живом сервисе. api/tmdb-image.js держит 10 с по той же причине.
const TMDB_TIMEOUT_MS = 8000;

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
async function tmdbGet(path, { language, appendToResponse, optional = false } = {}) {
  const auth = tmdbAuth();
  if (auth.mode === 'none') {
    console.error('❌ TMDB: не задан ни TMDB_READ_TOKEN (v4), ни TMDB_API_KEY (v3)');
    throw new AppError('TMDB_UNAVAILABLE', 'Сервис TMDB не настроен', 503);
  }

  const url = new URL(`${TMDB_API_BASE}${path}`);
  if (language) url.searchParams.set('language', language);
  if (appendToResponse) url.searchParams.set('append_to_response', appendToResponse);

  const headers = { accept: 'application/json' };
  let mode = auth.mode;
  if (mode === 'bearer') {
    headers.Authorization = `Bearer ${auth.value}`;
  } else {
    url.searchParams.set('api_key', auth.value);
  }

  // Таймаут, чтобы запросы не зависали на Render.
  const fetchTmdb = async (targetUrl, requestHeaders) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TMDB_TIMEOUT_MS);
    try {
      return await fetch(targetUrl, { headers: requestHeaders, signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }
  };

  let response;
  try {
    response = await fetchTmdb(url, headers);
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
        response = await fetchTmdb(url, { accept: 'application/json' });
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

// DECISION: плейсхолдера «Неизвестен» больше нет. Он не является данными и
// при повторном импорте затирал бы настоящего режиссёра, если TMDB временно
// не отдал credits. Нет значения — поле не попадает в $set.
function directorFrom(credits) {
  const director = credits?.crew?.find(person => person?.job === 'Director');
  return text(director?.name);
}

function actorsFrom(credits) {
  if (!Array.isArray(credits?.cast)) return [];
  return credits.cast.slice(0, 5).map(person => text(person?.name)).filter(Boolean);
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
    tmdbGet(path, { language: 'ru-RU', appendToResponse: 'credits,videos' }),
    tmdbGet(path, { language: 'en-US', optional: true })
  ]);

  // DECISION: без названия документ не пройдёт валидацию Film (title
  // required), поэтому это тот же 404, что и отсутствие фильма в TMDB.
  const title = firstText(ru.title, en.title);
  if (!title) throw new NotFoundError('Фильм не найден в TMDB');

  const genres = names(ru.genres);
  const posterPath = firstText(ru.poster_path, en.poster_path);
  const description = firstText(ru.overview, en.overview);

  return {
    tmdbId: Number(ru.id) || id,
    title,
    year: yearFromReleaseDate(ru.release_date) ?? yearFromReleaseDate(en.release_date),
    posterPath,
    description: description.slice(0, DESCRIPTION_MAX),
    genres: genres.length > 0 ? genres : names(en.genres),
    director: directorFrom(ru.credits),
    actors: actorsFrom(ru.credits),
    trailer: trailerFrom(ru.videos)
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

// Поля, которые разрешено обогащать у уже существующего фильма.
const ENRICHABLE_FIELDS = [
  'title',
  'year',
  'posterPath',
  'genres',
  'director',
  'actors',
  'trailer',
  'description'
];

function hasValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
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

/** Только непустые значения: пустой overview/год/трейлер не затирает данные. */
function buildEnrichment(payload) {
  const fields = {};
  for (const field of ENRICHABLE_FIELDS) {
    if (hasValue(payload[field])) fields[field] = payload[field];
  }
  return fields;
}

module.exports = {
  fetchFilm,
  searchFilms,
  buildCreateFields,
  buildEnrichment,
  ENRICHABLE_FIELDS
};

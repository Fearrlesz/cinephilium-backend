// Любимые фильмы профиля: ровно 5 слотов.
//
// Храним отдельными документами Favorite (уникальные индексы userId+slot и
// userId+filmId). Перестановка — это тот же PUT со списком из 5 элементов:
// сначала удаляем старые слоты пользователя, затем вставляем новые. Без
// транзакций это единственный способ не поймать E11000 при swap двух фильмов.
const mongoose = require('mongoose');
const Favorite = require('../models/Favorite');
const Film = require('../models/Film');
const User = require('../models/User');
const { withPosterUrl } = require('./poster');
const { pickFields } = require('./filmFields');
const { AppError, ValidationError, UnauthorizedError, NotFoundError } = require('./errors');

const FAVORITE_SLOTS = 5;
const FAVORITE_FILM_SELECT = 'tmdbId title year poster posterPath posterColor genres likesCount';

function toFavoriteFilm(film, req) {
  if (!film) return null;
  return withPosterUrl(pickFields(film, 'card'), req);
}

function presentFavorites(userId, favorites, req) {
  const bySlot = new Map(favorites.map(favorite => [Number(favorite.slot), favorite]));
  const slots = [];

  for (let slot = 1; slot <= FAVORITE_SLOTS; slot += 1) {
    const favorite = bySlot.get(slot);
    const film = favorite?.filmId && typeof favorite.filmId === 'object' && favorite.filmId.title
      ? toFavoriteFilm(favorite.filmId, req)
      : null;
    slots.push({
      slot,
      film,
      filmId: film?._id || favorite?.filmId || null
    });
  }

  return { userId, slots };
}

async function loadFavorites(userId, req) {
  const favorites = await Favorite.find({ userId })
    .populate('filmId', FAVORITE_FILM_SELECT)
    .sort({ slot: 1 });
  return presentFavorites(userId, favorites, req);
}

/**
 * Валидирует тело PUT: ровно 5 элементов, каждый — null или ObjectId,
 * без повторов. Возвращает массив из 5 id/ null.
 */
function parseFavoriteSlots(body) {
  const slots = body?.slots;
  if (!Array.isArray(slots) || slots.length !== FAVORITE_SLOTS) {
    throw new ValidationError(`slots должен быть массивом ровно из ${FAVORITE_SLOTS} элементов`);
  }

  const seen = new Set();
  const parsed = [];

  for (let index = 0; index < FAVORITE_SLOTS; index += 1) {
    const value = slots[index];
    if (value === null || value === undefined || value === '') {
      parsed.push(null);
      continue;
    }
    if (!mongoose.Types.ObjectId.isValid(String(value))) {
      throw new ValidationError('Некорректный filmId в слоте');
    }
    const id = String(value);
    if (seen.has(id)) {
      throw new ValidationError('Один фильм не может занимать два слота');
    }
    seen.add(id);
    parsed.push(id);
  }

  return parsed;
}

async function saveFavorites(userId, slots) {
  const filmIds = [...new Set(slots.filter(Boolean))];
  if (filmIds.length) {
    const films = await Film.find({ _id: { $in: filmIds } }).select('_id').lean();
    const found = new Set(films.map(film => String(film._id)));
    const missing = filmIds.filter(id => !found.has(String(id)));
    if (missing.length) {
      throw new AppError('FILM_NOT_FOUND', 'Фильм не найден', 404, { missing });
    }
  }

  await Favorite.deleteMany({ userId });
  const docs = slots
    .map((filmId, index) => (filmId ? {
      userId,
      filmId,
      slot: index + 1,
      addedAt: new Date()
    } : null))
    .filter(Boolean);

  if (docs.length) {
    await Favorite.insertMany(docs);
  }
}

/**
 * Контекст GET/PUT /users/:id/favorites. `:id = me` требует авторизации.
 * viewer здесь — формат users.routes: { userId, isAdmin }.
 */
async function loadFavoritesContext(req, viewer) {
  const requested = String(req.params.id || '');
  if (requested === 'me' && !viewer?.userId) {
    throw new UnauthorizedError('Требуется авторизация');
  }

  const userId = requested === 'me' ? viewer.userId : requested;
  if (!mongoose.Types.ObjectId.isValid(String(userId))) {
    throw new ValidationError('Неверный ID');
  }

  const target = await User.findById(userId).select('privacy');
  if (!target) throw new NotFoundError('Пользователь не найден');

  return { target, userId: target._id };
}

module.exports = {
  FAVORITE_SLOTS,
  FAVORITE_FILM_SELECT,
  presentFavorites,
  loadFavorites,
  parseFavoriteSlots,
  saveFavorites,
  loadFavoritesContext
};

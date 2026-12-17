// Формы ответа списков. Ровно один слой, который решает, какие поля уходят
// наружу: документы List/ListItem в JSON не отдаются.
const { withPosterUrl, buildPosterUrl, posterPathFromUrl } = require('./poster');
const { pickFields } = require('./filmFields');
const { canEditList, canViewList, isListOwner } = require('./listAccess');

// Карточке списка нужен только постер и подпись, плюс первый широкий кадр:
// он становится фоном шапки страницы списка. Популярные поля совпадают с
// FILM_FIELDS.card; media читаем точечно, только вложенные кадры.
const LIST_FILM_SELECT = 'tmdbId title year poster posterPath posterColor genres likesCount media.backdrops.filePath media.backdrops.lang';
// Сколько первых постеров уходит в сводку списка для галереи карточки.
const LIST_PREVIEW_POSTERS = 4;

function userSummary(user) {
  if (!user) return null;
  const id = user._id || user.id;
  if (!id) return null;
  return {
    id,
    _id: id,
    nickname: user.nickname || '',
    avatar: user.avatar || ''
  };
}

// Первый кадр без языка обычно без надписей, поэтому он лучше подходит
// в фон. Если языковых меток нет, берём первый доступный.
function listFilmBackdrop(film, req) {
  const backdrops = Array.isArray(film?.media?.backdrops)
    ? film.media.backdrops.filter(item => item && item.filePath)
    : [];
  const backdrop = backdrops.find(item => !item.lang) || backdrops[0];
  if (!backdrop) return {};
  return {
    backdropPath: backdrop.filePath,
    backdropUrl: buildPosterUrl(backdrop.filePath, 'w1280', req)
  };
}

function toListFilm(film, req) {
  if (!film) return null;
  return {
    ...withPosterUrl(pickFields(film, 'card'), req),
    ...listFilmBackdrop(film, req)
  };
}

function toListItem(item, req) {
  if (!item) return null;
  const film = item.filmId && typeof item.filmId === 'object' ? item.filmId : null;
  return {
    id: item._id,
    _id: item._id,
    listId: item.listId,
    filmId: film?._id || item.filmId,
    position: item.position,
    note: item.note || '',
    addedAt: item.addedAt,
    film: toListFilm(film, req)
  };
}

/**
 * Сводка списка для каталога и карточки.
 *
 * owner — владелец, curator — явный куратор (null, если не задан).
 * displayCurator — готовое поле для карточки: куратор, если он задан, иначе
 * владелец. Фронтенд не должен сам повторять это правило в трёх местах.
 */
// Миниатюра фильма для галереи на карточке списка. Ссылку на постер не
// строим: фронтенд сам выбирает размер и формат прокси по posterPath.
function toListPreview(film) {
  if (!film) return null;
  const id = film._id || film.id;
  if (!id) return null;
  return {
    filmId: String(id),
    title: film.title || '',
    year: film.year ?? null,
    posterPath: film.posterPath || posterPathFromUrl(film.poster) || '',
    posterColor: film.posterColor || ''
  };
}

function toListSummary(list, { owner, curator, itemsCount, previewPosters, viewer } = {}) {
  if (!list) return null;
  const ownerSummary = userSummary(owner);
  const curatorSummary = userSummary(curator);

  return {
    id: list._id,
    _id: list._id,
    title: list.title,
    description: list.description || '',
    isPublic: list.isPublic === true,
    isFeatured: list.isFeatured === true,
    isOfficial: list.isOfficial === true,
    owner: ownerSummary,
    curator: curatorSummary,
    displayCurator: curatorSummary || ownerSummary,
    itemsCount: Number(itemsCount) || 0,
    previewPosters: (Array.isArray(previewPosters) ? previewPosters : [])
      .slice(0, LIST_PREVIEW_POSTERS)
      .filter(Boolean),
    createdAt: list.createdAt,
    updatedAt: list.updatedAt,
    isOwner: isListOwner(viewer, list),
    canEdit: canEditList(viewer, list),
    canView: canViewList(viewer, list)
  };
}

function toListDetail(list, { owner, curator, items, viewer, req } = {}) {
  const itemList = items || [];
  return {
    ...toListSummary(list, {
      owner,
      curator,
      itemsCount: itemList.length,
      previewPosters: itemList
        .slice(0, LIST_PREVIEW_POSTERS)
        .map(item => toListPreview(item?.filmId))
        .filter(Boolean),
      viewer
    }),
    items: itemList.map(item => toListItem(item, req))
  };
}

module.exports = {
  LIST_FILM_SELECT,
  LIST_PREVIEW_POSTERS,
  userSummary,
  toListPreview,
  toListFilm,
  toListItem,
  toListSummary,
  toListDetail
};

// Чтение списков: каталог, featured и элементы.
const List = require('../models/List');
const ListItem = require('../models/ListItem');
const Film = require('../models/Film');
const User = require('../models/User');
const { parsePaging, paginationMeta } = require('./paging');
const {
  LIST_FILM_SELECT,
  LIST_PREVIEW_POSTERS,
  toListPreview,
  toListSummary
} = require('./listView');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Фильтр видимости каталога: публичные, официальные + свои. Админ видит все —
 * иначе он не сможет управлять featured/приватными списками из общего экрана.
 */
function visibilityFilter(viewer) {
  if (viewer?.isAdmin) return {};
  if (viewer?.viewerId) {
    return { $or: [{ isPublic: true }, { isOfficial: true }, { ownerId: viewer.viewerId }] };
  }
  return { $or: [{ isPublic: true }, { isOfficial: true }] };
}

function combine(base, extra) {
  if (!extra || Object.keys(extra).length === 0) return base;
  if (!base || Object.keys(base).length === 0) return extra;
  return { $and: [base, extra] };
}

/**
 * Собирает фильтр каталога списков.
 *
 * featured=true — только featured. Для не-админа featured всегда публичные:
 * приватный featured-список не должен светиться в публичной подборке.
 * officialOnly — только официальные списки редакции. Отдельного условия
 * isPublic нет: официальный список по правилу всегда публичен, а видимость
 * уже учтена в visibilityFilter.
 * ownerId — списки конкретного пользователя (вкладка профиля).
 * filmId — списки, в которых есть фильм («Входит в списки»).
 */
async function buildListsFilter({ viewer, query = {}, featuredOnly = false, officialOnly = false } = {}) {
  let filter = visibilityFilter(viewer);

  if (officialOnly) {
    filter = combine(filter, { isOfficial: true });
  } else if (query.official === '1' || query.official === 'true') {
    filter = combine(filter, { isOfficial: true });
  }

  if (featuredOnly) {
    filter = combine(filter, { isFeatured: true });
    if (!viewer?.isAdmin) filter = combine(filter, { isPublic: true });
  } else if (query.featured === '1' || query.featured === 'true') {
    filter = combine(filter, { isFeatured: true });
  }

  if (query.ownerId) {
    filter = combine(filter, { ownerId: query.ownerId });
  }

  if (query.filmId) {
    const listIds = await ListItem.distinct('listId', { filmId: query.filmId });
    filter = combine(filter, { _id: { $in: listIds } });
  }

  const q = String(query.q || '').trim();
  if (q) {
    filter = combine(filter, { title: { $regex: escapeRegex(q.slice(0, 100)), $options: 'i' } });
  }

  return filter;
}

/**
 * Сводки списков одним пакетом: списки, количество элементов, первые постеры
 * и пользователи (владелец/куратор) читаются пачкой запросов, а не N+1.
 *
 * Первые четыре фильма в порядке позиций нужны галерее на карточке списка.
 * $topN сортирует элементы только внутри группы и не тянет весь список в
 * память, а Film.find добирает постеры одним запросом на все списки.
 */
async function hydrateListSummaries(lists, viewer) {
  if (!lists.length) return [];

  const listIds = lists.map(list => list._id);
  const userIds = [];
  for (const list of lists) {
    if (list.ownerId) userIds.push(list.ownerId);
    if (list.curatorId) userIds.push(list.curatorId);
  }

  const [rows, users] = await Promise.all([
    ListItem.aggregate([
      { $match: { listId: { $in: listIds } } },
      {
        $group: {
          _id: '$listId',
          count: { $sum: 1 },
          previewFilmIds: {
            $topN: {
              n: LIST_PREVIEW_POSTERS,
              output: '$filmId',
              sortBy: { position: 1, _id: 1 }
            }
          }
        }
      }
    ]),
    userIds.length
      ? User.find({ _id: { $in: [...new Set(userIds.map(String))] } })
        .select('nickname avatar')
        .lean()
      : []
  ]);

  const countByList = new Map(rows.map(row => [String(row._id), row.count]));
  const previewIdsByList = new Map(
    rows.map(row => [String(row._id), Array.isArray(row.previewFilmIds) ? row.previewFilmIds : []])
  );
  const previewFilmIds = [...new Set(
    rows.flatMap(row => (row.previewFilmIds || []).map(String))
  )];

  const films = previewFilmIds.length
    ? await Film.find({ _id: { $in: previewFilmIds } })
      .select('title year poster posterPath posterColor')
      .lean()
    : [];
  const filmById = new Map(films.map(film => [String(film._id), film]));
  const userById = new Map(users.map(user => [String(user._id), user]));

  return lists.map(list => {
    const previewPosters = (previewIdsByList.get(String(list._id)) || [])
      .map(filmId => toListPreview(filmById.get(String(filmId))))
      .filter(Boolean);

    return toListSummary(list, {
      owner: userById.get(String(list.ownerId)),
      curator: list.curatorId ? userById.get(String(list.curatorId)) : null,
      itemsCount: countByList.get(String(list._id)) || 0,
      previewPosters,
      viewer
    });
  });
}

async function fetchLists({ viewer, query = {}, featuredOnly = false, officialOnly = false } = {}) {
  const { page, limit, skip } = parsePaging(query);
  const filter = await buildListsFilter({ viewer, query, featuredOnly, officialOnly });

  const [lists, total] = await Promise.all([
    List.find(filter)
      .sort({ isOfficial: -1, isFeatured: -1, updatedAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    List.countDocuments(filter)
  ]);

  return {
    lists: await hydrateListSummaries(lists, viewer),
    pagination: paginationMeta({ page, limit, total })
  };
}

/** Элементы списка в порядке position. */
function fetchListItems(listId) {
  return ListItem.find({ listId })
    .populate('filmId', LIST_FILM_SELECT)
    .sort({ position: 1, _id: 1 });
}

module.exports = {
  escapeRegex,
  visibilityFilter,
  buildListsFilter,
  hydrateListSummaries,
  fetchLists,
  fetchListItems
};

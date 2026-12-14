// Чтение списков: каталог, featured и элементы.
const List = require('../models/List');
const ListItem = require('../models/ListItem');
const User = require('../models/User');
const { parsePaging, paginationMeta } = require('./paging');
const { LIST_FILM_SELECT, toListSummary } = require('./listView');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Фильтр видимости каталога: публичные + свои. Админ видит все — иначе он не
 * сможет управлять featured/приватными списками из общего экрана.
 */
function visibilityFilter(viewer) {
  if (viewer?.isAdmin) return {};
  if (viewer?.viewerId) {
    return { $or: [{ isPublic: true }, { ownerId: viewer.viewerId }] };
  }
  return { isPublic: true };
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
 * ownerId — списки конкретного пользователя (вкладка профиля).
 * filmId — списки, в которых есть фильм («Входит в списки»).
 */
async function buildListsFilter({ viewer, query = {}, featuredOnly = false } = {}) {
  let filter = visibilityFilter(viewer);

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
 * Сводки списков одним пакетом: списки, количество элементов и пользователи
 * (владелец/куратор) читаются тремя запросами, а не N+1.
 */
async function hydrateListSummaries(lists, viewer) {
  if (!lists.length) return [];

  const listIds = lists.map(list => list._id);
  const userIds = [];
  for (const list of lists) {
    if (list.ownerId) userIds.push(list.ownerId);
    if (list.curatorId) userIds.push(list.curatorId);
  }

  const [counts, users] = await Promise.all([
    ListItem.aggregate([
      { $match: { listId: { $in: listIds } } },
      { $group: { _id: '$listId', count: { $sum: 1 } } }
    ]),
    userIds.length
      ? User.find({ _id: { $in: [...new Set(userIds.map(String))] } })
        .select('nickname avatar')
        .lean()
      : []
  ]);

  const countByList = new Map(counts.map(row => [String(row._id), row.count]));
  const userById = new Map(users.map(user => [String(user._id), user]));

  return lists.map(list => toListSummary(list, {
    owner: userById.get(String(list.ownerId)),
    curator: list.curatorId ? userById.get(String(list.curatorId)) : null,
    itemsCount: countByList.get(String(list._id)) || 0,
    viewer
  }));
}

async function fetchLists({ viewer, query = {}, featuredOnly = false } = {}) {
  const { page, limit, skip } = parsePaging(query);
  const filter = await buildListsFilter({ viewer, query, featuredOnly });

  const [lists, total] = await Promise.all([
    List.find(filter)
      .sort({ isFeatured: -1, updatedAt: -1, _id: -1 })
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

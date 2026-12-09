// Общая выборка страницы «Все оценки» фильма.
//
// Зачем отдельный модуль: GET /api/films/:id/users и бандл страницы фильма
// (GET /api/films/:id/page) показывают один и тот же список людей. Приватность
// скрытых профилей должна фильтроваться в одном месте, иначе бандл начнёт
// показывать тех, кого прячет старый роут.
const User = require('../models/User');
const { listFilmRatings } = require('./filmRatings');

async function loadFilmUsersPage({ filmId, paging }) {
  // DECISION: «Все оценки» — это список людей, а не вклад в среднее.
  // Скрытый профиль в нём не показываем; исключаем его id на уровне запроса,
  // чтобы countDocuments и find работали одним фильтром и pagination.total
  // не обещал страниц, которых нет. Сами оценки при этом остаются в /ratings
  // и в агрегате фильма.
  const hiddenUsers = await User.find({ 'privacy.hideProfile': true }).select('_id').lean();
  const extraFilter = hiddenUsers.length > 0
    ? { userId: { $nin: hiddenUsers.map(user => user._id) } }
    : {};

  // Те же оценки, что и /ratings, но лёгкая проекция для модалки «Все оценки».
  const { ratings, pagination } = await listFilmRatings(filmId, null, {
    populate: { path: 'userId', select: 'nickname isAdmin' },
    select: 'combinedScore technicalScore completeness',
    extraFilter,
    paging
  });

  const users = ratings.map(r => ({
    user: {
      _id:      r.userId?._id,
      nickname: r.userId?.nickname || 'Пользователь',
      isAdmin:  r.userId?.isAdmin || false
    },
    rating: {
      _id:            r._id,
      finalScore:     r.combinedScore ?? r.technicalScore ?? 0,
      technicalScore: r.technicalScore,
      combinedScore:  r.combinedScore,
      completeness:   r.completeness || 'full'
    }
  }));

  return { users, pagination };
}

module.exports = { loadFilmUsersPage };

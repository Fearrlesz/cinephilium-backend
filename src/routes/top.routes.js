const express = require('express');
const User    = require('../models/User');

const asyncHandler = require('../utils/asyncHandler');

const router = express.Router();

// GET /api/top/users
router.get('/users', asyncHandler(async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    // Помеченные фермы не должны светиться и в рейтинге пользователей.
    // DECISION: B-PRIVACY — скрытый профиль (privacy.hideProfile) в топ не попадает:
    // иначе ник и очки скрытого человека продолжали бы светиться в общем списке.
    const visibleFilter = {
      flagged: { $ne: true },
      'privacy.hideProfile': { $ne: true }
    };
    const total = await User.countDocuments(visibleFilter);

    // DECISION: $sort сразу после $match, чтобы индекс {totalPoints:-1}
    // обслуживал порядок и $skip/$limit читали только страницу. $project
    // {password:0} стоял между ними и снимал покрытие индекса; финальный
    // белый список и так не отдаёт password.
    const users = await User.aggregate([
      { $match: visibleFilter },
      { $sort: { totalPoints: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      { $project: {
        _id: 1,
        nickname: 1,
        avatar: 1,
        isAdmin: 1,
        totalPoints: 1,
        achievements: 1,
        registeredAt: 1,
        counters: 1
      } }
    ]);

    res.json({
      items: users,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    });
  } catch (error) {
    throw error;
  }
}));

module.exports = router;

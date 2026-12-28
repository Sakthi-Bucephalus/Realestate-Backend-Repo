const SuperAdminNotification = require('../../models/SuperAdminNotification');
const { handleSuperAdminSseConnection } = require('../../services/realtimeService');

const streamNotifications = (req, res) => {
  return handleSuperAdminSseConnection(req, res);
};

const getNotifications = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 20,
      category = '',
      unreadOnly = 'false',
      since = '',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 20, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (category) query.category = category;
    if (unreadOnly === 'true') query.isRead = false;
    if (since) {
      const sinceDate = new Date(since);
      if (!Number.isNaN(sinceDate.getTime())) {
        query.createdAt = { $gt: sinceDate };
      }
    }

    const [items, total, unreadCount] = await Promise.all([
      SuperAdminNotification.find(query)
        .populate('organizationId', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      SuperAdminNotification.countDocuments(query),
      SuperAdminNotification.countDocuments({ isRead: false }),
    ]);

    return res.json({
      success: true,
      data: items,
      unreadCount,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.max(1, Math.ceil(total / limitNum)),
      },
    });
  } catch (err) {
    next(err);
  }
};

const markRead = async (req, res, next) => {
  try {
    const doc = await SuperAdminNotification.findByIdAndUpdate(
      req.params.id,
      { $set: { isRead: true, readAt: new Date() } },
      { new: true }
    );
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    const unreadCount = await SuperAdminNotification.countDocuments({ isRead: false });
    return res.json({ success: true, data: doc, unreadCount });
  } catch (err) {
    next(err);
  }
};

const markAllRead = async (req, res, next) => {
  try {
    await SuperAdminNotification.updateMany(
      { isRead: false },
      { $set: { isRead: true, readAt: new Date() } }
    );
    return res.json({ success: true, message: 'All notifications marked as read.', unreadCount: 0 });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  streamNotifications,
  getNotifications,
  markRead,
  markAllRead,
};

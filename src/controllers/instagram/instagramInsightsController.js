const InstagramNotification = require('../../models/InstagramNotification');
const InstagramSettings = require('../../models/InstagramSettings');
const InstagramConversation = require('../../models/InstagramConversation');
const InstagramMessage = require('../../models/InstagramMessage');
const InstagramAutomationExecution = require('../../models/InstagramAutomationExecution');
const analyticsService = require('../../services/instagram/instagramAnalyticsService');
const historyService = require('../../services/instagram/instagramHistoryService');
const { DEFAULT_QUALIFICATION_QUESTIONS, INSTAGRAM_MESSAGE_FORMATS } = require('../../constants/instagram');
const { logAudit } = require('../../services/auditService');

const getOverview = async (req, res, next) => {
  try {
    const data = await analyticsService.getOverviewData({
      organizationId: req.organizationId,
      accountId: req.query.accountId || '',
      startDate: req.query.startDate || '',
      endDate: req.query.endDate || '',
    });
    return res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

const getAnalytics = async (req, res, next) => {
  try {
    const data = await analyticsService.getAnalyticsData({
      organizationId: req.organizationId,
      accountId: req.query.accountId || '',
      automationType: req.query.type || '',
      startDate: req.query.startDate || '',
      endDate: req.query.endDate || '',
    });
    return res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

const getHistory = async (req, res, next) => {
  try {
    const result = await historyService.listExecutionHistory({
      organizationId: req.organizationId,
      queryParams: req.query,
    });
    return res.json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  } catch (err) {
    next(err);
  }
};

const getWebhookLogs = async (req, res, next) => {
  try {
    const result = await historyService.listWebhookLogs({
      organizationId: req.organizationId,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  } catch (err) {
    next(err);
  }
};

const listNotifications = async (req, res, next) => {
  try {
    const { page = 1, limit = 20, unreadOnly = 'false', type = '' } = req.query;
    const query = {
      organizationId: req.organizationId,
      recipientId: req.user._id,
    };
    if (unreadOnly === 'true') query.isRead = false;
    if (type) query.type = type;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [items, total, unreadCount] = await Promise.all([
      InstagramNotification.find(query)
        .populate('instagramAccountId', 'username')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      InstagramNotification.countDocuments(query),
      InstagramNotification.countDocuments({
        organizationId: req.organizationId,
        recipientId: req.user._id,
        isRead: false,
      }),
    ]);

    return res.json({
      success: true,
      data: items,
      unreadCount,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    next(err);
  }
};

const markNotificationRead = async (req, res, next) => {
  try {
    const updated = await InstagramNotification.findOneAndUpdate(
      { _id: req.params.id, organizationId: req.organizationId, recipientId: req.user._id },
      { $set: { isRead: true, readAt: new Date() } },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    return res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
};

const markAllNotificationsRead = async (req, res, next) => {
  try {
    await InstagramNotification.updateMany(
      { organizationId: req.organizationId, recipientId: req.user._id, isRead: false },
      { $set: { isRead: true, readAt: new Date() } }
    );
    return res.json({ success: true, message: 'All Instagram notifications marked as read' });
  } catch (err) {
    next(err);
  }
};

const getSettings = async (req, res, next) => {
  try {
    let settings = await InstagramSettings.findOne({ organizationId: req.organizationId }).lean();
    if (!settings) {
      settings = await InstagramSettings.create({ organizationId: req.organizationId });
      settings = settings.toObject();
    }
    return res.json({
      success: true,
      data: {
        settings,
        defaultQualificationQuestions: DEFAULT_QUALIFICATION_QUESTIONS,
        supportedMessageFormats: INSTAGRAM_MESSAGE_FORMATS,
      },
    });
  } catch (err) {
    next(err);
  }
};

const updateSettings = async (req, res, next) => {
  try {
    let settings = await InstagramSettings.findOne({ organizationId: req.organizationId });
    if (!settings) {
      settings = new InstagramSettings({ organizationId: req.organizationId });
    }

    const { automationSettings, teamSettings, notificationSettings, privacySettings } = req.body || {};
    if (automationSettings) {
      settings.automationSettings = { ...settings.automationSettings.toObject(), ...automationSettings };
    }
    if (teamSettings) {
      settings.teamSettings = { ...settings.teamSettings.toObject(), ...teamSettings };
    }
    if (notificationSettings) {
      settings.notificationSettings = { ...settings.notificationSettings.toObject(), ...notificationSettings };
    }
    if (privacySettings) {
      settings.privacySettings = { ...settings.privacySettings.toObject(), ...privacySettings };
    }

    await settings.save();

    await logAudit({
      organizationId: req.organizationId,
      action: 'INSTAGRAM_SETTINGS_UPDATED',
      performedBy: req.user._id,
      performedByName: `${req.user.firstName} ${req.user.lastName}`.trim(),
      entityType: 'InstagramSettings',
      entityId: settings._id,
      details: req.body || {},
      req,
    });

    return res.json({
      success: true,
      message: 'Instagram Automation settings saved',
      data: settings,
    });
  } catch (err) {
    next(err);
  }
};

const requestDataDeletion = async (req, res, next) => {
  try {
    const { purgeOlderThanDays = null, purgeAllConversations = false } = req.body || {};
    let deletedMessages = 0;
    let deletedConversations = 0;
    let deletedExecutions = 0;

    if (purgeAllConversations) {
      const [mRes, cRes, eRes] = await Promise.all([
        InstagramMessage.deleteMany({ organizationId: req.organizationId }),
        InstagramConversation.deleteMany({ organizationId: req.organizationId }),
        InstagramAutomationExecution.deleteMany({ organizationId: req.organizationId }),
      ]);
      deletedMessages = mRes.deletedCount || 0;
      deletedConversations = cRes.deletedCount || 0;
      deletedExecutions = eRes.deletedCount || 0;
    } else if (purgeOlderThanDays && Number(purgeOlderThanDays) > 0) {
      const cutoff = new Date(Date.now() - Number(purgeOlderThanDays) * 24 * 60 * 60 * 1000);
      const [mRes, eRes] = await Promise.all([
        InstagramMessage.deleteMany({ organizationId: req.organizationId, sentAt: { $lt: cutoff } }),
        InstagramAutomationExecution.deleteMany({ organizationId: req.organizationId, executedAt: { $lt: cutoff } }),
      ]);
      deletedMessages = mRes.deletedCount || 0;
      deletedExecutions = eRes.deletedCount || 0;
    }

    await InstagramSettings.findOneAndUpdate(
      { organizationId: req.organizationId },
      { $set: { 'privacySettings.lastDataDeletionRequestAt': new Date() } },
      { upsert: true }
    );

    await logAudit({
      organizationId: req.organizationId,
      action: 'INSTAGRAM_DATA_DELETION_EXECUTED',
      performedBy: req.user._id,
      performedByName: `${req.user.firstName} ${req.user.lastName}`.trim(),
      entityType: 'InstagramSettings',
      details: { purgeAllConversations, purgeOlderThanDays, deletedMessages, deletedConversations, deletedExecutions },
      req,
    });

    return res.json({
      success: true,
      message: 'Instagram data deletion request completed.',
      data: { deletedMessages, deletedConversations, deletedExecutions },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getOverview,
  getAnalytics,
  getHistory,
  getWebhookLogs,
  listNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  getSettings,
  updateSettings,
  requestDataDeletion,
};

const InstagramAutomationExecution = require('../../models/InstagramAutomationExecution');
const InstagramWebhookEvent = require('../../models/InstagramWebhookEvent');

const listExecutionHistory = async ({ organizationId, queryParams = {} }) => {
  const {
    type = '',
    accountId = '',
    status = '',
    startDate = '',
    endDate = '',
    search = '',
    page = 1,
    limit = 25,
  } = queryParams;

  const query = { organizationId };
  if (type) query.automationType = type;
  if (accountId) query.instagramAccountId = accountId;
  if (status) query.messageStatus = status;

  if (startDate || endDate) {
    query.executedAt = {};
    if (startDate) query.executedAt.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.executedAt.$lte = end;
    }
  }

  if (search) {
    const regex = new RegExp(search, 'i');
    query.$or = [
      { automationName: regex },
      { customerUsername: regex },
      { triggerText: regex },
      { matchedKeyword: regex },
    ];
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
  const skip = (pageNum - 1) * limitNum;

  const [items, total] = await Promise.all([
    InstagramAutomationExecution.find(query)
      .populate('instagramAccountId', 'username name profilePictureUrl')
      .populate('leadId', 'leadCode name status')
      .populate('webhookEventId', 'eventId eventType status receivedAt')
      .sort({ executedAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    InstagramAutomationExecution.countDocuments(query),
  ]);

  return {
    items,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
    },
  };
};

const listWebhookLogs = async ({ organizationId, page = 1, limit = 25 }) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
  const skip = (pageNum - 1) * limitNum;

  const [items, total] = await Promise.all([
    InstagramWebhookEvent.find({ organizationId })
      .sort({ receivedAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    InstagramWebhookEvent.countDocuments({ organizationId }),
  ]);

  return {
    items,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
    },
  };
};

module.exports = {
  listExecutionHistory,
  listWebhookLogs,
};

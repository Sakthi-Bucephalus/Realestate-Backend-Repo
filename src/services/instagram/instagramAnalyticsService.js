const mongoose = require('mongoose');
const InstagramAccount = require('../../models/InstagramAccount');
const InstagramAutomation = require('../../models/InstagramAutomation');
const InstagramConversation = require('../../models/InstagramConversation');
const InstagramMessage = require('../../models/InstagramMessage');
const InstagramMedia = require('../../models/InstagramMedia');
const InstagramAutomationExecution = require('../../models/InstagramAutomationExecution');
const Lead = require('../../models/Lead');

const buildDateMatch = (startDate, endDate) => {
  if (!startDate && !endDate) return null;
  const range = {};
  if (startDate) range.$gte = new Date(startDate);
  if (endDate) {
    const end = new Date(endDate);
    end.setHours(23, 59, 59, 999);
    range.$lte = end;
  }
  return range;
};

/**
 * Overview Dashboard metrics & recent activity (100% real backend data)
 */
const getOverviewData = async ({ organizationId, accountId = '', startDate = '', endDate = '' }) => {
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const accObjectId = accountId ? new mongoose.Types.ObjectId(accountId) : null;
  const dateRange = buildDateMatch(startDate, endDate);

  const accountScope = { organizationId: orgObjectId };
  if (accObjectId) accountScope._id = accObjectId;

  const baseScope = { organizationId: orgObjectId };
  if (accObjectId) baseScope.instagramAccountId = accObjectId;

  const msgInboundMatch = {
    ...baseScope,
    direction: 'INBOUND',
    ...(dateRange ? { sentAt: dateRange } : {}),
  };

  const msgAutomatedMatch = {
    ...baseScope,
    direction: 'OUTBOUND',
    senderType: 'AUTOMATION',
    ...(dateRange ? { sentAt: dateRange } : {}),
  };

  const execMatch = {
    ...baseScope,
    ...(dateRange ? { executedAt: dateRange } : {}),
  };

  const leadMatch = {
    organizationId: orgObjectId,
    source: 'Instagram',
    ...(accObjectId ? { instagramAccountId: accObjectId } : {}),
    ...(dateRange ? { createdAt: dateRange } : {}),
  };

  const [
    connectedAccounts,
    activeAutomations,
    totalMessagesReceived,
    automatedDmsSent,
    commentsProcessed,
    leadsGenerated,
    pendingConversations,
    execStatusAgg,
    recentActivity,
    topAutomations,
    recentLeads,
    dailyChartAgg,
    failedAlerts,
  ] = await Promise.all([
    InstagramAccount.find({ ...accountScope, status: { $ne: 'DISCONNECTED' } })
      .select('username name profilePictureUrl status accountType permissionsStatus webhookSubscriptionStatus lastSyncedAt tokenExpiresAt')
      .lean(),
    InstagramAutomation.countDocuments({ ...baseScope, status: 'ACTIVE' }),
    InstagramMessage.countDocuments(msgInboundMatch),
    InstagramMessage.countDocuments(msgAutomatedMatch),
    InstagramAutomationExecution.countDocuments({ ...execMatch, automationType: 'COMMENT' }),
    Lead.countDocuments(leadMatch),
    InstagramConversation.countDocuments({ ...baseScope, status: 'OPEN', unreadCount: { $gt: 0 } }),
    InstagramAutomationExecution.aggregate([
      { $match: execMatch },
      { $group: { _id: '$messageStatus', count: { $sum: 1 } } },
    ]),
    InstagramAutomationExecution.find(execMatch)
      .sort({ executedAt: -1 })
      .limit(8)
      .populate('instagramAccountId', 'username')
      .lean(),
    InstagramAutomation.find(baseScope)
      .sort({ 'stats.sentCount': -1, 'stats.leadsGeneratedCount': -1 })
      .limit(5)
      .populate('instagramAccountId', 'username')
      .lean(),
    Lead.find(leadMatch)
      .sort({ createdAt: -1 })
      .limit(6)
      .populate('assignedTo', 'firstName lastName')
      .select('leadCode name phone email status priority instagramUsername createdAt assignedTo')
      .lean(),
    InstagramMessage.aggregate([
      { $match: { ...baseScope, ...(dateRange ? { sentAt: dateRange } : { sentAt: { $gte: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000) } }) } },
      {
        $group: {
          _id: {
            day: { $dateToString: { format: '%Y-%m-%d', date: '$sentAt' } },
            direction: '$direction',
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.day': 1 } },
    ]),
    InstagramAutomationExecution.find({ ...execMatch, messageStatus: 'FAILED' })
      .sort({ executedAt: -1 })
      .limit(5)
      .lean(),
  ]);

  const statusMap = Object.fromEntries(execStatusAgg.map((r) => [r._id, r.count]));
  const sentTotal = statusMap.SENT || 0;
  const failedTotal = statusMap.FAILED || 0;
  const attemptTotal = sentTotal + failedTotal;
  const automationSuccessRate = attemptTotal > 0 ? Math.round((sentTotal / attemptTotal) * 1000) / 10 : 0;

  // Format daily chart series
  const chartMap = new Map();
  for (const row of dailyChartAgg) {
    const day = row._id.day;
    if (!chartMap.has(day)) {
      chartMap.set(day, { date: day, inbound: 0, outbound: 0 });
    }
    const entry = chartMap.get(day);
    if (row._id.direction === 'INBOUND') entry.inbound += row.count;
    else entry.outbound += row.count;
  }

  return {
    kpis: {
      connectedAccountsCount: connectedAccounts.filter((a) => a.status === 'CONNECTED').length,
      activeAutomations,
      totalMessagesReceived,
      automatedDmsSent,
      commentsProcessed,
      leadsGenerated,
      pendingConversations,
      automationSuccessRate,
    },
    accounts: connectedAccounts,
    recentActivity,
    topAutomations,
    recentLeads,
    messageActivityChart: Array.from(chartMap.values()),
    failedAutomationAlerts: failedAlerts,
  };
};

/**
 * Detailed Analytics Dashboard metrics & trends (100% real backend data)
 */
const getAnalyticsData = async ({
  organizationId,
  accountId = '',
  automationType = '',
  startDate = '',
  endDate = '',
}) => {
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const accObjectId = accountId ? new mongoose.Types.ObjectId(accountId) : null;
  const dateRange = buildDateMatch(startDate, endDate);

  const baseScope = { organizationId: orgObjectId };
  if (accObjectId) baseScope.instagramAccountId = accObjectId;

  const execMatch = {
    ...baseScope,
    ...(automationType ? { automationType } : {}),
    ...(dateRange ? { executedAt: dateRange } : {}),
  };

  const msgMatch = {
    ...baseScope,
    ...(dateRange ? { sentAt: dateRange } : {}),
  };

  const leadMatch = {
    organizationId: orgObjectId,
    source: 'Instagram',
    ...(accObjectId ? { instagramAccountId: accObjectId } : {}),
    ...(dateRange ? { createdAt: dateRange } : {}),
  };

  const [
    totalIncomingMessages,
    totalAutomatedReplies,
    totalCommentTriggers,
    totalDmResponses,
    totalLeadsGenerated,
    topAutomations,
    keywordAgg,
    bestPosts,
    bestReels,
    dailyMessagesAgg,
    executionTrendAgg,
    leadTrendAgg,
    typeComparisonAgg,
    statusComparisonAgg,
  ] = await Promise.all([
    InstagramMessage.countDocuments({ ...msgMatch, direction: 'INBOUND' }),
    InstagramMessage.countDocuments({ ...msgMatch, direction: 'OUTBOUND', senderType: 'AUTOMATION' }),
    InstagramAutomationExecution.countDocuments({ ...execMatch, automationType: 'COMMENT' }),
    InstagramAutomationExecution.countDocuments({ ...execMatch, automationType: 'DM', messageStatus: 'SENT' }),
    Lead.countDocuments(leadMatch),
    InstagramAutomation.find({ ...baseScope, ...(automationType ? { type: automationType } : {}) })
      .sort({ 'stats.sentCount': -1, 'stats.leadsGeneratedCount': -1 })
      .limit(8)
      .populate('instagramAccountId', 'username')
      .lean(),
    InstagramAutomationExecution.aggregate([
      { $match: { ...execMatch, matchedKeyword: { $ne: '' } } },
      { $group: { _id: '$matchedKeyword', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]),
    InstagramMedia.find({ ...baseScope, mediaProductType: 'FEED', status: 'PUBLISHED' })
      .sort({ commentsCount: -1, likesCount: -1 })
      .limit(5)
      .lean(),
    InstagramMedia.find({ ...baseScope, mediaProductType: 'REELS', status: 'PUBLISHED' })
      .sort({ commentsCount: -1, likesCount: -1 })
      .limit(5)
      .lean(),
    InstagramMessage.aggregate([
      { $match: msgMatch },
      {
        $group: {
          _id: {
            date: { $dateToString: { format: '%Y-%m-%d', date: '$sentAt' } },
            direction: '$direction',
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.date': 1 } },
    ]),
    InstagramAutomationExecution.aggregate([
      { $match: execMatch },
      {
        $group: {
          _id: {
            date: { $dateToString: { format: '%Y-%m-%d', date: '$executedAt' } },
            status: '$messageStatus',
          },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.date': 1 } },
    ]),
    Lead.aggregate([
      { $match: leadMatch },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]),
    InstagramAutomationExecution.aggregate([
      { $match: execMatch },
      {
        $group: {
          _id: '$automationType',
          total: { $sum: 1 },
          sent: { $sum: { $cond: [{ $eq: ['$messageStatus', 'SENT'] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$messageStatus', 'FAILED'] }, 1, 0] } },
        },
      },
    ]),
    InstagramAutomationExecution.aggregate([
      { $match: execMatch },
      { $group: { _id: '$messageStatus', count: { $sum: 1 } } },
    ]),
  ]);

  const conversionBase = totalIncomingMessages + totalCommentTriggers;
  const leadConversionRate =
    conversionBase > 0 ? Math.round((totalLeadsGenerated / conversionBase) * 1000) / 10 : 0;

  const dailyMessagesMap = new Map();
  for (const row of dailyMessagesAgg) {
    const d = row._id.date;
    if (!dailyMessagesMap.has(d)) dailyMessagesMap.set(d, { date: d, inbound: 0, outbound: 0 });
    const item = dailyMessagesMap.get(d);
    if (row._id.direction === 'INBOUND') item.inbound += row.count;
    else item.outbound += row.count;
  }

  const execTrendMap = new Map();
  for (const row of executionTrendAgg) {
    const d = row._id.date;
    if (!execTrendMap.has(d)) execTrendMap.set(d, { date: d, sent: 0, failed: 0, skipped: 0 });
    const item = execTrendMap.get(d);
    if (row._id.status === 'SENT') item.sent += row.count;
    else if (row._id.status === 'FAILED') item.failed += row.count;
    else item.skipped += row.count;
  }

  return {
    summary: {
      totalIncomingMessages,
      totalAutomatedReplies,
      totalCommentTriggers,
      totalDmResponses,
      totalLeadsGenerated,
      leadConversionRate,
    },
    topPerformingAutomations: topAutomations,
    mostUsedKeywords: keywordAgg.map((k) => ({ keyword: k._id, count: k.count })),
    bestPerformingPosts: bestPosts,
    bestPerformingReels: bestReels,
    dailyMessageActivity: Array.from(dailyMessagesMap.values()),
    automationExecutionTrends: Array.from(execTrendMap.values()),
    leadGenerationTrends: leadTrendAgg.map((l) => ({ date: l._id, count: l.count })),
    dmVsCommentPerformance: typeComparisonAgg.map((t) => ({
      type: t._id,
      total: t.total,
      sent: t.sent,
      failed: t.failed,
    })),
    successVsFailure: statusComparisonAgg.map((s) => ({ status: s._id, count: s.count })),
  };
};

module.exports = {
  getOverviewData,
  getAnalyticsData,
};

const InstagramAccount = require('../../models/InstagramAccount');
const InstagramAutomation = require('../../models/InstagramAutomation');
const InstagramAutomationExecution = require('../../models/InstagramAutomationExecution');
const InstagramConversation = require('../../models/InstagramConversation');
const InstagramWebhookEvent = require('../../models/InstagramWebhookEvent');
const MetaConnection = require('../../models/MetaConnection');
const MetaWebhookEvent = require('../../models/MetaWebhookEvent');
const Lead = require('../../models/Lead');
const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Subscription = require('../../models/Subscription');
const { resolveEffectiveSubscriptionState } = require('../../services/subscriptionService');
const { resolveIstDateRange } = require('../../utils/istDate');

const OWNER_ROLES = ['owner', 'managing_director', 'md'];

const buildSubscriptionLookup = async (orgIds) => {
  const subs = await Subscription.find({ organizationId: { $in: orgIds } });
  const map = {};
  for (const sub of subs) {
    const state = await resolveEffectiveSubscriptionState(sub);
    map[String(sub.organizationId)] = {
      status: state.status,
      planName: state.planName,
      subscriptionType:
        state.status === 'active'
          ? 'Paid'
          : state.status === 'trial'
          ? 'Free Trial'
          : state.status === 'expired'
          ? 'Expired'
          : 'Other',
    };
  }
  return map;
};

/**
 * 1. Global Instagram Accounts Table (shared structure across Paid Users, Free Trial Users & Platform Monitoring).
 * Never exposes access tokens or secrets.
 */
const getInstagramAccounts = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = '',
      subscriptionType = '', // 'paid' | 'trial' | 'expired'
      connectionStatus = '',
      organizationId = '',
      sortBy = 'connectedAt',
      sortOrder = 'desc',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (connectionStatus) query.status = connectionStatus;
    if (organizationId) query.organizationId = organizationId;

    if (subscriptionType) {
      const now = new Date();
      let subFilter = {};
      if (subscriptionType === 'paid' || subscriptionType === 'active') {
        subFilter = { status: 'active', $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }] };
      } else if (subscriptionType === 'trial') {
        subFilter = { status: 'trial', trialEndDate: { $gt: now } };
      } else if (subscriptionType === 'expired') {
        subFilter = {
          $or: [
            { status: 'expired' },
            { status: 'trial', trialEndDate: { $lte: now } },
            { status: 'active', subscriptionEndDate: { $lte: now } },
          ],
        };
      }
      const matchingSubs = await Subscription.find(subFilter).select('organizationId').lean();
      query.organizationId = { $in: matchingSubs.map((s) => s.organizationId) };
    }

    if (search && search.trim()) {
      const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const [matchingOrgs, matchingOwners] = await Promise.all([
        Organization.find({ $or: [{ name: regex }, { email: regex }] }).select('_id').lean(),
        User.find({
          role: { $in: OWNER_ROLES },
          $or: [{ firstName: regex }, { lastName: regex }, { email: regex }],
        })
          .select('organizationId')
          .lean(),
      ]);
      const matchedOrgIds = Array.from(
        new Set([
          ...matchingOrgs.map((o) => String(o._id)),
          ...matchingOwners.map((u) => String(u.organizationId)),
        ])
      );

      query.$or = [
        { username: regex },
        { name: regex },
        { instagramUserId: regex },
        ...(matchedOrgIds.length > 0 ? [{ organizationId: { $in: matchedOrgIds } }] : []),
      ];
    }

    const allowedSort = new Set(['connectedAt', 'createdAt', 'lastSyncedAt', 'username', 'status']);
    const safeSort = allowedSort.has(sortBy) ? sortBy : 'connectedAt';
    const safeDir = sortOrder === 'asc' ? 1 : -1;

    const [total, accounts, totalConnected, totalDisconnected, totalError] = await Promise.all([
      InstagramAccount.countDocuments(query),
      InstagramAccount.find(query)
        .select('-encryptedAccessToken -encryptedPageAccessToken')
        .populate('organizationId', 'name email phone isActive')
        .sort({ [safeSort]: safeDir, createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      InstagramAccount.countDocuments({ status: 'CONNECTED' }),
      InstagramAccount.countDocuments({ status: 'DISCONNECTED' }),
      InstagramAccount.countDocuments({ status: { $in: ['ERROR', 'EXPIRED', 'NEEDS_REAUTHORIZATION'] } }),
    ]);

    const orgIds = Array.from(new Set(accounts.map((a) => String(a.organizationId?._id || a.organizationId))));
    const accIds = accounts.map((a) => a._id);

    const [owners, subMap, automations] = await Promise.all([
      User.find({ organizationId: { $in: orgIds }, role: { $in: OWNER_ROLES } })
        .select('organizationId firstName lastName email avatar')
        .lean(),
      buildSubscriptionLookup(orgIds),
      InstagramAutomation.find({ instagramAccountId: { $in: accIds } })
        .select('instagramAccountId type status stats')
        .lean(),
    ]);

    const ownerMap = {};
    for (const o of owners) {
      const k = String(o.organizationId);
      if (!ownerMap[k]) ownerMap[k] = o;
    }

    const autoMap = {};
    for (const auto of automations) {
      const k = String(auto.instagramAccountId);
      if (!autoMap[k]) {
        autoMap[k] = { total: 0, active: 0, inactive: 0, dm: 0, comment: 0, story: 0, lastActivity: null };
      }
      autoMap[k].total += 1;
      if (auto.status === 'ACTIVE') autoMap[k].active += 1;
      else autoMap[k].inactive += 1;
      if (auto.type === 'DM') autoMap[k].dm += 1;
      if (auto.type === 'COMMENT') autoMap[k].comment += 1;
      if (auto.type === 'STORY') autoMap[k].story += 1;
      if (auto.stats?.lastExecutedAt) {
        if (!autoMap[k].lastActivity || new Date(auto.stats.lastExecutedAt) > new Date(autoMap[k].lastActivity)) {
          autoMap[k].lastActivity = auto.stats.lastExecutedAt;
        }
      }
    }

    const rows = accounts.map((acc) => {
      const orgIdStr = String(acc.organizationId?._id || acc.organizationId);
      const owner = ownerMap[orgIdStr];
      const subInfo = subMap[orgIdStr] || { status: 'none', subscriptionType: 'None', planName: 'No Plan' };
      const st = autoMap[String(acc._id)] || {
        total: 0,
        active: 0,
        inactive: 0,
        dm: 0,
        comment: 0,
        story: 0,
        lastActivity: null,
      };

      return {
        _id: acc._id,
        instagramUserId: acc.instagramUserId,
        username: acc.username,
        name: acc.name || acc.username,
        profilePictureUrl: acc.profilePictureUrl || '',
        accountType: acc.accountType,
        integrationMethod: acc.integrationMethod,
        organizationId: orgIdStr,
        organizationName: acc.organizationId?.name || 'Unknown Business',
        ownerId: owner?._id || acc.ownerId,
        ownerName: owner ? `${owner.firstName} ${owner.lastName}`.trim() : 'Owner',
        ownerEmail: owner?.email || acc.organizationId?.email || '',
        subscriptionStatus: subInfo.status,
        subscriptionType: subInfo.subscriptionType,
        status: acc.status,
        permissionsStatus: acc.permissionsStatus,
        webhookSubscriptionStatus: acc.webhookSubscriptionStatus,
        connectedAt: acc.connectedAt || acc.createdAt,
        lastSyncedAt: acc.lastSyncedAt,
        lastActivity: st.lastActivity || acc.lastSyncedAt || acc.updatedAt,
        lastErrorMessage: acc.lastErrorMessage || '',
        automations: {
          total: st.total,
          active: st.active,
          inactive: st.inactive,
          dm: st.dm,
          comment: st.comment,
          story: st.story,
        },
      };
    });

    return res.json({
      success: true,
      data: rows,
      summary: {
        totalAccounts: totalConnected + totalDisconnected + totalError,
        connected: totalConnected,
        disconnected: totalDisconnected,
        issues: totalError,
      },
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

/**
 * 2. Detailed view of a single Instagram Account (safe fields only).
 */
const getInstagramAccountDetails = async (req, res, next) => {
  try {
    const account = await InstagramAccount.findById(req.params.accountId)
      .select('-encryptedAccessToken -encryptedPageAccessToken')
      .populate('organizationId', 'name email phone isActive')
      .lean();

    if (!account) {
      return res.status(404).json({ success: false, message: 'Instagram account not found.' });
    }

    const orgId = account.organizationId?._id || account.organizationId;

    const [owner, sub, automations, recentExecutions, conversationsCount] = await Promise.all([
      User.findOne({ organizationId: orgId, role: { $in: OWNER_ROLES } })
        .select('firstName lastName email phone avatar')
        .lean(),
      Subscription.findOne({ organizationId: orgId }),
      InstagramAutomation.find({ instagramAccountId: account._id })
        .select('name type status stats createdAt updatedAt')
        .sort({ updatedAt: -1 })
        .lean(),
      InstagramAutomationExecution.find({ instagramAccountId: account._id })
        .select('automationName automationType messageStatus errorDetails executedAt')
        .sort({ executedAt: -1 })
        .limit(15)
        .lean(),
      InstagramConversation.countDocuments({ instagramAccountId: account._id }),
    ]);

    const effectiveSub = await resolveEffectiveSubscriptionState(sub);

    const summary = {
      total: automations.length,
      active: automations.filter((a) => a.status === 'ACTIVE').length,
      inactive: automations.filter((a) => a.status !== 'ACTIVE').length,
      dm: automations.filter((a) => a.type === 'DM').length,
      comment: automations.filter((a) => a.type === 'COMMENT').length,
      story: automations.filter((a) => a.type === 'STORY').length,
      conversationsCount,
    };

    return res.json({
      success: true,
      data: {
        account: {
          ...account,
          organizationName: account.organizationId?.name || '',
          ownerName: owner ? `${owner.firstName} ${owner.lastName}`.trim() : 'Owner',
          ownerEmail: owner?.email || '',
          subscriptionStatus: effectiveSub.status,
        },
        summary,
        automations,
        recentExecutions,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 3. Facebook Accounts & Instant Forms Monitoring.
 * Returns paginated Page list + Instant Forms list + Lead import health without exposing tokens.
 */
const getFacebookMonitoring = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = '',
      subscriptionType = '',
      connectionStatus = '',
      formStatus = '',
      organizationId = '',
      datePreset = '',
      month = '',
      year = '',
      fromDate = '',
      toDate = '',
    } = req.query;

    const { startDate, endDate } = resolveIstDateRange({
      datePreset,
      month,
      year,
      fromDate,
      toDate,
    });

    const connQuery = {};
    if (connectionStatus) connQuery.status = connectionStatus;
    if (organizationId) connQuery.organizationId = organizationId;

    if (subscriptionType) {
      const now = new Date();
      let subFilter = {};
      if (subscriptionType === 'paid' || subscriptionType === 'active') {
        subFilter = { status: 'active', $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }] };
      } else if (subscriptionType === 'trial') {
        subFilter = { status: 'trial', trialEndDate: { $gt: now } };
      } else if (subscriptionType === 'expired') {
        subFilter = {
          $or: [
            { status: 'expired' },
            { status: 'trial', trialEndDate: { $lte: now } },
            { status: 'active', subscriptionEndDate: { $lte: now } },
          ],
        };
      }
      const matchingSubs = await Subscription.find(subFilter).select('organizationId').lean();
      connQuery.organizationId = { $in: matchingSubs.map((s) => s.organizationId) };
    }

    const connections = await MetaConnection.find(connQuery)
      .select('-encryptedUserAccessToken -selectedPages.encryptedPageAccessToken')
      .populate('organizationId', 'name email phone isActive')
      .sort({ createdAt: -1 })
      .lean();

    const orgIds = Array.from(new Set(connections.map((c) => String(c.organizationId?._id || c.organizationId))));

    const [owners, subMap, webhookAgg, leadAgg] = await Promise.all([
      User.find({ organizationId: { $in: orgIds }, role: { $in: OWNER_ROLES } })
        .select('organizationId firstName lastName email')
        .lean(),
      buildSubscriptionLookup(orgIds),
      MetaWebhookEvent.aggregate([
        {
          $match: {
            organizationId: { $in: connections.map((c) => c.organizationId?._id || c.organizationId) },
            ...(startDate && endDate ? { receivedAt: { $gte: startDate, $lte: endDate } } : {}),
          },
        },
        {
          $group: {
            _id: { org: '$organizationId', pageId: '$pageId', formId: '$formId', status: '$status' },
            count: { $sum: 1 },
            lastError: { $last: '$errorMessage' },
            lastReceivedAt: { $max: '$receivedAt' },
          },
        },
      ]),
      Lead.aggregate([
        {
          $match: {
            organizationId: { $in: connections.map((c) => c.organizationId?._id || c.organizationId) },
            source: 'Meta Lead Ads',
            ...(startDate && endDate ? { createdAt: { $gte: startDate, $lte: endDate } } : {}),
          },
        },
        {
          $group: {
            _id: { org: '$organizationId', formId: '$metaFormId' },
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const ownerMap = {};
    for (const o of owners) {
      const k = String(o.organizationId);
      if (!ownerMap[k]) ownerMap[k] = o;
    }

    const leadCountByForm = {};
    for (const l of leadAgg) {
      leadCountByForm[`${String(l._id.org)}_${l._id.formId || ''}`] = l.count;
    }

    const webhookStatsByForm = {};
    for (const w of webhookAgg) {
      const key = `${String(w._id.org)}_${w._id.pageId || ''}_${w._id.formId || ''}`;
      if (!webhookStatsByForm[key]) {
        webhookStatsByForm[key] = { received: 0, processed: 0, failed: 0, lastError: '', lastAt: null };
      }
      webhookStatsByForm[key].received += w.count;
      if (w._id.status === 'PROCESSED') webhookStatsByForm[key].processed += w.count;
      if (w._id.status === 'FAILED') {
        webhookStatsByForm[key].failed += w.count;
        if (w.lastError) webhookStatsByForm[key].lastError = w.lastError;
      }
      if (w.lastReceivedAt && (!webhookStatsByForm[key].lastAt || new Date(w.lastReceivedAt) > new Date(webhookStatsByForm[key].lastAt))) {
        webhookStatsByForm[key].lastAt = w.lastReceivedAt;
      }
    }

    const searchLower = search.trim().toLowerCase();
    const pagesList = [];
    const formsList = [];

    for (const conn of connections) {
      const orgIdStr = String(conn.organizationId?._id || conn.organizationId);
      const owner = ownerMap[orgIdStr];
      const ownerName = owner ? `${owner.firstName} ${owner.lastName}`.trim() : 'Owner';
      const orgName = conn.organizationId?.name || 'Unknown Business';
      const subInfo = subMap[orgIdStr] || { status: 'none', subscriptionType: 'None' };

      for (const p of conn.selectedPages || []) {
        const matchesPageSearch =
          !searchLower ||
          orgName.toLowerCase().includes(searchLower) ||
          ownerName.toLowerCase().includes(searchLower) ||
          (p.pageName || '').toLowerCase().includes(searchLower) ||
          (p.pageId || '').toLowerCase().includes(searchLower) ||
          (conn.facebookUserName || '').toLowerCase().includes(searchLower);

        if (matchesPageSearch) {
          pagesList.push({
            connectionId: conn._id,
            organizationId: orgIdStr,
            organizationName: orgName,
            ownerName,
            ownerEmail: owner?.email || '',
            subscriptionType: subInfo.subscriptionType,
            subscriptionStatus: subInfo.status,
            facebookUserName: conn.facebookUserName || '',
            pageId: p.pageId,
            pageName: p.pageName,
            pageCategory: p.pageCategory || '',
            connectionStatus: conn.status,
            healthStatus: conn.healthStatus,
            isSubscribedToWebhook: p.isSubscribedToWebhook,
            webhookSubscriptionStatus: p.webhookSubscriptionStatus,
            connectedAt: conn.createdAt,
            lastSyncedAt: p.lastSyncedAt || conn.lastSyncAt,
            lastErrorMessage: p.lastWebhookError || conn.lastErrorMessage || '',
            formsCount: p.forms?.length || 0,
            totalLeadsImported: conn.totalLeadsImported || 0,
            forms: (p.forms || []).map((f) => ({
              formId: f.formId,
              formName: f.formName,
              status: f.status,
              leadsCount: f.leadsCount,
              lastSyncedAt: f.lastSyncedAt,
            })),
          });
        }

        for (const f of p.forms || []) {
          if (formStatus && String(f.status || '').toUpperCase() !== formStatus.toUpperCase()) {
            continue;
          }
          const matchesFormSearch =
            !searchLower ||
            orgName.toLowerCase().includes(searchLower) ||
            ownerName.toLowerCase().includes(searchLower) ||
            (p.pageName || '').toLowerCase().includes(searchLower) ||
            (f.formName || '').toLowerCase().includes(searchLower) ||
            (f.formId || '').toLowerCase().includes(searchLower);

          if (!matchesFormSearch) continue;

          const wh = webhookStatsByForm[`${orgIdStr}_${p.pageId}_${f.formId}`] || {
            received: 0,
            processed: 0,
            failed: 0,
            lastError: '',
            lastAt: null,
          };
          const crmLeadsCount = leadCountByForm[`${orgIdStr}_${f.formId}`] || 0;
          const totalImported = Math.max(crmLeadsCount, wh.processed);
          const totalReceived = Math.max(wh.received, totalImported + wh.failed);

          formsList.push({
            organizationId: orgIdStr,
            organizationName: orgName,
            ownerName,
            subscriptionType: subInfo.subscriptionType,
            pageId: p.pageId,
            pageName: p.pageName,
            formId: f.formId,
            formName: f.formName || 'Instant Form',
            formStatus: f.status || 'ACTIVE',
            createdAt: conn.createdAt,
            totalLeadsReceived: totalReceived,
            successfullyImported: totalImported,
            failedImports: wh.failed,
            pendingImports: Math.max(0, totalReceived - totalImported - wh.failed),
            metaReportedCount: f.leadsCount || 0,
            lastSyncedAt: f.lastSyncedAt || wh.lastAt || conn.lastSyncAt,
            lastError: wh.lastError || '',
          });
        }
      }
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const startIdx = (pageNum - 1) * limitNum;

    return res.json({
      success: true,
      data: {
        pages: pagesList.slice(startIdx, startIdx + limitNum),
        forms: formsList,
      },
      summary: {
        totalConnections: connections.length,
        totalPages: pagesList.length,
        totalForms: formsList.length,
        totalLeadsImported: connections.reduce((s, c) => s + (c.totalLeadsImported || 0), 0),
        totalFailedImports: formsList.reduce((s, f) => s + (f.failedImports || 0), 0),
      },
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: pagesList.length,
        totalPages: Math.max(1, Math.ceil(pagesList.length / limitNum)),
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 4. Automation Monitoring across tenants (Instagram DM, Comment, Story).
 */
const getAutomationMonitoring = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 15,
      type = '',
      status = '',
      search = '',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 15, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (type) query.type = type;
    if (status) query.status = status;

    if (search && search.trim()) {
      const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const [orgs, igAccs] = await Promise.all([
        Organization.find({ name: regex }).select('_id').lean(),
        InstagramAccount.find({ username: regex }).select('_id').lean(),
      ]);
      query.$or = [
        { name: regex },
        ...(orgs.length > 0 ? [{ organizationId: { $in: orgs.map((o) => o._id) } }] : []),
        ...(igAccs.length > 0 ? [{ instagramAccountId: { $in: igAccs.map((a) => a._id) } }] : []),
      ];
    }

    const [total, automations, totalCount, activeCount, dmCount, commentCount, storyCount] = await Promise.all([
      InstagramAutomation.countDocuments(query),
      InstagramAutomation.find(query)
        .populate('organizationId', 'name email')
        .populate('instagramAccountId', 'username name profilePictureUrl status')
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      InstagramAutomation.countDocuments(),
      InstagramAutomation.countDocuments({ status: 'ACTIVE' }),
      InstagramAutomation.countDocuments({ type: 'DM' }),
      InstagramAutomation.countDocuments({ type: 'COMMENT' }),
      InstagramAutomation.countDocuments({ type: 'STORY' }),
    ]);

    const autoIds = automations.map((a) => a._id);
    const latestFailures = await InstagramAutomationExecution.aggregate([
      { $match: { automationId: { $in: autoIds }, messageStatus: 'FAILED' } },
      { $sort: { executedAt: -1 } },
      {
        $group: {
          _id: '$automationId',
          lastError: { $first: '$errorDetails' },
          lastErrorAt: { $first: '$executedAt' },
        },
      },
    ]);
    const failureMap = Object.fromEntries(latestFailures.map((f) => [String(f._id), f]));

    const rows = automations.map((a) => {
      const fail = failureMap[String(a._id)];
      return {
        _id: a._id,
        name: a.name,
        type: a.type,
        status: a.status,
        organizationId: a.organizationId?._id || a.organizationId,
        organizationName: a.organizationId?.name || 'Unknown Business',
        instagramAccount: a.instagramAccountId
          ? {
              _id: a.instagramAccountId._id,
              username: a.instagramAccountId.username,
              name: a.instagramAccountId.name,
              profilePictureUrl: a.instagramAccountId.profilePictureUrl || '',
              status: a.instagramAccountId.status,
            }
          : null,
        lastActivity: a.stats?.lastExecutedAt || a.updatedAt,
        triggeredCount: a.stats?.triggeredCount || 0,
        successCount: a.stats?.sentCount || 0,
        failureCount: a.stats?.failedCount || 0,
        leadsGeneratedCount: a.stats?.leadsGeneratedCount || 0,
        lastError: fail?.lastError || '',
        lastErrorAt: fail?.lastErrorAt || null,
      };
    });

    return res.json({
      success: true,
      data: rows,
      summary: {
        total: totalCount,
        active: activeCount,
        inactive: Math.max(0, totalCount - activeCount),
        dm: dmCount,
        comment: commentCount,
        story: storyCount,
      },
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

/**
 * 5. Integration Health (Instagram + Facebook connections + failed sync logs).
 */
const getIntegrationHealth = async (req, res, next) => {
  try {
    const [
      igAccounts,
      fbConnections,
      failedIgWebhooks,
      failedMetaWebhooks,
    ] = await Promise.all([
      InstagramAccount.find()
        .select('-encryptedAccessToken -encryptedPageAccessToken')
        .populate('organizationId', 'name email')
        .sort({ updatedAt: -1 })
        .limit(100)
        .lean(),
      MetaConnection.find()
        .select('-encryptedUserAccessToken -selectedPages.encryptedPageAccessToken')
        .populate('organizationId', 'name email')
        .sort({ updatedAt: -1 })
        .limit(100)
        .lean(),
      InstagramWebhookEvent.find({ status: 'FAILED' })
        .populate('organizationId', 'name')
        .select('organizationId eventType instagramUserId errorMessage receivedAt')
        .sort({ receivedAt: -1 })
        .limit(20)
        .lean(),
      MetaWebhookEvent.find({ status: 'FAILED' })
        .populate('organizationId', 'name')
        .select('organizationId pageId formId leadgenId errorMessage receivedAt')
        .sort({ receivedAt: -1 })
        .limit(20)
        .lean(),
    ]);

    return res.json({
      success: true,
      summary: {
        instagramHealthy: igAccounts.filter((a) => a.status === 'CONNECTED').length,
        instagramAttention: igAccounts.filter((a) => ['ERROR', 'EXPIRED', 'NEEDS_REAUTHORIZATION'].includes(a.status)).length,
        facebookHealthy: fbConnections.filter((c) => c.status === 'CONNECTED' && c.healthStatus === 'HEALTHY').length,
        facebookAttention: fbConnections.filter((c) => c.status !== 'CONNECTED' || c.healthStatus !== 'HEALTHY').length,
        recentFailedSyncs: failedIgWebhooks.length + failedMetaWebhooks.length,
      },
      instagramAccounts: igAccounts.map((a) => ({
        _id: a._id,
        organizationId: a.organizationId?._id,
        organizationName: a.organizationId?.name || 'Unknown Business',
        username: a.username,
        profilePictureUrl: a.profilePictureUrl || '',
        status: a.status,
        permissionsStatus: a.permissionsStatus,
        webhookSubscriptionStatus: a.webhookSubscriptionStatus,
        lastSyncedAt: a.lastSyncedAt,
        lastSyncStatus: a.lastSyncStatus,
        lastErrorMessage: a.lastErrorMessage || a.lastWebhookError || '',
      })),
      facebookConnections: fbConnections.map((c) => ({
        _id: c._id,
        organizationId: c.organizationId?._id,
        organizationName: c.organizationId?.name || 'Unknown Business',
        facebookUserName: c.facebookUserName,
        status: c.status,
        healthStatus: c.healthStatus,
        healthDetails: c.healthDetails,
        webhookSubscriptionStatus: c.webhookSubscriptionStatus,
        lastSyncedAt: c.lastSyncAt,
        lastSyncStatus: c.lastSyncStatus,
        lastErrorMessage: c.lastErrorMessage || '',
      })),
      failedSyncLogs: [
        ...failedIgWebhooks.map((e) => ({
          id: e._id,
          platform: 'Instagram',
          organizationName: e.organizationId?.name || 'Unassigned',
          eventType: e.eventType,
          errorMessage: e.errorMessage,
          receivedAt: e.receivedAt,
        })),
        ...failedMetaWebhooks.map((e) => ({
          id: e._id,
          platform: 'Facebook',
          organizationName: e.organizationId?.name || 'Unassigned',
          eventType: `Leadgen (Form ${e.formId || 'N/A'})`,
          errorMessage: e.errorMessage,
          receivedAt: e.receivedAt,
        })),
      ].sort((a, b) => new Date(b.receivedAt) - new Date(a.receivedAt)),
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getInstagramAccounts,
  getInstagramAccountDetails,
  getFacebookMonitoring,
  getAutomationMonitoring,
  getIntegrationHealth,
};

const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Lead = require('../../models/Lead');
const Property = require('../../models/Property');
const SiteVisit = require('../../models/SiteVisit');
const Booking = require('../../models/Booking');
const MetaConnection = require('../../models/MetaConnection');
const InstagramAccount = require('../../models/InstagramAccount');
const InstagramAutomation = require('../../models/InstagramAutomation');
const Subscription = require('../../models/Subscription');
const SubscriptionPayment = require('../../models/SubscriptionPayment');
const FeatureEntitlement = require('../../models/FeatureEntitlement');
const SuperAdmin = require('../../models/SuperAdmin');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');
const SupportTicket = require('../../models/SupportTicket');

const { ROLE_LIST, ROLE_LABELS } = require('../../constants/roles');
const { resolveIstDateRange, formatDateIST } = require('../../utils/istDate');
const { resolveEffectiveSubscriptionState } = require('../../services/subscriptionService');
const { emitSuperAdminNotification } = require('../../services/superAdminNotificationService');


const OWNER_ROLES = ['owner', 'managing_director', 'md'];

const logAudit = async (adminId, adminName, action, targetOrgId, targetUserId, details = {}, req = null, entityType = 'Organization') => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      targetOrganizationId: targetOrgId,
      targetUserId,
      entityType,
      entityId: String(targetUserId || targetOrgId || ''),
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Owner log error:', err.message);
  }
};

/**
 * Shared filter builder for Owner directory, Paid Users, Free Trial Users, Onboarding & CSV Export.
 */
const buildOwnerFilterContext = async (queryParams = {}) => {
  const {
    search = '',
    status = '',
    subscriptionStatus = '',
    segment = '', // '' | 'all' | 'paid' | 'trial' | 'expired' | 'onboarding'
    datePreset = '',
    month = '',
    year = '',
    fromDate = '',
    toDate = '',
    dateField = 'registration', // 'registration' | 'onboarding' | 'trial_start' | 'subscription_start'
  } = queryParams;

  const { startDate, endDate, filterType, label } = resolveIstDateRange({
    datePreset,
    month,
    year,
    fromDate,
    toDate,
  });

  const orgQuery = {};
  if (status === 'active') orgQuery.isActive = true;
  if (status === 'suspended' || status === 'blocked') orgQuery.isActive = false;

  // Date filter handling by requested field
  if (startDate && endDate) {
    if (dateField === 'trial_start' || dateField === 'subscription_start') {
      const subDateKey = dateField === 'trial_start' ? 'trialStartDate' : 'subscriptionStartDate';
      const matchingSubs = await Subscription.find({
        [subDateKey]: { $gte: startDate, $lte: endDate },
      })
        .select('organizationId')
        .lean();
      orgQuery._id = { $in: matchingSubs.map((s) => s.organizationId) };
    } else if (dateField === 'onboarding') {
      if (filterType === 'tomorrow') {
        orgQuery.onboardingDate = { $gte: startDate, $lte: endDate };
      } else {
        orgQuery.$and = orgQuery.$and || [];
        orgQuery.$and.push({
          $or: [
            { onboardingDate: { $gte: startDate, $lte: endDate } },
            { onboardingDate: null, createdAt: { $gte: startDate, $lte: endDate } },
          ],
        });
      }
    } else {
      if (filterType === 'tomorrow') {
        orgQuery.$and = orgQuery.$and || [];
        orgQuery.$and.push({
          $or: [
            { onboardingDate: { $gte: startDate, $lte: endDate } },
            { createdAt: { $gte: startDate, $lte: endDate } },
          ],
        });
      } else {
        orgQuery.createdAt = { $gte: startDate, $lte: endDate };
      }
    }
  }

  // Search by business name, owner name, email, or phone
  if (search && search.trim()) {
    const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const matchingOwners = await User.find({
      role: { $in: OWNER_ROLES },
      $or: [{ firstName: regex }, { lastName: regex }, { email: regex }, { phone: regex }],
    })
      .select('organizationId')
      .lean();
    const matchedOrgIdsFromUsers = matchingOwners.map((u) => u.organizationId);

    const searchOr = [
      { name: regex },
      { legalName: regex },
      { email: regex },
      { phone: regex },
      ...(matchedOrgIdsFromUsers.length > 0 ? [{ _id: { $in: matchedOrgIdsFromUsers } }] : []),
    ];

    orgQuery.$and = orgQuery.$and || [];
    orgQuery.$and.push({ $or: searchOr });
  }

  // Segment & subscriptionStatus filter via Subscription collection
  let targetSubStatus = subscriptionStatus;
  if (!targetSubStatus) {
    if (segment === 'paid') targetSubStatus = 'active';
    if (segment === 'trial') targetSubStatus = 'trial';
    if (segment === 'expired') targetSubStatus = 'expired';
  }

  if (targetSubStatus) {
    let subQuery = { status: targetSubStatus };
    const now = new Date();
    if (targetSubStatus === 'trial') {
      subQuery = { status: 'trial', trialEndDate: { $gt: now } };
    } else if (targetSubStatus === 'active') {
      subQuery = { status: 'active', $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }] };
    } else if (targetSubStatus === 'expired') {
      subQuery = {
        $or: [
          { status: 'expired' },
          { status: 'trial', trialEndDate: { $lte: now } },
          { status: 'active', subscriptionEndDate: { $lte: now } },
        ],
      };
    }

    const matchingSubs = await Subscription.find(subQuery).select('organizationId').lean();
    const subOrgIds = matchingSubs.map((s) => s.organizationId);

    if (orgQuery._id && orgQuery._id.$in) {
      const allowedSet = new Set(subOrgIds.map(String));
      orgQuery._id.$in = orgQuery._id.$in.filter((id) => allowedSet.has(String(id)));
    } else {
      orgQuery._id = { $in: subOrgIds };
    }
  }

  return { orgQuery, dateRange: { startDate, endDate, filterType, label } };
};

const enrichOrganizations = async (orgs) => {
  if (!orgs.length) return [];
  const orgIds = orgs.map((o) => o._id);

  const [owners, employeeCounts, subscriptions, payments, metaConns, igCounts, igAutomationCounts] =
    await Promise.all([
      User.find({
        organizationId: { $in: orgIds },
        role: { $in: OWNER_ROLES },
      })
        .select('-password -otpHash')
        .sort({ createdAt: 1 })
        .lean(),
      User.aggregate([
        { $match: { organizationId: { $in: orgIds }, role: { $nin: OWNER_ROLES } } },
        { $group: { _id: '$organizationId', count: { $sum: 1 } } },
      ]),
      Subscription.find({ organizationId: { $in: orgIds } }),
      SubscriptionPayment.aggregate([
        { $match: { organizationId: { $in: orgIds }, status: 'confirmed' } },
        { $group: { _id: '$organizationId', total: { $sum: '$amount' } } },
      ]),
      MetaConnection.find({ organizationId: { $in: orgIds } })
        .select('organizationId status healthStatus totalLeadsImported selectedPages')
        .lean(),
      InstagramAccount.aggregate([
        { $match: { organizationId: { $in: orgIds }, status: { $ne: 'DISCONNECTED' } } },
        { $group: { _id: '$organizationId', count: { $sum: 1 } } },
      ]),
      InstagramAutomation.aggregate([
        { $match: { organizationId: { $in: orgIds } } },
        { $group: { _id: '$organizationId', count: { $sum: 1 } } },
      ]),
    ]);

  const ownerMap = {};
  for (const u of owners) {
    const key = String(u.organizationId);
    if (!ownerMap[key]) ownerMap[key] = u;
  }
  const empCountMap = Object.fromEntries(employeeCounts.map((e) => [String(e._id), e.count]));
  const subMap = Object.fromEntries(subscriptions.map((s) => [String(s.organizationId), s]));
  const payMap = Object.fromEntries(payments.map((p) => [String(p._id), p.total]));
  const metaMap = Object.fromEntries(metaConns.map((m) => [String(m.organizationId), m]));
  const igMap = Object.fromEntries(igCounts.map((i) => [String(i._id), i.count]));
  const igAutoMap = Object.fromEntries(igAutomationCounts.map((a) => [String(a._id), a.count]));

  const results = [];
  for (const org of orgs) {
    let owner = ownerMap[String(org._id)];
    if (!owner) {
      owner = await User.findOne({ organizationId: org._id }).select('-password -otpHash').lean();
    }

    const sub = subMap[String(org._id)] || null;
    const effective = await resolveEffectiveSubscriptionState(sub);

    const meta = metaMap[String(org._id)];
    const fbPagesCount = meta?.selectedPages?.length || 0;
    const fbFormsCount = (meta?.selectedPages || []).reduce((acc, p) => acc + (p.forms?.length || 0), 0);

    let trialStatus = 'Not Applicable';
    if (sub) {
      if (effective.status === 'trial') trialStatus = 'Active';
      else if (effective.status === 'expired' && !sub.subscriptionStartDate) trialStatus = 'Expired';
      else if (sub.subscriptionStartDate) trialStatus = 'Converted';
    }

    results.push({
      id: org._id,
      ownerId: owner?._id || null,
      businessName: org.name,
      legalName: org.legalName || '',
      ownerName: owner ? `${owner.firstName} ${owner.lastName}`.trim() : 'Unassigned',
      ownerAvatar: owner?.avatar || '',
      email: owner?.email || org.email || '',
      phone: owner?.phone || org.phone || '',
      registrationDate: org.createdAt,
      registrationDateIST: formatDateIST(org.createdAt, true),
      onboardingDate: org.onboardingDate || null,
      onboardingDateIST: org.onboardingDate ? formatDateIST(org.onboardingDate) : null,
      isActive: org.isActive,
      accountStatus: org.isActive ? (owner?.accountStatus || 'active') : 'blocked',
      subscriptionStatus: effective.hasSubscription ? effective.status : 'none',
      trialStatus,
      planName: effective.planName || (sub ? sub.planName : 'No Plan'),
      trialStartDate: sub?.trialStartDate || null,
      trialEndDate: sub?.trialEndDate || null,
      subscriptionStartDate: sub?.subscriptionStartDate || null,
      subscriptionEndDate: sub?.subscriptionEndDate || null,
      expiryDate: effective.expiryDate,
      expiryDateIST: effective.expiryDateIST || '',
      remainingDays: effective.remainingDays,
      scheduledRenewal: effective.scheduledRenewal,
      totalEmployees: empCountMap[String(org._id)] || 0,
      instagramAccountsCount: igMap[String(org._id)] || 0,
      instagramAutomationsCount: igAutoMap[String(org._id)] || 0,
      facebookPagesCount: fbPagesCount,
      facebookFormsCount: fbFormsCount,
      totalPaidAmount: payMap[String(org._id)] || 0,
      facebookStatus: meta?.status || 'DISCONNECTED',
      facebookHealth: meta?.healthStatus || 'UNCHECKED',
    });
  }

  return results;
};

const getOwners = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const skip = (pageNum - 1) * limitNum;

    const { orgQuery, dateRange } = await buildOwnerFilterContext(req.query);

    const allowedSortFields = new Set(['createdAt', 'name', 'email', 'onboardingDate']);
    const safeSortBy = allowedSortFields.has(sortBy) ? sortBy : 'createdAt';
    const safeSortDir = sortOrder === 'asc' ? 1 : -1;

    const [total, orgs] = await Promise.all([
      Organization.countDocuments(orgQuery),
      Organization.find(orgQuery)
        .sort({ [safeSortBy]: safeSortDir })
        .skip(skip)
        .limit(limitNum)
        .lean(),
    ]);

    const enrichedOwners = await enrichOrganizations(orgs);

    const now = new Date();
    const todayRange = resolveIstDateRange({ datePreset: 'today', now });
    const weekRange = resolveIstDateRange({ datePreset: 'this_week', now });
    const monthRange = resolveIstDateRange({ datePreset: 'this_month', now });

    const [
      totalOwners,
      onboardedToday,
      onboardedThisWeek,
      onboardedThisMonth,
      paidUsers,
      freeTrialUsers,
      expiredUsers,
    ] = await Promise.all([
      Organization.countDocuments(),
      Organization.countDocuments({ createdAt: { $gte: todayRange.startDate, $lte: todayRange.endDate } }),
      Organization.countDocuments({ createdAt: { $gte: weekRange.startDate, $lte: weekRange.endDate } }),
      Organization.countDocuments({ createdAt: { $gte: monthRange.startDate, $lte: monthRange.endDate } }),
      Subscription.countDocuments({
        status: 'active',
        $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }],
      }),
      Subscription.countDocuments({ status: 'trial', trialEndDate: { $gt: now } }),
      Subscription.countDocuments({
        $or: [
          { status: 'expired' },
          { status: 'trial', trialEndDate: { $lte: now } },
          { status: 'active', subscriptionEndDate: { $lte: now } },
        ],
      }),
    ]);

    let filteredBreakdown = null;
    if (dateRange.startDate && dateRange.endDate) {
      const matchingOrgIds = await Organization.find(orgQuery).distinct('_id');
      const [fPaid, fTrial, fExpired] = await Promise.all([
        Subscription.countDocuments({
          organizationId: { $in: matchingOrgIds },
          status: 'active',
          $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }],
        }),
        Subscription.countDocuments({
          organizationId: { $in: matchingOrgIds },
          status: 'trial',
          trialEndDate: { $gt: now },
        }),
        Subscription.countDocuments({
          organizationId: { $in: matchingOrgIds },
          $or: [
            { status: 'expired' },
            { status: 'trial', trialEndDate: { $lte: now } },
            { status: 'active', subscriptionEndDate: { $lte: now } },
          ],
        }),
      ]);
      filteredBreakdown = {
        matchedOwners: total,
        paidUsers: fPaid,
        freeTrialUsers: fTrial,
        expiredUsers: fExpired,
      };
    }

    return res.json({
      success: true,
      data: enrichedOwners,
      dateRange,
      summary: {
        totalOwners,
        onboardedToday,
        onboardedThisWeek,
        onboardedThisMonth,
        paidUsers,
        freeTrialUsers,
        expiredUsers,
        matchedCount: total,
        filteredBreakdown,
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

const getOwner360 = async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const org = await Organization.findById(orgId).lean();

    if (!org) {
      return res.status(404).json({ success: false, message: 'Organization not found' });
    }

    const owner =
      (await User.findOne({
        organizationId: orgId,
        role: { $in: OWNER_ROLES },
      })
        .select('-password -otpHash')
        .lean()) || (await User.findOne({ organizationId: orgId }).select('-password -otpHash').lean());

    if (!owner) {
      return res.status(404).json({ success: false, message: 'Owner user record not found' });
    }

    const subDoc = await Subscription.findOne({ organizationId: orgId });
    const effectiveSub = await resolveEffectiveSubscriptionState(subDoc);
    const entitlement = await FeatureEntitlement.findOne({ organizationId: orgId }).lean();

    const [
      employees,
      leadsCount,
      propertiesCount,
      siteVisitsCount,
      bookingsCount,
      metaConnection,
      instagramAccounts,
      instagramAutomations,
      payments,
      tickets,
      auditLogs,
    ] = await Promise.all([
      User.find({ organizationId: orgId })
        .select('-password -otpHash')
        .sort({ createdAt: -1 })
        .lean(),
      Lead.countDocuments({ organizationId: orgId }),
      Property.countDocuments({ organizationId: orgId }),
      SiteVisit.countDocuments({ organizationId: orgId }),
      Booking.countDocuments({ organizationId: orgId }),
      MetaConnection.findOne({ organizationId: orgId })
        .select('-encryptedUserAccessToken -selectedPages.encryptedPageAccessToken')
        .lean(),
      InstagramAccount.find({ organizationId: orgId })
        .select('-encryptedAccessToken -encryptedPageAccessToken')
        .sort({ isDefault: -1, createdAt: -1 })
        .lean(),
      InstagramAutomation.find({ organizationId: orgId })
        .select('instagramAccountId type status stats')
        .lean(),
      SubscriptionPayment.find({ organizationId: orgId })
        .populate('recordedBy', 'fullName email')
        .populate('approvedBy', 'fullName email')
        .sort({ paymentDate: -1 })
        .lean(),
      SupportTicket.find({ organizationId: orgId })
        .sort({ createdAt: -1 })
        .lean(),
      SuperAdminAuditLog.find({ targetOrganizationId: orgId })
        .sort({ timestamp: -1 })
        .limit(30)
        .lean(),
    ]);

    const roleCounts = {};
    employees.forEach((emp) => {
      roleCounts[emp.role] = (roleCounts[emp.role] || 0) + 1;
    });

    const distinctRoles = Array.from(new Set([...ROLE_LIST, ...Object.keys(roleCounts)]));
    const availableRoles = distinctRoles.map((r) => ({
      value: r,
      label: ROLE_LABELS[r] || r.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    }));

    const totalPaidAmount = payments
      .filter((p) => p.status === 'confirmed')
      .reduce((sum, p) => sum + (p.amount || 0), 0);

    const autoStatsByAccount = {};
    for (const auto of instagramAutomations) {
      const accKey = String(auto.instagramAccountId);
      if (!autoStatsByAccount[accKey]) {
        autoStatsByAccount[accKey] = {
          total: 0,
          active: 0,
          inactive: 0,
          dm: 0,
          comment: 0,
          story: 0,
        };
      }
      autoStatsByAccount[accKey].total += 1;
      if (auto.status === 'ACTIVE') autoStatsByAccount[accKey].active += 1;
      else autoStatsByAccount[accKey].inactive += 1;
      if (auto.type === 'DM') autoStatsByAccount[accKey].dm += 1;
      if (auto.type === 'COMMENT') autoStatsByAccount[accKey].comment += 1;
      if (auto.type === 'STORY') autoStatsByAccount[accKey].story += 1;
    }

    const safeInstagramAccounts = instagramAccounts.map((acc) => {
      const st = autoStatsByAccount[String(acc._id)] || {
        total: 0,
        active: 0,
        inactive: 0,
        dm: 0,
        comment: 0,
        story: 0,
      };
      return {
        _id: acc._id,
        instagramUserId: acc.instagramUserId,
        username: acc.username,
        name: acc.name || acc.username,
        profilePictureUrl: acc.profilePictureUrl || '',
        accountType: acc.accountType,
        integrationMethod: acc.integrationMethod,
        status: acc.status,
        permissionsStatus: acc.permissionsStatus,
        webhookSubscriptionStatus: acc.webhookSubscriptionStatus,
        connectedAt: acc.connectedAt || acc.createdAt,
        lastSyncedAt: acc.lastSyncedAt,
        lastSyncStatus: acc.lastSyncStatus,
        lastErrorMessage: acc.lastErrorMessage || '',
        facebookPageName: acc.facebookPageName || '',
        ownerName: `${owner.firstName} ${owner.lastName}`.trim(),
        organizationName: org.name,
        organizationId: org._id,
        subscriptionType: effectiveSub.status === 'active' ? 'Paid' : effectiveSub.status === 'trial' ? 'Free Trial' : 'Expired',
        automations: st,
      };
    });

    const safeMeta = metaConnection
      ? {
          status: metaConnection.status,
          healthStatus: metaConnection.healthStatus,
          healthDetails: metaConnection.healthDetails,
          facebookUserName: metaConnection.facebookUserName,
          connectedAt: metaConnection.createdAt,
          connectedPagesCount: metaConnection.selectedPages?.length || 0,
          pages: (metaConnection.selectedPages || []).map((p) => ({
            pageId: p.pageId,
            pageName: p.pageName,
            pageCategory: p.pageCategory || '',
            isSubscribedToWebhook: p.isSubscribedToWebhook,
            webhookSubscriptionStatus: p.webhookSubscriptionStatus,
            lastSyncedAt: p.lastSyncedAt,
            formsCount: p.forms?.length || 0,
            forms: (p.forms || []).map((f) => ({
              formId: f.formId,
              formName: f.formName,
              status: f.status,
              leadsCount: f.leadsCount,
              lastSyncedAt: f.lastSyncedAt,
            })),
          })),
          totalLeadsImported: metaConnection.totalLeadsImported || 0,
          lastSyncAt: metaConnection.lastSyncAt,
          lastSyncStatus: metaConnection.lastSyncStatus,
          lastErrorMessage: metaConnection.lastErrorMessage || '',
        }
      : null;

    const subscriptionPayload = subDoc
      ? {
          ...subDoc.toObject(),
          remainingDays: effectiveSub.remainingDays,
          isExpired: effectiveSub.isExpired,
          expiryDate: effectiveSub.expiryDate,
          expiryDateIST: effectiveSub.expiryDateIST,
        }
      : null;

    return res.json({
      success: true,
      data: {
        organization: org,
        owner,
        subscription: subscriptionPayload,
        entitlements: entitlement,
        stats: {
          totalEmployees: employees.filter((e) => !OWNER_ROLES.includes(e.role)).length,
          totalRoles: Object.keys(roleCounts).length,
          roleDistribution: roleCounts,
          totalLeads: leadsCount,
          totalProperties: propertiesCount,
          totalSiteVisits: siteVisitsCount,
          totalBookings: bookingsCount,
          totalInstagramAccounts: safeInstagramAccounts.length,
          totalFacebookPages: safeMeta?.connectedPagesCount || 0,
          totalPaidAmount,
          paymentsCount: payments.length,
          ticketsCount: tickets.length,
        },
        instagramAccounts: safeInstagramAccounts,
        metaIntegration: safeMeta,
        employees,
        availableRoles,
        payments,
        tickets,
        auditLogs,
      },
    });
  } catch (err) {
    next(err);
  }
};

const updateOwner = async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const { businessName, legalName, phone, address, onboardingDate } = req.body;

    const org = await Organization.findById(orgId);
    if (!org) {
      return res.status(404).json({ success: false, message: 'Organization not found' });
    }

    if (businessName) org.name = businessName.trim();
    if (legalName !== undefined) org.legalName = legalName.trim();
    if (phone !== undefined) org.phone = phone.trim();
    if (address) org.address = { ...org.address, ...address };
    if (onboardingDate !== undefined) {
      org.onboardingDate = onboardingDate ? new Date(onboardingDate) : null;
    }

    await org.save();
    await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'OWNER_UPDATED', org._id, null, { updates: req.body }, req);

    return res.json({
      success: true,
      message: 'Business information updated successfully',
      data: org,
    });
  } catch (err) {
    next(err);
  }
};

const toggleOwnerStatus = async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const { action, reason } = req.body;

    if (!action || !['block', 'unblock', 'suspend', 'reactivate'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Valid action is required: "block", "unblock", "suspend", or "reactivate".',
      });
    }

    if (!reason || reason.trim().length < 5) {
      return res.status(400).json({
        success: false,
        message: 'A detailed reason (at least 5 characters) is required for this action.',
      });
    }

    const org = await Organization.findById(orgId);
    if (!org) {
      return res.status(404).json({ success: false, message: 'Organization not found' });
    }

    const isBlocking = action === 'block' || action === 'suspend';
    const targetStatus = isBlocking ? 'suspended' : 'active';

    org.isActive = !isBlocking;
    await org.save();

    const users = await User.find({ organizationId: orgId });
    let affectedCount = 0;

    for (const u of users) {
      if (!isBlocking && u.individualBlock?.isBlocked) {
        continue;
      }

      u.isActive = !isBlocking;
      u.accountStatus = targetStatus;
      u.statusChangeReason = reason.trim();
      u.statusChangedAt = new Date();
      u.tokenVersion += 1;
      await u.save();
      affectedCount += 1;
    }

    const auditAction = isBlocking ? 'OWNER_BLOCKED' : 'OWNER_UNBLOCKED';
    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      auditAction,
      org._id,
      null,
      { action, reason, affectedUsersCount: affectedCount },
      req
    );

    await emitSuperAdminNotification({
      title: `Owner ${isBlocking ? 'Blocked' : 'Unblocked'}: ${org.name}`,
      message: `${org.name} was ${isBlocking ? 'blocked' : 'unblocked'} by ${req.superAdmin.fullName}. Reason: ${reason.trim()}`,
      category: 'account_status',
      soundType: 'alert',
      organizationId: org._id,
      linkUrl: `/superadmin/owners/${org._id}`,
    });

    return res.json({
      success: true,
      message: `Organization ${isBlocking ? 'blocked' : 'unblocked'} successfully. ${
        isBlocking
          ? 'Owner and all employee access has been restricted.'
          : 'Owner and eligible employee access has been restored (individually blocked employees remain blocked).'
      }`,
      isActive: org.isActive,
      accountStatus: targetStatus,
    });
  } catch (err) {
    next(err);
  }
};

const toggleEmployeeStatus = async (req, res, next) => {
  try {
    const { id: orgId, employeeId } = req.params;
    const { action, reason } = req.body;

    if (!action || !['block', 'unblock'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Valid action is required: "block" or "unblock".',
      });
    }

    if (!reason || reason.trim().length < 5) {
      return res.status(400).json({
        success: false,
        message: 'A detailed reason (at least 5 characters) is required for employee blocking/unblocking.',
      });
    }

    const org = await Organization.findById(orgId).select('name isActive').lean();
    if (!org) {
      return res.status(404).json({ success: false, message: 'Organization not found' });
    }

    const employee = await User.findOne({ _id: employeeId, organizationId: orgId });
    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found in this organization' });
    }

    if (OWNER_ROLES.includes(employee.role)) {
      return res.status(400).json({
        success: false,
        message: 'Use the Owner block/unblock control to restrict or restore the Organization Owner.',
      });
    }

    const isBlocking = action === 'block';

    if (isBlocking) {
      employee.individualBlock = {
        isBlocked: true,
        reason: reason.trim(),
        blockedBy: req.superAdmin._id,
        blockedAt: new Date(),
      };
      employee.isActive = false;
      employee.accountStatus = 'suspended';
      employee.statusChangeReason = reason.trim();
      employee.statusChangedAt = new Date();
      employee.tokenVersion += 1;
    } else {
      employee.individualBlock = {
        isBlocked: false,
        reason: '',
        blockedBy: null,
        blockedAt: null,
      };
      employee.isActive = org.isActive !== false;
      employee.accountStatus = org.isActive !== false ? 'active' : 'suspended';
      employee.statusChangeReason = reason.trim();
      employee.statusChangedAt = new Date();
      employee.tokenVersion += 1;
    }

    await employee.save();

    const auditAction = isBlocking ? 'EMPLOYEE_BLOCKED' : 'EMPLOYEE_UNBLOCKED';
    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      auditAction,
      orgId,
      employee._id,
      {
        employeeEmail: employee.email,
        employeeRole: employee.role,
        reason: reason.trim(),
        ownerIsActive: org.isActive,
      },
      req,
      'User'
    );

    return res.json({
      success: true,
      message: isBlocking
        ? `Employee ${employee.firstName} ${employee.lastName} blocked successfully.`
        : org.isActive === false
        ? `Employee individual block removed, but access remains restricted because the Owner is currently blocked.`
        : `Employee ${employee.firstName} ${employee.lastName} unblocked successfully.`,
      data: {
        _id: employee._id,
        isActive: employee.isActive,
        accountStatus: employee.accountStatus,
        individualBlock: employee.individualBlock,
      },
    });
  } catch (err) {
    next(err);
  }
};

const getOwnerEmployees = async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const {
      search = '',
      role = '',
      accountStatus = '',
      excludeOwner = '',
      datePreset = '',
      month = '',
      year = '',
      fromDate = '',
      toDate = '',
      sortBy = 'createdAt',
      sortOrder = 'desc',
      page = '',
      limit = '',
    } = req.query;

    const query = { organizationId: orgId };
    if (role) {
      query.role = role;
    } else if (excludeOwner === 'true') {
      query.role = { $nin: OWNER_ROLES };
    }

    if (accountStatus === 'blocked') {
      query['individualBlock.isBlocked'] = true;
    } else if (accountStatus) {
      query.accountStatus = accountStatus;
    }

    const { startDate, endDate } = resolveIstDateRange({
      datePreset,
      month,
      year,
      fromDate,
      toDate,
    });
    if (startDate && endDate) {
      query.createdAt = { $gte: startDate, $lte: endDate };
    }

    if (search && search.trim()) {
      const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { phone: regex },
        { employeeId: regex },
        { department: regex },
        { designation: regex },
      ];
    }

    const allowedSort = new Set(['createdAt', 'updatedAt', 'firstName', 'role', 'accountStatus']);
    const safeSort = allowedSort.has(sortBy) ? sortBy : 'createdAt';
    const safeDir = sortOrder === 'asc' ? 1 : -1;

    const hasPagination = Boolean(page || limit);
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 50, 200);

    let cursor = User.find(query)
      .select('-password -otpHash')
      .populate('reportingTo', 'firstName lastName role employeeId')
      .sort({ [safeSort]: safeDir });

    if (hasPagination) {
      cursor = cursor.skip((pageNum - 1) * limitNum).limit(limitNum);
    }

    const [employees, total, orgDistinctRoles] = await Promise.all([
      cursor.lean(),
      User.countDocuments(query),
      User.distinct('role', { organizationId: orgId }),
    ]);

    const distinctRoles = Array.from(new Set([...ROLE_LIST, ...orgDistinctRoles]));
    const availableRoles = distinctRoles.map((r) => ({
      value: r,
      label: ROLE_LABELS[r] || r.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    }));

    return res.json({
      success: true,
      data: employees,
      availableRoles,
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

const getAllUsers = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 15,
      search = '',
      role = '',
      organizationId = '',
      accountStatus = '',
      datePreset = '',
      month = '',
      year = '',
      fromDate = '',
      toDate = '',
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 15, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (organizationId) query.organizationId = organizationId;
    if (role) query.role = role;
    if (accountStatus === 'blocked') {
      query['individualBlock.isBlocked'] = true;
    } else if (accountStatus) {
      query.accountStatus = accountStatus;
    }

    const { startDate, endDate, filterType, label } = resolveIstDateRange({
      datePreset,
      month,
      year,
      fromDate,
      toDate,
    });
    if (startDate && endDate) {
      query.createdAt = { $gte: startDate, $lte: endDate };
    }

    if (search && search.trim()) {
      const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matchingOrgs = await Organization.find({ name: regex }).select('_id').lean();
      const orgIds = matchingOrgs.map((o) => o._id);
      query.$or = [
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { phone: regex },
        { employeeId: regex },
        ...(orgIds.length > 0 ? [{ organizationId: { $in: orgIds } }] : []),
      ];
    }

    const allowedSort = new Set(['createdAt', 'updatedAt', 'firstName', 'role', 'accountStatus']);
    const safeSort = allowedSort.has(sortBy) ? sortBy : 'createdAt';
    const safeDir = sortOrder === 'asc' ? 1 : -1;

    const [total, users, roleCountsAgg, allDistinctRoles, superAdmins] = await Promise.all([
      User.countDocuments(query),
      User.find(query)
        .select('-password -otpHash')
        .populate('organizationId', 'name isActive email')
        .populate('reportingTo', 'firstName lastName role')
        .sort({ [safeSort]: safeDir })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      User.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]),
      User.distinct('role'),
      SuperAdmin.find()
        .select('fullName email phone avatar role accountStatus lastLoginAt createdAt')
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    const roleCounts = Object.fromEntries(roleCountsAgg.map((r) => [r._id, r.count]));
    const distinctRoles = Array.from(new Set([...ROLE_LIST, ...allDistinctRoles]));
    const availableRoles = distinctRoles.map((r) => ({
      value: r,
      label: ROLE_LABELS[r] || r.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      count: roleCounts[r] || 0,
    }));

    return res.json({
      success: true,
      data: users,
      availableRoles,
      roleCounts,
      superAdmins,
      dateRange: { startDate, endDate, filterType, label },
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

module.exports = {
  buildOwnerFilterContext,
  enrichOrganizations,
  getOwners,
  getOwner360,
  updateOwner,
  toggleOwnerStatus,
  toggleEmployeeStatus,
  getOwnerEmployees,
  getAllUsers,
};

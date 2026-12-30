const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Lead = require('../../models/Lead');
const MetaConnection = require('../../models/MetaConnection');
const Subscription = require('../../models/Subscription');
const SubscriptionPayment = require('../../models/SubscriptionPayment');
const FeatureEntitlement = require('../../models/FeatureEntitlement');
const SuperAdmin = require('../../models/SuperAdmin');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');
const SupportTicket = require('../../models/SupportTicket');
<<<<<<< Updated upstream
=======
const { ROLE_LIST, ROLE_LABELS } = require('../../constants/roles');
const { resolveIstDateRange, formatDateIST } = require('../../utils/istDate');
const { resolveEffectiveSubscriptionState } = require('../../services/subscriptionService');
const { emitSuperAdminNotification } = require('../../services/superAdminNotificationService');
>>>>>>> Stashed changes

const logAudit = async (adminId, adminName, action, targetOrgId, targetUserId, details = {}, req = null) => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      targetOrganizationId: targetOrgId,
      targetUserId,
      entityType: 'Organization',
      entityId: String(targetOrgId || ''),
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Owner log error:', err.message);
  }
};

const ensureSubscriptionAndEntitlements = async (org, owner) => {
  let sub = await Subscription.findOne({ organizationId: org._id });
  if (!sub) {
    const trialStart = org.createdAt || new Date();
    const trialEnd = new Date(new Date(trialStart).getTime() + 60 * 24 * 60 * 60 * 1000);
    const isPast = trialEnd.getTime() < Date.now();

    sub = await Subscription.create({
      organizationId: org._id,
      ownerId: owner._id,
      planName: '60_DAY_TRIAL',
      status: isPast ? 'expired' : 'trial',
      trialStartDate: trialStart,
      trialEndDate: trialEnd,
      statusHistory: [
        {
          status: isPast ? 'expired' : 'trial',
          reason: 'Initial 60-day trial provisioned',
          changedByName: 'System Provisioning',
        },
      ],
    });
  }

  let entitlement = await FeatureEntitlement.findOne({ organizationId: org._id });
  if (!entitlement) {
    entitlement = await FeatureEntitlement.create({
      organizationId: org._id,
      ownerId: owner._id,
      facebookModuleEnabled: true,
      leadManagementEnabled: true,
      followUpAutomationEnabled: true,
      employeeManagementEnabled: true,
      businessManagementEnabled: true,
      reportsAnalyticsEnabled: true,
    });
  }

  return { sub, entitlement };
};

const getOwners = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = '',
      status = '',
      subscriptionStatus = '',
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (status === 'active') query.isActive = true;
    if (status === 'suspended' || status === 'blocked') query.isActive = false;

    if (search) {
      const regex = new RegExp(search, 'i');
      query.$or = [
        { name: regex },
        { legalName: regex },
        { email: regex },
        { phone: regex },
      ];
    }

    const total = await Organization.countDocuments(query);
    const orgs = await Organization.find(query)
      .sort({ [sortBy]: sortOrder === 'asc' ? 1 : -1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    const orgIds = orgs.map((o) => o._id);

    const [owners, employeeCounts, subscriptions, payments, metaConns] = await Promise.all([
      User.find({
        organizationId: { $in: orgIds },
        role: { $in: ['owner', 'managing_director', 'md'] },
      }).lean(),
      User.aggregate([
        { $match: { organizationId: { $in: orgIds }, role: { $nin: ['owner', 'managing_director', 'md'] } } },
        { $group: { _id: '$organizationId', count: { $sum: 1 } } },
      ]),
      Subscription.find({ organizationId: { $in: orgIds } }).lean(),
      SubscriptionPayment.aggregate([
        { $match: { organizationId: { $in: orgIds }, status: 'confirmed' } },
        { $group: { _id: '$organizationId', total: { $sum: '$amount' } } },
      ]),
      MetaConnection.find({ organizationId: { $in: orgIds } })
        .select('organizationId status healthStatus totalLeadsImported')
        .lean(),
    ]);

    const ownerMap = Object.fromEntries(owners.map((u) => [String(u.organizationId), u]));
    const empCountMap = Object.fromEntries(employeeCounts.map((e) => [String(e._id), e.count]));
    const subMap = Object.fromEntries(subscriptions.map((s) => [String(s.organizationId), s]));
    const payMap = Object.fromEntries(payments.map((p) => [String(p._id), p.total]));
    const metaMap = Object.fromEntries(metaConns.map((m) => [String(m.organizationId), m]));

    const enrichedOwners = await Promise.all(
      orgs.map(async (org) => {
        let owner = ownerMap[String(org._id)];
        if (!owner) {
          owner = await User.findOne({ organizationId: org._id }).lean();
        }

        let sub = subMap[String(org._id)];
        if (!sub && owner) {
          const ensured = await ensureSubscriptionAndEntitlements(org, owner);
          sub = ensured.sub;
        }

        const remainingDays = sub
          ? Math.max(0, Math.ceil((new Date(sub.status === 'trial' ? sub.trialEndDate : sub.subscriptionEndDate || sub.trialEndDate).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
          : 0;

        return {
          id: org._id,
          ownerId: owner?._id,
          businessName: org.name,
          legalName: org.legalName,
          ownerName: owner ? `${owner.firstName} ${owner.lastName}`.trim() : 'Unassigned',
          email: org.email || owner?.email || '',
          phone: org.phone || owner?.phone || '',
          registrationDate: org.createdAt,
          isActive: org.isActive,
          accountStatus: owner?.accountStatus || (org.isActive ? 'active' : 'suspended'),
          subscriptionStatus: sub?.status || 'trial',
          planName: sub?.planName || '60_DAY_TRIAL',
          trialStartDate: sub?.trialStartDate || org.createdAt,
          trialEndDate: sub?.trialEndDate,
          remainingDays,
          totalEmployees: empCountMap[String(org._id)] || 0,
          totalPaidAmount: payMap[String(org._id)] || 0,
          facebookStatus: metaMap[String(org._id)]?.status || 'DISCONNECTED',
          facebookHealth: metaMap[String(org._id)]?.healthStatus || 'UNCHECKED',
        };
      })
    );

    const filtered = subscriptionStatus
      ? enrichedOwners.filter((o) => o.subscriptionStatus === subscriptionStatus)
      : enrichedOwners;

    return res.json({
      success: true,
      data: filtered,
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

const getOwner360 = async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const org = await Organization.findById(orgId).lean();

    if (!org) {
      return res.status(404).json({ success: false, message: 'Organization not found' });
    }

    const owner = await User.findOne({
      organizationId: orgId,
      role: { $in: ['owner', 'managing_director', 'md'] },
    }).lean() || await User.findOne({ organizationId: orgId }).lean();

    if (!owner) {
      return res.status(404).json({ success: false, message: 'Owner user record not found' });
    }

    const { sub, entitlement } = await ensureSubscriptionAndEntitlements(org, owner);

    const [
      employees,
      leadsCount,
      metaConnection,
      payments,
      tickets,
      auditLogs,
    ] = await Promise.all([
      User.find({ organizationId: orgId })
        .select('-password -otpHash')
        .sort({ createdAt: -1 })
        .lean(),
      Lead.countDocuments({ organizationId: orgId }),
      MetaConnection.findOne({ organizationId: orgId })
        .select('-encryptedUserAccessToken')
        .lean(),
      SubscriptionPayment.find({ organizationId: orgId })
        .populate('recordedBy', 'fullName email')
        .sort({ paymentDate: -1 })
        .lean(),
      SupportTicket.find({ organizationId: orgId })
        .sort({ createdAt: -1 })
        .lean(),
      SuperAdminAuditLog.find({ targetOrganizationId: orgId })
        .sort({ timestamp: -1 })
        .limit(20)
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

    const safeMeta = metaConnection
      ? {
          status: metaConnection.status,
          healthStatus: metaConnection.healthStatus,
          facebookUserName: metaConnection.facebookUserName,
          connectedPagesCount: metaConnection.selectedPages?.length || 0,
          pages: (metaConnection.selectedPages || []).map((p) => ({
            pageId: p.pageId,
            pageName: p.pageName,
            isSubscribedToWebhook: p.isSubscribedToWebhook,
            formsCount: p.forms?.length || 0,
            forms: (p.forms || []).map((f) => ({
              formId: f.formId,
              formName: f.formName,
              leadsCount: f.leadsCount,
            })),
          })),
          totalLeadsImported: metaConnection.totalLeadsImported || 0,
          lastSyncAt: metaConnection.lastSyncAt,
          lastSyncStatus: metaConnection.lastSyncStatus,
        }
      : null;

    return res.json({
      success: true,
      data: {
        organization: org,
        owner,
        subscription: sub,
        entitlements: entitlement,
        stats: {
          totalEmployees: employees.filter((e) => !['owner', 'managing_director', 'md'].includes(e.role)).length,
          totalRoles: Object.keys(roleCounts).length,
          roleDistribution: roleCounts,
          totalLeads: leadsCount,
          totalPaidAmount,
          paymentsCount: payments.length,
          ticketsCount: tickets.length,
        },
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
    const { businessName, legalName, phone, address } = req.body;

    const org = await Organization.findById(orgId);
    if (!org) {
      return res.status(404).json({ success: false, message: 'Organization not found' });
    }

    if (businessName) org.name = businessName.trim();
    if (legalName !== undefined) org.legalName = legalName.trim();
    if (phone !== undefined) org.phone = phone.trim();
    if (address) org.address = { ...org.address, ...address };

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
    for (const u of users) {
      u.isActive = !isBlocking;
      u.accountStatus = targetStatus;
      u.statusChangeReason = reason.trim();
      u.statusChangedAt = new Date();
      u.tokenVersion += 1; // FORCES IMMEDIATE SESSION INVALIDATION IN OWNER APP
      await u.save();
    }

    const auditAction = isBlocking ? 'OWNER_BLOCKED' : 'OWNER_UNBLOCKED';
    await logAudit(req.superAdmin._id, req.superAdmin.fullName, auditAction, org._id, null, { action, reason, affectedUsersCount: users.length }, req);

    return res.json({
      success: true,
      message: `Organization and all associated accounts successfully ${isBlocking ? 'suspended' : 'reactivated'}. Active sessions invalidated.`,
      isActive: org.isActive,
      accountStatus: targetStatus,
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
  getOwners,
  getOwner360,
  updateOwner,
  toggleOwnerStatus,
  getOwnerEmployees,
  getAllUsers,
};

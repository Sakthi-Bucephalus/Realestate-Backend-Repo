const Subscription = require('../../models/Subscription');
const Organization = require('../../models/Organization');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');

const { getPlatformSettings, addDurationToDate, resolveEffectiveSubscriptionState } = require('../../services/subscriptionService');
const { formatDateIST, resolveIstDateRange } = require('../../utils/istDate');


const logAudit = async (adminId, adminName, action, targetOrgId, details = {}, req = null) => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      targetOrganizationId: targetOrgId,
      entityType: 'Subscription',
      entityId: String(targetOrgId || ''),
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Sub log error:', err.message);
  }
};

const getSubscriptions = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      status = '',
      planName = '',
      search = '',
      datePreset = '',
      month = '',
      year = '',
      fromDate = '',
      toDate = '',
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const skip = (pageNum - 1) * limitNum;

    const now = new Date();
    const andClauses = [];

    if (status === 'trial') {
      andClauses.push({ status: 'trial', trialEndDate: { $gt: now } });
    } else if (status === 'active') {
      andClauses.push({
        status: 'active',
        $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }],
      });
    } else if (status === 'expired') {
      andClauses.push({
        $or: [
          { status: 'expired' },
          { status: 'trial', trialEndDate: { $lte: now } },
          { status: 'active', subscriptionEndDate: { $lte: now } },
        ],
      });
    } else if (status === 'pending' || status === 'payment_pending') {
      andClauses.push({ status: 'payment_pending' });
    } else if (status) {
      andClauses.push({ status });
    }

    if (planName) andClauses.push({ planName });

    const { startDate, endDate, filterType, label } = resolveIstDateRange({
      datePreset,
      month,
      year,
      fromDate,
      toDate,
    });
    if (startDate && endDate) {
      andClauses.push({
        $or: [
          { subscriptionStartDate: { $gte: startDate, $lte: endDate } },
          { trialStartDate: { $gte: startDate, $lte: endDate } },
          { createdAt: { $gte: startDate, $lte: endDate } },
        ],
      });
    }

    if (search && search.trim()) {
      const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matchingOrgs = await Organization.find({
        $or: [{ name: regex }, { email: regex }, { phone: regex }],
      })
        .select('_id')
        .lean();
      const orgIds = matchingOrgs.map((o) => o._id);
      andClauses.push({
        $or: [{ organizationId: { $in: orgIds } }, { planName: regex }],
      });
    }

    const query = andClauses.length > 0 ? { $and: andClauses } : {};
    const allowedSort = new Set(['createdAt', 'subscriptionEndDate', 'trialEndDate', 'price', 'status']);
    const safeSort = allowedSort.has(sortBy) ? sortBy : 'createdAt';
    const safeDir = sortOrder === 'asc' ? 1 : -1;

    const total = await Subscription.countDocuments(query);
    const subscriptions = await Subscription.find(query)
      .populate('organizationId', 'name legalName email phone isActive')
      .populate('ownerId', 'firstName lastName email phone avatar')
      .sort({ [safeSort]: safeDir })
      .skip(skip)
      .limit(limitNum)
      .lean();

    const enriched = [];
    for (const sub of subscriptions) {
      const eff = await resolveEffectiveSubscriptionState(sub, now);
      let trialStatus = 'Not Applicable';
      if (eff.status === 'trial') trialStatus = 'Active';
      else if (eff.status === 'expired' && !sub.subscriptionStartDate) trialStatus = 'Expired';
      else if (sub.subscriptionStartDate) trialStatus = 'Converted';

      const renewalStatus = sub.scheduledRenewal?.isScheduled ? 'Scheduled' : 'None';

      enriched.push({
        ...sub,
        effectiveStatus: eff.status,
        remainingDays: eff.remainingDays,
        isExpired: eff.isExpired,
        expiryDate: eff.expiryDate,
        expiryDateIST: eff.expiryDateIST,
        trialStatus,
        renewalStatus,
      });
    }

    return res.json({
      success: true,
      data: enriched,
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

const extendTrial = async (req, res, next) => {
  try {
    const { subscriptionId, additionalDays, newExpiryDate, reason } = req.body;

    if (!subscriptionId) {
      return res.status(400).json({ success: false, message: 'Subscription ID is required.' });
    }

    const sub = await Subscription.findById(subscriptionId);
    if (!sub) {
      return res.status(404).json({ success: false, message: 'Subscription record not found.' });
    }

    let calculatedEnd;
    if (newExpiryDate) {
      calculatedEnd = new Date(newExpiryDate);
    } else if (additionalDays) {
      const currentEnd = sub.trialEndDate && new Date(sub.trialEndDate).getTime() > Date.now()
        ? new Date(sub.trialEndDate)
        : new Date();
      calculatedEnd = new Date(currentEnd.getTime() + parseInt(additionalDays, 10) * 24 * 60 * 60 * 1000);
    } else {
      return res.status(400).json({
        success: false,
        message: 'Please provide either additionalDays (e.g. 15, 30) or a newExpiryDate.',
      });
    }

    sub.trialEndDate = calculatedEnd;
    sub.status = 'trial';
    sub.statusHistory.unshift({
      status: 'trial',
      reason: reason || `Trial extended until ${calculatedEnd.toISOString().split('T')[0]}`,
      changedBy: req.superAdmin._id,
      changedByName: req.superAdmin.fullName,
      changedAt: new Date(),
    });

    await sub.save();
    await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'TRIAL_EXTENDED', sub.organizationId, { additionalDays, newExpiryDate: calculatedEnd, reason }, req);

    return res.json({
      success: true,
      message: `Trial successfully extended until ${calculatedEnd.toLocaleDateString()}.`,
      data: sub,
    });
  } catch (err) {
    next(err);
  }
};

const expireTrial = async (req, res, next) => {
  try {
    const { subscriptionId, reason } = req.body;

    const sub = await Subscription.findById(subscriptionId);
    if (!sub) {
      return res.status(404).json({ success: false, message: 'Subscription record not found.' });
    }

    sub.status = 'expired';
    sub.trialEndDate = new Date(Date.now() - 1000);
    sub.statusHistory.unshift({
      status: 'expired',
      reason: reason || 'Trial manually expired by Super Admin',
      changedBy: req.superAdmin._id,
      changedByName: req.superAdmin.fullName,
      changedAt: new Date(),
    });

    await sub.save();
    await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'TRIAL_EXPIRED', sub.organizationId, { reason }, req);

    return res.json({
      success: true,
      message: 'Trial has been manually expired.',
      data: sub,
    });
  } catch (err) {
    next(err);
  }
};

const activateSubscription = async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    const {
      subscriptionId,
      planName = settings.planName || 'LevoraLead Pro',
      durationMonths = 0,
      durationDays = 0,
      price = settings.price || 0,
      billingCycle = 'monthly',
      reason,
    } = req.body;

    const sub = await Subscription.findById(subscriptionId);
    if (!sub) {
      return res.status(404).json({ success: false, message: 'Subscription not found' });
    }

    const now = new Date();
    await resolveEffectiveSubscriptionState(sub, now);

    const spec = {
      durationDays:
        parseInt(durationDays, 10) > 0
          ? parseInt(durationDays, 10)
          : !(parseInt(durationMonths, 10) > 0) && settings.durationUnit === 'days'
          ? settings.durationValue
          : 0,
      durationMonths:
        parseInt(durationDays, 10) > 0
          ? 0
          : parseInt(durationMonths, 10) > 0
          ? parseInt(durationMonths, 10)
          : settings.durationUnit === 'months'
          ? settings.durationValue
          : 1,
    };

    let startDate = now;
    let endDate;
    if (sub.status === 'active' && sub.subscriptionEndDate && new Date(sub.subscriptionEndDate) > now && settings.earlyRenewalPreserveDays) {
      startDate = new Date(sub.subscriptionEndDate);
      endDate = addDurationToDate(startDate, spec);
      sub.scheduledRenewal = {
        isScheduled: true,
        planName,
        startDate,
        endDate,
        durationDays: spec.durationDays,
        durationMonths: spec.durationMonths,
        price,
        paymentId: null,
      };
    } else {
      endDate = addDurationToDate(startDate, spec);
      sub.status = 'active';
      sub.planName = planName;
      sub.subscriptionStartDate = startDate;
      sub.subscriptionEndDate = endDate;
      sub.durationDays = spec.durationDays;
      sub.billingCycle = billingCycle;
      sub.price = price;
      sub.lastReminderSentForExpiry = { expiryTimestamp: 0, daysSent: [] };
    }

    sub.statusHistory.unshift({
      status: 'active',
      reason: reason || `Subscription activated for ${planName} until ${formatDateIST(endDate)}`,
      changedBy: req.superAdmin._id,
      changedByName: req.superAdmin.fullName,
      changedAt: now,
    });

    await sub.save();
    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'SUBSCRIPTION_ACTIVATED',
      sub.organizationId,
      { planName, durationMonths: spec.durationMonths, durationDays: spec.durationDays, price, billingCycle, reason },
      req
    );

    return res.json({
      success: true,
      message: `Subscription successfully activated for plan "${planName}" until ${formatDateIST(endDate)}.`,
      data: sub,
    });
  } catch (err) {
    next(err);
  }
};

const toggleSubscriptionStatus = async (req, res, next) => {
  try {
    const { subscriptionId, action, reason } = req.body;

    const sub = await Subscription.findById(subscriptionId);
    if (!sub) {
      return res.status(404).json({ success: false, message: 'Subscription not found' });
    }

    const isSuspending = action === 'suspend';
    sub.status = isSuspending ? 'suspended' : 'active';

    sub.statusHistory.unshift({
      status: sub.status,
      reason: reason || `Subscription manually ${isSuspending ? 'suspended' : 'reactivated'}`,
      changedBy: req.superAdmin._id,
      changedByName: req.superAdmin.fullName,
      changedAt: new Date(),
    });

    await sub.save();
    const auditAction = isSuspending ? 'SUBSCRIPTION_SUSPENDED' : 'SUBSCRIPTION_REACTIVATED';
    await logAudit(req.superAdmin._id, req.superAdmin.fullName, auditAction, sub.organizationId, { action, reason }, req);

    return res.json({
      success: true,
      message: `Subscription successfully ${isSuspending ? 'suspended' : 'reactivated'}.`,
      data: sub,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getSubscriptions,
  extendTrial,
  expireTrial,
  activateSubscription,
  toggleSubscriptionStatus,
};

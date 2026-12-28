const PlatformSettings = require('../models/PlatformSettings');
const Subscription = require('../models/Subscription');
const SubscriptionPayment = require('../models/SubscriptionPayment');
const FeatureEntitlement = require('../models/FeatureEntitlement');
const Organization = require('../models/Organization');
const User = require('../models/User');
const Notification = require('../models/Notification');
const { ROLES } = require('../constants/roles');
const { MODULE_LIST } = require('../constants/modules');
const { emitSuperAdminNotification } = require('./superAdminNotificationService');
const { broadcastToOrganization } = require('./realtimeService');
const { formatDateIST, getRemainingCalendarDaysIST } = require('../utils/istDate');

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Retrieve or initialize singleton PlatformSettings document.
 */
const getPlatformSettings = async () => {
  let settings = await PlatformSettings.findOne({ key: 'default' });
  if (!settings) {
    try {
      settings = await PlatformSettings.create({ key: 'default' });
    } catch (err) {
      if (err.code === 11000) {
        settings = await PlatformSettings.findOne({ key: 'default' });
      } else {
        throw err;
      }
    }
  }
  return settings;
};

/**
 * Add duration (days or months) to a base Date without mutating baseDate.
 */
const addDurationToDate = (baseDate, { durationDays = 0, durationMonths = 0 } = {}) => {
  const result = new Date(baseDate);
  const days = parseInt(durationDays, 10) || 0;
  const months = parseInt(durationMonths, 10) || 0;

  if (days > 0) {
    return new Date(result.getTime() + days * DAY_MS);
  }
  if (months > 0) {
    result.setMonth(result.getMonth() + months);
    return result;
  }
  return new Date(result.getTime() + 30 * DAY_MS);
};

/**
 * Provision a 30-day (or configured) free trial strictly for newly registered Owners.
 * Guarantees at most ONE free trial per organization/owner and prevents duplicate activation.
 */
const provisionNewOwnerTrial = async ({
  organizationId,
  ownerId,
  performedByName = 'System Provisioning',
}) => {
  const org = await Organization.findById(organizationId);
  if (!org) {
    throw new Error('Organization not found for trial provisioning.');
  }

  const existingSub = await Subscription.findOne({ organizationId });
  if (existingSub) {
    return { subscription: existingSub, created: false, reason: 'Subscription already exists' };
  }

  if (org.hasUsedFreeTrial) {
    return { subscription: null, created: false, reason: 'Free trial already used by this Owner' };
  }

  const settings = await getPlatformSettings();
  const trialDays = Math.max(1, parseInt(settings.freeTrialDays, 10) || 30);
  const planName = settings.freeTrialPlanName || `${trialDays}_DAY_FREE_TRIAL`;
  const trialStart = new Date();
  const trialEnd = new Date(trialStart.getTime() + trialDays * DAY_MS);

  const subscription = await Subscription.create({
    organizationId,
    ownerId,
    planName,
    status: 'trial',
    hasUsedFreeTrial: true,
    trialStartDate: trialStart,
    trialEndDate: trialEnd,
    durationDays: trialDays,
    billingCycle: 'custom',
    price: 0,
    currency: settings.currency || 'INR',
    statusHistory: [
      {
        status: 'trial',
        reason: `Automatic ${trialDays}-day free trial provisioned on Owner registration`,
        changedByName: performedByName,
        changedAt: new Date(),
      },
    ],
  });

  org.hasUsedFreeTrial = true;
  await org.save();

  // Ensure full platform feature entitlements during trial
  await FeatureEntitlement.findOneAndUpdate(
    { organizationId },
    {
      $setOnInsert: {
        organizationId,
        ownerId,
        facebookModuleEnabled: true,
        leadManagementEnabled: true,
        followUpAutomationEnabled: true,
        employeeManagementEnabled: true,
        businessManagementEnabled: true,
        reportsAnalyticsEnabled: true,
      },
    },
    { upsert: true, new: true }
  );

  // Ensure all platform modules are enabled on Organization
  if (!org.enabledModules || org.enabledModules.length < MODULE_LIST.length) {
    org.enabledModules = MODULE_LIST;
    await org.save();
  }

  return { subscription, created: true };
};

/**
 * Evaluate and persist real-time subscription state (scheduled renewal promotion & expiry transition).
 */
const resolveEffectiveSubscriptionState = async (subscription, now = new Date()) => {
  if (!subscription) {
    return {
      hasSubscription: false,
      status: 'none',
      isAccessAllowed: true,
      isExpired: false,
      remainingDays: 0,
      expiryDate: null,
    };
  }

  let dirty = false;

  // 1. If active period ended and a scheduled renewal is queued, promote it seamlessly!
  if (
    subscription.status === 'active' &&
    subscription.subscriptionEndDate &&
    new Date(subscription.subscriptionEndDate).getTime() <= now.getTime() &&
    subscription.scheduledRenewal?.isScheduled
  ) {
    const sr = subscription.scheduledRenewal;
    subscription.planName = sr.planName || subscription.planName;
    subscription.subscriptionStartDate = sr.startDate || new Date(subscription.subscriptionEndDate);
    subscription.subscriptionEndDate = sr.endDate;
    subscription.durationDays = sr.durationDays || subscription.durationDays;
    subscription.price = sr.price ?? subscription.price;
    subscription.status = 'active';
    subscription.scheduledRenewal = {
      isScheduled: false,
      planName: '',
      startDate: null,
      endDate: null,
      durationDays: 0,
      durationMonths: 0,
      price: 0,
      paymentId: null,
    };
    subscription.lastReminderSentForExpiry = { expiryTimestamp: 0, daysSent: [] };
    subscription.statusHistory.unshift({
      status: 'active',
      reason: 'Scheduled early renewal period automatically activated',
      changedByName: 'System Scheduler',
      changedAt: now,
    });
    dirty = true;
  }

  // 2. Check expiry for trial or active
  const targetExpiry =
    subscription.status === 'trial'
      ? subscription.trialEndDate
      : subscription.status === 'active'
      ? subscription.subscriptionEndDate || subscription.trialEndDate
      : subscription.subscriptionEndDate || subscription.trialEndDate;

  if (
    ['trial', 'active'].includes(subscription.status) &&
    targetExpiry &&
    new Date(targetExpiry).getTime() <= now.getTime()
  ) {
    subscription.status = 'expired';
    subscription.statusHistory.unshift({
      status: 'expired',
      reason: 'Subscription period reached expiry timestamp',
      changedByName: 'System Expiry Monitor',
      changedAt: now,
    });
    dirty = true;
  }

  if (dirty) {
    await subscription.save();
  }

  const effectiveExpiry =
    subscription.status === 'trial'
      ? subscription.trialEndDate
      : subscription.subscriptionEndDate || subscription.trialEndDate;

  const isExpired =
    ['expired', 'suspended', 'cancelled'].includes(subscription.status) ||
    (effectiveExpiry ? new Date(effectiveExpiry).getTime() <= now.getTime() : false);

  const remainingDays = isExpired ? 0 : getRemainingCalendarDaysIST(effectiveExpiry, now);
  const isAccessAllowed = ['trial', 'active'].includes(subscription.status) && !isExpired;

  return {
    hasSubscription: true,
    status: subscription.status,
    isAccessAllowed,
    isExpired,
    remainingDays,
    expiryDate: effectiveExpiry,
    expiryDateIST: formatDateIST(effectiveExpiry),
    planName: subscription.planName,
    scheduledRenewal: subscription.scheduledRenewal?.isScheduled ? subscription.scheduledRenewal : null,
  };
};

/**
 * Idempotently apply an approved payment to an organization's subscription.
 * Preserves remaining days on early renewal and activates immediately if expired.
 */
const applyApprovedPaymentToSubscription = async ({
  payment,
  superAdmin,
  notes = '',
}) => {
  if (!payment) {
    const err = new Error('Payment record is required.');
    err.statusCode = 404;
    throw err;
  }

  if (payment.status === 'confirmed') {
    const err = new Error('Payment has already been approved and applied.');
    err.statusCode = 409;
    throw err;
  }

  if (payment.status === 'refunded' || payment.status === 'rejected') {
    const err = new Error(`Cannot approve a payment that is already marked as "${payment.status}".`);
    err.statusCode = 400;
    throw err;
  }

  const settings = await getPlatformSettings();
  const now = new Date();

  let sub = await Subscription.findOne({ organizationId: payment.organizationId });
  if (!sub) {
    sub = new Subscription({
      organizationId: payment.organizationId,
      ownerId: payment.ownerId,
      planName: payment.subscriptionPlan || settings.planName,
      status: 'expired',
      hasUsedFreeTrial: true,
      trialStartDate: now,
      trialEndDate: now,
    });
  } else {
    await resolveEffectiveSubscriptionState(sub, now);
  }

  const durationSpec = {
    durationDays:
      payment.durationDays > 0
        ? payment.durationDays
        : settings.durationUnit === 'days' && !payment.durationMonths
        ? settings.durationValue
        : 0,
    durationMonths: payment.durationDays > 0 ? 0 : payment.durationMonths || 1,
  };

  // Fallback if neither was set
  if (durationSpec.durationDays === 0 && durationSpec.durationMonths === 0) {
    if (settings.durationUnit === 'days') {
      durationSpec.durationDays = settings.durationValue || 30;
    } else {
      durationSpec.durationMonths = settings.durationValue || 1;
    }
  }

  let appliedStartDate;
  let appliedEndDate;
  const preserveDays = settings.earlyRenewalPreserveDays !== false;

  if (sub.status === 'active' && sub.subscriptionEndDate && new Date(sub.subscriptionEndDate) > now && preserveDays) {
    // Early renewal while active paid subscription is running -> preserve remaining days!
    if (sub.scheduledRenewal?.isScheduled && sub.scheduledRenewal?.endDate) {
      appliedStartDate = new Date(sub.scheduledRenewal.endDate);
      appliedEndDate = addDurationToDate(appliedStartDate, durationSpec);
      sub.scheduledRenewal = {
        isScheduled: true,
        planName: payment.subscriptionPlan || settings.planName,
        startDate: sub.scheduledRenewal.startDate || new Date(sub.subscriptionEndDate),
        endDate: appliedEndDate,
        durationDays: (sub.scheduledRenewal.durationDays || 0) + (durationSpec.durationDays || 0),
        durationMonths: (sub.scheduledRenewal.durationMonths || 0) + (durationSpec.durationMonths || 0),
        price: (sub.scheduledRenewal.price || 0) + payment.amount,
        paymentId: payment._id,
      };
    } else {
      appliedStartDate = new Date(sub.subscriptionEndDate);
      appliedEndDate = addDurationToDate(appliedStartDate, durationSpec);
      sub.scheduledRenewal = {
        isScheduled: true,
        planName: payment.subscriptionPlan || settings.planName,
        startDate: appliedStartDate,
        endDate: appliedEndDate,
        durationDays: durationSpec.durationDays,
        durationMonths: durationSpec.durationMonths,
        price: payment.amount,
        paymentId: payment._id,
      };
    }

    sub.statusHistory.unshift({
      status: 'active',
      reason: `Early renewal approved (${payment.paymentReference}); next period scheduled from ${formatDateIST(appliedStartDate)} to ${formatDateIST(appliedEndDate)}`,
      changedBy: superAdmin?._id || null,
      changedByName: superAdmin?.fullName || 'Super Admin',
      changedAt: now,
    });
  } else if (sub.status === 'trial' && sub.trialEndDate && new Date(sub.trialEndDate) > now && preserveDays) {
    // Paid upgrade during active free trial -> transition to Paid immediately and preserve remaining trial days
    appliedStartDate = now;
    const baseEnd = new Date(sub.trialEndDate);
    appliedEndDate = addDurationToDate(baseEnd, durationSpec);

    sub.status = 'active';
    sub.planName = payment.subscriptionPlan || settings.planName;
    sub.subscriptionStartDate = appliedStartDate;
    sub.subscriptionEndDate = appliedEndDate;
    sub.durationDays = durationSpec.durationDays;
    sub.price = payment.amount;
    sub.lastReminderSentForExpiry = { expiryTimestamp: 0, daysSent: [] };
    sub.statusHistory.unshift({
      status: 'active',
      reason: `Trial upgraded to Paid (${payment.paymentReference}); remaining trial days preserved through ${formatDateIST(appliedEndDate)}`,
      changedBy: superAdmin?._id || null,
      changedByName: superAdmin?.fullName || 'Super Admin',
      changedAt: now,
    });
  } else {
    // Expired / payment_pending / suspended / new paid period -> Activate immediately from now
    appliedStartDate = now;
    appliedEndDate = addDurationToDate(now, durationSpec);

    sub.status = 'active';
    sub.planName = payment.subscriptionPlan || settings.planName;
    sub.subscriptionStartDate = appliedStartDate;
    sub.subscriptionEndDate = appliedEndDate;
    sub.durationDays = durationSpec.durationDays;
    sub.price = payment.amount;
    sub.scheduledRenewal = {
      isScheduled: false,
      planName: '',
      startDate: null,
      endDate: null,
      durationDays: 0,
      durationMonths: 0,
      price: 0,
      paymentId: null,
    };
    sub.lastReminderSentForExpiry = { expiryTimestamp: 0, daysSent: [] };
    sub.statusHistory.unshift({
      status: 'active',
      reason: `Subscription activated immediately upon payment approval (${payment.paymentReference})`,
      changedBy: superAdmin?._id || null,
      changedByName: superAdmin?.fullName || 'Super Admin',
      changedAt: now,
    });
  }

  await sub.save();

  // Ensure full platform access unlocked for Owner & Employees
  await FeatureEntitlement.findOneAndUpdate(
    { organizationId: payment.organizationId },
    {
      $set: {
        facebookModuleEnabled: true,
        leadManagementEnabled: true,
        followUpAutomationEnabled: true,
        employeeManagementEnabled: true,
        businessManagementEnabled: true,
        reportsAnalyticsEnabled: true,
        updatedBy: superAdmin?._id || null,
      },
      $setOnInsert: {
        organizationId: payment.organizationId,
        ownerId: payment.ownerId,
      },
    },
    { upsert: true }
  );

  // Update payment record atomically
  payment.status = 'confirmed';
  payment.confirmedAt = now;
  payment.confirmedBy = superAdmin?._id || null;
  payment.approvedAt = now;
  payment.approvedBy = superAdmin?._id || null;
  payment.appliedStartDate = appliedStartDate;
  payment.appliedEndDate = appliedEndDate;
  if (notes) {
    payment.notes = payment.notes ? `${payment.notes}\nApproval Note: ${notes}` : notes;
  }
  await payment.save();

  // Notify Owner in CRM
  if (payment.ownerId) {
    await Notification.create({
      organizationId: payment.organizationId,
      recipientId: payment.ownerId,
      title: 'Subscription Payment Approved',
      message: `Your payment (${payment.paymentReference}) of ₹${payment.amount.toLocaleString('en-IN')} has been approved. Active through ${formatDateIST(sub.scheduledRenewal?.isScheduled ? sub.scheduledRenewal.endDate : sub.subscriptionEndDate)}.`,
      type: 'subscription_activated',
      linkUrl: '/subscription',
      idempotencyKey: `sub-approved-${payment._id}`,
      metadata: {
        paymentId: payment._id,
        paymentReference: payment.paymentReference,
        appliedStartDate,
        appliedEndDate,
      },
    }).catch(() => {});
  }

  broadcastToOrganization(payment.organizationId, 'subscription_updated', {
    status: sub.status,
    subscriptionEndDate: sub.subscriptionEndDate,
    scheduledRenewal: sub.scheduledRenewal,
  });

  return { subscription: sub, payment, appliedStartDate, appliedEndDate };
};

/**
 * Build dynamic subscription banner/reminder & full status payload for an organization.
 */
const getOrganizationSubscriptionOverview = async (organizationId) => {
  const [settings, sub, org, pendingPayments] = await Promise.all([
    getPlatformSettings(),
    Subscription.findOne({ organizationId }),
    Organization.findById(organizationId).select('name isActive hasUsedFreeTrial createdAt').lean(),
    SubscriptionPayment.find({ organizationId })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean(),
  ]);

  const effective = await resolveEffectiveSubscriptionState(sub);
  const latestPendingPayment = pendingPayments.find((p) => p.status === 'pending') || null;
  const latestRejectedPayment = pendingPayments.find((p) => p.status === 'rejected') || null;

  // Compute active topbar reminder if reminders are enabled and within configured schedule
  let activeReminder = null;
  if (
    settings.reminders?.enabled &&
    effective.hasSubscription &&
    ['trial', 'active'].includes(effective.status) &&
    !effective.isExpired &&
    !effective.scheduledRenewal
  ) {
    const enabledIntervals = (settings.reminders.schedule || [])
      .filter((s) => s.enabled)
      .sort((a, b) => a.daysBefore - b.daysBefore);

    const matchedRule = enabledIntervals.find((s) => effective.remainingDays <= s.daysBefore);
    if (matchedRule) {
      const template =
        matchedRule.message ||
        'Your LevoraLead subscription expires in {days} day(s). Renew now to continue enjoying unlimited access.';
      const renderedMessage = template.replace(/\{days\}/g, String(effective.remainingDays));
      activeReminder = {
        daysRemaining: effective.remainingDays,
        thresholdDays: matchedRule.daysBefore,
        message: renderedMessage,
        expiryDate: effective.expiryDate,
        expiryDateIST: effective.expiryDateIST,
      };
    }
  }

  return {
    organization: org,
    globalSubscriptionEnforcement: settings.globalSubscriptionEnforcement,
    hasSubscription: effective.hasSubscription,
    status: effective.status,
    isAccessAllowed: !settings.globalSubscriptionEnforcement || effective.isAccessAllowed,
    isExpired: effective.isExpired,
    remainingDays: effective.remainingDays,
    expiryDate: effective.expiryDate,
    expiryDateIST: effective.expiryDateIST,
    planName: effective.planName || settings.planName,
    trialStartDate: sub?.trialStartDate || null,
    trialEndDate: sub?.trialEndDate || null,
    subscriptionStartDate: sub?.subscriptionStartDate || null,
    subscriptionEndDate: sub?.subscriptionEndDate || null,
    scheduledRenewal: effective.scheduledRenewal || null,
    activeReminder,
    latestPendingPayment,
    latestRejectedPayment,
    paymentHistory: pendingPayments,
    planConfig: {
      planName: settings.planName,
      planDescription: settings.planDescription,
      price: settings.price,
      currency: settings.currency,
      durationUnit: settings.durationUnit,
      durationValue: settings.durationValue,
      freeTrialDays: settings.freeTrialDays,
      paymentInstructions: settings.paymentInstructions,
      qrCodePath: settings.qrCodePath,
      allowEarlyRenewal: settings.allowEarlyRenewal,
    },
  };
};

/**
 * Periodic job executed by cron every 60s.
 * - Transitions expired trials/subscriptions & promotes scheduled renewals.
 * - Dispatches idempotent expiry reminder notifications to Owners & applicable employees.
 * - Recovers cleanly after server restarts using MongoDB state.
 */
const checkSubscriptionRemindersAndExpiries = async () => {
  try {
    const settings = await getPlatformSettings();
    const now = new Date();

    const activeSubs = await Subscription.find({
      status: { $in: ['trial', 'active'] },
    });

    for (const sub of activeSubs) {
      const prevStatus = sub.status;
      const state = await resolveEffectiveSubscriptionState(sub, now);

      // Emit expiry notification if just transitioned to expired
      if (prevStatus !== 'expired' && state.status === 'expired') {
        const org = await Organization.findById(sub.organizationId).select('name').lean();
        await emitSuperAdminNotification({
          title: `Subscription Expired: ${org?.name || 'Organization'}`,
          message: `${org?.name || 'An Owner'}'s ${prevStatus === 'trial' ? 'free trial' : 'subscription'} has expired.`,
          category: 'subscription_expiry',
          soundType: 'alert',
          organizationId: sub.organizationId,
          ownerId: sub.ownerId,
          linkUrl: `/superadmin/owners/${sub.organizationId}`,
          idempotencyKey: `sa-sub-expired-${sub._id}-${new Date(state.expiryDate || now).getTime()}`,
        });

        if (sub.ownerId) {
          await Notification.create({
            organizationId: sub.organizationId,
            recipientId: sub.ownerId,
            title: 'Subscription Expired',
            message: `Your LevoraLead ${prevStatus === 'trial' ? '30-day free trial' : 'subscription'} has expired. Renew now to restore full platform access.`,
            type: 'subscription_expiry_reminder',
            linkUrl: '/subscription',
            idempotencyKey: `owner-sub-expired-${sub._id}-${new Date(state.expiryDate || now).getTime()}`,
          }).catch(() => {});
        }
        continue;
      }

      if (!settings.reminders?.enabled || !state.isAccessAllowed || state.scheduledRenewal) {
        continue;
      }

      const expiryTs = state.expiryDate ? new Date(state.expiryDate).getTime() : 0;
      if (!expiryTs) continue;

      const enabledRules = (settings.reminders.schedule || []).filter((r) => r.enabled);
      const matchedRule = enabledRules.find((r) => r.daysBefore === state.remainingDays);
      if (!matchedRule) continue;

      const alreadySentForCurrentExpiry =
        sub.lastReminderSentForExpiry?.expiryTimestamp === expiryTs &&
        (sub.lastReminderSentForExpiry?.daysSent || []).includes(matchedRule.daysBefore);

      if (alreadySentForCurrentExpiry) continue;

      const msg = (
        matchedRule.message ||
        'Your LevoraLead subscription expires in {days} day(s). Renew now to continue enjoying unlimited access.'
      ).replace(/\{days\}/g, String(state.remainingDays));

      // Notify Owner and Managing/Admin employees
      const recipients = await User.find({
        organizationId: sub.organizationId,
        isActive: true,
        role: { $in: [ROLES.OWNER, ROLES.MANAGING_DIRECTOR, 'md', ROLES.DIRECTOR, ROLES.ADMIN] },
      })
        .select('_id')
        .lean();

      for (const r of recipients) {
        await Notification.create({
          organizationId: sub.organizationId,
          recipientId: r._id,
          title: `Subscription Expiring in ${state.remainingDays} Day(s)`,
          message: msg,
          type: 'subscription_expiry_reminder',
          linkUrl: '/subscription',
          idempotencyKey: `sub-rem-${sub._id}-${r._id}-${expiryTs}-${matchedRule.daysBefore}`,
          metadata: {
            daysRemaining: state.remainingDays,
            expiryDate: state.expiryDate,
          },
        }).catch(() => {});
      }

      if (sub.lastReminderSentForExpiry?.expiryTimestamp !== expiryTs) {
        sub.lastReminderSentForExpiry = {
          expiryTimestamp: expiryTs,
          daysSent: [matchedRule.daysBefore],
        };
      } else {
        sub.lastReminderSentForExpiry.daysSent.push(matchedRule.daysBefore);
      }
      await sub.save();
    }
  } catch (err) {
    console.error('[SubscriptionService] checkSubscriptionRemindersAndExpiries error:', err.message);
  }
};

module.exports = {
  DAY_MS,
  getPlatformSettings,
  addDurationToDate,
  provisionNewOwnerTrial,
  resolveEffectiveSubscriptionState,
  applyApprovedPaymentToSubscription,
  getOrganizationSubscriptionOverview,
  checkSubscriptionRemindersAndExpiries,
};

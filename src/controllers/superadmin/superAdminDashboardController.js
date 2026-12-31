const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Subscription = require('../../models/Subscription');
const SubscriptionPayment = require('../../models/SubscriptionPayment');
const { resolveIstDateRange, formatDateIST } = require('../../utils/istDate');
const { resolveEffectiveSubscriptionState } = require('../../services/subscriptionService');

const OWNER_ROLES = ['owner', 'managing_director', 'md'];

const getDashboardKpis = async (req, res, next) => {
  try {
    const {
      range = 'all_time',
      datePreset = '',
      month = '',
      year = '',
      fromDate = '',
      toDate = '',
    } = req.query;

    const effectivePreset = datePreset || (range === 'all_time' ? 'all_time' : range);
    const { startDate, endDate, filterType, label } = resolveIstDateRange({
      datePreset: effectivePreset,
      month,
      year,
      fromDate,
      toDate,
    });

    const now = new Date();
    const todayRange = resolveIstDateRange({ datePreset: 'today', now });
    const weekRange = resolveIstDateRange({ datePreset: 'this_week', now });
    const monthRange = resolveIstDateRange({ datePreset: 'this_month', now });
    const yearRange = resolveIstDateRange({ datePreset: 'this_year', now });

    const rangeOwnerMatch =
      startDate && endDate ? { createdAt: { $gte: startDate, $lte: endDate } } : {};

    // Use approvedAt || paymentDate for confirmed revenue timing
    const approvedDateMatch = (s, e) => ({
      status: 'confirmed',
      $or: [
        { approvedAt: { $gte: s, $lte: e } },
        { approvedAt: null, paymentDate: { $gte: s, $lte: e } },
      ],
    });

    const rangeConfirmedMatch =
      startDate && endDate ? approvedDateMatch(startDate, endDate) : { status: 'confirmed' };

    const rangePendingMatch =
      startDate && endDate
        ? { status: 'pending', paymentDate: { $gte: startDate, $lte: endDate } }
        : { status: 'pending' };

    const rangeRejectedMatch =
      startDate && endDate
        ? { status: { $in: ['rejected', 'failed'] }, paymentDate: { $gte: startDate, $lte: endDate } }
        : { status: { $in: ['rejected', 'failed'] } };

    // 1. Owner & Business metrics
    const [
      totalOwners,
      activeOwners,
      suspendedOwners,
      newOwnersCount,
      newOwnersToday,
      newOwnersThisWeek,
      newOwnersThisMonth,
    ] = await Promise.all([
      Organization.countDocuments(),
      Organization.countDocuments({ isActive: true }),
      Organization.countDocuments({ isActive: false }),
      Organization.countDocuments(rangeOwnerMatch),
      Organization.countDocuments({ createdAt: { $gte: todayRange.startDate, $lte: todayRange.endDate } }),
      Organization.countDocuments({ createdAt: { $gte: weekRange.startDate, $lte: weekRange.endDate } }),
      Organization.countDocuments({ createdAt: { $gte: monthRange.startDate, $lte: monthRange.endDate } }),
    ]);

    // 2. Subscription status breakdown
    const [trialCount, activeSubCount, expiredCount, pendingSubCount] = await Promise.all([
      Subscription.countDocuments({ status: 'trial', trialEndDate: { $gt: now } }),
      Subscription.countDocuments({
        status: 'active',
        $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }],
      }),
      Subscription.countDocuments({
        $or: [
          { status: 'expired' },
          { status: 'trial', trialEndDate: { $lte: now } },
          { status: 'active', subscriptionEndDate: { $lte: now } },
        ],
      }),
      Subscription.countDocuments({ status: 'payment_pending' }),
    ]);

    // 3. User & Employee counts
    const [totalUsers, totalEmployees] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ role: { $nin: ['owner', 'managing_director', 'md'] } }),
    ]);

    // 4. Financial & Revenue (ONLY confirmed/approved payments count as actual revenue)
    const [
      lifetimeConfirmed,
      rangeConfirmed,
      monthConfirmed,
      yearConfirmed,
      todayConfirmed,
      pendingPayments,
      rejectedPayments,
      refundedPayments,
      newSubConfirmed,
      renewalConfirmed,
      trialConversionsAgg,
    ] = await Promise.all([
      SubscriptionPayment.aggregate([
        { $match: { status: 'confirmed' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: rangeConfirmedMatch },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: approvedDateMatch(monthRange.startDate, monthRange.endDate) },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: approvedDateMatch(yearRange.startDate, yearRange.endDate) },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: approvedDateMatch(todayRange.startDate, todayRange.endDate) },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: rangePendingMatch },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: rangeRejectedMatch },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { status: 'refunded' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { ...rangeConfirmedMatch, category: 'main_subscription' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { ...rangeConfirmedMatch, category: 'subscription_renewal' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { ...rangeConfirmedMatch, category: 'main_subscription' } },
        { $group: { _id: '$organizationId' } },
        { $count: 'conversions' },
      ]),
    ]);

    const totalRevenue = lifetimeConfirmed[0]?.total || 0;
    const totalConfirmedPayments = lifetimeConfirmed[0]?.count || 0;
    const rangeRevenue = rangeConfirmed[0]?.total || 0;
    const rangeConfirmedCount = rangeConfirmed[0]?.count || 0;
    const monthlyRevenue = monthConfirmed[0]?.total || 0;
    const yearlyRevenue = yearConfirmed[0]?.total || 0;
    const todayRevenue = todayConfirmed[0]?.total || 0;
    const pendingAmount = pendingPayments[0]?.total || 0;
    const pendingCount = pendingPayments[0]?.count || 0;
    const rejectedAmount = rejectedPayments[0]?.total || 0;
    const rejectedCount = rejectedPayments[0]?.count || 0;
    const refundedAmount = refundedPayments[0]?.total || 0;
    const netRevenue = Math.max(0, totalRevenue - refundedAmount);
    const newSubscriptionRevenue = newSubConfirmed[0]?.total || 0;
    const newSubscriptionCount = newSubConfirmed[0]?.count || 0;
    const renewalRevenue = renewalConfirmed[0]?.total || 0;
    const subscriptionRenewals = renewalConfirmed[0]?.count || 0;
    const trialToPaidConversions = trialConversionsAgg[0]?.conversions || 0;

    // 5. Recent Activity Lists (Real Backend Records)
    const [recentOrgsRaw, recentPendingPaymentsRaw, recentTransactionsRaw] = await Promise.all([
      Organization.find().sort({ createdAt: -1 }).limit(5).lean(),
      SubscriptionPayment.find({ status: 'pending' })
        .populate('organizationId', 'name email isActive')
        .populate('ownerId', 'firstName lastName email avatar')
        .sort({ paymentDate: -1, createdAt: -1 })
        .limit(5)
        .lean(),
      SubscriptionPayment.find()
        .populate('organizationId', 'name email isActive')
        .populate('ownerId', 'firstName lastName email avatar')
        .populate('approvedBy', 'fullName')
        .sort({ paymentDate: -1, createdAt: -1 })
        .limit(8)
        .lean(),
    ]);

    const recentOrgIds = recentOrgsRaw.map((o) => o._id);
    const [recentOwnerUsers, recentOrgSubs] = recentOrgIds.length
      ? await Promise.all([
          User.find({ organizationId: { $in: recentOrgIds }, role: { $in: OWNER_ROLES } })
            .select('organizationId firstName lastName email phone avatar')
            .lean(),
          Subscription.find({ organizationId: { $in: recentOrgIds } }).lean(),
        ])
      : [[], []];

    const recentOwnerMap = Object.fromEntries(recentOwnerUsers.map((u) => [String(u.organizationId), u]));
    const recentSubMap = Object.fromEntries(recentOrgSubs.map((s) => [String(s.organizationId), s]));

    const recentOwners = [];
    for (const org of recentOrgsRaw) {
      const ownerUser = recentOwnerMap[String(org._id)];
      const subDoc = recentSubMap[String(org._id)] || null;
      const eff = await resolveEffectiveSubscriptionState(subDoc, now);
      recentOwners.push({
        id: org._id,
        businessName: org.name,
        ownerName: ownerUser ? `${ownerUser.firstName} ${ownerUser.lastName}`.trim() : 'Unassigned',
        ownerAvatar: ownerUser?.avatar || '',
        email: ownerUser?.email || org.email || '',
        phone: ownerUser?.phone || org.phone || '',
        registrationDate: org.createdAt,
        registrationDateIST: formatDateIST(org.createdAt, true),
        isActive: org.isActive,
        subscriptionStatus: eff.hasSubscription ? eff.status : 'none',
        planName: eff.planName || subDoc?.planName || 'No Plan',
      });
    }

    return res.json({
      success: true,
      dateRange: { startDate, endDate, filterType, label },
      data: {
        kpis: {
          totalOwners,
          activeOwners,
          suspendedOwners,
          newOwnersCount,
          newOwnersToday,
          newOwnersThisWeek,
          newOwnersThisMonth,
          trialOwners: trialCount,
          activeSubscriptions: activeSubCount,
          totalPaidSubscriptions: activeSubCount,
          expiredOwners: expiredCount,
          pendingSubscriptions: pendingSubCount,
          totalEmployees,
          totalUsers,
          totalConfirmedPayments,
          totalRevenue,
          rangeRevenue,
          rangeConfirmedCount,
          monthlyRevenue,
          yearlyRevenue,
          todayRevenue,
          dailyRevenue: todayRevenue,
          pendingAmount,
          pendingCount,
          rejectedAmount,
          rejectedCount,
          refundedAmount,
          netRevenue,
          newSubscriptionRevenue,
          newSubscriptionCount,
          renewalRevenue,
          subscriptionRenewals,
          trialToPaidConversions,
        },
        recentOwners,
        recentPaymentRequests: recentPendingPaymentsRaw,
        recentTransactions: recentTransactionsRaw,
      },
    });
  } catch (err) {
    next(err);
  }
};

const getDashboardCharts = async (req, res, next) => {
  try {
    const { datePreset = '', month = '', year = '', fromDate = '', toDate = '' } = req.query;
    const { startDate, endDate } = resolveIstDateRange({
      datePreset,
      month,
      year,
      fromDate,
      toDate,
    });

    const now = new Date();
    const monthlyLabels = [];
    const monthlyRevenues = [];
    const monthlyCounts = [];

    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const nextD = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      const monthLabel = d.toLocaleString('en-IN', { month: 'short', year: '2-digit' });
      monthlyLabels.push(monthLabel);

      const result = await SubscriptionPayment.aggregate([
        {
          $match: {
            status: 'confirmed',
            $or: [
              { approvedAt: { $gte: d, $lt: nextD } },
              { approvedAt: null, paymentDate: { $gte: d, $lt: nextD } },
            ],
          },
        },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]);

      monthlyRevenues.push(result[0]?.total || 0);
      monthlyCounts.push(result[0]?.count || 0);
    }

    const ownerGrowthCounts = [];
    const monthlyNewOwners = [];
    for (let i = 5; i >= 0; i--) {
      const startD = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const nextD = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      const [cumulativeCount, monthlyNewCount] = await Promise.all([
        Organization.countDocuments({ createdAt: { $lt: nextD } }),
        Organization.countDocuments({ createdAt: { $gte: startD, $lt: nextD } }),
      ]);
      ownerGrowthCounts.push(cumulativeCount);
      monthlyNewOwners.push(monthlyNewCount);
    }

    const [trial, active, expired, suspended, pending] = await Promise.all([
      Subscription.countDocuments({ status: 'trial', trialEndDate: { $gt: now } }),
      Subscription.countDocuments({
        status: 'active',
        $or: [{ subscriptionEndDate: { $gt: now } }, { subscriptionEndDate: null }],
      }),
      Subscription.countDocuments({
        $or: [
          { status: 'expired' },
          { status: 'trial', trialEndDate: { $lte: now } },
          { status: 'active', subscriptionEndDate: { $lte: now } },
        ],
      }),
      Subscription.countDocuments({ status: 'suspended' }),
      Subscription.countDocuments({ status: 'payment_pending' }),
    ]);

    const methodMatch =
      startDate && endDate
        ? {
            status: 'confirmed',
            $or: [
              { approvedAt: { $gte: startDate, $lte: endDate } },
              { approvedAt: null, paymentDate: { $gte: startDate, $lte: endDate } },
            ],
          }
        : { status: 'confirmed' };

    const methodBreakdown = await SubscriptionPayment.aggregate([
      { $match: methodMatch },
      { $group: { _id: '$paymentMethod', total: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]);

    return res.json({
      success: true,
      data: {
        monthlyRevenueChart: {
          labels: monthlyLabels,
          revenues: monthlyRevenues,
          transactions: monthlyCounts,
        },
        ownerGrowthChart: {
          labels: monthlyLabels,
          counts: ownerGrowthCounts,
        },
        registrationTrendChart: {
          labels: monthlyLabels,
          counts: monthlyNewOwners,
        },
        subscriptionDistribution: {
          trial,
          active,
          expired,
          suspended,
          pending,
        },
        paymentMethodBreakdown: methodBreakdown.map((m) => ({
          method: m._id || 'Other',
          total: m.total,
          count: m.count,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getDashboardKpis,
  getDashboardCharts,
};

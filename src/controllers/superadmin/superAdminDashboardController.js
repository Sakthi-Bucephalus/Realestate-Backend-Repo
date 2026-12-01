const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Subscription = require('../../models/Subscription');
const SubscriptionPayment = require('../../models/SubscriptionPayment');

const getDashboardKpis = async (req, res, next) => {
  try {
    const { range = 'this_month' } = req.query;

    const now = new Date();
    let startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    let endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    if (range === 'today') {
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);
    } else if (range === 'last_7_days') {
      startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      endDate = now;
    } else if (range === 'last_month') {
      startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      endDate = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    } else if (range === 'this_year') {
      startDate = new Date(now.getFullYear(), 0, 1);
      endDate = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
    }

    // 1. Owner & Business metrics
    const totalOwners = await Organization.countDocuments();
    const activeOwners = await Organization.countDocuments({ isActive: true });
    const suspendedOwners = await Organization.countDocuments({ isActive: false });

    // 2. Subscription status breakdown
    const [trialCount, activeSubCount, expiredCount, pendingSubCount] = await Promise.all([
      Subscription.countDocuments({ status: 'trial' }),
      Subscription.countDocuments({ status: 'active' }),
      Subscription.countDocuments({ status: 'expired' }),
      Subscription.countDocuments({ status: 'payment_pending' }),
    ]);

    // 3. User & Employee counts
    const totalUsers = await User.countDocuments();
    const totalEmployees = await User.countDocuments({
      role: { $nin: ['owner', 'managing_director', 'md'] },
    });

    // 4. Financial & Revenue
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfYear = new Date(now.getFullYear(), 0, 1);
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const [
      lifetimeConfirmed,
      monthConfirmed,
      yearConfirmed,
      todayConfirmed,
      pendingPayments,
      refundedPayments,
    ] = await Promise.all([
      SubscriptionPayment.aggregate([
        { $match: { status: 'confirmed' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { status: 'confirmed', paymentDate: { $gte: startOfMonth } } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { status: 'confirmed', paymentDate: { $gte: startOfYear } } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { status: 'confirmed', paymentDate: { $gte: startOfToday } } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { status: 'pending' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      SubscriptionPayment.aggregate([
        { $match: { status: 'refunded' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
    ]);

    const totalRevenue = lifetimeConfirmed[0]?.total || 0;
    const totalConfirmedPayments = lifetimeConfirmed[0]?.count || 0;
    const monthlyRevenue = monthConfirmed[0]?.total || 0;
    const yearlyRevenue = yearConfirmed[0]?.total || 0;
    const todayRevenue = todayConfirmed[0]?.total || 0;
    const pendingAmount = pendingPayments[0]?.total || 0;
    const pendingCount = pendingPayments[0]?.count || 0;
    const refundedAmount = refundedPayments[0]?.total || 0;
    const netRevenue = Math.max(0, totalRevenue - refundedAmount);

    return res.json({
      success: true,
      data: {
        kpis: {
          totalOwners,
          activeOwners,
          suspendedOwners,
          trialOwners: trialCount,
          activeSubscriptions: activeSubCount,
          expiredOwners: expiredCount,
          pendingSubscriptions: pendingSubCount,
          totalEmployees,
          totalUsers,
          totalConfirmedPayments,
          totalRevenue,
          monthlyRevenue,
          yearlyRevenue,
          todayRevenue,
          pendingAmount,
          pendingCount,
          refundedAmount,
          netRevenue,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

const getDashboardCharts = async (req, res, next) => {
  try {
    const now = new Date();

    const monthlyLabels = [];
    const monthlyRevenues = [];
    const monthlyCounts = [];

    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const nextD = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      const monthLabel = d.toLocaleString('default', { month: 'short', year: '2-digit' });
      monthlyLabels.push(monthLabel);

      const result = await SubscriptionPayment.aggregate([
        {
          $match: {
            status: 'confirmed',
            paymentDate: { $gte: d, $lt: nextD },
          },
        },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]);

      monthlyRevenues.push(result[0]?.total || 0);
      monthlyCounts.push(result[0]?.count || 0);
    }

    const ownerGrowthCounts = [];
    for (let i = 5; i >= 0; i--) {
      const nextD = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      const count = await Organization.countDocuments({ createdAt: { $lt: nextD } });
      ownerGrowthCounts.push(count);
    }

    const [trial, active, expired, suspended, pending] = await Promise.all([
      Subscription.countDocuments({ status: 'trial' }),
      Subscription.countDocuments({ status: 'active' }),
      Subscription.countDocuments({ status: 'expired' }),
      Subscription.countDocuments({ status: 'suspended' }),
      Subscription.countDocuments({ status: 'payment_pending' }),
    ]);

    const methodBreakdown = await SubscriptionPayment.aggregate([
      { $match: { status: 'confirmed' } },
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

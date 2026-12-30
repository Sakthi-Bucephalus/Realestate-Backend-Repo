const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Subscription = require('../../models/Subscription');
const SubscriptionPayment = require('../../models/SubscriptionPayment');
<<<<<<< Updated upstream
const MetaConnection = require('../../models/MetaConnection');
=======
const { ROLE_LABELS } = require('../../constants/roles');
const { buildOwnerFilterContext, enrichOrganizations } = require('./superAdminOwnerController');
const { buildPaymentQuery } = require('./superAdminPaymentController');
const { formatDateIST, resolveIstDateRange } = require('../../utils/istDate');
const { resolveEffectiveSubscriptionState } = require('../../services/subscriptionService');

const escapeCsv = (val) => {
  if (val === null || val === undefined) return '""';
  const s = String(val);
  return `"${s.replace(/"/g, '""')}"`;
};
>>>>>>> Stashed changes

const exportOwnersCsv = async (req, res, next) => {
  try {
    const orgs = await Organization.find().sort({ createdAt: -1 }).lean();
    const orgIds = orgs.map((o) => o._id);

    const [owners, subs, payments, metaConns] = await Promise.all([
      User.find({ organizationId: { $in: orgIds }, role: { $in: ['owner', 'managing_director', 'md'] } }).lean(),
      Subscription.find({ organizationId: { $in: orgIds } }).lean(),
      SubscriptionPayment.aggregate([
        { $match: { organizationId: { $in: orgIds }, status: 'confirmed' } },
        { $group: { _id: '$organizationId', total: { $sum: '$amount' } } },
      ]),
      MetaConnection.find({ organizationId: { $in: orgIds } }).lean(),
    ]);

    const ownerMap = Object.fromEntries(owners.map((u) => [String(u.organizationId), u]));
    const subMap = Object.fromEntries(subs.map((s) => [String(s.organizationId), s]));
    const payMap = Object.fromEntries(payments.map((p) => [String(p._id), p.total]));
    const metaMap = Object.fromEntries(metaConns.map((m) => [String(m.organizationId), m]));

    const headers = [
      'Business Name',
      'Legal Name',
      'Owner Name',
      'Email',
      'Phone',
      'Registration Date',
      'Account Status',
      'Subscription Status',
      'Plan Name',
      'Trial Expiry Date',
      'Total Paid (INR)',
      'Facebook Connection',
    ];

    const rows = orgs.map((org) => {
      const owner = ownerMap[String(org._id)];
      const sub = subMap[String(org._id)];
      const totalPaid = payMap[String(org._id)] || 0;
      const meta = metaMap[String(org._id)];

      return [
        `"${(org.name || '').replace(/"/g, '""')}"`,
        `"${(org.legalName || '').replace(/"/g, '""')}"`,
        `"${owner ? `${owner.firstName} ${owner.lastName}`.trim().replace(/"/g, '""') : 'N/A'}"`,
        `"${org.email || owner?.email || ''}"`,
        `"${org.phone || owner?.phone || ''}"`,
        `"${org.createdAt ? new Date(org.createdAt).toISOString().split('T')[0] : ''}"`,
        `"${org.isActive ? 'Active' : 'Suspended'}"`,
        `"${sub?.status || 'trial'}"`,
        `"${sub?.planName || '60_DAY_TRIAL'}"`,
        `"${sub?.trialEndDate ? new Date(sub.trialEndDate).toISOString().split('T')[0] : ''}"`,
        totalPaid,
        `"${meta?.status || 'DISCONNECTED'}"`,
      ].join(',');
    });

    const csvContent = [headers.join(','), ...rows].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="LevoraLead_Owners_${new Date().toISOString().split('T')[0]}.csv"`);
    return res.status(200).send(csvContent);
  } catch (err) {
    next(err);
  }
};

const exportPaymentsCsv = async (req, res, next) => {
  try {
    const payments = await SubscriptionPayment.find()
      .populate('organizationId', 'name email phone')
      .populate('ownerId', 'firstName lastName email')
      .populate('recordedBy', 'fullName')
      .sort({ paymentDate: -1 })
      .lean();

    const headers = [
      'Payment Ref',
      'Business Name',
      'Owner Name',
      'Category',
      'Amount (INR)',
      'Payment Method',
      'Transaction Ref',
      'Payment Date',
      'Plan',
      'Duration (Months)',
      'Status',
      'Recorded By',
    ];

    const rows = payments.map((p) => [
      `"${p.paymentReference}"`,
      `"${(p.organizationId?.name || '').replace(/"/g, '""')}"`,
      `"${p.ownerId ? `${p.ownerId.firstName} ${p.ownerId.lastName}`.trim().replace(/"/g, '""') : 'N/A'}"`,
      `"${p.category}"`,
      p.amount,
      `"${p.paymentMethod}"`,
      `"${(p.transactionReference || '').replace(/"/g, '""')}"`,
      `"${p.paymentDate ? new Date(p.paymentDate).toISOString().split('T')[0] : ''}"`,
      `"${p.subscriptionPlan}"`,
      p.durationMonths,
      `"${p.status}"`,
      `"${(p.recordedBy?.fullName || '').replace(/"/g, '""')}"`,
    ].join(','));

    const csvContent = [headers.join(','), ...rows].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="LevoraLead_Payments_${new Date().toISOString().split('T')[0]}.csv"`);
    return res.status(200).send(csvContent);
  } catch (err) {
    next(err);
  }
};

const getReportsSummary = async (req, res, next) => {
  try {
    const {
      category = 'owners',
      datePreset = 'all_time',
      month = '',
      year = '',
      fromDate = '',
      toDate = '',
    } = req.query;

    const { startDate, endDate, filterType, label } = resolveIstDateRange({
      datePreset,
      month,
      year,
      fromDate,
      toDate,
    });
    const dateBound = startDate && endDate ? { $gte: startDate, $lte: endDate } : null;
    const now = new Date();

    if (category === 'owners') {
      const query = dateBound ? { createdAt: dateBound } : {};
      const [total, activeCount, blockedCount, orgs] = await Promise.all([
        Organization.countDocuments(query),
        Organization.countDocuments({ ...query, isActive: true }),
        Organization.countDocuments({ ...query, isActive: false }),
        Organization.find(query).sort({ createdAt: -1 }).limit(25).lean(),
      ]);
      const enriched = await enrichOrganizations(orgs);
      return res.json({
        success: true,
        category,
        dateRange: { startDate, endDate, filterType, label },
        summary: { total, active: activeCount, blocked: blockedCount },
        breakdown: [
          { label: 'Active Owners', count: activeCount },
          { label: 'Blocked / Suspended', count: blockedCount },
        ],
        rows: enriched,
      });
    }

    if (category === 'employees') {
      const query = {
        role: { $nin: ['owner', 'managing_director', 'md'] },
        ...(dateBound ? { createdAt: dateBound } : {}),
      };
      const [total, activeCount, blockedCount, roleAgg, rows] = await Promise.all([
        User.countDocuments(query),
        User.countDocuments({ ...query, isActive: true, 'individualBlock.isBlocked': { $ne: true } }),
        User.countDocuments({ ...query, $or: [{ isActive: false }, { 'individualBlock.isBlocked': true }] }),
        User.aggregate([{ $match: query }, { $group: { _id: '$role', count: { $sum: 1 } } }]),
        User.find(query)
          .select('-password -otpHash')
          .populate('organizationId', 'name isActive')
          .sort({ createdAt: -1 })
          .limit(25)
          .lean(),
      ]);
      return res.json({
        success: true,
        category,
        dateRange: { startDate, endDate, filterType, label },
        summary: { total, active: activeCount, blocked: blockedCount },
        breakdown: roleAgg.map((r) => ({
          label: ROLE_LABELS[r._id] || String(r._id || 'Unknown'),
          count: r.count,
        })),
        rows,
      });
    }

    if (category === 'subscriptions') {
      const query = dateBound ? { createdAt: dateBound } : {};
      const subs = await Subscription.find(query)
        .populate('organizationId', 'name email isActive')
        .populate('ownerId', 'firstName lastName email avatar')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      let trial = 0;
      let active = 0;
      let expired = 0;
      let suspended = 0;
      let pending = 0;
      const rows = [];
      for (const s of subs) {
        const eff = await resolveEffectiveSubscriptionState(s, now);
        if (eff.status === 'trial') trial += 1;
        else if (eff.status === 'active') active += 1;
        else if (eff.status === 'expired') expired += 1;
        else if (eff.status === 'suspended') suspended += 1;
        else if (eff.status === 'payment_pending') pending += 1;
        rows.push({
          ...s,
          effectiveStatus: eff.status,
          remainingDays: eff.remainingDays,
          expiryDateIST: eff.expiryDateIST,
        });
      }
      return res.json({
        success: true,
        category,
        dateRange: { startDate, endDate, filterType, label },
        summary: { total: subs.length, trial, active, expired, suspended, pending },
        breakdown: [
          { label: 'Active Paid', count: active },
          { label: 'Free Trial', count: trial },
          { label: 'Expired', count: expired },
          { label: 'Suspended', count: suspended },
        ],
        rows: rows.slice(0, 25),
      });
    }

    if (category === 'payments' || category === 'transactions') {
      const query = dateBound ? { paymentDate: dateBound } : {};
      const [payments, statusAgg, methodAgg] = await Promise.all([
        SubscriptionPayment.find(query)
          .populate('organizationId', 'name email')
          .populate('ownerId', 'firstName lastName email avatar')
          .populate('approvedBy', 'fullName')
          .sort({ paymentDate: -1 })
          .limit(25)
          .lean(),
        SubscriptionPayment.aggregate([
          { $match: query },
          { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
        ]),
        SubscriptionPayment.aggregate([
          { $match: { ...query, status: 'confirmed' } },
          { $group: { _id: '$paymentMethod', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
        ]),
      ]);
      const byStatus = Object.fromEntries(statusAgg.map((s) => [s._id, s]));
      return res.json({
        success: true,
        category,
        dateRange: { startDate, endDate, filterType, label },
        summary: {
          confirmedAmount: byStatus.confirmed?.amount || 0,
          confirmedCount: byStatus.confirmed?.count || 0,
          pendingAmount: byStatus.pending?.amount || 0,
          pendingCount: byStatus.pending?.count || 0,
          rejectedCount: (byStatus.rejected?.count || 0) + (byStatus.failed?.count || 0),
        },
        breakdown: statusAgg.map((s) => ({
          label: String(s._id || 'unknown').toUpperCase(),
          count: s.count,
          amount: s.amount,
        })),
        methodBreakdown: methodAgg.map((m) => ({
          label: m._id || 'Other',
          count: m.count,
          amount: m.amount,
        })),
        rows: payments,
      });
    }

    // account_status
    const userQuery = dateBound ? { createdAt: dateBound } : {};
    const orgQuery = dateBound ? { createdAt: dateBound } : {};
    const [activeOrgs, blockedOrgs, activeUsers, suspendedUsers, individuallyBlocked] = await Promise.all([
      Organization.countDocuments({ ...orgQuery, isActive: true }),
      Organization.countDocuments({ ...orgQuery, isActive: false }),
      User.countDocuments({ ...userQuery, isActive: true, accountStatus: 'active' }),
      User.countDocuments({ ...userQuery, accountStatus: 'suspended' }),
      User.countDocuments({ ...userQuery, 'individualBlock.isBlocked': true }),
    ]);

    return res.json({
      success: true,
      category: 'account_status',
      dateRange: { startDate, endDate, filterType, label },
      summary: {
        activeOrgs,
        blockedOrgs,
        activeUsers,
        suspendedUsers,
        individuallyBlocked,
      },
      breakdown: [
        { label: 'Active Organizations', count: activeOrgs },
        { label: 'Blocked Organizations', count: blockedOrgs },
        { label: 'Active Users', count: activeUsers },
        { label: 'Suspended Users', count: suspendedUsers },
        { label: 'Individually Blocked', count: individuallyBlocked },
      ],
      rows: [],
    });
  } catch (err) {
    next(err);
  }
};

const exportEmployeesCsv = async (req, res, next) => {
  try {
    const { datePreset = '', month = '', year = '', fromDate = '', toDate = '' } = req.query;
    const { startDate, endDate } = resolveIstDateRange({ datePreset, month, year, fromDate, toDate });
    const query = {
      role: { $nin: ['owner', 'managing_director', 'md'] },
      ...(startDate && endDate ? { createdAt: { $gte: startDate, $lte: endDate } } : {}),
    };
    const users = await User.find(query)
      .select('-password -otpHash')
      .populate('organizationId', 'name')
      .sort({ createdAt: -1 })
      .lean();

    const headers = ['Employee Name', 'Email', 'Phone', 'Role', 'Business', 'Status', 'Registered (IST)'];
    const rows = users.map((u) =>
      [
        escapeCsv(`${u.firstName} ${u.lastName}`.trim()),
        escapeCsv(u.email),
        escapeCsv(u.phone || ''),
        escapeCsv(ROLE_LABELS[u.role] || u.role),
        escapeCsv(u.organizationId?.name || ''),
        escapeCsv(u.individualBlock?.isBlocked ? 'Blocked' : u.accountStatus),
        escapeCsv(formatDateIST(u.createdAt, true)),
      ].join(',')
    );

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="LevoraLead_Employees_${new Date().toISOString().split('T')[0]}.csv"`);
    return res.status(200).send([headers.join(','), ...rows].join('\n'));
  } catch (err) {
    next(err);
  }
};

module.exports = {
  exportOwnersCsv,
  exportPaymentsCsv,
  getReportsSummary,
  exportEmployeesCsv,
};

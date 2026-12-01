const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Subscription = require('../../models/Subscription');
const SubscriptionPayment = require('../../models/SubscriptionPayment');
const MetaConnection = require('../../models/MetaConnection');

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

module.exports = {
  exportOwnersCsv,
  exportPaymentsCsv,
};

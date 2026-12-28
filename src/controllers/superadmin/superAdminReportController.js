const Organization = require('../../models/Organization');
const SubscriptionPayment = require('../../models/SubscriptionPayment');
const { buildOwnerFilterContext, enrichOrganizations } = require('./superAdminOwnerController');
const { buildPaymentQuery } = require('./superAdminPaymentController');
const { formatDateIST } = require('../../utils/istDate');

const escapeCsv = (val) => {
  if (val === null || val === undefined) return '""';
  const s = String(val);
  return `"${s.replace(/"/g, '""')}"`;
};

const exportOwnersCsv = async (req, res, next) => {
  try {
    const { orgQuery } = await buildOwnerFilterContext(req.query);
    const orgs = await Organization.find(orgQuery).sort({ createdAt: -1 }).lean();
    const enriched = await enrichOrganizations(orgs);

    const headers = [
      'Business Name',
      'Owner Name',
      'Email',
      'Phone',
      'Registration Date (IST)',
      'Onboarding Date (IST)',
      'Subscription Status',
      'Trial Status',
      'Plan Name',
      'Expiry Date (IST)',
      'Employees',
      'Instagram Accounts',
      'Facebook Pages',
      'Account Status',
      'Total Paid (INR)',
    ];

    const rows = enriched.map((o) =>
      [
        escapeCsv(o.businessName),
        escapeCsv(o.ownerName),
        escapeCsv(o.email),
        escapeCsv(o.phone),
        escapeCsv(o.registrationDateIST),
        escapeCsv(o.onboardingDateIST || 'N/A'),
        escapeCsv(o.subscriptionStatus),
        escapeCsv(o.trialStatus),
        escapeCsv(o.planName),
        escapeCsv(o.expiryDateIST || 'N/A'),
        o.totalEmployees,
        o.instagramAccountsCount,
        o.facebookPagesCount,
        escapeCsv(o.isActive ? 'Active' : 'Blocked'),
        o.totalPaidAmount || 0,
      ].join(',')
    );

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
    const { query } = await buildPaymentQuery(req.query);
    const payments = await SubscriptionPayment.find(query)
      .populate('organizationId', 'name email phone')
      .populate('ownerId', 'firstName lastName email')
      .populate('recordedBy', 'fullName')
      .populate('approvedBy', 'fullName')
      .sort({ paymentDate: -1 })
      .lean();

    const headers = [
      'Payment Ref',
      'Business Name',
      'Owner Name',
      'Owner Email',
      'Source',
      'Category',
      'Amount (INR)',
      'Payment Method',
      'Transaction Ref / UTR',
      'Payment Date (IST)',
      'Plan',
      'Duration',
      'Status',
      'Approved / Recorded By',
      'Rejection Reason',
    ];

    const rows = payments.map((p) =>
      [
        escapeCsv(p.paymentReference),
        escapeCsv(p.organizationId?.name || ''),
        escapeCsv(p.ownerId ? `${p.ownerId.firstName} ${p.ownerId.lastName}`.trim() : 'N/A'),
        escapeCsv(p.ownerId?.email || p.organizationId?.email || ''),
        escapeCsv(p.source || 'superadmin_manual'),
        escapeCsv(p.category),
        p.amount,
        escapeCsv(p.paymentMethod),
        escapeCsv(p.transactionReference || ''),
        escapeCsv(formatDateIST(p.paymentDate, true)),
        escapeCsv(p.subscriptionPlan),
        escapeCsv(p.durationDays > 0 ? `${p.durationDays} days` : `${p.durationMonths || 1} month(s)`),
        escapeCsv(p.status),
        escapeCsv(p.approvedBy?.fullName || p.recordedBy?.fullName || 'System'),
        escapeCsv(p.rejectionReason || ''),
      ].join(',')
    );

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

const SubscriptionPayment = require('../../models/SubscriptionPayment');
const Organization = require('../../models/Organization');
const User = require('../../models/User');
const Notification = require('../../models/Notification');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');
const { resolveIstDateRange, formatDateIST } = require('../../utils/istDate');
const { applyApprovedPaymentToSubscription, getPlatformSettings } = require('../../services/subscriptionService');
const { emitSuperAdminNotification } = require('../../services/superAdminNotificationService');

const logAudit = async (adminId, adminName, action, targetOrgId, targetUserId, details = {}, req = null) => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      targetOrganizationId: targetOrgId,
      targetUserId,
      entityType: 'SubscriptionPayment',
      entityId: String(details?.paymentId || targetOrgId || ''),
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Payment log error:', err.message);
  }
};

/**
 * Shared filter builder for Payment Requests, Manual Ledger, and CSV Export.
 */
const buildPaymentQuery = async (queryParams = {}) => {
  const {
    status = '',
    category = '',
    paymentMethod = '',
    source = '',
    organizationId = '',
    search = '',
    datePreset = '',
    month = '',
    year = '',
    fromDate = '',
    toDate = '',
  } = queryParams;

  const { startDate, endDate, filterType, label } = resolveIstDateRange({
    datePreset,
    month,
    year,
    fromDate,
    toDate,
  });

  const query = {};
  if (status) query.status = status;
  if (category) query.category = category;
  if (paymentMethod) query.paymentMethod = paymentMethod;
  if (source) query.source = source;
  if (organizationId) query.organizationId = organizationId;

  if (startDate && endDate) {
    query.paymentDate = { $gte: startDate, $lte: endDate };
  }

  if (search && search.trim()) {
    const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const [matchingOrgs, matchingOwners] = await Promise.all([
      Organization.find({ $or: [{ name: regex }, { email: regex }, { phone: regex }] }).select('_id').lean(),
      User.find({ $or: [{ firstName: regex }, { lastName: regex }, { email: regex }, { phone: regex }] })
        .select('organizationId')
        .lean(),
    ]);
    const orgIds = Array.from(
      new Set([
        ...matchingOrgs.map((o) => String(o._id)),
        ...matchingOwners.map((u) => String(u.organizationId)),
      ])
    );

    query.$or = [
      { paymentReference: regex },
      { transactionReference: regex },
      ...(orgIds.length > 0 ? [{ organizationId: { $in: orgIds } }] : []),
    ];
  }

  return { query, dateRange: { startDate, endDate, filterType, label } };
};

const recordPayment = async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    const {
      organizationId,
      category = 'main_subscription',
      amount,
      currency = settings.currency || 'INR',
      paymentMethod = 'UPI',
      transactionReference,
      paymentDate = new Date(),
      subscriptionPlan = settings.planName || 'LevoraLead Pro',
      durationMonths = 1,
      durationDays = 0,
      status = 'confirmed',
      notes = '',
      receiptUrl = '',
      activateSubscriptionNow = false,
    } = req.body;

    if (!organizationId || !amount) {
      return res.status(400).json({
        success: false,
        message: 'Organization and Payment Amount are required.',
      });
    }

    const org = await Organization.findById(organizationId);
    if (!org) {
      return res.status(404).json({ success: false, message: 'Organization not found' });
    }

    const owner =
      (await User.findOne({
        organizationId,
        role: { $in: ['owner', 'managing_director', 'md'] },
      })) || (await User.findOne({ organizationId }));

    if (!owner) {
      return res.status(404).json({ success: false, message: 'Owner user not found for this organization.' });
    }

    if (transactionReference && transactionReference.trim() !== '') {
      const existingRef = await SubscriptionPayment.findOne({
        transactionReference: transactionReference.trim(),
        status: { $in: ['pending', 'confirmed'] },
      });
      if (existingRef) {
        return res.status(400).json({
          success: false,
          message: `Duplicate Payment Error: A payment with reference "${transactionReference}" already exists (Ref: ${existingRef.paymentReference}).`,
        });
      }
    }

    const timestamp = Date.now().toString().slice(-6);
    const randomHex = Math.floor(Math.random() * 900 + 100);
    const paymentReference = `LL-PAY-${timestamp}-${randomHex}`;

    const initialStatus = activateSubscriptionNow && status === 'confirmed' ? 'pending' : status;

    const payment = await SubscriptionPayment.create({
      paymentReference,
      organizationId,
      ownerId: owner._id,
      source: 'superadmin_manual',
      category,
      amount: parseFloat(amount),
      currency,
      paymentMethod,
      transactionReference: transactionReference ? transactionReference.trim() : '',
      paymentDate: new Date(paymentDate),
      subscriptionPlan,
      durationDays: parseInt(durationDays, 10) || 0,
      durationMonths: parseInt(durationDays, 10) > 0 ? 0 : parseInt(durationMonths, 10) || 1,
      status: initialStatus,
      recordedBy: req.superAdmin._id,
      confirmedAt: initialStatus === 'confirmed' ? new Date() : null,
      confirmedBy: initialStatus === 'confirmed' ? req.superAdmin._id : null,
      approvedAt: initialStatus === 'confirmed' ? new Date() : null,
      approvedBy: initialStatus === 'confirmed' ? req.superAdmin._id : null,
      notes: notes.trim(),
      receiptUrl,
    });

    if (activateSubscriptionNow && status === 'confirmed') {
      await applyApprovedPaymentToSubscription({
        payment,
        superAdmin: req.superAdmin,
      });
    }

    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'PAYMENT_RECORDED',
      organizationId,
      owner._id,
      { paymentId: payment._id, paymentReference, amount, status: payment.status },
      req
    );

    return res.status(201).json({
      success: true,
      message: `Manual payment ${paymentReference} recorded successfully!`,
      data: payment,
    });
  } catch (err) {
    next(err);
  }
};

const getPayments = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      sortBy = 'paymentDate',
      sortOrder = 'desc',
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const skip = (pageNum - 1) * limitNum;

    const { query, dateRange } = await buildPaymentQuery(req.query);

    const allowedSort = new Set(['paymentDate', 'createdAt', 'amount', 'status']);
    const safeSort = allowedSort.has(sortBy) ? sortBy : 'paymentDate';
    const safeDir = sortOrder === 'asc' ? 1 : -1;

    const [total, payments, pendingCount, confirmedCount, rejectedCount] = await Promise.all([
      SubscriptionPayment.countDocuments(query),
      SubscriptionPayment.find(query)
        .populate('organizationId', 'name legalName email phone isActive')
        .populate('ownerId', 'firstName lastName email phone avatar')
        .populate('recordedBy', 'fullName email')
        .populate('approvedBy', 'fullName email')
        .populate('rejectedBy', 'fullName email')
        .sort({ [safeSort]: safeDir, createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      SubscriptionPayment.countDocuments({ status: 'pending' }),
      SubscriptionPayment.countDocuments({ status: 'confirmed' }),
      SubscriptionPayment.countDocuments({ status: { $in: ['rejected', 'failed'] } }),
    ]);

    return res.json({
      success: true,
      data: payments,
      dateRange,
      counts: {
        pending: pendingCount,
        confirmed: confirmedCount,
        rejected: rejectedCount,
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

const approvePayment = async (req, res, next) => {
  try {
    const paymentId = req.params.id;
    const { notes = '' } = req.body || {};

    const payment = await SubscriptionPayment.findById(paymentId);
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }

    if (payment.status === 'confirmed') {
      return res.status(409).json({
        success: false,
        message: 'This payment has already been approved. Duplicate approvals are prevented.',
      });
    }

    const { subscription, appliedStartDate, appliedEndDate } = await applyApprovedPaymentToSubscription({
      payment,
      superAdmin: req.superAdmin,
      notes: String(notes || '').trim(),
    });

    const org = await Organization.findById(payment.organizationId).select('name').lean();

    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'PAYMENT_APPROVED',
      payment.organizationId,
      payment.ownerId,
      {
        paymentId: payment._id,
        paymentReference: payment.paymentReference,
        transactionReference: payment.transactionReference,
        amount: payment.amount,
        appliedStartDate,
        appliedEndDate,
        reason: notes || 'Payment verified and approved',
      },
      req
    );

    await emitSuperAdminNotification({
      title: `Payment Approved: ${org?.name || payment.paymentReference}`,
      message: `₹${payment.amount.toLocaleString('en-IN')} approved by ${req.superAdmin.fullName}. Access valid through ${formatDateIST(appliedEndDate)}.`,
      category: 'payment_approved',
      soundType: 'none',
      organizationId: payment.organizationId,
      ownerId: payment.ownerId,
      paymentId: payment._id,
      linkUrl: '/superadmin/payments',
      idempotencyKey: `sa-pay-approved-${payment._id}`,
    });

    return res.json({
      success: true,
      message: `Payment ${payment.paymentReference} approved and subscription updated!`,
      data: {
        payment,
        subscription,
        appliedStartDate,
        appliedEndDate,
      },
    });
  } catch (err) {
    next(err);
  }
};

const rejectPayment = async (req, res, next) => {
  try {
    const paymentId = req.params.id;
    const { reason = '' } = req.body || {};

    if (!reason || reason.trim().length < 5) {
      return res.status(400).json({
        success: false,
        message: 'A detailed rejection reason (at least 5 characters) is required.',
      });
    }

    const payment = await SubscriptionPayment.findById(paymentId);
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }

    if (payment.status !== 'pending') {
      return res.status(409).json({
        success: false,
        message: `Cannot reject payment with current status "${payment.status}". Only pending payments can be rejected.`,
      });
    }

    payment.status = 'rejected';
    payment.rejectionReason = reason.trim();
    payment.rejectedAt = new Date();
    payment.rejectedBy = req.superAdmin._id;
    await payment.save();

    const org = await Organization.findById(payment.organizationId).select('name').lean();

    if (payment.ownerId) {
      await Notification.create({
        organizationId: payment.organizationId,
        recipientId: payment.ownerId,
        title: 'Subscription Payment Rejected',
        message: `Your payment (${payment.paymentReference}) was rejected. Reason: ${reason.trim()}. Please submit a valid payment.`,
        type: 'subscription_payment_rejected',
        linkUrl: '/subscription',
        idempotencyKey: `owner-pay-rejected-${payment._id}`,
      }).catch(() => {});
    }

    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'PAYMENT_REJECTED',
      payment.organizationId,
      payment.ownerId,
      {
        paymentId: payment._id,
        paymentReference: payment.paymentReference,
        transactionReference: payment.transactionReference,
        amount: payment.amount,
        reason: reason.trim(),
      },
      req
    );

    await emitSuperAdminNotification({
      title: `Payment Rejected: ${org?.name || payment.paymentReference}`,
      message: `₹${payment.amount.toLocaleString('en-IN')} (${payment.paymentReference}) rejected. Reason: ${reason.trim()}`,
      category: 'payment_rejected',
      soundType: 'none',
      organizationId: payment.organizationId,
      ownerId: payment.ownerId,
      paymentId: payment._id,
      linkUrl: '/superadmin/payments',
      idempotencyKey: `sa-pay-rejected-${payment._id}`,
    });

    return res.json({
      success: true,
      message: `Payment ${payment.paymentReference} has been rejected.`,
      data: payment,
    });
  } catch (err) {
    next(err);
  }
};

const updatePaymentStatus = async (req, res, next) => {
  try {
    const paymentId = req.params.id;
    const { status, refundReason, refundReference, reason } = req.body;

    if (!status || !['pending', 'confirmed', 'rejected', 'failed', 'refunded'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Valid payment status is required.' });
    }

    if (status === 'confirmed') {
      return approvePayment(req, res, next);
    }

    if (status === 'rejected') {
      req.body.reason = reason || refundReason || '';
      return rejectPayment(req, res, next);
    }

    const payment = await SubscriptionPayment.findById(paymentId);
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }

    payment.status = status;
    if (status === 'refunded') {
      payment.refundDetails = {
        refundedAt: new Date(),
        refundReference: refundReference || '',
        refundReason: refundReason || 'Refund processed by Super Admin',
        refundedBy: req.superAdmin._id,
      };
    }

    await payment.save();
    const auditAction = status === 'refunded' ? 'PAYMENT_REFUNDED' : 'PAYMENT_STATUS_UPDATED';
    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      auditAction,
      payment.organizationId,
      payment.ownerId,
      { paymentId: payment._id, status, refundReason },
      req
    );

    return res.json({
      success: true,
      message: `Payment status updated to "${status}".`,
      data: payment,
    });
  } catch (err) {
    next(err);
  }
};

const getPaymentReceipt = async (req, res, next) => {
  try {
    const paymentId = req.params.id;
    const payment = await SubscriptionPayment.findById(paymentId)
      .populate('organizationId')
      .populate('ownerId', 'firstName lastName email phone avatar')
      .populate('recordedBy', 'fullName email')
      .populate('approvedBy', 'fullName email')
      .populate('rejectedBy', 'fullName email')
      .lean();

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }

    return res.json({
      success: true,
      data: payment,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  buildPaymentQuery,
  recordPayment,
  getPayments,
  approvePayment,
  rejectPayment,
  updatePaymentStatus,
  getPaymentReceipt,
};

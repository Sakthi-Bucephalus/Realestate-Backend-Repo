const SubscriptionPayment = require('../../models/SubscriptionPayment');
const Subscription = require('../../models/Subscription');
const Organization = require('../../models/Organization');
const User = require('../../models/User');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');

const logAudit = async (adminId, adminName, action, targetOrgId, targetUserId, details = {}, req = null) => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      targetOrganizationId: targetOrgId,
      targetUserId,
      entityType: 'SubscriptionPayment',
      entityId: String(targetOrgId || ''),
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Payment log error:', err.message);
  }
};

const recordPayment = async (req, res, next) => {
  try {
    const {
      organizationId,
      category = 'main_subscription',
      amount,
      currency = 'INR',
      paymentMethod = 'UPI',
      transactionReference,
      paymentDate = new Date(),
      subscriptionPlan = 'STARTER',
      durationMonths = 1,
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

    const owner = await User.findOne({
      organizationId,
      role: { $in: ['owner', 'managing_director', 'md'] },
    }) || await User.findOne({ organizationId });

    if (!owner) {
      return res.status(404).json({ success: false, message: 'Owner user not found for this organization.' });
    }

    if (transactionReference && transactionReference.trim() !== '') {
      const existingRef = await SubscriptionPayment.findOne({
        transactionReference: transactionReference.trim(),
        status: { $ne: 'failed' },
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

    const payment = await SubscriptionPayment.create({
      paymentReference,
      organizationId,
      ownerId: owner._id,
      category,
      amount: parseFloat(amount),
      currency,
      paymentMethod,
      transactionReference: transactionReference ? transactionReference.trim() : '',
      paymentDate: new Date(paymentDate),
      subscriptionPlan,
      durationMonths: parseInt(durationMonths, 10) || 1,
      status,
      recordedBy: req.superAdmin._id,
      confirmedAt: status === 'confirmed' ? new Date() : null,
      confirmedBy: status === 'confirmed' ? req.superAdmin._id : null,
      notes: notes.trim(),
      receiptUrl,
    });

    if (activateSubscriptionNow && status === 'confirmed') {
      let sub = await Subscription.findOne({ organizationId });
      const months = parseInt(durationMonths, 10) || 1;
      const startDate = new Date();
      const endDate = new Date(startDate);
      endDate.setMonth(endDate.getMonth() + months);

      if (sub) {
        sub.status = 'active';
        sub.planName = subscriptionPlan;
        sub.subscriptionStartDate = startDate;
        sub.subscriptionEndDate = endDate;
        sub.price = parseFloat(amount);
        sub.statusHistory.unshift({
          status: 'active',
          reason: `Auto-activated from manual payment (${paymentReference})`,
          changedBy: req.superAdmin._id,
          changedByName: req.superAdmin.fullName,
          changedAt: new Date(),
        });
        await sub.save();
      }
    }

    await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'PAYMENT_RECORDED', organizationId, owner._id, { paymentReference, amount, status }, req);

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
      status = '',
      category = '',
      paymentMethod = '',
      organizationId = '',
      search = '',
    } = req.query;

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (status) query.status = status;
    if (category) query.category = category;
    if (paymentMethod) query.paymentMethod = paymentMethod;
    if (organizationId) query.organizationId = organizationId;

    if (search) {
      const matchingOrgs = await Organization.find({
        $or: [{ name: new RegExp(search, 'i') }, { email: new RegExp(search, 'i') }],
      }).select('_id');
      const orgIds = matchingOrgs.map((o) => o._id);

      query.$or = [
        { paymentReference: new RegExp(search, 'i') },
        { transactionReference: new RegExp(search, 'i') },
        { organizationId: { $in: orgIds } },
      ];
    }

    const total = await SubscriptionPayment.countDocuments(query);
    const payments = await SubscriptionPayment.find(query)
      .populate('organizationId', 'name legalName email phone')
      .populate('ownerId', 'firstName lastName email')
      .populate('recordedBy', 'fullName email')
      .sort({ paymentDate: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    return res.json({
      success: true,
      data: payments,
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

const updatePaymentStatus = async (req, res, next) => {
  try {
    const paymentId = req.params.id;
    const { status, refundReason, refundReference } = req.body;

    if (!status || !['pending', 'confirmed', 'failed', 'refunded'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Valid payment status is required.' });
    }

    const payment = await SubscriptionPayment.findById(paymentId);
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }

    payment.status = status;

    if (status === 'confirmed') {
      payment.confirmedAt = new Date();
      payment.confirmedBy = req.superAdmin._id;
    } else if (status === 'refunded') {
      payment.refundDetails = {
        refundedAt: new Date(),
        refundReference: refundReference || '',
        refundReason: refundReason || 'Refund processed by Super Admin',
        refundedBy: req.superAdmin._id,
      };
    }

    await payment.save();
    const auditAction = status === 'confirmed' ? 'PAYMENT_CONFIRMED' : 'PAYMENT_REFUNDED';
    await logAudit(req.superAdmin._id, req.superAdmin.fullName, auditAction, payment.organizationId, payment.ownerId, { status, refundReason }, req);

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
      .populate('ownerId', 'firstName lastName email phone')
      .populate('recordedBy', 'fullName email')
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
  recordPayment,
  getPayments,
  updatePaymentStatus,
  getPaymentReceipt,
};

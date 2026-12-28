const SubscriptionPayment = require('../models/SubscriptionPayment');
const Organization = require('../models/Organization');
const {
  getPlatformSettings,
  getOrganizationSubscriptionOverview,
} = require('../services/subscriptionService');
const {
  decodeBase64Image,
  savePaymentProofImage,
} = require('../services/uploadService');
const { emitSuperAdminNotification } = require('../services/superAdminNotificationService');
const { resolveOwnerIdForOrg } = require('../utils/ownerContext');
const { isManagingDirectorRole } = require('../constants/roles');

/**
 * Public plan & trial info for registration & pricing screens (no sensitive info).
 */
const getPublicPlanConfig = async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    return res.json({
      success: true,
      data: {
        planName: settings.planName,
        planDescription: settings.planDescription,
        price: settings.price,
        currency: settings.currency,
        durationUnit: settings.durationUnit,
        durationValue: settings.durationValue,
        freeTrialDays: settings.freeTrialDays,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get authenticated user's organization subscription status, QR config, reminder & payment history.
 */
const getMySubscription = async (req, res, next) => {
  try {
    const overview = await getOrganizationSubscriptionOverview(req.organizationId);
    return res.json({
      success: true,
      data: overview,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Submit a manual QR payment verification request (Owner / MD / Admin).
 * Pending payment does NOT unlock the subscription.
 */
const submitPaymentRequest = async (req, res, next) => {
  try {
    if (!isManagingDirectorRole(req.user.role) && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        message: 'Only the Organization Owner / Managing Director can submit subscription payments.',
      });
    }

    const {
      transactionReference,
      amount,
      paymentMethod = 'UPI',
      notes = '',
      paymentProofBase64 = '',
      paymentProofMime = '',
    } = req.body || {};

    const cleanUtr = String(transactionReference || '').trim();
    if (!cleanUtr || cleanUtr.length < 4) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid UTR / Transaction ID (minimum 4 characters).',
      });
    }

    const settings = await getPlatformSettings();
    const numericAmount = parseFloat(amount || settings.price);
    if (Number.isNaN(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Valid payment amount is required.',
      });
    }

    // Prevent duplicate UTR submissions across pending or confirmed payments
    const existingUtr = await SubscriptionPayment.findOne({
      transactionReference: new RegExp(`^${cleanUtr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
      status: { $in: ['pending', 'confirmed'] },
    }).lean();

    if (existingUtr) {
      return res.status(409).json({
        success: false,
        message: `This UTR / Transaction ID ("${cleanUtr}") has already been submitted (${existingUtr.paymentReference}).`,
      });
    }

    let paymentProofUrl = '';
    if (paymentProofBase64) {
      const { buffer, declaredMime } = decodeBase64Image(paymentProofBase64, paymentProofMime);
      const saved = await savePaymentProofImage({
        buffer,
        declaredMime,
        organizationId: req.organizationId,
      });
      paymentProofUrl = saved.relativePath;
    }

    const overview = await getOrganizationSubscriptionOverview(req.organizationId);
    const isRenewal = overview.status === 'active' || overview.status === 'expired' || overview.paymentHistory.some((p) => p.status === 'confirmed');
    const ownerId = await resolveOwnerIdForOrg(req.organizationId, req.user._id);
    const org = await Organization.findById(req.organizationId).select('name email').lean();

    const timestamp = Date.now().toString().slice(-6);
    const randomHex = Math.floor(Math.random() * 900 + 100);
    const paymentReference = `LL-PAY-${timestamp}-${randomHex}`;

    const payment = await SubscriptionPayment.create({
      paymentReference,
      organizationId: req.organizationId,
      ownerId,
      submittedBy: req.user._id,
      source: 'customer_qr',
      category: isRenewal ? 'subscription_renewal' : 'main_subscription',
      amount: numericAmount,
      currency: settings.currency || 'INR',
      paymentMethod: ['UPI', 'Bank Transfer', 'Cash', 'Other'].includes(paymentMethod) ? paymentMethod : 'UPI',
      transactionReference: cleanUtr,
      paymentDate: new Date(),
      subscriptionPlan: settings.planName,
      durationDays: settings.durationUnit === 'days' ? settings.durationValue : 0,
      durationMonths: settings.durationUnit === 'months' ? settings.durationValue : 0,
      status: 'pending',
      notes: String(notes || '').trim(),
      paymentProofUrl,
      receiptUrl: paymentProofUrl,
    });

    await emitSuperAdminNotification({
      title: `New Payment Request: ${org?.name || 'Owner'}`,
      message: `${org?.name || 'An Owner'} submitted ₹${numericAmount.toLocaleString('en-IN')} via ${payment.paymentMethod} (UTR: ${cleanUtr}). Pending verification.`,
      category: 'payment_request',
      soundType: 'payment',
      organizationId: req.organizationId,
      ownerId,
      paymentId: payment._id,
      linkUrl: '/superadmin/payments',
      idempotencyKey: `sa-payment-req-${payment._id}`,
      metadata: {
        paymentReference,
        amount: numericAmount,
        transactionReference: cleanUtr,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Payment submitted successfully! Your payment is Pending Verification by Super Admin.',
      data: payment,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * List current organization's subscription payment history.
 */
const getMyPaymentHistory = async (req, res, next) => {
  try {
    const payments = await SubscriptionPayment.find({ organizationId: req.organizationId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return res.json({
      success: true,
      data: payments,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getPublicPlanConfig,
  getMySubscription,
  submitPaymentRequest,
  getMyPaymentHistory,
};

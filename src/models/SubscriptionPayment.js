const mongoose = require('mongoose');

const RefundDetailsSchema = new mongoose.Schema(
  {
    refundedAt: { type: Date, default: null },
    refundReference: { type: String, default: '' },
    refundReason: { type: String, default: '' },
    refundedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'SuperAdmin' },
  },
  { _id: false }
);

const SubscriptionPaymentSchema = new mongoose.Schema(
  {
    paymentReference: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    category: {
      type: String,
      enum: ['main_subscription', 'subscription_renewal', 'other_service'],
      default: 'main_subscription',
      required: true,
    },
    amount: {
      type: Number,
      required: [true, 'Amount is required'],
      min: [0.01, 'Amount must be greater than zero'],
    },
    currency: {
      type: String,
      default: 'INR',
    },
    paymentMethod: {
      type: String,
      enum: ['UPI', 'Bank Transfer', 'Cash', 'Other'],
      required: true,
    },
    transactionReference: {
      type: String,
      trim: true,
      default: '',
    },
    paymentDate: {
      type: Date,
      default: Date.now,
      index: true,
    },
    subscriptionPlan: {
      type: String,
      default: 'LevoraLead Pro',
    },
    durationDays: {
      type: Number,
      default: 0,
      min: 0,
    },
    durationMonths: {
      type: Number,
      default: 1,
      min: 0,
    },
    status: {
      type: String,
      enum: ['pending', 'confirmed', 'rejected', 'failed', 'refunded'],
      default: 'confirmed',
      index: true,
    },
    source: {
      type: String,
      enum: ['customer_qr', 'superadmin_manual'],
      default: 'superadmin_manual',
      index: true,
    },
    submittedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      required: false,
      default: null,
    },
    confirmedAt: {
      type: Date,
      default: null,
    },
    confirmedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      default: null,
    },
    rejectionReason: {
      type: String,
      default: '',
    },
    appliedStartDate: {
      type: Date,
      default: null,
    },
    appliedEndDate: {
      type: Date,
      default: null,
    },
    notes: {
      type: String,
      default: '',
    },
    receiptUrl: {
      type: String,
      default: '',
    },
    paymentProofUrl: {
      type: String,
      default: '',
    },
    refundDetails: {
      type: RefundDetailsSchema,
      default: () => ({}),
    },
  },
  {
    timestamps: true,
  }
);

SubscriptionPaymentSchema.index({ organizationId: 1, paymentDate: -1 });
SubscriptionPaymentSchema.index({ status: 1, paymentDate: -1 });
SubscriptionPaymentSchema.index({ status: 1, approvedAt: -1 });
SubscriptionPaymentSchema.index({ transactionReference: 1 });

module.exports = mongoose.model('SubscriptionPayment', SubscriptionPaymentSchema);

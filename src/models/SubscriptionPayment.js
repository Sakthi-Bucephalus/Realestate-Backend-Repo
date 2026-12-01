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
      default: 'STARTER',
    },
    durationMonths: {
      type: Number,
      default: 1,
      min: 1,
    },
    status: {
      type: String,
      enum: ['pending', 'confirmed', 'failed', 'refunded'],
      default: 'confirmed',
      index: true,
    },
    recordedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      required: true,
    },
    confirmedAt: {
      type: Date,
      default: Date.now,
    },
    confirmedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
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

module.exports = mongoose.model('SubscriptionPayment', SubscriptionPaymentSchema);

const mongoose = require('mongoose');

const StatusHistorySchema = new mongoose.Schema(
  {
    status: { type: String, required: true },
    reason: { type: String, default: '' },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'SuperAdmin' },
    changedByName: { type: String, default: 'Super Admin' },
    changedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const SubscriptionSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    planName: {
      type: String,
      default: '30_DAY_FREE_TRIAL',
    },
    status: {
      type: String,
      enum: ['trial', 'active', 'expired', 'payment_pending', 'suspended', 'cancelled'],
      default: 'trial',
      index: true,
    },
    hasUsedFreeTrial: {
      type: Boolean,
      default: true,
    },
    trialStartDate: {
      type: Date,
      default: Date.now,
    },
    trialEndDate: {
      type: Date,
      default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // Default 30 days
      index: true,
    },
    subscriptionStartDate: {
      type: Date,
      default: null,
    },
    subscriptionEndDate: {
      type: Date,
      default: null,
      index: true,
    },
    durationDays: {
      type: Number,
      default: 0,
    },
    billingCycle: {
      type: String,
      enum: ['daily', 'monthly', 'yearly', 'custom'],
      default: 'monthly',
    },
    price: {
      type: Number,
      default: 0,
      min: 0,
    },
    currency: {
      type: String,
      default: 'INR',
    },
    scheduledRenewal: {
      isScheduled: { type: Boolean, default: false },
      planName: { type: String, default: '' },
      startDate: { type: Date, default: null },
      endDate: { type: Date, default: null },
      durationDays: { type: Number, default: 0 },
      durationMonths: { type: Number, default: 0 },
      price: { type: Number, default: 0 },
      paymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPayment', default: null },
    },
    lastReminderSentForExpiry: {
      expiryTimestamp: { type: Number, default: 0 },
      daysSent: { type: [Number], default: [] },
    },
    statusHistory: [StatusHistorySchema],
    notes: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

SubscriptionSchema.virtual('remainingDays').get(function () {
  const targetDate =
    this.status === 'trial'
      ? this.trialEndDate
      : this.subscriptionEndDate || this.trialEndDate;
  if (!targetDate) return 0;
  const diffTime = new Date(targetDate).getTime() - Date.now();
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
  return Math.max(0, diffDays);
});

SubscriptionSchema.virtual('isExpired').get(function () {
  if (['expired', 'suspended', 'cancelled'].includes(this.status)) return true;
  const targetDate =
    this.status === 'trial'
      ? this.trialEndDate
      : this.subscriptionEndDate || this.trialEndDate;
  if (!targetDate) return false;
  return new Date(targetDate).getTime() < Date.now();
});

module.exports = mongoose.model('Subscription', SubscriptionSchema);

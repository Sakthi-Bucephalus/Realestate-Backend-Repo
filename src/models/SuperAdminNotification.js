const mongoose = require('mongoose');

const SuperAdminNotificationSchema = new mongoose.Schema(
  {
    idempotencyKey: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    message: {
      type: String,
      required: true,
    },
    category: {
      type: String,
      enum: [
        'registration',
        'onboarding',
        'payment_request',
        'payment_approved',
        'payment_rejected',
        'subscription_expiry',
        'subscription_renewal',
        'account_status',
        'integration_alert',
        'system_alert',
      ],
      default: 'system_alert',
      index: true,
    },
    soundType: {
      type: String,
      enum: ['payment', 'registration', 'alert', 'none'],
      default: 'alert',
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SubscriptionPayment',
      default: null,
    },
    linkUrl: {
      type: String,
      default: '',
    },
    isRead: {
      type: Boolean,
      default: false,
      index: true,
    },
    readAt: {
      type: Date,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
  }
);

SuperAdminNotificationSchema.index({ isRead: 1, createdAt: -1 });
SuperAdminNotificationSchema.index({ category: 1, createdAt: -1 });

module.exports = mongoose.model('SuperAdminNotification', SuperAdminNotificationSchema);

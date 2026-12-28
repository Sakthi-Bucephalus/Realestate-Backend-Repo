const mongoose = require('mongoose');

const NotificationSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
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
    type: {
      type: String,
      enum: [
        'follow_up_due',
        'follow_up_overdue',
        'site_visit_upcoming',
        'site_visit_rescheduled',
        'site_visit_assigned',
        'site_visit_checked_in',
        'site_visit_completed',
        'site_visit_cancelled',
        'site_visit_missed',
        'booking_created',
        'booking_confirmed',
        'payment_recorded',
        'payment_received',
        'account_status',
        'subscription_expiry_reminder',
        'subscription_activated',
        'subscription_payment_rejected',
        'system_alert',
      ],
      default: 'system_alert',
    },
    idempotencyKey: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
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

NotificationSchema.index({ organizationId: 1, recipientId: 1, isRead: 1, createdAt: -1 });

module.exports = mongoose.model('Notification', NotificationSchema);

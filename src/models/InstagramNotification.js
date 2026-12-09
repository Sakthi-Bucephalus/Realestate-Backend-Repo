const mongoose = require('mongoose');
const { INSTAGRAM_NOTIFICATION_TYPES } = require('../constants/instagram');

const InstagramNotificationSchema = new mongoose.Schema(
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
    instagramAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramAccount',
      default: null,
    },
    type: {
      type: String,
      enum: INSTAGRAM_NOTIFICATION_TYPES,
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
    linkUrl: {
      type: String,
      default: '/instagram/overview',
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

InstagramNotificationSchema.index({ organizationId: 1, recipientId: 1, isRead: 1, createdAt: -1 });

module.exports = mongoose.model('InstagramNotification', InstagramNotificationSchema);

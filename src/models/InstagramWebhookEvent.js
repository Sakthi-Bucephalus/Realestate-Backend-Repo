const mongoose = require('mongoose');

const InstagramWebhookEventSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
      index: true,
    },
    instagramAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramAccount',
      default: null,
      index: true,
    },
    eventId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
    },
    objectType: {
      type: String,
      enum: ['instagram', 'page'],
      default: 'instagram',
    },
    eventType: {
      type: String,
      enum: ['MESSAGE', 'COMMENT', 'STORY_REPLY', 'STORY_MENTION', 'REACTION', 'ACCOUNT', 'UNKNOWN'],
      default: 'UNKNOWN',
      index: true,
    },
    instagramUserId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    senderId: {
      type: String,
      trim: true,
      default: '',
    },
    mediaId: {
      type: String,
      trim: true,
      default: '',
    },
    commentId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    messageId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    status: {
      type: String,
      enum: ['RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'DUPLICATE', 'IGNORED'],
      default: 'RECEIVED',
      index: true,
    },
    attemptCount: {
      type: Number,
      default: 0,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    errorMessage: {
      type: String,
      default: '',
    },
    receivedAt: {
      type: Date,
      default: Date.now,
    },
    processedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

InstagramWebhookEventSchema.index({ organizationId: 1, receivedAt: -1 });
InstagramWebhookEventSchema.index({ status: 1, receivedAt: -1 });

module.exports = mongoose.model('InstagramWebhookEvent', InstagramWebhookEventSchema);

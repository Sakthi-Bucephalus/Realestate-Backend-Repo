const mongoose = require('mongoose');

const JobLogSchema = new mongoose.Schema(
  {
    stage: { type: String, default: '' },
    message: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

const InstagramPublishingJobSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    instagramAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramAccount',
      required: true,
      index: true,
    },
    mediaRecordId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramMedia',
      required: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    mediaProductType: {
      type: String,
      enum: ['FEED', 'REELS'],
      default: 'FEED',
    },
    status: {
      type: String,
      enum: ['SCHEDULED', 'UPLOADING', 'PROCESSING', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'CANCELLED'],
      default: 'SCHEDULED',
      index: true,
    },
    scheduledAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    containerId: {
      type: String,
      default: '',
    },
    publishedIgMediaId: {
      type: String,
      default: '',
    },
    attemptCount: {
      type: Number,
      default: 0,
    },
    maxAttempts: {
      type: Number,
      default: 3,
    },
    nextRetryAt: {
      type: Date,
      default: null,
      index: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
    },
    lastError: {
      type: String,
      default: '',
    },
    logs: {
      type: [JobLogSchema],
      default: [],
    },
    publishedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

InstagramPublishingJobSchema.index({ status: 1, scheduledAt: 1 });
InstagramPublishingJobSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = mongoose.model('InstagramPublishingJob', InstagramPublishingJobSchema);

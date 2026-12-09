const mongoose = require('mongoose');

const MediaCtaLinkConfigSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true, default: '', maxlength: 80 },
    url: { type: String, trim: true, default: '', maxlength: 2048 },
    relatedAutomationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramAutomation',
      default: null,
    },
    usageType: {
      type: String,
      enum: ['COMMENT_TO_DM', 'CAPTION_TEXT', 'BIO_LINK_REFERENCE', 'NONE'],
      default: 'COMMENT_TO_DM',
    },
  },
  { _id: false }
);

const InstagramMediaSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    instagramAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramAccount',
      required: true,
      index: true,
    },
    igMediaId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    mediaType: {
      type: String,
      enum: ['IMAGE', 'VIDEO', 'REELS', 'CAROUSEL_ALBUM', 'STORY'],
      default: 'IMAGE',
    },
    mediaProductType: {
      type: String,
      enum: ['FEED', 'REELS', 'STORY'],
      default: 'FEED',
    },
    caption: {
      type: String,
      default: '',
      maxlength: 2200,
    },
    mediaUrl: {
      type: String,
      default: '',
    },
    thumbnailUrl: {
      type: String,
      default: '',
    },
    localFilePath: {
      type: String,
      default: '',
    },
    mimeType: {
      type: String,
      default: '',
    },
    fileSize: {
      type: Number,
      default: 0,
    },
    locationName: {
      type: String,
      trim: true,
      default: '',
    },
    locationId: {
      type: String,
      trim: true,
      default: '',
    },
    permalink: {
      type: String,
      default: '',
    },
    status: {
      type: String,
      enum: ['DRAFT', 'UPLOADING', 'PROCESSING', 'SCHEDULED', 'PUBLISHING', 'PUBLISHED', 'FAILED'],
      default: 'DRAFT',
      index: true,
    },
    scheduledAt: {
      type: Date,
      default: null,
      index: true,
    },
    publishedAt: {
      type: Date,
      default: null,
      index: true,
    },
    likesCount: {
      type: Number,
      default: 0,
    },
    commentsCount: {
      type: Number,
      default: 0,
    },
    ctaLinkConfig: {
      type: MediaCtaLinkConfigSchema,
      default: () => ({}),
    },
    metaContainerId: {
      type: String,
      default: '',
    },
    lastError: {
      type: String,
      default: '',
    },
    source: {
      type: String,
      enum: ['SYNCED_FROM_META', 'CREATED_IN_CRM'],
      default: 'CREATED_IN_CRM',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

InstagramMediaSchema.index({ organizationId: 1, instagramAccountId: 1, status: 1, createdAt: -1 });
InstagramMediaSchema.index({ organizationId: 1, instagramAccountId: 1, igMediaId: 1 });
InstagramMediaSchema.index({ organizationId: 1, mediaProductType: 1, publishedAt: -1 });

module.exports = mongoose.model('InstagramMedia', InstagramMediaSchema);

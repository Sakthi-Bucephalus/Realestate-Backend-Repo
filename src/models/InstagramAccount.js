const mongoose = require('mongoose');
const { INSTAGRAM_INTEGRATION_METHODS } = require('../constants/instagram');

const InstagramAccountSchema = new mongoose.Schema(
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
    connectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    integrationMethod: {
      type: String,
      enum: Object.values(INSTAGRAM_INTEGRATION_METHODS),
      default: INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN,
    },
    instagramUserId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    instagramScopedId: {
      type: String,
      trim: true,
      default: '',
    },
    username: {
      type: String,
      required: true,
      trim: true,
    },
    name: {
      type: String,
      trim: true,
      default: '',
    },
    profilePictureUrl: {
      type: String,
      default: '',
    },
    biography: {
      type: String,
      default: '',
    },
    website: {
      type: String,
      default: '',
    },
    accountType: {
      type: String,
      enum: ['BUSINESS', 'MEDIA_CREATOR', 'PERSONAL', 'UNKNOWN'],
      default: 'BUSINESS',
    },
    followersCount: {
      type: Number,
      default: 0,
    },
    mediaCount: {
      type: Number,
      default: 0,
    },
    // Linked Facebook Page fields (used for Facebook Login for Instagram Graph API)
    facebookUserId: {
      type: String,
      trim: true,
      default: '',
    },
    facebookPageId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    facebookPageName: {
      type: String,
      trim: true,
      default: '',
    },
    // AES-256-GCM encrypted tokens (never returned in JSON responses)
    encryptedAccessToken: {
      type: String,
      default: '',
      select: false,
    },
    encryptedPageAccessToken: {
      type: String,
      default: '',
      select: false,
    },
    tokenExpiresAt: {
      type: Date,
      default: null,
    },
    tokenRefreshedAt: {
      type: Date,
      default: null,
    },
    grantedPermissions: {
      type: [String],
      default: [],
    },
    requiredPermissions: {
      type: [String],
      default: [],
    },
    missingPermissions: {
      type: [String],
      default: [],
    },
    permissionsStatus: {
      type: String,
      enum: ['GRANTED', 'PARTIAL', 'MISSING', 'REVOKED'],
      default: 'GRANTED',
    },
    status: {
      type: String,
      enum: ['CONNECTED', 'DISCONNECTED', 'EXPIRED', 'NEEDS_REAUTHORIZATION', 'ERROR'],
      default: 'CONNECTED',
      index: true,
    },
    webhookSubscribed: {
      type: Boolean,
      default: false,
    },
    webhookSubscriptionStatus: {
      type: String,
      enum: ['SUBSCRIBED', 'NOT_SUBSCRIBED', 'FAILED'],
      default: 'NOT_SUBSCRIBED',
    },
    webhookSubscribedAt: {
      type: Date,
      default: null,
    },
    lastWebhookError: {
      type: String,
      default: '',
    },
    lastSyncedAt: {
      type: Date,
      default: null,
    },
    lastSyncStatus: {
      type: String,
      enum: ['SUCCESS', 'FAILED', 'IDLE'],
      default: 'IDLE',
    },
    lastErrorMessage: {
      type: String,
      default: '',
    },
    connectedAt: {
      type: Date,
      default: Date.now,
    },
    disconnectedAt: {
      type: Date,
      default: null,
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
    appReviewNotes: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

InstagramAccountSchema.index({ organizationId: 1, instagramUserId: 1 }, { unique: true });
InstagramAccountSchema.index({ instagramUserId: 1, status: 1 });
InstagramAccountSchema.index({ facebookPageId: 1, status: 1 });
InstagramAccountSchema.index({ organizationId: 1, status: 1 });

module.exports = mongoose.model('InstagramAccount', InstagramAccountSchema);

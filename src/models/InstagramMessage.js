const mongoose = require('mongoose');
const InstagramCtaButtonSchema = require('./InstagramCtaButtonSchema');

const AttachmentSchema = new mongoose.Schema(
  {
    type: { type: String, default: 'image' },
    url: { type: String, default: '' },
    mimeType: { type: String, default: '' },
    title: { type: String, default: '' },
  },
  { _id: false }
);

const InstagramMessageSchema = new mongoose.Schema(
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
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramConversation',
      required: true,
      index: true,
    },
    externalMessageId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    direction: {
      type: String,
      enum: ['INBOUND', 'OUTBOUND'],
      required: true,
    },
    senderType: {
      type: String,
      enum: ['CUSTOMER', 'AUTOMATION', 'EMPLOYEE'],
      required: true,
    },
    senderUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    automationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramAutomation',
      default: null,
    },
    messageType: {
      type: String,
      enum: [
        'TEXT',
        'IMAGE',
        'VIDEO',
        'AUDIO',
        'STORY_REPLY',
        'STORY_MENTION',
        'BUTTON_TEMPLATE',
        'GENERIC_TEMPLATE',
        'PRIVATE_REPLY',
        'UNSUPPORTED',
      ],
      default: 'TEXT',
    },
    text: {
      type: String,
      default: '',
    },
    attachments: {
      type: [AttachmentSchema],
      default: [],
    },
    ctaButtons: {
      type: [InstagramCtaButtonSchema],
      default: [],
    },
    replyToStoryId: {
      type: String,
      default: '',
    },
    replyToStoryUrl: {
      type: String,
      default: '',
    },
    replyToCommentId: {
      type: String,
      default: '',
    },
    replyToMediaId: {
      type: String,
      default: '',
    },
    deliveryStatus: {
      type: String,
      enum: ['RECEIVED', 'SENT', 'DELIVERED', 'FAILED', 'UNSUPPORTED'],
      default: 'SENT',
    },
    errorMessage: {
      type: String,
      default: '',
    },
    rawPayload: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    sentAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

InstagramMessageSchema.index({ conversationId: 1, sentAt: -1 });
InstagramMessageSchema.index({ organizationId: 1, externalMessageId: 1 });
InstagramMessageSchema.index({ organizationId: 1, sentAt: -1 });

module.exports = mongoose.model('InstagramMessage', InstagramMessageSchema);

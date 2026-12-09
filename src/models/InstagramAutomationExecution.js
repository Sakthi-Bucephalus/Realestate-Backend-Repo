const mongoose = require('mongoose');

const InstagramAutomationExecutionSchema = new mongoose.Schema(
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
    automationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramAutomation',
      required: true,
      index: true,
    },
    webhookEventId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramWebhookEvent',
      default: null,
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'InstagramConversation',
      default: null,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      default: null,
    },
    automationName: {
      type: String,
      default: '',
    },
    automationType: {
      type: String,
      enum: ['DM', 'COMMENT', 'STORY'],
      required: true,
      index: true,
    },
    triggerEvent: {
      type: String,
      default: '',
    },
    triggerText: {
      type: String,
      default: '',
    },
    matchedKeyword: {
      type: String,
      default: '',
    },
    customerInstagramId: {
      type: String,
      default: '',
      index: true,
    },
    customerUsername: {
      type: String,
      default: '',
    },
    mediaId: {
      type: String,
      default: '',
      index: true,
    },
    commentId: {
      type: String,
      default: '',
      index: true,
    },
    storyId: {
      type: String,
      default: '',
    },
    messageStatus: {
      type: String,
      enum: ['SENT', 'FAILED', 'SKIPPED', 'PENDING'],
      default: 'PENDING',
      index: true,
    },
    publicReplyStatus: {
      type: String,
      enum: ['NOT_APPLICABLE', 'SENT', 'FAILED', 'SKIPPED'],
      default: 'NOT_APPLICABLE',
    },
    leadCreationStatus: {
      type: String,
      enum: ['NOT_TRIGGERED', 'CREATED', 'LINKED_EXISTING', 'FAILED'],
      default: 'NOT_TRIGGERED',
    },
    errorDetails: {
      type: String,
      default: '',
    },
    executedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

InstagramAutomationExecutionSchema.index({ organizationId: 1, executedAt: -1 });
InstagramAutomationExecutionSchema.index({ organizationId: 1, automationType: 1, messageStatus: 1, executedAt: -1 });
InstagramAutomationExecutionSchema.index({ organizationId: 1, commentId: 1 });

module.exports = mongoose.model('InstagramAutomationExecution', InstagramAutomationExecutionSchema);

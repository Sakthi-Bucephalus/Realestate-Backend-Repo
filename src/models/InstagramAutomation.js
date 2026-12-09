const mongoose = require('mongoose');
const InstagramCtaButtonSchema = require('./InstagramCtaButtonSchema');
const { INSTAGRAM_MAX_CONFIGURED_BUTTONS } = require('../constants/instagram');

const QualificationQuestionSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    question: { type: String, required: true, trim: true },
    fieldMapping: {
      type: String,
      enum: ['notes', 'budgetMax', 'preferredLocation', 'preferredPropertyType', 'email', 'phone', 'name'],
      default: 'notes',
    },
    required: { type: Boolean, default: false },
  },
  { _id: false }
);

const InstagramAutomationSchema = new mongoose.Schema(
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
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    name: {
      type: String,
      required: [true, 'Automation name is required'],
      trim: true,
      maxlength: 120,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    type: {
      type: String,
      enum: ['DM', 'COMMENT', 'STORY'],
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'PAUSED', 'DRAFT'],
      default: 'ACTIVE',
      index: true,
    },
    priority: {
      type: Number,
      default: 10,
      min: 1,
      max: 100,
    },
    triggers: {
      matchType: {
        type: String,
        enum: ['EXACT', 'CONTAINS', 'ANY'],
        default: 'CONTAINS',
      },
      keywords: {
        type: [String],
        default: [],
      },
      exclusionKeywords: {
        type: [String],
        default: [],
      },
      caseSensitive: {
        type: Boolean,
        default: false,
      },
      // Comment automation targeting
      mediaId: {
        type: String,
        trim: true,
        default: 'ALL',
      },
      mediaCaption: {
        type: String,
        default: '',
      },
      mediaThumbnailUrl: {
        type: String,
        default: '',
      },
      mediaType: {
        type: String,
        enum: ['ALL', 'IMAGE', 'VIDEO', 'REELS', 'CAROUSEL_ALBUM', 'STORY'],
        default: 'ALL',
      },
      // Story automation targeting
      storyId: {
        type: String,
        trim: true,
        default: 'ALL',
      },
    },
    response: {
      messageFormat: {
        type: String,
        enum: ['button_template', 'generic_template', 'text_with_links'],
        default: 'button_template',
      },
      messageText: {
        type: String,
        required: [true, 'Response message text is required'],
        trim: true,
        maxlength: 1000,
      },
      publicReplyEnabled: {
        type: Boolean,
        default: false,
      },
      publicReplyText: {
        type: String,
        trim: true,
        default: '',
        maxlength: 500,
      },
      personalizationEnabled: {
        type: Boolean,
        default: true,
      },
      ctaButtons: {
        type: [InstagramCtaButtonSchema],
        default: [],
        validate: {
          validator: (arr) => !Array.isArray(arr) || arr.length <= INSTAGRAM_MAX_CONFIGURED_BUTTONS,
          message: `Maximum ${INSTAGRAM_MAX_CONFIGURED_BUTTONS} CTA buttons can be configured per automation.`,
        },
      },
    },
    leadQualification: {
      enabled: {
        type: Boolean,
        default: false,
      },
      autoCreateLead: {
        type: Boolean,
        default: true,
      },
      assignToEmployeeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
      questions: {
        type: [QualificationQuestionSchema],
        default: [],
      },
    },
    settings: {
      startDate: {
        type: Date,
        default: null,
      },
      endDate: {
        type: Date,
        default: null,
      },
      preventDuplicate: {
        type: Boolean,
        default: true,
      },
      cooldownMinutes: {
        type: Number,
        default: 60,
        min: 0,
      },
      humanTakeoverOnReply: {
        type: Boolean,
        default: false,
      },
      optOutKeywords: {
        type: [String],
        default: ['stop', 'unsubscribe', 'optout', 'opt out'],
      },
    },
    stats: {
      triggeredCount: { type: Number, default: 0 },
      sentCount: { type: Number, default: 0 },
      failedCount: { type: Number, default: 0 },
      leadsGeneratedCount: { type: Number, default: 0 },
      lastExecutedAt: { type: Date, default: null },
    },
  },
  {
    timestamps: true,
  }
);

InstagramAutomationSchema.index({ organizationId: 1, instagramAccountId: 1, type: 1, status: 1 });
InstagramAutomationSchema.index({ organizationId: 1, type: 1, priority: 1 });
InstagramAutomationSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = mongoose.model('InstagramAutomation', InstagramAutomationSchema);

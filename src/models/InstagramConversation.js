const mongoose = require('mongoose');

const InternalNoteSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 1000 },
    authorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    authorName: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const CollectedAnswerSchema = new mongoose.Schema(
  {
    key: { type: String, default: '' },
    question: { type: String, default: '' },
    answer: { type: String, default: '' },
    fieldMapping: { type: String, default: 'notes' },
    answeredAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const InstagramConversationSchema = new mongoose.Schema(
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
    participantId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    participantUsername: {
      type: String,
      trim: true,
      default: '',
    },
    participantName: {
      type: String,
      trim: true,
      default: '',
    },
    participantProfilePic: {
      type: String,
      default: '',
    },
    status: {
      type: String,
      enum: ['OPEN', 'CLOSED'],
      default: 'OPEN',
      index: true,
    },
    unreadCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    isAutomated: {
      type: Boolean,
      default: false,
      index: true,
    },
    humanTakeover: {
      type: Boolean,
      default: false,
    },
    takenOverBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    takenOverAt: {
      type: Date,
      default: null,
    },
    assignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      default: null,
      index: true,
    },
    lastMessageText: {
      type: String,
      default: '',
    },
    lastMessageType: {
      type: String,
      default: 'TEXT',
    },
    lastMessageDirection: {
      type: String,
      enum: ['INBOUND', 'OUTBOUND'],
      default: 'INBOUND',
    },
    lastMessageAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    // Tracks the 24-hour standard messaging window permitted by Meta
    lastCustomerMessageAt: {
      type: Date,
      default: null,
    },
    messagingWindowExpiresAt: {
      type: Date,
      default: null,
    },
    isOptedOut: {
      type: Boolean,
      default: false,
    },
    qualificationState: {
      activeAutomationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'InstagramAutomation',
        default: null,
      },
      currentStepIndex: {
        type: Number,
        default: 0,
      },
      collectedAnswers: {
        type: [CollectedAnswerSchema],
        default: [],
      },
      completed: {
        type: Boolean,
        default: false,
      },
    },
    internalNotes: {
      type: [InternalNoteSchema],
      default: [],
    },
    tags: {
      type: [String],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

InstagramConversationSchema.index({ organizationId: 1, instagramAccountId: 1, participantId: 1 }, { unique: true });
InstagramConversationSchema.index({ organizationId: 1, status: 1, lastMessageAt: -1 });
InstagramConversationSchema.index({ organizationId: 1, assignedTo: 1, lastMessageAt: -1 });
InstagramConversationSchema.index({ organizationId: 1, unreadCount: 1, lastMessageAt: -1 });

module.exports = mongoose.model('InstagramConversation', InstagramConversationSchema);

const mongoose = require('mongoose');
const { INSTAGRAM_NOTIFICATION_TYPES } = require('../constants/instagram');
const { ROLES } = require('../constants/roles');

const InstagramSettingsSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
      index: true,
    },
    automationSettings: {
      defaultAutomationStatus: {
        type: String,
        enum: ['ACTIVE', 'PAUSED', 'DRAFT'],
        default: 'ACTIVE',
      },
      defaultReplyText: {
        type: String,
        default: 'Thank you for reaching out! Our real estate team will assist you shortly.',
      },
      humanTakeoverAutoPause: {
        type: Boolean,
        default: true,
      },
      preventDuplicateEvents: {
        type: Boolean,
        default: true,
      },
      duplicateWindowMinutes: {
        type: Number,
        default: 60,
        min: 1,
        max: 1440,
      },
      respect24HourWindow: {
        type: Boolean,
        default: true,
      },
    },
    teamSettings: {
      allowedRoles: {
        type: [String],
        default: [
          ROLES.MANAGING_DIRECTOR,
          ROLES.OWNER,
          ROLES.DIRECTOR,
          ROLES.BUSINESS_MANAGER,
          ROLES.ZONAL_MANAGER,
          ROLES.SALES_MANAGER,
          ROLES.ADMIN,
          ROLES.EMPLOYEE,
        ],
      },
      assignmentMode: {
        type: String,
        enum: ['ROUND_ROBIN', 'DEFAULT_OWNER', 'SPECIFIC_USER'],
        default: 'ROUND_ROBIN',
      },
      defaultAssigneeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
      roundRobinCursor: {
        type: Number,
        default: 0,
      },
      allowEmployeesManageAutomations: {
        type: Boolean,
        default: false,
      },
      allowEmployeesManageInbox: {
        type: Boolean,
        default: true,
      },
      allowEmployeesPublishContent: {
        type: Boolean,
        default: false,
      },
    },
    notificationSettings: {
      enabledCategories: {
        type: [String],
        default: INSTAGRAM_NOTIFICATION_TYPES,
      },
      notifyOnNewLead: { type: Boolean, default: true },
      notifyOnTokenExpiry: { type: Boolean, default: true },
      notifyOnFailures: { type: Boolean, default: true },
    },
    privacySettings: {
      dataRetentionDays: {
        type: Number,
        default: 365,
        min: 30,
        max: 3650,
      },
      deleteDataOnDisconnect: {
        type: Boolean,
        default: false,
      },
      requireLeadConsent: {
        type: Boolean,
        default: false,
      },
      lastDataDeletionRequestAt: {
        type: Date,
        default: null,
      },
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('InstagramSettings', InstagramSettingsSchema);

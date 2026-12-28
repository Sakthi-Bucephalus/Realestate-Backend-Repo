const mongoose = require('mongoose');

const ReminderScheduleItemSchema = new mongoose.Schema(
  {
    daysBefore: { type: Number, required: true, min: 0, max: 90 },
    enabled: { type: Boolean, default: true },
    message: {
      type: String,
      default:
        'Your LevoraLead subscription expires in {days} day(s). Renew now to continue enjoying unlimited access.',
    },
  },
  { _id: false }
);

const PlatformSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'default',
      unique: true,
      index: true,
    },
    planName: {
      type: String,
      default: 'LevoraLead Pro',
      trim: true,
    },
    planDescription: {
      type: String,
      default:
        'Complete LevoraLead Real Estate CRM, Instagram Automation, Facebook Instant Forms & Team Operations Suite.',
      trim: true,
    },
    price: {
      type: Number,
      default: 4999,
      min: 0,
    },
    currency: {
      type: String,
      default: 'INR',
      trim: true,
    },
    durationUnit: {
      type: String,
      enum: ['days', 'months'],
      default: 'days',
    },
    durationValue: {
      type: Number,
      default: 30,
      min: 1,
    },
    freeTrialDays: {
      type: Number,
      default: 30,
      min: 1,
      max: 365,
    },
    freeTrialPlanName: {
      type: String,
      default: '30_DAY_FREE_TRIAL',
      trim: true,
    },
    paymentInstructions: {
      type: String,
      default:
        'Scan the QR code below with any UPI app, complete the payment, enter your UTR / Transaction ID, and upload payment proof for verification.',
      trim: true,
    },
    qrCodePath: {
      type: String,
      default: '',
    },
    qrCodeMeta: {
      fileName: { type: String, default: '' },
      mimeType: { type: String, default: '' },
      fileSize: { type: Number, default: 0 },
      uploadedAt: { type: Date, default: null },
      uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'SuperAdmin', default: null },
    },
    globalSubscriptionEnforcement: {
      type: Boolean,
      default: true,
    },
    autoActivateOnApproval: {
      type: Boolean,
      default: true,
    },
    allowEarlyRenewal: {
      type: Boolean,
      default: true,
    },
    earlyRenewalPreserveDays: {
      type: Boolean,
      default: true,
    },
    reminders: {
      enabled: { type: Boolean, default: true },
      schedule: {
        type: [ReminderScheduleItemSchema],
        default: () => [
          {
            daysBefore: 5,
            enabled: true,
            message:
              'Your LevoraLead subscription expires in {days} days. Renew now to continue enjoying unlimited access.',
          },
          {
            daysBefore: 3,
            enabled: true,
            message:
              'Your LevoraLead subscription expires in {days} days. Renew now to avoid service interruption.',
          },
          {
            daysBefore: 1,
            enabled: true,
            message:
              'Your LevoraLead subscription expires tomorrow! Renew now to keep full access.',
          },
        ],
      },
    },
    notificationPreferences: {
      soundEnabled: { type: Boolean, default: true },
      paymentNotification: { type: Boolean, default: true },
      registrationNotification: { type: Boolean, default: true },
      subscriptionNotification: { type: Boolean, default: true },
      systemAlertNotification: { type: Boolean, default: true },
      volume: { type: Number, default: 0.7, min: 0, max: 1 },
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('PlatformSettings', PlatformSettingsSchema);

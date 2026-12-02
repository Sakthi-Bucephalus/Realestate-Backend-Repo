const mongoose = require('mongoose');
const {
  SITE_VISIT_STATUSES,
  GPS_VERIFICATION_STATUSES,
  SITE_VISIT_OUTCOMES,
} = require('../constants/statuses');

const GpsCaptureSchema = new mongoose.Schema(
  {
    captured: {
      type: Boolean,
      default: false,
    },
    latitude: {
      type: Number,
      default: null,
    },
    longitude: {
      type: Number,
      default: null,
    },
    accuracy: {
      type: Number,
      default: null,
    },
    serverTimestamp: {
      type: Date,
      default: null,
    },
    distanceFromProperty: {
      type: Number,
      default: null,
    },
    geofenceRadiusUsed: {
      type: Number,
      default: 100,
    },
    geofenceStatus: {
      type: String,
      enum: ['INSIDE', 'OUTSIDE', 'NOT_CONFIGURED', 'UNKNOWN'],
      default: 'UNKNOWN',
    },
    verificationStatus: {
      type: String,
      enum: [...Object.values(GPS_VERIFICATION_STATUSES), 'Pending', ''],
      default: 'Pending',
    },
    originalVerificationStatus: {
      type: String,
      default: '',
    },
    isManuallyOverridden: {
      type: Boolean,
      default: false,
    },
    overrideDetails: {
      reason: { type: String, default: '' },
      overriddenBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
      overriddenByName: { type: String, default: '' },
      overriddenAt: { type: Date, default: null },
      originalStatus: { type: String, default: '' },
      updatedStatus: { type: String, default: '' },
    },
    errorCode: {
      type: String,
      default: '',
    },
    errorMessage: {
      type: String,
      default: '',
    },
  },
  { _id: false }
);

const ActivityHistoryItemSchema = new mongoose.Schema(
  {
    eventType: { type: String, required: true },
    oldValue: { type: mongoose.Schema.Types.Mixed, default: null },
    newValue: { type: mongoose.Schema.Types.Mixed, default: null },
    reason: { type: String, default: '' },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    actorName: { type: String, default: 'System' },
    serverTimestamp: { type: Date, default: Date.now },
  },
  { _id: true }
);

const SiteVisitSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    businessUnit: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    zone: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    team: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    visitCode: {
      type: String,
      required: true,
      trim: true,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      default: null,
      index: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      default: null,
      index: true,
    },
    visitorName: {
      type: String,
      required: [true, 'Visitor name is required'],
      trim: true,
    },
    visitorPhone: {
      type: String,
      required: [true, 'Visitor phone is required'],
      trim: true,
    },
    propertyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Property',
      required: [true, 'Property is required for site visit'],
      index: true,
    },
    assignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Assigned executive is required'],
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    scheduledTime: {
      type: Date,
      required: [true, 'Scheduled date and time is required'],
      index: true,
    },
    purpose: {
      type: String,
      trim: true,
      default: 'Property Inspection',
    },
    instructions: {
      type: String,
      trim: true,
      default: '',
    },
    meetingPoint: {
      type: String,
      default: 'Site Office',
    },
    transportRequired: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: Object.values(SITE_VISIT_STATUSES),
      default: SITE_VISIT_STATUSES.SCHEDULED,
      index: true,
    },
    checkIn: {
      type: GpsCaptureSchema,
      default: () => ({}),
    },
    checkOut: {
      type: GpsCaptureSchema,
      default: () => ({}),
    },
    durationMinutes: {
      type: Number,
      default: null,
    },
    lastKnownLocation: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      accuracy: { type: Number, default: null },
      serverTimestamp: { type: Date, default: null },
      source: {
        type: String,
        enum: ['CHECK_IN', 'CHECK_OUT', 'NONE'],
        default: 'NONE',
      },
      distanceFromProperty: { type: Number, default: null },
      verificationStatus: { type: String, default: '' },
    },
    outcome: {
      type: String,
      enum: SITE_VISIT_OUTCOMES,
      default: 'Pending Visit',
    },
    feedbackNotes: {
      type: String,
      default: '',
    },
    customerRequirements: {
      type: String,
      default: '',
    },
    nextFollowUpDate: {
      type: Date,
      default: null,
    },
    cancellationReason: {
      type: String,
      default: '',
    },
    missedAlertSent: {
      type: Boolean,
      default: false,
    },
    reminders: {
      sent24h: { type: Boolean, default: false },
      sent2h: { type: Boolean, default: false },
    },
    activityHistory: {
      type: [ActivityHistoryItemSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

SiteVisitSchema.index({ organizationId: 1, scheduledTime: -1 });
SiteVisitSchema.index({ organizationId: 1, status: 1, scheduledTime: -1 });
SiteVisitSchema.index({ organizationId: 1, assignedTo: 1, scheduledTime: -1 });
SiteVisitSchema.index({ organizationId: 1, zone: 1, team: 1 });
SiteVisitSchema.index({ organizationId: 1, 'checkIn.serverTimestamp': -1 });
SiteVisitSchema.index({ organizationId: 1, 'checkOut.serverTimestamp': -1 });
SiteVisitSchema.index({ organizationId: 1, 'checkIn.verificationStatus': 1 });

module.exports = mongoose.model('SiteVisit', SiteVisitSchema);

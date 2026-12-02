const mongoose = require('mongoose');

const SiteVisitAuditLogSchema = new mongoose.Schema(
  {
    siteVisitId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SiteVisit',
      required: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    actorName: {
      type: String,
      default: 'System',
    },
    eventType: {
      type: String,
      required: true,
      index: true,
    },
    oldValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    newValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    reason: {
      type: String,
      default: '',
    },
    serverTimestamp: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    timestamps: false,
  }
);

SiteVisitAuditLogSchema.index({ organizationId: 1, siteVisitId: 1, serverTimestamp: -1 });

module.exports = mongoose.model('SiteVisitAuditLog', SiteVisitAuditLogSchema);

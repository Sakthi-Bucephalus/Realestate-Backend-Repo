const mongoose = require('mongoose');

const EntitlementHistorySchema = new mongoose.Schema(
  {
    feature: { type: String, required: true },
    enabled: { type: Boolean, required: true },
    reason: { type: String, default: '' },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'SuperAdmin' },
    changedByName: { type: String, default: 'Super Admin' },
    changedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const FeatureEntitlementSchema = new mongoose.Schema(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    facebookModuleEnabled: {
      type: Boolean,
      default: true,
      index: true,
    },
    leadManagementEnabled: {
      type: Boolean,
      default: true,
    },
    followUpAutomationEnabled: {
      type: Boolean,
      default: true,
    },
    employeeManagementEnabled: {
      type: Boolean,
      default: true,
    },
    businessManagementEnabled: {
      type: Boolean,
      default: true,
    },
    reportsAnalyticsEnabled: {
      type: Boolean,
      default: true,
    },
    maxEmployeesAllowed: {
      type: Number,
      default: 50,
    },
    maxLeadsAllowed: {
      type: Number,
      default: 10000,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SuperAdmin',
      default: null,
    },
    history: [EntitlementHistorySchema],
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('FeatureEntitlement', FeatureEntitlementSchema);

const FeatureEntitlement = require('../../models/FeatureEntitlement');
const User = require('../../models/User');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');

const logAudit = async (adminId, adminName, action, targetOrgId, details = {}, req = null) => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      targetOrganizationId: targetOrgId,
      entityType: 'FeatureEntitlement',
      entityId: String(targetOrgId || ''),
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Entitlement log error:', err.message);
  }
};

const getEntitlementsByOwner = async (req, res, next) => {
  try {
    const orgId = req.params.ownerId;
    let entitlement = await FeatureEntitlement.findOne({ organizationId: orgId });

    if (!entitlement) {
      const owner = await User.findOne({ organizationId: orgId });
      entitlement = await FeatureEntitlement.create({
        organizationId: orgId,
        ownerId: owner?._id,
        facebookModuleEnabled: true,
        leadManagementEnabled: true,
        followUpAutomationEnabled: true,
        employeeManagementEnabled: true,
        businessManagementEnabled: true,
        reportsAnalyticsEnabled: true,
      });
    }

    return res.json({
      success: true,
      data: entitlement,
    });
  } catch (err) {
    next(err);
  }
};

const updateEntitlements = async (req, res, next) => {
  try {
    const orgId = req.params.ownerId;
    const {
      facebookModuleEnabled,
      leadManagementEnabled,
      followUpAutomationEnabled,
      employeeManagementEnabled,
      businessManagementEnabled,
      reportsAnalyticsEnabled,
      maxEmployeesAllowed,
      maxLeadsAllowed,
      reason,
    } = req.body;

    let entitlement = await FeatureEntitlement.findOne({ organizationId: orgId });
    if (!entitlement) {
      const owner = await User.findOne({ organizationId: orgId });
      entitlement = new FeatureEntitlement({ organizationId: orgId, ownerId: owner?._id });
    }

    if (facebookModuleEnabled !== undefined) entitlement.facebookModuleEnabled = facebookModuleEnabled;
    if (leadManagementEnabled !== undefined) entitlement.leadManagementEnabled = leadManagementEnabled;
    if (followUpAutomationEnabled !== undefined) entitlement.followUpAutomationEnabled = followUpAutomationEnabled;
    if (employeeManagementEnabled !== undefined) entitlement.employeeManagementEnabled = employeeManagementEnabled;
    if (businessManagementEnabled !== undefined) entitlement.businessManagementEnabled = businessManagementEnabled;
    if (reportsAnalyticsEnabled !== undefined) entitlement.reportsAnalyticsEnabled = reportsAnalyticsEnabled;
    if (maxEmployeesAllowed !== undefined) entitlement.maxEmployeesAllowed = parseInt(maxEmployeesAllowed, 10);
    if (maxLeadsAllowed !== undefined) entitlement.maxLeadsAllowed = parseInt(maxLeadsAllowed, 10);

    entitlement.updatedBy = req.superAdmin._id;
    await entitlement.save();

    await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'FEATURE_TOGGLED', orgId, { updates: req.body, reason }, req);

    return res.json({
      success: true,
      message: 'Feature entitlements updated successfully',
      data: entitlement,
    });
  } catch (err) {
    next(err);
  }
};

const toggleFacebookModule = async (req, res, next) => {
  try {
    const orgId = req.params.ownerId;
    const { enabled, reason } = req.body;

    if (enabled === undefined) {
      return res.status(400).json({ success: false, message: 'The "enabled" boolean flag is required.' });
    }

    let entitlement = await FeatureEntitlement.findOne({ organizationId: orgId });
    if (!entitlement) {
      const owner = await User.findOne({ organizationId: orgId });
      entitlement = new FeatureEntitlement({ organizationId: orgId, ownerId: owner?._id });
    }

    entitlement.facebookModuleEnabled = Boolean(enabled);
    entitlement.updatedBy = req.superAdmin._id;

    entitlement.history.unshift({
      feature: 'facebook_module',
      enabled: Boolean(enabled),
      reason: reason || (enabled ? 'Facebook module enabled by Super Admin' : 'Facebook module restricted by Super Admin'),
      changedBy: req.superAdmin._id,
      changedByName: req.superAdmin.fullName,
      changedAt: new Date(),
    });

    await entitlement.save();

    await logAudit(req.superAdmin._id, req.superAdmin.fullName, 'FACEBOOK_MODULE_TOGGLED', orgId, {
      facebookModuleEnabled: Boolean(enabled),
      reason: reason || '',
      dataPreservationNote: 'All existing connections and historical leads preserved without deletion',
    }, req);

    return res.json({
      success: true,
      message: `Facebook Lead Integration module has been ${enabled ? 'ENABLED' : 'DISABLED'} for this business. Historical leads and connection settings remain intact.`,
      facebookModuleEnabled: entitlement.facebookModuleEnabled,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getEntitlementsByOwner,
  updateEntitlements,
  toggleFacebookModule,
};

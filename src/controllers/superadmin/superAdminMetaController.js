const MetaConnection = require('../../models/MetaConnection');
const FeatureEntitlement = require('../../models/FeatureEntitlement');
const Organization = require('../../models/Organization');

const getMetaStatusByOwner = async (req, res, next) => {
  try {
    const orgId = req.params.ownerId;

    const [conn, entitlement, org] = await Promise.all([
      MetaConnection.findOne({ organizationId: orgId })
        .select('-encryptedUserAccessToken')
        .lean(),
      FeatureEntitlement.findOne({ organizationId: orgId }).lean(),
      Organization.findById(orgId).select('name email phone').lean(),
    ]);

    if (!conn) {
      return res.json({
        success: true,
        data: {
          organization: org,
          isConnected: false,
          status: 'DISCONNECTED',
          healthStatus: 'UNCHECKED',
          facebookModuleEnabled: entitlement ? entitlement.facebookModuleEnabled : true,
          connectedPages: [],
          totalLeadsImported: 0,
          lastSyncAt: null,
          message: 'No active Facebook / Meta Lead Ads account connected for this organization.',
        },
      });
    }

    const safePages = (conn.selectedPages || []).map((page) => ({
      pageId: page.pageId,
      pageName: page.pageName,
      pageCategory: page.pageCategory || '',
      isSubscribedToWebhook: page.isSubscribedToWebhook,
      webhookSubscribedAt: page.webhookSubscribedAt,
      formsCount: page.forms?.length || 0,
      forms: (page.forms || []).map((form) => ({
        formId: form.formId,
        formName: form.formName,
        status: form.status,
        leadsCount: form.leadsCount,
        lastSyncedAt: form.lastSyncedAt,
      })),
    }));

    return res.json({
      success: true,
      data: {
        organization: org,
        isConnected: conn.status === 'CONNECTED',
        status: conn.status,
        healthStatus: conn.healthStatus,
        healthDetails: conn.healthDetails,
        facebookUserName: conn.facebookUserName,
        facebookUserEmail: conn.facebookUserEmail,
        facebookUserId: conn.facebookUserId,
        connectedAt: conn.createdAt,
        lastHealthCheckAt: conn.lastHealthCheckAt,
        lastSyncAt: conn.lastSyncAt,
        lastSyncStatus: conn.lastSyncStatus,
        lastSyncMessage: conn.lastSyncMessage,
        totalLeadsImported: conn.totalLeadsImported || 0,
        connectedPages: safePages,
        facebookModuleEnabled: entitlement ? entitlement.facebookModuleEnabled : true,
      },
    });
  } catch (err) {
    next(err);
  }
};

const getGlobalMetaOverview = async (req, res, next) => {
  try {
    const connections = await MetaConnection.find()
      .populate('organizationId', 'name legalName email phone isActive')
      .populate('connectedBy', 'firstName lastName email')
      .select('-encryptedUserAccessToken')
      .sort({ createdAt: -1 })
      .lean();

    const entitlements = await FeatureEntitlement.find().lean();
    const entMap = Object.fromEntries(entitlements.map((e) => [String(e.organizationId), e.facebookModuleEnabled]));

    const enriched = connections.map((conn) => {
      const orgId = conn.organizationId?._id ? String(conn.organizationId._id) : String(conn.organizationId);
      const formsCount = (conn.selectedPages || []).reduce((acc, p) => acc + (p.forms?.length || 0), 0);

      return {
        id: conn._id,
        organization: conn.organizationId,
        connectedBy: conn.connectedBy,
        facebookUserName: conn.facebookUserName,
        status: conn.status,
        healthStatus: conn.healthStatus,
        connectedPagesCount: conn.selectedPages?.length || 0,
        totalFormsCount: formsCount,
        totalLeadsImported: conn.totalLeadsImported || 0,
        lastSyncAt: conn.lastSyncAt,
        connectedAt: conn.createdAt,
        facebookModuleEnabled: entMap[orgId] !== undefined ? entMap[orgId] : true,
      };
    });

    return res.json({
      success: true,
      data: enriched,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getMetaStatusByOwner,
  getGlobalMetaOverview,
};

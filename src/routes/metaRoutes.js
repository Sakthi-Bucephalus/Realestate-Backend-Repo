const express = require('express');
const router = express.Router();
const metaController = require('../controllers/metaController');
const metaWebhookController = require('../controllers/metaWebhookController');
const { requireAuth } = require('../middleware/auth');
const { requireActiveSubscription } = require('../middleware/subscriptionAccess');
const { requirePermission, requireRole, requireModule } = require('../middleware/rbac');
const { ROLES } = require('../constants/roles');
const { MODULES } = require('../constants/modules');

// 1. Public Meta Webhook Endpoints (Called directly by Meta Graph API servers)
router.get('/webhook', metaWebhookController.verifyWebhook);
router.post('/webhook', metaWebhookController.handleWebhookEvent);

// Public Facebook OAuth Redirect Fallback (if Facebook redirects browser to backend instead of SPA)
router.get('/connect/callback', metaController.handleOAuthGetRedirect);
router.get('/connect-meta/callback', metaController.handleOAuthGetRedirect);
router.get('/callback', metaController.handleOAuthGetRedirect);

// 2. Authenticated CRM Meta Integration Management Endpoints
router.use(requireAuth);
router.use(requireActiveSubscription);
router.use(requireModule(MODULES.LEADS));

// Read-only connection status (used by LeadsList header badge and ConnectMetaPage)
router.get('/config', requirePermission('leads.view'), metaController.getConnectionConfig);
router.get('/connection', requirePermission('leads.view'), metaController.getConnection);

// Owner / Managing Director / Authorized Director Meta Management Endpoints
const requireMetaManager = requireRole(ROLES.MANAGING_DIRECTOR, ROLES.OWNER, ROLES.DIRECTOR, ROLES.ADMIN);

router.get('/connect/url', requireMetaManager, requirePermission('leads.edit'), metaController.getConnectUrl);
router.post('/connect/callback', requireMetaManager, requirePermission('leads.edit'), metaController.handleOAuthCallback);
router.get('/pages', requireMetaManager, requirePermission('leads.view'), metaController.refreshPagesAndForms);
router.post('/select-resources', requireMetaManager, requirePermission('leads.edit'), metaController.updateSelectedResources);
router.post('/subscribe-page', requireMetaManager, requirePermission('leads.edit'), metaController.subscribePage);
router.post('/sync', requireMetaManager, requirePermission('leads.edit'), metaController.triggerSync);
router.post('/sync-all', requireMetaManager, requirePermission('leads.edit'), metaController.triggerSyncAll);
router.get('/health', requireMetaManager, requirePermission('leads.view'), metaController.testConnectionHealth);
router.post('/disconnect', requireMetaManager, requirePermission('leads.edit'), metaController.disconnect);

module.exports = router;

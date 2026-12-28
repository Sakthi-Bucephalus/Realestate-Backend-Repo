const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const accountController = require('../controllers/instagram/instagramAccountController');
const webhookController = require('../controllers/instagram/instagramWebhookController');
const automationController = require('../controllers/instagram/instagramAutomationController');
const inboxController = require('../controllers/instagram/instagramInboxController');
const mediaController = require('../controllers/instagram/instagramMediaController');
const insightsController = require('../controllers/instagram/instagramInsightsController');

const { requireAuth } = require('../middleware/auth');
const { requireActiveSubscription } = require('../middleware/subscriptionAccess');
const { requireModule, requirePermission, requireRole } = require('../middleware/rbac');
const { requireInstagramCapability } = require('../middleware/instagramAccess');
const { MODULES } = require('../constants/modules');
const { ROLES } = require('../constants/roles');

const requireIgManager = requireRole(ROLES.MANAGING_DIRECTOR, ROLES.OWNER, ROLES.DIRECTOR, ROLES.ADMIN);

// Dedicated rate limiter for outbound Instagram API actions
const outboundLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Instagram action rate limit exceeded. Please wait briefly.' },
});

// 1. Public Meta Webhook & OAuth Redirect Endpoints (independent from /api/meta/*)
router.get('/webhook', webhookController.verifyWebhook);
router.post('/webhook', webhookController.handleWebhookEvent);
router.get('/connect/callback', accountController.handleOAuthGetRedirect);

// 2. Authenticated CRM Instagram Endpoints
router.use(requireAuth);
router.use(requireActiveSubscription);
router.use(requireModule(MODULES.LEADS));
router.use(requireInstagramCapability('view'));

// Accounts & OAuth
router.get('/config', requirePermission('leads.view'), accountController.getConfigAndCapabilities);
router.get('/accounts', requirePermission('leads.view'), accountController.listAccounts);
router.get('/connect/url', requireIgManager, requirePermission('leads.edit'), accountController.getConnectUrl);
router.post('/connect/callback', requireIgManager, requirePermission('leads.edit'), accountController.handleOAuthCallback);
router.post('/accounts/:id/refresh', requireIgManager, requirePermission('leads.edit'), accountController.refreshAccount);
router.post('/accounts/:id/default', requireIgManager, requirePermission('leads.edit'), accountController.setDefaultAccount);
router.post('/accounts/:id/disconnect', requireIgManager, requirePermission('leads.edit'), accountController.disconnectAccount);

// CTA Validation helper
router.post('/cta/validate', requirePermission('leads.view'), accountController.validateCtaPreview);

// Overview, Analytics, History, Webhook Logs
router.get('/overview', requirePermission('leads.view'), insightsController.getOverview);
router.get('/analytics', requirePermission('leads.view'), insightsController.getAnalytics);
router.get('/history', requirePermission('leads.view'), insightsController.getHistory);
router.get('/webhooks/logs', requireIgManager, requirePermission('leads.view'), insightsController.getWebhookLogs);

// Automations (DM, Comment, Story)
router.get('/automations', requirePermission('leads.view'), automationController.listAutomations);
router.get('/automations/:id', requirePermission('leads.view'), automationController.getAutomationById);
router.post(
  '/automations',
  requireInstagramCapability('manage_automations'),
  requirePermission('leads.edit'),
  automationController.createAutomation
);
router.put(
  '/automations/:id',
  requireInstagramCapability('manage_automations'),
  requirePermission('leads.edit'),
  automationController.updateAutomation
);
router.patch(
  '/automations/:id/toggle',
  requireInstagramCapability('manage_automations'),
  requirePermission('leads.edit'),
  automationController.toggleAutomationStatus
);
router.post(
  '/automations/:id/duplicate',
  requireInstagramCapability('manage_automations'),
  requirePermission('leads.edit'),
  automationController.duplicateAutomation
);
router.delete(
  '/automations/:id',
  requireInstagramCapability('manage_automations'),
  requirePermission('leads.edit'),
  automationController.deleteAutomation
);

// Unified Inbox
router.get('/inbox/conversations', requirePermission('leads.view'), inboxController.listConversations);
router.get('/inbox/conversations/:id', requirePermission('leads.view'), inboxController.getConversationThread);
router.post(
  '/inbox/conversations/:id/reply',
  outboundLimiter,
  requireInstagramCapability('manage_inbox'),
  requirePermission('leads.edit'),
  inboxController.sendReply
);
router.patch(
  '/inbox/conversations/:id/action',
  requireInstagramCapability('manage_inbox'),
  requirePermission('leads.edit'),
  inboxController.updateConversationAction
);
router.post(
  '/inbox/conversations/:id/lead',
  requireInstagramCapability('manage_inbox'),
  requirePermission('leads.create'),
  inboxController.createOrLinkLead
);

// Media, Stories & Content Publishing (Posts & Reels)
router.post(
  '/media/upload',
  requireInstagramCapability('publish_content'),
  requirePermission('leads.edit'),
  express.raw({ type: ['image/jpeg', 'image/png', 'video/mp4', 'video/quicktime'], limit: '100mb' }),
  mediaController.uploadMediaBinary
);
router.post('/media/sync', requirePermission('leads.edit'), mediaController.syncMediaFromMeta);
router.get('/stories', requirePermission('leads.view'), mediaController.getActiveStories);
router.get('/media', requirePermission('leads.view'), mediaController.listMedia);
router.post(
  '/media/draft',
  requireInstagramCapability('publish_content'),
  requirePermission('leads.edit'),
  mediaController.saveDraft
);
router.post(
  '/media/publish',
  outboundLimiter,
  requireInstagramCapability('publish_content'),
  requirePermission('leads.edit'),
  mediaController.publishOrSchedule
);
router.get('/media/jobs', requirePermission('leads.view'), mediaController.listPublishingJobs);
router.delete(
  '/media/:id',
  requireInstagramCapability('publish_content'),
  requirePermission('leads.edit'),
  mediaController.deleteMedia
);

// Notifications
router.get('/notifications', requirePermission('leads.view'), insightsController.listNotifications);
router.patch('/notifications/:id/read', requirePermission('leads.view'), insightsController.markNotificationRead);
router.post('/notifications/mark-all-read', requirePermission('leads.view'), insightsController.markAllNotificationsRead);

// Settings & Data Privacy
router.get('/settings', requirePermission('leads.view'), insightsController.getSettings);
router.put(
  '/settings',
  requireIgManager,
  requireInstagramCapability('manage_settings'),
  requirePermission('leads.edit'),
  insightsController.updateSettings
);
router.post(
  '/settings/data-deletion',
  requireIgManager,
  requireInstagramCapability('manage_settings'),
  requirePermission('leads.edit'),
  insightsController.requestDataDeletion
);

module.exports = router;

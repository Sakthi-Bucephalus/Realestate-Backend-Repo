/**
 * Meta Account Connection & Resource Management Controller
 * EstateFlow CRM - Multi-Tenant Meta Integration
 */

const MetaConnection = require('../models/MetaConnection');
const Lead = require('../models/Lead');
const { encrypt, decrypt, generateOAuthState, verifyOAuthState } = require('../utils/crypto');
const { resolveOwnerContext, canManageMetaConnection } = require('../utils/ownerContext');
const metaService = require('../services/metaService');
const metaSyncService = require('../services/metaSyncService');
const { logAudit } = require('../services/auditService');

/**
 * Compute aggregate webhook subscription status across a connection's pages
 */
const computeWebhookSubscriptionStatus = (pages = []) => {
  if (!Array.isArray(pages) || pages.length === 0) {
    return 'NOT_SUBSCRIBED';
  }
  const subscribedCount = pages.filter((p) => p.isSubscribedToWebhook).length;
  if (subscribedCount === pages.length) return 'SUBSCRIBED';
  if (subscribedCount > 0) return 'PARTIAL';
  if (pages.some((p) => p.webhookSubscriptionStatus === 'FAILED')) return 'FAILED';
  return 'NOT_SUBSCRIBED';
};

/**
 * Filter out Facebook Pages that are already actively connected to another Owner's workspace
 */
const partitionConflictedPages = async (pages, currentOrganizationId) => {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { allowedPages: [], conflictedPages: [] };
  }

  const pageIds = pages.map((p) => String(p.pageId));
  const otherConnections = await MetaConnection.find({
    organizationId: { $ne: currentOrganizationId },
    status: { $ne: 'DISCONNECTED' },
    'selectedPages.pageId': { $in: pageIds },
  })
    .select('organizationId selectedPages.pageId')
    .lean();

  const claimedPageIds = new Set();
  for (const conn of otherConnections) {
    for (const p of conn.selectedPages || []) {
      if (p.pageId) claimedPageIds.add(String(p.pageId));
    }
  }

  const allowedPages = [];
  const conflictedPages = [];

  for (const page of pages) {
    if (claimedPageIds.has(String(page.pageId))) {
      conflictedPages.push({ pageId: page.pageId, pageName: page.pageName });
    } else {
      allowedPages.push(page);
    }
  }

  return { allowedPages, conflictedPages };
};

/**
 * Validate optional frontend origin so OAuth redirects only return to safe http(s) origins
 */
const sanitizeFrontendOrigin = (originValue) => {
  if (!originValue || typeof originValue !== 'string') return '';
  try {
    const parsed = new URL(originValue.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
    return '';
  } catch {
    return '';
  }
};

/**
 * Extract Page target IDs from debug_token granular_scopes
 */
const extractGranularPageTargetIds = (tokenHealth) => {
  const granular = Array.isArray(tokenHealth?.granularScopes) ? tokenHealth.granularScopes : [];
  return Array.from(
    new Set(
      granular
        .filter((g) => ['pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'leads_retrieval'].includes(g.scope))
        .flatMap((g) => (Array.isArray(g.target_ids) ? g.target_ids.map(String) : []))
    )
  );
};

/**
 * 1. Get OAuth Initiation URL with secure CSRF state bound to Owner context
 */
const getConnectUrl = async (req, res, next) => {
  try {
    const appId = process.env.META_APP_ID;
    if (!appId) {
      return res.status(400).json({
        success: false,
        message: 'META_APP_ID is not configured in backend environment variables.',
        instructions: 'Please configure META_APP_ID and META_APP_SECRET in the .env file.',
      });
    }

    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    const customRedirectUri = req.query.redirectUri || req.query.redirect_uri || null;
    const frontendOrigin = sanitizeFrontendOrigin(req.query.frontendOrigin || req.query.frontend_origin || '');
    const authType = req.query.authType || req.query.auth_type || 'rerequest';
    const includeBusinessManagement =
      req.query.includeBusinessManagement === 'true' ||
      req.query.include_business_management === 'true';
    const redirectUri = metaService.getRedirectUri(customRedirectUri);
    const state = generateOAuthState(organizationId, userId, redirectUri, ownerId, frontendOrigin);
    const authUrl = metaService.getOAuthUrl(state, redirectUri, {
      authType,
      includeBusinessManagement,
    });
    const webhookUrl = metaService.getWebhookUrl();

    return res.json({
      success: true,
      authUrl,
      state,
      appId,
      graphVersion: metaService.getGraphApiVersion(),
      redirectUri,
      webhookUrl,
      verifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN || 'estateflow_meta_webhook_verify_token_secure_2026',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 2. Handle OAuth Callback: verify CSRF state + Owner context, exchange code, retrieve pages & forms, persist connection
 */
const handleOAuthCallback = async (req, res, next) => {
  try {
    const { code, state, redirectUri } = req.body;

    if (!code) {
      return res.status(400).json({ success: false, message: 'Authorization code is required' });
    }

    if (!state) {
      return res.status(403).json({
        success: false,
        message: 'OAuth state parameter is required for CSRF protection.',
      });
    }

    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);

    // Verify CSRF state & bind to authenticated Owner / Organization / User
    const stateData = verifyOAuthState(state);
    if (!stateData) {
      return res.status(403).json({ success: false, message: 'Invalid or expired OAuth state token (CSRF protection failed).' });
    }
    if (String(stateData.organizationId) !== String(organizationId)) {
      return res.status(403).json({ success: false, message: 'OAuth state does not match your active organization session.' });
    }
    if (stateData.userId && String(stateData.userId) !== String(userId)) {
      return res.status(403).json({ success: false, message: 'OAuth state does not match the authenticated user session.' });
    }
    if (stateData.ownerId && String(stateData.ownerId) !== String(ownerId)) {
      return res.status(403).json({ success: false, message: 'OAuth state does not match the authorized business Owner.' });
    }

    const stateRedirectUri = stateData.redirectUri || '';

    // Determine the exact redirect URI used in the dialog request:
    // Priority:
    // 1. stateRedirectUri (sealed inside the CSRF state during getConnectUrl)
    // 2. process.env.META_REDIRECT_URI
    // 3. client-sent redirectUri
    const effectiveRedirectUri = stateRedirectUri || process.env.META_REDIRECT_URI || redirectUri || metaService.getRedirectUri();
    console.log(`[MetaConnect] Exchanging OAuth code for owner ${ownerId} (org ${organizationId}) using redirect_uri: "${effectiveRedirectUri}"...`);

    // Exchange code for long-lived tokens
    const tokenResult = await metaService.exchangeCodeForTokens(code, effectiveRedirectUri);
    const { accessToken, expiresAt, userProfile } = tokenResult;

    const tokenHealth = await metaService.checkTokenHealth(accessToken).catch(() => null);
    const granularPageTargetIds = extractGranularPageTargetIds(tokenHealth);

    // Fetch user Pages (with Business Portfolio / granular target fallback if /me/accounts is empty)
    console.log('[MetaConnect] Retrieving managed Facebook Pages...');
    const allPages = await metaService.getUserPages(accessToken, { granularPageTargetIds });
    const { allowedPages: pages, conflictedPages } = await partitionConflictedPages(allPages, organizationId);

    const diagnostics = await metaService.inspectConnectionDiagnostics({
      userAccessToken: accessToken,
      rawPages: allPages,
      conflictedPages,
      tokenHealth,
    });

    const grantedPerms = diagnostics.grantedPermissions || [];
    const effectiveScopes = grantedPerms.length > 0
      ? grantedPerms
      : metaService.getOAuthScopes().split(',').filter(Boolean);

    // Load existing MetaConnection for this organization (never touches any other Owner's connection)
    let connection = await MetaConnection.findOne({ organizationId });
    const existingPagesMap = new Map(
      (connection?.selectedPages || []).map((p) => [String(p.pageId), p])
    );

    // Fetch Forms for each accessible page & attempt webhook subscription
    const pageConfigs = [];
    for (const page of pages) {
      const existingPage = existingPagesMap.get(String(page.pageId));
      const existingFormsMap = new Map(
        (existingPage?.forms || []).map((f) => [String(f.formId), f])
      );

      let forms = [];
      let isSubscribed = false;
      let webhookSubStatus = 'NOT_SUBSCRIBED';
      let lastWebhookError = '';

      if (!page.pageAccessToken) {
        webhookSubStatus = 'FAILED';
        lastWebhookError = 'Missing Page Access Token. Ensure this Facebook account has Full Control (Manage) on this Page.';
      } else {
        try {
          forms = await metaService.getPageLeadForms(page.pageId, page.pageAccessToken);
        } catch (fErr) {
          console.warn(`[MetaConnect] Could not fetch forms for page ${page.pageName}:`, fErr.message);
        }

        try {
          await metaService.subscribePageWebhook(page.pageId, page.pageAccessToken);
          isSubscribed = true;
          webhookSubStatus = 'SUBSCRIBED';
          console.log(`[MetaConnect] Successfully subscribed webhook for page: ${page.pageName}`);
        } catch (subErr) {
          webhookSubStatus = 'FAILED';
          lastWebhookError = subErr.message;
          console.warn(`[MetaConnect] Auto-subscribe webhook failed for page ${page.pageName}:`, subErr.message);
        }
      }

      pageConfigs.push({
        pageId: page.pageId,
        pageName: page.pageName,
        pageCategory: page.pageCategory,
        encryptedPageAccessToken: page.pageAccessToken ? encrypt(page.pageAccessToken) : '',
        isSubscribedToWebhook: isSubscribed,
        webhookSubscriptionStatus: webhookSubStatus,
        webhookSubscribedAt: isSubscribed ? new Date() : null,
        lastWebhookError,
        lastSyncedAt: existingPage?.lastSyncedAt || null,
        isSelected: existingPage ? existingPage.isSelected : true,
        forms: forms.map((f) => {
          const prevForm = existingFormsMap.get(String(f.formId));
          return {
            formId: f.formId,
            formName: f.formName,
            status: f.status,
            leadsCount: f.leadsCount,
            lastSyncedAt: prevForm?.lastSyncedAt || null,
            isSelected: prevForm ? prevForm.isSelected : true,
          };
        }),
      });
    }

    if (!connection) {
      connection = new MetaConnection({
        organizationId,
        ownerId,
        connectedBy: userId,
      });
    }

    connection.ownerId = ownerId;
    connection.connectedBy = userId;
    connection.facebookUserId = String(userProfile.id);
    connection.facebookUserName = userProfile.name || 'Facebook User';
    connection.facebookUserEmail = userProfile.email || '';
    connection.encryptedUserAccessToken = encrypt(accessToken);
    connection.userAccessTokenExpiresAt = expiresAt;
    connection.grantedScopes = effectiveScopes;
    connection.grantedPermissions = effectiveScopes;
    connection.selectedPages = pageConfigs;
    connection.diagnostics = diagnostics;
    connection.status = 'CONNECTED';
    connection.healthStatus = 'HEALTHY';
    if (conflictedPages.length > 0) {
      connection.healthDetails = `Connected. Skipped ${conflictedPages.length} page(s) already active in another workspace.`;
    } else if (pageConfigs.length === 0 && diagnostics.issues.length > 0) {
      connection.healthDetails = diagnostics.issues[0].title;
    } else {
      connection.healthDetails = 'Operational and verified via Facebook Login';
    }
    connection.webhookSubscriptionStatus = computeWebhookSubscriptionStatus(pageConfigs);
    connection.disconnectedAt = null;
    connection.lastErrorMessage = '';
    connection.lastHealthCheckAt = new Date();
    connection.appId = process.env.META_APP_ID || '';
    connection.metaGraphVersion = metaService.getGraphApiVersion();

    await connection.save();

    await logAudit({
      organizationId,
      action: 'META_ACCOUNT_CONNECTED',
      performedBy: userId,
      performedByName: `${req.user.firstName} ${req.user.lastName}`,
      entityType: 'MetaConnection',
      entityId: connection._id,
      details: {
        ownerId: String(ownerId),
        facebookUserName: connection.facebookUserName,
        facebookUserId: connection.facebookUserId,
        pagesCount: pageConfigs.length,
        conflictedPagesCount: conflictedPages.length,
        missingPermissions: diagnostics.missingPermissions,
      },
      req,
    });

    const warnings = conflictedPages.map(
      (cp) => `Page "${cp.pageName}" (${cp.pageId}) is already connected to another LevoraLead workspace and was skipped.`
    );
    if (pageConfigs.length === 0 && conflictedPages.length === 0 && diagnostics.issues.length > 0) {
      warnings.push(diagnostics.issues[0].description);
    }

    return res.json({
      success: true,
      message: conflictedPages.length > 0 && pageConfigs.length === 0
        ? 'Facebook account connected, but accessible Pages are already claimed by another workspace.'
        : pageConfigs.length === 0
          ? 'Facebook account connected, but 0 Facebook Pages were detected. Review diagnostics below.'
          : 'Meta account successfully connected with Facebook Lead Ads!',
      warnings,
      data: sanitizeConnection(connection, { canManageMeta: canManageMetaConnection(req.user) }),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Handle GET OAuth redirect if Facebook redirects browser directly to backend callback
 */
const handleOAuthGetRedirect = async (req, res, next) => {
  try {
    const { code, state, error, error_description } = req.query;
    const stateData = state ? verifyOAuthState(state) : null;
    const frontendOrigin = sanitizeFrontendOrigin(stateData?.frontendOrigin);
    const frontendUrl = frontendOrigin || process.env.FRONTEND_URL || 'http://localhost:5173';
    const callbackPath = '/connect-meta/callback';
    const targetUrl = new URL(callbackPath, frontendUrl);

    if (error) {
      targetUrl.searchParams.set('error', error);
      if (error_description) {
        targetUrl.searchParams.set('error_description', error_description);
      }
      return res.redirect(targetUrl.toString());
    }

    if (code) {
      targetUrl.searchParams.set('code', code);
    }
    if (state) {
      targetUrl.searchParams.set('state', state);
    }

    return res.redirect(targetUrl.toString());
  } catch (err) {
    next(err);
  }
};

/**
 * Get Meta Webhook & Facebook OAuth Redirect URI configuration details
 */
const getConnectionConfig = async (req, res, next) => {
  try {
    return res.json({
      success: true,
      data: {
        appId: process.env.META_APP_ID || '',
        graphVersion: metaService.getGraphApiVersion(),
        webhookUrl: metaService.getWebhookUrl(),
        verifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN || 'estateflow_meta_webhook_verify_token_secure_2026',
        redirectUri: metaService.getRedirectUri(),
        frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
        backendPublicUrl: process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 3. Get current Meta Connection details (strictly isolated to authenticated Owner's organization)
 */
const getConnection = async (req, res, next) => {
  try {
    const { organizationId, ownerId } = await resolveOwnerContext(req.user);
    const connection = await MetaConnection.findOne({ organizationId });
    const canManage = canManageMetaConnection(req.user);

    const config = {
      webhookUrl: metaService.getWebhookUrl(),
      redirectUri: metaService.getRedirectUri(),
      verifyToken: process.env.META_WEBHOOK_VERIFY_TOKEN || 'estateflow_meta_webhook_verify_token_secure_2026',
      appId: process.env.META_APP_ID || '',
      graphVersion: metaService.getGraphApiVersion(),
    };

    if (!connection) {
      return res.json({
        success: true,
        data: {
          ownerId,
          status: 'DISCONNECTED',
          connectionStatus: 'DISCONNECTED',
          healthStatus: 'UNCHECKED',
          webhookSubscriptionStatus: 'NOT_SUBSCRIBED',
          selectedPages: [],
          canManageMeta: canManage,
          config,
        },
      });
    }

    // Lazy backfill ownerId for existing legacy production records without resetting anything
    if (!connection.ownerId && ownerId) {
      connection.ownerId = ownerId;
      await connection.save();
    }

    const crmMetaLeadsCount = await Lead.countDocuments({
      organizationId,
      source: 'Meta Lead Ads',
    });

    const data = sanitizeConnection(connection, {
      canManageMeta: canManage,
      crmMetaLeadsCount,
    });
    data.config = config;

    return res.json({
      success: true,
      data,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 4. Refresh accessible Pages and Forms from Meta
 */
const refreshPagesAndForms = async (req, res, next) => {
  try {
    const { organizationId, ownerId } = await resolveOwnerContext(req.user);
    const connection = await MetaConnection.findOne({ organizationId }).select('+encryptedUserAccessToken +selectedPages.encryptedPageAccessToken');

    if (!connection || connection.status === 'DISCONNECTED') {
      return res.status(400).json({ success: false, message: 'No active Meta connection found' });
    }

    if (!connection.ownerId && ownerId) {
      connection.ownerId = ownerId;
    }

    const userToken = decrypt(connection.encryptedUserAccessToken);
    if (!userToken) {
      connection.status = 'NEEDS_REAUTHORIZATION';
      connection.healthStatus = 'NEEDS_REAUTHORIZATION';
      connection.healthDetails = 'Stored user token could not be decrypted. Please reconnect.';
      await connection.save();
      return res.status(401).json({ success: false, message: 'Decryption failed for stored user token. Please reconnect.' });
    }

    const tokenHealth = await metaService.checkTokenHealth(userToken).catch(() => null);
    const granularPageTargetIds = extractGranularPageTargetIds(tokenHealth);

    let allPages;
    try {
      allPages = await metaService.getUserPages(userToken, { granularPageTargetIds });
    } catch (apiErr) {
      if (apiErr.isTokenError) {
        connection.status = 'NEEDS_REAUTHORIZATION';
        connection.healthStatus = 'NEEDS_REAUTHORIZATION';
        connection.healthDetails = apiErr.message;
        connection.lastErrorMessage = apiErr.message;
        connection.lastHealthCheckAt = new Date();
        await connection.save();
        return res.status(401).json({
          success: false,
          message: 'Your Facebook access token has expired or been revoked. Please reconnect your Facebook account.',
        });
      }
      throw apiErr;
    }

    const { allowedPages: pages, conflictedPages } = await partitionConflictedPages(allPages, organizationId);
    const diagnostics = await metaService.inspectConnectionDiagnostics({
      userAccessToken: userToken,
      rawPages: allPages,
      conflictedPages,
      tokenHealth,
    });

    const updatedPages = [];

    for (const page of pages) {
      const existing = connection.selectedPages.find((p) => String(p.pageId) === String(page.pageId));
      const existingFormsMap = new Map(
        (existing?.forms || []).map((f) => [String(f.formId), f])
      );
      let forms = [];
      const pageIsSelected = existing ? existing.isSelected : true;
      let isSubscribed = existing ? Boolean(existing.isSubscribedToWebhook) : false;
      let webhookSubStatus = existing
        ? (existing.webhookSubscriptionStatus || (isSubscribed ? 'SUBSCRIBED' : 'NOT_SUBSCRIBED'))
        : 'NOT_SUBSCRIBED';
      let webhookSubscribedAt = existing ? existing.webhookSubscribedAt : null;
      let lastWebhookError = existing ? (existing.lastWebhookError || '') : '';

      if (!page.pageAccessToken) {
        isSubscribed = false;
        webhookSubStatus = 'FAILED';
        lastWebhookError = 'Missing Page Access Token. Ensure this Facebook account has Full Control (Manage) on this Page.';
      } else {
        try {
          forms = await metaService.getPageLeadForms(page.pageId, page.pageAccessToken);
        } catch (fErr) {
          console.warn(`[MetaConnect] Error refreshing forms for ${page.pageName}:`, fErr.message);
        }

        // Auto-subscribe any selected page that is not yet subscribed to leadgen webhook
        if (pageIsSelected !== false && !isSubscribed) {
          try {
            await metaService.subscribePageWebhook(page.pageId, page.pageAccessToken);
            isSubscribed = true;
            webhookSubStatus = 'SUBSCRIBED';
            webhookSubscribedAt = new Date();
            lastWebhookError = '';
            console.log(`[MetaConnect] Auto-subscribed webhook on refresh for page: ${page.pageName}`);
          } catch (subErr) {
            isSubscribed = false;
            webhookSubStatus = 'FAILED';
            lastWebhookError = subErr.message;
            console.warn(`[MetaConnect] Auto-subscribe on refresh failed for ${page.pageName}:`, subErr.message);
          }
        }
      }

      updatedPages.push({
        pageId: page.pageId,
        pageName: page.pageName,
        pageCategory: page.pageCategory,
        encryptedPageAccessToken: page.pageAccessToken ? encrypt(page.pageAccessToken) : '',
        isSubscribedToWebhook: isSubscribed,
        webhookSubscriptionStatus: webhookSubStatus,
        webhookSubscribedAt,
        lastWebhookError,
        lastSyncedAt: existing ? (existing.lastSyncedAt || null) : null,
        isSelected: pageIsSelected,
        forms: forms.map((f) => {
          const prevForm = existingFormsMap.get(String(f.formId));
          return {
            formId: f.formId,
            formName: f.formName,
            status: f.status,
            leadsCount: f.leadsCount,
            lastSyncedAt: prevForm?.lastSyncedAt || null,
            isSelected: prevForm ? prevForm.isSelected : true,
          };
        }),
      });
    }

    const grantedPerms = diagnostics.grantedPermissions || [];
    if (grantedPerms.length > 0) {
      connection.grantedScopes = grantedPerms;
      connection.grantedPermissions = grantedPerms;
    }

    connection.selectedPages = updatedPages;
    connection.diagnostics = diagnostics;
    connection.webhookSubscriptionStatus = computeWebhookSubscriptionStatus(updatedPages);
    connection.lastHealthCheckAt = new Date();
    if (connection.status !== 'CONNECTED') {
      connection.status = 'CONNECTED';
    }
    connection.healthStatus = 'HEALTHY';
    if (conflictedPages.length > 0) {
      connection.healthDetails = `Pages refreshed. Skipped ${conflictedPages.length} page(s) already active in another workspace.`;
    } else if (updatedPages.length === 0 && diagnostics.issues.length > 0) {
      connection.healthDetails = diagnostics.issues[0].title;
    } else {
      connection.healthDetails = 'Pages and Lead Forms refreshed successfully';
    }
    connection.lastErrorMessage = '';
    await connection.save();

    const warnings = conflictedPages.map(
      (cp) => `Page "${cp.pageName}" (${cp.pageId}) is already connected to another LevoraLead workspace and was skipped.`
    );
    if (updatedPages.length === 0 && conflictedPages.length === 0 && diagnostics.issues.length > 0) {
      warnings.push(diagnostics.issues[0].description);
    }

    return res.json({
      success: true,
      message: updatedPages.length === 0
        ? 'Refreshed from Meta, but 0 Facebook Pages were detected. Review diagnostics below.'
        : 'Pages and Lead Forms refreshed from Meta',
      warnings,
      data: sanitizeConnection(connection, { canManageMeta: canManageMetaConnection(req.user) }),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 5. Update Selected Pages and Lead Forms
 */
const updateSelectedResources = async (req, res, next) => {
  try {
    const { pages } = req.body; // Array of { pageId, isSelected, forms: [{ formId, isSelected }] }
    const { organizationId, ownerId } = await resolveOwnerContext(req.user);

    const connection = await MetaConnection.findOne({ organizationId }).select('+selectedPages.encryptedPageAccessToken');

    if (!connection || connection.status === 'DISCONNECTED') {
      return res.status(404).json({ success: false, message: 'Meta connection not found' });
    }

    if (!connection.ownerId && ownerId) {
      connection.ownerId = ownerId;
    }

    if (Array.isArray(pages)) {
      for (const update of pages) {
        const targetPage = connection.selectedPages.find((p) => String(p.pageId) === String(update.pageId));
        if (targetPage) {
          if (update.isSelected !== undefined) {
            targetPage.isSelected = Boolean(update.isSelected);
          }

          if (targetPage.isSelected !== false && !targetPage.isSubscribedToWebhook && targetPage.encryptedPageAccessToken) {
            try {
              const pageAccessToken = decrypt(targetPage.encryptedPageAccessToken);
              if (pageAccessToken) {
                await metaService.subscribePageWebhook(targetPage.pageId, pageAccessToken);
                targetPage.isSubscribedToWebhook = true;
                targetPage.webhookSubscriptionStatus = 'SUBSCRIBED';
                targetPage.webhookSubscribedAt = new Date();
                targetPage.lastWebhookError = '';
              }
            } catch (subErr) {
              targetPage.webhookSubscriptionStatus = 'FAILED';
              targetPage.lastWebhookError = subErr.message;
            }
          }

          if (Array.isArray(update.forms)) {
            for (const fUpdate of update.forms) {
              const targetForm = targetPage.forms.find((f) => String(f.formId) === String(fUpdate.formId));
              if (targetForm && fUpdate.isSelected !== undefined) {
                targetForm.isSelected = Boolean(fUpdate.isSelected);
              }
            }
          }
        }
      }
      connection.webhookSubscriptionStatus = computeWebhookSubscriptionStatus(connection.selectedPages);
    }

    await connection.save();

    return res.json({
      success: true,
      message: 'Resource configuration updated',
      data: sanitizeConnection(connection, { canManageMeta: canManageMetaConnection(req.user) }),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 6. Subscribe specific Facebook Page to Meta Leadgen Webhook
 */
const subscribePage = async (req, res, next) => {
  try {
    const { pageId } = req.body;
    const { organizationId, ownerId } = await resolveOwnerContext(req.user);
    const connection = await MetaConnection.findOne({ organizationId }).select('+selectedPages.encryptedPageAccessToken');

    if (!connection || connection.status === 'DISCONNECTED') {
      return res.status(404).json({ success: false, message: 'Meta connection not found' });
    }

    if (!connection.ownerId && ownerId) {
      connection.ownerId = ownerId;
    }

    const page = connection.selectedPages.find((p) => String(p.pageId) === String(pageId));
    if (!page) {
      return res.status(404).json({ success: false, message: 'Page not found in this connection' });
    }

    const pageAccessToken = decrypt(page.encryptedPageAccessToken);
    if (!pageAccessToken) {
      return res.status(400).json({ success: false, message: 'Unable to decrypt Page Access Token' });
    }

    try {
      await metaService.subscribePageWebhook(page.pageId, pageAccessToken);
      page.isSubscribedToWebhook = true;
      page.webhookSubscriptionStatus = 'SUBSCRIBED';
      page.webhookSubscribedAt = new Date();
      page.lastWebhookError = '';
      connection.webhookSubscriptionStatus = computeWebhookSubscriptionStatus(connection.selectedPages);
      await connection.save();
    } catch (subErr) {
      page.isSubscribedToWebhook = false;
      page.webhookSubscriptionStatus = 'FAILED';
      page.lastWebhookError = subErr.message;
      if (subErr.isTokenError) {
        connection.status = 'NEEDS_REAUTHORIZATION';
        connection.healthStatus = 'NEEDS_REAUTHORIZATION';
        connection.healthDetails = subErr.message;
      }
      connection.webhookSubscriptionStatus = computeWebhookSubscriptionStatus(connection.selectedPages);
      await connection.save();
      throw subErr;
    }

    return res.json({
      success: true,
      message: `Successfully subscribed page "${page.pageName}" to Meta Lead Ads webhook`,
      data: sanitizeConnection(connection, { canManageMeta: canManageMetaConnection(req.user) }),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 7. Trigger Manual Reconciliation & Sync of Missed Leads
 */
const triggerSync = async (req, res, next) => {
  try {
    const { formId, pageId = null, limit = 50 } = req.body;
    const { organizationId } = await resolveOwnerContext(req.user);

    if (!formId) {
      return res.status(400).json({ success: false, message: 'formId is required for lead synchronization' });
    }

    const result = await metaSyncService.syncFormLeads(
      organizationId,
      String(formId),
      parseInt(limit, 10) || 50,
      pageId ? String(pageId) : null
    );

    return res.json({
      success: true,
      message: result.totalFetched === 0
        ? 'Meta returned 0 leads for this form (it may be empty, a deleted test lead, or older than 90 days).'
        : `Sync completed (${result.totalFetched} fetched from Meta): ${result.newlyCreated} new leads imported, ${result.existingUpdated} existing checked${result.failedCount ? `, ${result.failedCount} failed` : ''}.`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 7b. Trigger Manual Reconciliation across ALL selected Lead Forms
 */
const triggerSyncAll = async (req, res, next) => {
  try {
    const { limit = 50 } = req.body || {};
    const { organizationId } = await resolveOwnerContext(req.user);

    const result = await metaSyncService.syncAllForms(
      organizationId,
      parseInt(limit, 10) || 50
    );

    return res.json({
      success: true,
      message: `Synced ${result.formsSynced} form(s) (${result.totalFetched} fetched from Meta): ${result.newlyCreated} new leads imported, ${result.existingUpdated} existing checked${result.failedCount ? `, ${result.failedCount} failed` : ''}.`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 8. Connection Health Check
 */
const testConnectionHealth = async (req, res, next) => {
  try {
    const { organizationId, ownerId } = await resolveOwnerContext(req.user);
    const connection = await MetaConnection.findOne({ organizationId }).select('+encryptedUserAccessToken +selectedPages.encryptedPageAccessToken');

    if (!connection || connection.status === 'DISCONNECTED') {
      return res.json({
        success: true,
        data: {
          isValid: false,
          healthStatus: 'DISCONNECTED',
          message: 'No active connection is currently configured.',
        },
      });
    }

    if (!connection.ownerId && ownerId) {
      connection.ownerId = ownerId;
    }

    const userToken = decrypt(connection.encryptedUserAccessToken);
    if (!userToken) {
      connection.status = 'NEEDS_REAUTHORIZATION';
      connection.healthStatus = 'ERROR';
      connection.healthDetails = 'Decryption failed for stored user token';
      await connection.save();
      return res.json({
        success: true,
        data: {
          isValid: false,
          healthStatus: 'ERROR',
          message: 'Stored credentials cannot be decrypted. Please reconnect.',
        },
      });
    }

    const health = await metaService.checkTokenHealth(userToken);

    let diagnostics = connection.diagnostics || null;
    if (health.isValid) {
      const granularPageTargetIds = extractGranularPageTargetIds(health);
      const rawPages = await metaService
        .getUserPages(userToken, { granularPageTargetIds })
        .catch(() => connection.selectedPages || []);
      const { conflictedPages } = await partitionConflictedPages(rawPages, organizationId);
      diagnostics = await metaService.inspectConnectionDiagnostics({
        userAccessToken: userToken,
        rawPages,
        conflictedPages,
        tokenHealth: health,
      });
      connection.diagnostics = diagnostics;
    }

    connection.lastHealthCheckAt = new Date();
    connection.healthStatus = health.isValid ? 'HEALTHY' : 'NEEDS_REAUTHORIZATION';
    connection.healthDetails =
      health.isValid && (connection.selectedPages || []).length === 0 && diagnostics?.issues?.length > 0
        ? diagnostics.issues[0].title
        : health.message;
    if (health.expiresAt) {
      connection.userAccessTokenExpiresAt = health.expiresAt;
    }
    if (Array.isArray(diagnostics?.grantedPermissions) && diagnostics.grantedPermissions.length > 0) {
      connection.grantedScopes = diagnostics.grantedPermissions;
      connection.grantedPermissions = diagnostics.grantedPermissions;
    } else if (Array.isArray(health.scopes) && health.scopes.length > 0) {
      connection.grantedScopes = health.scopes;
      connection.grantedPermissions = health.scopes;
    }
    if (health.isValid) {
      connection.status = 'CONNECTED';
      connection.lastErrorMessage = '';

      // Auto-subscribe any active selected page that is not yet subscribed
      for (const page of connection.selectedPages || []) {
        if (page.isSelected !== false && !page.isSubscribedToWebhook && page.encryptedPageAccessToken) {
          try {
            const pageToken = decrypt(page.encryptedPageAccessToken);
            if (pageToken) {
              await metaService.subscribePageWebhook(page.pageId, pageToken);
              page.isSubscribedToWebhook = true;
              page.webhookSubscriptionStatus = 'SUBSCRIBED';
              page.webhookSubscribedAt = new Date();
              page.lastWebhookError = '';
            }
          } catch (subErr) {
            page.webhookSubscriptionStatus = 'FAILED';
            page.lastWebhookError = subErr.message;
          }
        }
      }
      connection.webhookSubscriptionStatus = computeWebhookSubscriptionStatus(connection.selectedPages);
    } else {
      connection.status = 'NEEDS_REAUTHORIZATION';
      connection.lastErrorMessage = health.message;
    }
    await connection.save();

    return res.json({
      success: true,
      data: {
        isValid: health.isValid,
        healthStatus: connection.healthStatus,
        message: health.message,
        expiresAt: health.expiresAt,
        scopes: connection.grantedPermissions || health.scopes,
        diagnostics,
        lastHealthCheckAt: connection.lastHealthCheckAt,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 9. Disconnect Meta Account (strictly isolated to the current Owner's connection)
 */
const disconnect = async (req, res, next) => {
  try {
    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    const connection = await MetaConnection.findOne({ organizationId }).select('+selectedPages.encryptedPageAccessToken');

    if (connection) {
      // Unsubscribe pages from webhook only if no other active workspace uses that page
      for (const page of connection.selectedPages) {
        if (page.encryptedPageAccessToken) {
          try {
            const sharedWithOtherOrg = await MetaConnection.exists({
              organizationId: { $ne: organizationId },
              status: { $ne: 'DISCONNECTED' },
              'selectedPages.pageId': page.pageId,
            });
            if (!sharedWithOtherOrg) {
              const pageToken = decrypt(page.encryptedPageAccessToken);
              if (pageToken) {
                await metaService.unsubscribePageWebhook(page.pageId, pageToken);
              }
            }
          } catch (unsubErr) {
            console.warn(`[MetaConnect] Unsubscribe warning for ${page.pageName}:`, unsubErr.message);
          }
        }
      }

      if (!connection.ownerId && ownerId) {
        connection.ownerId = ownerId;
      }
      connection.status = 'DISCONNECTED';
      connection.healthStatus = 'UNCHECKED';
      connection.healthDetails = 'Disconnected by user';
      connection.webhookSubscriptionStatus = 'NOT_SUBSCRIBED';
      connection.disconnectedAt = new Date();
      connection.encryptedUserAccessToken = '';
      connection.userAccessTokenExpiresAt = null;
      connection.grantedPermissions = [];
      connection.selectedPages = [];
      connection.diagnostics = null;
      await connection.save();

      await logAudit({
        organizationId,
        action: 'META_ACCOUNT_DISCONNECTED',
        performedBy: userId,
        performedByName: `${req.user.firstName} ${req.user.lastName}`,
        entityType: 'MetaConnection',
        entityId: connection._id,
        details: { ownerId: String(connection.ownerId || ownerId) },
        req,
      });
    }

    return res.json({
      success: true,
      message: 'Meta account successfully disconnected',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Helper: Strip confidential fields (tokens) before sending to client
 */
const sanitizeConnection = (connection, extras = {}) => {
  const obj = connection.toObject ? connection.toObject() : { ...connection };
  delete obj.encryptedUserAccessToken;
  delete obj.accessToken;
  delete obj.appSecret;

  const safePages = Array.isArray(obj.selectedPages)
    ? obj.selectedPages.map((page) => {
        const p = { ...page };
        delete p.encryptedPageAccessToken;
        delete p.pageAccessToken;
        if (!p.webhookSubscriptionStatus) {
          p.webhookSubscriptionStatus = p.isSubscribedToWebhook ? 'SUBSCRIBED' : 'NOT_SUBSCRIBED';
        }
        return p;
      })
    : [];

  const grantedPermissions =
    Array.isArray(obj.grantedPermissions) && obj.grantedPermissions.length > 0
      ? obj.grantedPermissions
      : (obj.grantedScopes || []);

  const selectedLeadForms = safePages.flatMap((p) =>
    (p.forms || [])
      .filter((f) => f.isSelected !== false)
      .map((f) => ({
        pageId: p.pageId,
        pageName: p.pageName,
        formId: f.formId,
        formName: f.formName,
        status: f.status,
        leadsCount: f.leadsCount,
        lastSyncedAt: f.lastSyncedAt || null,
      }))
  );

  return {
    ...obj,
    selectedPages: safePages,
    connectedPages: safePages.map((p) => ({
      pageId: p.pageId,
      pageName: p.pageName,
      pageCategory: p.pageCategory,
      isSubscribedToWebhook: p.isSubscribedToWebhook,
      webhookSubscriptionStatus: p.webhookSubscriptionStatus,
      isSelected: p.isSelected,
      lastSyncedAt: p.lastSyncedAt || null,
    })),
    selectedLeadForms,
    grantedPermissions,
    tokenExpiresAt: obj.userAccessTokenExpiresAt || null,
    connectionStatus: obj.status,
    webhookSubscriptionStatus: obj.webhookSubscriptionStatus || computeWebhookSubscriptionStatus(safePages),
    lastSyncedAt: obj.lastSyncAt || null,
    ...extras,
  };
};

module.exports = {
  getConnectUrl,
  handleOAuthCallback,
  handleOAuthGetRedirect,
  getConnectionConfig,
  getConnection,
  refreshPagesAndForms,
  updateSelectedResources,
  subscribePage,
  triggerSync,
  triggerSyncAll,
  testConnectionHealth,
  disconnect,
};

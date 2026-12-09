const { resolveOwnerContext, canManageMetaConnection } = require('../../utils/ownerContext');
const {
  generateInstagramOAuthState,
  verifyInstagramOAuthState,
} = require('../../services/instagram/instagramCryptoService');
const instagramOAuthService = require('../../services/instagram/instagramOAuthService');
const instagramAccountService = require('../../services/instagram/instagramAccountService');
const instagramWebhookController = require('./instagramWebhookController');
const { validateCtaButtons } = require('../../services/instagram/instagramCtaValidationService');
const InstagramAccount = require('../../models/InstagramAccount');
const { INSTAGRAM_INTEGRATION_METHODS } = require('../../constants/instagram');

const sanitizeFrontendOrigin = (originValue) => {
  if (!originValue || typeof originValue !== 'string') return '';
  try {
    const parsed = new URL(originValue.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch {
    return '';
  }
};

const getConfigAndCapabilities = async (req, res, next) => {
  try {
    const caps = instagramOAuthService.getIntegrationCapabilities();
    return res.json({
      success: true,
      data: {
        ...caps,
        redirectUri: instagramOAuthService.getInstagramRedirectUri(),
        webhookUrl: instagramOAuthService.getInstagramWebhookUrl(),
        verifyTokenConfigured: Boolean(
          process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || process.env.META_WEBHOOK_VERIFY_TOKEN
        ),
        canManageAccounts: canManageMetaConnection(req.user),
      },
    });
  } catch (err) {
    next(err);
  }
};

const listAccounts = async (req, res, next) => {
  try {
    const includeDisconnected = req.query.includeDisconnected === 'true';
    const accounts = await instagramAccountService.listAccounts(req.organizationId, {
      includeDisconnected,
    });
    return res.json({
      success: true,
      data: accounts,
      canManageAccounts: canManageMetaConnection(req.user),
    });
  } catch (err) {
    next(err);
  }
};

const getConnectUrl = async (req, res, next) => {
  try {
    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    const integrationMethod =
      req.query.method === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
        ? INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
        : INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN;

    const customRedirectUri = req.query.redirectUri || null;
    const frontendOrigin = sanitizeFrontendOrigin(req.query.frontendOrigin || '');
    const redirectUri = instagramOAuthService.getInstagramRedirectUri(customRedirectUri);

    const state = generateInstagramOAuthState({
      organizationId,
      ownerId,
      userId,
      redirectUri,
      frontendOrigin,
      integrationMethod,
    });

    const oauth = instagramOAuthService.buildOAuthUrl({
      state,
      integrationMethod,
      customRedirectUri: redirectUri,
    });

    return res.json({
      success: true,
      data: {
        authUrl: oauth.authUrl,
        state,
        redirectUri: oauth.redirectUri,
        integrationMethod: oauth.integrationMethod,
        scopes: oauth.scopes,
        webhookUrl: instagramOAuthService.getInstagramWebhookUrl(),
      },
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
};

const handleOAuthCallback = async (req, res, next) => {
  try {
    const { code, state, redirectUri } = req.body;
    if (!code) {
      return res.status(400).json({ success: false, message: 'Authorization code is required.' });
    }
    if (!state) {
      return res.status(403).json({ success: false, message: 'OAuth state is required for CSRF protection.' });
    }

    const stateData = verifyInstagramOAuthState(state);
    if (!stateData) {
      return res.status(403).json({ success: false, message: 'Invalid or expired Instagram OAuth state token.' });
    }

    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    if (String(stateData.organizationId) !== String(organizationId)) {
      return res.status(403).json({ success: false, message: 'OAuth state does not match active organization.' });
    }
    if (String(stateData.userId) !== String(userId)) {
      return res.status(403).json({ success: false, message: 'OAuth state does not match authenticated user.' });
    }

    const effectiveRedirectUri =
      stateData.redirectUri || redirectUri || instagramOAuthService.getInstagramRedirectUri();
    const method = stateData.integrationMethod || INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN;

    const oauthResult =
      method === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
        ? await instagramOAuthService.exchangeCodeWithInstagramLogin(code, effectiveRedirectUri)
        : await instagramOAuthService.exchangeCodeWithFacebookLogin(code, effectiveRedirectUri);

    const { connected, conflicts } = await instagramAccountService.upsertConnectedAccounts({
      organizationId,
      ownerId,
      userId,
      userName: `${req.user.firstName} ${req.user.lastName}`.trim(),
      oauthResult,
      req,
    });

    const warnings = conflicts.map((c) => c.reason);
    if (connected.length === 0 && conflicts.length === 0) {
      warnings.push(
        method === INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN
          ? 'No Instagram Professional account is linked to your selected Facebook Page(s). Ensure your Instagram account is switched to Professional (Business/Creator) and linked to a Facebook Page.'
          : 'No eligible Instagram Professional account was returned by Instagram Login.'
      );
    }

    return res.json({
      success: true,
      message:
        connected.length > 0
          ? `Connected ${connected.length} Instagram Professional account(s)!`
          : 'OAuth completed, but no new Instagram Professional accounts were connected.',
      warnings,
      data: {
        connected,
        conflicts,
      },
    });
  } catch (err) {
    next(err);
  }
};

const handleOAuthGetRedirect = async (req, res, next) => {
  try {
    const hubMode = req.query['hub.mode'] ?? req.query.hub_mode;
    const hubChallenge = req.query['hub.challenge'] ?? req.query.hub_challenge;
    if (!req.query.code && (hubMode || hubChallenge !== undefined)) {
      return instagramWebhookController.verifyWebhook(req, res);
    }

    const { code, state, error, error_description, error_reason } = req.query;
    const stateData = state ? verifyInstagramOAuthState(state) : null;
    const frontendOrigin = sanitizeFrontendOrigin(stateData?.frontendOrigin);
    const frontendUrl = frontendOrigin || process.env.FRONTEND_URL || 'http://localhost:5173';
    const targetUrl = new URL('/instagram/connect/callback', frontendUrl);

    if (error) {
      targetUrl.searchParams.set('error', error);
      if (error_description || error_reason) {
        targetUrl.searchParams.set('error_description', error_description || error_reason);
      }
      return res.redirect(targetUrl.toString());
    }
    if (code) targetUrl.searchParams.set('code', code);
    if (state) targetUrl.searchParams.set('state', state);
    return res.redirect(targetUrl.toString());
  } catch (err) {
    next(err);
  }
};

const refreshAccount = async (req, res, next) => {
  try {
    const updated = await instagramAccountService.refreshAccountConnection(
      req.organizationId,
      req.params.id,
      req.user._id
    );
    return res.json({
      success: true,
      message: `Refreshed connection for @${updated.username}`,
      data: updated,
    });
  } catch (err) {
    if (err.isTokenError) {
      return res.status(401).json({ success: false, message: err.message });
    }
    next(err);
  }
};

const setDefaultAccount = async (req, res, next) => {
  try {
    const account = await instagramAccountService.getOwnedAccount(req.organizationId, req.params.id);
    await InstagramAccount.updateMany(
      { organizationId: req.organizationId },
      { $set: { isDefault: false } }
    );
    account.isDefault = true;
    await account.save();
    return res.json({
      success: true,
      message: `@${account.username} set as default Instagram account`,
      data: instagramAccountService.sanitizeInstagramAccount(account),
    });
  } catch (err) {
    next(err);
  }
};

const disconnectAccount = async (req, res, next) => {
  try {
    const updated = await instagramAccountService.disconnectAccount(
      req.organizationId,
      req.params.id,
      req.user._id,
      `${req.user.firstName} ${req.user.lastName}`.trim(),
      req
    );
    return res.json({
      success: true,
      message: `Disconnected @${updated.username}`,
      data: updated,
    });
  } catch (err) {
    next(err);
  }
};

const validateCtaPreview = async (req, res) => {
  const { buttons = [], messageFormat = 'button_template' } = req.body || {};
  const result = validateCtaButtons(buttons, messageFormat, { requireDeliveryCompliance: false });
  return res.json({
    success: true,
    data: result,
  });
};

module.exports = {
  getConfigAndCapabilities,
  listAccounts,
  getConnectUrl,
  handleOAuthCallback,
  handleOAuthGetRedirect,
  refreshAccount,
  setDefaultAccount,
  disconnectAccount,
  validateCtaPreview,
};

const InstagramAccount = require('../../models/InstagramAccount');
const InstagramAutomation = require('../../models/InstagramAutomation');
const InstagramConversation = require('../../models/InstagramConversation');
const InstagramMessage = require('../../models/InstagramMessage');
const InstagramMedia = require('../../models/InstagramMedia');
const InstagramSettings = require('../../models/InstagramSettings');
const { INSTAGRAM_INTEGRATION_METHODS } = require('../../constants/instagram');
const { encryptToken, decryptToken } = require('./instagramCryptoService');
const instagramOAuthService = require('./instagramOAuthService');
const { emitInstagramNotification } = require('./instagramNotificationService');
const { logAudit } = require('../auditService');

const sanitizeInstagramAccount = (doc) => {
  if (!doc) return null;
  const obj = doc.toObject ? doc.toObject() : { ...doc };
  delete obj.encryptedAccessToken;
  delete obj.encryptedPageAccessToken;
  delete obj.accessToken;
  delete obj.pageAccessToken;
  return obj;
};

const computePermissionsStatus = (granted = [], required = []) => {
  if (!required.length) return { status: 'GRANTED', missing: [] };
  const grantedSet = new Set(granted);
  const missing = required.filter((p) => !grantedSet.has(p));
  if (missing.length === 0) return { status: 'GRANTED', missing: [] };
  if (missing.length < required.length) return { status: 'PARTIAL', missing };
  return { status: 'MISSING', missing };
};

/**
 * List Instagram accounts strictly scoped to the tenant organization
 */
const listAccounts = async (organizationId, { includeDisconnected = false } = {}) => {
  const query = { organizationId };
  if (!includeDisconnected) {
    query.status = { $ne: 'DISCONNECTED' };
  }
  const accounts = await InstagramAccount.find(query).sort({ isDefault: -1, createdAt: -1 }).lean();
  return accounts.map(sanitizeInstagramAccount);
};

/**
 * Get single Instagram account owned by organization (throws 404 if not owned)
 */
const getOwnedAccount = async (organizationId, accountId, { includeTokens = false } = {}) => {
  const query = InstagramAccount.findOne({ _id: accountId, organizationId });
  if (includeTokens) {
    query.select('+encryptedAccessToken +encryptedPageAccessToken');
  }
  const account = await query;
  if (!account) {
    const err = new Error('Instagram account not found or does not belong to your workspace.');
    err.statusCode = 404;
    throw err;
  }
  return account;
};

/**
 * Persist connected Instagram Professional account(s) after OAuth exchange
 */
const upsertConnectedAccounts = async ({
  organizationId,
  ownerId,
  userId,
  userName,
  oauthResult,
  req = null,
}) => {
  const connected = [];
  const conflicts = [];

  const existingDefault = await InstagramAccount.exists({
    organizationId,
    isDefault: true,
    status: 'CONNECTED',
  });

  for (const item of oauthResult.accounts || []) {
    // Enforce cross-tenant isolation: an active IG account cannot belong to two active workspaces
    const activeElsewhere = await InstagramAccount.findOne({
      instagramUserId: String(item.instagramUserId),
      organizationId: { $ne: organizationId },
      status: { $ne: 'DISCONNECTED' },
    })
      .select('organizationId username')
      .lean();

    if (activeElsewhere) {
      conflicts.push({
        instagramUserId: item.instagramUserId,
        username: item.username,
        reason: `@${item.username} is already connected to another LevoraLead workspace.`,
      });
      continue;
    }

    const permCheck = computePermissionsStatus(item.grantedPermissions, item.requiredPermissions);

    let account = await InstagramAccount.findOne({
      organizationId,
      instagramUserId: String(item.instagramUserId),
    });

    if (!account) {
      account = new InstagramAccount({
        organizationId,
        ownerId,
        connectedBy: userId,
        instagramUserId: String(item.instagramUserId),
        isDefault: !existingDefault && connected.length === 0,
      });
    }

    account.ownerId = ownerId;
    account.connectedBy = userId;
    account.integrationMethod = oauthResult.integrationMethod;
    account.instagramScopedId = item.instagramScopedId || String(item.instagramUserId);
    account.username = item.username;
    account.name = item.name || item.username;
    account.profilePictureUrl = item.profilePictureUrl || '';
    account.accountType = item.accountType || 'BUSINESS';
    account.followersCount = item.followersCount || 0;
    account.mediaCount = item.mediaCount || 0;
    account.biography = item.biography || '';
    account.website = item.website || '';
    account.facebookUserId = item.facebookUserId || '';
    account.facebookPageId = item.facebookPageId || '';
    account.facebookPageName = item.facebookPageName || '';
    account.encryptedAccessToken = item.accessToken ? encryptToken(item.accessToken) : '';
    account.encryptedPageAccessToken = item.pageAccessToken ? encryptToken(item.pageAccessToken) : '';
    account.tokenExpiresAt = item.expiresAt || null;
    account.grantedPermissions = item.grantedPermissions || [];
    account.requiredPermissions = item.requiredPermissions || [];
    account.missingPermissions = permCheck.missing;
    account.permissionsStatus = permCheck.status;
    account.status = 'CONNECTED';
    account.webhookSubscribed = Boolean(item.webhookSubscribed);
    account.webhookSubscriptionStatus = item.webhookSubscribed ? 'SUBSCRIBED' : 'FAILED';
    account.webhookSubscribedAt = item.webhookSubscribed ? new Date() : null;
    account.lastWebhookError = item.lastWebhookError || '';
    account.lastSyncedAt = new Date();
    account.lastSyncStatus = 'SUCCESS';
    account.lastErrorMessage = '';
    account.connectedAt = account.connectedAt || new Date();
    account.disconnectedAt = null;

    await account.save();
    connected.push(sanitizeInstagramAccount(account));

    await emitInstagramNotification({
      organizationId,
      instagramAccountId: account._id,
      type: 'instagram_account_connected',
      title: `Instagram Connected: @${account.username}`,
      message: `Instagram Professional account @${account.username} connected via ${account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN ? 'Instagram Login' : 'Facebook Login'}.`,
      linkUrl: '/instagram/connect',
      metadata: { username: account.username, instagramUserId: account.instagramUserId },
      preferredRecipientId: userId,
    });

    await logAudit({
      organizationId,
      action: 'INSTAGRAM_ACCOUNT_CONNECTED',
      performedBy: userId,
      performedByName: userName,
      entityType: 'InstagramAccount',
      entityId: account._id,
      details: {
        instagramUserId: account.instagramUserId,
        username: account.username,
        integrationMethod: account.integrationMethod,
      },
      req,
    });
  }

  return { connected, conflicts };
};

/**
 * Refresh Instagram connection profile, permissions, and long-lived token where supported
 */
const refreshAccountConnection = async (organizationId, accountId, userId) => {
  const account = await getOwnedAccount(organizationId, accountId, { includeTokens: true });
  if (account.status === 'DISCONNECTED') {
    const err = new Error('This Instagram account is disconnected. Please reconnect via OAuth.');
    err.statusCode = 400;
    throw err;
  }

  const accessToken = decryptToken(account.encryptedAccessToken);
  const pageToken = decryptToken(account.encryptedPageAccessToken);

  if (!accessToken && !pageToken) {
    account.status = 'NEEDS_REAUTHORIZATION';
    account.lastErrorMessage = 'Stored access token could not be decrypted. Please reconnect.';
    await account.save();
    const err = new Error(account.lastErrorMessage);
    err.statusCode = 401;
    throw err;
  }

  const version = instagramOAuthService.getGraphVersion();

  try {
    if (account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN) {
      // Refresh long-lived IG token if valid
      const refreshed = await instagramOAuthService.refreshInstagramLongLivedToken(accessToken);
      account.encryptedAccessToken = encryptToken(refreshed.accessToken);
      account.tokenExpiresAt = refreshed.expiresAt;
      account.tokenRefreshedAt = new Date();

      const meRes = await fetch(
        `https://graph.instagram.com/${version}/me?fields=id,user_id,username,name,account_type,profile_picture_url,followers_count,media_count,biography,website&access_token=${encodeURIComponent(refreshed.accessToken)}`
      );
      const meData = await meRes.json();
      if (!meRes.ok || meData.error) {
        throw instagramOAuthService.createInstagramApiError(meData.error, 'Failed to refresh Instagram profile');
      }

      account.username = meData.username || account.username;
      account.name = meData.name || account.name;
      account.profilePictureUrl = meData.profile_picture_url || account.profilePictureUrl;
      account.accountType = meData.account_type || account.accountType;
      account.followersCount = meData.followers_count ?? account.followersCount;
      account.mediaCount = meData.media_count ?? account.mediaCount;
    } else {
      // Facebook Login path: verify IG Business Account + permissions
      const activeToken = pageToken || accessToken;
      const igRes = await fetch(
        `https://graph.facebook.com/${version}/${encodeURIComponent(account.instagramUserId)}?fields=id,username,name,profile_picture_url,followers_count,media_count,biography,website&access_token=${encodeURIComponent(activeToken)}`
      );
      const igData = await igRes.json();
      if (!igRes.ok || igData.error) {
        throw instagramOAuthService.createInstagramApiError(igData.error, 'Failed to refresh Instagram Business account');
      }

      account.username = igData.username || account.username;
      account.name = igData.name || account.name;
      account.profilePictureUrl = igData.profile_picture_url || account.profilePictureUrl;
      account.followersCount = igData.followers_count ?? account.followersCount;
      account.mediaCount = igData.media_count ?? account.mediaCount;

      if (accessToken) {
        const permRes = await fetch(
          `https://graph.facebook.com/${version}/me/permissions?access_token=${encodeURIComponent(accessToken)}`
        );
        const permData = await permRes.json();
        if (permRes.ok && Array.isArray(permData.data)) {
          const granted = permData.data.filter((p) => p.status === 'granted').map((p) => p.permission);
          account.grantedPermissions = granted;
          const permCheck = computePermissionsStatus(granted, account.requiredPermissions);
          account.missingPermissions = permCheck.missing;
          account.permissionsStatus = permCheck.status;
        }
      }
    }

    account.status = 'CONNECTED';
    account.lastSyncedAt = new Date();
    account.lastSyncStatus = 'SUCCESS';
    account.lastErrorMessage = '';
    await account.save();

    return sanitizeInstagramAccount(account);
  } catch (apiErr) {
    if (apiErr.isTokenError) {
      account.status = 'EXPIRED';
      account.lastSyncStatus = 'FAILED';
      account.lastErrorMessage = apiErr.message;
      await account.save();

      await emitInstagramNotification({
        organizationId,
        instagramAccountId: account._id,
        type: 'token_expired',
        title: `Token Expired: @${account.username}`,
        message: apiErr.message || 'Your Instagram token has expired. Please reconnect your account.',
        linkUrl: '/instagram/connect',
        preferredRecipientId: userId,
      });
    } else if (apiErr.isPermissionError) {
      account.permissionsStatus = 'REVOKED';
      account.lastSyncStatus = 'FAILED';
      account.lastErrorMessage = apiErr.message;
      await account.save();

      await emitInstagramNotification({
        organizationId,
        instagramAccountId: account._id,
        type: 'meta_api_permission_error',
        title: `Permission Error: @${account.username}`,
        message: apiErr.message,
        linkUrl: '/instagram/connect',
        preferredRecipientId: userId,
      });
    }
    throw apiErr;
  }
};

/**
 * Disconnect Instagram account cleanly and revoke stored tokens
 */
const disconnectAccount = async (organizationId, accountId, userId, userName, req = null) => {
  const account = await getOwnedAccount(organizationId, accountId, { includeTokens: true });

  account.status = 'DISCONNECTED';
  account.disconnectedAt = new Date();
  account.encryptedAccessToken = '';
  account.encryptedPageAccessToken = '';
  account.webhookSubscribed = false;
  account.webhookSubscriptionStatus = 'NOT_SUBSCRIBED';
  account.isDefault = false;
  await account.save();

  // Pause active automations linked to this disconnected account
  await InstagramAutomation.updateMany(
    { organizationId, instagramAccountId: account._id, status: 'ACTIVE' },
    { $set: { status: 'PAUSED' } }
  );

  // Respect privacy setting if tenant opted to purge local data on disconnect
  const settings = await InstagramSettings.findOne({ organizationId }).lean();
  if (settings?.privacySettings?.deleteDataOnDisconnect) {
    await Promise.all([
      InstagramMessage.deleteMany({ organizationId, instagramAccountId: account._id }),
      InstagramConversation.deleteMany({ organizationId, instagramAccountId: account._id }),
      InstagramMedia.deleteMany({ organizationId, instagramAccountId: account._id }),
    ]);
  }

  await emitInstagramNotification({
    organizationId,
    instagramAccountId: account._id,
    type: 'instagram_account_disconnected',
    title: `Instagram Disconnected: @${account.username}`,
    message: `Account @${account.username} has been disconnected and its automations paused.`,
    linkUrl: '/instagram/connect',
    preferredRecipientId: userId,
  });

  await logAudit({
    organizationId,
    action: 'INSTAGRAM_ACCOUNT_DISCONNECTED',
    performedBy: userId,
    performedByName: userName,
    entityType: 'InstagramAccount',
    entityId: account._id,
    details: { username: account.username, instagramUserId: account.instagramUserId },
    req,
  });

  return sanitizeInstagramAccount(account);
};

/**
 * Resolve decrypted runtime token for Graph API calls on an account
 */
const getAccountRuntimeCredentials = async (organizationId, accountId) => {
  const account = await getOwnedAccount(organizationId, accountId, { includeTokens: true });
  if (account.status !== 'CONNECTED') {
    const err = new Error(`Instagram account @${account.username} is ${account.status}. Please reconnect.`);
    err.statusCode = 400;
    throw err;
  }

  const userToken = decryptToken(account.encryptedAccessToken);
  const pageToken = decryptToken(account.encryptedPageAccessToken);
  const effectiveToken =
    account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
      ? userToken
      : pageToken || userToken;

  if (!effectiveToken) {
    account.status = 'NEEDS_REAUTHORIZATION';
    await account.save();
    const err = new Error(`Missing or invalid token for @${account.username}. Please reconnect.`);
    err.statusCode = 401;
    throw err;
  }

  return {
    account,
    token: effectiveToken,
    userToken,
    pageToken,
  };
};

module.exports = {
  sanitizeInstagramAccount,
  listAccounts,
  getOwnedAccount,
  upsertConnectedAccounts,
  refreshAccountConnection,
  disconnectAccount,
  getAccountRuntimeCredentials,
};

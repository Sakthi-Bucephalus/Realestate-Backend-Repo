const {
  INSTAGRAM_INTEGRATION_METHODS,
  INSTAGRAM_LOGIN_SCOPES,
  INSTAGRAM_FACEBOOK_LOGIN_SCOPES,
} = require('../../constants/instagram');

const getGraphVersion = () => process.env.META_GRAPH_API_VERSION || 'v21.0';

/**
 * Determine which official integration methods are available based on env configuration.
 * - INSTAGRAM_LOGIN requires INSTAGRAM_APP_ID & INSTAGRAM_APP_SECRET (Instagram API with Instagram Login)
 * - FACEBOOK_LOGIN uses META_APP_ID & META_APP_SECRET read-only (Instagram API with Facebook Login)
 */
const getIntegrationCapabilities = () => {
  const hasInstagramLoginCreds = Boolean(
    process.env.INSTAGRAM_APP_ID && process.env.INSTAGRAM_APP_SECRET
  );
  const hasFacebookLoginCreds = Boolean(
    process.env.META_APP_ID && process.env.META_APP_SECRET
  );
  const preferFacebookLogin = Boolean(
    hasFacebookLoginCreds &&
      (process.env.INSTAGRAM_DEFAULT_METHOD === INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN ||
        process.env.INSTAGRAM_FB_CONFIG_ID ||
        !hasInstagramLoginCreds)
  );

  return {
    instagramLoginConfigured: hasInstagramLoginCreds,
    facebookLoginConfigured: hasFacebookLoginCreds,
    recommendedMethod: preferFacebookLogin
      ? INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN
      : INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN,
    graphVersion: getGraphVersion(),
  };
};

const getInstagramRedirectUri = (customRedirectUri = null) => {
  const configuredEnvUri =
    process.env.INSTAGRAM_REDIRECT_URI ||
    (process.env.BACKEND_PUBLIC_URL
      ? `${process.env.BACKEND_PUBLIC_URL.replace(/\/+$/, '')}/instagram/connect/callback`
      : '');

  if (customRedirectUri) {
    // Avoid overriding a configured HTTPS public callback with http://localhost from the browser origin
    const isLocalhost = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(customRedirectUri);
    if (!isLocalhost || !configuredEnvUri) {
      return customRedirectUri;
    }
  }
  if (configuredEnvUri) return configuredEnvUri;
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  return `${frontendUrl.replace(/\/+$/, '')}/instagram/connect/callback`;
};

const getInstagramWebhookUrl = () => {
  const publicBase =
    process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`;
  return `${publicBase.replace(/\/+$/, '')}/api/instagram/webhook`;
};

const getInstagramWebhookVerifyToken = () =>
  process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN ||
  process.env.META_WEBHOOK_VERIFY_TOKEN ||
  'estateflow_instagram_webhook_verify_token_2026';

const createInstagramApiError = (errorObj, fallbackMessage) => {
  const err = new Error(errorObj?.message || fallbackMessage);
  err.metaCode = errorObj?.code || null;
  err.metaSubcode = errorObj?.error_subcode || null;
  err.metaType = errorObj?.type || '';
  err.isTokenError =
    errorObj?.code === 190 ||
    errorObj?.code === 102 ||
    errorObj?.type === 'OAuthException' ||
    errorObj?.type === 'IGApiException';
  err.isPermissionError = errorObj?.code === 10 || errorObj?.code === 200 || errorObj?.code === 230;
  err.isRateLimit = [4, 17, 32, 613].includes(errorObj?.code);
  return err;
};

/**
 * Build OAuth Authorization URL for the selected official integration method
 */
const buildOAuthUrl = ({
  state,
  integrationMethod = INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN,
  customRedirectUri = null,
}) => {
  const redirectUri = getInstagramRedirectUri(customRedirectUri);
  const version = getGraphVersion();

  if (integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN) {
    const appId = process.env.INSTAGRAM_APP_ID;
    if (!appId) {
      throw new Error(
        'INSTAGRAM_APP_ID is not configured. Add INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET to use Instagram Login, or connect via Facebook Login for Business.'
      );
    }

    const params = new URLSearchParams({
      enable_fb_login: '0',
      force_authentication: '1',
      client_id: appId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: INSTAGRAM_LOGIN_SCOPES.join(','),
      state,
    });

    return {
      authUrl: `https://www.instagram.com/oauth/authorize?${params.toString()}`,
      redirectUri,
      integrationMethod,
      scopes: INSTAGRAM_LOGIN_SCOPES,
    };
  }

  // Official Instagram API with Facebook Login (reuses META_APP_ID read-only)
  const appId = process.env.META_APP_ID;
  if (!appId) {
    throw new Error(
      'META_APP_ID is not configured in backend environment variables.'
    );
  }

  const fbConfigId = process.env.INSTAGRAM_FB_CONFIG_ID || '';
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    state,
    response_type: 'code',
  });

  if (fbConfigId) {
    params.set('config_id', fbConfigId);
    params.set('override_default_response_type', 'true');
  } else {
    params.set('scope', INSTAGRAM_FACEBOOK_LOGIN_SCOPES.join(','));
    params.set('auth_type', 'rerequest');
  }

  return {
    authUrl: `https://www.facebook.com/${version}/dialog/oauth?${params.toString()}`,
    redirectUri,
    integrationMethod: INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN,
    scopes: INSTAGRAM_FACEBOOK_LOGIN_SCOPES,
  };
};

/**
 * Exchange OAuth code using Instagram API with Instagram Login
 */
const exchangeCodeWithInstagramLogin = async (code, redirectUri) => {
  const appId = process.env.INSTAGRAM_APP_ID;
  const appSecret = process.env.INSTAGRAM_APP_SECRET;
  if (!appId || !appSecret) {
    throw new Error('INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET must be configured.');
  }

  // 1. Short-lived Instagram User Access Token
  const shortRes = await fetch('https://api.instagram.com/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code,
    }).toString(),
  });
  const shortData = await shortRes.json();

  if (!shortRes.ok || !shortData.access_token) {
    throw createInstagramApiError(
      shortData.error || { message: shortData.error_message },
      'Failed to exchange authorization code with Instagram Login'
    );
  }

  const shortToken = shortData.access_token;

  // 2. Exchange for 60-day long-lived Instagram User Access Token
  const longUrl =
    'https://graph.instagram.com/access_token?' +
    new URLSearchParams({
      grant_type: 'ig_exchange_token',
      client_secret: appSecret,
      access_token: shortToken,
    }).toString();

  const longRes = await fetch(longUrl);
  const longData = await longRes.json();

  const accessToken = longRes.ok && longData.access_token ? longData.access_token : shortToken;
  const expiresIn = longData.expires_in || 5184000;
  const expiresAt = new Date(Date.now() + expiresIn * 1000);

  // 3. Fetch Instagram Professional account profile
  const version = getGraphVersion();
  const meUrl = `https://graph.instagram.com/${version}/me?fields=id,user_id,username,name,account_type,profile_picture_url,followers_count,media_count,biography,website&access_token=${encodeURIComponent(accessToken)}`;
  const meRes = await fetch(meUrl);
  const meData = await meRes.json();

  if (!meRes.ok || meData.error) {
    throw createInstagramApiError(meData.error, 'Failed to fetch Instagram Professional profile');
  }

  const igUserId = String(meData.user_id || meData.id);

  // Subscribe to webhooks on Instagram Login app if supported
  let webhookSubscribed = false;
  let lastWebhookError = '';
  try {
    const subUrl = `https://graph.instagram.com/${version}/${encodeURIComponent(igUserId)}/subscribed_apps`;
    const subRes = await fetch(subUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        subscribed_fields: 'comments,messages,messaging_postbacks,story_insights',
        access_token: accessToken,
      }).toString(),
    });
    const subData = await subRes.json();
    if (subRes.ok && subData.success !== false) {
      webhookSubscribed = true;
    } else {
      lastWebhookError = subData.error?.message || 'Webhook subscription pending in Meta App Dashboard';
    }
  } catch (err) {
    lastWebhookError = err.message;
  }

  return {
    integrationMethod: INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN,
    accounts: [
      {
        instagramUserId: igUserId,
        instagramScopedId: String(meData.id || igUserId),
        username: meData.username || `ig_${igUserId}`,
        name: meData.name || meData.username || 'Instagram Professional',
        profilePictureUrl: meData.profile_picture_url || '',
        accountType: meData.account_type || 'BUSINESS',
        followersCount: meData.followers_count || 0,
        mediaCount: meData.media_count || 0,
        biography: meData.biography || '',
        website: meData.website || '',
        accessToken,
        pageAccessToken: '',
        expiresAt,
        grantedPermissions: INSTAGRAM_LOGIN_SCOPES,
        requiredPermissions: INSTAGRAM_LOGIN_SCOPES,
        webhookSubscribed,
        lastWebhookError,
      },
    ],
  };
};

const subscribeFacebookPageForInstagram = async ({ version, pageId, pageAccessToken }) => {
  if (!pageAccessToken) {
    return {
      webhookSubscribed: false,
      lastWebhookError: 'Missing Page Access Token for this linked Facebook Page.',
    };
  }
  try {
    const existingSubRes = await fetch(
      `https://graph.facebook.com/${version}/${pageId}/subscribed_apps?access_token=${encodeURIComponent(pageAccessToken)}`
    );
    const existingSubData = await existingSubRes.json();
    const existingFields = Array.isArray(existingSubData?.data?.[0]?.subscribed_fields)
      ? existingSubData.data[0].subscribed_fields
      : [];
    const mergedFields = Array.from(
      new Set([...existingFields, 'messages', 'messaging_postbacks', 'feed'])
    );

    const subRes = await fetch(`https://graph.facebook.com/${version}/${pageId}/subscribed_apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        subscribed_fields: mergedFields.join(','),
        access_token: pageAccessToken,
      }).toString(),
    });
    const subData = await subRes.json();
    if (subRes.ok && subData.success !== false) {
      return { webhookSubscribed: true, lastWebhookError: '' };
    }
    return {
      webhookSubscribed: false,
      lastWebhookError: subData.error?.message || 'Could not subscribe page for Instagram events',
    };
  } catch (subErr) {
    return { webhookSubscribed: false, lastWebhookError: subErr.message };
  }
};

/**
 * Fallback discovery for Meta Facebook Login for Business ("Instagram API (unified login)"),
 * where the user grants granular Instagram/Page/Business access without /me/accounts returning the IG link.
 */
const discoverUnifiedLoginInstagramAccounts = async ({
  version,
  appId,
  appSecret,
  userToken,
  meData,
  grantedPermissions,
  expiresAt,
}) => {
  const igProfilesById = new Map();
  const candidateIgIds = new Set();
  const candidateBizIds = new Set();
  const candidatePageIds = new Set();

  // 1. Inspect debug_token granular_scopes for directly authorized Instagram, Page & Business target_ids
  try {
    const appToken = `${appId}|${appSecret}`;
    const debugUrl =
      `https://graph.facebook.com/${version}/debug_token?` +
      new URLSearchParams({
        input_token: userToken,
        access_token: appToken,
      }).toString();
    const debugRes = await fetch(debugUrl);
    const debugData = await debugRes.json();
    const granularScopes = Array.isArray(debugData?.data?.granular_scopes)
      ? debugData.data.granular_scopes
      : [];

    console.log(
      '[InstagramOAuth] debug_token scopes:',
      JSON.stringify(
        granularScopes.map((s) => ({ scope: s.scope, target_ids: s.target_ids || [] }))
      )
    );
    if (debugData?.data?.error || debugData?.error) {
      console.warn('[InstagramOAuth] debug_token error:', debugData?.data?.error || debugData?.error);
    }

    for (const item of granularScopes) {
      const scopeName = String(item?.scope || '');
      const targetIds = Array.isArray(item?.target_ids) ? item.target_ids : [];
      if (scopeName.startsWith('instagram_')) {
        for (const id of targetIds) {
          if (id) candidateIgIds.add(String(id));
        }
      } else if (scopeName === 'business_management') {
        for (const id of targetIds) {
          if (id) candidateBizIds.add(String(id));
        }
      } else if (scopeName === 'pages_show_list' || scopeName === 'pages_read_engagement') {
        for (const id of targetIds) {
          if (id) candidatePageIds.add(String(id));
        }
      }
    }
  } catch (err) {
    console.warn('[InstagramOAuth] debug_token check failed:', err.message);
  }

  // 1b. Direct page lookups for any page target_ids in granular_scopes (in case /me/accounts omitted one)
  for (const pageId of candidatePageIds) {
    try {
      const pageFields =
        'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count,biography,website},connected_instagram_account{id,username,name,profile_picture_url,followers_count,media_count,biography,website}';
      const pRes = await fetch(
        `https://graph.facebook.com/${version}/${encodeURIComponent(pageId)}?fields=${encodeURIComponent(pageFields)}&access_token=${encodeURIComponent(userToken)}`
      );
      const pData = await pRes.json();
      console.log('[InstagramOAuth] direct page lookup:', pageId, {
        ok: pRes.ok,
        name: pData?.name,
        hasIgBiz: Boolean(pData?.instagram_business_account?.id),
        hasConnectedIg: Boolean(pData?.connected_instagram_account?.id),
        error: pData?.error?.message,
      });
      const ig = pData?.instagram_business_account || pData?.connected_instagram_account;
      if (ig?.id) {
        const idStr = String(ig.id);
        candidateIgIds.add(idStr);
        igProfilesById.set(idStr, {
          ...ig,
          _pageId: pData.id,
          _pageName: pData.name,
          _pageAccessToken: pData.access_token || '',
        });
      }
    } catch {
      // Non-fatal
    }
  }

  // 2. Best-effort check of shared Business Portfolios (valid v21.0 edges queried individually)
  try {
    const bizRes = await fetch(
      `https://graph.facebook.com/${version}/me/businesses?fields=id,name&limit=25&access_token=${encodeURIComponent(userToken)}`
    );
    const bizData = await bizRes.json();
    if (bizRes.ok && Array.isArray(bizData?.data)) {
      console.log('[InstagramOAuth] /me/businesses count:', bizData.data.length);
      for (const biz of bizData.data) {
        if (biz?.id) candidateBizIds.add(String(biz.id));
      }
    } else if (bizData?.error) {
      console.warn('[InstagramOAuth] /me/businesses error:', bizData.error.message);
    }
  } catch (err) {
    console.warn('[InstagramOAuth] /me/businesses failed:', err.message);
  }

  for (const bizId of candidateBizIds) {
    for (const edge of ['owned_instagram_accounts', 'instagram_accounts']) {
      try {
        const res = await fetch(
          `https://graph.facebook.com/${version}/${encodeURIComponent(bizId)}/${edge}?fields=id,username,name,profile_picture_url&limit=25&access_token=${encodeURIComponent(userToken)}`
        );
        const data = await res.json();
        if (res.ok && Array.isArray(data?.data)) {
          console.log(`[InstagramOAuth] /${bizId}/${edge} count:`, data.data.length);
          for (const ig of data.data) {
            if (ig?.id) {
              const idStr = String(ig.id);
              candidateIgIds.add(idStr);
              if (!igProfilesById.has(idStr)) {
                igProfilesById.set(idStr, ig);
              }
            }
          }
        } else if (data?.error) {
          console.warn(`[InstagramOAuth] /${bizId}/${edge} error:`, data.error.message);
        }
      } catch {
        // Non-fatal
      }
    }

    try {
      const ownedPagesFields =
        'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count,biography,website},connected_instagram_account{id,username,name,profile_picture_url,followers_count,media_count,biography,website}';
      const pRes = await fetch(
        `https://graph.facebook.com/${version}/${encodeURIComponent(bizId)}/owned_pages?fields=${encodeURIComponent(ownedPagesFields)}&limit=50&access_token=${encodeURIComponent(userToken)}`
      );
      const pData = await pRes.json();
      if (pRes.ok && Array.isArray(pData?.data)) {
        console.log(`[InstagramOAuth] /${bizId}/owned_pages count:`, pData.data.length);
        for (const page of pData.data) {
          const ig = page.instagram_business_account || page.connected_instagram_account;
          if (ig?.id) {
            const idStr = String(ig.id);
            candidateIgIds.add(idStr);
            if (!igProfilesById.has(idStr)) {
              igProfilesById.set(idStr, {
                ...ig,
                _pageId: page.id,
                _pageName: page.name,
                _pageAccessToken: page.access_token || '',
              });
            }
          }
        }
      } else if (pData?.error) {
        console.warn(`[InstagramOAuth] /${bizId}/owned_pages error:`, pData.error.message);
      }
    } catch {
      // Non-fatal
    }
  }

  // 3. Fallback to graph.instagram.com/me if unified login returned an IG-compatible token
  if (candidateIgIds.size === 0) {
    try {
      const igMeRes = await fetch(
        `https://graph.instagram.com/${version}/me?fields=id,user_id,username,name,account_type,profile_picture_url&access_token=${encodeURIComponent(userToken)}`
      );
      const igMeData = await igMeRes.json();
      if (igMeRes.ok && (igMeData?.user_id || igMeData?.id)) {
        const idStr = String(igMeData.user_id || igMeData.id);
        candidateIgIds.add(idStr);
        igProfilesById.set(idStr, { ...igMeData, id: idStr });
      } else if (igMeData?.error) {
        console.warn('[InstagramOAuth] graph.instagram.com/me error:', igMeData.error.message);
      }
    } catch {
      // Non-fatal
    }
  }

  const unifiedRequiredScopes = [
    'instagram_basic',
    'instagram_manage_messages',
    'instagram_manage_comments',
    'instagram_content_publish',
  ];

  const discoveredAccounts = [];
  for (const igId of candidateIgIds) {
    let ig = igProfilesById.get(igId) || null;
    if (!ig) {
      const fullFieldsUrl = `https://graph.facebook.com/${version}/${encodeURIComponent(igId)}?fields=id,username,name,profile_picture_url,followers_count,media_count,biography,website&access_token=${encodeURIComponent(userToken)}`;
      const fullRes = await fetch(fullFieldsUrl);
      const fullData = await fullRes.json();
      if (fullRes.ok && fullData?.id && !fullData.error) {
        ig = fullData;
      } else {
        console.warn(`[InstagramOAuth] full fields fetch for ${igId} failed:`, fullData?.error?.message);
        const minFieldsUrl = `https://graph.facebook.com/${version}/${encodeURIComponent(igId)}?fields=id,username,name,profile_picture_url&access_token=${encodeURIComponent(userToken)}`;
        const minRes = await fetch(minFieldsUrl);
        const minData = await minRes.json();
        if (minRes.ok && minData?.id && !minData.error) {
          ig = minData;
        } else {
          console.warn(`[InstagramOAuth] min fields fetch for ${igId} failed:`, minData?.error?.message);
          // Also try graph.instagram.com node lookup
          const igHostRes = await fetch(
            `https://graph.instagram.com/${version}/${encodeURIComponent(igId)}?fields=id,user_id,username,name,profile_picture_url&access_token=${encodeURIComponent(userToken)}`
          );
          const igHostData = await igHostRes.json();
          if (igHostRes.ok && (igHostData?.user_id || igHostData?.id) && !igHostData.error) {
            ig = { ...igHostData, id: String(igHostData.user_id || igHostData.id) };
          } else {
            console.warn(`[InstagramOAuth] graph.instagram.com fetch for ${igId} failed:`, igHostData?.error?.message);
          }
        }
      }
    }

    if (!ig || !ig.id) continue;

    let webhookSubscribed = false;
    let lastWebhookError = '';
    if (ig._pageId && ig._pageAccessToken) {
      const subResult = await subscribeFacebookPageForInstagram({
        version,
        pageId: ig._pageId,
        pageAccessToken: ig._pageAccessToken,
      });
      webhookSubscribed = subResult.webhookSubscribed;
      lastWebhookError = subResult.lastWebhookError;
    } else {
      try {
        const subRes = await fetch(
          `https://graph.facebook.com/${version}/${encodeURIComponent(ig.id)}/subscribed_apps`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              subscribed_fields: 'comments,messages,messaging_postbacks,story_insights',
              access_token: userToken,
            }).toString(),
          }
        );
        const subData = await subRes.json();
        if (subRes.ok && subData.success !== false) {
          webhookSubscribed = true;
        } else {
          lastWebhookError =
            subData.error?.message || 'Webhook subscription managed via Meta App Dashboard';
        }
      } catch (subErr) {
        lastWebhookError = subErr.message;
      }
    }

    discoveredAccounts.push({
      instagramUserId: String(ig.id),
      instagramScopedId: String(ig.id),
      username: ig.username || `ig_${ig.id}`,
      name: ig.name || ig.username || 'Instagram Professional',
      profilePictureUrl: ig.profile_picture_url || '',
      accountType: ig.account_type || 'BUSINESS',
      followersCount: ig.followers_count || 0,
      mediaCount: ig.media_count || 0,
      biography: ig.biography || '',
      website: ig.website || '',
      facebookUserId: String(meData?.id || ''),
      facebookPageId: ig._pageId ? String(ig._pageId) : '',
      facebookPageName: ig._pageName || '',
      accessToken: userToken,
      pageAccessToken: ig._pageAccessToken || '',
      expiresAt,
      grantedPermissions,
      requiredPermissions: ig._pageId ? INSTAGRAM_FACEBOOK_LOGIN_SCOPES : unifiedRequiredScopes,
      webhookSubscribed,
      lastWebhookError,
    });
  }

  return discoveredAccounts;
};

/**
 * Exchange OAuth code using Instagram API with Facebook Login (linked FB Page -> Instagram Professional Account)
 */
const exchangeCodeWithFacebookLogin = async (code, redirectUri) => {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  const version = getGraphVersion();

  if (!appId || !appSecret) {
    throw new Error('META_APP_ID and META_APP_SECRET must be configured.');
  }

  // 1. Exchange code for short-lived FB User Token
  const tokenUrl =
    `https://graph.facebook.com/${version}/oauth/access_token?` +
    new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      redirect_uri: redirectUri,
      code,
    }).toString();

  const shortRes = await fetch(tokenUrl);
  const shortData = await shortRes.json();
  if (!shortRes.ok || !shortData.access_token) {
    throw createInstagramApiError(shortData.error, 'Failed to exchange Facebook authorization code');
  }

  // 2. Exchange for 60-day long-lived FB User Token
  const longUrl =
    `https://graph.facebook.com/${version}/oauth/access_token?` +
    new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: shortData.access_token,
    }).toString();

  const longRes = await fetch(longUrl);
  const longData = await longRes.json();

  const userToken = longRes.ok && longData.access_token ? longData.access_token : shortData.access_token;
  const expiresIn = longData.expires_in || 5184000;
  const expiresAt = new Date(Date.now() + expiresIn * 1000);

  // 3. Inspect user profile & granted permissions
  const [meRes, permRes, pagesRes] = await Promise.all([
    fetch(`https://graph.facebook.com/${version}/me?fields=id,name&access_token=${encodeURIComponent(userToken)}`),
    fetch(`https://graph.facebook.com/${version}/me/permissions?access_token=${encodeURIComponent(userToken)}`),
    fetch(
      `https://graph.facebook.com/${version}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count,biography,website},connected_instagram_account{id,username,name,profile_picture_url,followers_count,media_count,biography,website}&limit=100&access_token=${encodeURIComponent(userToken)}`
    ),
  ]);

  const [meData, permData, pagesData] = await Promise.all([
    meRes.json(),
    permRes.json(),
    pagesRes.json(),
  ]);

  const grantedPermissions = Array.isArray(permData?.data)
    ? permData.data.filter((p) => p.status === 'granted').map((p) => p.permission)
    : [];

  const pageList = pagesRes.ok && !pagesData?.error ? pagesData.data || [] : [];
  console.log(
    '[InstagramOAuth] /me/permissions granted:',
    grantedPermissions,
    '| /me/accounts count:',
    pageList.length,
    pageList.map((p) => ({
      id: p.id,
      name: p.name,
      hasIgBiz: Boolean(p.instagram_business_account?.id),
      hasConnectedIg: Boolean(p.connected_instagram_account?.id),
    })),
    pagesData?.error ? `| pagesError: ${pagesData.error.message}` : ''
  );
  const accounts = [];
  for (const page of pageList) {
    const ig = page.instagram_business_account || page.connected_instagram_account;
    if (!ig || !ig.id) continue;

    const { webhookSubscribed, lastWebhookError } = await subscribeFacebookPageForInstagram({
      version,
      pageId: page.id,
      pageAccessToken: page.access_token,
    });

    accounts.push({
      instagramUserId: String(ig.id),
      instagramScopedId: String(ig.id),
      username: ig.username || `ig_${ig.id}`,
      name: ig.name || ig.username || page.name,
      profilePictureUrl: ig.profile_picture_url || '',
      accountType: 'BUSINESS',
      followersCount: ig.followers_count || 0,
      mediaCount: ig.media_count || 0,
      biography: ig.biography || '',
      website: ig.website || '',
      facebookUserId: String(meData?.id || ''),
      facebookPageId: String(page.id),
      facebookPageName: page.name || '',
      accessToken: userToken,
      pageAccessToken: page.access_token || '',
      expiresAt,
      grantedPermissions,
      requiredPermissions: INSTAGRAM_FACEBOOK_LOGIN_SCOPES,
      webhookSubscribed,
      lastWebhookError,
    });
  }

  if (accounts.length === 0) {
    const unifiedAccounts = await discoverUnifiedLoginInstagramAccounts({
      version,
      appId,
      appSecret,
      userToken,
      meData,
      grantedPermissions,
      expiresAt,
    });
    accounts.push(...unifiedAccounts);
  }

  if (accounts.length === 0 && (!pagesRes.ok || pagesData?.error)) {
    throw createInstagramApiError(
      pagesData?.error,
      'Failed to fetch Facebook Pages and linked Instagram accounts'
    );
  }

  return {
    integrationMethod: INSTAGRAM_INTEGRATION_METHODS.FACEBOOK_LOGIN,
    accounts,
    grantedPermissions,
    facebookPagesFound: pageList.length,
  };
};

/**
 * Refresh long-lived Instagram Login token (ig_refresh_token)
 */
const refreshInstagramLongLivedToken = async (accessToken) => {
  const url =
    'https://graph.instagram.com/refresh_access_token?' +
    new URLSearchParams({
      grant_type: 'ig_refresh_token',
      access_token: accessToken,
    }).toString();

  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw createInstagramApiError(data.error, 'Failed to refresh Instagram access token');
  }

  const expiresIn = data.expires_in || 5184000;
  return {
    accessToken: data.access_token,
    expiresAt: new Date(Date.now() + expiresIn * 1000),
  };
};

module.exports = {
  getGraphVersion,
  getIntegrationCapabilities,
  getInstagramRedirectUri,
  getInstagramWebhookUrl,
  getInstagramWebhookVerifyToken,
  createInstagramApiError,
  buildOAuthUrl,
  exchangeCodeWithInstagramLogin,
  exchangeCodeWithFacebookLogin,
  refreshInstagramLongLivedToken,
};

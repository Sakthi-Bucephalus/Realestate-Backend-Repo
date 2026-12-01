/**
 * Meta (Facebook / Instagram) Lead Ads Graph API Service
 * EstateFlow CRM - Official Graph API Integration
 */

const getGraphApiVersion = () => process.env.META_GRAPH_API_VERSION || 'v21.0';
const getGraphApiBase = () => `https://graph.facebook.com/${getGraphApiVersion()}`;

/**
 * Helper to create an informative Meta Graph API error without leaking access tokens
 */
const createMetaApiError = (errorObj, fallbackMessage) => {
  const err = new Error(errorObj?.message || fallbackMessage);
  err.metaCode = errorObj?.code || null;
  err.metaSubcode = errorObj?.error_subcode || null;
  err.metaType = errorObj?.type || '';
  err.isTokenError =
    errorObj?.code === 190 ||
    errorObj?.code === 102 ||
    errorObj?.type === 'OAuthException';
  return err;
};

/**
 * Helper to resolve the configured Meta Webhook URL
 * Used by Meta for subscription verification & leadgen event delivery
 */
const getWebhookUrl = () => {
  if (process.env.META_WEBHOOK_URL) return process.env.META_WEBHOOK_URL;
  if (process.env.FB_WEBHOOK_URL) return process.env.FB_WEBHOOK_URL;
  if (process.env.FACEBOOK_WEBHOOK_URL) return process.env.FACEBOOK_WEBHOOK_URL;

  const publicBase = process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`;
  return `${publicBase.replace(/\/+$/, '')}/api/meta/webhook`;
};

/**
 * Helper to resolve the configured Facebook OAuth Redirect URI
 * Used by Facebook Login dialog to redirect back after user authorization
 */
const getRedirectUri = (customRedirectUri = null) => {
  if (customRedirectUri) return customRedirectUri;
  if (process.env.META_REDIRECT_URI) return process.env.META_REDIRECT_URI;
  if (process.env.FB_REDIRECT_URI) return process.env.FB_REDIRECT_URI;
  if (process.env.FACEBOOK_REDIRECT_URI) return process.env.FACEBOOK_REDIRECT_URI;
  if (process.env.META_REDIRECT_URL) return process.env.META_REDIRECT_URL;
  if (process.env.FACEBOOK_REDIRECT_URL) return process.env.FACEBOOK_REDIRECT_URL;

  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
  return `${frontendUrl.replace(/\/+$/, '')}/connect-meta/callback`;
};

/**
 * Helper to get configured OAuth Scopes for Facebook Lead Ads
 * By default requests official lead ads permissions without 'email'
 * (Meta Business / Lead Ads apps reject personal 'email' scope in v21.0)
 */
const getOAuthScopes = (options = {}) => {
  const baseScopes = process.env.META_SCOPES
    ? process.env.META_SCOPES.split(',').map((s) => s.trim()).filter(Boolean)
    : [
        'public_profile',
        'pages_show_list',
        'pages_read_engagement',
        'pages_manage_metadata',
        'leads_retrieval',
        'pages_manage_ads',
      ];

  if (options.includeBusinessManagement && !baseScopes.includes('business_management')) {
    baseScopes.push('business_management');
  }

  return baseScopes.join(',');
};

/**
 * Generate official Facebook OAuth Dialog URL
 * Includes auth_type=rerequest by default so Facebook re-prompts for Page selection
 * and declined permissions instead of silently reusing an empty granular grant.
 */
const getOAuthUrl = (state, customRedirectUri = null, options = {}) => {
  const appId = process.env.META_APP_ID;
  const redirectUri = getRedirectUri(customRedirectUri);
  const version = getGraphApiVersion();
  const scopes = getOAuthScopes({ includeBusinessManagement: Boolean(options.includeBusinessManagement) });
  const configId = process.env.META_LOGIN_CONFIG_ID || '';

  const params = new URLSearchParams({
    client_id: appId || '',
    redirect_uri: redirectUri,
    state,
    response_type: 'code',
  });

  if (configId) {
    params.set('config_id', configId);
  } else {
    params.set('scope', scopes);
  }

  const authType = options.authType !== undefined ? options.authType : 'rerequest';
  if (authType) {
    params.set('auth_type', authType);
  }

  return `https://www.facebook.com/${version}/dialog/oauth?${params.toString()}`;
};

/**
 * Exchange OAuth authorization code for User Access Token (short-lived then long-lived)
 */
const exchangeCodeForTokens = async (code, customRedirectUri = null) => {
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  const redirectUri = getRedirectUri(customRedirectUri);
  const version = getGraphApiVersion();

  if (!appId || !appSecret) {
    throw new Error('Meta App ID and App Secret must be configured in environment variables.');
  }

  // 1. Exchange authorization code for short-lived access token
  const tokenUrl = `https://graph.facebook.com/${version}/oauth/access_token?` +
    new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      redirect_uri: redirectUri,
      code,
    }).toString();

  let tokenRes = await fetch(tokenUrl);
  let tokenData = await tokenRes.json();

  // If redirect_uri mismatch occurred (error_subcode 36008), retry with candidate alternatives
  if (tokenData.error?.error_subcode === 36008) {
    const candidates = [
      process.env.META_REDIRECT_URI,
      `${(process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '')}/connect-meta/callback`,
      customRedirectUri,
    ].filter((u) => u && u !== redirectUri);

    for (const altUri of candidates) {
      console.warn(`[MetaService] Retrying token exchange with alternative redirect_uri: "${altUri}"`);
      const retryUrl = `https://graph.facebook.com/${version}/oauth/access_token?` +
        new URLSearchParams({
          client_id: appId,
          client_secret: appSecret,
          redirect_uri: altUri,
          code,
        }).toString();

      const retryRes = await fetch(retryUrl);
      const retryData = await retryRes.json();
      if (retryRes.ok && retryData.access_token) {
        tokenRes = retryRes;
        tokenData = retryData;
        console.log(`[MetaService] Retry succeeded with redirect_uri: "${altUri}"`);
        break;
      }
    }
  }

  if (!tokenRes.ok || tokenData.error) {
    const errorMsg = tokenData.error?.message || 'Failed to exchange authorization code for Meta access token';
    console.error('[MetaService] Token exchange error:', tokenData.error);
    throw new Error(errorMsg);
  }

  const shortLivedToken = tokenData.access_token;

  // 2. Exchange short-lived token for long-lived user token (~60 days lifespan)
  const exchangeUrl = `https://graph.facebook.com/${version}/oauth/access_token?` +
    new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: shortLivedToken,
    }).toString();

  const exchangeRes = await fetch(exchangeUrl);
  const exchangeData = await exchangeRes.json();

  let finalAccessToken = shortLivedToken;
  let expiresIn = tokenData.expires_in || 5184000; // default 60 days

  if (exchangeRes.ok && exchangeData.access_token) {
    finalAccessToken = exchangeData.access_token;
    expiresIn = exchangeData.expires_in || expiresIn;
  }

  const expiresAt = new Date(Date.now() + expiresIn * 1000);

  // 3. Fetch user profile
  const userProfile = await getUserProfile(finalAccessToken);

  return {
    accessToken: finalAccessToken,
    expiresAt,
    expiresIn,
    userProfile,
  };
};

/**
 * Fetch Facebook User Profile details
 */
const getUserProfile = async (userAccessToken) => {
  const version = getGraphApiVersion();
  const res = await fetch(`https://graph.facebook.com/${version}/me?fields=id,name&access_token=${encodeURIComponent(userAccessToken)}`);
  const data = await res.json();

  if (!res.ok || data.error) {
    throw createMetaApiError(data.error, 'Failed to retrieve Facebook user profile');
  }

  return data;
};

/**
 * Fetch granted and declined permissions for the authorized Facebook user token
 */
const getPermissionsBreakdown = async (userAccessToken) => {
  try {
    const version = getGraphApiVersion();
    const res = await fetch(`https://graph.facebook.com/${version}/me/permissions?access_token=${encodeURIComponent(userAccessToken)}`);
    const data = await res.json();
    if (!res.ok || data.error || !Array.isArray(data.data)) {
      return { granted: [], declined: [], all: [] };
    }
    const granted = [];
    const declined = [];
    for (const item of data.data) {
      if (!item?.permission) continue;
      if (item.status === 'granted') granted.push(item.permission);
      else if (item.status === 'declined') declined.push(item.permission);
    }
    return { granted, declined, all: data.data };
  } catch {
    return { granted: [], declined: [], all: [] };
  }
};

/**
 * Fetch granted permissions for the authorized Facebook user token
 */
const getGrantedPermissions = async (userAccessToken) => {
  const breakdown = await getPermissionsBreakdown(userAccessToken);
  return breakdown.granted;
};

/**
 * Non-fatal fallback: discover Pages via Meta Business Portfolios (/me/businesses)
 * or explicit granular_scopes target_ids when /me/accounts returns empty.
 */
const getFallbackManagedPages = async (userAccessToken, granularPageTargetIds = []) => {
  const version = getGraphApiVersion();
  const discovered = new Map();

  // 1. Try Business Portfolio owned_pages and client_pages
  try {
    const bizRes = await fetch(
      `https://graph.facebook.com/${version}/me/businesses?fields=id,name&limit=50&access_token=${encodeURIComponent(userAccessToken)}`
    );
    const bizData = await bizRes.json();
    if (bizRes.ok && Array.isArray(bizData.data)) {
      for (const biz of bizData.data) {
        if (!biz?.id) continue;
        for (const edge of ['owned_pages', 'client_pages']) {
          try {
            const pRes = await fetch(
              `https://graph.facebook.com/${version}/${biz.id}/${edge}?fields=id,name,category,tasks,access_token&limit=100&access_token=${encodeURIComponent(userAccessToken)}`
            );
            const pData = await pRes.json();
            if (pRes.ok && Array.isArray(pData.data)) {
              for (const page of pData.data) {
                if (!page?.id) continue;
                const pid = String(page.id);
                const existing = discovered.get(pid);
                if (!existing || (!existing.pageAccessToken && page.access_token)) {
                  discovered.set(pid, {
                    pageId: pid,
                    pageName: page.name || `Page ${pid}`,
                    pageCategory: page.category || 'Business Page',
                    pageAccessToken: page.access_token || '',
                    tasks: page.tasks || [],
                  });
                }
              }
            }
          } catch {
            // Non-fatal fallback
          }
        }
      }
    }
  } catch {
    // Non-fatal fallback when business_management is not granted
  }

  // 2. Try direct lookup for granular_scopes target_ids if still missing
  for (const targetId of granularPageTargetIds || []) {
    const pid = String(targetId || '').trim();
    if (!pid || discovered.has(pid)) continue;
    try {
      const pageRes = await fetch(
        `https://graph.facebook.com/${version}/${encodeURIComponent(pid)}?fields=id,name,category,tasks,access_token&access_token=${encodeURIComponent(userAccessToken)}`
      );
      const page = await pageRes.json();
      if (pageRes.ok && page?.id && !page.error) {
        discovered.set(String(page.id), {
          pageId: String(page.id),
          pageName: page.name || `Page ${page.id}`,
          pageCategory: page.category || 'Business Page',
          pageAccessToken: page.access_token || '',
          tasks: page.tasks || [],
        });
      }
    } catch {
      // Non-fatal fallback
    }
  }

  return Array.from(discovered.values());
};

/**
 * Fetch Facebook Pages that the authorized user manages (with pagination & Business fallback)
 */
const getUserPages = async (userAccessToken, options = {}) => {
  const version = getGraphApiVersion();
  let nextUrl = `https://graph.facebook.com/${version}/me/accounts?fields=id,name,category,tasks,access_token&limit=100&access_token=${encodeURIComponent(userAccessToken)}`;
  const allPages = [];
  let pageCount = 0;

  while (nextUrl && pageCount < 10) {
    pageCount += 1;
    const res = await fetch(nextUrl);
    const data = await res.json();

    if (!res.ok || data.error) {
      console.error('[MetaService] getUserPages error:', data.error?.message || 'Graph API error');
      throw createMetaApiError(data.error, 'Failed to retrieve Facebook Pages from Meta API');
    }

    const batch = (data.data || []).map((page) => ({
      pageId: String(page.id),
      pageName: page.name,
      pageCategory: page.category || 'Business Page',
      pageAccessToken: page.access_token || '',
      tasks: page.tasks || [],
    }));
    allPages.push(...batch);
    nextUrl = data.paging?.next || null;
  }

  if (allPages.length === 0 && options.enableFallback !== false) {
    const fallbackPages = await getFallbackManagedPages(
      userAccessToken,
      options.granularPageTargetIds || []
    );
    if (fallbackPages.length > 0) {
      allPages.push(...fallbackPages);
    }
  }

  return allPages;
};

/**
 * Fetch Lead Ads Forms for a specific Facebook Page
 */
const getPageLeadForms = async (pageId, pageAccessToken) => {
  if (!pageAccessToken) {
    throw new Error('Missing Page Access Token. Ensure this Facebook account has Full Control / Manage access on the Page.');
  }
  const version = getGraphApiVersion();
  const url = `https://graph.facebook.com/${version}/${pageId}/leadgen_forms?fields=id,name,status,leads_count,created_time,locale&limit=100&access_token=${encodeURIComponent(pageAccessToken)}`;

  const res = await fetch(url);
  const data = await res.json();

  if (!res.ok || data.error) {
    console.error(`[MetaService] getPageLeadForms for page ${pageId} error:`, data.error?.message || 'Graph API error');
    throw createMetaApiError(data.error, 'Failed to retrieve lead forms from Facebook Page');
  }

  return (data.data || []).map((form) => ({
    formId: String(form.id),
    formName: form.name,
    status: form.status || 'ACTIVE',
    leadsCount: form.leads_count || 0,
    createdTime: form.created_time,
  }));
};

/**
 * Subscribe Meta Lead Ads webhook to a specific Facebook Page
 */
const subscribePageWebhook = async (pageId, pageAccessToken) => {
  if (!pageAccessToken) {
    throw new Error('Missing Page Access Token. Full Control / Manage task on the Facebook Page is required.');
  }
  const version = getGraphApiVersion();
  const url = `https://graph.facebook.com/${version}/${pageId}/subscribed_apps`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      subscribed_fields: 'leadgen',
      access_token: pageAccessToken,
    }).toString(),
  });

  const data = await res.json();

  if (!res.ok || data.error) {
    console.error(`[MetaService] subscribePageWebhook for page ${pageId} failed:`, data.error);
    throw new Error(data.error?.message || 'Failed to subscribe Page to Meta Leadgen Webhook');
  }

  return data;
};

/**
 * Unsubscribe webhook from a Facebook Page
 */
const unsubscribePageWebhook = async (pageId, pageAccessToken) => {
  const version = getGraphApiVersion();
  const url = `https://graph.facebook.com/${version}/${pageId}/subscribed_apps?access_token=${pageAccessToken}`;

  const res = await fetch(url, {
    method: 'DELETE',
  });

  const data = await res.json();
  return data;
};

/**
 * Fetch single lead details from Meta Graph API using leadgen_id
 */
const getLeadDetails = async (leadgenId, pageAccessToken) => {
  const version = getGraphApiVersion();
  const fields = [
    'id',
    'created_time',
    'ad_id',
    'ad_name',
    'adset_id',
    'adset_name',
    'campaign_id',
    'campaign_name',
    'form_id',
    'is_organic',
    'platform',
    'field_data',
  ].join(',');

  const url = `https://graph.facebook.com/${version}/${leadgenId}?fields=${fields}&access_token=${pageAccessToken}`;

  const res = await fetch(url);
  const data = await res.json();

  if (!res.ok || data.error) {
    console.error(`[MetaService] getLeadDetails for lead ${leadgenId} failed:`, data.error?.message || 'Graph API error');
    throw createMetaApiError(data.error, `Failed to fetch lead ${leadgenId} from Meta`);
  }

  return data;
};

/**
 * Fetch batch of past/existing leads from a Lead Form (for initial sync or recovery)
 */
const getFormLeads = async (formId, pageAccessToken, limit = 50) => {
  const version = getGraphApiVersion();
  const fields = [
    'id',
    'created_time',
    'ad_id',
    'ad_name',
    'adset_id',
    'adset_name',
    'campaign_id',
    'campaign_name',
    'form_id',
    'platform',
    'field_data',
  ].join(',');

  const targetLimit = Math.max(1, Math.min(parseInt(limit, 10) || 50, 500));
  const batchSize = Math.min(targetLimit, 100);
  let nextUrl = `https://graph.facebook.com/${version}/${formId}/leads?fields=${fields}&limit=${batchSize}&access_token=${encodeURIComponent(pageAccessToken)}`;
  const collected = [];
  let pageCount = 0;

  while (nextUrl && collected.length < targetLimit && pageCount < 10) {
    pageCount += 1;
    const res = await fetch(nextUrl);
    const data = await res.json();

    if (!res.ok || data.error) {
      console.error(`[MetaService] getFormLeads for form ${formId} failed:`, data.error?.message || 'Graph API error');
      throw createMetaApiError(data.error, 'Failed to fetch form leads from Meta');
    }

    const items = data.data || [];
    collected.push(...items);
    nextUrl = data.paging?.next || null;
  }

  return collected.slice(0, targetLimit);
};

/**
 * Parse and normalize Meta raw lead payload into EstateFlow Lead schema fields
 */
const parseLeadData = (rawLead) => {
  const fieldData = rawLead.field_data || [];
  const formAnswers = [];

  let name = '';
  let firstName = '';
  let lastName = '';
  let phone = '';
  let email = '';
  let preferredLocation = '';
  let budget = 0;
  let preferredPropertyType = 'Residential Plot';

  fieldData.forEach((item) => {
    const key = (item.name || '').toLowerCase();
    const val = Array.isArray(item.values) ? item.values[0] || '' : String(item.values || '');

    // Record question answer
    formAnswers.push({
      fieldName: item.name,
      label: item.name ? item.name.replace(/_/g, ' ') : 'Question',
      value: val,
    });

    // Detect full name or first/last
    if (key === 'full_name' || key === 'fullname' || key === 'name') {
      name = val.trim();
    } else if (key === 'first_name' || key === 'firstname') {
      firstName = val.trim();
    } else if (key === 'last_name' || key === 'lastname') {
      lastName = val.trim();
    }

    // Detect phone number
    if (
      key === 'phone_number' ||
      key === 'phone' ||
      key === 'mobile_number' ||
      key === 'contact_number' ||
      key.includes('phone')
    ) {
      phone = val.trim();
    }

    // Detect email
    if (key === 'email' || key === 'email_address' || key.includes('email')) {
      email = val.trim().toLowerCase();
    }

    // Detect location preferences
    if (key.includes('location') || key.includes('city') || key.includes('area')) {
      preferredLocation = val.trim();
    }

    // Detect property type
    if (key.includes('property') || key.includes('unit_type') || key.includes('type')) {
      const lowerVal = val.toLowerCase();
      if (lowerVal.includes('villa') || lowerVal.includes('house')) {
        preferredPropertyType = 'Villa / House';
      } else if (lowerVal.includes('apartment') || lowerVal.includes('flat')) {
        preferredPropertyType = 'Apartment';
      } else if (lowerVal.includes('commercial')) {
        preferredPropertyType = 'Commercial';
      } else if (lowerVal.includes('land') || lowerVal.includes('farm')) {
        preferredPropertyType = 'Agricultural Land';
      }
    }

    // Detect budget
    if (key.includes('budget') || key.includes('price') || key.includes('investment')) {
      const numericVal = parseFloat(val.replace(/[^0-9.]/g, ''));
      if (!isNaN(numericVal) && numericVal > 0) {
        budget = numericVal;
      }
    }
  });

  // Assemble full name if split
  if (!name && (firstName || lastName)) {
    name = `${firstName} ${lastName}`.trim();
  }
  const rawId = rawLead.id || rawLead.leadgen_id || rawLead.lead_id || null;
  const metaLeadId = rawId ? String(rawId).trim() : null;

  if (!name) {
    name = `Meta Lead #${metaLeadId ? metaLeadId.slice(-6) : Math.floor(1000 + Math.random() * 9000)}`;
  }

  // Fallback phone if missing from custom form
  if (!phone) {
    phone = 'N/A';
  }

  return {
    metaLeadId,
    name,
    phone,
    email,
    preferredLocation,
    preferredPropertyType,
    budgetMin: budget > 0 ? Math.round(budget * 0.8) : 0,
    budgetMax: budget > 0 ? budget : 0,
    metaCampaignId: rawLead.campaign_id || '',
    metaCampaignName: rawLead.campaign_name || '',
    metaAdSetId: rawLead.adset_id || '',
    metaAdSetName: rawLead.adset_name || '',
    metaAdId: rawLead.ad_id || '',
    metaAdName: rawLead.ad_name || '',
    metaFormId: rawLead.form_id || '',
    metaPlatform: rawLead.platform || 'fb',
    metaCreatedAt: rawLead.created_time ? new Date(rawLead.created_time) : new Date(),
    formAnswers,
    metaRawData: rawLead,
  };
};

/**
 * Health check on current Meta User Token against Graph API
 */
const checkTokenHealth = async (userAccessToken) => {
  const version = getGraphApiVersion();
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;

  try {
    // If App credentials exist, use debug_token endpoint
    if (appId && appSecret) {
      const appToken = `${appId}|${appSecret}`;
      const url = `https://graph.facebook.com/${version}/debug_token?input_token=${userAccessToken}&access_token=${appToken}`;
      const res = await fetch(url);
      const data = await res.json();

      if (res.ok && data.data) {
        const info = data.data;
        const isValid = info.is_valid === true;
        const expiresAt = info.expires_at ? new Date(info.expires_at * 1000) : null;
        return {
          isValid,
          scopes: info.scopes || [],
          granularScopes: info.granular_scopes || [],
          expiresAt,
          dataAccessExpiresAt: info.data_access_expires_at ? new Date(info.data_access_expires_at * 1000) : null,
          userId: info.user_id,
          appId: info.app_id,
          message: isValid ? 'Token is healthy and valid' : 'Token has expired or was revoked',
        };
      }
    }

    // Fallback simple /me check
    const meRes = await fetch(`https://graph.facebook.com/${version}/me?access_token=${encodeURIComponent(userAccessToken)}`);
    const meData = await meRes.json();

    if (meRes.ok && meData.id) {
      return {
        isValid: true,
        granularScopes: [],
        userId: meData.id,
        message: 'Token verified successfully via /me',
      };
    }

    return {
      isValid: false,
      granularScopes: [],
      message: meData.error?.message || 'Token verification failed',
    };
  } catch (err) {
    return {
      isValid: false,
      granularScopes: [],
      message: err.message,
    };
  }
};

const REQUIRED_PAGE_PERMISSIONS = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_metadata',
  'leads_retrieval',
];

/**
 * Inspect Meta token, granted/declined permissions, granular target_ids, and page conflicts
 * to provide accurate diagnostics whenever 0 Pages or missing forms occur.
 */
const inspectConnectionDiagnostics = async ({
  userAccessToken,
  rawPages = [],
  conflictedPages = [],
  tokenHealth = null,
}) => {
  const [permBreakdown, health] = await Promise.all([
    getPermissionsBreakdown(userAccessToken),
    tokenHealth ? Promise.resolve(tokenHealth) : checkTokenHealth(userAccessToken),
  ]);

  const grantedSet = new Set(permBreakdown.granted || []);
  const declinedSet = new Set(permBreakdown.declined || []);
  const missingPermissions = REQUIRED_PAGE_PERMISSIONS.filter((p) => !grantedSet.has(p));
  const declinedPermissions = REQUIRED_PAGE_PERMISSIONS.filter((p) => declinedSet.has(p));

  const granularScopes = Array.isArray(health?.granularScopes) ? health.granularScopes : [];
  const pageRelatedGranular = granularScopes.filter((g) =>
    ['pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'leads_retrieval'].includes(g.scope)
  );
  const granularPageTargetIds = Array.from(
    new Set(
      pageRelatedGranular.flatMap((g) => (Array.isArray(g.target_ids) ? g.target_ids.map(String) : []))
    )
  );

  // If Facebook explicitly recorded target_ids: [] on any granular page scope, user selected 0 pages in dialog
  const hasExplicitEmptyPageSelection =
    pageRelatedGranular.length > 0 &&
    pageRelatedGranular.some((g) => Array.isArray(g.target_ids) && g.target_ids.length === 0) &&
    granularPageTargetIds.length === 0;

  const pagesMissingToken = (rawPages || [])
    .filter((p) => !p.pageAccessToken)
    .map((p) => ({ pageId: p.pageId, pageName: p.pageName }));

  const issues = [];

  if (missingPermissions.length > 0) {
    issues.push({
      code: 'MISSING_PERMISSIONS',
      severity: 'error',
      title: 'Required Facebook Permissions Not Granted',
      description: `Missing permissions: ${missingPermissions.join(', ')}.`,
      action: 'Click "Reconnect & Grant Page Permissions" and approve all requested Page and Lead Ads permissions.',
    });
  }

  if (hasExplicitEmptyPageSelection) {
    issues.push({
      code: 'NO_PAGES_SELECTED_IN_OAUTH',
      severity: 'warning',
      title: 'No Facebook Pages Selected During Login',
      description: 'Permissions were granted, but no specific Facebook Pages were selected in Facebook Login.',
      action: 'Click "Reconnect & Grant Page Permissions", choose "Opt in to all current and future Pages" (or check your Pages), and continue.',
    });
  }

  if (conflictedPages.length > 0) {
    issues.push({
      code: 'PAGES_CLAIMED_BY_OTHER_WORKSPACE',
      severity: 'warning',
      title: 'Pages Already Connected to Another Workspace',
      description: `${conflictedPages.length} Facebook Page(s) (${conflictedPages.map((p) => p.pageName || p.pageId).join(', ')}) are already active in another CRM account.`,
      action: 'Disconnect those Page(s) from the other email workspace first, or use a separate Facebook Page for this email.',
    });
  }

  if (pagesMissingToken.length > 0) {
    issues.push({
      code: 'PAGES_MISSING_ACCESS_TOKEN',
      severity: 'warning',
      title: 'Incomplete Page Access Role',
      description: `Page(s) ${pagesMissingToken.map((p) => p.pageName).join(', ')} did not return a Page Access Token.`,
      action: 'In Meta Business Suite / Page Settings -> Page Access, grant this Facebook account Full Control (Manage task).',
    });
  }

  if (rawPages.length === 0 && missingPermissions.length === 0 && !hasExplicitEmptyPageSelection) {
    issues.push({
      code: 'META_RETURNED_ZERO_PAGES',
      severity: 'warning',
      title: 'Meta API Returned 0 Pages for This Facebook Account',
      description:
        'All required permissions are granted, yet Facebook Graph API (/me/accounts) returned 0 Pages. This happens when: (1) the Meta App is in Development Mode or lacks Approved Advanced Access in Live Mode and this Facebook account is not added under Meta App Dashboard -> App Roles -> Testers; OR (2) this Facebook account does not have direct Page Access (Full Control / Manage task) on any Facebook Page.',
      action:
        'Verify this Facebook account has Admin/Full Control on a Facebook Page, add this account as a Tester in developers.facebook.com (if App Review is not yet approved for Live Mode), and then click "Reconnect & Grant Page Permissions".',
    });
  }

  return {
    checkedAt: new Date().toISOString(),
    requiredPermissions: REQUIRED_PAGE_PERMISSIONS,
    grantedPermissions: permBreakdown.granted || [],
    declinedPermissions,
    missingPermissions,
    granularPageTargetIds,
    hasExplicitEmptyPageSelection,
    rawPagesCount: rawPages.length,
    conflictedPagesCount: conflictedPages.length,
    conflictedPageNames: conflictedPages.map((p) => p.pageName || p.pageId),
    pagesMissingTokenCount: pagesMissingToken.length,
    issues,
  };
};

module.exports = {
  getGraphApiVersion,
  getOAuthUrl,
  getOAuthScopes,
  exchangeCodeForTokens,
  getUserProfile,
  getGrantedPermissions,
  getPermissionsBreakdown,
  getUserPages,
  getPageLeadForms,
  subscribePageWebhook,
  unsubscribePageWebhook,
  getLeadDetails,
  getFormLeads,
  parseLeadData,
  checkTokenHealth,
  inspectConnectionDiagnostics,
  getWebhookUrl,
  getRedirectUri,
};

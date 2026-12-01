process.env.NODE_ENV = 'test';
process.env.META_APP_ID = process.env.META_APP_ID || 'test_meta_app_id_12345';
process.env.META_APP_SECRET = process.env.META_APP_SECRET || 'test_meta_app_secret_67890';
process.env.META_WEBHOOK_VERIFY_TOKEN = process.env.META_WEBHOOK_VERIFY_TOKEN || 'estateflow_meta_webhook_verify_token_secure_2026';
process.env.META_ENCRYPTION_KEY = process.env.META_ENCRYPTION_KEY || 'test_meta_encryption_key_32chars!!';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const RolePermission = require('../src/models/RolePermission');
const MetaConnection = require('../src/models/MetaConnection');
const MetaWebhookEvent = require('../src/models/MetaWebhookEvent');
const Lead = require('../src/models/Lead');
const { ROLES } = require('../src/constants/roles');
const { MODULE_LIST } = require('../src/constants/modules');
const { DEFAULT_ROLE_PERMISSIONS } = require('../src/constants/permissions');
const { ACCOUNT_STATUSES } = require('../src/constants/statuses');
const { encrypt } = require('../src/utils/crypto');
const { processWebhookLeadgenEntry } = require('../src/services/metaSyncService');
const { migrateMetaOwnerIsolation } = require('../src/scripts/migrateMetaOwnerIsolation');

const originalFetch = global.fetch;

const jsonResponse = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});

// Simulated Meta Graph API state for Owner A & Owner B Facebook accounts
const mockMetaState = {
  expireTokenA: false,
};

const installMetaFetchMock = () => {
  global.fetch = async (url, options = {}) => {
    const urlStr = String(url);

    // 1. OAuth code -> short-lived token
    if (urlStr.includes('/oauth/access_token') && urlStr.includes('code=')) {
      const parsed = new URL(urlStr);
      const code = parsed.searchParams.get('code');
      if (code === 'code_owner_a') {
        return jsonResponse({ access_token: 'short_token_a', expires_in: 3600 });
      }
      if (code === 'code_owner_b') {
        return jsonResponse({ access_token: 'short_token_b', expires_in: 3600 });
      }
      if (code === 'code_owner_c_empty') {
        return jsonResponse({ access_token: 'short_token_c_empty', expires_in: 3600 });
      }
      if (code === 'code_owner_c_biz') {
        return jsonResponse({ access_token: 'short_token_c_biz', expires_in: 3600 });
      }
      return jsonResponse({ error: { message: 'Invalid authorization code' } }, 400);
    }

    // 2. Short-lived -> long-lived token
    if (urlStr.includes('/oauth/access_token') && urlStr.includes('fb_exchange_token=')) {
      const parsed = new URL(urlStr);
      const shortTok = parsed.searchParams.get('fb_exchange_token');
      if (shortTok === 'short_token_a') {
        return jsonResponse({ access_token: 'long_token_a', expires_in: 5184000 });
      }
      if (shortTok === 'short_token_b') {
        return jsonResponse({ access_token: 'long_token_b', expires_in: 5184000 });
      }
      if (shortTok === 'short_token_c_empty') {
        return jsonResponse({ access_token: 'long_token_c_empty', expires_in: 5184000 });
      }
      if (shortTok === 'short_token_c_biz') {
        return jsonResponse({ access_token: 'long_token_c_biz', expires_in: 5184000 });
      }
    }

    // 3. User profile /me
    if (urlStr.includes('/me?fields=id,name')) {
      if (urlStr.includes('long_token_a')) {
        return jsonResponse({ id: 'fb_user_a', name: 'Facebook Owner A' });
      }
      if (urlStr.includes('long_token_b')) {
        return jsonResponse({ id: 'fb_user_b', name: 'Facebook Owner B' });
      }
      if (urlStr.includes('long_token_c_empty') || urlStr.includes('long_token_c_biz')) {
        return jsonResponse({ id: 'fb_user_c', name: 'Facebook Owner C' });
      }
    }

    // 4. Granted permissions /me/permissions
    if (urlStr.includes('/me/permissions')) {
      return jsonResponse({
        data: [
          { permission: 'public_profile', status: 'granted' },
          { permission: 'pages_show_list', status: 'granted' },
          { permission: 'pages_read_engagement', status: 'granted' },
          { permission: 'pages_manage_metadata', status: 'granted' },
          { permission: 'leads_retrieval', status: 'granted' },
        ],
      });
    }

    // 5. Pages /me/accounts
    if (urlStr.includes('/me/accounts')) {
      if (urlStr.includes('long_token_a')) {
        if (mockMetaState.expireTokenA) {
          return jsonResponse({
            error: { message: 'Error validating access token: Session has expired', code: 190, type: 'OAuthException' },
          }, 400);
        }
        return jsonResponse({
          data: [
            {
              id: 'page_a_101',
              name: 'Alpha Realty Page A',
              category: 'Real Estate',
              access_token: 'page_token_a_101',
              tasks: ['MANAGE', 'CREATE_CONTENT'],
            },
          ],
        });
      }
      if (urlStr.includes('long_token_b')) {
        return jsonResponse({
          data: [
            {
              id: 'page_b_202',
              name: 'Beta Homes Page B',
              category: 'Real Estate',
              access_token: 'page_token_b_202',
              tasks: ['MANAGE', 'CREATE_CONTENT'],
            },
          ],
        });
      }
      if (urlStr.includes('long_token_c_empty') || urlStr.includes('long_token_c_biz')) {
        return jsonResponse({ data: [] });
      }
    }

    // 5b. Business Portfolio fallback /me/businesses and owned_pages / client_pages
    if (urlStr.includes('/me/businesses')) {
      if (urlStr.includes('long_token_c_biz')) {
        return jsonResponse({ data: [{ id: 'biz_c_1', name: 'Gamma Portfolio' }] });
      }
      return jsonResponse({ data: [] });
    }
    if (urlStr.includes('/biz_c_1/owned_pages')) {
      return jsonResponse({
        data: [
          {
            id: 'page_c_303',
            name: 'Gamma Business Page C',
            category: 'Real Estate',
            access_token: 'page_token_c_303',
            tasks: ['MANAGE'],
          },
        ],
      });
    }
    if (urlStr.includes('/biz_c_1/client_pages')) {
      return jsonResponse({ data: [] });
    }

    // 6. Leadgen forms for each page
    if (urlStr.includes('/page_a_101/leadgen_forms')) {
      assert.ok(urlStr.includes('page_token_a_101'), 'Must use Owner A page token');
      return jsonResponse({
        data: [
          { id: 'form_a_1', name: 'Alpha Villas Form A', status: 'ACTIVE', leads_count: 1 },
        ],
      });
    }
    if (urlStr.includes('/page_b_202/leadgen_forms')) {
      assert.ok(urlStr.includes('page_token_b_202'), 'Must use Owner B page token');
      return jsonResponse({
        data: [
          { id: 'form_b_1', name: 'Beta Plots Form B', status: 'ACTIVE', leads_count: 1 },
        ],
      });
    }
    if (urlStr.includes('/page_c_303/leadgen_forms')) {
      assert.ok(urlStr.includes('page_token_c_303'), 'Must use Owner C business fallback page token');
      return jsonResponse({
        data: [
          { id: 'form_c_1', name: 'Gamma Estates Form C', status: 'ACTIVE', leads_count: 1 },
          { id: 'form_c_2', name: 'Gamma Plots Form C2', status: 'ACTIVE', leads_count: 1 },
        ],
      });
    }

    // 7. Webhook subscription POST/DELETE
    if (urlStr.includes('/subscribed_apps')) {
      return jsonResponse({ success: true });
    }

    // 8. Manual sync /formId/leads
    if (urlStr.includes('/form_a_1/leads')) {
      assert.ok(urlStr.includes('page_token_a_101'), 'Manual sync for Form A must use Page A token');
      return jsonResponse({
        data: [
          {
            id: 'meta_lead_a_manual_1',
            created_time: '2026-11-20T10:00:00+0000',
            campaign_name: 'Alpha Diwali Campaign',
            form_id: 'form_a_1',
            platform: 'fb',
            field_data: [
              { name: 'full_name', values: ['Arjun Lead A'] },
              { name: 'phone_number', values: ['+91 90000 11111'] },
              { name: 'email', values: ['arjun.a@example.com'] },
            ],
          },
        ],
      });
    }
    if (urlStr.includes('/form_b_1/leads')) {
      assert.ok(urlStr.includes('page_token_b_202'), 'Manual sync for Form B must use Page B token');
      return jsonResponse({
        data: [
          {
            id: 'meta_lead_b_manual_1',
            created_time: '2026-11-20T11:00:00+0000',
            campaign_name: 'Beta Township Campaign',
            form_id: 'form_b_1',
            platform: 'ig',
            field_data: [
              { name: 'full_name', values: ['Bhavna Lead B'] },
              { name: 'phone_number', values: ['+91 90000 22222'] },
              { name: 'email', values: ['bhavna.b@example.com'] },
            ],
          },
        ],
      });
    }

    if (urlStr.includes('/form_c_1/leads')) {
      assert.ok(urlStr.includes('page_token_c_303'));
      return jsonResponse({
        data: [
          {
            id: 'meta_lead_c_1',
            created_time: '2026-12-01T12:00:00+0000',
            form_id: 'form_c_1',
            platform: 'fb',
            field_data: [
              { name: 'full_name', values: ['Test Lead C1'] },
              { name: 'phone_number', values: ['+91 93600 00000'] },
            ],
          },
        ],
      });
    }
    if (urlStr.includes('/form_c_2/leads')) {
      assert.ok(urlStr.includes('page_token_c_303'));
      return jsonResponse({
        data: [
          {
            id: 'meta_lead_c_2',
            created_time: '2026-12-01T12:05:00+0000',
            form_id: 'form_c_2',
            platform: 'fb',
            field_data: [
              { name: 'full_name', values: ['Test Lead C2'] },
              { name: 'phone_number', values: ['+91 93600 00000'] },
            ],
          },
        ],
      });
    }

    // 9. Single lead details (webhook)
    if (urlStr.includes('/wh_lead_a_901')) {
      assert.ok(urlStr.includes('page_token_a_101'), 'Webhook lead A must use Owner A Page token');
      return jsonResponse({
        id: 'wh_lead_a_901',
        created_time: '2026-12-01T08:00:00+0000',
        campaign_name: 'Alpha Live Webhook Campaign',
        form_id: 'form_a_1',
        platform: 'fb',
        field_data: [
          { name: 'full_name', values: ['Webhook Prospect A'] },
          { name: 'phone_number', values: ['+91 91111 00001'] },
          { name: 'email', values: ['prospect.a@example.com'] },
        ],
      });
    }
    if (urlStr.includes('/wh_lead_b_902')) {
      assert.ok(urlStr.includes('page_token_b_202'), 'Webhook lead B must use Owner B Page token');
      return jsonResponse({
        id: 'wh_lead_b_902',
        created_time: '2026-12-01T08:05:00+0000',
        campaign_name: 'Beta Live Webhook Campaign',
        form_id: 'form_b_1',
        platform: 'fb',
        field_data: [
          { name: 'full_name', values: ['Webhook Prospect B'] },
          { name: 'phone_number', values: ['+91 92222 00002'] },
          { name: 'email', values: ['prospect.b@example.com'] },
        ],
      });
    }

    // 10. debug_token health check
    if (urlStr.includes('/debug_token')) {
      if (urlStr.includes('long_token_a')) {
        return jsonResponse({
          data: {
            is_valid: !mockMetaState.expireTokenA,
            scopes: ['pages_show_list', 'leads_retrieval'],
            expires_at: Math.floor(Date.now() / 1000) + 5184000,
            user_id: 'fb_user_a',
          },
        });
      }
      if (urlStr.includes('long_token_b')) {
        return jsonResponse({
          data: {
            is_valid: true,
            scopes: ['pages_show_list', 'leads_retrieval'],
            expires_at: Math.floor(Date.now() / 1000) + 5184000,
            user_id: 'fb_user_b',
          },
        });
      }
      if (urlStr.includes('long_token_c_empty')) {
        return jsonResponse({
          data: {
            is_valid: true,
            scopes: ['public_profile', 'pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'leads_retrieval'],
            granular_scopes: [
              { scope: 'pages_show_list', target_ids: [] },
              { scope: 'leads_retrieval', target_ids: [] },
            ],
            expires_at: Math.floor(Date.now() / 1000) + 5184000,
            user_id: 'fb_user_c',
          },
        });
      }
      if (urlStr.includes('long_token_c_biz')) {
        return jsonResponse({
          data: {
            is_valid: true,
            scopes: ['public_profile', 'pages_show_list', 'pages_read_engagement', 'pages_manage_metadata', 'leads_retrieval'],
            expires_at: Math.floor(Date.now() / 1000) + 5184000,
            user_id: 'fb_user_c',
          },
        });
      }
    }

    throw new Error(`Unexpected fetch URL in mock: ${urlStr}`);
  };
};

const createOrgWithOwnerAndTeam = async (label, emailPrefix) => {
  const org = await Organization.create({
    name: `${label} Realty`,
    email: `${emailPrefix}@example.com`,
    enabledModules: MODULE_LIST,
    isActive: true,
  });

  const owner = await User.create({
    organizationId: org._id,
    firstName: label,
    lastName: 'Owner',
    email: `${emailPrefix}@example.com`,
    password: 'Password@123',
    role: ROLES.OWNER,
    isEmailVerified: true,
    isActive: true,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
  });

  const salesManager = await User.create({
    organizationId: org._id,
    firstName: label,
    lastName: 'SalesMgr',
    email: `${emailPrefix}.sm@example.com`,
    password: 'Password@123',
    role: ROLES.SALES_MANAGER,
    isEmailVerified: true,
    isActive: true,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
  });

  for (const [role, config] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
    await RolePermission.create({
      organizationId: org._id,
      role,
      allowedModules: config.modules,
      allowedPermissions: config.permissions,
      updatedBy: owner._id,
    });
  }

  const ownerLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: `${emailPrefix}@example.com`, password: 'Password@123' });

  const smLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: `${emailPrefix}.sm@example.com`, password: 'Password@123' });

  return {
    org,
    owner,
    salesManager,
    ownerToken: ownerLogin.body.token,
    smToken: smLogin.body.token,
  };
};

describe('LevoraLead Owner-Wise Independent Facebook Integration Tests', () => {
  let tenantA;
  let tenantB;
  let stateA;
  let stateB;

  before(async () => {
    installMetaFetchMock();
    await connectDB();
    await Promise.all([
      Organization.deleteMany({}),
      User.deleteMany({}),
      RolePermission.deleteMany({}),
      MetaConnection.deleteMany({}),
      MetaWebhookEvent.deleteMany({}),
      Lead.deleteMany({}),
    ]);

    tenantA = await createOrgWithOwnerAndTeam('Alpha', 'owner.a');
    tenantB = await createOrgWithOwnerAndTeam('Beta', 'owner.b');
  });

  after(async () => {
    global.fetch = originalFetch;
    await disconnectDB();
  });

  test('Test A – Owner A connects Facebook Account A, fetches Pages A & Forms A, syncs leads', async () => {
    // 1. Get OAuth URL for Owner A
    const urlRes = await request(app)
      .get('/api/meta/connect/url')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);

    assert.equal(urlRes.status, 200);
    assert.ok(urlRes.body.state);
    stateA = urlRes.body.state;

    // 2. Reject callback without state (CSRF protection)
    const noStateRes = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`)
      .send({ code: 'code_owner_a' });
    assert.equal(noStateRes.status, 403);

    // 3. Complete OAuth callback for Owner A
    const cbRes = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`)
      .send({ code: 'code_owner_a', state: stateA });

    assert.equal(cbRes.status, 200);
    assert.equal(cbRes.body.success, true);
    assert.equal(String(cbRes.body.data.ownerId), String(tenantA.owner._id));
    assert.equal(cbRes.body.data.facebookUserId, 'fb_user_a');
    assert.equal(cbRes.body.data.selectedPages.length, 1);
    assert.equal(cbRes.body.data.selectedPages[0].pageId, 'page_a_101');
    assert.equal(cbRes.body.data.selectedPages[0].forms[0].formId, 'form_a_1');
    assert.equal(cbRes.body.data.webhookSubscriptionStatus, 'SUBSCRIBED');
    // Must never expose tokens
    assert.equal(cbRes.body.data.encryptedUserAccessToken, undefined);
    assert.equal(cbRes.body.data.selectedPages[0].encryptedPageAccessToken, undefined);

    // 4. Verify encrypted token storage in DB
    const dbConnA = await MetaConnection.findOne({ organizationId: tenantA.org._id })
      .select('+encryptedUserAccessToken +selectedPages.encryptedPageAccessToken');
    assert.ok(dbConnA.encryptedUserAccessToken);
    assert.notEqual(dbConnA.encryptedUserAccessToken, 'long_token_a');
    assert.ok(dbConnA.encryptedUserAccessToken.includes(':'));

    // 5. Manual sync Form A into Owner A workspace
    const syncRes = await request(app)
      .post('/api/meta/sync')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`)
      .send({ formId: 'form_a_1', pageId: 'page_a_101', limit: 25 });

    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.data.newlyCreated, 1);

    const leadsA = await Lead.find({ organizationId: tenantA.org._id }).lean();
    assert.equal(leadsA.length, 1);
    assert.equal(leadsA[0].name, 'Arjun Lead A');
    assert.equal(String(leadsA[0].ownerId), String(tenantA.owner._id));
  });

  test('Test B – Owner B connects Facebook Account B independently, fetches Pages B & Forms B, syncs leads', async () => {
    const urlRes = await request(app)
      .get('/api/meta/connect/url')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`);

    assert.equal(urlRes.status, 200);
    stateB = urlRes.body.state;

    // Cross-owner CSRF state attack: Owner B tries using Owner A's state -> must be rejected
    const crossStateRes = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`)
      .send({ code: 'code_owner_b', state: stateA });
    assert.equal(crossStateRes.status, 403);

    // Legitimate Owner B callback
    const cbRes = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`)
      .send({ code: 'code_owner_b', state: stateB });

    assert.equal(cbRes.status, 200);
    assert.equal(String(cbRes.body.data.ownerId), String(tenantB.owner._id));
    assert.equal(cbRes.body.data.facebookUserId, 'fb_user_b');
    assert.equal(cbRes.body.data.selectedPages.length, 1);
    assert.equal(cbRes.body.data.selectedPages[0].pageId, 'page_b_202');
    assert.equal(cbRes.body.data.selectedPages[0].forms[0].formId, 'form_b_1');

    // Sync Form B into Owner B workspace
    const syncRes = await request(app)
      .post('/api/meta/sync')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`)
      .send({ formId: 'form_b_1', pageId: 'page_b_202', limit: 25 });

    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.data.newlyCreated, 1);

    const leadsB = await Lead.find({ organizationId: tenantB.org._id }).lean();
    assert.equal(leadsB.length, 1);
    assert.equal(leadsB[0].name, 'Bhavna Lead B');
    assert.equal(String(leadsB[0].ownerId), String(tenantB.owner._id));
  });

  test('Test C – Strict Isolation & RBAC between Owner A, Owner B, and subordinate roles', async () => {
    // Owner A sees ONLY Page A and Lead A
    const connA = await request(app)
      .get('/api/meta/connection')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);
    assert.equal(connA.status, 200);
    assert.equal(connA.body.data.facebookUserId, 'fb_user_a');
    assert.deepEqual(connA.body.data.selectedPages.map((p) => p.pageId), ['page_a_101']);

    const leadsResA = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);
    assert.equal(leadsResA.status, 200);
    assert.ok(leadsResA.body.data.every((l) => l.name !== 'Bhavna Lead B'));

    // Owner B sees ONLY Page B and Lead B
    const connB = await request(app)
      .get('/api/meta/connection')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`);
    assert.equal(connB.status, 200);
    assert.equal(connB.body.data.facebookUserId, 'fb_user_b');
    assert.deepEqual(connB.body.data.selectedPages.map((p) => p.pageId), ['page_b_202']);

    const leadsResB = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`);
    assert.equal(leadsResB.status, 200);
    assert.ok(leadsResB.body.data.every((l) => l.name !== 'Arjun Lead A'));

    // Owner A cannot sync Owner B's form
    const crossSync = await request(app)
      .post('/api/meta/sync')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`)
      .send({ formId: 'form_b_1' });
    assert.equal(crossSync.status, 404);

    // RBAC: Sales Manager cannot disconnect or manage Owner's Meta connection, and sees only assigned leads
    const smDisconnect = await request(app)
      .post('/api/meta/disconnect')
      .set('Authorization', `Bearer ${tenantA.smToken}`);
    assert.equal(smDisconnect.status, 403);

    const smConnView = await request(app)
      .get('/api/meta/connection')
      .set('Authorization', `Bearer ${tenantA.smToken}`);
    assert.equal(smConnView.status, 200);
    assert.equal(smConnView.body.data.canManageMeta, false);

    const smLeads = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${tenantA.smToken}`);
    assert.equal(smLeads.status, 200);
    assert.equal(smLeads.body.data.length, 0);
  });

  test('Test E – Webhook routes leads to the exact Owner workspace and prevents duplicates', async () => {
    // 1. Webhook event for Page A -> Owner A workspace only
    const whA = await processWebhookLeadgenEntry({
      pageId: 'page_a_101',
      formId: 'form_a_1',
      leadgenId: 'wh_lead_a_901',
      eventId: 'ev_a_901',
    });
    assert.equal(whA.success, true);
    assert.equal(whA.isNewlyCreated, true);
    assert.equal(String(whA.organizationId), String(tenantA.org._id));
    assert.equal(String(whA.ownerId), String(tenantA.owner._id));

    // Duplicate delivery for Page A -> idempotently skipped
    const whADup = await processWebhookLeadgenEntry({
      pageId: 'page_a_101',
      formId: 'form_a_1',
      leadgenId: 'wh_lead_a_901',
      eventId: 'ev_a_901_dup',
    });
    assert.equal(whADup.skipped, true);

    // 2. Webhook event for Page B -> Owner B workspace only
    const whB = await processWebhookLeadgenEntry({
      pageId: 'page_b_202',
      formId: 'form_b_1',
      leadgenId: 'wh_lead_b_902',
      eventId: 'ev_b_902',
    });
    assert.equal(whB.success, true);
    assert.equal(whB.isNewlyCreated, true);
    assert.equal(String(whB.organizationId), String(tenantB.org._id));
    assert.equal(String(whB.ownerId), String(tenantB.owner._id));

    // Verify no cross-owner leakage
    const ownerALeads = await Lead.find({ organizationId: tenantA.org._id }).lean();
    const ownerBLeads = await Lead.find({ organizationId: tenantB.org._id }).lean();
    assert.equal(ownerALeads.length, 2);
    assert.equal(ownerBLeads.length, 2);
    assert.ok(!ownerALeads.some((l) => l.metaLeadId === 'wh_lead_b_902'));
    assert.ok(!ownerBLeads.some((l) => l.metaLeadId === 'wh_lead_a_901'));
  });

  test('Test D – Disconnecting Owner B leaves Owner A HEALTHY and operational', async () => {
    const disRes = await request(app)
      .post('/api/meta/disconnect')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`);
    assert.equal(disRes.status, 200);

    // Owner B is disconnected, but historical leads remain intact
    const connB = await request(app)
      .get('/api/meta/connection')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`);
    assert.equal(connB.status, 200);
    assert.equal(connB.body.data.status, 'DISCONNECTED');
    assert.equal(connB.body.data.selectedPages.length, 0);

    const ownerBLeadsAfter = await Lead.countDocuments({ organizationId: tenantB.org._id });
    assert.equal(ownerBLeadsAfter, 2);

    // Owner A remains HEALTHY and operational
    const healthA = await request(app)
      .get('/api/meta/health')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);
    assert.equal(healthA.status, 200);
    assert.equal(healthA.body.data.isValid, true);
    assert.equal(healthA.body.data.healthStatus, 'HEALTHY');

    const connA = await request(app)
      .get('/api/meta/connection')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);
    assert.equal(connA.body.data.status, 'CONNECTED');
    assert.equal(connA.body.data.selectedPages.length, 1);
    assert.equal(connA.body.data.selectedPages[0].isSubscribedToWebhook, true);
  });

  test('Test F – Token expiry detection and safe backward-compatible migration backfill', async () => {
    // 1. Expired token marks Owner A NEEDS_REAUTHORIZATION cleanly
    mockMetaState.expireTokenA = true;
    const refreshRes = await request(app)
      .get('/api/meta/pages')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);
    assert.equal(refreshRes.status, 401);

    const connAfterExpiry = await MetaConnection.findOne({ organizationId: tenantA.org._id });
    assert.equal(connAfterExpiry.status, 'NEEDS_REAUTHORIZATION');
    mockMetaState.expireTokenA = false;

    // 2. Simulate a legacy production MetaConnection without ownerId or webhookSubscriptionStatus
    const legacyOrg = await Organization.create({
      name: 'Legacy Realty',
      email: 'legacy@example.com',
      enabledModules: MODULE_LIST,
    });
    const legacyOwner = await User.create({
      organizationId: legacyOrg._id,
      firstName: 'Legacy',
      lastName: 'Owner',
      email: 'legacy@example.com',
      password: 'Password@123',
      role: ROLES.OWNER,
      isEmailVerified: true,
      isActive: true,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
    });
    const legacyConn = await MetaConnection.create({
      organizationId: legacyOrg._id,
      connectedBy: legacyOwner._id,
      facebookUserId: 'fb_legacy_1',
      facebookUserName: 'Legacy FB',
      encryptedUserAccessToken: encrypt('legacy_token_val'),
      selectedPages: [
        {
          pageId: 'page_legacy_1',
          pageName: 'Legacy Page',
          encryptedPageAccessToken: encrypt('legacy_page_tok'),
          isSubscribedToWebhook: true,
        },
      ],
      status: 'CONNECTED',
    });
    await Lead.create({
      organizationId: legacyOrg._id,
      leadCode: 'EF-LD-2026-9999',
      name: 'Legacy Meta Lead',
      phone: '+91 98888 00000',
      source: 'Meta Lead Ads',
      metaLeadId: 'legacy_meta_lead_1',
    });

    const migSummary = await migrateMetaOwnerIsolation({ dryRun: false });
    assert.ok(migSummary.connectionsUpdated >= 1);
    assert.ok(migSummary.leadsUpdated >= 1);

    const migratedConn = await MetaConnection.findById(legacyConn._id).select('+encryptedUserAccessToken');
    assert.equal(String(migratedConn.ownerId), String(legacyOwner._id));
    assert.equal(migratedConn.webhookSubscriptionStatus, 'SUBSCRIBED');
    assert.equal(migratedConn.encryptedUserAccessToken, legacyConn.encryptedUserAccessToken);

    const migratedLead = await Lead.findOne({ organizationId: legacyOrg._id, metaLeadId: 'legacy_meta_lead_1' });
    assert.equal(String(migratedLead.ownerId), String(legacyOwner._id));
  });

  test('Test G – Cross-owner Page conflict protection & Director/BM RBAC', async () => {
    // Reconnect Owner A first so page_a_101 is active under Owner A
    const urlResA = await request(app)
      .get('/api/meta/connect/url')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);
    const cbResA = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`)
      .send({ code: 'code_owner_a', state: urlResA.body.state });
    assert.equal(cbResA.status, 200);

    // Owner B attempts to connect using Owner A's FB code (returning page_a_101 which belongs to Owner A)
    const urlResB = await request(app)
      .get('/api/meta/connect/url')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`);
    const conflictCb = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantB.ownerToken}`)
      .send({ code: 'code_owner_a', state: urlResB.body.state });

    assert.equal(conflictCb.status, 200);
    assert.equal(conflictCb.body.data.selectedPages.length, 0);
    assert.ok(Array.isArray(conflictCb.body.warnings) && conflictCb.body.warnings.length === 1);

    // Owner A's connection and Page A remain completely intact
    const connA = await request(app)
      .get('/api/meta/connection')
      .set('Authorization', `Bearer ${tenantA.ownerToken}`);
    assert.equal(connA.body.data.status, 'CONNECTED');
    assert.deepEqual(connA.body.data.selectedPages.map((p) => p.pageId), ['page_a_101']);

    // Business Manager cannot manage Owner's Meta connection (403)
    const bmUser = await User.create({
      organizationId: tenantA.org._id,
      firstName: 'Alpha',
      lastName: 'BizMgr',
      email: 'alpha.bm@example.com',
      password: 'Password@123',
      role: ROLES.BUSINESS_MANAGER,
      isEmailVerified: true,
      isActive: true,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
    });
    const bmLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alpha.bm@example.com', password: 'Password@123' });
    const bmConnectUrl = await request(app)
      .get('/api/meta/connect/url')
      .set('Authorization', `Bearer ${bmLogin.body.token}`);
    assert.equal(bmConnectUrl.status, 403);

    // Director with leads module access can view/check Meta health
    await User.create({
      organizationId: tenantA.org._id,
      firstName: 'Alpha',
      lastName: 'Director',
      email: 'alpha.dir@example.com',
      password: 'Password@123',
      role: ROLES.DIRECTOR,
      isEmailVerified: true,
      isActive: true,
      accountStatus: ACCOUNT_STATUSES.ACTIVE,
    });
    const dirLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alpha.dir@example.com', password: 'Password@123' });
    const dirHealth = await request(app)
      .get('/api/meta/health')
      .set('Authorization', `Bearer ${dirLogin.body.token}`);
    assert.equal(dirHealth.status, 200);
    assert.ok(bmUser._id);
  });

  test('Test H – Rerequest OAuth, multi-origin redirect, 0-page diagnostics, and Business Portfolio fallback for new email', async () => {
    const tenantC = await createOrgWithOwnerAndTeam('Gamma', 'owner.c');

    // 1. OAuth URL includes auth_type=rerequest and preserves frontendOrigin in redirect
    const urlResC = await request(app)
      .get('/api/meta/connect/url')
      .query({ frontendOrigin: 'https://app.levoralead.in' })
      .set('Authorization', `Bearer ${tenantC.ownerToken}`);
    assert.equal(urlResC.status, 200);
    assert.ok(urlResC.body.authUrl.includes('auth_type=rerequest'));

    const getRedirectRes = await request(app)
      .get('/api/meta/connect/callback')
      .query({ code: 'code_owner_c_empty', state: urlResC.body.state });
    assert.equal(getRedirectRes.status, 302);
    assert.ok(getRedirectRes.headers.location.startsWith('https://app.levoralead.in/connect-meta/callback'));

    // 2. Callback with 0 selected pages in granular_scopes records clear diagnostics
    const emptyCb = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantC.ownerToken}`)
      .send({ code: 'code_owner_c_empty', state: urlResC.body.state });
    assert.equal(emptyCb.status, 200);
    assert.equal(emptyCb.body.data.selectedPages.length, 0);
    assert.equal(emptyCb.body.data.diagnostics?.hasExplicitEmptyPageSelection, true);
    assert.equal(emptyCb.body.data.diagnostics?.issues[0]?.code, 'NO_PAGES_SELECTED_IN_OAUTH');

    // 3. Reconnect with Business Portfolio owned_pages fallback discovers Page C & Form C
    const urlResCBiz = await request(app)
      .get('/api/meta/connect/url')
      .set('Authorization', `Bearer ${tenantC.ownerToken}`);
    const bizCb = await request(app)
      .post('/api/meta/connect/callback')
      .set('Authorization', `Bearer ${tenantC.ownerToken}`)
      .send({ code: 'code_owner_c_biz', state: urlResCBiz.body.state });
    assert.equal(bizCb.status, 200);
    assert.equal(bizCb.body.data.selectedPages.length, 1);
    assert.equal(bizCb.body.data.selectedPages[0].pageId, 'page_c_303');
    assert.equal(bizCb.body.data.selectedPages[0].forms[0].formId, 'form_c_1');
    assert.equal(bizCb.body.data.webhookSubscriptionStatus, 'SUBSCRIBED');

    // 4. Sync All Forms imports distinct metaLeadIds even when sharing the same test phone number
    const syncAllRes = await request(app)
      .post('/api/meta/sync-all')
      .set('Authorization', `Bearer ${tenantC.ownerToken}`)
      .send({ limit: 50 });
    assert.equal(syncAllRes.status, 200);
    assert.equal(syncAllRes.body.data.formsSynced, 2);
    assert.equal(syncAllRes.body.data.newlyCreated, 2);

    // Re-running sync-all is idempotent (0 new, 2 existing)
    const syncAllDup = await request(app)
      .post('/api/meta/sync-all')
      .set('Authorization', `Bearer ${tenantC.ownerToken}`)
      .send({ limit: 50 });
    assert.equal(syncAllDup.status, 200);
    assert.equal(syncAllDup.body.data.newlyCreated, 0);
    assert.equal(syncAllDup.body.data.existingUpdated, 2);

    const connC = await request(app)
      .get('/api/meta/connection')
      .set('Authorization', `Bearer ${tenantC.ownerToken}`);
    assert.equal(connC.status, 200);
    assert.equal(connC.body.data.crmMetaLeadsCount, 2);
    assert.equal(connC.body.data.totalLeadsImported, 2);

    // 5. Refresh Pages auto-subscribes any unsubscribed selected page automatically
    await MetaConnection.updateOne(
      { organizationId: tenantC.org._id },
      {
        $set: {
          'selectedPages.0.isSubscribedToWebhook': false,
          'selectedPages.0.webhookSubscriptionStatus': 'NOT_SUBSCRIBED',
          webhookSubscriptionStatus: 'NOT_SUBSCRIBED',
        },
      }
    );
    const refreshAutoSub = await request(app)
      .get('/api/meta/pages')
      .set('Authorization', `Bearer ${tenantC.ownerToken}`);
    assert.equal(refreshAutoSub.status, 200);
    assert.equal(refreshAutoSub.body.data.selectedPages[0].isSubscribedToWebhook, true);
    assert.equal(refreshAutoSub.body.data.webhookSubscriptionStatus, 'SUBSCRIBED');
  });
});

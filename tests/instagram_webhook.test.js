const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { Duplex } = require('stream');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/app');
const {
  getInstagramRedirectUri,
  getInstagramWebhookUrl,
  getIntegrationCapabilities,
  buildOAuthUrl,
  exchangeCodeWithFacebookLogin,
} = require('../src/services/instagram/instagramOAuthService');

const signPayload = (rawBody, secret) => {
  const hash = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${hash}`;
};

/**
 * Dispatch an HTTP request directly through the Express app without binding a TCP port.
 */
const dispatch = (expressApp, { method = 'GET', path: reqPath, query = {}, headers = {}, body = null }) =>
  new Promise((resolve, reject) => {
    const qs = new URLSearchParams(query).toString();
    const url = qs ? `${reqPath}?${qs}` : reqPath;
    const rawBody = body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);

    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    socket.remoteAddress = '127.0.0.1';

    const req = new http.IncomingMessage(socket);
    req.method = method.toUpperCase();
    req.url = url;
    req.headers = {
      host: 'localhost:5000',
      ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    };
    if (rawBody) {
      req.headers['content-type'] = req.headers['content-type'] || 'application/json';
      req.headers['content-length'] = String(Buffer.byteLength(rawBody));
    }

    const res = new http.ServerResponse(req);
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };
    res.end = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const text = Buffer.concat(chunks).toString('utf8');
      let parsedBody = null;
      try {
        parsedBody = text ? JSON.parse(text) : null;
      } catch {
        parsedBody = null;
      }
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        text,
        body: parsedBody,
      });
      return origEnd(chunk, encoding, cb);
    };

    expressApp.handle(req, res, reject);
    process.nextTick(() => {
      if (rawBody) req.push(rawBody);
      req.push(null);
    });
  });

describe('Instagram Webhook & OAuth Callback Routing', () => {
  const verifyToken = process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || 'sakthi_levoralead_random_secret';

  test('GET /api/instagram/webhook verifies challenge with matching verify_token', async () => {
    const res = await dispatch(app, {
      method: 'GET',
      path: '/api/instagram/webhook',
      query: {
        'hub.mode': 'subscribe',
        'hub.verify_token': verifyToken,
        'hub.challenge': '1223067349',
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.text, '1223067349');
  });

  test('GET /api/instagram/webhook rejects mismatched verify_token with 403', async () => {
    const res = await dispatch(app, {
      method: 'GET',
      path: '/api/instagram/webhook',
      query: {
        'hub.mode': 'subscribe',
        'hub.verify_token': 'wrong_token',
        'hub.challenge': '1223067349',
      },
    });

    assert.equal(res.status, 403);
    assert.equal(res.body.success, false);
  });

  test('GET /instagram/connect/callback verifies Meta webhook challenge when hub.mode=subscribe is sent', async () => {
    const res = await dispatch(app, {
      method: 'GET',
      path: '/instagram/connect/callback',
      query: {
        'hub.mode': 'subscribe',
        'hub.challenge': '1223067349',
        'hub.verify_token': verifyToken,
        hub_mode: 'subscribe',
        hub_challenge: '1223067349',
        hub_verify_token: verifyToken,
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.text, '1223067349');
  });

  test('GET /instagram/connect/callback redirects OAuth code/state to frontend with 302', async () => {
    const res = await dispatch(app, {
      method: 'GET',
      path: '/instagram/connect/callback',
      query: {
        code: 'sample_oauth_code',
        state: 'invalid_or_sample_state',
      },
    });

    assert.equal(res.status, 302);
    assert.ok(res.headers.location.includes('/instagram/connect/callback'));
    assert.ok(res.headers.location.includes('code=sample_oauth_code'));
  });

  test('POST /api/instagram/webhook and POST /instagram/connect/callback validate X-Hub-Signature-256', async () => {
    const payload = { object: 'instagram', entry: [] };
    const rawBody = JSON.stringify(payload);
    const igSecret = process.env.INSTAGRAM_APP_SECRET;
    const metaSecret = process.env.META_APP_SECRET;

    assert.ok(igSecret, 'INSTAGRAM_APP_SECRET must be configured');
    assert.ok(metaSecret, 'META_APP_SECRET must be configured');

    const res1 = await dispatch(app, {
      method: 'POST',
      path: '/api/instagram/webhook',
      headers: { 'X-Hub-Signature-256': signPayload(rawBody, igSecret) },
      body: rawBody,
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.body.message, 'EVENT_RECEIVED');

    const res2 = await dispatch(app, {
      method: 'POST',
      path: '/instagram/connect/callback',
      headers: { 'X-Hub-Signature-256': signPayload(rawBody, metaSecret) },
      body: rawBody,
    });
    assert.equal(res2.status, 200);
    assert.equal(res2.body.message, 'EVENT_RECEIVED');

    const badRes = await dispatch(app, {
      method: 'POST',
      path: '/instagram/connect/callback',
      headers: { 'X-Hub-Signature-256': 'sha256=deadbeef' },
      body: rawBody,
    });
    assert.equal(badRes.status, 401);
  });

  test('getInstagramRedirectUri preserves configured HTTPS redirect URI over localhost browser origin', () => {
    const resolved = getInstagramRedirectUri('http://localhost:5173/instagram/connect/callback');
    assert.equal(resolved, process.env.INSTAGRAM_REDIRECT_URI);
    assert.ok(resolved.startsWith('https://'));
    assert.equal(
      getInstagramWebhookUrl(),
      `${process.env.BACKEND_PUBLIC_URL.replace(/\/+$/, '')}/api/instagram/webhook`
    );
  });

  test('buildOAuthUrl uses FACEBOOK_LOGIN as recommendedMethod and includes Page + IG scopes or config_id', () => {
    const caps = getIntegrationCapabilities();
    assert.equal(caps.recommendedMethod, 'FACEBOOK_LOGIN');

    const oauth = buildOAuthUrl({
      state: 'test_state',
      integrationMethod: caps.recommendedMethod,
    });
    const parsed = new URL(oauth.authUrl);
    assert.equal(parsed.hostname, 'www.facebook.com');
    assert.equal(parsed.searchParams.get('client_id'), process.env.META_APP_ID);
    assert.equal(parsed.searchParams.get('redirect_uri'), process.env.INSTAGRAM_REDIRECT_URI);
    if (process.env.INSTAGRAM_FB_CONFIG_ID) {
      assert.equal(parsed.searchParams.get('config_id'), process.env.INSTAGRAM_FB_CONFIG_ID);
      assert.equal(parsed.searchParams.get('override_default_response_type'), 'true');
    } else {
      assert.ok(parsed.searchParams.get('scope').includes('pages_show_list'));
      assert.ok(parsed.searchParams.get('scope').includes('instagram_basic'));
      assert.equal(parsed.searchParams.get('auth_type'), 'rerequest');
    }
  });

  test('exchangeCodeWithFacebookLogin discovers unified login IG account via debug_token when /me/accounts is empty', async () => {
    const originalFetch = global.fetch;
    global.fetch = async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/oauth/access_token')) {
        return {
          ok: true,
          json: async () => ({ access_token: 'fb_user_token_123', expires_in: 5184000 }),
        };
      }
      if (urlStr.includes('/me?')) {
        return { ok: true, json: async () => ({ id: 'fb_user_1', name: 'RSV User' }) };
      }
      if (urlStr.includes('/me/permissions')) {
        return {
          ok: true,
          json: async () => ({
            data: [
              { permission: 'instagram_basic', status: 'granted' },
              { permission: 'instagram_manage_messages', status: 'granted' },
              { permission: 'instagram_manage_comments', status: 'granted' },
              { permission: 'instagram_content_publish', status: 'granted' },
            ],
          }),
        };
      }
      if (urlStr.includes('/me/accounts')) {
        return { ok: true, json: async () => ({ data: [] }) };
      }
      if (urlStr.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              granular_scopes: [
                { scope: 'instagram_basic', target_ids: ['17841447727215712'] },
                { scope: 'instagram_manage_messages', target_ids: ['17841447727215712'] },
              ],
            },
          }),
        };
      }
      if (urlStr.includes('/me/businesses')) {
        return { ok: true, json: async () => ({ data: [] }) };
      }
      if (urlStr.includes('/17841447727215712/subscribed_apps')) {
        return { ok: true, json: async () => ({ success: true }) };
      }
      if (urlStr.includes('/17841447727215712?')) {
        return {
          ok: true,
          json: async () => ({
            id: '17841447727215712',
            username: 'rsvintelligence',
            name: 'RSV Intelligence Software Solution',
            followers_count: 10,
            media_count: 2,
          }),
        };
      }
      return { ok: false, json: async () => ({ error: { message: `Unexpected URL ${urlStr}` } }) };
    };

    try {
      const result = await exchangeCodeWithFacebookLogin('auth_code_123', process.env.INSTAGRAM_REDIRECT_URI);
      assert.equal(result.accounts.length, 1);
      assert.equal(result.accounts[0].instagramUserId, '17841447727215712');
      assert.equal(result.accounts[0].username, 'rsvintelligence');
      assert.equal(result.accounts[0].accessToken, 'fb_user_token_123');
      assert.equal(result.accounts[0].webhookSubscribed, true);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

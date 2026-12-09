const crypto = require('crypto');

const getInstagramMasterKey = () => {
  const secret =
    process.env.INSTAGRAM_ENCRYPTION_KEY ||
    process.env.META_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'estateflow_instagram_default_secure_fallback_key_2026';
  return crypto.createHash('sha256').update(secret).digest();
};

const encryptToken = (plainText) => {
  if (!plainText || typeof plainText !== 'string') return '';
  const key = getInstagramMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(plainText, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
};

const decryptToken = (encryptedString) => {
  if (!encryptedString || typeof encryptedString !== 'string') return '';
  try {
    const parts = encryptedString.split(':');
    if (parts.length !== 3) return '';
    const [ivHex, authTagHex, encryptedHex] = parts;
    if (!ivHex || !authTagHex || !encryptedHex) return '';
    const key = getInstagramMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch {
    return '';
  }
};

const safeHexEqual = (a, b) => {
  try {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (!a.length || a.length !== b.length || a.length % 2 !== 0) return false;
    if (!/^[0-9a-fA-F]+$/.test(a) || !/^[0-9a-fA-F]+$/.test(b)) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
};

/**
 * Verify X-Hub-Signature-256 against Instagram App Secret or Meta App Secret
 */
const verifyInstagramWebhookSignature = (rawPayload, signatureHeader) => {
  const candidateSecrets = [
    process.env.INSTAGRAM_APP_SECRET,
    process.env.META_APP_SECRET,
  ].filter(Boolean);

  if (candidateSecrets.length === 0) {
    return { verified: true, skipped: true };
  }
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return { verified: false, skipped: false };
  }

  const parts = signatureHeader.split('=');
  if (parts.length !== 2 || parts[0] !== 'sha256') {
    return { verified: false, skipped: false };
  }

  const receivedHash = parts[1];
  const bodyBuffer = Buffer.isBuffer(rawPayload)
    ? rawPayload
    : Buffer.from(typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload), 'utf8');

  for (const secret of candidateSecrets) {
    const expectedHash = crypto.createHmac('sha256', secret).update(bodyBuffer).digest('hex');
    if (safeHexEqual(receivedHash, expectedHash)) {
      return { verified: true, skipped: false };
    }
  }

  return { verified: false, skipped: false };
};

const generateInstagramOAuthState = ({
  organizationId,
  ownerId,
  userId,
  redirectUri = '',
  frontendOrigin = '',
  integrationMethod = 'FACEBOOK_LOGIN',
}) => {
  const payloadObj = {
    v: 'ig_v1',
    organizationId: String(organizationId),
    ownerId: String(ownerId || userId),
    userId: String(userId),
    redirectUri: redirectUri || '',
    frontendOrigin: frontendOrigin || '',
    integrationMethod,
    ts: Date.now(),
    nonce: crypto.randomBytes(12).toString('hex'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const hmac = crypto.createHmac('sha256', getInstagramMasterKey()).update(payloadB64).digest('hex');
  return `ig_v1.${payloadB64}.${hmac}`;
};

const verifyInstagramOAuthState = (stateString) => {
  try {
    if (!stateString || typeof stateString !== 'string' || !stateString.startsWith('ig_v1.')) {
      return null;
    }
    const parts = stateString.split('.');
    if (parts.length !== 3) return null;
    const [, payloadB64, receivedHmac] = parts;
    const expectedHmac = crypto.createHmac('sha256', getInstagramMasterKey()).update(payloadB64).digest('hex');
    if (!safeHexEqual(receivedHmac, expectedHmac)) return null;

    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed?.organizationId || !parsed?.userId || !parsed?.ts) return null;

    const age = Date.now() - Number(parsed.ts);
    if (isNaN(age) || age < -60000 || age > 30 * 60 * 1000) return null;

    return {
      organizationId: String(parsed.organizationId),
      ownerId: String(parsed.ownerId || parsed.userId),
      userId: String(parsed.userId),
      redirectUri: parsed.redirectUri || '',
      frontendOrigin: parsed.frontendOrigin || '',
      integrationMethod: parsed.integrationMethod || 'FACEBOOK_LOGIN',
      nonce: parsed.nonce || '',
    };
  } catch {
    return null;
  }
};

module.exports = {
  encryptToken,
  decryptToken,
  verifyInstagramWebhookSignature,
  generateInstagramOAuthState,
  verifyInstagramOAuthState,
};

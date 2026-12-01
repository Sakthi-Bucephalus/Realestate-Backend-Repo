const crypto = require('crypto');

// Derive 32-byte master key using SHA-256
const getMasterKey = () => {
  const secret =
    process.env.META_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'estateflow_meta_default_secure_fallback_key_2026';
  return crypto.createHash('sha256').update(secret).digest();
};

/**
 * Encrypt plain text using AES-256-GCM with authentication tag
 * Returns format: "ivHex:authTagHex:encryptedHex"
 */
const encrypt = (plainText) => {
  if (!plainText || typeof plainText !== 'string') {
    return '';
  }
  const key = getMasterKey();
  const iv = crypto.randomBytes(12); // Standard 12 bytes for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let encrypted = cipher.update(plainText, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');

  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
};

/**
 * Decrypt string encrypted with encrypt()
 */
const decrypt = (encryptedString) => {
  if (!encryptedString || typeof encryptedString !== 'string') {
    return '';
  }

  try {
    const parts = encryptedString.split(':');
    if (parts.length !== 3) {
      // If not matching format, return empty
      return '';
    }

    const [ivHex, authTagHex, encryptedHex] = parts;
    if (!ivHex || !authTagHex || !encryptedHex) {
      return '';
    }

    const key = getMasterKey();
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  } catch (err) {
    return '';
  }
};

/**
 * Verify Meta Webhook SHA256 signature against incoming raw payload
 * Header format: sha256=<hex_hash>
 */
const verifyMetaSignature = (rawPayload, signatureHeader, appSecret) => {
  if (!signatureHeader || !appSecret) {
    return false;
  }

  const parts = signatureHeader.split('=');
  if (parts.length !== 2 || parts[0] !== 'sha256') {
    return false;
  }

  const receivedHash = parts[1];
  const bodyBuffer = Buffer.isBuffer(rawPayload)
    ? rawPayload
    : Buffer.from(typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload), 'utf8');

  const expectedHash = crypto
    .createHmac('sha256', appSecret)
    .update(bodyBuffer)
    .digest('hex');

  try {
    const receivedBuffer = Buffer.from(receivedHash, 'hex');
    const expectedBuffer = Buffer.from(expectedHash, 'hex');
    if (receivedBuffer.length !== expectedBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
  } catch (err) {
    return false;
  }
};

/**
 * Generate secure OAuth CSRF state token tied to organization, owner, user, redirectUri & frontendOrigin
 */
const generateOAuthState = (organizationId, userId, redirectUri = '', ownerId = null, frontendOrigin = '') => {
  const payloadObj = {
    v: 2,
    organizationId: String(organizationId),
    ownerId: String(ownerId || userId),
    userId: String(userId),
    redirectUri: redirectUri || '',
    frontendOrigin: frontendOrigin || '',
    ts: Date.now(),
    nonce: crypto.randomBytes(12).toString('hex'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const hmac = crypto.createHmac('sha256', getMasterKey()).update(payloadB64).digest('hex');
  return `v2.${payloadB64}.${hmac}`;
};

const safeHexEqual = (a, b) => {
  try {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length === 0 || a.length !== b.length || a.length % 2 !== 0) return false;
    if (!/^[0-9a-fA-F]+$/.test(a) || !/^[0-9a-fA-F]+$/.test(b)) return false;
    const bufA = Buffer.from(a, 'hex');
    const bufB = Buffer.from(b, 'hex');
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
};

/**
 * Validate OAuth CSRF state token
 */
const verifyOAuthState = (stateString) => {
  try {
    if (!stateString || typeof stateString !== 'string') {
      return null;
    }

    if (stateString.startsWith('v2.')) {
      const segments = stateString.split('.');
      if (segments.length !== 3) return null;
      const [, payloadB64, receivedHmac] = segments;
      const expectedHmac = crypto.createHmac('sha256', getMasterKey()).update(payloadB64).digest('hex');
      if (!safeHexEqual(receivedHmac, expectedHmac)) {
        return null;
      }

      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      if (!parsed || !parsed.organizationId || !parsed.userId || !parsed.ts) {
        return null;
      }

      const age = Date.now() - Number(parsed.ts);
      if (isNaN(age) || age < -60000 || age > 30 * 60 * 1000) {
        return null;
      }

      return {
        organizationId: String(parsed.organizationId),
        ownerId: String(parsed.ownerId || parsed.userId),
        userId: String(parsed.userId),
        redirectUri: parsed.redirectUri || '',
        frontendOrigin: parsed.frontendOrigin || '',
        nonce: parsed.nonce || '',
        issuedAt: parsed.ts,
      };
    }

    const decoded = Buffer.from(stateString, 'base64url').toString('utf8');
    const parts = decoded.split(':');

    // 6 parts: orgId : userId : timestamp : salt : encodedRedirect : hmac
    if (parts.length === 6) {
      const [orgId, userId, timestamp, salt, encodedRedirect, receivedHmac] = parts;
      const payload = `${orgId}:${userId}:${timestamp}:${salt}:${encodedRedirect}`;
      const expectedHmac = crypto.createHmac('sha256', getMasterKey()).update(payload).digest('hex');

      if (!safeHexEqual(receivedHmac, expectedHmac)) {
        return null;
      }

      const age = Date.now() - parseInt(timestamp, 10);
      if (isNaN(age) || age < -60000 || age > 30 * 60 * 1000) {
        return null;
      }

      const redirectUri = encodedRedirect ? Buffer.from(encodedRedirect, 'base64url').toString('utf8') : '';
      return { organizationId: orgId, ownerId: userId, userId, redirectUri };
    }

    // Legacy 5 parts: orgId : userId : timestamp : salt : hmac
    if (parts.length === 5) {
      const [orgId, userId, timestamp, salt, receivedHmac] = parts;
      const payload = `${orgId}:${userId}:${timestamp}:${salt}`;
      const expectedHmac = crypto.createHmac('sha256', getMasterKey()).update(payload).digest('hex');

      if (!safeHexEqual(receivedHmac, expectedHmac)) {
        return null;
      }

      const age = Date.now() - parseInt(timestamp, 10);
      if (isNaN(age) || age < -60000 || age > 30 * 60 * 1000) {
        return null;
      }

      return { organizationId: orgId, ownerId: userId, userId, redirectUri: '' };
    }

    return null;
  } catch (err) {
    return null;
  }
};

module.exports = {
  encrypt,
  decrypt,
  verifyMetaSignature,
  generateOAuthState,
  verifyOAuthState,
};

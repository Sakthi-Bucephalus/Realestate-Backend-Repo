const {
  verifyInstagramWebhookSignature,
} = require('../../services/instagram/instagramCryptoService');
const {
  getInstagramWebhookVerifyToken,
} = require('../../services/instagram/instagramOAuthService');
const {
  processWebhookPayload,
} = require('../../services/instagram/instagramWebhookService');

/**
 * GET /api/instagram/webhook - Meta Webhook verification handshake
 */
const verifyWebhook = (req, res) => {
  const mode = req.query['hub.mode'] ?? req.query.hub_mode;
  const token = req.query['hub.verify_token'] ?? req.query.hub_verify_token;
  const challenge = req.query['hub.challenge'] ?? req.query.hub_challenge;

  const expectedToken = getInstagramWebhookVerifyToken();

  if (mode === 'subscribe' && token === expectedToken) {
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }

  return res.status(403).json({
    success: false,
    message: 'Instagram webhook verification token mismatch.',
  });
};

/**
 * POST /api/instagram/webhook - Verify signature, ACK immediately, process in background
 */
const handleWebhookEvent = async (req, res) => {
  const signature = req.headers['x-hub-signature-256'];
  const rawPayload = req.rawBody || req.body;
  const sigCheck = verifyInstagramWebhookSignature(rawPayload, signature);

  if (!sigCheck.verified) {
    return res.status(401).json({
      success: false,
      message: 'Invalid Instagram webhook signature.',
    });
  }

  const payload = req.body;

  // Acknowledge immediately to prevent Meta retries
  res.status(200).json({ success: true, message: 'EVENT_RECEIVED' });

  // Process asynchronously in background
  processWebhookPayload(payload).catch((err) => {
    console.error('[InstagramWebhook] Background processing failure:', err.message);
  });
};

module.exports = {
  verifyWebhook,
  handleWebhookEvent,
};

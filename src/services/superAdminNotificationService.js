const SuperAdminNotification = require('../models/SuperAdminNotification');
const { broadcastToSuperAdmins } = require('./realtimeService');

/**
 * Persist and broadcast a Super Admin notification with idempotency protection.
 */
const emitSuperAdminNotification = async ({
  title,
  message,
  category = 'system_alert',
  soundType = 'alert',
  organizationId = null,
  ownerId = null,
  paymentId = null,
  linkUrl = '',
  idempotencyKey = null,
  metadata = {},
}) => {
  try {
    if (idempotencyKey) {
      const existing = await SuperAdminNotification.findOne({ idempotencyKey }).lean();
      if (existing) {
        return { notification: existing, deduplicated: true };
      }
    }

    const doc = await SuperAdminNotification.create({
      ...(idempotencyKey ? { idempotencyKey } : {}),
      title,
      message,
      category,
      soundType,
      organizationId,
      ownerId,
      paymentId,
      linkUrl,
      metadata,
    });

    const payload = doc.toObject();
    broadcastToSuperAdmins('superadmin_notification', payload);

    return { notification: payload, deduplicated: false };
  } catch (err) {
    if (err.code === 11000 && idempotencyKey) {
      const existing = await SuperAdminNotification.findOne({ idempotencyKey }).lean();
      return { notification: existing, deduplicated: true };
    }
    console.error('[SuperAdminNotify] Error emitting notification:', err.message);
    return { notification: null, error: err.message };
  }
};

module.exports = {
  emitSuperAdminNotification,
};

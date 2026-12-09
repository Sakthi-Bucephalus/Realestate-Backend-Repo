const InstagramNotification = require('../../models/InstagramNotification');
const InstagramSettings = require('../../models/InstagramSettings');
const Notification = require('../../models/Notification');
const User = require('../../models/User');
const { ROLES } = require('../../constants/roles');
const { broadcastToOrganization } = require('../realtimeService');

const getNotificationRecipients = async (organizationId, preferredUserId = null) => {
  const users = await User.find({
    organizationId,
    isActive: true,
    $or: [
      ...(preferredUserId ? [{ _id: preferredUserId }] : []),
      { role: { $in: [ROLES.MANAGING_DIRECTOR, ROLES.OWNER, ROLES.DIRECTOR, ROLES.ADMIN] } },
    ],
  })
    .select('_id')
    .lean();

  return Array.from(new Set(users.map((u) => String(u._id))));
};

/**
 * Create persistent Instagram Automation Notification(s) and optionally mirror lead alerts into CRM Notification center
 */
const emitInstagramNotification = async ({
  organizationId,
  instagramAccountId = null,
  type,
  title,
  message,
  linkUrl = '/instagram/overview',
  metadata = {},
  preferredRecipientId = null,
  mirrorToCrmBell = false,
}) => {
  try {
    if (!organizationId || !type || !title) return [];

    const settings = await InstagramSettings.findOne({ organizationId }).lean();
    const enabledCategories = settings?.notificationSettings?.enabledCategories;
    if (Array.isArray(enabledCategories) && enabledCategories.length > 0 && !enabledCategories.includes(type)) {
      return [];
    }

    const recipientIds = await getNotificationRecipients(organizationId, preferredRecipientId);
    if (recipientIds.length === 0) return [];

    const docs = recipientIds.map((recipientId) => ({
      organizationId,
      recipientId,
      instagramAccountId,
      type,
      title,
      message,
      linkUrl,
      metadata,
    }));

    const created = await InstagramNotification.insertMany(docs);

    if (mirrorToCrmBell) {
      const crmDocs = recipientIds.map((recipientId) => ({
        organizationId,
        recipientId,
        title,
        message,
        type: 'system_alert',
        linkUrl: metadata?.leadId ? `/leads?id=${metadata.leadId}` : linkUrl,
        metadata: { ...metadata, channel: 'instagram' },
      }));
      await Notification.insertMany(crmDocs).catch(() => {});
    }

    broadcastToOrganization(organizationId, 'instagram_notification', {
      type,
      title,
      message,
      linkUrl,
      metadata,
      createdAt: new Date().toISOString(),
    });

    return created;
  } catch (err) {
    console.error('[InstagramNotification] Failed to emit notification:', err.message);
    return [];
  }
};

module.exports = {
  emitInstagramNotification,
};

const InstagramAccount = require('../../models/InstagramAccount');
const InstagramConversation = require('../../models/InstagramConversation');
const InstagramMessage = require('../../models/InstagramMessage');
const InstagramWebhookEvent = require('../../models/InstagramWebhookEvent');
const { fetchParticipantProfile } = require('./instagramMessagingService');
const {
  processInboundMessageAutomation,
  processInboundCommentAutomation,
} = require('./instagramAutomationService');
const { emitInstagramNotification } = require('./instagramNotificationService');
const { broadcastToOrganization } = require('../realtimeService');

const parseMessageAttachment = (attachments = []) => {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { messageType: 'TEXT', parsedAttachments: [], unsupported: false };
  }
  const supportedTypes = ['image', 'video', 'audio'];
  const parsedAttachments = [];
  let unsupported = false;
  let primaryType = 'TEXT';

  for (const att of attachments) {
    const t = String(att.type || '').toLowerCase();
    if (supportedTypes.includes(t)) {
      primaryType = t.toUpperCase();
      parsedAttachments.push({
        type: t,
        url: att.payload?.url || '',
        title: att.payload?.title || '',
      });
    } else {
      unsupported = true;
      primaryType = 'UNSUPPORTED';
      parsedAttachments.push({
        type: t || 'unknown',
        url: att.payload?.url || '',
        title: 'Unsupported Instagram attachment format',
      });
    }
  }

  return { messageType: primaryType, parsedAttachments, unsupported };
};

/**
 * Resolve active InstagramAccount by IG user ID or linked Facebook Page ID
 */
const resolveActiveInstagramAccount = async (entryId) => {
  const idStr = String(entryId || '').trim();
  if (!idStr) return null;

  return InstagramAccount.findOne({
    status: { $ne: 'DISCONNECTED' },
    $or: [{ instagramUserId: idStr }, { instagramScopedId: idStr }, { facebookPageId: idStr }],
  });
};

/**
 * Handle a single normalized messaging event (DM, Story Reply, Story Mention)
 */
const handleMessagingItem = async (account, item, objectType) => {
  const senderId = String(item.sender?.id || '');
  const recipientId = String(item.recipient?.id || '');
  const mid = String(item.message?.mid || `msg_${senderId}_${item.timestamp || Date.now()}`);

  // Ignore echoes sent by our own business account
  if (
    item.message?.is_echo ||
    senderId === String(account.instagramUserId) ||
    senderId === String(account.instagramScopedId) ||
    senderId === String(account.facebookPageId)
  ) {
    return { skipped: true, reason: 'ECHO_MESSAGE' };
  }

  const isStoryReply = Boolean(item.message?.reply_to?.story);
  const storyId = item.message?.reply_to?.story?.id ? String(item.message.reply_to.story.id) : '';
  const storyUrl = item.message?.reply_to?.story?.url || '';
  const eventType = isStoryReply ? 'STORY_REPLY' : 'MESSAGE';
  const idempotencyKey = `ig_msg_${account.organizationId}_${mid}`;

  let eventRecord = await InstagramWebhookEvent.findOne({ idempotencyKey });
  if (eventRecord && ['PROCESSED', 'PROCESSING'].includes(eventRecord.status)) {
    return { skipped: true, reason: 'DUPLICATE_MESSAGE_EVENT' };
  }

  if (!eventRecord) {
    eventRecord = await InstagramWebhookEvent.create({
      organizationId: account.organizationId,
      instagramAccountId: account._id,
      eventId: mid,
      idempotencyKey,
      objectType,
      eventType,
      instagramUserId: account.instagramUserId,
      senderId,
      messageId: mid,
      status: 'PROCESSING',
      attemptCount: 1,
      payload: item,
    });
  } else {
    eventRecord.status = 'PROCESSING';
    eventRecord.attemptCount += 1;
    await eventRecord.save();
  }

  try {
    const text = item.message?.text || item.postback?.title || '';
    const { messageType, parsedAttachments, unsupported } = parseMessageAttachment(
      item.message?.attachments || []
    );

    const finalMessageType = isStoryReply ? 'STORY_REPLY' : messageType;
    const now = item.timestamp ? new Date(Number(item.timestamp)) : new Date();
    const validNow = isNaN(now.getTime()) ? new Date() : now;
    const windowExpires = new Date(validNow.getTime() + 24 * 60 * 60 * 1000);

    let conversation = await InstagramConversation.findOne({
      organizationId: account.organizationId,
      instagramAccountId: account._id,
      participantId: senderId,
    });

    let isNewConversation = false;
    if (!conversation) {
      isNewConversation = true;
      const profile = await fetchParticipantProfile({
        organizationId: account.organizationId,
        instagramAccountId: account._id,
        participantId: senderId,
      });

      conversation = await InstagramConversation.create({
        organizationId: account.organizationId,
        ownerId: account.ownerId,
        instagramAccountId: account._id,
        participantId: senderId,
        participantUsername: profile?.username || '',
        participantName: profile?.name || '',
        participantProfilePic: profile?.profilePic || '',
        status: 'OPEN',
        unreadCount: 1,
        lastMessageText: text || (isStoryReply ? 'Replied to your story' : `[${finalMessageType}]`),
        lastMessageType: finalMessageType,
        lastMessageDirection: 'INBOUND',
        lastMessageAt: validNow,
        lastCustomerMessageAt: validNow,
        messagingWindowExpiresAt: windowExpires,
      });
    } else {
      conversation.status = 'OPEN';
      conversation.unreadCount = (conversation.unreadCount || 0) + 1;
      conversation.lastMessageText = text || (isStoryReply ? 'Replied to your story' : `[${finalMessageType}]`);
      conversation.lastMessageType = finalMessageType;
      conversation.lastMessageDirection = 'INBOUND';
      conversation.lastMessageAt = validNow;
      conversation.lastCustomerMessageAt = validNow;
      conversation.messagingWindowExpiresAt = windowExpires;
      await conversation.save();
    }

    await InstagramMessage.create({
      organizationId: account.organizationId,
      instagramAccountId: account._id,
      conversationId: conversation._id,
      externalMessageId: mid,
      direction: 'INBOUND',
      senderType: 'CUSTOMER',
      messageType: finalMessageType,
      text,
      attachments: parsedAttachments,
      replyToStoryId: storyId,
      replyToStoryUrl: storyUrl,
      deliveryStatus: unsupported ? 'UNSUPPORTED' : 'RECEIVED',
      rawPayload: item,
      sentAt: validNow,
    });

    if (isNewConversation) {
      await emitInstagramNotification({
        organizationId: account.organizationId,
        instagramAccountId: account._id,
        type: 'new_conversation',
        title: `New Instagram Conversation`,
        message: `@${conversation.participantUsername || senderId} started a conversation on @${account.username}.`,
        linkUrl: `/instagram/inbox?conversationId=${conversation._id}`,
      });
    }

    broadcastToOrganization(account.organizationId, 'instagram_message', {
      conversationId: conversation._id,
      direction: 'INBOUND',
      senderType: 'CUSTOMER',
      text,
      participantUsername: conversation.participantUsername,
    });

    // Run DM or Story Automation
    if (!unsupported && text) {
      await processInboundMessageAutomation({
        organizationId: account.organizationId,
        account,
        conversation,
        inboundText: text,
        webhookEventId: eventRecord._id,
        isStoryReply,
        storyId,
      });
    }

    eventRecord.status = 'PROCESSED';
    eventRecord.processedAt = new Date();
    await eventRecord.save();
    return { processed: true, conversationId: conversation._id };
  } catch (err) {
    eventRecord.status = 'FAILED';
    eventRecord.errorMessage = err.message;
    await eventRecord.save();
    throw err;
  }
};

/**
 * Handle a single Instagram comment change event
 */
const handleCommentChange = async (account, change, objectType) => {
  const val = change.value || {};
  const commentId = String(val.id || val.comment_id || '');
  const mediaId = String(val.media?.id || val.media_id || '');
  const text = String(val.text || '');
  const fromId = String(val.from?.id || '');
  const fromUsername = String(val.from?.username || '');

  if (!commentId) return { skipped: true, reason: 'NO_COMMENT_ID' };

  const idempotencyKey = `ig_cmt_${account.organizationId}_${commentId}`;
  let eventRecord = await InstagramWebhookEvent.findOne({ idempotencyKey });
  if (eventRecord && ['PROCESSED', 'PROCESSING'].includes(eventRecord.status)) {
    return { skipped: true, reason: 'DUPLICATE_COMMENT_EVENT' };
  }

  if (!eventRecord) {
    eventRecord = await InstagramWebhookEvent.create({
      organizationId: account.organizationId,
      instagramAccountId: account._id,
      eventId: commentId,
      idempotencyKey,
      objectType,
      eventType: 'COMMENT',
      instagramUserId: account.instagramUserId,
      senderId: fromId,
      mediaId,
      commentId,
      status: 'PROCESSING',
      attemptCount: 1,
      payload: change,
    });
  } else {
    eventRecord.status = 'PROCESSING';
    eventRecord.attemptCount += 1;
    await eventRecord.save();
  }

  try {
    await processInboundCommentAutomation({
      organizationId: account.organizationId,
      account,
      commentId,
      mediaId,
      commentText: text,
      commenterId: fromId,
      commenterUsername: fromUsername,
      webhookEventId: eventRecord._id,
    });

    eventRecord.status = 'PROCESSED';
    eventRecord.processedAt = new Date();
    await eventRecord.save();
    return { processed: true, commentId };
  } catch (err) {
    eventRecord.status = 'FAILED';
    eventRecord.errorMessage = err.message;
    await eventRecord.save();
    throw err;
  }
};

/**
 * Process complete Instagram Webhook payload asynchronously after HTTP 200 ACK
 */
const processWebhookPayload = async (payload) => {
  if (!payload || !Array.isArray(payload.entry)) return;
  const objectType = payload.object === 'page' ? 'page' : 'instagram';

  for (const entry of payload.entry) {
    const account = await resolveActiveInstagramAccount(entry.id);
    if (!account) {
      // Check if this was a Facebook Lead Ads event on a Page without IG connected — safely ignore
      continue;
    }

    if (Array.isArray(entry.messaging)) {
      for (const item of entry.messaging) {
        await handleMessagingItem(account, item, objectType).catch((err) => {
          console.error('[InstagramWebhook] Messaging processing error:', err.message);
        });
      }
    }

    if (Array.isArray(entry.changes)) {
      for (const change of entry.changes) {
        if (change.field === 'comments' || change.field === 'live_comments') {
          await handleCommentChange(account, change, objectType).catch((err) => {
            console.error('[InstagramWebhook] Comment processing error:', err.message);
          });
        } else if (change.field === 'messages' && change.value) {
          await handleMessagingItem(account, change.value, objectType).catch((err) => {
            console.error('[InstagramWebhook] Change message processing error:', err.message);
          });
        }
      }
    }
  }
};

module.exports = {
  processWebhookPayload,
  handleMessagingItem,
  handleCommentChange,
  parseMessageAttachment,
};

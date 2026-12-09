const { INSTAGRAM_INTEGRATION_METHODS } = require('../../constants/instagram');
const { getGraphVersion, createInstagramApiError } = require('./instagramOAuthService');
const { getAccountRuntimeCredentials } = require('./instagramAccountService');
const { validateCtaButtons } = require('./instagramCtaValidationService');
const { emitInstagramNotification } = require('./instagramNotificationService');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const callMetaWithRetry = async (url, options = {}, maxRetries = 2) => {
  let attempt = 0;
  while (attempt <= maxRetries) {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));

    if (res.ok && !data.error) {
      return data;
    }

    const apiErr = createInstagramApiError(data.error, `Meta API HTTP ${res.status}`);
    if ((res.status >= 500 || apiErr.isRateLimit) && attempt < maxRetries) {
      attempt += 1;
      await sleep(400 * Math.pow(2, attempt));
      continue;
    }
    throw apiErr;
  }
};

/**
 * Check whether a DM conversation is within Meta's 24-hour customer service messaging window
 */
const checkMessagingWindow = (conversation) => {
  if (!conversation || !conversation.lastCustomerMessageAt) {
    return {
      eligible: false,
      reason: 'Customer has not initiated a message yet. Meta requires an inbound message within 24 hours.',
      expiresAt: null,
    };
  }
  const expiresAt =
    conversation.messagingWindowExpiresAt ||
    new Date(new Date(conversation.lastCustomerMessageAt).getTime() + 24 * 60 * 60 * 1000);
  const eligible = Date.now() <= new Date(expiresAt).getTime();
  return {
    eligible,
    expiresAt,
    reason: eligible
      ? 'Within 24-hour Instagram messaging window.'
      : '24-hour Instagram messaging window has expired. Meta blocks unsolicited DMs until the customer replies again.',
  };
};

/**
 * Build official Meta Instagram Messaging API payload.
 * Respects format-specific button limits without silently stripping configured buttons.
 */
const buildOutboundMessagePayload = ({
  recipient,
  messageFormat = 'text_with_links',
  text = '',
  ctaButtons = [],
  attachment = null,
}) => {
  if (attachment && attachment.url) {
    return {
      recipient,
      message: {
        attachment: {
          type: attachment.type || 'image',
          payload: {
            url: attachment.url,
          },
        },
      },
      messageType: (attachment.type || 'IMAGE').toUpperCase(),
      deliveredButtons: [],
    };
  }

  const hasButtons = Array.isArray(ctaButtons) && ctaButtons.length > 0;
  if (!hasButtons || messageFormat === 'text_with_links') {
    return {
      recipient,
      message: { text: String(text || '').slice(0, 1000) },
      messageType: 'TEXT',
      deliveredButtons: [],
    };
  }

  const validation = validateCtaButtons(ctaButtons, messageFormat, {
    requireDeliveryCompliance: true,
  });

  if (!validation.valid) {
    const err = new Error(validation.errors[0] || 'Invalid CTA button configuration for selected message format');
    err.statusCode = 400;
    err.validationErrors = validation.errors;
    throw err;
  }

  const activeButtons = validation.activeDeliveryButtons;
  if (activeButtons.length === 0) {
    return {
      recipient,
      message: { text: String(text || '').slice(0, 1000) },
      messageType: 'TEXT',
      deliveredButtons: [],
    };
  }

  const formattedButtons = activeButtons.map((btn) => ({
    type: 'web_url',
    url: btn.url,
    title: btn.label.slice(0, 20),
  }));

  if (messageFormat === 'generic_template') {
    return {
      recipient,
      message: {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'generic',
            elements: [
              {
                title: String(text || 'Property Details').slice(0, 80),
                subtitle: String(text || '').slice(0, 80),
                buttons: formattedButtons,
              },
            ],
          },
        },
      },
      messageType: 'GENERIC_TEMPLATE',
      deliveredButtons: activeButtons,
    };
  }

  // Official Instagram Messaging Button Template
  return {
    recipient,
    message: {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: String(text || '').slice(0, 640),
          buttons: formattedButtons,
        },
      },
    },
    messageType: 'BUTTON_TEMPLATE',
    deliveredButtons: activeButtons,
  };
};

const getMessagingEndpoint = (account) => {
  const version = getGraphVersion();
  if (account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN) {
    return `https://graph.instagram.com/${version}/me/messages`;
  }
  // Facebook Login path sends via /{page-id}/messages or /{ig-user-id}/messages
  const targetId = account.facebookPageId || account.instagramUserId;
  return `https://graph.facebook.com/${version}/${encodeURIComponent(targetId)}/messages`;
};

/**
 * Send Instagram Direct Message (or Comment Private Reply) via official Meta API
 */
const sendInstagramMessage = async ({
  organizationId,
  instagramAccountId,
  recipientId = null,
  commentId = null,
  conversation = null,
  messageFormat = 'text_with_links',
  text = '',
  ctaButtons = [],
  attachment = null,
  respectWindow = true,
}) => {
  const isPrivateReply = Boolean(commentId);

  if (!isPrivateReply && respectWindow && conversation) {
    const windowCheck = checkMessagingWindow(conversation);
    if (!windowCheck.eligible) {
      const err = new Error(windowCheck.reason);
      err.statusCode = 400;
      err.code = 'MESSAGING_WINDOW_EXPIRED';
      throw err;
    }
  }

  const { account, token } = await getAccountRuntimeCredentials(organizationId, instagramAccountId);
  const recipient = isPrivateReply ? { comment_id: String(commentId) } : { id: String(recipientId) };

  const built = buildOutboundMessagePayload({
    recipient,
    messageFormat,
    text,
    ctaButtons,
    attachment,
  });

  const endpoint = getMessagingEndpoint(account);

  try {
    const apiRes = await callMetaWithRetry(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        recipient: built.recipient,
        message: built.message,
      }),
    });

    return {
      success: true,
      externalMessageId: apiRes.message_id || apiRes.id || '',
      recipientId: apiRes.recipient_id || recipientId || '',
      messageType: isPrivateReply ? 'PRIVATE_REPLY' : built.messageType,
      deliveredButtons: built.deliveredButtons,
      rawResponse: apiRes,
    };
  } catch (apiErr) {
    if (apiErr.isTokenError) {
      account.status = 'EXPIRED';
      account.lastErrorMessage = apiErr.message;
      await account.save();
      await emitInstagramNotification({
        organizationId,
        instagramAccountId: account._id,
        type: 'token_expired',
        title: `Token Expired: @${account.username}`,
        message: apiErr.message,
        linkUrl: '/instagram/connect',
      });
    } else if (apiErr.isPermissionError) {
      await emitInstagramNotification({
        organizationId,
        instagramAccountId: account._id,
        type: 'meta_api_permission_error',
        title: `Meta Permission Error: @${account.username}`,
        message: apiErr.message,
        linkUrl: '/instagram/connect',
      });
    }
    throw apiErr;
  }
};

/**
 * Send public reply to an Instagram comment via official Graph API
 */
const sendPublicCommentReply = async ({ organizationId, instagramAccountId, commentId, message }) => {
  const { account, token } = await getAccountRuntimeCredentials(organizationId, instagramAccountId);
  const version = getGraphVersion();
  const baseHost =
    account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
      ? 'https://graph.instagram.com'
      : 'https://graph.facebook.com';

  const url = `${baseHost}/${version}/${encodeURIComponent(commentId)}/replies`;
  const res = await callMetaWithRetry(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ message: String(message || '').slice(0, 500) }),
  });

  return {
    success: true,
    replyId: res.id || '',
    rawResponse: res,
  };
};

/**
 * Fetch Instagram sender profile where permitted by Meta API
 */
const fetchParticipantProfile = async ({ organizationId, instagramAccountId, participantId }) => {
  try {
    const { account, token } = await getAccountRuntimeCredentials(organizationId, instagramAccountId);
    const version = getGraphVersion();
    const host =
      account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
        ? 'https://graph.instagram.com'
        : 'https://graph.facebook.com';
    const fields = 'name,username,profile_pic';
    const url = `${host}/${version}/${encodeURIComponent(participantId)}?fields=${fields}&access_token=${encodeURIComponent(token)}`;
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || data.error) return null;
    return {
      name: data.name || '',
      username: data.username || '',
      profilePic: data.profile_pic || '',
    };
  } catch {
    return null;
  }
};

module.exports = {
  checkMessagingWindow,
  buildOutboundMessagePayload,
  sendInstagramMessage,
  sendPublicCommentReply,
  fetchParticipantProfile,
  callMetaWithRetry,
};

const InstagramConversation = require('../../models/InstagramConversation');
const InstagramMessage = require('../../models/InstagramMessage');
const InstagramSettings = require('../../models/InstagramSettings');
const Lead = require('../../models/Lead');
const User = require('../../models/User');
const { ROLES, isManagingDirectorRole } = require('../../constants/roles');
const { sendInstagramMessage, checkMessagingWindow } = require('./instagramMessagingService');
const { createOrUpdateLeadFromInstagram } = require('./instagramLeadQualificationService');
const { broadcastToOrganization } = require('../realtimeService');

/**
 * List conversations with server-side search, filters & pagination
 */
const listConversations = async ({ organizationId, user, queryParams = {} }) => {
  const {
    filter = 'all',
    accountId = '',
    assignedTo = '',
    search = '',
    startDate = '',
    endDate = '',
    page = 1,
    limit = 25,
  } = queryParams;

  const query = { organizationId };

  // Role scoping: employees/mediators/referrals see assigned or unassigned if allowed
  const isPrivileged =
    isManagingDirectorRole(user.role) ||
    [ROLES.DIRECTOR, ROLES.BUSINESS_MANAGER, ROLES.ZONAL_MANAGER, ROLES.ADMIN].includes(user.role);

  if (!isPrivileged && user.role === ROLES.EMPLOYEE) {
    query.$or = [{ assignedTo: user._id }, { assignedTo: null }];
  }

  if (accountId) query.instagramAccountId = accountId;
  if (assignedTo) query.assignedTo = assignedTo;

  switch (filter) {
    case 'unread':
      query.unreadCount = { $gt: 0 };
      break;
    case 'assigned_to_me':
      query.assignedTo = user._id;
      break;
    case 'unassigned':
      query.assignedTo = null;
      break;
    case 'open':
      query.status = 'OPEN';
      break;
    case 'closed':
      query.status = 'CLOSED';
      break;
    case 'automated':
      query.isAutomated = true;
      break;
    default:
      break;
  }

  if (startDate || endDate) {
    query.lastMessageAt = {};
    if (startDate) query.lastMessageAt.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.lastMessageAt.$lte = end;
    }
  }

  if (search) {
    const regex = new RegExp(search, 'i');
    const searchOr = [
      { participantUsername: regex },
      { participantName: regex },
      { lastMessageText: regex },
    ];
    if (query.$or) {
      query.$and = [{ $or: query.$or }, { $or: searchOr }];
      delete query.$or;
    } else {
      query.$or = searchOr;
    }
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 25));
  const skip = (pageNum - 1) * limitNum;

  const [items, total] = await Promise.all([
    InstagramConversation.find(query)
      .populate('instagramAccountId', 'username name profilePictureUrl status')
      .populate('assignedTo', 'firstName lastName email role')
      .populate('leadId', 'leadCode name phone email status priority preferredLocation budgetMax')
      .sort({ lastMessageAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    InstagramConversation.countDocuments(query),
  ]);

  const enriched = items.map((c) => ({
    ...c,
    messagingWindow: checkMessagingWindow(c),
  }));

  return {
    conversations: enriched,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
    },
  };
};

/**
 * Get conversation detail & cursor-paginated message history (avoids loading entire history)
 */
const getConversationThread = async ({ organizationId, conversationId, before = null, limit = 30 }) => {
  const conversation = await InstagramConversation.findOne({
    _id: conversationId,
    organizationId,
  })
    .populate('instagramAccountId', 'username name profilePictureUrl status integrationMethod')
    .populate('assignedTo', 'firstName lastName email role')
    .populate('takenOverBy', 'firstName lastName')
    .populate({
      path: 'leadId',
      populate: { path: 'assignedTo', select: 'firstName lastName email' },
    })
    .lean();

  if (!conversation) {
    const err = new Error('Conversation not found');
    err.statusCode = 404;
    throw err;
  }

  const msgLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
  const msgQuery = { organizationId, conversationId };
  if (before) {
    msgQuery.sentAt = { $lt: new Date(before) };
  }

  const messagesDesc = await InstagramMessage.find(msgQuery)
    .populate('senderUserId', 'firstName lastName role')
    .populate('automationId', 'name type')
    .sort({ sentAt: -1 })
    .limit(msgLimit + 1)
    .lean();

  const hasMore = messagesDesc.length > msgLimit;
  const pageMessages = (hasMore ? messagesDesc.slice(0, msgLimit) : messagesDesc).reverse();

  return {
    conversation: {
      ...conversation,
      messagingWindow: checkMessagingWindow(conversation),
    },
    messages: pageMessages,
    hasMore,
    nextCursor: pageMessages.length > 0 ? pageMessages[0].sentAt : null,
  };
};

/**
 * Send manual employee reply from Unified Inbox
 */
const sendEmployeeReply = async ({
  organizationId,
  conversationId,
  user,
  text,
  messageFormat = 'text_with_links',
  ctaButtons = [],
  attachment = null,
}) => {
  const conversation = await InstagramConversation.findOne({ _id: conversationId, organizationId });
  if (!conversation) {
    const err = new Error('Conversation not found');
    err.statusCode = 404;
    throw err;
  }

  if (!text && !attachment?.url) {
    const err = new Error('Message text or supported attachment URL is required.');
    err.statusCode = 400;
    throw err;
  }

  const sendRes = await sendInstagramMessage({
    organizationId,
    instagramAccountId: conversation.instagramAccountId,
    recipientId: conversation.participantId,
    conversation,
    messageFormat,
    text,
    ctaButtons,
    attachment,
    respectWindow: true,
  });

  const msg = await InstagramMessage.create({
    organizationId,
    instagramAccountId: conversation.instagramAccountId,
    conversationId: conversation._id,
    externalMessageId: sendRes.externalMessageId,
    direction: 'OUTBOUND',
    senderType: 'EMPLOYEE',
    senderUserId: user._id,
    messageType: sendRes.messageType,
    text: text || '',
    attachments: attachment ? [attachment] : [],
    ctaButtons: sendRes.deliveredButtons,
    deliveryStatus: 'SENT',
    sentAt: new Date(),
  });

  const settings = await InstagramSettings.findOne({ organizationId }).lean();
  if (settings?.automationSettings?.humanTakeoverAutoPause !== false) {
    conversation.humanTakeover = true;
    conversation.takenOverBy = user._id;
    conversation.takenOverAt = new Date();
  }

  conversation.unreadCount = 0;
  conversation.lastMessageText = text || `[${attachment?.type || 'Attachment'}]`;
  conversation.lastMessageType = sendRes.messageType;
  conversation.lastMessageDirection = 'OUTBOUND';
  conversation.lastMessageAt = new Date();
  await conversation.save();

  broadcastToOrganization(organizationId, 'instagram_message', {
    conversationId: conversation._id,
    direction: 'OUTBOUND',
    senderType: 'EMPLOYEE',
    text: msg.text,
  });

  return msg;
};

/**
 * Update conversation workflow state (assign, read/unread, open/close, takeover/resume, notes)
 */
const updateConversationState = async ({ organizationId, conversationId, user, action, payload = {} }) => {
  const conversation = await InstagramConversation.findOne({ _id: conversationId, organizationId });
  if (!conversation) {
    const err = new Error('Conversation not found');
    err.statusCode = 404;
    throw err;
  }

  switch (action) {
    case 'assign': {
      if (payload.employeeId) {
        const emp = await User.findOne({ _id: payload.employeeId, organizationId, isActive: true }).select('_id');
        if (!emp) {
          const err = new Error('Selected employee not found in this organization');
          err.statusCode = 404;
          throw err;
        }
        conversation.assignedTo = emp._id;
      } else {
        conversation.assignedTo = null;
      }
      break;
    }
    case 'mark_read':
      conversation.unreadCount = 0;
      break;
    case 'mark_unread':
      conversation.unreadCount = Math.max(1, conversation.unreadCount || 0);
      break;
    case 'close':
      conversation.status = 'CLOSED';
      break;
    case 'reopen':
      conversation.status = 'OPEN';
      break;
    case 'takeover':
      conversation.humanTakeover = true;
      conversation.takenOverBy = user._id;
      conversation.takenOverAt = new Date();
      break;
    case 'resume_automation':
      conversation.humanTakeover = false;
      conversation.takenOverBy = null;
      conversation.takenOverAt = null;
      break;
    case 'add_note': {
      const noteText = String(payload.text || '').trim();
      if (!noteText) {
        const err = new Error('Internal note text is required');
        err.statusCode = 400;
        throw err;
      }
      conversation.internalNotes.push({
        text: noteText,
        authorId: user._id,
        authorName: `${user.firstName} ${user.lastName}`.trim(),
        createdAt: new Date(),
      });
      break;
    }
    default: {
      const err = new Error(`Unsupported conversation action: ${action}`);
      err.statusCode = 400;
      throw err;
    }
  }

  await conversation.save();
  return conversation;
};

/**
 * Create a new CRM Lead or Link an existing CRM Lead from Unified Inbox
 */
const linkOrCreateLead = async ({ organizationId, ownerId, conversationId, user, payload = {} }) => {
  const conversation = await InstagramConversation.findOne({ _id: conversationId, organizationId });
  if (!conversation) {
    const err = new Error('Conversation not found');
    err.statusCode = 404;
    throw err;
  }

  if (payload.existingLeadId) {
    const lead = await Lead.findOne({ _id: payload.existingLeadId, organizationId });
    if (!lead) {
      const err = new Error('Existing CRM lead not found in your organization');
      err.statusCode = 404;
      throw err;
    }
    lead.instagramAccountId = lead.instagramAccountId || conversation.instagramAccountId;
    lead.instagramConversationId = conversation._id;
    lead.instagramUserId = lead.instagramUserId || conversation.participantId;
    lead.instagramUsername = lead.instagramUsername || conversation.participantUsername;
    lead.history.push({
      action: 'Linked Instagram Conversation',
      note: `Linked Instagram chat (@${conversation.participantUsername || conversation.participantId})`,
      performedBy: user._id,
      newStatus: lead.status,
    });
    await lead.save();

    conversation.leadId = lead._id;
    if (!conversation.assignedTo && lead.assignedTo) {
      conversation.assignedTo = lead.assignedTo;
    }
    await conversation.save();

    return { lead, created: false };
  }

  return createOrUpdateLeadFromInstagram({
    organizationId,
    ownerId,
    instagramAccountId: conversation.instagramAccountId,
    conversation,
    participantId: conversation.participantId,
    participantUsername: conversation.participantUsername,
    participantName: payload.name || conversation.participantName,
    explicitData: payload,
    performedBy: user._id,
  });
};

module.exports = {
  listConversations,
  getConversationThread,
  sendEmployeeReply,
  updateConversationState,
  linkOrCreateLead,
};

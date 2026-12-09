const InstagramAutomation = require('../../models/InstagramAutomation');
const InstagramAutomationExecution = require('../../models/InstagramAutomationExecution');
const InstagramConversation = require('../../models/InstagramConversation');
const InstagramMessage = require('../../models/InstagramMessage');
const InstagramSettings = require('../../models/InstagramSettings');
const { evaluateAutomationMatch, renderPersonalizedText } = require('./instagramAutomationMatcher');
const { validateCtaButtons } = require('./instagramCtaValidationService');
const { getOwnedAccount } = require('./instagramAccountService');
const { sendInstagramMessage, sendPublicCommentReply } = require('./instagramMessagingService');
const { createOrUpdateLeadFromInstagram } = require('./instagramLeadQualificationService');
const { emitInstagramNotification } = require('./instagramNotificationService');
const { broadcastToOrganization } = require('../realtimeService');

const sanitizeKeywords = (arr = []) =>
  Array.isArray(arr)
    ? Array.from(new Set(arr.map((k) => String(k || '').trim()).filter(Boolean)))
    : [];

/**
 * Create Automation (DM / COMMENT / STORY) with CTA & account validation
 */
const createAutomation = async ({ organizationId, ownerId, userId, payload }) => {
  const account = await getOwnedAccount(organizationId, payload.instagramAccountId);

  const messageFormat = payload.response?.messageFormat || 'button_template';
  const ctaCheck = validateCtaButtons(payload.response?.ctaButtons || [], messageFormat, {
    requireDeliveryCompliance: true,
  });

  if (!ctaCheck.valid) {
    const err = new Error(ctaCheck.errors.join(' '));
    err.statusCode = 400;
    err.validationErrors = ctaCheck.errors;
    throw err;
  }

  const settingsDoc = await InstagramSettings.findOne({ organizationId }).lean();
  const defaultStatus = settingsDoc?.automationSettings?.defaultAutomationStatus || 'ACTIVE';

  const automation = await InstagramAutomation.create({
    organizationId,
    ownerId,
    instagramAccountId: account._id,
    createdBy: userId,
    updatedBy: userId,
    name: String(payload.name || '').trim(),
    description: String(payload.description || '').trim(),
    type: payload.type,
    status: payload.status || defaultStatus,
    priority: Number(payload.priority || 10),
    triggers: {
      matchType: payload.triggers?.matchType || 'CONTAINS',
      keywords: sanitizeKeywords(payload.triggers?.keywords),
      exclusionKeywords: sanitizeKeywords(payload.triggers?.exclusionKeywords),
      caseSensitive: Boolean(payload.triggers?.caseSensitive),
      mediaId: payload.triggers?.mediaId || 'ALL',
      mediaCaption: payload.triggers?.mediaCaption || '',
      mediaThumbnailUrl: payload.triggers?.mediaThumbnailUrl || '',
      mediaType: payload.triggers?.mediaType || 'ALL',
      storyId: payload.triggers?.storyId || 'ALL',
    },
    response: {
      messageFormat,
      messageText: String(payload.response?.messageText || '').trim(),
      publicReplyEnabled: Boolean(payload.response?.publicReplyEnabled),
      publicReplyText: String(payload.response?.publicReplyText || '').trim(),
      personalizationEnabled: payload.response?.personalizationEnabled !== false,
      ctaButtons: ctaCheck.normalizedButtons,
    },
    leadQualification: {
      enabled: Boolean(payload.leadQualification?.enabled),
      autoCreateLead: payload.leadQualification?.autoCreateLead !== false,
      assignToEmployeeId: payload.leadQualification?.assignToEmployeeId || null,
      questions: Array.isArray(payload.leadQualification?.questions)
        ? payload.leadQualification.questions
        : [],
    },
    settings: {
      startDate: payload.settings?.startDate ? new Date(payload.settings.startDate) : null,
      endDate: payload.settings?.endDate ? new Date(payload.settings.endDate) : null,
      preventDuplicate: payload.settings?.preventDuplicate !== false,
      cooldownMinutes: Number(payload.settings?.cooldownMinutes ?? 60),
      humanTakeoverOnReply: Boolean(payload.settings?.humanTakeoverOnReply),
      optOutKeywords: sanitizeKeywords(
        payload.settings?.optOutKeywords || ['stop', 'unsubscribe', 'optout', 'opt out']
      ),
    },
  });

  if (automation.status === 'ACTIVE') {
    await emitInstagramNotification({
      organizationId,
      instagramAccountId: account._id,
      type: 'automation_activated',
      title: `Automation Activated: ${automation.name}`,
      message: `${automation.type} automation "${automation.name}" is now active on @${account.username}.`,
      linkUrl: `/instagram/${automation.type.toLowerCase()}-automations`,
      preferredRecipientId: userId,
    });
  }

  return automation;
};

/**
 * Update existing Automation while preserving configured CTA buttons
 */
const updateAutomation = async ({ organizationId, automationId, userId, payload }) => {
  const existing = await InstagramAutomation.findOne({ _id: automationId, organizationId });
  if (!existing) {
    const err = new Error('Automation not found');
    err.statusCode = 404;
    throw err;
  }

  if (payload.instagramAccountId && String(payload.instagramAccountId) !== String(existing.instagramAccountId)) {
    await getOwnedAccount(organizationId, payload.instagramAccountId);
    existing.instagramAccountId = payload.instagramAccountId;
  }

  const nextFormat = payload.response?.messageFormat || existing.response.messageFormat;
  const nextButtons =
    payload.response?.ctaButtons !== undefined
      ? payload.response.ctaButtons
      : existing.response.ctaButtons;

  const ctaCheck = validateCtaButtons(nextButtons, nextFormat, {
    requireDeliveryCompliance: true,
  });

  if (!ctaCheck.valid) {
    const err = new Error(ctaCheck.errors.join(' '));
    err.statusCode = 400;
    err.validationErrors = ctaCheck.errors;
    throw err;
  }

  const prevStatus = existing.status;

  if (payload.name !== undefined) existing.name = String(payload.name).trim();
  if (payload.description !== undefined) existing.description = String(payload.description).trim();
  if (payload.status !== undefined) existing.status = payload.status;
  if (payload.priority !== undefined) existing.priority = Number(payload.priority);

  if (payload.triggers) {
    existing.triggers = {
      ...existing.triggers.toObject(),
      ...payload.triggers,
      keywords:
        payload.triggers.keywords !== undefined
          ? sanitizeKeywords(payload.triggers.keywords)
          : existing.triggers.keywords,
      exclusionKeywords:
        payload.triggers.exclusionKeywords !== undefined
          ? sanitizeKeywords(payload.triggers.exclusionKeywords)
          : existing.triggers.exclusionKeywords,
    };
  }

  if (payload.response) {
    existing.response = {
      ...existing.response.toObject(),
      ...payload.response,
      messageFormat: nextFormat,
      ctaButtons: ctaCheck.normalizedButtons,
    };
  }

  if (payload.leadQualification) {
    existing.leadQualification = {
      ...existing.leadQualification.toObject(),
      ...payload.leadQualification,
    };
  }

  if (payload.settings) {
    existing.settings = {
      ...existing.settings.toObject(),
      ...payload.settings,
      startDate: payload.settings.startDate !== undefined
        ? (payload.settings.startDate ? new Date(payload.settings.startDate) : null)
        : existing.settings.startDate,
      endDate: payload.settings.endDate !== undefined
        ? (payload.settings.endDate ? new Date(payload.settings.endDate) : null)
        : existing.settings.endDate,
    };
  }

  existing.updatedBy = userId;
  await existing.save();

  if (prevStatus !== existing.status) {
    const notifType = existing.status === 'ACTIVE' ? 'automation_activated' : 'automation_paused';
    await emitInstagramNotification({
      organizationId,
      instagramAccountId: existing.instagramAccountId,
      type: notifType,
      title: `Automation ${existing.status === 'ACTIVE' ? 'Activated' : 'Paused'}: ${existing.name}`,
      message: `${existing.type} automation "${existing.name}" status changed to ${existing.status}.`,
      linkUrl: `/instagram/${existing.type.toLowerCase()}-automations`,
      preferredRecipientId: userId,
    });
  }

  return existing;
};

/**
 * Duplicate an existing Automation
 */
const duplicateAutomation = async ({ organizationId, ownerId, automationId, userId }) => {
  const source = await InstagramAutomation.findOne({ _id: automationId, organizationId }).lean();
  if (!source) {
    const err = new Error('Automation not found');
    err.statusCode = 404;
    throw err;
  }

  const copy = await InstagramAutomation.create({
    organizationId,
    ownerId: ownerId || source.ownerId,
    instagramAccountId: source.instagramAccountId,
    createdBy: userId,
    updatedBy: userId,
    name: `${source.name} (Copy)`.slice(0, 120),
    description: source.description,
    type: source.type,
    status: 'PAUSED',
    priority: source.priority,
    triggers: source.triggers,
    response: source.response,
    leadQualification: source.leadQualification,
    settings: source.settings,
  });

  return copy;
};

/**
 * Execute matching DM or Story Automation on an inbound message
 */
const processInboundMessageAutomation = async ({
  organizationId,
  account,
  conversation,
  inboundText,
  webhookEventId = null,
  isStoryReply = false,
  storyId = '',
}) => {
  if (!inboundText || !conversation) return { handled: false, reason: 'MISSING_CONTEXT' };
  if (conversation.isOptedOut) return { handled: false, reason: 'OPTED_OUT' };
  if (conversation.humanTakeover) return { handled: false, reason: 'HUMAN_TAKEOVER' };

  const normalizedLower = String(inboundText).trim().toLowerCase();
  if (['stop', 'unsubscribe', 'optout', 'opt out'].includes(normalizedLower)) {
    conversation.isOptedOut = true;
    await conversation.save();
    return { handled: false, reason: 'CUSTOMER_OPTED_OUT' };
  }

  // 1. Continue active Lead Qualification Q&A if in progress
  if (
    conversation.qualificationState?.activeAutomationId &&
    !conversation.qualificationState?.completed
  ) {
    const qualAutomation = await InstagramAutomation.findOne({
      _id: conversation.qualificationState.activeAutomationId,
      organizationId,
    });

    const questions = qualAutomation?.leadQualification?.questions || [];
    const currentIdx = conversation.qualificationState.currentStepIndex || 0;

    if (qualAutomation && currentIdx < questions.length) {
      const currentQ = questions[currentIdx];
      conversation.qualificationState.collectedAnswers.push({
        key: currentQ.key,
        question: currentQ.question,
        answer: inboundText,
        fieldMapping: currentQ.fieldMapping || 'notes',
      });
      conversation.qualificationState.currentStepIndex = currentIdx + 1;

      const nextIdx = currentIdx + 1;
      if (nextIdx < questions.length) {
        await conversation.save();
        const nextQ = questions[nextIdx];
        const sendRes = await sendInstagramMessage({
          organizationId,
          instagramAccountId: account._id,
          recipientId: conversation.participantId,
          conversation,
          messageFormat: 'text_with_links',
          text: nextQ.question,
        });

        await InstagramMessage.create({
          organizationId,
          instagramAccountId: account._id,
          conversationId: conversation._id,
          externalMessageId: sendRes.externalMessageId,
          direction: 'OUTBOUND',
          senderType: 'AUTOMATION',
          automationId: qualAutomation._id,
          messageType: 'TEXT',
          text: nextQ.question,
          deliveryStatus: 'SENT',
        });

        return { handled: true, qualificationStep: nextIdx };
      }

      // Qualification completed -> create/update CRM Lead
      conversation.qualificationState.completed = true;
      await conversation.save();

      let leadResult = null;
      if (qualAutomation.leadQualification.autoCreateLead) {
        leadResult = await createOrUpdateLeadFromInstagram({
          organizationId,
          ownerId: account.ownerId,
          instagramAccountId: account._id,
          conversation,
          automationId: qualAutomation._id,
          participantId: conversation.participantId,
          participantUsername: conversation.participantUsername,
          participantName: conversation.participantName,
          answers: conversation.qualificationState.collectedAnswers,
          explicitData: {
            assignedTo: qualAutomation.leadQualification.assignToEmployeeId || null,
          },
        });

        if (leadResult?.created) {
          qualAutomation.stats.leadsGeneratedCount += 1;
          await qualAutomation.save();
        }
      }

      const closingText = 'Thank you! We have received your requirements and our real estate advisor will contact you shortly.';
      const sendRes = await sendInstagramMessage({
        organizationId,
        instagramAccountId: account._id,
        recipientId: conversation.participantId,
        conversation,
        messageFormat: 'text_with_links',
        text: closingText,
      });

      await InstagramMessage.create({
        organizationId,
        instagramAccountId: account._id,
        conversationId: conversation._id,
        externalMessageId: sendRes.externalMessageId,
        direction: 'OUTBOUND',
        senderType: 'AUTOMATION',
        automationId: qualAutomation._id,
        messageType: 'TEXT',
        text: closingText,
        deliveryStatus: 'SENT',
      });

      return { handled: true, qualificationCompleted: true, leadId: leadResult?.lead?._id };
    }
  }

  // 2. Match DM or Story Automation
  const automationType = isStoryReply ? 'STORY' : 'DM';
  const candidates = await InstagramAutomation.find({
    organizationId,
    instagramAccountId: account._id,
    type: automationType,
    status: 'ACTIVE',
  }).sort({ priority: 1, createdAt: -1 });

  let matchedAutomation = null;
  let matchedKeyword = '';

  for (const candidate of candidates) {
    if (isStoryReply && candidate.triggers?.storyId && candidate.triggers.storyId !== 'ALL') {
      if (String(candidate.triggers.storyId) !== String(storyId)) continue;
    }
    const res = evaluateAutomationMatch(candidate, inboundText);
    if (res.matched) {
      matchedAutomation = candidate;
      matchedKeyword = res.matchedKeyword || '';
      break;
    }
  }

  if (!matchedAutomation) {
    return { handled: false, reason: 'NO_AUTOMATION_MATCHED' };
  }

  // Duplicate cooldown prevention
  if (matchedAutomation.settings?.preventDuplicate) {
    const cooldownMins = Number(matchedAutomation.settings.cooldownMinutes ?? 60);
    if (cooldownMins > 0) {
      const since = new Date(Date.now() - cooldownMins * 60 * 1000);
      const recentExec = await InstagramAutomationExecution.findOne({
        organizationId,
        automationId: matchedAutomation._id,
        customerInstagramId: conversation.participantId,
        messageStatus: 'SENT',
        executedAt: { $gte: since },
      }).lean();

      if (recentExec) {
        await InstagramAutomationExecution.create({
          organizationId,
          instagramAccountId: account._id,
          automationId: matchedAutomation._id,
          webhookEventId,
          conversationId: conversation._id,
          automationName: matchedAutomation.name,
          automationType,
          triggerEvent: isStoryReply ? 'story_reply' : 'dm_message',
          triggerText: inboundText,
          matchedKeyword,
          customerInstagramId: conversation.participantId,
          customerUsername: conversation.participantUsername,
          storyId,
          messageStatus: 'SKIPPED',
          errorDetails: `Skipped due to duplicate cooldown window (${cooldownMins}m).`,
        });
        return { handled: false, reason: 'COOLDOWN_DUPLICATE_SKIPPED' };
      }
    }
  }

  const execution = await InstagramAutomationExecution.create({
    organizationId,
    instagramAccountId: account._id,
    automationId: matchedAutomation._id,
    webhookEventId,
    conversationId: conversation._id,
    automationName: matchedAutomation.name,
    automationType,
    triggerEvent: isStoryReply ? 'story_reply' : 'dm_message',
    triggerText: inboundText,
    matchedKeyword,
    customerInstagramId: conversation.participantId,
    customerUsername: conversation.participantUsername,
    storyId,
    messageStatus: 'PENDING',
  });

  matchedAutomation.stats.triggeredCount += 1;

  try {
    const replyText = matchedAutomation.response.personalizationEnabled
      ? renderPersonalizedText(matchedAutomation.response.messageText, {
          name: conversation.participantName,
          username: conversation.participantUsername,
          accountUsername: account.username,
        })
      : matchedAutomation.response.messageText;

    const sendRes = await sendInstagramMessage({
      organizationId,
      instagramAccountId: account._id,
      recipientId: conversation.participantId,
      conversation,
      messageFormat: matchedAutomation.response.messageFormat,
      text: replyText,
      ctaButtons: matchedAutomation.response.ctaButtons,
    });

    await InstagramMessage.create({
      organizationId,
      instagramAccountId: account._id,
      conversationId: conversation._id,
      externalMessageId: sendRes.externalMessageId,
      direction: 'OUTBOUND',
      senderType: 'AUTOMATION',
      automationId: matchedAutomation._id,
      messageType: sendRes.messageType,
      text: replyText,
      ctaButtons: sendRes.deliveredButtons,
      deliveryStatus: 'SENT',
      sentAt: new Date(),
    });

    conversation.isAutomated = true;
    conversation.lastMessageText = replyText;
    conversation.lastMessageType = sendRes.messageType;
    conversation.lastMessageDirection = 'OUTBOUND';
    conversation.lastMessageAt = new Date();

    // Start qualification Q&A if enabled
    if (
      matchedAutomation.leadQualification?.enabled &&
      Array.isArray(matchedAutomation.leadQualification.questions) &&
      matchedAutomation.leadQualification.questions.length > 0
    ) {
      conversation.qualificationState = {
        activeAutomationId: matchedAutomation._id,
        currentStepIndex: 0,
        collectedAnswers: [],
        completed: false,
      };
      const firstQ = matchedAutomation.leadQualification.questions[0];
      const qSend = await sendInstagramMessage({
        organizationId,
        instagramAccountId: account._id,
        recipientId: conversation.participantId,
        conversation,
        messageFormat: 'text_with_links',
        text: firstQ.question,
      });
      await InstagramMessage.create({
        organizationId,
        instagramAccountId: account._id,
        conversationId: conversation._id,
        externalMessageId: qSend.externalMessageId,
        direction: 'OUTBOUND',
        senderType: 'AUTOMATION',
        automationId: matchedAutomation._id,
        messageType: 'TEXT',
        text: firstQ.question,
        deliveryStatus: 'SENT',
        sentAt: new Date(),
      });
    } else if (matchedAutomation.leadQualification?.autoCreateLead) {
      const leadRes = await createOrUpdateLeadFromInstagram({
        organizationId,
        ownerId: account.ownerId,
        instagramAccountId: account._id,
        conversation,
        automationId: matchedAutomation._id,
        participantId: conversation.participantId,
        participantUsername: conversation.participantUsername,
        participantName: conversation.participantName,
        answers: [{ key: 'inquiry', question: 'Initial Instagram Message', answer: inboundText, fieldMapping: 'notes' }],
        explicitData: {
          assignedTo: matchedAutomation.leadQualification.assignToEmployeeId || null,
        },
      });
      execution.leadId = leadRes.lead._id;
      execution.leadCreationStatus = leadRes.created ? 'CREATED' : 'LINKED_EXISTING';
      if (leadRes.created) {
        matchedAutomation.stats.leadsGeneratedCount += 1;
      }
    }

    await conversation.save();

    matchedAutomation.stats.sentCount += 1;
    matchedAutomation.stats.lastExecutedAt = new Date();
    await matchedAutomation.save();

    execution.messageStatus = 'SENT';
    await execution.save();

    await emitInstagramNotification({
      organizationId,
      instagramAccountId: account._id,
      type: 'message_sent',
      title: `Automated ${automationType} Reply Sent`,
      message: `Automation "${matchedAutomation.name}" replied to @${conversation.participantUsername || conversation.participantId}.`,
      linkUrl: `/instagram/inbox?conversationId=${conversation._id}`,
    });

    broadcastToOrganization(organizationId, 'instagram_message', {
      conversationId: conversation._id,
      direction: 'OUTBOUND',
      senderType: 'AUTOMATION',
      text: replyText,
    });

    return { handled: true, executionId: execution._id };
  } catch (err) {
    matchedAutomation.stats.failedCount += 1;
    await matchedAutomation.save();

    execution.messageStatus = 'FAILED';
    execution.errorDetails = err.message;
    await execution.save();

    await emitInstagramNotification({
      organizationId,
      instagramAccountId: account._id,
      type: 'message_failed',
      title: `Automation Delivery Failed: ${matchedAutomation.name}`,
      message: err.message,
      linkUrl: '/instagram/history',
    });

    return { handled: false, error: err.message };
  }
};

/**
 * Execute Comment-to-DM Automation (respecting Meta's 1 private reply per comment rule)
 */
const processInboundCommentAutomation = async ({
  organizationId,
  account,
  commentId,
  mediaId,
  commentText,
  commenterId,
  commenterUsername = '',
  webhookEventId = null,
}) => {
  if (!commentId || !mediaId || !commentText) {
    return { handled: false, reason: 'INVALID_COMMENT_PAYLOAD' };
  }

  // Ignore comments authored by the business account itself
  if (commenterId && String(commenterId) === String(account.instagramUserId)) {
    return { handled: false, reason: 'SELF_COMMENT_IGNORED' };
  }

  // Enforce Meta's single private reply per comment restriction
  const alreadyReplied = await InstagramAutomationExecution.findOne({
    organizationId,
    commentId: String(commentId),
    automationType: 'COMMENT',
    messageStatus: 'SENT',
  }).lean();

  if (alreadyReplied) {
    return { handled: false, reason: 'COMMENT_ALREADY_REPLIED' };
  }

  // Prioritize specific mediaId automations over 'ALL' automations
  const candidates = await InstagramAutomation.find({
    organizationId,
    instagramAccountId: account._id,
    type: 'COMMENT',
    status: 'ACTIVE',
    'triggers.mediaId': { $in: [String(mediaId), 'ALL'] },
  }).sort({ priority: 1, createdAt: -1 });

  candidates.sort((a, b) => {
    const aSpecific = a.triggers?.mediaId === String(mediaId) ? 0 : 1;
    const bSpecific = b.triggers?.mediaId === String(mediaId) ? 0 : 1;
    if (aSpecific !== bSpecific) return aSpecific - bSpecific;
    return (a.priority || 10) - (b.priority || 10);
  });

  let matchedAutomation = null;
  let matchedKeyword = '';
  for (const candidate of candidates) {
    const res = evaluateAutomationMatch(candidate, commentText);
    if (res.matched) {
      matchedAutomation = candidate;
      matchedKeyword = res.matchedKeyword || '';
      break;
    }
  }

  if (!matchedAutomation) {
    return { handled: false, reason: 'NO_COMMENT_AUTOMATION_MATCHED' };
  }

  const execution = await InstagramAutomationExecution.create({
    organizationId,
    instagramAccountId: account._id,
    automationId: matchedAutomation._id,
    webhookEventId,
    automationName: matchedAutomation.name,
    automationType: 'COMMENT',
    triggerEvent: 'media_comment',
    triggerText: commentText,
    matchedKeyword,
    customerInstagramId: String(commenterId || ''),
    customerUsername: commenterUsername,
    mediaId: String(mediaId),
    commentId: String(commentId),
    messageStatus: 'PENDING',
    publicReplyStatus: matchedAutomation.response.publicReplyEnabled ? 'SKIPPED' : 'NOT_APPLICABLE',
  });

  matchedAutomation.stats.triggeredCount += 1;

  try {
    const privateReplyText = matchedAutomation.response.personalizationEnabled
      ? renderPersonalizedText(matchedAutomation.response.messageText, {
          username: commenterUsername,
          accountUsername: account.username,
        })
      : matchedAutomation.response.messageText;

    const sendRes = await sendInstagramMessage({
      organizationId,
      instagramAccountId: account._id,
      commentId: String(commentId),
      messageFormat: matchedAutomation.response.messageFormat,
      text: privateReplyText,
      ctaButtons: matchedAutomation.response.ctaButtons,
      respectWindow: false,
    });

    execution.messageStatus = 'SENT';

    // Link or create conversation record for the commenter if participant ID exists
    let conversation = null;
    const participantId = sendRes.recipientId || commenterId;
    if (participantId) {
      conversation = await InstagramConversation.findOne({
        organizationId,
        instagramAccountId: account._id,
        participantId: String(participantId),
      });
      if (!conversation) {
        conversation = await InstagramConversation.create({
          organizationId,
          ownerId: account.ownerId,
          instagramAccountId: account._id,
          participantId: String(participantId),
          participantUsername: commenterUsername,
          participantName: commenterUsername ? `@${commenterUsername}` : '',
          isAutomated: true,
          lastMessageText: privateReplyText,
          lastMessageType: 'PRIVATE_REPLY',
          lastMessageDirection: 'OUTBOUND',
          lastMessageAt: new Date(),
        });
      } else {
        conversation.lastMessageText = privateReplyText;
        conversation.lastMessageType = 'PRIVATE_REPLY';
        conversation.lastMessageDirection = 'OUTBOUND';
        conversation.lastMessageAt = new Date();
        await conversation.save();
      }

      execution.conversationId = conversation._id;

      await InstagramMessage.create({
        organizationId,
        instagramAccountId: account._id,
        conversationId: conversation._id,
        externalMessageId: sendRes.externalMessageId,
        direction: 'OUTBOUND',
        senderType: 'AUTOMATION',
        automationId: matchedAutomation._id,
        messageType: 'PRIVATE_REPLY',
        text: privateReplyText,
        ctaButtons: sendRes.deliveredButtons,
        replyToCommentId: String(commentId),
        replyToMediaId: String(mediaId),
        deliveryStatus: 'SENT',
        sentAt: new Date(),
      });
    }

    // Optional Public Comment Reply
    if (
      matchedAutomation.response.publicReplyEnabled &&
      matchedAutomation.response.publicReplyText
    ) {
      try {
        const publicText = renderPersonalizedText(matchedAutomation.response.publicReplyText, {
          username: commenterUsername,
          accountUsername: account.username,
        });
        await sendPublicCommentReply({
          organizationId,
          instagramAccountId: account._id,
          commentId: String(commentId),
          message: publicText,
        });
        execution.publicReplyStatus = 'SENT';
      } catch (pubErr) {
        execution.publicReplyStatus = 'FAILED';
        execution.errorDetails = `Private reply sent; public reply failed: ${pubErr.message}`;
      }
    }

    if (matchedAutomation.leadQualification?.autoCreateLead && participantId) {
      const leadRes = await createOrUpdateLeadFromInstagram({
        organizationId,
        ownerId: account.ownerId,
        instagramAccountId: account._id,
        conversation,
        automationId: matchedAutomation._id,
        mediaId: String(mediaId),
        participantId: String(participantId),
        participantUsername: commenterUsername,
        answers: [
          {
            key: 'comment_inquiry',
            question: `Comment on Media ${mediaId}`,
            answer: commentText,
            fieldMapping: 'notes',
          },
        ],
        explicitData: {
          assignedTo: matchedAutomation.leadQualification.assignToEmployeeId || null,
        },
      });
      execution.leadId = leadRes.lead._id;
      execution.leadCreationStatus = leadRes.created ? 'CREATED' : 'LINKED_EXISTING';
      if (leadRes.created) {
        matchedAutomation.stats.leadsGeneratedCount += 1;
      }
    }

    matchedAutomation.stats.sentCount += 1;
    matchedAutomation.stats.lastExecutedAt = new Date();
    await matchedAutomation.save();
    await execution.save();

    await emitInstagramNotification({
      organizationId,
      instagramAccountId: account._id,
      type: 'comment_automation_triggered',
      title: `Comment Automation Triggered: ${matchedAutomation.name}`,
      message: `Private DM sent to @${commenterUsername || commenterId || 'commenter'} for comment "${commentText.slice(0, 60)}".`,
      linkUrl: '/instagram/history',
    });

    return { handled: true, executionId: execution._id };
  } catch (err) {
    matchedAutomation.stats.failedCount += 1;
    await matchedAutomation.save();

    execution.messageStatus = 'FAILED';
    execution.errorDetails = err.message;
    await execution.save();

    await emitInstagramNotification({
      organizationId,
      instagramAccountId: account._id,
      type: 'message_failed',
      title: `Comment Private Reply Failed: ${matchedAutomation.name}`,
      message: err.message,
      linkUrl: '/instagram/history',
    });

    return { handled: false, error: err.message };
  }
};

module.exports = {
  createAutomation,
  updateAutomation,
  duplicateAutomation,
  processInboundMessageAutomation,
  processInboundCommentAutomation,
};

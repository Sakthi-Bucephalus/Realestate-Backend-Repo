const Lead = require('../../models/Lead');
const User = require('../../models/User');
const InstagramSettings = require('../../models/InstagramSettings');
const InstagramConversation = require('../../models/InstagramConversation');
const { ROLES } = require('../../constants/roles');
const { PROPERTY_TYPES } = require('../../constants/statuses');
const { generateLeadCode } = require('../metaSyncService');
const { resolveOwnerIdForOrg } = require('../../utils/ownerContext');
const { emitInstagramNotification } = require('./instagramNotificationService');
const { broadcastToOrganization } = require('../realtimeService');

const extractPhone = (text = '') => {
  const match = String(text).match(/(?:\+?\d[\d\s\-()]{7,15}\d)/);
  return match ? match[0].trim() : '';
};

const extractEmail = (text = '') => {
  const match = String(text).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return match ? match[0].toLowerCase() : '';
};

const extractBudgetNumber = (text = '') => {
  const clean = String(text).toLowerCase().trim();
  const numMatch = clean.match(/(\d+(?:\.\d+)?)/);
  if (!numMatch) return 0;
  let num = parseFloat(numMatch[1]);
  if (clean.includes('cr') || clean.includes('crore')) num *= 10000000;
  else if (clean.includes('lakh') || clean.includes('lac') || clean.includes('l')) num *= 100000;
  else if (clean.includes('k')) num *= 1000;
  return Math.round(num);
};

const inferPropertyType = (text = '') => {
  const lower = String(text).toLowerCase();
  if (lower.includes('villa') || lower.includes('house')) return PROPERTY_TYPES.VILLA_HOUSE;
  if (lower.includes('apartment') || lower.includes('flat')) return PROPERTY_TYPES.APARTMENT;
  if (lower.includes('commercial') || lower.includes('office') || lower.includes('shop')) return PROPERTY_TYPES.COMMERCIAL;
  if (lower.includes('land') || lower.includes('agri')) return PROPERTY_TYPES.LAND;
  return PROPERTY_TYPES.RESIDENTIAL_PLOT;
};

/**
 * Determine next assignee based on InstagramSettings & existing LevoraLead active sales users
 */
const resolveLeadAssignee = async (organizationId, preferredAssigneeId = null, ownerId = null) => {
  if (preferredAssigneeId) {
    const validUser = await User.findOne({
      _id: preferredAssigneeId,
      organizationId,
      isActive: true,
    })
      .select('_id')
      .lean();
    if (validUser) return validUser._id;
  }

  const settings = await InstagramSettings.findOne({ organizationId });
  const mode = settings?.teamSettings?.assignmentMode || 'ROUND_ROBIN';

  if (mode === 'SPECIFIC_USER' && settings?.teamSettings?.defaultAssigneeId) {
    const specific = await User.findOne({
      _id: settings.teamSettings.defaultAssigneeId,
      organizationId,
      isActive: true,
    })
      .select('_id')
      .lean();
    if (specific) return specific._id;
  }

  if (mode === 'ROUND_ROBIN') {
    const candidates = await User.find({
      organizationId,
      isActive: true,
      role: { $in: [ROLES.EMPLOYEE, ROLES.SALES_MANAGER, ROLES.MEDIATOR] },
    })
      .sort({ createdAt: 1 })
      .select('_id')
      .lean();

    if (candidates.length > 0) {
      const cursor = settings?.teamSettings?.roundRobinCursor || 0;
      const chosen = candidates[cursor % candidates.length]._id;
      if (settings) {
        settings.teamSettings.roundRobinCursor = (cursor + 1) % candidates.length;
        await settings.save().catch(() => {});
      }
      return chosen;
    }
  }

  const fallbackOwner = ownerId || (await resolveOwnerIdForOrg(organizationId));
  return fallbackOwner;
};

/**
 * Create or update a CRM Lead from an Instagram conversation/automation interaction.
 * Strictly reuses LevoraLead's existing Lead model and prevents duplicates.
 */
const createOrUpdateLeadFromInstagram = async ({
  organizationId,
  ownerId = null,
  instagramAccountId,
  conversation = null,
  automationId = null,
  mediaId = '',
  participantId = '',
  participantUsername = '',
  participantName = '',
  answers = [],
  explicitData = {},
  performedBy = null,
}) => {
  const resolvedOwnerId = ownerId || (await resolveOwnerIdForOrg(organizationId));

  // Combine extracted info from answers + explicitData
  let phone = explicitData.phone || '';
  let email = explicitData.email || '';
  let preferredLocation = explicitData.preferredLocation || '';
  let budgetMax = Number(explicitData.budgetMax || 0);
  let preferredPropertyType = explicitData.preferredPropertyType || PROPERTY_TYPES.RESIDENTIAL_PLOT;
  const noteLines = [];
  const formAnswers = [];

  for (const ans of answers || []) {
    const answerText = String(ans.answer || ans.value || '').trim();
    if (!answerText) continue;
    formAnswers.push({
      fieldName: ans.key || 'question',
      label: ans.question || ans.label || ans.key || 'Instagram Question',
      value: answerText,
    });
    noteLines.push(`${ans.question || ans.key}: ${answerText}`);

    if (!phone && (ans.fieldMapping === 'phone' || extractPhone(answerText))) {
      phone = extractPhone(answerText) || answerText;
    }
    if (!email && (ans.fieldMapping === 'email' || extractEmail(answerText))) {
      email = extractEmail(answerText) || '';
    }
    if (ans.fieldMapping === 'preferredLocation' && !preferredLocation) {
      preferredLocation = answerText;
    }
    if (ans.fieldMapping === 'budgetMax' && !budgetMax) {
      budgetMax = extractBudgetNumber(answerText);
    }
    if (ans.fieldMapping === 'preferredPropertyType') {
      preferredPropertyType = inferPropertyType(answerText);
    }
  }

  if (explicitData.notes) {
    noteLines.push(explicitData.notes);
  }

  // Deduplication check within organization
  let existingLead = null;
  if (conversation?.leadId) {
    existingLead = await Lead.findOne({ _id: conversation.leadId, organizationId });
  }
  if (!existingLead && conversation?._id) {
    existingLead = await Lead.findOne({ organizationId, instagramConversationId: conversation._id });
  }
  if (!existingLead && participantId) {
    existingLead = await Lead.findOne({ organizationId, instagramUserId: String(participantId) });
  }
  if (!existingLead && phone && phone !== 'N/A') {
    existingLead = await Lead.findOne({ organizationId, phone: phone.trim() });
  }
  if (!existingLead && email) {
    existingLead = await Lead.findOne({ organizationId, email: email.trim().toLowerCase() });
  }

  if (existingLead) {
    let updated = false;
    if (!existingLead.instagramConversationId && conversation?._id) {
      existingLead.instagramConversationId = conversation._id;
      updated = true;
    }
    if (!existingLead.instagramAccountId && instagramAccountId) {
      existingLead.instagramAccountId = instagramAccountId;
      updated = true;
    }
    if (!existingLead.instagramUserId && participantId) {
      existingLead.instagramUserId = String(participantId);
      updated = true;
    }
    if (!existingLead.instagramUsername && participantUsername) {
      existingLead.instagramUsername = participantUsername;
      updated = true;
    }
    if (preferredLocation && !existingLead.preferredLocation) {
      existingLead.preferredLocation = preferredLocation;
      updated = true;
    }
    if (budgetMax > 0 && !existingLead.budgetMax) {
      existingLead.budgetMax = budgetMax;
      existingLead.budgetMin = Math.round(budgetMax * 0.8);
      updated = true;
    }
    if (formAnswers.length > 0) {
      existingLead.formAnswers = [...(existingLead.formAnswers || []), ...formAnswers];
      updated = true;
    }
    if (noteLines.length > 0) {
      const addedNotes = noteLines.join('\n');
      existingLead.notes = existingLead.notes
        ? `${existingLead.notes}\n\n[Instagram Update]\n${addedNotes}`
        : addedNotes;
      updated = true;
    }

    if (updated) {
      existingLead.history.push({
        action: 'Updated from Instagram Interaction',
        note: `Synced Instagram interaction for @${participantUsername || participantId}`,
        performedBy: performedBy || resolvedOwnerId,
        newStatus: existingLead.status,
      });
      await existingLead.save();
    }

    if (conversation && !conversation.leadId) {
      conversation.leadId = existingLead._id;
      if (!conversation.assignedTo && existingLead.assignedTo) {
        conversation.assignedTo = existingLead.assignedTo;
      }
      await conversation.save();
    }

    return { lead: existingLead, created: false };
  }

  // Create new CRM Lead
  const assignedTo = await resolveLeadAssignee(
    organizationId,
    explicitData.assignedTo || conversation?.assignedTo || null,
    resolvedOwnerId
  );

  const leadCode = await generateLeadCode(organizationId);
  const displayName =
    explicitData.name ||
    participantName ||
    (participantUsername ? `@${participantUsername}` : `Instagram Prospect ${String(participantId).slice(-4)}`);

  const lead = await Lead.create({
    organizationId,
    ownerId: resolvedOwnerId,
    leadCode,
    name: String(displayName).slice(0, 120),
    phone: phone || `IG-${String(participantId || Date.now()).slice(-10)}`,
    email: email || '',
    preferredPropertyType,
    preferredLocation,
    budgetMin: budgetMax > 0 ? Math.round(budgetMax * 0.8) : 0,
    budgetMax: budgetMax > 0 ? budgetMax : 0,
    source: 'Instagram',
    priority: explicitData.priority || 'High',
    status: 'New',
    assignedTo,
    notes: noteLines.join('\n'),
    metaPlatform: 'ig',
    instagramAccountId,
    instagramConversationId: conversation?._id || null,
    instagramAutomationId: automationId || null,
    instagramMediaId: mediaId || '',
    instagramUserId: String(participantId || ''),
    instagramUsername: participantUsername || '',
    formAnswers,
    isNewLead: true,
    syncSource: 'INSTAGRAM_AUTOMATION',
    syncStatus: 'SUCCESS',
    history: [
      {
        action: 'Lead Created from Instagram Automation',
        note: `Captured from Instagram (@${participantUsername || participantId})`,
        performedBy: performedBy || resolvedOwnerId,
        newStatus: 'New',
      },
    ],
  });

  if (conversation) {
    conversation.leadId = lead._id;
    if (!conversation.assignedTo && assignedTo) {
      conversation.assignedTo = assignedTo;
    }
    await conversation.save();
  }

  await emitInstagramNotification({
    organizationId,
    instagramAccountId,
    type: 'new_lead_generated',
    title: `New Instagram Lead: ${lead.name}`,
    message: `Lead ${lead.leadCode} generated from Instagram interaction (@${participantUsername || participantId}).`,
    linkUrl: conversation ? `/instagram/inbox?conversationId=${conversation._id}` : `/leads?id=${lead._id}`,
    metadata: { leadId: lead._id, conversationId: conversation?._id, automationId },
    preferredRecipientId: assignedTo,
    mirrorToCrmBell: true,
  });

  broadcastToOrganization(organizationId, 'new_lead', {
    lead: {
      _id: lead._id,
      leadCode: lead.leadCode,
      name: lead.name,
      phone: lead.phone,
      email: lead.email,
      status: lead.status,
      priority: lead.priority,
      source: lead.source,
      instagramUsername: lead.instagramUsername,
      isNewLead: lead.isNewLead,
      createdAt: lead.createdAt,
    },
    message: `New Instagram Lead: ${lead.name}`,
  });

  return { lead, created: true };
};

module.exports = {
  createOrUpdateLeadFromInstagram,
  resolveLeadAssignee,
  extractPhone,
  extractEmail,
  extractBudgetNumber,
  inferPropertyType,
};

const { resolveOwnerContext } = require('../../utils/ownerContext');
const inboxService = require('../../services/instagram/instagramInboxService');

const listConversations = async (req, res, next) => {
  try {
    const result = await inboxService.listConversations({
      organizationId: req.organizationId,
      user: req.user,
      queryParams: req.query,
    });
    return res.json({ success: true, data: result.conversations, pagination: result.pagination });
  } catch (err) {
    next(err);
  }
};

const getConversationThread = async (req, res, next) => {
  try {
    const result = await inboxService.getConversationThread({
      organizationId: req.organizationId,
      conversationId: req.params.id,
      before: req.query.before || null,
      limit: req.query.limit || 30,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

const sendReply = async (req, res, next) => {
  try {
    const { text = '', messageFormat = 'text_with_links', ctaButtons = [], attachment = null } = req.body || {};
    const msg = await inboxService.sendEmployeeReply({
      organizationId: req.organizationId,
      conversationId: req.params.id,
      user: req.user,
      text,
      messageFormat,
      ctaButtons,
      attachment,
    });
    return res.status(201).json({
      success: true,
      message: 'Reply sent via Instagram',
      data: msg,
    });
  } catch (err) {
    next(err);
  }
};

const updateConversationAction = async (req, res, next) => {
  try {
    const { action, ...payload } = req.body || {};
    const updated = await inboxService.updateConversationState({
      organizationId: req.organizationId,
      conversationId: req.params.id,
      user: req.user,
      action,
      payload,
    });
    return res.json({
      success: true,
      message: 'Conversation updated',
      data: updated,
    });
  } catch (err) {
    next(err);
  }
};

const createOrLinkLead = async (req, res, next) => {
  try {
    const { organizationId, ownerId } = await resolveOwnerContext(req.user);
    const result = await inboxService.linkOrCreateLead({
      organizationId,
      ownerId,
      conversationId: req.params.id,
      user: req.user,
      payload: req.body || {},
    });
    return res.status(result.created ? 201 : 200).json({
      success: true,
      message: result.created ? 'CRM Lead created and linked!' : 'Existing CRM Lead linked!',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listConversations,
  getConversationThread,
  sendReply,
  updateConversationAction,
  createOrLinkLead,
};

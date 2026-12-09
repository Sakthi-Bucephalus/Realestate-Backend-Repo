const InstagramAutomation = require('../../models/InstagramAutomation');
const { resolveOwnerContext } = require('../../utils/ownerContext');
const automationService = require('../../services/instagram/instagramAutomationService');
const { emitInstagramNotification } = require('../../services/instagram/instagramNotificationService');

const listAutomations = async (req, res, next) => {
  try {
    const {
      type = '',
      accountId = '',
      status = '',
      search = '',
      page = 1,
      limit = 25,
    } = req.query;

    const query = { organizationId: req.organizationId };
    if (type) query.type = type;
    if (accountId) query.instagramAccountId = accountId;
    if (status) query.status = status;
    if (search) {
      const regex = new RegExp(search, 'i');
      query.$or = [
        { name: regex },
        { description: regex },
        { 'triggers.keywords': regex },
        { 'response.messageText': regex },
      ];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      InstagramAutomation.find(query)
        .populate('instagramAccountId', 'username name profilePictureUrl status')
        .populate('createdBy', 'firstName lastName')
        .sort({ priority: 1, createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      InstagramAutomation.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: items,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    next(err);
  }
};

const getAutomationById = async (req, res, next) => {
  try {
    const automation = await InstagramAutomation.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    })
      .populate('instagramAccountId', 'username name profilePictureUrl status')
      .lean();

    if (!automation) {
      return res.status(404).json({ success: false, message: 'Automation not found' });
    }
    return res.json({ success: true, data: automation });
  } catch (err) {
    next(err);
  }
};

const createAutomation = async (req, res, next) => {
  try {
    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    const created = await automationService.createAutomation({
      organizationId,
      ownerId,
      userId,
      payload: req.body,
    });
    return res.status(201).json({
      success: true,
      message: 'Instagram automation created successfully',
      data: created,
    });
  } catch (err) {
    next(err);
  }
};

const updateAutomation = async (req, res, next) => {
  try {
    const updated = await automationService.updateAutomation({
      organizationId: req.organizationId,
      automationId: req.params.id,
      userId: req.user._id,
      payload: req.body,
    });
    return res.json({
      success: true,
      message: 'Instagram automation updated successfully',
      data: updated,
    });
  } catch (err) {
    next(err);
  }
};

const toggleAutomationStatus = async (req, res, next) => {
  try {
    const existing = await InstagramAutomation.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Automation not found' });
    }
    const nextStatus =
      req.body?.status && ['ACTIVE', 'PAUSED', 'DRAFT'].includes(req.body.status)
        ? req.body.status
        : existing.status === 'ACTIVE'
          ? 'PAUSED'
          : 'ACTIVE';

    existing.status = nextStatus;
    existing.updatedBy = req.user._id;
    await existing.save();

    await emitInstagramNotification({
      organizationId: req.organizationId,
      instagramAccountId: existing.instagramAccountId,
      type: nextStatus === 'ACTIVE' ? 'automation_activated' : 'automation_paused',
      title: `Automation ${nextStatus === 'ACTIVE' ? 'Activated' : 'Paused'}: ${existing.name}`,
      message: `${existing.type} automation "${existing.name}" is now ${nextStatus}.`,
      linkUrl: `/instagram/${existing.type.toLowerCase()}-automations`,
      preferredRecipientId: req.user._id,
    });

    return res.json({
      success: true,
      message: `Automation ${nextStatus === 'ACTIVE' ? 'activated' : 'paused'}`,
      data: existing,
    });
  } catch (err) {
    next(err);
  }
};

const duplicateAutomation = async (req, res, next) => {
  try {
    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    const copy = await automationService.duplicateAutomation({
      organizationId,
      ownerId,
      automationId: req.params.id,
      userId,
    });
    return res.status(201).json({
      success: true,
      message: 'Automation duplicated successfully',
      data: copy,
    });
  } catch (err) {
    next(err);
  }
};

const deleteAutomation = async (req, res, next) => {
  try {
    const deleted = await InstagramAutomation.findOneAndDelete({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Automation not found' });
    }
    return res.json({ success: true, message: 'Automation deleted successfully' });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listAutomations,
  getAutomationById,
  createAutomation,
  updateAutomation,
  toggleAutomationStatus,
  duplicateAutomation,
  deleteAutomation,
};

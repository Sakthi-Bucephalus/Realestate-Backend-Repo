const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');

const getAuditLogs = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 20,
      action = '',
      organizationId = '',
      search = '',
    } = req.query;

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = Math.min(parseInt(limit, 10) || 20, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (action) query.action = action;
    if (organizationId) query.targetOrganizationId = organizationId;

    if (search) {
      query.$or = [
        { superAdminName: new RegExp(search, 'i') },
        { action: new RegExp(search, 'i') },
        { entityType: new RegExp(search, 'i') },
      ];
    }

    const total = await SuperAdminAuditLog.countDocuments(query);
    const logs = await SuperAdminAuditLog.find(query)
      .populate('superAdminId', 'fullName email role')
      .populate('targetOrganizationId', 'name email phone')
      .populate('targetUserId', 'firstName lastName email role')
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    return res.json({
      success: true,
      data: logs,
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

const getOwnerAuditTimeline = async (req, res, next) => {
  try {
    const orgId = req.params.ownerId;
    const logs = await SuperAdminAuditLog.find({ targetOrganizationId: orgId })
      .populate('superAdminId', 'fullName email')
      .sort({ timestamp: -1 })
      .limit(50)
      .lean();

    return res.json({
      success: true,
      data: logs,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getAuditLogs,
  getOwnerAuditTimeline,
};

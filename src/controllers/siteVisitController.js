const SiteVisit = require('../models/SiteVisit');
const SiteVisitAuditLog = require('../models/SiteVisitAuditLog');
const Lead = require('../models/Lead');
const Customer = require('../models/Customer');
const Property = require('../models/Property');
const User = require('../models/User');
const {
  SITE_VISIT_STATUSES,
  GPS_VERIFICATION_STATUSES,
  SITE_VISIT_OUTCOMES,
  AUDIT_ACTIONS,
} = require('../constants/statuses');
const { ROLES, isManagingDirectorRole } = require('../constants/roles');
const { logAudit } = require('../services/auditService');
const { broadcastToOrganization } = require('../services/realtimeService');
const {
  validateCoordinates,
  evaluateGpsVerification,
} = require('../utils/geo');
const {
  buildSiteVisitScopeQuery,
  canAccessSiteVisit,
  isMonitoringRole,
} = require('../utils/dataScope');
const {
  notifyVisitAssigned,
  notifyVisitRescheduled,
  notifyVisitCompleted,
  notifyVisitCancelled,
} = require('../services/siteVisitNotificationService');

const getActorName = (user) =>
  `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'User';

// Collision-proof visit code generator
const generateVisitCode = async (organizationId) => {
  const year = new Date().getFullYear();
  const prefix = `EF-VIS-${year}-`;
  const latest = await SiteVisit.findOne({
    organizationId,
    visitCode: new RegExp(`^${prefix}\\d+$`),
  })
    .sort({ visitCode: -1 })
    .select('visitCode')
    .lean();

  let nextSeq = 1;
  if (latest?.visitCode) {
    const parts = latest.visitCode.split('-');
    const seq = parseInt(parts[parts.length - 1], 10);
    if (!Number.isNaN(seq)) nextSeq = seq + 1;
  }

  let candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  while (await SiteVisit.exists({ organizationId, visitCode: candidate })) {
    nextSeq += 1;
    candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  }
  return candidate;
};

const recordVisitAudit = async ({
  visit,
  actor,
  eventType,
  oldValue = null,
  newValue = null,
  reason = '',
  req = null,
}) => {
  const serverTimestamp = new Date();
  const actorName = actor ? getActorName(actor) : 'System';

  visit.activityHistory.push({
    eventType,
    oldValue,
    newValue,
    reason,
    actorId: actor?._id || null,
    actorName,
    serverTimestamp,
  });

  await SiteVisitAuditLog.create({
    siteVisitId: visit._id,
    organizationId: visit.organizationId,
    actorId: actor?._id || null,
    actorName,
    eventType,
    oldValue,
    newValue,
    reason,
    serverTimestamp,
  });

  if (actor) {
    await logAudit({
      organizationId: visit.organizationId,
      action: eventType,
      performedBy: actor._id,
      performedByName: actorName,
      entityType: 'SiteVisit',
      entityId: visit._id,
      details: { visitCode: visit.visitCode, oldValue, newValue, reason },
      req,
    });
  }
};

// 1. Get site visits (Table / Calendar / Filtered & Scoped)
const getSiteVisits = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 20,
      search = '',
      status = '',
      gpsStatus = '',
      propertyId = '',
      assignedTo = '',
      zone = '',
      team = '',
      businessUnit = '',
      startDate = '',
      endDate = '',
      calendar = 'false',
      sortBy = 'scheduledTime',
      sortOrder = 'desc',
    } = req.query;

    const query = buildSiteVisitScopeQuery(req.user, {});

    if (status) query.$and = [...(query.$and || []), { status }];
    if (propertyId) query.$and = [...(query.$and || []), { propertyId }];
    if (zone) query.$and = [...(query.$and || []), { zone: new RegExp(`^${zone}$`, 'i') }];
    if (team) query.$and = [...(query.$and || []), { team: new RegExp(`^${team}$`, 'i') }];
    if (businessUnit) query.$and = [...(query.$and || []), { businessUnit: new RegExp(`^${businessUnit}$`, 'i') }];

    if (assignedTo && isMonitoringRole(req.user)) {
      query.$and = [...(query.$and || []), { assignedTo }];
    }

    if (gpsStatus) {
      if (gpsStatus === 'Pending') {
        query['checkIn.serverTimestamp'] = null;
      } else {
        query['checkIn.verificationStatus'] = gpsStatus;
      }
    }

    if (search) {
      const regex = new RegExp(search.trim(), 'i');
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { visitCode: regex },
            { visitorName: regex },
            { visitorPhone: regex },
            { purpose: regex },
          ],
        },
      ];
    }

    if (startDate || endDate) {
      query.scheduledTime = {};
      if (startDate) query.scheduledTime.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.scheduledTime.$lte = end;
      }
    }

    if (calendar === 'true') {
      const visits = await SiteVisit.find(query)
        .populate('propertyId', 'title unitNumber projectName location propertyType pricing')
        .populate('assignedTo', 'firstName lastName email phone role zone team avatar')
        .populate('leadId', 'name phone email leadCode status')
        .populate('customerId', 'name phone email customerCode')
        .sort({ scheduledTime: 1 })
        .lean();

      return res.json({ success: true, data: visits });
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const allowedSortFields = ['scheduledTime', 'createdAt', 'status', 'visitCode'];
    const sortField = allowedSortFields.includes(sortBy) ? sortBy : 'scheduledTime';
    const sortDir = sortOrder === 'asc' ? 1 : -1;

    const [visits, total] = await Promise.all([
      SiteVisit.find(query)
        .populate('propertyId', 'title unitNumber projectName location propertyType pricing')
        .populate('assignedTo', 'firstName lastName email phone role department zone team avatar')
        .populate('leadId', 'name phone email leadCode status')
        .populate('customerId', 'name phone email customerCode')
        .populate('createdBy', 'firstName lastName role')
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      SiteVisit.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: visits,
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

// 2. Get Single Site Visit Details + Audit History
const getSiteVisitById = async (req, res, next) => {
  try {
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    })
      .populate('propertyId', 'title unitNumber projectName location propertyType pricing')
      .populate('assignedTo', 'firstName lastName email phone role department zone team avatar')
      .populate('createdBy', 'firstName lastName role')
      .populate('leadId', 'name phone email leadCode status preferredLocation')
      .populate('customerId', 'name phone email customerCode address')
      .lean();

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }

    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: You do not have access to this site visit record.',
      });
    }

    const auditLogs = await SiteVisitAuditLog.find({
      siteVisitId: visit._id,
      organizationId: req.organizationId,
    })
      .sort({ serverTimestamp: -1 })
      .limit(50)
      .lean();

    return res.json({
      success: true,
      data: {
        ...visit,
        auditLogs,
      },
    });
  } catch (err) {
    next(err);
  }
};

// 3. Schedule Site Visit (auto-populates customer/lead & property info without duplicates)
const createSiteVisit = async (req, res, next) => {
  try {
    const {
      leadId,
      customerId,
      visitorName,
      visitorPhone,
      propertyId,
      assignedTo,
      scheduledTime,
      purpose,
      instructions,
      meetingPoint,
      transportRequired,
    } = req.body;

    if (!propertyId || !scheduledTime || (!visitorName && !leadId && !customerId)) {
      return res.status(400).json({
        success: false,
        message: 'Property, scheduled time, and visitor/lead/customer information are required.',
      });
    }

    const property = await Property.findOne({
      _id: propertyId,
      organizationId: req.organizationId,
    });
    if (!property) {
      return res.status(404).json({ success: false, message: 'Selected property not found in your organization.' });
    }

    let resolvedName = visitorName ? String(visitorName).trim() : '';
    let resolvedPhone = visitorPhone ? String(visitorPhone).trim() : '';
    let resolvedLead = null;
    let resolvedCustomer = null;

    if (leadId) {
      resolvedLead = await Lead.findOne({ _id: leadId, organizationId: req.organizationId });
      if (!resolvedLead) {
        return res.status(404).json({ success: false, message: 'Selected lead not found in your organization.' });
      }
      resolvedName = resolvedName || resolvedLead.name;
      resolvedPhone = resolvedPhone || resolvedLead.phone;
    }

    if (customerId) {
      resolvedCustomer = await Customer.findOne({ _id: customerId, organizationId: req.organizationId });
      if (!resolvedCustomer) {
        return res.status(404).json({ success: false, message: 'Selected customer not found in your organization.' });
      }
      resolvedName = resolvedName || resolvedCustomer.name;
      resolvedPhone = resolvedPhone || resolvedCustomer.phone;
    }

    if (!resolvedName || !resolvedPhone) {
      return res.status(400).json({
        success: false,
        message: 'Visitor name and phone number are required.',
      });
    }

    // Resolve assigned employee within organization
    let targetAssigneeId = req.user._id;
    if (assignedTo && String(assignedTo) !== String(req.user._id)) {
      if (!isMonitoringRole(req.user) && !req.user.customPermissions?.includes('site_visits.assign')) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Only authorized managers can assign site visits to other employees.',
        });
      }
      targetAssigneeId = assignedTo;
    }

    const assignee = await User.findOne({
      _id: targetAssigneeId,
      organizationId: req.organizationId,
      isActive: true,
    }).select('firstName lastName zone team department');

    if (!assignee) {
      return res.status(404).json({ success: false, message: 'Assigned employee not found or inactive.' });
    }

    const visitCode = await generateVisitCode(req.organizationId);
    const parsedTime = new Date(scheduledTime);
    if (Number.isNaN(parsedTime.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid scheduled date/time.' });
    }

    const siteVisit = await SiteVisit.create({
      organizationId: req.organizationId,
      businessUnit: assignee.department || 'Sales',
      zone: assignee.zone || property.location?.city || '',
      team: assignee.team || '',
      visitCode,
      leadId: resolvedLead ? resolvedLead._id : null,
      customerId: resolvedCustomer ? resolvedCustomer._id : null,
      visitorName: resolvedName,
      visitorPhone: resolvedPhone,
      propertyId: property._id,
      assignedTo: assignee._id,
      createdBy: req.user._id,
      scheduledTime: parsedTime,
      purpose: purpose ? String(purpose).trim() : 'Property Inspection',
      instructions: instructions ? String(instructions).trim() : '',
      meetingPoint: meetingPoint || 'Site Office',
      transportRequired: !!transportRequired,
      status: SITE_VISIT_STATUSES.SCHEDULED,
    });

    if (resolvedLead) {
      resolvedLead.status = 'Site Visit Scheduled';
      resolvedLead.history.push({
        action: 'Site Visit Scheduled',
        note: `Site visit (${visitCode}) scheduled for ${parsedTime.toLocaleString()} at ${property.title}`,
        performedBy: req.user._id,
      });
      await resolvedLead.save();
    }

    await recordVisitAudit({
      visit: siteVisit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_SCHEDULED,
      newValue: {
        visitCode: siteVisit.visitCode,
        visitorName: resolvedName,
        propertyId: property._id,
        assignedTo: assignee._id,
        scheduledTime: parsedTime,
      },
      reason: 'Site visit scheduled',
      req,
    });
    await siteVisit.save();

    await notifyVisitAssigned(siteVisit, req.user, property);

    const populated = await SiteVisit.findById(siteVisit._id)
      .populate('propertyId', 'title unitNumber projectName location propertyType pricing')
      .populate('assignedTo', 'firstName lastName email phone role department zone team avatar')
      .populate('leadId', 'name phone leadCode')
      .populate('customerId', 'name phone customerCode')
      .lean();

    return res.status(201).json({
      success: true,
      message: 'Site visit scheduled successfully',
      data: populated,
    });
  } catch (err) {
    next(err);
  }
};

// 4. Update Site Visit (details, outcome, non-GPS updates)
const updateSiteVisit = async (req, res, next) => {
  try {
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }

    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Access denied for this site visit.' });
    }

    const {
      scheduledTime,
      meetingPoint,
      transportRequired,
      purpose,
      instructions,
      status,
      outcome,
      feedbackNotes,
      customerRequirements,
      nextFollowUpDate,
      cancellationReason,
      assignedTo,
    } = req.body;

    const oldSnapshot = {
      status: visit.status,
      outcome: visit.outcome,
      scheduledTime: visit.scheduledTime,
      assignedTo: visit.assignedTo,
    };

    if (scheduledTime) {
      visit.scheduledTime = new Date(scheduledTime);
      visit.reminders.sent24h = false;
      visit.reminders.sent2h = false;
      visit.missedAlertSent = false;
    }
    if (meetingPoint !== undefined) visit.meetingPoint = meetingPoint;
    if (transportRequired !== undefined) visit.transportRequired = transportRequired;
    if (purpose !== undefined) visit.purpose = purpose;
    if (instructions !== undefined) visit.instructions = instructions;
    if (outcome && SITE_VISIT_OUTCOMES.includes(outcome)) visit.outcome = outcome;
    if (feedbackNotes !== undefined) visit.feedbackNotes = feedbackNotes;
    if (customerRequirements !== undefined) visit.customerRequirements = customerRequirements;
    if (cancellationReason !== undefined) visit.cancellationReason = cancellationReason;

    if (status && Object.values(SITE_VISIT_STATUSES).includes(status)) {
      if (status === SITE_VISIT_STATUSES.CHECKED_IN) {
        return res.status(400).json({
          success: false,
          message: 'Use the GPS Check-In endpoint to transition a visit to Checked In.',
        });
      }
      visit.status = status;
    }

    if (assignedTo && String(assignedTo) !== String(visit.assignedTo)) {
      if (!isMonitoringRole(req.user)) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Only authorized managers can reassign site visits.',
        });
      }
      const newAssignee = await User.findOne({
        _id: assignedTo,
        organizationId: req.organizationId,
        isActive: true,
      }).select('zone team department');
      if (!newAssignee) {
        return res.status(404).json({ success: false, message: 'Target employee not found.' });
      }
      visit.assignedTo = newAssignee._id;
      visit.zone = newAssignee.zone || visit.zone;
      visit.team = newAssignee.team || visit.team;
      visit.businessUnit = newAssignee.department || visit.businessUnit;
    }

    if (nextFollowUpDate) {
      visit.nextFollowUpDate = new Date(nextFollowUpDate);
      if (visit.leadId) {
        await Lead.findByIdAndUpdate(visit.leadId, {
          nextFollowUpDate: new Date(nextFollowUpDate),
          nextFollowUpRemarks: `Post site-visit follow-up: ${feedbackNotes || ''}`,
        });
      }
    }

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: outcome ? AUDIT_ACTIONS.SITE_VISIT_OUTCOME : AUDIT_ACTIONS.SITE_VISIT_UPDATED,
      oldValue: oldSnapshot,
      newValue: {
        status: visit.status,
        outcome: visit.outcome,
        scheduledTime: visit.scheduledTime,
        assignedTo: visit.assignedTo,
      },
      reason: 'Site visit updated',
      req,
    });

    await visit.save();

    return res.json({
      success: true,
      message: 'Site visit updated successfully',
      data: visit,
    });
  } catch (err) {
    next(err);
  }
};

// 5. Reassign Employee
const assignSiteVisit = async (req, res, next) => {
  try {
    if (!isMonitoringRole(req.user) && !req.user.customPermissions?.includes('site_visits.assign')) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only authorized managers can assign site visits.',
      });
    }

    const { assignedTo, reason = '' } = req.body;
    if (!assignedTo) {
      return res.status(400).json({ success: false, message: 'assignedTo employee ID is required.' });
    }

    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    }).populate('propertyId', 'title');

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }
    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }

    const assignee = await User.findOne({
      _id: assignedTo,
      organizationId: req.organizationId,
      isActive: true,
    }).select('firstName lastName zone team department');

    if (!assignee) {
      return res.status(404).json({ success: false, message: 'Target employee not found or inactive.' });
    }

    const prevAssignee = visit.assignedTo;
    visit.assignedTo = assignee._id;
    visit.zone = assignee.zone || visit.zone;
    visit.team = assignee.team || visit.team;
    visit.businessUnit = assignee.department || visit.businessUnit;

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_ASSIGNED,
      oldValue: { assignedTo: prevAssignee },
      newValue: { assignedTo: assignee._id },
      reason: reason || `Assigned to ${assignee.firstName} ${assignee.lastName}`,
      req,
    });

    await visit.save();
    await notifyVisitAssigned(visit, req.user, visit.propertyId);

    return res.json({
      success: true,
      message: 'Site visit assigned successfully',
      data: visit,
    });
  } catch (err) {
    next(err);
  }
};

// 6. Reschedule Site Visit
const rescheduleSiteVisit = async (req, res, next) => {
  try {
    const { scheduledTime, reason = '' } = req.body;
    if (!scheduledTime) {
      return res.status(400).json({ success: false, message: 'New scheduledTime is required.' });
    }

    const newTime = new Date(scheduledTime);
    if (Number.isNaN(newTime.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid scheduledTime format.' });
    }

    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    }).populate('propertyId', 'title');

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }
    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }
    if ([SITE_VISIT_STATUSES.COMPLETED, SITE_VISIT_STATUSES.CANCELLED].includes(visit.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot reschedule a visit that is already ${visit.status}.`,
      });
    }

    const oldTime = visit.scheduledTime;
    const prevStatus = visit.status;
    visit.scheduledTime = newTime;
    visit.status = SITE_VISIT_STATUSES.SCHEDULED;
    visit.reminders.sent24h = false;
    visit.reminders.sent2h = false;
    visit.missedAlertSent = false;

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_RESCHEDULED,
      oldValue: { scheduledTime: oldTime, status: prevStatus },
      newValue: { scheduledTime: newTime, status: visit.status },
      reason: reason || 'Visit rescheduled',
      req,
    });

    await visit.save();
    await notifyVisitRescheduled(visit, req.user, visit.propertyId);

    return res.json({
      success: true,
      message: 'Site visit rescheduled successfully',
      data: visit,
    });
  } catch (err) {
    next(err);
  }
};

// 7. Update Status (e.g., Scheduled -> On The Way)
const updateVisitStatus = async (req, res, next) => {
  try {
    const { status, reason = '' } = req.body;
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }
    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }

    const allowedTransitions = {
      [SITE_VISIT_STATUSES.SCHEDULED]: [SITE_VISIT_STATUSES.ON_THE_WAY, SITE_VISIT_STATUSES.CANCELLED, SITE_VISIT_STATUSES.MISSED],
      [SITE_VISIT_STATUSES.RESCHEDULED]: [SITE_VISIT_STATUSES.ON_THE_WAY, SITE_VISIT_STATUSES.CANCELLED, SITE_VISIT_STATUSES.MISSED],
      [SITE_VISIT_STATUSES.ON_THE_WAY]: [SITE_VISIT_STATUSES.SCHEDULED, SITE_VISIT_STATUSES.CANCELLED, SITE_VISIT_STATUSES.MISSED],
      [SITE_VISIT_STATUSES.MISSED]: [SITE_VISIT_STATUSES.SCHEDULED, SITE_VISIT_STATUSES.CANCELLED],
    };

    const allowedNext = allowedTransitions[visit.status] || [];
    if (!allowedNext.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status transition from "${visit.status}" to "${status}". Use GPS Check-In / Check-Out for active visit tracking.`,
      });
    }

    const prevStatus = visit.status;
    visit.status = status;

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_STATUS_CHANGED,
      oldValue: { status: prevStatus },
      newValue: { status },
      reason: reason || `Status changed to ${status}`,
      req,
    });

    await visit.save();

    return res.json({
      success: true,
      message: `Visit status updated to ${status}`,
      data: visit,
    });
  } catch (err) {
    next(err);
  }
};

// 8. Cancel site visit
const cancelSiteVisit = async (req, res, next) => {
  try {
    const { reason } = req.body;
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    }).populate('propertyId', 'title');

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }
    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }
    if (visit.status === SITE_VISIT_STATUSES.COMPLETED) {
      return res.status(400).json({ success: false, message: 'Cannot cancel an already completed visit.' });
    }
    if (visit.status === SITE_VISIT_STATUSES.CANCELLED) {
      return res.status(400).json({ success: false, message: 'Site visit is already cancelled.' });
    }

    const prevStatus = visit.status;
    visit.status = SITE_VISIT_STATUSES.CANCELLED;
    visit.cancellationReason = reason || 'Cancelled by agent/manager';

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_CANCELLED,
      oldValue: { status: prevStatus },
      newValue: { status: visit.status, cancellationReason: visit.cancellationReason },
      reason: visit.cancellationReason,
      req,
    });

    await visit.save();
    await notifyVisitCancelled(visit, req.user, visit.propertyId);

    return res.json({
      success: true,
      message: 'Site visit cancelled',
      data: visit,
    });
  } catch (err) {
    next(err);
  }
};

// 9. Explicit GPS Check-In (Assigned Employee ONLY)
const checkInSiteVisit = async (req, res, next) => {
  try {
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }

    // Strictly assigned employee only
    if (String(visit.assignedTo) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only the assigned field employee can perform GPS Check-In for this visit.',
      });
    }

    if (visit.status === SITE_VISIT_STATUSES.CANCELLED) {
      return res.status(400).json({ success: false, message: 'Cannot check in to a cancelled site visit.' });
    }
    if (visit.status === SITE_VISIT_STATUSES.COMPLETED) {
      return res.status(400).json({ success: false, message: 'This site visit is already completed.' });
    }
    if (visit.status === SITE_VISIT_STATUSES.CHECKED_IN || visit.checkIn?.serverTimestamp) {
      return res.status(409).json({
        success: false,
        message: 'Duplicate check-in prevented: GPS Check-In has already been recorded for this visit.',
      });
    }

    const property = await Property.findOne({
      _id: visit.propertyId,
      organizationId: req.organizationId,
    }).lean();

    const serverTimestamp = new Date();
    const { latitude, longitude, accuracy, gpsError, errorMessage } = req.body;

    let checkInRecord;

    if (gpsError && ['PERMISSION_DENIED', 'UNAVAILABLE'].includes(gpsError)) {
      // Explicit failed-GPS check-in fallback without faking coordinates
      checkInRecord = {
        captured: false,
        latitude: null,
        longitude: null,
        accuracy: null,
        serverTimestamp,
        distanceFromProperty: null,
        geofenceRadiusUsed: property?.location?.geofenceRadiusMeters || 100,
        geofenceStatus: 'UNKNOWN',
        verificationStatus:
          gpsError === 'PERMISSION_DENIED'
            ? GPS_VERIFICATION_STATUSES.PERMISSION_DENIED
            : GPS_VERIFICATION_STATUSES.UNAVAILABLE,
        originalVerificationStatus:
          gpsError === 'PERMISSION_DENIED'
            ? GPS_VERIFICATION_STATUSES.PERMISSION_DENIED
            : GPS_VERIFICATION_STATUSES.UNAVAILABLE,
        isManuallyOverridden: false,
        errorCode: gpsError,
        errorMessage: errorMessage || `Browser reported ${gpsError}`,
      };
    } else {
      const coordCheck = validateCoordinates(latitude, longitude, accuracy);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }

      // Backend computes distance & verification status exclusively
      const evalResult = evaluateGpsVerification({
        latitude: coordCheck.latitude,
        longitude: coordCheck.longitude,
        accuracy: coordCheck.accuracy,
        property,
      });

      checkInRecord = {
        captured: true,
        latitude: coordCheck.latitude,
        longitude: coordCheck.longitude,
        accuracy: coordCheck.accuracy,
        serverTimestamp,
        distanceFromProperty: evalResult.distanceFromProperty,
        geofenceRadiusUsed: evalResult.geofenceRadiusUsed,
        geofenceStatus: evalResult.geofenceStatus,
        verificationStatus: evalResult.verificationStatus,
        originalVerificationStatus: evalResult.verificationStatus,
        isManuallyOverridden: false,
        errorCode: '',
        errorMessage: '',
      };

      visit.lastKnownLocation = {
        latitude: coordCheck.latitude,
        longitude: coordCheck.longitude,
        accuracy: coordCheck.accuracy,
        serverTimestamp,
        source: 'CHECK_IN',
        distanceFromProperty: evalResult.distanceFromProperty,
        verificationStatus: evalResult.verificationStatus,
      };
    }

    const prevStatus = visit.status;
    visit.checkIn = checkInRecord;
    visit.status = SITE_VISIT_STATUSES.CHECKED_IN;

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_CHECK_IN,
      oldValue: { status: prevStatus },
      newValue: {
        status: visit.status,
        latitude: checkInRecord.latitude,
        longitude: checkInRecord.longitude,
        accuracy: checkInRecord.accuracy,
        distanceFromProperty: checkInRecord.distanceFromProperty,
        verificationStatus: checkInRecord.verificationStatus,
        serverTimestamp,
      },
      reason: checkInRecord.captured ? 'Explicit GPS Check-In' : `Check-In without coordinates (${checkInRecord.verificationStatus})`,
      req,
    });

    await visit.save();

    broadcastToOrganization(req.organizationId, 'site_visit_gps_update', {
      visitId: visit._id,
      visitCode: visit.visitCode,
      event: 'CHECK_IN',
      status: visit.status,
      verificationStatus: checkInRecord.verificationStatus,
      serverTimestamp,
    });

    const populated = await SiteVisit.findById(visit._id)
      .populate('propertyId', 'title unitNumber projectName location propertyType')
      .populate('assignedTo', 'firstName lastName email phone zone team avatar')
      .lean();

    return res.json({
      success: true,
      message: `Checked in (${checkInRecord.verificationStatus})`,
      data: populated,
    });
  } catch (err) {
    next(err);
  }
};

// 10. Explicit GPS Check-Out (Assigned Employee ONLY, stops GPS collection)
const checkOutSiteVisit = async (req, res, next) => {
  try {
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }

    if (String(visit.assignedTo) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only the assigned field employee can perform GPS Check-Out for this visit.',
      });
    }

    if (visit.status === SITE_VISIT_STATUSES.CANCELLED) {
      return res.status(400).json({ success: false, message: 'Cannot check out from a cancelled visit.' });
    }
    if (visit.checkOut?.serverTimestamp || visit.status === SITE_VISIT_STATUSES.COMPLETED) {
      return res.status(409).json({
        success: false,
        message: 'Duplicate check-out prevented: Check-Out has already been recorded for this visit.',
      });
    }
    if (visit.status !== SITE_VISIT_STATUSES.CHECKED_IN || !visit.checkIn?.serverTimestamp) {
      return res.status(400).json({
        success: false,
        message: 'Check-Out is only allowed after a valid Check-In.',
      });
    }

    const property = await Property.findOne({
      _id: visit.propertyId,
      organizationId: req.organizationId,
    }).lean();

    const serverTimestamp = new Date();
    const checkInTime = new Date(visit.checkIn.serverTimestamp);
    const durationMinutes = Math.max(0, Math.round((serverTimestamp.getTime() - checkInTime.getTime()) / 60000));

    const { latitude, longitude, accuracy, gpsError, errorMessage } = req.body;
    let checkOutRecord;

    if (gpsError && ['PERMISSION_DENIED', 'UNAVAILABLE'].includes(gpsError)) {
      checkOutRecord = {
        captured: false,
        latitude: null,
        longitude: null,
        accuracy: null,
        serverTimestamp,
        distanceFromProperty: null,
        geofenceRadiusUsed: property?.location?.geofenceRadiusMeters || 100,
        geofenceStatus: 'UNKNOWN',
        verificationStatus:
          gpsError === 'PERMISSION_DENIED'
            ? GPS_VERIFICATION_STATUSES.PERMISSION_DENIED
            : GPS_VERIFICATION_STATUSES.UNAVAILABLE,
        originalVerificationStatus:
          gpsError === 'PERMISSION_DENIED'
            ? GPS_VERIFICATION_STATUSES.PERMISSION_DENIED
            : GPS_VERIFICATION_STATUSES.UNAVAILABLE,
        isManuallyOverridden: false,
        errorCode: gpsError,
        errorMessage: errorMessage || `Browser reported ${gpsError}`,
      };
    } else {
      const coordCheck = validateCoordinates(latitude, longitude, accuracy);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }

      const evalResult = evaluateGpsVerification({
        latitude: coordCheck.latitude,
        longitude: coordCheck.longitude,
        accuracy: coordCheck.accuracy,
        property,
      });

      checkOutRecord = {
        captured: true,
        latitude: coordCheck.latitude,
        longitude: coordCheck.longitude,
        accuracy: coordCheck.accuracy,
        serverTimestamp,
        distanceFromProperty: evalResult.distanceFromProperty,
        geofenceRadiusUsed: evalResult.geofenceRadiusUsed,
        geofenceStatus: evalResult.geofenceStatus,
        verificationStatus: evalResult.verificationStatus,
        originalVerificationStatus: evalResult.verificationStatus,
        isManuallyOverridden: false,
        errorCode: '',
        errorMessage: '',
      };

      // Keep checkout coordinates as last known visit location
      visit.lastKnownLocation = {
        latitude: coordCheck.latitude,
        longitude: coordCheck.longitude,
        accuracy: coordCheck.accuracy,
        serverTimestamp,
        source: 'CHECK_OUT',
        distanceFromProperty: evalResult.distanceFromProperty,
        verificationStatus: evalResult.verificationStatus,
      };
    }

    const prevStatus = visit.status;
    visit.checkOut = checkOutRecord;
    visit.durationMinutes = durationMinutes;
    visit.status = SITE_VISIT_STATUSES.COMPLETED;

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_CHECK_OUT,
      oldValue: { status: prevStatus },
      newValue: {
        status: visit.status,
        durationMinutes,
        latitude: checkOutRecord.latitude,
        longitude: checkOutRecord.longitude,
        accuracy: checkOutRecord.accuracy,
        distanceFromProperty: checkOutRecord.distanceFromProperty,
        verificationStatus: checkOutRecord.verificationStatus,
        serverTimestamp,
      },
      reason: 'Explicit GPS Check-Out completed',
      req,
    });

    await visit.save();
    await notifyVisitCompleted(visit, req.user, property);

    broadcastToOrganization(req.organizationId, 'site_visit_gps_update', {
      visitId: visit._id,
      visitCode: visit.visitCode,
      event: 'CHECK_OUT',
      status: visit.status,
      durationMinutes,
      verificationStatus: checkOutRecord.verificationStatus,
      serverTimestamp,
    });

    const populated = await SiteVisit.findById(visit._id)
      .populate('propertyId', 'title unitNumber projectName location propertyType')
      .populate('assignedTo', 'firstName lastName email phone zone team avatar')
      .lean();

    return res.json({
      success: true,
      message: `Checked out successfully. Total visit duration: ${durationMinutes} min.`,
      data: populated,
    });
  } catch (err) {
    next(err);
  }
};

// 11. Submit Visit Outcome (Post-Checkout / Completed visit)
const submitVisitOutcome = async (req, res, next) => {
  try {
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }

    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }

    if (visit.status === SITE_VISIT_STATUSES.CHECKED_IN) {
      return res.status(400).json({
        success: false,
        message: 'Please complete GPS Check-Out before submitting final visit outcome.',
      });
    }

    const { outcome, feedbackNotes, nextFollowUpDate, customerRequirements } = req.body;

    if (!outcome || !SITE_VISIT_OUTCOMES.includes(outcome)) {
      return res.status(400).json({
        success: false,
        message: 'A valid visit outcome is required.',
      });
    }

    const oldSnapshot = {
      outcome: visit.outcome,
      feedbackNotes: visit.feedbackNotes,
      nextFollowUpDate: visit.nextFollowUpDate,
      customerRequirements: visit.customerRequirements,
    };

    visit.outcome = outcome;
    if (feedbackNotes !== undefined) visit.feedbackNotes = String(feedbackNotes);
    if (customerRequirements !== undefined) visit.customerRequirements = String(customerRequirements);
    if (nextFollowUpDate) {
      visit.nextFollowUpDate = new Date(nextFollowUpDate);
    } else if (nextFollowUpDate === null) {
      visit.nextFollowUpDate = null;
    }

    if (visit.leadId) {
      const leadUpdate = {
        lastContactDate: new Date(),
      };
      if (visit.nextFollowUpDate) {
        leadUpdate.nextFollowUpDate = visit.nextFollowUpDate;
        leadUpdate.nextFollowUpRemarks = `Post site-visit (${outcome}): ${visit.feedbackNotes || ''}`;
      }
      await Lead.findByIdAndUpdate(visit.leadId, {
        $set: leadUpdate,
        $push: {
          history: {
            action: 'Site Visit Outcome',
            note: `Outcome: ${outcome}. ${visit.feedbackNotes || ''}`,
            performedBy: req.user._id,
          },
        },
      });
    }

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_OUTCOME,
      oldValue: oldSnapshot,
      newValue: {
        outcome: visit.outcome,
        feedbackNotes: visit.feedbackNotes,
        nextFollowUpDate: visit.nextFollowUpDate,
        customerRequirements: visit.customerRequirements,
      },
      reason: `Outcome recorded: ${outcome}`,
      req,
    });

    await visit.save();

    return res.json({
      success: true,
      message: 'Visit outcome submitted successfully',
      data: visit,
    });
  } catch (err) {
    next(err);
  }
};

// 12. Authorized Manual GPS Verification Override (Retains original verification result in audit)
const overrideGpsVerification = async (req, res, next) => {
  try {
    if (!isMonitoringRole(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only authorized managers can manually override GPS verification.',
      });
    }

    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }
    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }

    const { target = 'checkIn', updatedStatus, reason } = req.body;

    if (!['checkIn', 'checkOut'].includes(target)) {
      return res.status(400).json({ success: false, message: 'target must be "checkIn" or "checkOut".' });
    }
    if (!reason || String(reason).trim().length < 3) {
      return res.status(400).json({
        success: false,
        message: 'A mandatory reason (at least 3 characters) is required for manual GPS override.',
      });
    }
    if (!updatedStatus || !Object.values(GPS_VERIFICATION_STATUSES).includes(updatedStatus)) {
      return res.status(400).json({
        success: false,
        message: 'A valid updatedStatus is required.',
      });
    }

    const section = visit[target];
    if (!section || !section.serverTimestamp) {
      return res.status(400).json({
        success: false,
        message: `Cannot override ${target}: No GPS capture event recorded yet.`,
      });
    }

    const serverTimestamp = new Date();
    const actorName = getActorName(req.user);
    const originalStatus = section.originalVerificationStatus || section.verificationStatus;

    section.originalVerificationStatus = originalStatus;
    section.isManuallyOverridden = true;
    section.verificationStatus = GPS_VERIFICATION_STATUSES.MANUALLY_OVERRIDDEN;
    section.overrideDetails = {
      reason: String(reason).trim(),
      overriddenBy: req.user._id,
      overriddenByName: actorName,
      overriddenAt: serverTimestamp,
      originalStatus,
      updatedStatus,
    };

    if (
      visit.lastKnownLocation &&
      ((target === 'checkOut' && visit.lastKnownLocation.source === 'CHECK_OUT') ||
        (target === 'checkIn' && visit.lastKnownLocation.source === 'CHECK_IN'))
    ) {
      visit.lastKnownLocation.verificationStatus = GPS_VERIFICATION_STATUSES.MANUALLY_OVERRIDDEN;
    }

    await recordVisitAudit({
      visit,
      actor: req.user,
      eventType: AUDIT_ACTIONS.SITE_VISIT_GPS_OVERRIDE,
      oldValue: { target, verificationStatus: originalStatus },
      newValue: {
        target,
        verificationStatus: GPS_VERIFICATION_STATUSES.MANUALLY_OVERRIDDEN,
        updatedStatus,
        originalStatus,
      },
      reason: String(reason).trim(),
      req,
    });

    await visit.save();

    return res.json({
      success: true,
      message: 'GPS verification manually overridden with audit trail.',
      data: visit,
    });
  } catch (err) {
    next(err);
  }
};

// 13. Get Site Visit Audit History
const getSiteVisitAuditHistory = async (req, res, next) => {
  try {
    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    })
      .select('organizationId assignedTo createdBy zone team visitCode')
      .lean();

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }
    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }

    const logs = await SiteVisitAuditLog.find({
      siteVisitId: visit._id,
      organizationId: req.organizationId,
    })
      .populate('actorId', 'firstName lastName role')
      .sort({ serverTimestamp: -1 })
      .lean();

    return res.json({
      success: true,
      data: logs,
    });
  } catch (err) {
    next(err);
  }
};

// 14. Get Assignable Employees within caller's authorized scope
const getAssignableEmployees = async (req, res, next) => {
  try {
    const query = {
      organizationId: req.organizationId,
      isActive: true,
      role: { $ne: ROLES.REFERRALS },
    };

    if (!isMonitoringRole(req.user)) {
      query._id = req.user._id;
    } else if (req.user.role === ROLES.DIRECTOR) {
      const delegation = req.user.delegatedPermissions || {};
      if (delegation.managedZones?.length) {
        query.zone = { $in: delegation.managedZones };
      }
      if (delegation.managedTeams?.length) {
        query.team = { $in: delegation.managedTeams };
      }
    } else if (req.user.role === ROLES.BUSINESS_MANAGER && req.user.zone) {
      query.zone = new RegExp(`^${req.user.zone}$`, 'i');
    } else if (req.user.role === ROLES.ZONAL_MANAGER && req.user.zone) {
      query.zone = new RegExp(`^${req.user.zone}$`, 'i');
    } else if (req.user.role === ROLES.SALES_MANAGER && req.user.team) {
      query.team = new RegExp(`^${req.user.team}$`, 'i');
    }

    const employees = await User.find(query)
      .select('firstName lastName email phone role department zone team employeeId')
      .sort({ firstName: 1, lastName: 1 })
      .lean();

    return res.json({
      success: true,
      data: employees,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getSiteVisits,
  getSiteVisitById,
  createSiteVisit,
  updateSiteVisit,
  assignSiteVisit,
  rescheduleSiteVisit,
  updateVisitStatus,
  cancelSiteVisit,
  checkInSiteVisit,
  checkOutSiteVisit,
  submitVisitOutcome,
  overrideGpsVerification,
  getSiteVisitAuditHistory,
  getAssignableEmployees,
};

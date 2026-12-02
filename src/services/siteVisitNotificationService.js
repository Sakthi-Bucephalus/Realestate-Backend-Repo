const Notification = require('../models/Notification');
const User = require('../models/User');
const { ROLES } = require('../constants/roles');
const { ACCOUNT_STATUSES } = require('../constants/statuses');

/**
 * Creates a notification only if a matching dedupKey has not already been persisted.
 */
const createUniqueNotification = async ({
  organizationId,
  recipientId,
  title,
  message,
  type,
  linkUrl = '/site-visits',
  metadata = {},
  dedupKey = '',
}) => {
  if (!organizationId || !recipientId) return null;

  if (dedupKey) {
    const existing = await Notification.findOne({
      organizationId,
      recipientId,
      'metadata.dedupKey': dedupKey,
    })
      .select('_id')
      .lean();
    if (existing) return null;
  }

  return Notification.create({
    organizationId,
    recipientId,
    title,
    message,
    type,
    linkUrl,
    metadata: {
      ...metadata,
      ...(dedupKey ? { dedupKey } : {}),
    },
  });
};

/**
 * Resolves relevant managers (reporting manager, team/zone managers, MD/Owner) for a visit.
 */
const getAuthorizedManagerIds = async (visit) => {
  const managerIds = new Set();

  if (visit.createdBy) {
    managerIds.add(String(visit.createdBy));
  }

  if (visit.assignedTo) {
    const assignee = await User.findById(visit.assignedTo).select('reportingTo zone team').lean();
    if (assignee?.reportingTo) {
      managerIds.add(String(assignee.reportingTo));
    }
  }

  const orgManagers = await User.find({
    organizationId: visit.organizationId,
    isActive: true,
    accountStatus: ACCOUNT_STATUSES.ACTIVE,
    $or: [
      { role: { $in: [ROLES.MANAGING_DIRECTOR, ROLES.OWNER, ROLES.DIRECTOR, 'md'] } },
      {
        role: ROLES.BUSINESS_MANAGER,
        ...(visit.zone ? { $or: [{ zone: visit.zone }, { zone: '' }, { zone: null }] } : {}),
      },
      ...(visit.zone ? [{ role: ROLES.ZONAL_MANAGER, zone: visit.zone }] : []),
      ...(visit.team ? [{ role: ROLES.SALES_MANAGER, team: visit.team }] : []),
    ],
  })
    .select('_id')
    .lean();

  for (const m of orgManagers) {
    managerIds.add(String(m._id));
  }

  return Array.from(managerIds);
};

const notifyVisitAssigned = async (visit, actor, property) => {
  try {
    if (!visit.assignedTo) return;
    if (actor && String(visit.assignedTo) === String(actor._id)) return;
    const propTitle = property?.title || 'Assigned Property';
    await createUniqueNotification({
      organizationId: visit.organizationId,
      recipientId: visit.assignedTo,
      title: `Site Visit Assigned: ${visit.visitorName}`,
      message: `You have been assigned site visit ${visit.visitCode} for "${propTitle}" on ${new Date(
        visit.scheduledTime
      ).toLocaleString()}.`,
      type: 'site_visit_assigned',
      linkUrl: `/site-visits?id=${visit._id}`,
      metadata: { visitId: visit._id, visitCode: visit.visitCode },
      dedupKey: `assigned-${visit._id}-${visit.assignedTo}-${new Date(visit.updatedAt || Date.now()).getTime()}`,
    });
  } catch (err) {
    console.error('[SiteVisitNotify] notifyVisitAssigned error:', err.message);
  }
};

const notifyVisitRescheduled = async (visit, actor, property) => {
  try {
    if (!visit.assignedTo) return;
    const propTitle = property?.title || 'Property';
    const timeKey = new Date(visit.scheduledTime).toISOString();
    await createUniqueNotification({
      organizationId: visit.organizationId,
      recipientId: visit.assignedTo,
      title: `Site Visit Rescheduled: ${visit.visitCode}`,
      message: `Visit with ${visit.visitorName} at "${propTitle}" has been rescheduled to ${new Date(
        visit.scheduledTime
      ).toLocaleString()}.`,
      type: 'site_visit_rescheduled',
      linkUrl: `/site-visits?id=${visit._id}`,
      metadata: { visitId: visit._id, scheduledTime: visit.scheduledTime },
      dedupKey: `rescheduled-${visit._id}-${timeKey}`,
    });
  } catch (err) {
    console.error('[SiteVisitNotify] notifyVisitRescheduled error:', err.message);
  }
};

const notifyVisitCompleted = async (visit, actor, property) => {
  try {
    const managerIds = await getAuthorizedManagerIds(visit);
    const actorName = actor ? `${actor.firstName} ${actor.lastName}`.trim() : 'Field Executive';
    const propTitle = property?.title || 'Property';
    const verStatus = visit.checkOut?.verificationStatus || visit.checkIn?.verificationStatus || 'Completed';

    await Promise.all(
      managerIds
        .filter((id) => !actor || id !== String(actor._id))
        .map((recipientId) =>
          createUniqueNotification({
            organizationId: visit.organizationId,
            recipientId,
            title: `Site Visit Completed: ${visit.visitCode}`,
            message: `${actorName} checked out from "${propTitle}" (${visit.visitorName}). Duration: ${
              visit.durationMinutes ?? 0
            } mins • GPS: ${verStatus}.`,
            type: 'site_visit_completed',
            linkUrl: `/site-visits/gps/monitoring?visitId=${visit._id}`,
            metadata: { visitId: visit._id, verificationStatus: verStatus },
            dedupKey: `completed-${visit._id}-${recipientId}`,
          })
        )
    );
  } catch (err) {
    console.error('[SiteVisitNotify] notifyVisitCompleted error:', err.message);
  }
};

const notifyVisitCancelled = async (visit, actor, property) => {
  try {
    const recipients = new Set();
    if (visit.assignedTo) recipients.add(String(visit.assignedTo));
    if (visit.createdBy) recipients.add(String(visit.createdBy));
    const managerIds = await getAuthorizedManagerIds(visit);
    managerIds.forEach((id) => recipients.add(id));

    const propTitle = property?.title || 'Property';
    await Promise.all(
      Array.from(recipients)
        .filter((id) => !actor || id !== String(actor._id))
        .map((recipientId) =>
          createUniqueNotification({
            organizationId: visit.organizationId,
            recipientId,
            title: `Site Visit Cancelled: ${visit.visitCode}`,
            message: `Site visit for ${visit.visitorName} at "${propTitle}" was cancelled. Reason: ${
              visit.cancellationReason || 'Not specified'
            }`,
            type: 'site_visit_cancelled',
            linkUrl: `/site-visits?id=${visit._id}`,
            metadata: { visitId: visit._id },
            dedupKey: `cancelled-${visit._id}-${recipientId}`,
          })
        )
    );
  } catch (err) {
    console.error('[SiteVisitNotify] notifyVisitCancelled error:', err.message);
  }
};

const notifyVisitMissed = async (visit, property) => {
  try {
    const managerIds = await getAuthorizedManagerIds(visit);
    const propTitle = property?.title || 'Property';
    await Promise.all(
      managerIds.map((recipientId) =>
        createUniqueNotification({
          organizationId: visit.organizationId,
          recipientId,
          title: `Missed Site Visit Alert: ${visit.visitCode}`,
          message: `Scheduled site visit for ${visit.visitorName} at "${propTitle}" (${new Date(
            visit.scheduledTime
          ).toLocaleString()}) has no check-in and is marked Missed.`,
          type: 'site_visit_missed',
          linkUrl: `/site-visits/gps/monitoring?visitId=${visit._id}`,
          metadata: { visitId: visit._id, visitCode: visit.visitCode },
          dedupKey: `missed-${visit._id}-${recipientId}`,
        })
      )
    );
  } catch (err) {
    console.error('[SiteVisitNotify] notifyVisitMissed error:', err.message);
  }
};

module.exports = {
  createUniqueNotification,
  getAuthorizedManagerIds,
  notifyVisitAssigned,
  notifyVisitRescheduled,
  notifyVisitCompleted,
  notifyVisitCancelled,
  notifyVisitMissed,
};

/**
 * LEVORALEAD - Centralized Data Scope & Authorization Helper
 * Enforces organization boundaries and hierarchy-based data filtering.
 *
 * CRITICAL RULE:
 * Managing Director (MD) has UNRESTRICTED access to all organization records.
 * MD is completely exempt from zone, team, or assigned-lead restrictions.
 */

const { ROLES, isManagingDirectorRole } = require('../constants/roles');

/**
 * Builds a query object enforcing role-level and data-level access control.
 *
 * @param {Object} user - The authenticated user (req.user)
 * @param {String} entityType - The entity type ('leads', 'properties', 'site_visits', 'bookings', 'payments', 'customers', 'employees')
 * @param {Object} baseQuery - Existing query filters from the request
 * @returns {Object} Final mongo filter query
 */
const buildDataScopeQuery = (user, entityType, baseQuery = {}) => {
  if (!user || !user.organizationId) {
    return { ...baseQuery };
  }

  const query = {
    organizationId: user.organizationId,
    ...baseQuery,
  };

  // 1. Managing Director & Legacy Owner: Absolute unrestricted organizational access
  if (isManagingDirectorRole(user.role)) {
    return query;
  }

  // 2. Director: Access determined by MD delegation configuration
  if (user.role === ROLES.DIRECTOR) {
    const delegation = user.delegatedPermissions || {};
    // If specific zones are delegated, scope to those zones
    if (delegation.managedZones && delegation.managedZones.length > 0) {
      if (['leads', 'properties', 'site_visits'].includes(entityType)) {
        query.$or = [
          { zone: { $in: delegation.managedZones } },
          { preferredLocation: { $in: delegation.managedZones } },
          { 'location.city': { $in: delegation.managedZones } },
          { assignedTo: user._id },
        ];
      }
    }
    // If specific teams are delegated, scope to those teams
    if (delegation.managedTeams && delegation.managedTeams.length > 0) {
      if (['leads', 'bookings', 'site_visits'].includes(entityType)) {
        query.team = { $in: delegation.managedTeams };
      }
    }
    // Otherwise, Director has broad access across their organization
    return query;
  }

  // 3. Business Manager: Access assigned business units, zones, or teams
  if (user.role === ROLES.BUSINESS_MANAGER) {
    if (user.zone) {
      if (['leads', 'properties', 'site_visits'].includes(entityType)) {
        query.$or = [
          { zone: user.zone },
          { preferredLocation: new RegExp(user.zone, 'i') },
          { 'location.city': new RegExp(user.zone, 'i') },
          { assignedTo: user._id },
        ];
      }
    }
    return query;
  }

  // 4. Zonal Manager: Restrict to authorized zone
  if (user.role === ROLES.ZONAL_MANAGER) {
    if (user.zone) {
      if (['leads', 'properties', 'site_visits'].includes(entityType)) {
        query.$or = [
          { zone: user.zone },
          { preferredLocation: new RegExp(user.zone, 'i') },
          { 'location.city': new RegExp(user.zone, 'i') },
          { assignedTo: user._id },
        ];
      }
    }
    return query;
  }

  // 5. Sales Manager: Restrict to team records
  if (user.role === ROLES.SALES_MANAGER) {
    if (user.team) {
      if (['leads', 'site_visits', 'bookings'].includes(entityType)) {
        query.$or = [
          { team: user.team },
          { assignedTo: user._id },
        ];
      }
    } else {
      query.assignedTo = user._id;
    }
    return query;
  }

  // 6. Mediator / Referrals / Employee: Strictly restricted to individually assigned or created records
  if (
    user.role === ROLES.MEDIATOR ||
    user.role === ROLES.REFERRALS ||
    user.role === ROLES.EMPLOYEE
  ) {
    if (['leads', 'site_visits', 'bookings'].includes(entityType)) {
      query.assignedTo = user._id;
    }
    return query;
  }

  // Legacy Admin & HR
  if (user.role === ROLES.ADMIN) {
    return query; // Admins have broad org access
  }

  if (user.role === ROLES.HR) {
    return query;
  }

  return query;
};

const isMonitoringRole = (user) => {
  if (!user) return false;
  if (isManagingDirectorRole(user.role)) return true;
  return [
    ROLES.DIRECTOR,
    ROLES.BUSINESS_MANAGER,
    ROLES.ZONAL_MANAGER,
    ROLES.SALES_MANAGER,
    ROLES.ADMIN,
  ].includes(user.role);
};

const isPropertyGpsConfigRole = (user) => {
  if (!user) return false;
  if (isManagingDirectorRole(user.role)) return true;
  if (user.customPermissions?.includes('properties.edit')) return true;
  return [
    ROLES.DIRECTOR,
    ROLES.BUSINESS_MANAGER,
    ROLES.ZONAL_MANAGER,
    ROLES.ADMIN,
  ].includes(user.role);
};

const buildSiteVisitScopeQuery = (user, baseQuery = {}) => {
  if (!user || !user.organizationId) {
    return { ...baseQuery };
  }

  const query = {
    organizationId: user.organizationId,
    ...baseQuery,
  };

  if (isManagingDirectorRole(user.role) || user.role === ROLES.ADMIN) {
    return query;
  }

  if (user.role === ROLES.DIRECTOR) {
    const delegation = user.delegatedPermissions || {};
    const scopeOr = [];
    if (delegation.managedZones && delegation.managedZones.length > 0) {
      scopeOr.push({ zone: { $in: delegation.managedZones } });
    }
    if (delegation.managedTeams && delegation.managedTeams.length > 0) {
      query.team = { $in: delegation.managedTeams };
    }
    if (scopeOr.length > 0) {
      scopeOr.push({ assignedTo: user._id });
      query.$and = [...(query.$and || []), { $or: scopeOr }];
    }
    return query;
  }

  if (user.role === ROLES.BUSINESS_MANAGER) {
    const scopeOr = [];
    if (user.zone) {
      scopeOr.push({ zone: new RegExp(`^${user.zone}$`, 'i') });
    }
    if (user.department && user.department !== 'Management' && user.department !== 'Sales') {
      scopeOr.push({ businessUnit: new RegExp(`^${user.department}$`, 'i') });
    }
    if (scopeOr.length > 0) {
      scopeOr.push({ assignedTo: user._id });
      query.$and = [...(query.$and || []), { $or: scopeOr }];
    }
    return query;
  }

  if (user.role === ROLES.ZONAL_MANAGER) {
    if (user.zone) {
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { zone: new RegExp(`^${user.zone}$`, 'i') },
            { assignedTo: user._id },
          ],
        },
      ];
    }
    return query;
  }

  if (user.role === ROLES.SALES_MANAGER) {
    if (user.team) {
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { team: new RegExp(`^${user.team}$`, 'i') },
            { assignedTo: user._id },
          ],
        },
      ];
    } else {
      query.assignedTo = user._id;
    }
    return query;
  }

  if (user.role === ROLES.REFERRALS) {
    query.$and = [
      ...(query.$and || []),
      {
        $or: [{ assignedTo: user._id }, { createdBy: user._id }],
      },
    ];
    return query;
  }

  // Mediator / Employee: strictly own assigned visits
  query.assignedTo = user._id;
  return query;
};

const canAccessSiteVisit = (user, visit) => {
  if (!user || !visit) return false;
  if (String(visit.organizationId) !== String(user.organizationId)) return false;

  if (isManagingDirectorRole(user.role) || user.role === ROLES.ADMIN) return true;

  const assignedId = String(visit.assignedTo?._id || visit.assignedTo || '');
  if (assignedId === String(user._id)) return true;

  if (user.role === ROLES.DIRECTOR) {
    const delegation = user.delegatedPermissions || {};
    if (delegation.managedZones?.length && !delegation.managedZones.includes(visit.zone)) {
      return false;
    }
    if (delegation.managedTeams?.length && !delegation.managedTeams.includes(visit.team)) {
      return false;
    }
    return true;
  }

  if (user.role === ROLES.BUSINESS_MANAGER) {
    if (user.zone && visit.zone && visit.zone.toLowerCase() !== user.zone.toLowerCase()) {
      return false;
    }
    return true;
  }

  if (user.role === ROLES.ZONAL_MANAGER) {
    if (!user.zone) return true;
    return Boolean(visit.zone && visit.zone.toLowerCase() === user.zone.toLowerCase());
  }

  if (user.role === ROLES.SALES_MANAGER) {
    if (!user.team) return false;
    return Boolean(visit.team && visit.team.toLowerCase() === user.team.toLowerCase());
  }

  if (user.role === ROLES.REFERRALS) {
    return String(visit.createdBy || '') === String(user._id);
  }

  return false;
};

module.exports = {
  buildDataScopeQuery,
  buildSiteVisitScopeQuery,
  canAccessSiteVisit,
  isMonitoringRole,
  isPropertyGpsConfigRole,
};

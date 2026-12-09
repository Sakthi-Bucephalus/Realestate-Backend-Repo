const InstagramSettings = require('../models/InstagramSettings');
const { ROLES, isManagingDirectorRole } = require('../constants/roles');

/**
 * Enforce Instagram Team Settings & Role Permissions on top of LevoraLead JWT & Module RBAC.
 * Managing Director, Owner, Director, and Admin always retain management access.
 */
const requireInstagramCapability = (capability = 'view') => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, message: 'Authentication required' });
      }

      if (
        isManagingDirectorRole(req.user.role) ||
        req.user.role === ROLES.DIRECTOR ||
        req.user.role === ROLES.ADMIN
      ) {
        return next();
      }

      const settings = await InstagramSettings.findOne({ organizationId: req.organizationId }).lean();
      if (!settings) {
        // Default permissive view/inbox for standard allowed roles; management restricted to managers/MD
        if (capability === 'manage_accounts' || capability === 'manage_settings') {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: Only Managing Director, Director, or Administrator can manage Instagram accounts & settings.',
          });
        }
        return next();
      }

      const team = settings.teamSettings || {};
      if (Array.isArray(team.allowedRoles) && team.allowedRoles.length > 0) {
        if (!team.allowedRoles.includes(req.user.role)) {
          return res.status(403).json({
            success: false,
            message: `Forbidden: Role "${req.user.role}" does not have access to Instagram Automation.`,
          });
        }
      }

      const isSubordinate = [ROLES.EMPLOYEE, ROLES.MEDIATOR, ROLES.REFERRALS].includes(req.user.role);
      if (isSubordinate) {
        if (capability === 'manage_automations' && team.allowEmployeesManageAutomations === false) {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: Employee automation management is disabled in Instagram Team Settings.',
          });
        }
        if (capability === 'manage_inbox' && team.allowEmployeesManageInbox === false) {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: Employee inbox replies are disabled in Instagram Team Settings.',
          });
        }
        if (capability === 'publish_content' && team.allowEmployeesPublishContent === false) {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: Employee content publishing is disabled in Instagram Team Settings.',
          });
        }
      }

      if (capability === 'manage_accounts' || capability === 'manage_settings') {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Managing Instagram accounts or settings requires Managing Director, Director, or Admin role.',
        });
      }

      next();
    } catch (err) {
      next(err);
    }
  };
};

module.exports = {
  requireInstagramCapability,
};

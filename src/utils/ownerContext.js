const User = require('../models/User');
const { ROLES, isManagingDirectorRole } = require('../constants/roles');

/**
 * Resolve the authoritative Business Owner user ID for an organization.
 * Falls back to fallbackUserId if no explicit owner/MD record is found.
 */
const resolveOwnerIdForOrg = async (organizationId, fallbackUserId = null) => {
  if (!organizationId) {
    return fallbackUserId || null;
  }

  const activeOwner = await User.findOne({
    organizationId,
    role: { $in: [ROLES.OWNER, ROLES.MANAGING_DIRECTOR, 'md'] },
    isActive: true,
  })
    .sort({ createdAt: 1 })
    .select('_id')
    .lean();

  if (activeOwner?._id) {
    return activeOwner._id;
  }

  const anyOwner = await User.findOne({
    organizationId,
    role: { $in: [ROLES.OWNER, ROLES.MANAGING_DIRECTOR, 'md'] },
  })
    .sort({ createdAt: 1 })
    .select('_id')
    .lean();

  return anyOwner?._id || fallbackUserId || null;
};

/**
 * Derive authoritative tenant + owner context exclusively from the authenticated user (JWT).
 * Never trusts organizationId or ownerId supplied in request body/query.
 */
const resolveOwnerContext = async (user) => {
  if (!user || !user._id || !user.organizationId) {
    throw new Error('Authenticated user and organization context are required.');
  }

  const isOwnerRole = isManagingDirectorRole(user.role);
  const ownerId = isOwnerRole
    ? user._id
    : await resolveOwnerIdForOrg(user.organizationId, user._id);

  return {
    organizationId: user.organizationId,
    ownerId,
    userId: user._id,
    isOwnerRole,
  };
};

/**
 * Check whether the authenticated user has authority to manage Meta integration settings
 * (connect, disconnect, select pages/forms, subscribe webhooks, manual sync).
 * Follows LevoraLead role hierarchy: Owner / MD / Director (with module access) / legacy Admin.
 */
const canManageMetaConnection = (user) => {
  if (!user) return false;
  if (isManagingDirectorRole(user.role)) return true;
  if (user.role === ROLES.DIRECTOR || user.role === ROLES.ADMIN) return true;
  return false;
};

module.exports = {
  resolveOwnerIdForOrg,
  resolveOwnerContext,
  canManageMetaConnection,
};

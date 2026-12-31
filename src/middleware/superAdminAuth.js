const jwt = require('jsonwebtoken');
const SuperAdmin = require('../models/SuperAdmin');

const getSuperAdminJwtSecret = () => {
  return process.env.SUPERADMIN_JWT_SECRET || 'superadmin_secure_jwt_secret_key_2026_levoralead_production';
};

const SUPERADMIN_JWT_EXPIRES_IN = process.env.SUPERADMIN_JWT_EXPIRES_IN || '30d';

const signSuperAdminToken = (payload, options = {}) => {
  const secret = getSuperAdminJwtSecret();
  const defaultOptions = {
    expiresIn: SUPERADMIN_JWT_EXPIRES_IN,
    issuer: 'LevoraLead-SuperAdmin-System',
  };
  return jwt.sign(payload, secret, { ...defaultOptions, ...options });
};

const getSuperAdminTokenExpiresAt = (token) => {
  const decoded = jwt.decode(token);
  if (decoded && decoded.exp) {
    return new Date(decoded.exp * 1000).toISOString();
  }
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
};

const verifySuperAdminToken = (token) => {
  const secret = getSuperAdminJwtSecret();
  return jwt.verify(token, secret, {
    issuer: 'LevoraLead-SuperAdmin-System',
  });
};

const requireSuperAdminAuth = async (req, res, next) => {
  try {
    let token = null;

    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.query && req.query.token) {
      token = req.query.token;
    }

    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Super Admin authentication required. No token provided.',
      });
    }

    let decoded;
    try {
      decoded = verifySuperAdminToken(token);
    } catch (jwtErr) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired Super Admin session token. Please sign in again.',
      });
    }

    const superAdmin = await SuperAdmin.findById(decoded.superAdminId);

    if (!superAdmin) {
      return res.status(401).json({
        success: false,
        message: 'Super Admin account not found or access revoked.',
      });
    }

    if (!superAdmin.isEmailVerified) {
      return res.status(403).json({
        success: false,
        message: 'Super Admin email is not verified.',
        accountStatus: superAdmin.accountStatus,
      });
    }

    if (superAdmin.accountStatus !== 'active') {
      return res.status(403).json({
        success: false,
        message: `Super Admin account is ${superAdmin.accountStatus}. Access denied.`,
        accountStatus: superAdmin.accountStatus,
        reason: superAdmin.statusChangeReason || 'Account restricted by platform administrator',
      });
    }

    // Verify token version (session invalidation)
    if (decoded.tokenVersion && decoded.tokenVersion !== superAdmin.tokenVersion) {
      return res.status(401).json({
        success: false,
        message: 'Session has been invalidated. Please sign in again.',
      });
    }

    req.superAdmin = superAdmin;
    next();
  } catch (err) {
    console.error('[SuperAdminAuthMiddleware] Error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Internal server authentication error.',
    });
  }
};

const requireSuperAdminRole = (...roles) => {
  return (req, res, next) => {
    if (!req.superAdmin) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    if (!roles.includes(req.superAdmin.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden: Action requires one of roles: [${roles.join(', ')}]`,
      });
    }

    next();
  };
};

module.exports = {
  requireSuperAdminAuth,
  requireSuperAdminRole,
  signSuperAdminToken,
  verifySuperAdminToken,
  getSuperAdminTokenExpiresAt,
  SUPERADMIN_JWT_EXPIRES_IN,
};

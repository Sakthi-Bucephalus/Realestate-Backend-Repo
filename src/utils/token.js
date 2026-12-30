const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'estateflow_fallback_secret_key_development_only';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '30d';
const SESSION_DURATION_DAYS = 30;
const SESSION_MAX_AGE_MS = SESSION_DURATION_DAYS * 24 * 60 * 60 * 1000;

const signToken = (payload, options = {}) => {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN, ...options });
};

const verifyToken = (token) => {
  return jwt.verify(token, JWT_SECRET);
};

const getTokenExpiresAt = (token) => {
  const decoded = jwt.decode(token);
  if (decoded && decoded.exp) {
    return new Date(decoded.exp * 1000).toISOString();
  }
  return new Date(Date.now() + SESSION_MAX_AGE_MS).toISOString();
};

module.exports = {
  signToken,
  verifyToken,
  getTokenExpiresAt,
  JWT_EXPIRES_IN,
  SESSION_DURATION_DAYS,
  SESSION_MAX_AGE_MS,
};

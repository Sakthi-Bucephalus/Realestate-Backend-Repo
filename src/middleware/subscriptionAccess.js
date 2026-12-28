const Subscription = require('../models/Subscription');
const {
  getPlatformSettings,
  resolveEffectiveSubscriptionState,
} = require('../services/subscriptionService');

/**
 * Centralized Subscription Access Enforcement Middleware.
 * Applied to authenticated CRM operational routes AFTER requireAuth.
 * Never mounted on public Meta/Instagram webhooks, OAuth callbacks, or /api/subscription/*.
 */
const requireActiveSubscription = async (req, res, next) => {
  try {
    if (!req.user || !req.organizationId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.',
      });
    }

    const settings = await getPlatformSettings();
    if (!settings.globalSubscriptionEnforcement) {
      return next();
    }

    const sub = await Subscription.findOne({ organizationId: req.organizationId });

    // Backward compatibility: legacy or direct-fixture orgs without a Subscription document
    // do not receive an automatic trial and are not blocked unless a Subscription exists.
    if (!sub) {
      return next();
    }

    const state = await resolveEffectiveSubscriptionState(sub);
    if (!state.isAccessAllowed) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_EXPIRED',
        subscriptionExpired: true,
        subscriptionStatus: state.status,
        expiryDate: state.expiryDate,
        message:
          state.status === 'suspended'
            ? 'Your organization subscription is suspended. Please contact support or renew your plan.'
            : 'Your LevoraLead trial or subscription has expired. Please renew your subscription to continue accessing the platform.',
      });
    }

    req.subscriptionState = state;
    return next();
  } catch (err) {
    console.error('[SubscriptionAccess] Middleware error:', err.message);
    return next();
  }
};

module.exports = {
  requireActiveSubscription,
};

const express = require('express');
const router = express.Router();
const subscriptionController = require('../controllers/subscriptionController');
const { requireAuth } = require('../middleware/auth');

// Public plan info for registration/pricing pages
router.get('/public-config', subscriptionController.getPublicPlanConfig);

// Authenticated organization subscription endpoints (accessible even when expired!)
router.use(requireAuth);
router.get('/status', subscriptionController.getMySubscription);
router.get('/payments', subscriptionController.getMyPaymentHistory);
router.post('/payment-request', subscriptionController.submitPaymentRequest);

module.exports = router;

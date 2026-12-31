const express = require('express');
const router = express.Router();

const { requireSuperAdminAuth } = require('../../middleware/superAdminAuth');

// Controllers
const authCtrl = require('../../controllers/superadmin/superAdminAuthController');
const dashboardCtrl = require('../../controllers/superadmin/superAdminDashboardController');
const ownerCtrl = require('../../controllers/superadmin/superAdminOwnerController');
const subscriptionCtrl = require('../../controllers/superadmin/superAdminSubscriptionController');
const paymentCtrl = require('../../controllers/superadmin/superAdminPaymentController');
const entitlementCtrl = require('../../controllers/superadmin/superAdminEntitlementController');
const metaCtrl = require('../../controllers/superadmin/superAdminMetaController');
const auditCtrl = require('../../controllers/superadmin/superAdminAuditController');
const ticketCtrl = require('../../controllers/superadmin/superAdminTicketController');
const reportCtrl = require('../../controllers/superadmin/superAdminReportController');
const settingsCtrl = require('../../controllers/superadmin/superAdminSettingsController');
const monitoringCtrl = require('../../controllers/superadmin/superAdminMonitoringController');
const notificationCtrl = require('../../controllers/superadmin/superAdminNotificationController');

// 1. Public Authentication Endpoints
router.get('/auth/bootstrap-status', authCtrl.getBootstrapStatus);
router.post('/auth/bootstrap', authCtrl.bootstrap);
router.post('/auth/login', authCtrl.login);
router.post('/auth/verify-otp', authCtrl.verifyRegistrationOtp);
router.post('/auth/resend-otp', authCtrl.resendOtp);
router.post('/auth/forgot-password', authCtrl.forgotPassword);
router.post('/auth/verify-reset-otp', authCtrl.verifyResetOtp);
router.post('/auth/reset-password', authCtrl.resetPassword);

// 2. Protected Endpoints (Require Super Admin JWT)
router.use(requireSuperAdminAuth);

// Profile & Admin Management
router.get('/auth/me', authCtrl.getMe);
router.post('/auth/refresh', authCtrl.refreshToken);
router.put('/auth/profile', authCtrl.updateProfile);
router.post('/auth/profile-image', authCtrl.uploadProfileImage);
router.delete('/auth/profile-image', authCtrl.deleteProfileImage);
router.post('/auth/register', authCtrl.register);
router.post('/auth/logout', authCtrl.logout);

// Dashboard Analytics & Revenue
router.get('/dashboard/kpis', dashboardCtrl.getDashboardKpis);
router.get('/dashboard/charts', dashboardCtrl.getDashboardCharts);


// Owner 360, Paid Users, Free Trial Users, Onboarding & Access Control

// Owner 360, Paid Users, Free Trial Users, Onboarding, Cross-Tenant Users & Access Control

router.get('/owners', ownerCtrl.getOwners);
router.get('/owners/:id', ownerCtrl.getOwner360);
router.put('/owners/:id', ownerCtrl.updateOwner);
router.patch('/owners/:id/status', ownerCtrl.toggleOwnerStatus);
router.get('/owners/:id/employees', ownerCtrl.getOwnerEmployees);

router.patch('/owners/:id/employees/:employeeId/status', ownerCtrl.toggleEmployeeStatus);

router.patch('/owners/:id/employees/:employeeId/status', ownerCtrl.toggleEmployeeStatus);
router.get('/users', ownerCtrl.getAllUsers);


// Subscriptions & Trials
router.get('/subscriptions', subscriptionCtrl.getSubscriptions);
router.post('/subscriptions/extend-trial', subscriptionCtrl.extendTrial);
router.post('/subscriptions/expire-trial', subscriptionCtrl.expireTrial);
router.post('/subscriptions/activate', subscriptionCtrl.activateSubscription);
router.post('/subscriptions/status', subscriptionCtrl.toggleSubscriptionStatus);

// Payment Requests, Approvals, Rejections & Manual Ledger
router.get('/payments', paymentCtrl.getPayments);
router.post('/payments', paymentCtrl.recordPayment);
router.get('/payments/:id', paymentCtrl.getPaymentReceipt);
router.post('/payments/:id/approve', paymentCtrl.approvePayment);
router.post('/payments/:id/reject', paymentCtrl.rejectPayment);
router.patch('/payments/:id/status', paymentCtrl.updatePaymentStatus);

// Dynamic Subscription Settings, Local QR Upload & Notification Settings
router.get('/settings', settingsCtrl.getSettings);
router.put('/settings/subscription', settingsCtrl.updateSubscriptionSettings);
router.post('/settings/qr', settingsCtrl.uploadQrCode);
router.put('/settings/notifications', settingsCtrl.updateNotificationSettings);

// Platform Monitoring (Instagram Accounts, Facebook Accounts & Instant Forms, Automations, Health)
router.get('/monitoring/instagram-accounts', monitoringCtrl.getInstagramAccounts);
router.get('/monitoring/instagram-accounts/:accountId', monitoringCtrl.getInstagramAccountDetails);
router.get('/monitoring/facebook', monitoringCtrl.getFacebookMonitoring);
router.get('/monitoring/automations', monitoringCtrl.getAutomationMonitoring);
router.get('/monitoring/health', monitoringCtrl.getIntegrationHealth);

// Real-Time Notifications & Notification Center
router.get('/notifications/stream', notificationCtrl.streamNotifications);
router.get('/notifications', notificationCtrl.getNotifications);
router.patch('/notifications/:id/read', notificationCtrl.markRead);
router.post('/notifications/mark-all-read', notificationCtrl.markAllRead);

// Feature Entitlements & Facebook Module Access
router.get('/entitlements/owner/:ownerId', entitlementCtrl.getEntitlementsByOwner);
router.put('/entitlements/owner/:ownerId', entitlementCtrl.updateEntitlements);
router.patch('/entitlements/owner/:ownerId/facebook-toggle', entitlementCtrl.toggleFacebookModule);

// Facebook Meta Monitoring (Safe read, no secrets)
router.get('/meta/overview', metaCtrl.getGlobalMetaOverview);
router.get('/meta/status/:ownerId', metaCtrl.getMetaStatusByOwner);

// Activity Logs
router.get('/audit-logs', auditCtrl.getAuditLogs);
router.get('/audit-logs/owner/:ownerId', auditCtrl.getOwnerAuditTimeline);

// Support Tickets
router.get('/tickets', ticketCtrl.getTickets);
router.get('/tickets/:id', ticketCtrl.getTicketById);
router.post('/tickets/:id/reply', ticketCtrl.replyToTicket);
router.patch('/tickets/:id/status', ticketCtrl.updateTicketStatus);


// Reports & CSV Exports (Respect active filters)

// Reports & CSV Exports (Respect active filters)
router.get('/reports/summary', reportCtrl.getReportsSummary);

router.get('/reports/owners/export', reportCtrl.exportOwnersCsv);
router.get('/reports/payments/export', reportCtrl.exportPaymentsCsv);
router.get('/reports/employees/export', reportCtrl.exportEmployeesCsv);

module.exports = router;

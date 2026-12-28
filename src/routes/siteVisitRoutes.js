const express = require('express');
const router = express.Router();
const siteVisitController = require('../controllers/siteVisitController');
const gpsMonitoringController = require('../controllers/gpsMonitoringController');
const { requireAuth } = require('../middleware/auth');
const { requireActiveSubscription } = require('../middleware/subscriptionAccess');
const { requireModule, requirePermission } = require('../middleware/rbac');
const { MODULES } = require('../constants/modules');

router.use(requireAuth);
router.use(requireActiveSubscription);
router.use(requireModule(MODULES.SITE_VISITS));

// GPS Overview, History, Analytics, Map & Live Monitoring (mounted BEFORE /:id)
router.get('/assignees', requirePermission('site_visits.view'), siteVisitController.getAssignableEmployees);
router.get('/gps/stream', requirePermission('site_visits.view'), gpsMonitoringController.streamGpsMonitoring);
router.get('/gps/overview', requirePermission('site_visits.view'), gpsMonitoringController.getGpsOverviewAndAnalytics);
router.get('/gps/analytics', requirePermission('site_visits.view'), gpsMonitoringController.getGpsOverviewAndAnalytics);
router.get('/gps/monitoring', requirePermission('site_visits.view'), gpsMonitoringController.getLiveMonitoringFeed);
router.get('/gps/check-ins', requirePermission('site_visits.view'), gpsMonitoringController.getCheckInHistory);
router.get('/gps/check-outs', requirePermission('site_visits.view'), gpsMonitoringController.getCheckOutHistory);
router.get('/gps/map-records', requirePermission('site_visits.view'), gpsMonitoringController.getMapRecords);
router.get('/gps/visits/:id', requirePermission('site_visits.view'), gpsMonitoringController.getVisitGpsDetails);

// Site Visit Core CRUD & Lifecycle
router.get('/', requirePermission('site_visits.view'), siteVisitController.getSiteVisits);
router.post('/', requirePermission('site_visits.create'), siteVisitController.createSiteVisit);
router.get('/:id', requirePermission('site_visits.view'), siteVisitController.getSiteVisitById);
router.put('/:id', requirePermission('site_visits.edit'), siteVisitController.updateSiteVisit);
router.patch('/:id/assign', requirePermission('site_visits.edit'), siteVisitController.assignSiteVisit);
router.patch('/:id/reschedule', requirePermission('site_visits.edit'), siteVisitController.rescheduleSiteVisit);
router.patch('/:id/status', requirePermission('site_visits.edit'), siteVisitController.updateVisitStatus);
router.post('/:id/cancel', requirePermission('site_visits.edit'), siteVisitController.cancelSiteVisit);
router.post('/:id/outcome', requirePermission('site_visits.edit'), siteVisitController.submitVisitOutcome);
router.get('/:id/audit', requirePermission('site_visits.view'), siteVisitController.getSiteVisitAuditHistory);

// GPS Check-In, Check-Out & Manual Override
router.post('/:id/check-in', requirePermission('site_visits.edit'), siteVisitController.checkInSiteVisit);
router.post('/:id/check-out', requirePermission('site_visits.edit'), siteVisitController.checkOutSiteVisit);
router.post('/:id/gps-override', requirePermission('site_visits.edit'), siteVisitController.overrideGpsVerification);

module.exports = router;

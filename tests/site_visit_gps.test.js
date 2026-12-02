const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const Lead = require('../src/models/Lead');
const Property = require('../src/models/Property');
const SiteVisit = require('../src/models/SiteVisit');
const Notification = require('../src/models/Notification');
const RolePermission = require('../src/models/RolePermission');
const { ROLES } = require('../src/constants/roles');
const { MODULE_LIST } = require('../src/constants/modules');
const { DEFAULT_ROLE_PERMISSIONS } = require('../src/constants/permissions');
const { checkMissedSiteVisits } = require('../src/services/jobService');
const { setupTestDatabase } = require('./testHelper');

describe('LevoraLead GPS Site Visit Management & Live Monitoring Tests', () => {
  let orgA;
  let mdToken;
  let mediator1;
  let mediator1Token;
  let mediator2;
  let mediator2Token;
  let salesMgrToken;
  let otherOrgToken;
  let testLead;
  let propWithGps;
  let propWithoutGps;

  before(async () => {
    await connectDB();
    const base = await setupTestDatabase();
    orgA = base.org;
    propWithGps = base.property;

    const mdLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'owner@estateflow.com', password: 'Password@123' });
    mdToken = mdLogin.body.token;

    // Create Sales Manager, two Mediators in Org A
    await User.create({
      organizationId: orgA._id,
      firstName: 'Sales',
      lastName: 'Manager',
      email: 'sm@estateflow.com',
      password: 'Password@123',
      role: ROLES.SALES_MANAGER,
      zone: 'North',
      team: 'Alpha',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });

    mediator1 = await User.create({
      organizationId: orgA._id,
      firstName: 'Arjun',
      lastName: 'Mediator',
      email: 'med1@estateflow.com',
      password: 'Password@123',
      role: ROLES.MEDIATOR,
      zone: 'North',
      team: 'Alpha',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });

    mediator2 = await User.create({
      organizationId: orgA._id,
      firstName: 'Priya',
      lastName: 'Mediator',
      email: 'med2@estateflow.com',
      password: 'Password@123',
      role: ROLES.MEDIATOR,
      zone: 'South',
      team: 'Beta',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });

    const [smLogin, m1Login, m2Login] = await Promise.all([
      request(app).post('/api/auth/login').send({ email: 'sm@estateflow.com', password: 'Password@123' }),
      request(app).post('/api/auth/login').send({ email: 'med1@estateflow.com', password: 'Password@123' }),
      request(app).post('/api/auth/login').send({ email: 'med2@estateflow.com', password: 'Password@123' }),
    ]);

    salesMgrToken = smLogin.body.token;
    mediator1Token = m1Login.body.token;
    mediator2Token = m2Login.body.token;

    // Second organization for tenant isolation test
    const orgB = await Organization.create({
      name: 'Other Realty Org',
      email: 'other@realty.com',
      enabledModules: MODULE_LIST,
    });
    const orgBUser = await User.create({
      organizationId: orgB._id,
      firstName: 'Other',
      lastName: 'MD',
      email: 'other-md@realty.com',
      password: 'Password@123',
      role: ROLES.MANAGING_DIRECTOR,
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });
    for (const [role, config] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.create({
        organizationId: orgB._id,
        role,
        allowedModules: config.modules,
        allowedPermissions: config.permissions,
        updatedBy: orgBUser._id,
      });
    }
    const orgBLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'other-md@realty.com', password: 'Password@123' });
    otherOrgToken = orgBLogin.body.token;

    testLead = await Lead.create({
      organizationId: orgA._id,
      leadCode: 'EF-LD-TEST-0001',
      name: 'Vikram Lead',
      phone: '+91 98111 22334',
      assignedTo: mediator1._id,
      zone: 'North',
      team: 'Alpha',
    });

    propWithoutGps = await Property.create({
      organizationId: orgA._id,
      propertyCode: 'EF-PLT-TEST-0002',
      title: 'Unconfigured Plot 202',
      propertyType: 'Residential Plot',
      unitNumber: 'Plot-202',
      area: { value: 1500, unit: 'sq.ft' },
      pricing: { basePrice: 3000000 },
      status: 'Available',
    });
  });

  after(async () => {
    await disconnectDB();
  });

  test('1. Property GPS Configuration with Audit History & Role Protection', async () => {
    // Mediator should be forbidden from configuring property GPS
    const medRes = await request(app)
      .patch(`/api/properties/${propWithGps._id}/gps`)
      .set('Authorization', `Bearer ${mediator1Token}`)
      .send({ latitude: 17.385, longitude: 78.4867 });
    assert.equal(medRes.status, 403);

    // MD configures property GPS coordinates
    const mdRes = await request(app)
      .patch(`/api/properties/${propWithGps._id}/gps`)
      .set('Authorization', `Bearer ${mdToken}`)
      .send({
        latitude: 17.385044,
        longitude: 78.486671,
        geofenceRadiusMeters: 100,
        address: 'Jubilee Hills Road No 12',
        reason: 'Initial boundary survey',
      });

    assert.equal(mdRes.status, 200);
    assert.equal(mdRes.body.data.location.coordinates.latitude, 17.385044);
    assert.equal(mdRes.body.data.location.geofenceRadiusMeters, 100);
    assert.equal(mdRes.body.data.location.gpsHistory.length, 1);
  });

  test('2. Schedule Site Visit from Lead & Verify Assignees Endpoint for Sales Manager', async () => {
    // Sales Manager has no HR module, yet can fetch scoped assignees for Site Visits
    const assigneesRes = await request(app)
      .get('/api/site-visits/assignees')
      .set('Authorization', `Bearer ${salesMgrToken}`);
    assert.equal(assigneesRes.status, 200);
    assert.ok(assigneesRes.body.data.some((u) => String(u._id) === String(mediator1._id)));

    const createRes = await request(app)
      .post('/api/site-visits')
      .set('Authorization', `Bearer ${salesMgrToken}`)
      .send({
        leadId: testLead._id,
        propertyId: propWithGps._id,
        assignedTo: mediator1._id,
        scheduledTime: new Date(Date.now() + 3600000).toISOString(),
        purpose: 'Plot Boundary Walkthrough',
        instructions: 'Meet at main gate and show corner plot markers.',
      });

    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.data.visitorName, 'Vikram Lead');
    assert.equal(createRes.body.data.visitorPhone, '+91 98111 22334');
    assert.equal(createRes.body.data.status, 'Scheduled');
    assert.equal(createRes.body.data.purpose, 'Plot Boundary Walkthrough');
  });

  test('3. Explicit GPS Check-In, Geofence Verification, Duplicate Prevention & Check-Out', async () => {
    const createRes = await request(app)
      .post('/api/site-visits')
      .set('Authorization', `Bearer ${mdToken}`)
      .send({
        leadId: testLead._id,
        propertyId: propWithGps._id,
        assignedTo: mediator1._id,
        scheduledTime: new Date().toISOString(),
      });
    const visitId = createRes.body.data._id;

    // Checkout before check-in must fail
    const earlyOut = await request(app)
      .post(`/api/site-visits/${visitId}/check-out`)
      .set('Authorization', `Bearer ${mediator1Token}`)
      .send({ latitude: 17.38505, longitude: 78.48668, accuracy: 12 });
    assert.equal(earlyOut.status, 400);

    // Wrong employee check-in must fail with 403
    const wrongEmpIn = await request(app)
      .post(`/api/site-visits/${visitId}/check-in`)
      .set('Authorization', `Bearer ${mediator2Token}`)
      .send({ latitude: 17.38505, longitude: 78.48668, accuracy: 12 });
    assert.equal(wrongEmpIn.status, 403);

    // Valid Check-In within 100m geofence (even if client tries to send fake verificationStatus)
    const checkInRes = await request(app)
      .post(`/api/site-visits/${visitId}/check-in`)
      .set('Authorization', `Bearer ${mediator1Token}`)
      .send({
        latitude: 17.3851,
        longitude: 78.4867,
        accuracy: 15,
        verificationStatus: 'Fake Status Ignored',
      });
    assert.equal(checkInRes.status, 200);
    assert.equal(checkInRes.body.data.status, 'Checked In');
    assert.equal(checkInRes.body.data.checkIn.verificationStatus, 'GPS Verified');
    assert.ok(checkInRes.body.data.checkIn.distanceFromProperty <= 100);
    assert.ok(checkInRes.body.data.checkIn.serverTimestamp);

    // Duplicate Check-In must fail with 409
    const dupCheckIn = await request(app)
      .post(`/api/site-visits/${visitId}/check-in`)
      .set('Authorization', `Bearer ${mediator1Token}`)
      .send({ latitude: 17.3851, longitude: 78.4867, accuracy: 15 });
    assert.equal(dupCheckIn.status, 409);

    // Explicit Check-Out outside geofence (approx ~450m away)
    const checkOutRes = await request(app)
      .post(`/api/site-visits/${visitId}/check-out`)
      .set('Authorization', `Bearer ${mediator1Token}`)
      .send({ latitude: 17.389, longitude: 78.4867, accuracy: 20 });
    assert.equal(checkOutRes.status, 200);
    assert.equal(checkOutRes.body.data.status, 'Completed');
    assert.equal(checkOutRes.body.data.checkOut.verificationStatus, 'Outside Property Location');
    assert.equal(checkOutRes.body.data.lastKnownLocation.source, 'CHECK_OUT');
    assert.ok(typeof checkOutRes.body.data.durationMinutes === 'number');

    // Duplicate Check-Out must fail with 409
    const dupCheckOut = await request(app)
      .post(`/api/site-visits/${visitId}/check-out`)
      .set('Authorization', `Bearer ${mediator1Token}`)
      .send({ latitude: 17.389, longitude: 78.4867, accuracy: 20 });
    assert.equal(dupCheckOut.status, 409);

    // Submit Visit Outcome after Check-Out
    const outcomeRes = await request(app)
      .post(`/api/site-visits/${visitId}/outcome`)
      .set('Authorization', `Bearer ${mediator1Token}`)
      .send({
        outcome: 'Highly Interested',
        customerRequirements: 'Corner east-facing plot',
        feedbackNotes: 'Customer liked approach road',
        nextFollowUpDate: new Date(Date.now() + 86400000).toISOString(),
      });
    assert.equal(outcomeRes.status, 200);
    assert.equal(outcomeRes.body.data.outcome, 'Highly Interested');

    // Manual GPS Override by MD retains original verification status in audit log
    const overrideRes = await request(app)
      .post(`/api/site-visits/${visitId}/gps-override`)
      .set('Authorization', `Bearer ${mdToken}`)
      .send({
        target: 'checkOut',
        updatedStatus: 'GPS Verified',
        reason: 'Customer requested drop-off at main highway gate',
      });
    assert.equal(overrideRes.status, 200);
    assert.equal(overrideRes.body.data.checkOut.verificationStatus, 'Manually Overridden');
    assert.equal(overrideRes.body.data.checkOut.originalVerificationStatus, 'Outside Property Location');

    // Audit History check
    const auditRes = await request(app)
      .get(`/api/site-visits/${visitId}/audit`)
      .set('Authorization', `Bearer ${mdToken}`);
    assert.equal(auditRes.status, 200);
    assert.ok(auditRes.body.data.length >= 4);
  });

  test('4. Unconfigured Property GPS, Poor Accuracy, and Permission Denied Fallbacks', async () => {
    const v1 = await request(app)
      .post('/api/site-visits')
      .set('Authorization', `Bearer ${mdToken}`)
      .send({
        visitorName: 'Client Unconfigured',
        visitorPhone: '+91 90000 11111',
        propertyId: propWithoutGps._id,
        assignedTo: mediator2._id,
        scheduledTime: new Date().toISOString(),
      });
    const in1 = await request(app)
      .post(`/api/site-visits/${v1.body.data._id}/check-in`)
      .set('Authorization', `Bearer ${mediator2Token}`)
      .send({ latitude: 17.385, longitude: 78.4867, accuracy: 18 });
    assert.equal(in1.status, 200);
    assert.equal(in1.body.data.checkIn.verificationStatus, 'Property GPS Not Configured');

    const v2 = await request(app)
      .post('/api/site-visits')
      .set('Authorization', `Bearer ${mdToken}`)
      .send({
        visitorName: 'Client Poor Accuracy',
        visitorPhone: '+91 90000 22222',
        propertyId: propWithGps._id,
        assignedTo: mediator2._id,
        scheduledTime: new Date().toISOString(),
      });
    const in2 = await request(app)
      .post(`/api/site-visits/${v2.body.data._id}/check-in`)
      .set('Authorization', `Bearer ${mediator2Token}`)
      .send({ latitude: 17.38505, longitude: 78.48668, accuracy: 450 });
    assert.equal(in2.status, 200);
    assert.equal(in2.body.data.checkIn.verificationStatus, 'Poor GPS Accuracy');

    const v3 = await request(app)
      .post('/api/site-visits')
      .set('Authorization', `Bearer ${mdToken}`)
      .send({
        visitorName: 'Client Denied GPS',
        visitorPhone: '+91 90000 33333',
        propertyId: propWithGps._id,
        assignedTo: mediator2._id,
        scheduledTime: new Date().toISOString(),
      });
    const in3 = await request(app)
      .post(`/api/site-visits/${v3.body.data._id}/check-in`)
      .set('Authorization', `Bearer ${mediator2Token}`)
      .send({ gpsError: 'PERMISSION_DENIED', errorMessage: 'User denied geolocation' });
    assert.equal(in3.status, 200);
    assert.equal(in3.body.data.checkIn.verificationStatus, 'GPS Permission Denied');
    assert.equal(in3.body.data.checkIn.captured, false);
  });

  test('5. Live Monitoring, History, Analytics, RBAC & Tenant Isolation', async () => {
    // Mediator blocked from Live Monitoring
    const medMon = await request(app)
      .get('/api/site-visits/gps/monitoring')
      .set('Authorization', `Bearer ${mediator1Token}`);
    assert.equal(medMon.status, 403);

    // MD can access Live Monitoring, Overview, Check-in History, Check-out History, Map Records
    const [monRes, ovRes, inHistRes, outHistRes, mapRes] = await Promise.all([
      request(app).get('/api/site-visits/gps/monitoring').set('Authorization', `Bearer ${mdToken}`),
      request(app).get('/api/site-visits/gps/overview').set('Authorization', `Bearer ${mdToken}`),
      request(app).get('/api/site-visits/gps/check-ins').set('Authorization', `Bearer ${mdToken}`),
      request(app).get('/api/site-visits/gps/check-outs').set('Authorization', `Bearer ${mdToken}`),
      request(app).get('/api/site-visits/gps/map-records').set('Authorization', `Bearer ${mdToken}`),
    ]);

    assert.equal(monRes.status, 200);
    assert.ok(monRes.body.data.length >= 4);
    assert.equal(ovRes.status, 200);
    assert.ok(ovRes.body.data.complianceScore.scheduledVisits >= 4);
    assert.equal(inHistRes.status, 200);
    assert.ok(inHistRes.body.data.length >= 4);
    assert.equal(outHistRes.status, 200);
    assert.ok(outHistRes.body.data.length >= 1);
    assert.equal(mapRes.status, 200);
    assert.ok(mapRes.body.data.properties.length >= 2);

    // Mediator check-in history cannot be bypassed via employeeSearch for another mediator
    const med1Hist = await request(app)
      .get('/api/site-visits/gps/check-ins?employeeSearch=Priya')
      .set('Authorization', `Bearer ${mediator1Token}`);
    assert.equal(med1Hist.status, 200);
    assert.equal(med1Hist.body.data.length, 0);

    // Tenant isolation: Org B MD cannot see Org A monitoring data
    const orgBMon = await request(app)
      .get('/api/site-visits/gps/monitoring')
      .set('Authorization', `Bearer ${otherOrgToken}`);
    assert.equal(orgBMon.status, 200);
    assert.equal(orgBMon.body.data.length, 0);
  });

  test('6. Missed Site Visit Automated Alert & Deduplication', async () => {
    const overdueVisit = await SiteVisit.create({
      organizationId: orgA._id,
      visitCode: 'EF-VIS-MISSED-001',
      visitorName: 'Overdue Client',
      visitorPhone: '+91 97777 88888',
      propertyId: propWithGps._id,
      assignedTo: mediator1._id,
      scheduledTime: new Date(Date.now() - 3 * 3600 * 1000),
      status: 'Scheduled',
    });

    const count1 = await checkMissedSiteVisits(60);
    assert.ok(count1 >= 1);

    const updated = await SiteVisit.findById(overdueVisit._id).lean();
    assert.equal(updated.status, 'Missed');
    assert.equal(updated.missedAlertSent, true);

    const notifCountBefore = await Notification.countDocuments({
      organizationId: orgA._id,
      type: 'site_visit_missed',
      'metadata.visitId': overdueVisit._id,
    });
    assert.ok(notifCountBefore >= 1);

    // Second run must NOT create duplicate missed alerts
    const count2 = await checkMissedSiteVisits(60);
    assert.equal(count2, 0);
    const notifCountAfter = await Notification.countDocuments({
      organizationId: orgA._id,
      type: 'site_visit_missed',
      'metadata.visitId': overdueVisit._id,
    });
    assert.equal(notifCountAfter, notifCountBefore);
  });
});

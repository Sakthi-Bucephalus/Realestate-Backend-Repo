const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const mongoose = require('mongoose');

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const { signSuperAdminToken } = require('../src/middleware/superAdminAuth');
const { signToken } = require('../src/utils/token');
const SuperAdmin = require('../src/models/SuperAdmin');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const Subscription = require('../src/models/Subscription');
const SubscriptionPayment = require('../src/models/SubscriptionPayment');
const PlatformSettings = require('../src/models/PlatformSettings');
const InstagramAccount = require('../src/models/InstagramAccount');
const InstagramAutomation = require('../src/models/InstagramAutomation');
const MetaConnection = require('../src/models/MetaConnection');
const Notification = require('../src/models/Notification');
const SuperAdminNotification = require('../src/models/SuperAdminNotification');
const SuperAdminAuditLog = require('../src/models/SuperAdminAuditLog');
const {
  provisionNewOwnerTrial,
  checkSubscriptionRemindersAndExpiries,
} = require('../src/services/subscriptionService');
const { emitSuperAdminNotification } = require('../src/services/superAdminNotificationService');
const { fromIstParts, toIstWallClock } = require('../src/utils/istDate');
const { SUBSCRIPTION_UPLOAD_ROOT } = require('../src/services/uploadService');

// Valid 1x1 transparent PNG
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('LevoraLead Super Admin, Subscription, Onboarding & Monitoring Integration Suite', () => {
  let superAdmin;
  let superAdminToken;

  let trialOrg;
  let trialOwner;
  let trialOwnerToken;
  let empA;
  let empAToken;
  let empB;
  let empBToken;

  let secondOrg;
  let secondOwner;

  let createdUploadPaths = [];

  before(async () => {
    await connectDB();

    superAdmin = await SuperAdmin.create({
      fullName: 'Sakthivel Rajendran',
      email: `sa.test.${Date.now()}@levoralead.in`,
      password: 'StrongPassword@123',
      role: 'super_admin',
      isEmailVerified: true,
      accountStatus: 'active',
    });

    superAdminToken = signSuperAdminToken({
      superAdminId: superAdmin._id,
      email: superAdmin.email,
      role: superAdmin.role,
      tokenVersion: superAdmin.tokenVersion || 1,
    });
  });

  after(async () => {
    // Clean up test upload files created under uploads/subscription
    for (const relPath of createdUploadPaths) {
      try {
        const cleaned = String(relPath).replace(/^\/uploads\/subscription\/?/, '');
        const full = path.join(SUBSCRIPTION_UPLOAD_ROOT, cleaned);
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch (_) {}
    }
    await disconnectDB();
  });

  test('1. Public plan config defaults to 30-day free trial and allows Super Admin dynamic updates', async () => {
    const pubRes = await request(app).get('/api/subscription/public-config');
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.body.data.freeTrialDays, 30);

    const updRes = await request(app)
      .put('/api/superadmin/settings/subscription')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        planName: 'LevoraLead Pro Suite',
        price: 1999,
        durationUnit: 'days',
        durationValue: 30,
        freeTrialDays: 30,
        globalSubscriptionEnforcement: true,
        paymentInstructions: 'Scan UPI QR and enter exact 12-digit UTR.',
      });

    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.data.planName, 'LevoraLead Pro Suite');
    assert.equal(updRes.body.data.price, 1999);
    assert.equal(updRes.body.data.globalSubscriptionEnforcement, true);
  });

  test('2. New Owner registration automatically provisions a 30-day free trial once & emits notification', async () => {
    const regEmail = `trialowner.${Date.now()}@levora.test`;
    const bootRes = await request(app)
      .post('/api/auth/bootstrap')
      .send({
        firstName: 'Arjun',
        lastName: 'Builder',
        officialEmail: regEmail,
        phone: '+919876543210',
        password: 'Password@123',
        organizationName: 'Arjun Realty Corp',
      });

    assert.equal(bootRes.status, 201);
    assert.equal(bootRes.body.success, true);
    assert.ok(bootRes.body.token);
    assert.ok(bootRes.body.user.subscription);
    assert.equal(bootRes.body.user.subscription.status, 'trial');
    assert.ok(bootRes.body.user.subscription.remainingDays >= 29);

    trialOwnerToken = bootRes.body.token;
    const bootOwnerId = bootRes.body.user.id || bootRes.body.user._id;
    trialOwner = await User.findById(bootOwnerId);
    const bootOrgId = bootRes.body.user.organizationId?._id || bootRes.body.user.organizationId;
    trialOrg = await Organization.findById(bootOrgId);
    assert.equal(trialOrg.hasUsedFreeTrial, true);

    // Duplicate trial provisioning must be prevented
    const dupResult = await provisionNewOwnerTrial({
      organizationId: trialOrg._id,
      ownerId: trialOwner._id,
    });
    assert.equal(dupResult.created, false);
    assert.equal(dupResult.reason, 'Subscription already exists');

    // Create two employees under trialOrg inheriting Owner subscription
    empA = await User.create({
      organizationId: trialOrg._id,
      firstName: 'Kiran',
      lastName: 'Agent',
      email: `empa.${Date.now()}@levora.test`,
      password: 'Password@123',
      role: 'mediator',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });
    empB = await User.create({
      organizationId: trialOrg._id,
      firstName: 'Meera',
      lastName: 'Manager',
      email: `empb.${Date.now()}@levora.test`,
      password: 'Password@123',
      role: 'sales_manager',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });
    empAToken = signToken({ userId: empA._id, organizationId: trialOrg._id, role: empA.role, tokenVersion: empA.tokenVersion });
    empBToken = signToken({ userId: empB._id, organizationId: trialOrg._id, role: empB.role, tokenVersion: empB.tokenVersion });

    // Employees have active CRM access during Owner trial
    const leadsRes = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${empAToken}`);
    assert.equal(leadsRes.status, 200);
  });

  test('3. Legacy organization without Subscription doc stays accessible and does NOT get auto-trial', async () => {
    const legacyOrg = await Organization.create({
      name: 'Legacy Org Without Sub',
      slug: `legacy-${Date.now()}`,
      email: `legacyorg.${Date.now()}@levora.test`,
      isActive: true,
    });
    const legacyUser = await User.create({
      organizationId: legacyOrg._id,
      firstName: 'Legacy',
      lastName: 'Owner',
      email: `legacy.${Date.now()}@levora.test`,
      password: 'Password@123',
      role: 'owner',
      isActive: true,
      accountStatus: 'active',
    });
    const legacyToken = signToken({ userId: legacyUser._id, organizationId: legacyOrg._id, role: 'owner', tokenVersion: 1 });

    const res = await request(app).get('/api/leads').set('Authorization', `Bearer ${legacyToken}`);
    assert.equal(res.status, 200);
    const subCount = await Subscription.countDocuments({ organizationId: legacyOrg._id });
    assert.equal(subCount, 0);
  });

  test('4. Local QR code upload validates magic bytes, serves statically, and safely replaces old file', async () => {
    // Reject non-image payload
    const badRes = await request(app)
      .post('/api/superadmin/settings/qr')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ qrBase64: Buffer.from('not-an-image-script').toString('base64') });
    assert.equal(badRes.status, 400);

    // Upload first valid PNG
    const qr1Res = await request(app)
      .post('/api/superadmin/settings/qr')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ qrBase64: `data:image/png;base64,${SAMPLE_PNG_BASE64}` });
    assert.equal(qr1Res.status, 201);
    const qr1Path = qr1Res.body.data.qrCodePath;
    assert.ok(qr1Path.startsWith('/uploads/subscription/qr/'));
    createdUploadPaths.push(qr1Path);

    // Verify QR file is served by Express static middleware
    const staticRes = await request(app).get(qr1Path);
    assert.equal(staticRes.status, 200);

    // Replace QR with a second PNG -> old file must be removed
    const qr2Res = await request(app)
      .post('/api/superadmin/settings/qr')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ qrBase64: SAMPLE_PNG_BASE64 });
    assert.equal(qr2Res.status, 201);
    const qr2Path = qr2Res.body.data.qrCodePath;
    assert.notEqual(qr2Path, qr1Path);
    createdUploadPaths.push(qr2Path);

    const oldFileCheck = await request(app).get(qr1Path);
    assert.equal(oldFileCheck.status, 404);
    const newFileCheck = await request(app).get(qr2Path);
    assert.equal(newFileCheck.status, 200);
  });

  test('5. Subscription reminder scheduler creates idempotent notifications before expiry', async () => {
    const sub = await Subscription.findOne({ organizationId: trialOrg._id });
    // Set trial expiry to ~5 days ahead so default 5-day reminder matches
    sub.trialEndDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000 - 60 * 1000);
    await sub.save();

    await checkSubscriptionRemindersAndExpiries();
    const firstNotifs = await Notification.find({
      organizationId: trialOrg._id,
      type: 'subscription_expiry_reminder',
    }).lean();
    assert.ok(firstNotifs.length >= 1, 'Reminder notification should be created');

    // Run again immediately -> must not create duplicates
    await checkSubscriptionRemindersAndExpiries();
    const secondNotifs = await Notification.find({
      organizationId: trialOrg._id,
      type: 'subscription_expiry_reminder',
    }).lean();
    assert.equal(secondNotifs.length, firstNotifs.length);

    // Topbar / subscription status returns active reminder
    const statusRes = await request(app)
      .get('/api/subscription/status')
      .set('Authorization', `Bearer ${trialOwnerToken}`);
    assert.equal(statusRes.status, 200);
    assert.ok(statusRes.body.data.activeReminder);
  });

  test('6. Expired subscription locks CRM routes, allows payment submission, blocks pending/rejected unlock, prevents dup UTR', async () => {
    // Expire trialOrg's trial
    await Subscription.updateOne(
      { organizationId: trialOrg._id },
      { $set: { trialEndDate: new Date(Date.now() - 2 * 60 * 60 * 1000) } }
    );

    // CRM route must now return 403 SUBSCRIPTION_EXPIRED
    const lockedRes = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${trialOwnerToken}`);
    assert.equal(lockedRes.status, 403);
    assert.equal(lockedRes.body.code, 'SUBSCRIPTION_EXPIRED');

    // Subscription status screen remains reachable with QR URL
    const subStatusRes = await request(app)
      .get('/api/subscription/status')
      .set('Authorization', `Bearer ${trialOwnerToken}`);
    assert.equal(subStatusRes.status, 200);
    assert.equal(subStatusRes.body.data.isExpired, true);
    assert.ok(subStatusRes.body.data.planConfig.qrCodePath);

    // Submit payment #1 (will be rejected)
    const pay1Res = await request(app)
      .post('/api/subscription/payment-request')
      .set('Authorization', `Bearer ${trialOwnerToken}`)
      .send({
        transactionReference: 'UTR-REJECT-1001',
        amount: 1999,
        paymentProofBase64: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
      });
    assert.equal(pay1Res.status, 201);
    assert.equal(pay1Res.body.data.status, 'pending');
    if (pay1Res.body.data.paymentProofUrl) {
      createdUploadPaths.push(pay1Res.body.data.paymentProofUrl);
    }

    // Duplicate UTR blocked while pending
    const dupUtrRes = await request(app)
      .post('/api/subscription/payment-request')
      .set('Authorization', `Bearer ${trialOwnerToken}`)
      .send({ transactionReference: 'utr-reject-1001', amount: 1999 });
    assert.equal(dupUtrRes.status, 409);

    // Pending payment must NOT unlock CRM
    const stillLocked = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${empAToken}`);
    assert.equal(stillLocked.status, 403);

    // Rejection requires a valid reason
    const badReject = await request(app)
      .post(`/api/superadmin/payments/${pay1Res.body.data._id}/reject`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ reason: 'no' });
    assert.equal(badReject.status, 400);

    // Reject payment #1 cleanly
    const rejectRes = await request(app)
      .post(`/api/superadmin/payments/${pay1Res.body.data._id}/reject`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ reason: 'Bank statement does not show this UTR credit.' });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.body.data.status, 'rejected');

    // Rejected payment must NOT unlock CRM
    const stillLockedAfterReject = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${trialOwnerToken}`);
    assert.equal(stillLockedAfterReject.status, 403);

    // Submit payment #2 (will be approved)
    const pay2Res = await request(app)
      .post('/api/subscription/payment-request')
      .set('Authorization', `Bearer ${trialOwnerToken}`)
      .send({
        transactionReference: 'UTR-VALID-2002',
        amount: 1999,
      });
    assert.equal(pay2Res.status, 201);

    // Approve payment #2 -> activates immediately
    const approveRes = await request(app)
      .post(`/api/superadmin/payments/${pay2Res.body.data._id}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ notes: 'Verified in bank statement' });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.data.payment.status, 'confirmed');
    assert.equal(approveRes.body.data.subscription.status, 'active');

    // Duplicate approval must be prevented (409)
    const dupApproveRes = await request(app)
      .post(`/api/superadmin/payments/${pay2Res.body.data._id}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ notes: 'Retry' });
    assert.equal(dupApproveRes.status, 409);

    // CRM is now unlocked for Owner & Employees!
    const unlockedRes = await request(app)
      .get('/api/leads')
      .set('Authorization', `Bearer ${empAToken}`);
    assert.equal(unlockedRes.status, 200);

    // Early renewal while subscription is active preserves remaining days!
    const activeSubBefore = await Subscription.findOne({ organizationId: trialOrg._id }).lean();
    const prevExpiryMs = new Date(activeSubBefore.subscriptionEndDate).getTime();

    const pay3Res = await request(app)
      .post('/api/subscription/payment-request')
      .set('Authorization', `Bearer ${trialOwnerToken}`)
      .send({ transactionReference: 'UTR-EARLY-3003', amount: 1999 });
    assert.equal(pay3Res.status, 201);

    const earlyApproveRes = await request(app)
      .post(`/api/superadmin/payments/${pay3Res.body.data._id}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ notes: 'Early renewal verified' });
    assert.equal(earlyApproveRes.status, 200);

    const appliedStartMs = new Date(earlyApproveRes.body.data.appliedStartDate).getTime();
    const appliedEndMs = new Date(earlyApproveRes.body.data.appliedEndDate).getTime();
    assert.equal(appliedStartMs, prevExpiryMs, 'Next period must start immediately after current expiry');
    assert.ok(appliedEndMs > prevExpiryMs + 25 * 24 * 60 * 60 * 1000, 'New expiry must add 30 days on top of previous expiry');
  });

  test('7. Revenue Analytics counts ONLY confirmed/approved payments and excludes pending & rejected', async () => {
    // Submit a pending payment from another org so we have pending + rejected + confirmed
    secondOrg = await Organization.create({
      name: 'Second Realty Co',
      slug: `second-${Date.now()}`,
      email: `secondorg.${Date.now()}@levora.test`,
      isActive: true,
    });
    secondOwner = await User.create({
      organizationId: secondOrg._id,
      firstName: 'Second',
      lastName: 'Owner',
      email: `second.${Date.now()}@levora.test`,
      password: 'Password@123',
      role: 'owner',
      isActive: true,
      accountStatus: 'active',
    });
    await Subscription.create({
      organizationId: secondOrg._id,
      ownerId: secondOwner._id,
      planName: '30_DAY_FREE_TRIAL',
      status: 'trial',
      trialStartDate: new Date(),
      trialEndDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      hasUsedFreeTrial: true,
    });
    await SubscriptionPayment.create({
      organizationId: secondOrg._id,
      ownerId: secondOwner._id,
      paymentReference: `PAY-PEND-${Date.now()}`,
      transactionReference: `UTRPEND${Date.now()}`,
      amount: 5000,
      paymentMethod: 'UPI',
      status: 'pending',
      source: 'customer_qr',
      paymentDate: new Date(),
    });

    const kpiRes = await request(app)
      .get('/api/superadmin/dashboard/kpis')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(kpiRes.status, 200);

    const kpis = kpiRes.body.data.kpis;
    // Two confirmed payments of 1999 = 3998; rejected (1999) and pending (5000) must NOT be in revenue
    assert.equal(kpis.totalRevenue, 3998);
    assert.equal(kpis.pendingAmount, 5000);
    assert.equal(kpis.pendingCount, 1);
    assert.ok(kpis.rejectedCount >= 1);
  });

  test('8. Individual Employee blocking isolates access and persists across Owner unblock; Owner block overrides all', async () => {
    // 1. Individually block Employee A
    const blockEmpARes = await request(app)
      .patch(`/api/superadmin/owners/${trialOrg._id}/employees/${empA._id}/status`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ action: 'block', reason: 'Suspicious lead export activity' });
    assert.equal(blockEmpARes.status, 200);

    // Employee A blocked, Employee B and Owner unaffected
    const empALeads = await request(app).get('/api/leads').set('Authorization', `Bearer ${empAToken}`);
    assert.equal(empALeads.status, 403);
    const empBLeads = await request(app).get('/api/leads').set('Authorization', `Bearer ${empBToken}`);
    assert.equal(empBLeads.status, 200);
    const ownerLeads = await request(app).get('/api/leads').set('Authorization', `Bearer ${trialOwnerToken}`);
    assert.equal(ownerLeads.status, 200);

    // 2. Block Owner -> Employee B and Owner both lose access
    const blockOwnerRes = await request(app)
      .patch(`/api/superadmin/owners/${trialOrg._id}/status`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ action: 'block', reason: 'Compliance investigation hold' });
    assert.equal(blockOwnerRes.status, 200);

    const ownerBlockedLeads = await request(app).get('/api/leads').set('Authorization', `Bearer ${trialOwnerToken}`);
    assert.equal(ownerBlockedLeads.status, 403);
    const empBBlockedLeads = await request(app).get('/api/leads').set('Authorization', `Bearer ${empBToken}`);
    assert.equal(empBBlockedLeads.status, 403);

    // 3. Unblock Owner -> Owner and Employee B can log in & access CRM, Employee A MUST STAY BLOCKED!
    const unblockOwnerRes = await request(app)
      .patch(`/api/superadmin/owners/${trialOrg._id}/status`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ action: 'unblock', reason: 'Compliance verification completed' });
    assert.equal(unblockOwnerRes.status, 200);

    const ownerRelogin = await request(app)
      .post('/api/auth/login')
      .send({ email: trialOwner.email, password: 'Password@123' });
    assert.equal(ownerRelogin.status, 200);
    trialOwnerToken = ownerRelogin.body.token;

    const empBRelogin = await request(app)
      .post('/api/auth/login')
      .send({ email: empB.email, password: 'Password@123' });
    assert.equal(empBRelogin.status, 200);
    empBToken = empBRelogin.body.token;

    const empARelogin = await request(app)
      .post('/api/auth/login')
      .send({ email: empA.email, password: 'Password@123' });
    assert.equal(empARelogin.status, 403);

    const ownerRestored = await request(app).get('/api/leads').set('Authorization', `Bearer ${trialOwnerToken}`);
    assert.equal(ownerRestored.status, 200);
    const empBRestored = await request(app).get('/api/leads').set('Authorization', `Bearer ${empBToken}`);
    assert.equal(empBRestored.status, 200);
    const empAStillBlocked = await request(app).get('/api/leads').set('Authorization', `Bearer ${empAToken}`);
    assert.equal(empAStillBlocked.status, 403);

    // Audit history contains employee and owner actions
    const auditLogs = await SuperAdminAuditLog.find({ targetOrganizationId: trialOrg._id }).lean();
    const actions = auditLogs.map((a) => a.action);
    assert.ok(actions.includes('EMPLOYEE_BLOCKED'));
    assert.ok(actions.includes('OWNER_BLOCKED'));
    assert.ok(actions.includes('OWNER_UNBLOCKED'));
  });

  test('9. User Onboarding IST Date Filters (Today, Yesterday, Tomorrow empty+scheduled, Monthly distinct years, Custom validation & Export)', async () => {
    const nowIst = toIstWallClock(new Date());
    const y = nowIst.getUTCFullYear();
    const m = nowIst.getUTCMonth();
    const d = nowIst.getUTCDate();

    const yesterdayUtc = fromIstParts(y, m, d - 1, 14, 0, 0, 0);
    const tomorrowUtc = fromIstParts(y, m, d + 1, 11, 0, 0, 0);
    const dec2025Utc = fromIstParts(2025, 11, 15, 10, 0, 0, 0);
    const dec2026Utc = fromIstParts(2026, 11, 15, 10, 0, 0, 0);

    // Verify tomorrow empty first (assuming no existing org has tomorrow onboardingDate)
    const emptyTomorrow = await request(app)
      .get('/api/superadmin/owners?datePreset=tomorrow')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(emptyTomorrow.status, 200);
    assert.equal(emptyTomorrow.body.data.length, 0);

    // Create historical & future scheduled orgs directly in DB with exact createdAt / onboardingDate
    await Organization.create({
      name: 'Yesterday Builder',
      slug: `yday-${Date.now()}`,
      email: `yday.${Date.now()}@levora.test`,
      createdAt: yesterdayUtc,
      updatedAt: yesterdayUtc,
    });
    await Organization.create({
      name: 'Tomorrow Scheduled Realty',
      slug: `tmrw-${Date.now()}`,
      email: `tmrw.${Date.now()}@levora.test`,
      createdAt: new Date(),
      onboardingDate: tomorrowUtc,
    });
    await Organization.create({
      name: 'Dec 2025 Realty',
      slug: `dec25-${Date.now()}`,
      email: `dec25.${Date.now()}@levora.test`,
      createdAt: dec2025Utc,
      updatedAt: dec2025Utc,
    });
    await Organization.create({
      name: 'Dec 2026 Realty',
      slug: `dec26-${Date.now()}`,
      email: `dec26.${Date.now()}@levora.test`,
      createdAt: dec2026Utc,
      updatedAt: dec2026Utc,
    });

    const todayRes = await request(app)
      .get('/api/superadmin/owners?datePreset=today&limit=50')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(todayRes.status, 200);
    assert.ok(todayRes.body.data.some((o) => o.businessName === 'Arjun Realty Corp'));
    assert.ok(!todayRes.body.data.some((o) => o.businessName === 'Yesterday Builder'));

    const ydayRes = await request(app)
      .get('/api/superadmin/owners?datePreset=yesterday&limit=50')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(ydayRes.status, 200);
    assert.ok(ydayRes.body.data.some((o) => o.businessName === 'Yesterday Builder'));
    assert.ok(!ydayRes.body.data.some((o) => o.businessName === 'Arjun Realty Corp'));

    const tmrwRes = await request(app)
      .get('/api/superadmin/owners?datePreset=tomorrow&limit=50')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(tmrwRes.status, 200);
    assert.equal(tmrwRes.body.data.length, 1);
    assert.equal(tmrwRes.body.data[0].businessName, 'Tomorrow Scheduled Realty');

    // Monthly filter must NOT mix December 2025 and December 2026
    const dec25Res = await request(app)
      .get('/api/superadmin/owners?datePreset=monthly&month=12&year=2025&limit=50')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(dec25Res.status, 200);
    assert.ok(dec25Res.body.data.some((o) => o.businessName === 'Dec 2025 Realty'));
    assert.ok(!dec25Res.body.data.some((o) => o.businessName === 'Dec 2026 Realty'));

    // Invalid custom date range must be rejected (400)
    const badCustom = await request(app)
      .get('/api/superadmin/owners?datePreset=custom&fromDate=2026-12-20&toDate=2026-12-10')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(badCustom.status, 400);

    // CSV Export respects active filter
    const exportRes = await request(app)
      .get('/api/superadmin/reports/owners/export?datePreset=monthly&month=12&year=2025')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(exportRes.status, 200);
    assert.ok(exportRes.text.includes('Dec 2025 Realty'));
    assert.ok(!exportRes.text.includes('Dec 2026 Realty'));
  });

  test('10. Instagram Profile Picture Monitoring, Facebook Pages/Forms Monitoring, & Notification Idempotency', async () => {
    const ig1 = await InstagramAccount.create({
      organizationId: trialOrg._id,
      ownerId: trialOwner._id,
      connectedBy: trialOwner._id,
      instagramUserId: '17841400001111111',
      username: 'arjun_realty_official',
      name: 'Arjun Realty Official',
      profilePictureUrl: 'https://cdn.example.com/ig-arjun-1.jpg',
      status: 'CONNECTED',
      encryptedAccessToken: 'secret-token-must-never-leak-1',
    });
    const ig2 = await InstagramAccount.create({
      organizationId: trialOrg._id,
      ownerId: trialOwner._id,
      connectedBy: trialOwner._id,
      instagramUserId: '17841400002222222',
      username: 'arjun_luxury_villas',
      name: 'Arjun Luxury Villas',
      profilePictureUrl: 'https://cdn.example.com/ig-arjun-2.jpg',
      status: 'CONNECTED',
      encryptedAccessToken: 'secret-token-must-never-leak-2',
    });
    await InstagramAutomation.create({
      organizationId: trialOrg._id,
      ownerId: trialOwner._id,
      createdBy: trialOwner._id,
      instagramAccountId: ig1._id,
      name: 'Villa Price DM Reply',
      type: 'DM',
      status: 'ACTIVE',
      response: {
        messageText: 'Thank you for messaging Arjun Realty! Our advisor will share villa floor plans shortly.',
      },
      stats: { triggersCount: 14, repliesSentCount: 12 },
    });

    await MetaConnection.create({
      organizationId: secondOrg._id,
      ownerId: secondOwner._id,
      connectedBy: secondOwner._id,
      facebookUserId: 'fb_user_999',
      facebookUserName: 'Second Owner FB',
      encryptedUserToken: 'secret-fb-user-token-must-not-leak',
      status: 'CONNECTED',
      healthStatus: 'HEALTHY',
      totalLeadsImported: 24,
      selectedPages: [
        {
          pageId: 'pg_12345',
          pageName: 'Second Realty Page',
          pageCategory: 'Real Estate',
          encryptedPageAccessToken: 'secret-page-token-must-not-leak',
          isSubscribedToWebhook: true,
          webhookSubscriptionStatus: 'SUBSCRIBED',
          forms: [
            {
              formId: 'frm_98765',
              formName: 'Chennai Villa Leads Form',
              status: 'ACTIVE',
              leadsCount: 24,
              lastSyncedAt: new Date(),
            },
          ],
        },
      ],
    });

    // Multi-account Instagram table renders both rows separately, includes profilePictureUrl, strips secrets
    const igListRes = await request(app)
      .get('/api/superadmin/monitoring/instagram-accounts?subscriptionType=paid')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(igListRes.status, 200);
    assert.equal(igListRes.body.data.length, 2);
    const firstRow = igListRes.body.data.find((r) => r.username === 'arjun_realty_official');
    assert.equal(firstRow.profilePictureUrl, 'https://cdn.example.com/ig-arjun-1.jpg');
    assert.equal(firstRow.subscriptionType, 'Paid');
    assert.equal(firstRow.encryptedAccessToken, undefined);
    assert.equal(JSON.stringify(igListRes.body).includes('secret-token-must-never-leak'), false);

    // Account details endpoint
    const igDetailRes = await request(app)
      .get(`/api/superadmin/monitoring/instagram-accounts/${ig1._id}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(igDetailRes.status, 200);
    assert.equal(igDetailRes.body.data.account.username, 'arjun_realty_official');
    assert.equal(igDetailRes.body.data.automations.length, 1);

    // Facebook Pages & Instant Forms monitoring never leaks encrypted tokens
    const fbRes = await request(app)
      .get('/api/superadmin/monitoring/facebook')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(fbRes.status, 200);
    assert.equal(fbRes.body.data.pages.length, 1);
    assert.equal(fbRes.body.data.forms.length, 1);
    assert.equal(fbRes.body.data.forms[0].formName, 'Chennai Villa Leads Form');
    assert.equal(JSON.stringify(fbRes.body).includes('secret-fb-user-token'), false);
    assert.equal(JSON.stringify(fbRes.body).includes('secret-page-token'), false);

    // Automation & Integration Health endpoints
    const [autoRes, healthRes] = await Promise.all([
      request(app).get('/api/superadmin/monitoring/automations').set('Authorization', `Bearer ${superAdminToken}`),
      request(app).get('/api/superadmin/monitoring/health').set('Authorization', `Bearer ${superAdminToken}`),
    ]);
    assert.equal(autoRes.status, 200);
    assert.equal(autoRes.body.data.length, 1);
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.body.instagramAccounts.length >= 2);
    assert.equal(healthRes.body.facebookConnections.length, 1);
    assert.ok(healthRes.body.summary.instagramHealthy >= 2);

    // Notification idempotency & read controls
    const n1 = await emitSuperAdminNotification({
      title: 'Test Idempotent Alert',
      message: 'First emission',
      idempotencyKey: 'test-idem-key-123',
    });
    const n2 = await emitSuperAdminNotification({
      title: 'Test Idempotent Alert',
      message: 'Duplicate emission',
      idempotencyKey: 'test-idem-key-123',
    });
    assert.equal(n1.deduplicated, false);
    assert.equal(n2.deduplicated, true);

    const notifListRes = await request(app)
      .get('/api/superadmin/notifications')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(notifListRes.status, 200);
    assert.ok(notifListRes.body.data.length >= 1);

    const markAllRes = await request(app)
      .post('/api/superadmin/notifications/mark-all-read')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(markAllRes.status, 200);
    assert.equal(markAllRes.body.unreadCount, 0);
  });
});

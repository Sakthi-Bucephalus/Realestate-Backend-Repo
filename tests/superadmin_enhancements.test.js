const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const cloudinary = require('cloudinary').v2;

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const { signSuperAdminToken } = require('../src/middleware/superAdminAuth');
const { signToken } = require('../src/utils/token');
const SuperAdmin = require('../src/models/SuperAdmin');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const Subscription = require('../src/models/Subscription');
const SubscriptionPayment = require('../src/models/SubscriptionPayment');

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('LevoraLead Super Admin Control Center & Cloudinary Profile Enhancements', () => {
  let superAdmin;
  let superAdminToken;
  let orgA;
  let ownerA;
  let ownerAToken;
  let empA;
  let empAToken;
  let orgB;
  let ownerB;

  const originalEnv = {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    apiKey: process.env.CLOUDINARY_API_KEY,
    apiSecret: process.env.CLOUDINARY_API_SECRET,
  };
  const originalUploadStream = cloudinary.uploader.upload_stream;
  const originalDestroy = cloudinary.uploader.destroy;

  before(async () => {
    await connectDB();

    superAdmin = await SuperAdmin.create({
      fullName: 'Sakthivel Rajendran',
      email: `sa.enh.${Date.now()}@levoralead.in`,
      password: 'StrongPassword@123',
      role: 'super_admin',
      isEmailVerified: true,
      accountStatus: 'active',
    });
    superAdminToken = signSuperAdminToken({
      superAdminId: superAdmin._id,
      email: superAdmin.email,
      role: superAdmin.role,
      tokenVersion: superAdmin.tokenVersion,
    });

    orgA = await Organization.create({
      name: 'Alpha Luxury Realty',
      email: `alpha.${Date.now()}@levora.test`,
      isActive: true,
    });
    ownerA = await User.create({
      organizationId: orgA._id,
      firstName: 'Vikram',
      lastName: 'Owner',
      email: `vikram.${Date.now()}@levora.test`,
      password: 'Password@123',
      role: 'managing_director',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });
    empA = await User.create({
      organizationId: orgA._id,
      firstName: 'Priya',
      lastName: 'Zonal',
      email: `priya.${Date.now()}@levora.test`,
      password: 'Password@123',
      role: 'zonal_manager',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });
    ownerAToken = signToken({ userId: ownerA._id, organizationId: orgA._id, role: ownerA.role, tokenVersion: 1 });
    empAToken = signToken({ userId: empA._id, organizationId: orgA._id, role: empA.role, tokenVersion: 1 });

    await Subscription.create({
      organizationId: orgA._id,
      ownerId: ownerA._id,
      planName: 'LevoraLead Pro',
      status: 'active',
      price: 4999,
      subscriptionStartDate: new Date(),
      subscriptionEndDate: new Date(Date.now() + 25 * 24 * 60 * 60 * 1000),
    });

    await SubscriptionPayment.create({
      organizationId: orgA._id,
      ownerId: ownerA._id,
      paymentReference: `LL-PAY-TEST-${Date.now()}`,
      transactionReference: `UTR-TEST-${Date.now()}`,
      amount: 4999,
      paymentMethod: 'UPI',
      status: 'pending',
      source: 'customer_qr',
      paymentDate: new Date(),
    });

    orgB = await Organization.create({
      name: 'Beta Estates',
      email: `beta.${Date.now()}@levora.test`,
      isActive: true,
    });
    ownerB = await User.create({
      organizationId: orgB._id,
      firstName: 'Rohan',
      lastName: 'Beta',
      email: `rohan.${Date.now()}@levora.test`,
      password: 'Password@123',
      role: 'owner',
      isEmailVerified: true,
      isActive: true,
      accountStatus: 'active',
    });
  });

  after(async () => {
    cloudinary.uploader.upload_stream = originalUploadStream;
    cloudinary.uploader.destroy = originalDestroy;
    process.env.CLOUDINARY_CLOUD_NAME = originalEnv.cloudName;
    process.env.CLOUDINARY_API_KEY = originalEnv.apiKey;
    process.env.CLOUDINARY_API_SECRET = originalEnv.apiSecret;
    await disconnectDB();
  });

  test('1. Cloudinary upload returns 503 when credentials are not configured', async () => {
    delete process.env.CLOUDINARY_CLOUD_NAME;
    delete process.env.CLOUDINARY_API_KEY;
    delete process.env.CLOUDINARY_API_SECRET;

    const res = await request(app)
      .post('/api/auth/profile-image')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ imageBase64: `data:image/png;base64,${SAMPLE_PNG_BASE64}`, mimeType: 'image/png' });

    assert.equal(res.status, 503);
    assert.equal(res.body.success, false);
  });

  test('2. Cloudinary profile upload rejects invalid files, uploads to levoralead/profile-images/, replaces safely, and preserves old image on failure', async () => {
    process.env.CLOUDINARY_CLOUD_NAME = 'demo_cloud';
    process.env.CLOUDINARY_API_KEY = 'demo_key';
    process.env.CLOUDINARY_API_SECRET = 'super_secret_never_expose';

    // Invalid file payload rejected
    const invalidRes = await request(app)
      .post('/api/auth/profile-image')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ imageBase64: Buffer.from('malicious-text').toString('base64'), mimeType: 'image/png' });
    assert.equal(invalidRes.status, 400);

    let uploadCounter = 0;
    const deletedPublicIds = [];
    cloudinary.uploader.upload_stream = (options, cb) => {
      assert.equal(options.folder, 'levoralead/profile-images');
      uploadCounter += 1;
      const publicId = `${options.folder}/${options.public_id}`;
      const secureUrl = `https://res.cloudinary.com/demo_cloud/image/upload/v${uploadCounter}/${publicId}.png`;
      return {
        end: () => cb(null, { secure_url: secureUrl, public_id: publicId, format: 'png', bytes: 68 }),
      };
    };
    cloudinary.uploader.destroy = async (publicId) => {
      deletedPublicIds.push(publicId);
      return { result: 'ok' };
    };

    // First upload for Owner A
    const up1 = await request(app)
      .post('/api/auth/profile-image')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ imageBase64: `data:image/png;base64,${SAMPLE_PNG_BASE64}`, mimeType: 'image/png' });
    assert.equal(up1.status, 200);
    assert.ok(up1.body.data.avatar.startsWith('https://res.cloudinary.com/'));
    assert.ok(up1.body.data.avatarPublicId.startsWith('levoralead/profile-images/'));
    assert.equal(JSON.stringify(up1.body).includes('super_secret_never_expose'), false);

    const firstAvatar = up1.body.data.avatar;
    const firstPublicId = up1.body.data.avatarPublicId;

    // Replace Owner A image -> old publicId destroyed
    const up2 = await request(app)
      .post('/api/auth/profile-image')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' });
    assert.equal(up2.status, 200);
    assert.notEqual(up2.body.data.avatar, firstAvatar);
    assert.ok(deletedPublicIds.includes(firstPublicId));

    const secondAvatar = up2.body.data.avatar;

    // Failed replacement preserves existing image!
    cloudinary.uploader.upload_stream = (_options, cb) => ({
      end: () => cb(new Error('Simulated Cloudinary outage'), null),
    });
    const failUp = await request(app)
      .post('/api/auth/profile-image')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' });
    assert.equal(failUp.status, 502);

    const meAfterFail = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(meAfterFail.status, 200);
    assert.equal(meAfterFail.body.user.avatar, secondAvatar);

    // Employee upload updates ONLY empA, never ownerA
    cloudinary.uploader.upload_stream = (options, cb) => {
      const publicId = `${options.folder}/${options.public_id}`;
      return {
        end: () => cb(null, { secure_url: `https://res.cloudinary.com/demo_cloud/image/upload/${publicId}.png`, public_id: publicId }),
      };
    };
    const empUp = await request(app)
      .post('/api/auth/profile-image')
      .set('Authorization', `Bearer ${empAToken}`)
      .send({ imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' });
    assert.equal(empUp.status, 200);

    const freshOwner = await User.findById(ownerA._id).lean();
    assert.equal(freshOwner.avatar, secondAvatar);

    // Super Admin profile image upload & profile update
    const saUp = await request(app)
      .post('/api/superadmin/auth/profile-image')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' });
    assert.equal(saUp.status, 200);
    assert.ok(saUp.body.data.avatarPublicId.startsWith('levoralead/profile-images/'));

    const saMe = await request(app)
      .get('/api/superadmin/auth/me')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(saMe.status, 200);
    assert.equal(saMe.body.admin.avatar, saUp.body.data.avatar);
  });

  test('3. Super Admin dashboard KPIs, Owner employees isolation & role filters, Users directory, Subscriptions & Reports summary', async () => {
    const dashRes = await request(app)
      .get('/api/superadmin/dashboard/kpis?range=this_month')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(dashRes.status, 200);
    assert.ok(dashRes.body.data.kpis.totalOwners >= 2);
    assert.ok(dashRes.body.data.kpis.pendingCount >= 1);
    assert.ok(Array.isArray(dashRes.body.data.recentOwners));
    assert.ok(Array.isArray(dashRes.body.data.recentPaymentRequests));
    assert.ok(Array.isArray(dashRes.body.data.recentTransactions));

    // Owner A employees endpoint isolates orgA from orgB and supports role filter
    const empRes = await request(app)
      .get(`/api/superadmin/owners/${orgA._id}/employees?role=zonal_manager`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(empRes.status, 200);
    assert.equal(empRes.body.data.length, 1);
    assert.equal(empRes.body.data[0].email, empA.email);
    assert.ok(empRes.body.availableRoles.some((r) => r.value === 'zonal_manager'));

    // Cross-tenant Users & Roles endpoint
    const usersRes = await request(app)
      .get('/api/superadmin/users?role=zonal_manager')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(usersRes.status, 200);
    assert.ok(usersRes.body.data.some((u) => u.email === empA.email));
    assert.ok(Array.isArray(usersRes.body.superAdmins));

    // Subscriptions endpoint with date filter
    const subRes = await request(app)
      .get('/api/superadmin/subscriptions?status=active&datePreset=this_month')
      .set('Authorization', `Bearer ${superAdminToken}`);
    assert.equal(subRes.status, 200);
    assert.ok(subRes.body.data.length >= 1);

    // Reports summary across categories
    for (const cat of ['owners', 'employees', 'subscriptions', 'payments', 'transactions', 'account_status']) {
      const repRes = await request(app)
        .get(`/api/superadmin/reports/summary?category=${cat}&datePreset=this_month`)
        .set('Authorization', `Bearer ${superAdminToken}`);
      assert.equal(repRes.status, 200);
      assert.equal(repRes.body.category, cat);
      assert.ok(repRes.body.summary);
    }
  });
});

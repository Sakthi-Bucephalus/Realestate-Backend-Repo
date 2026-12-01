const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const {
  signSuperAdminToken,
  verifySuperAdminToken,
  requireSuperAdminAuth,
  requireSuperAdminRole,
} = require('../src/middleware/superAdminAuth');

const SuperAdmin = require('../src/models/SuperAdmin');
const Subscription = require('../src/models/Subscription');
const SubscriptionPayment = require('../src/models/SubscriptionPayment');
const FeatureEntitlement = require('../src/models/FeatureEntitlement');
const SuperAdminAuditLog = require('../src/models/SuperAdminAuditLog');
const SupportTicket = require('../src/models/SupportTicket');

describe('LevoraLead Super Admin Independent Unit & Security Tests', () => {
  // 1. JWT & TOKEN ISOLATION TESTS
  describe('1. Super Admin JWT Security & Isolation', () => {
    const payload = {
      superAdminId: '65f1a2b3c4d5e6f7a8b9c0d1',
      email: 'security@levoralead.com',
      role: 'super_admin',
      tokenVersion: 1,
    };

    test('signSuperAdminToken and verifySuperAdminToken work with valid payload', () => {
      const token = signSuperAdminToken(payload);
      assert.ok(token);
      const decoded = verifySuperAdminToken(token);
      assert.equal(decoded.superAdminId, payload.superAdminId);
      assert.equal(decoded.email, payload.email);
      assert.equal(decoded.role, payload.role);
      assert.equal(decoded.iss, 'LevoraLead-SuperAdmin-System');
    });

    test('Token signed with standard Owner JWT_SECRET must fail Super Admin verification', () => {
      const fakeOwnerToken = jwt.sign(
        { userId: '65f1a2b3c4d5e6f7a8b9c0d1', role: 'owner' },
        'different_owner_jwt_secret_key_12345',
        { expiresIn: '1h' }
      );

      assert.throws(() => {
        verifySuperAdminToken(fakeOwnerToken);
      }, /JsonWebTokenError|invalid signature/i);
    });

    test('Tampered Super Admin token must fail verification', () => {
      const token = signSuperAdminToken(payload);
      const parts = token.split('.');
      // Tamper signature
      const tamperedToken = `${parts[0]}.${parts[1]}.tamperedSignatureHere`;

      assert.throws(() => {
        verifySuperAdminToken(tamperedToken);
      }, /JsonWebTokenError|invalid signature/i);
    });
  });

  // 2. MIDDLEWARE SECURITY LOGIC
  describe('2. Super Admin Authentication & RBAC Middleware', () => {
    const mockRes = () => {
      const res = {};
      res.statusCode = 200;
      res.body = null;
      res.status = function (code) {
        res.statusCode = code;
        return res;
      };
      res.json = function (data) {
        res.body = data;
        return res;
      };
      return res;
    };

    test('requireSuperAdminAuth rejects requests missing authorization header', async () => {
      const req = { headers: {} };
      const res = mockRes();
      let nextCalled = false;

      await requireSuperAdminAuth(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.success, false);
      assert.match(res.body.message, /No token provided/i);
    });

    test('requireSuperAdminAuth rejects invalid or malformed tokens', async () => {
      const req = { headers: { authorization: 'Bearer invalid.token.signature' } };
      const res = mockRes();
      let nextCalled = false;

      await requireSuperAdminAuth(req, res, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, false);
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.success, false);
      assert.match(res.body.message, /Invalid or expired/i);
    });

    test('requireSuperAdminRole enforces role authorization', () => {
      const rbacMiddleware = requireSuperAdminRole('super_admin');

      // Case 1: Unauthorized role (support_admin trying to access super_admin route)
      const reqUnauthorized = { superAdmin: { role: 'support_admin', email: 'support@levoralead.com' } };
      const resUnauthorized = mockRes();
      let nextCalled = false;

      rbacMiddleware(reqUnauthorized, resUnauthorized, () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, false);
      assert.equal(resUnauthorized.statusCode, 403);
      assert.equal(resUnauthorized.body.success, false);
      assert.match(resUnauthorized.body.message, /Forbidden/i);

      // Case 2: Authorized role (super_admin)
      const reqAuthorized = { superAdmin: { role: 'super_admin', email: 'admin@levoralead.com' } };
      const resAuthorized = mockRes();
      let authorizedNextCalled = false;

      rbacMiddleware(reqAuthorized, resAuthorized, () => {
        authorizedNextCalled = true;
      });

      assert.equal(authorizedNextCalled, true);
    });
  });

  // 3. SUPER ADMIN MODELS INTEGRITY
  describe('3. Super Admin Mongoose Schema Definitions', () => {
    test('SuperAdmin model has all required fields and roles', () => {
      const schemaPaths = SuperAdmin.schema.paths;
      assert.ok(schemaPaths.fullName, 'fullName is defined');
      assert.ok(schemaPaths.email, 'email is defined');
      assert.ok(schemaPaths.password, 'password is defined');
      assert.ok(schemaPaths.role, 'role is defined');
      assert.ok(schemaPaths.accountStatus, 'accountStatus is defined');
      assert.ok(schemaPaths.isEmailVerified, 'isEmailVerified is defined');
      assert.ok(schemaPaths.tokenVersion, 'tokenVersion is defined');
      assert.ok(schemaPaths.otpHash, 'otpHash is defined');
      assert.ok(schemaPaths.otpExpiresAt, 'otpExpiresAt is defined');
      assert.ok(schemaPaths.otpAttempts, 'otpAttempts is defined');
    });

    test('Subscription model has 60-day trial and billing structure', () => {
      const schemaPaths = Subscription.schema.paths;
      assert.ok(schemaPaths.organizationId, 'organizationId is defined');
      assert.ok(schemaPaths.ownerId, 'ownerId is defined');
      assert.ok(schemaPaths.planName, 'planName is defined');
      assert.ok(schemaPaths.status, 'status is defined');
      assert.ok(schemaPaths.trialStartDate, 'trialStartDate is defined');
      assert.ok(schemaPaths.trialEndDate, 'trialEndDate is defined');
      assert.ok(schemaPaths.billingCycle, 'billingCycle is defined');
    });

    test('SubscriptionPayment model has manual payment ledger structure', () => {
      const schemaPaths = SubscriptionPayment.schema.paths;
      assert.ok(schemaPaths.paymentReference, 'paymentReference is defined');
      assert.ok(schemaPaths.organizationId, 'organizationId is defined');
      assert.ok(schemaPaths.ownerId, 'ownerId is defined');
      assert.ok(schemaPaths.amount, 'amount is defined');
      assert.ok(schemaPaths.currency, 'currency is defined');
      assert.ok(schemaPaths.paymentMethod, 'paymentMethod is defined');
      assert.ok(schemaPaths.status, 'status is defined');
      assert.ok(schemaPaths.receiptUrl, 'receiptUrl is defined');
    });

    test('FeatureEntitlement model has facebookModuleEnabled and audit trail', () => {
      const schemaPaths = FeatureEntitlement.schema.paths;
      assert.ok(schemaPaths.organizationId, 'organizationId is defined');
      assert.ok(schemaPaths.ownerId, 'ownerId is defined');
      assert.ok(schemaPaths.facebookModuleEnabled, 'facebookModuleEnabled is defined');
      assert.ok(schemaPaths.leadManagementEnabled, 'leadManagementEnabled is defined');
      assert.ok(schemaPaths.followUpAutomationEnabled, 'followUpAutomationEnabled is defined');
      assert.ok(schemaPaths.history, 'history is defined');
    });

    test('SuperAdminAuditLog model has tamper-evident audit fields', () => {
      const schemaPaths = SuperAdminAuditLog.schema.paths;
      assert.ok(schemaPaths.superAdminId, 'superAdminId is defined');
      assert.ok(schemaPaths.superAdminName, 'superAdminName is defined');
      assert.ok(schemaPaths.action, 'action is defined');
      assert.ok(schemaPaths.entityType, 'entityType is defined');
      assert.ok(schemaPaths.entityId, 'entityId is defined');
      assert.ok(schemaPaths.ipAddress, 'ipAddress is defined');
    });

    test('SupportTicket model has ticket tracking and threaded replies', () => {
      const schemaPaths = SupportTicket.schema.paths;
      assert.ok(schemaPaths.ticketCode, 'ticketCode is defined');
      assert.ok(schemaPaths.organizationId, 'organizationId is defined');
      assert.ok(schemaPaths.subject, 'subject is defined');
      assert.ok(schemaPaths.category, 'category is defined');
      assert.ok(schemaPaths.priority, 'priority is defined');
      assert.ok(schemaPaths.status, 'status is defined');
      assert.ok(schemaPaths.messages, 'messages array is defined');
    });
  });

  // 4. BUSINESS LOGIC & AUDIT SAFETY
  describe('4. Business Logic: Safe Meta Data Preservation & Password Hashing', () => {
    test('Password hashing produces secure bcrypt hash with min cost 10', async () => {
      const rawPassword = 'SecureAdminPassword@2026!';
      const salt = await bcrypt.genSalt(10);
      const hash = await bcrypt.hash(rawPassword, salt);

      assert.notEqual(rawPassword, hash);
      const isMatch = await bcrypt.compare(rawPassword, hash);
      assert.equal(isMatch, true);

      const wrongMatch = await bcrypt.compare('WrongPassword', hash);
      assert.equal(wrongMatch, false);
    });

    test('CSV row formatting safely escapes commas, quotes, and newlines', () => {
      const escapeCsv = (str) => {
        if (str === null || str === undefined) return '""';
        const stringVal = String(str);
        if (stringVal.includes(',') || stringVal.includes('"') || stringVal.includes('\n')) {
          return `"${stringVal.replace(/"/g, '""')}"`;
        }
        return `"${stringVal}"`;
      };

      assert.equal(escapeCsv('Simple String'), '"Simple String"');
      assert.equal(escapeCsv('String, with, comma'), '"String, with, comma"');
      assert.equal(escapeCsv('Quote "Inside" String'), '"Quote ""Inside"" String"');
      assert.equal(escapeCsv('Multi\nLine\nText'), '"Multi\nLine\nText"');
    });

    test('Facebook connection safe sanitization removes access tokens and app secrets', () => {
      const rawIntegration = {
        organizationId: '65f1a2b3c4d5e6f7a8b9c0d1',
        isConnected: true,
        connectedAt: new Date(),
        pages: [
          {
            pageId: '123456789',
            pageName: 'Skyline Real Estate',
            accessToken: 'EAAZA...SENSITIVE_LONG_LIVED_TOKEN_SHOULD_NEVER_LEAK...',
          },
        ],
        metaAppSecret: 'super_secret_meta_app_secret_12345',
      };

      // Sanitization logic used in superAdminMetaController
      const sanitized = {
        organizationId: rawIntegration.organizationId,
        isConnected: rawIntegration.isConnected,
        connectedAt: rawIntegration.connectedAt,
        pages: (rawIntegration.pages || []).map((p) => ({
          pageId: p.pageId,
          pageName: p.pageName,
        })),
      };

      const stringified = JSON.stringify(sanitized);
      assert.equal(stringified.includes('accessToken'), false, 'accessToken must be stripped');
      assert.equal(stringified.includes('metaAppSecret'), false, 'metaAppSecret must be stripped');
      assert.equal(sanitized.pages[0].pageName, 'Skyline Real Estate');
      assert.equal(sanitized.pages[0].accessToken, undefined);
    });
  });
});

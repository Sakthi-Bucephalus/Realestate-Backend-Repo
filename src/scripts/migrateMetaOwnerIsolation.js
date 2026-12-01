/**
 * Safe, Idempotent Migration Script: Owner-Wise Meta Integration Backfill
 *
 * Preserves ALL existing MetaConnection, MetaWebhookEvent, and Lead records.
 * Never deletes, resets, or shares connections across multiple Owners.
 *
 * Usage:
 *   node src/scripts/migrateMetaOwnerIsolation.js [--dry-run]
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const mongoose = require('mongoose');
const { connectDB, disconnectDB } = require('../config/db');
const MetaConnection = require('../models/MetaConnection');
const MetaWebhookEvent = require('../models/MetaWebhookEvent');
const Lead = require('../models/Lead');
const { resolveOwnerIdForOrg } = require('../utils/ownerContext');

const computeWebhookStatus = (pages = []) => {
  if (!Array.isArray(pages) || pages.length === 0) return 'NOT_SUBSCRIBED';
  const subscribed = pages.filter((p) => p.isSubscribedToWebhook).length;
  if (subscribed === pages.length) return 'SUBSCRIBED';
  if (subscribed > 0) return 'PARTIAL';
  return 'NOT_SUBSCRIBED';
};

const migrateMetaOwnerIsolation = async ({ dryRun = false } = {}) => {
  const summary = {
    connectionsScanned: 0,
    connectionsUpdated: 0,
    webhookEventsUpdated: 0,
    leadsUpdated: 0,
    skippedNoOwner: 0,
  };

  const connections = await MetaConnection.find({});
  summary.connectionsScanned = connections.length;

  for (const conn of connections) {
    const resolvedOwnerId = conn.ownerId || (await resolveOwnerIdForOrg(conn.organizationId, conn.connectedBy));
    if (!resolvedOwnerId) {
      summary.skippedNoOwner += 1;
      continue;
    }

    let changed = false;

    if (!conn.ownerId) {
      conn.ownerId = resolvedOwnerId;
      changed = true;
    }

    if ((!conn.grantedPermissions || conn.grantedPermissions.length === 0) && Array.isArray(conn.grantedScopes) && conn.grantedScopes.length > 0) {
      conn.grantedPermissions = [...conn.grantedScopes];
      changed = true;
    }

    for (const page of conn.selectedPages || []) {
      const expectedPageStatus = page.isSubscribedToWebhook ? 'SUBSCRIBED' : 'NOT_SUBSCRIBED';
      if (!page.webhookSubscriptionStatus) {
        page.webhookSubscriptionStatus = expectedPageStatus;
        changed = true;
      }
    }

    const expectedConnStatus = computeWebhookStatus(conn.selectedPages);
    if (!conn.webhookSubscriptionStatus || (conn.status === 'CONNECTED' && conn.webhookSubscriptionStatus === 'NOT_SUBSCRIBED' && expectedConnStatus !== 'NOT_SUBSCRIBED')) {
      conn.webhookSubscriptionStatus = expectedConnStatus;
      changed = true;
    }

    if (changed) {
      if (!dryRun) {
        await conn.save();
      }
      summary.connectionsUpdated += 1;
    }

    // Backfill ownerId on MetaWebhookEvent records for this organization
    if (!dryRun) {
      const evRes = await MetaWebhookEvent.updateMany(
        { organizationId: conn.organizationId, ownerId: null },
        { $set: { ownerId: resolvedOwnerId } }
      );
      summary.webhookEventsUpdated += evRes.modifiedCount || 0;

      // Backfill ownerId on Meta Leads for this organization
      const leadRes = await Lead.updateMany(
        {
          organizationId: conn.organizationId,
          ownerId: null,
          $or: [{ source: 'Meta Lead Ads' }, { metaLeadId: { $ne: null } }],
        },
        { $set: { ownerId: resolvedOwnerId } }
      );
      summary.leadsUpdated += leadRes.modifiedCount || 0;
    } else {
      summary.webhookEventsUpdated += await MetaWebhookEvent.countDocuments({
        organizationId: conn.organizationId,
        ownerId: null,
      });
      summary.leadsUpdated += await Lead.countDocuments({
        organizationId: conn.organizationId,
        ownerId: null,
        $or: [{ source: 'Meta Lead Ads' }, { metaLeadId: { $ne: null } }],
      });
    }
  }

  return summary;
};

if (require.main === module) {
  const dryRun = process.argv.includes('--dry-run');
  connectDB()
    .then(async () => {
      console.log(`[Migration] Starting Meta owner-wise isolation backfill (dryRun=${dryRun})...`);
      const result = await migrateMetaOwnerIsolation({ dryRun });
      console.log('[Migration] Complete:', JSON.stringify(result, null, 2));
      await disconnectDB();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[Migration] Failed:', err);
      if (mongoose.connection.readyState !== 0) {
        await disconnectDB();
      }
      process.exit(1);
    });
}

module.exports = {
  migrateMetaOwnerIsolation,
};

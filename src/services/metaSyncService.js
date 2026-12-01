const MetaConnection = require('../models/MetaConnection');
const MetaWebhookEvent = require('../models/MetaWebhookEvent');
const Lead = require('../models/Lead');
const Notification = require('../models/Notification');
const User = require('../models/User');
const { ROLES } = require('../constants/roles');
const { decrypt } = require('../utils/crypto');
const { resolveOwnerIdForOrg } = require('../utils/ownerContext');
const metaService = require('./metaService');
const { broadcastToOrganization } = require('./realtimeService');

/**
 * Collision-proof sequential lead code generator within tenant organization
 */
const generateLeadCode = async (organizationId) => {
  const year = new Date().getFullYear();
  const prefix = `EF-LD-${year}-`;

  // Find the lead with the highest sequence number for this year and org
  const latestLead = await Lead.findOne({
    organizationId,
    leadCode: new RegExp(`^${prefix}\\d+$`),
  })
    .sort({ leadCode: -1 })
    .select('leadCode')
    .lean();

  let nextSeq = 1;
  if (latestLead && latestLead.leadCode) {
    const parts = latestLead.leadCode.split('-');
    const currentSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(currentSeq)) {
      nextSeq = currentSeq + 1;
    }
  }

  // Ensure collision safety in case of deleted gaps or race conditions
  let candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  while (await Lead.exists({ organizationId, leadCode: candidate })) {
    nextSeq += 1;
    candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  }

  return candidate;
};

/**
 * Process single leadgen change entry received from Meta Lead Ads Webhook
 */
const processWebhookLeadgenEntry = async ({ pageId, formId, leadgenId, createdTime, adId, eventId }) => {
  if (!pageId || !leadgenId) {
    console.warn('[MetaSync] Skipping invalid entry without pageId or leadgenId');
    return null;
  }

  const pageIdStr = String(pageId).trim();
  const leadgenIdStr = String(leadgenId).trim();
  const formIdStr = formId ? String(formId).trim() : '';

  // 1. Identify the active MetaConnection owning this Facebook Page
  const connection = await MetaConnection.findOne({
    'selectedPages.pageId': pageIdStr,
    status: { $ne: 'DISCONNECTED' },
  })
    .sort({ updatedAt: -1 })
    .select('+selectedPages.encryptedPageAccessToken');

  if (!connection) {
    const msg = `No active Meta integration found for Facebook Page ID ${pageIdStr}`;
    console.warn(`[MetaSync] ${msg}`);
    let orphanEvent = await MetaWebhookEvent.findOne({
      pageId: pageIdStr,
      leadgenId: leadgenIdStr,
      organizationId: null,
    });
    if (!orphanEvent) {
      await MetaWebhookEvent.create({
        organizationId: null,
        ownerId: null,
        pageId: pageIdStr,
        formId: formIdStr,
        leadgenId: leadgenIdStr,
        adId: adId ? String(adId) : '',
        eventId: eventId || `ev_${leadgenIdStr}_${Date.now()}`,
        status: 'FAILED',
        attemptCount: 1,
        errorMessage: msg,
        receivedAt: new Date(),
      });
    } else {
      orphanEvent.status = 'FAILED';
      orphanEvent.attemptCount += 1;
      orphanEvent.errorMessage = msg;
      await orphanEvent.save();
    }
    return null;
  }

  const ownerId = connection.ownerId || (await resolveOwnerIdForOrg(connection.organizationId, connection.connectedBy));
  if (!connection.ownerId && ownerId) {
    connection.ownerId = ownerId;
  }

  // 2. Check tenant-scoped idempotency: avoid processing duplicate webhooks
  let eventRecord = await MetaWebhookEvent.findOne({
    pageId: pageIdStr,
    leadgenId: leadgenIdStr,
    $or: [{ organizationId: connection.organizationId }, { organizationId: null }],
  });

  if (eventRecord && ['PROCESSED', 'PROCESSING'].includes(eventRecord.status)) {
    console.log(`[MetaSync] Idempotent skip: Lead ${leadgenIdStr} on page ${pageIdStr} already ${eventRecord.status}`);
    return { skipped: true, reason: 'Already processed' };
  }

  if (!eventRecord) {
    eventRecord = await MetaWebhookEvent.create({
      organizationId: connection.organizationId,
      ownerId,
      pageId: pageIdStr,
      formId: formIdStr,
      leadgenId: leadgenIdStr,
      adId: adId ? String(adId) : '',
      eventId: eventId || `ev_${leadgenIdStr}_${Date.now()}`,
      status: 'PROCESSING',
      attemptCount: 1,
      receivedAt: new Date(),
    });
  } else {
    eventRecord.organizationId = connection.organizationId;
    eventRecord.ownerId = ownerId;
    eventRecord.status = 'PROCESSING';
    eventRecord.attemptCount += 1;
    await eventRecord.save();
  }

  try {
    // 3. Locate page, validate owner selection toggles, and decrypt Page Access Token
    const pageConfig = connection.selectedPages.find((p) => String(p.pageId) === pageIdStr);
    if (!pageConfig || !pageConfig.encryptedPageAccessToken) {
      throw new Error(`Page Access Token not found for page ${pageIdStr}`);
    }

    if (pageConfig.isSelected === false) {
      eventRecord.status = 'PROCESSED';
      eventRecord.processedAt = new Date();
      eventRecord.errorMessage = 'Skipped: Page tracking disabled by owner';
      await eventRecord.save();
      return { skipped: true, reason: 'Page tracking disabled' };
    }

    const matchedFormConfig = (pageConfig.forms || []).find(
      (f) => formIdStr && String(f.formId) === formIdStr
    );
    if (matchedFormConfig && matchedFormConfig.isSelected === false) {
      eventRecord.status = 'PROCESSED';
      eventRecord.processedAt = new Date();
      eventRecord.errorMessage = 'Skipped: Lead Form tracking disabled by owner';
      await eventRecord.save();
      return { skipped: true, reason: 'Form tracking disabled' };
    }

    const pageAccessToken = decrypt(pageConfig.encryptedPageAccessToken);
    if (!pageAccessToken) {
      connection.healthStatus = 'ERROR';
      connection.lastSyncStatus = 'FAILED';
      connection.lastSyncMessage = `Failed to decrypt Page Access Token for page ${pageIdStr}`;
      await connection.save();
      throw new Error(`Failed to decrypt Page Access Token for page ${pageIdStr}`);
    }

    // 4. Fetch actual lead details from Meta Graph API using this Owner's Page Access Token
    console.log(`[MetaSync] Fetching lead details from Meta Graph API for leadgen_id: ${leadgenIdStr} (org=${connection.organizationId})`);
    let rawLead;
    try {
      rawLead = await metaService.getLeadDetails(leadgenIdStr, pageAccessToken);
    } catch (apiErr) {
      if (apiErr.isTokenError) {
        connection.status = 'NEEDS_REAUTHORIZATION';
        connection.healthStatus = 'NEEDS_REAUTHORIZATION';
        connection.healthDetails = apiErr.message;
        connection.lastSyncStatus = 'FAILED';
        connection.lastSyncMessage = apiErr.message;
        connection.lastErrorMessage = apiErr.message;
        await connection.save();
      }
      throw apiErr;
    }

    // 5. Parse and normalize lead attributes
    const parsed = metaService.parseLeadData(rawLead);

    // Enrich with Page and Form names from config if available
    const pageName = pageConfig.pageName || parsed.metaPageName || 'Facebook Page';
    let formName = parsed.metaFormName || '';
    if (!formName && formIdStr && pageConfig.forms) {
      const matchedForm = pageConfig.forms.find((f) => String(f.formId) === formIdStr);
      if (matchedForm) formName = matchedForm.formName;
    }
    if (!formName && parsed.metaFormId && pageConfig.forms) {
      const matchedForm = pageConfig.forms.find((f) => String(f.formId) === String(parsed.metaFormId));
      if (matchedForm) formName = matchedForm.formName;
    }

    parsed.metaPageId = pageIdStr;
    parsed.metaPageName = pageName;
    parsed.metaFormName = formName || 'Lead Ad Form';

    // 6. Check if lead already exists in THIS Owner's CRM workspace by metaLeadId
    // Only fall back to phone match against non-Meta leads (or leads without metaLeadId) and never on Meta dummy test data
    const targetMetaLeadId = parsed.metaLeadId ? String(parsed.metaLeadId).trim() : leadgenIdStr;
    const isRealPhone =
      Boolean(parsed.phone) &&
      parsed.phone !== 'N/A' &&
      !String(parsed.phone).toLowerCase().includes('dummy data');

    let lead = await Lead.findOne({
      organizationId: connection.organizationId,
      metaLeadId: targetMetaLeadId,
    });

    if (!lead && isRealPhone) {
      lead = await Lead.findOne({
        organizationId: connection.organizationId,
        phone: parsed.phone,
        $or: [{ metaLeadId: null }, { metaLeadId: '' }],
      });
    }

    let isNewlyCreated = false;

    if (!lead) {
      // Pick default sales assignee within THIS Owner's organization (or owner/first employee)
      let defaultAssignee = null;
      const salesExecutive = await User.findOne({
        organizationId: connection.organizationId,
        role: ROLES.EMPLOYEE,
        isActive: true,
      }).select('_id');

      if (salesExecutive) {
        defaultAssignee = salesExecutive._id;
      } else {
        defaultAssignee = ownerId || connection.connectedBy;
      }

      const leadCode = await generateLeadCode(connection.organizationId);

      try {
        lead = await Lead.create({
          organizationId: connection.organizationId,
          ownerId,
          leadCode,
          name: String(parsed.name || 'Meta Lead').slice(0, 120),
          phone: parsed.phone,
          email: parsed.email,
          preferredLocation: parsed.preferredLocation,
          preferredPropertyType: parsed.preferredPropertyType,
          budgetMin: parsed.budgetMin,
          budgetMax: parsed.budgetMax,
          source: 'Meta Lead Ads',
          priority: 'High',
          status: 'New',
          assignedTo: defaultAssignee,
          metaLeadId: targetMetaLeadId,
          metaPageId: parsed.metaPageId,
          metaPageName: parsed.metaPageName,
          metaFormId: parsed.metaFormId || formIdStr,
          metaFormName: parsed.metaFormName,
          metaCampaignId: parsed.metaCampaignId,
          metaCampaignName: parsed.metaCampaignName,
          metaAdSetId: parsed.metaAdSetId,
          metaAdSetName: parsed.metaAdSetName,
          metaAdId: parsed.metaAdId,
          metaAdName: parsed.metaAdName,
          metaPlatform: parsed.metaPlatform,
          formAnswers: parsed.formAnswers,
          metaRawData: parsed.metaRawData,
          metaCreatedAt: parsed.metaCreatedAt,
          isNewLead: true,
          syncSource: 'WEBHOOK',
          syncStatus: 'SUCCESS',
          history: [
            {
              action: 'Lead Received from Meta Lead Ads',
              note: `Auto-captured via webhook from Page "${pageName}" (Campaign: ${parsed.metaCampaignName || 'Organic'})`,
              performedBy: ownerId || connection.connectedBy,
              newStatus: 'New',
              timestamp: new Date(),
            },
          ],
        });

        isNewlyCreated = true;
      } catch (createErr) {
        if (createErr.code === 11000) {
          console.warn(`[MetaWebhook] Handled duplicate key for lead ${targetMetaLeadId}:`, createErr.keyValue || createErr.message);
          lead = await Lead.findOne({
            organizationId: connection.organizationId,
            metaLeadId: targetMetaLeadId,
          });
          if (lead) {
            lead.metaCampaignName = parsed.metaCampaignName || lead.metaCampaignName;
            lead.metaAdName = parsed.metaAdName || lead.metaAdName;
            lead.formAnswers = parsed.formAnswers.length > 0 ? parsed.formAnswers : lead.formAnswers;
            await lead.save();
          }
        } else {
          throw createErr;
        }
      }

      if (isNewlyCreated && lead) {
        // 7. Dispatch in-app notification to assigned user and org admins/owners
        const notifyRecipients = await User.find({
          organizationId: connection.organizationId,
          $or: [
            { _id: defaultAssignee },
            { role: { $in: [ROLES.OWNER, ROLES.MANAGING_DIRECTOR, ROLES.ADMIN] } },
          ],
          isActive: true,
        }).select('_id email');

        for (const recipient of notifyRecipients) {
          await Notification.create({
            organizationId: connection.organizationId,
            recipientId: recipient._id,
            title: `New Meta Lead: ${lead.name}`,
            message: `Received via Meta Lead Ads form "${parsed.metaFormName}" (${lead.phone})`,
            type: 'system_alert',
            linkUrl: `/leads?id=${lead._id}`,
            metadata: {
              leadId: lead._id,
              metaLeadId: parsed.metaLeadId,
              source: 'Meta Lead Ads',
            },
          });
        }

        console.log(`[MetaSync] Successfully created Lead ${lead.leadCode} (${lead.name}) in org ${connection.organizationId}`);
      }
    } else {
      // Update existing record with latest campaign / form answers
      if (!lead.ownerId && ownerId) {
        lead.ownerId = ownerId;
      }
      lead.metaCampaignName = parsed.metaCampaignName || lead.metaCampaignName;
      lead.metaAdName = parsed.metaAdName || lead.metaAdName;
      lead.formAnswers = parsed.formAnswers.length > 0 ? parsed.formAnswers : lead.formAnswers;
      await lead.save();
      console.log(`[MetaSync] Updated existing lead record ${lead.leadCode}`);
    }

    // 8. Update Webhook Event status
    eventRecord.status = 'PROCESSED';
    eventRecord.processedAt = new Date();
    eventRecord.errorMessage = '';
    await eventRecord.save();

    // 9. Update Connection & Page/Form metrics
    const syncTimestamp = new Date();
    pageConfig.lastSyncedAt = syncTimestamp;
    const syncedForm = (pageConfig.forms || []).find(
      (f) => String(f.formId) === String(parsed.metaFormId || formIdStr)
    );
    if (syncedForm) {
      syncedForm.lastSyncedAt = syncTimestamp;
    }

    connection.lastSyncAt = syncTimestamp;
    connection.lastSyncStatus = 'SUCCESS';
    connection.lastSyncMessage = `Synchronized lead ${lead.name} via webhook`;
    connection.lastErrorMessage = '';
    if (isNewlyCreated) {
      connection.totalLeadsImported = (connection.totalLeadsImported || 0) + 1;
    }
    await connection.save();

    // 10. Broadcast Real-time SSE event strictly to connected CRM clients in THIS org
    broadcastToOrganization(connection.organizationId, 'new_lead', {
      lead: {
        _id: lead._id,
        leadCode: lead.leadCode,
        name: lead.name,
        phone: lead.phone,
        email: lead.email,
        status: lead.status,
        priority: lead.priority,
        source: lead.source,
        metaCampaignName: lead.metaCampaignName,
        metaPageName: lead.metaPageName,
        metaFormName: lead.metaFormName,
        isNewLead: lead.isNewLead,
        createdAt: lead.createdAt,
        metaCreatedAt: lead.metaCreatedAt,
      },
      message: `New Lead: ${lead.name} from Meta Lead Ads`,
    });

    return { success: true, lead, isNewlyCreated, organizationId: connection.organizationId, ownerId };
  } catch (err) {
    console.error(`[MetaSync] Error processing leadgen entry ${leadgenIdStr}:`, err.message);
    eventRecord.status = 'FAILED';
    eventRecord.errorMessage = err.message;
    await eventRecord.save();
    throw err;
  }
};

/**
 * Synchronize / Import existing historical leads from a Meta Form (strictly isolated to Owner's pages & forms)
 */
const syncFormLeads = async (organizationId, formId, limit = 50, pageId = null) => {
  const formIdStr = String(formId).trim();
  const connection = await MetaConnection.findOne({
    organizationId,
    status: { $ne: 'DISCONNECTED' },
  }).select('+selectedPages.encryptedPageAccessToken');

  if (!connection) {
    const err = new Error('No active Meta connection found for this organization');
    err.statusCode = 400;
    throw err;
  }

  const ownerId = connection.ownerId || (await resolveOwnerIdForOrg(organizationId, connection.connectedBy));
  if (!connection.ownerId && ownerId) {
    connection.ownerId = ownerId;
  }

  // Strictly locate the authorized Facebook Page that owns this Lead Form
  let targetPage = null;
  let formMeta = null;

  for (const page of connection.selectedPages) {
    if (pageId && String(page.pageId) !== String(pageId)) {
      continue;
    }
    if (page.forms && page.forms.some((f) => String(f.formId) === formIdStr)) {
      targetPage = page;
      formMeta = page.forms.find((f) => String(f.formId) === formIdStr);
      break;
    }
  }

  if (!targetPage) {
    const err = new Error('Lead Form does not belong to any authorized Facebook Page for this workspace. Please refresh Pages and Forms first.');
    err.statusCode = 404;
    throw err;
  }

  const pageAccessToken = decrypt(targetPage.encryptedPageAccessToken);
  if (!pageAccessToken) {
    const err = new Error('Unable to decrypt Page Access Token for Meta synchronization');
    err.statusCode = 400;
    throw err;
  }

  console.log(`[MetaSync] Fetching leads for form ${formIdStr} (org=${organizationId}) from Meta Graph API...`);
  let rawLeads;
  try {
    rawLeads = await metaService.getFormLeads(formIdStr, pageAccessToken, limit);
  } catch (apiErr) {
    if (apiErr.isTokenError) {
      connection.status = 'NEEDS_REAUTHORIZATION';
      connection.healthStatus = 'NEEDS_REAUTHORIZATION';
      connection.healthDetails = apiErr.message;
      connection.lastSyncStatus = 'FAILED';
      connection.lastSyncMessage = apiErr.message;
      connection.lastErrorMessage = apiErr.message;
      await connection.save();
      apiErr.statusCode = 401;
    }
    throw apiErr;
  }

  let newlyCreated = 0;
  let existingUpdated = 0;
  let failedCount = 0;
  const syncErrors = [];

  for (const rawLead of rawLeads) {
    try {
      const parsed = metaService.parseLeadData(rawLead);
      parsed.metaPageId = targetPage.pageId;
      parsed.metaPageName = targetPage.pageName;
      parsed.metaFormName = formMeta?.formName || 'Lead Form';

      const leadIdStr = parsed.metaLeadId ? String(parsed.metaLeadId).trim() : null;
      const isRealPhone =
        Boolean(parsed.phone) &&
        parsed.phone !== 'N/A' &&
        !String(parsed.phone).toLowerCase().includes('dummy data');

      // 1. Check if lead already exists in THIS Owner's CRM by metaLeadId
      let lead = null;
      if (leadIdStr) {
        lead = await Lead.findOne({
          organizationId,
          metaLeadId: leadIdStr,
        });
      }

      // Only match by phone if the existing CRM lead has no metaLeadId (never merge two distinct Meta lead submissions)
      if (!lead && isRealPhone) {
        lead = await Lead.findOne({
          organizationId,
          phone: parsed.phone,
          $or: [{ metaLeadId: null }, { metaLeadId: '' }],
        });
      }

      if (!lead) {
        let createdLead = null;
        let attempts = 0;

        while (!createdLead && attempts < 3) {
          attempts += 1;
          const leadCode = await generateLeadCode(organizationId);

          try {
            createdLead = await Lead.create({
              organizationId,
              ownerId,
              leadCode,
              name: String(parsed.name || 'Meta Lead').slice(0, 120),
              phone: parsed.phone,
              email: parsed.email,
              preferredLocation: parsed.preferredLocation,
              preferredPropertyType: parsed.preferredPropertyType,
              budgetMin: parsed.budgetMin,
              budgetMax: parsed.budgetMax,
              source: 'Meta Lead Ads',
              priority: 'High',
              status: 'New',
              assignedTo: ownerId || connection.connectedBy,
              metaLeadId: leadIdStr,
              metaPageId: parsed.metaPageId,
              metaPageName: parsed.metaPageName,
              metaFormId: parsed.metaFormId || formIdStr,
              metaFormName: parsed.metaFormName,
              metaCampaignId: parsed.metaCampaignId,
              metaCampaignName: parsed.metaCampaignName,
              metaAdSetId: parsed.metaAdSetId,
              metaAdSetName: parsed.metaAdSetName,
              metaAdId: parsed.metaAdId,
              metaAdName: parsed.metaAdName,
              metaPlatform: parsed.metaPlatform,
              formAnswers: parsed.formAnswers,
              metaRawData: parsed.metaRawData,
              metaCreatedAt: parsed.metaCreatedAt,
              isNewLead: true,
              syncSource: 'MANUAL_IMPORT',
              syncStatus: 'SUCCESS',
              history: [
                {
                  action: 'Lead Imported from Meta',
                  note: `Initial import from form "${parsed.metaFormName}"`,
                  performedBy: ownerId || connection.connectedBy,
                  newStatus: 'New',
                  timestamp: new Date(),
                },
              ],
            });
            newlyCreated += 1;
          } catch (createErr) {
            if (createErr.code === 11000) {
              console.warn(`[MetaSync] Duplicate key detected on attempt ${attempts}:`, createErr.keyValue || createErr.message);

              let existingCollidedLead = null;
              if (leadIdStr) {
                existingCollidedLead = await Lead.findOne({ organizationId, metaLeadId: leadIdStr });
              }
              if (!existingCollidedLead && isRealPhone) {
                existingCollidedLead = await Lead.findOne({
                  organizationId,
                  phone: parsed.phone,
                  $or: [{ metaLeadId: null }, { metaLeadId: '' }],
                });
              }

              if (existingCollidedLead) {
                existingCollidedLead.formAnswers = parsed.formAnswers.length > 0 ? parsed.formAnswers : existingCollidedLead.formAnswers;
                existingCollidedLead.metaCampaignName = parsed.metaCampaignName || existingCollidedLead.metaCampaignName;
                existingCollidedLead.metaAdName = parsed.metaAdName || existingCollidedLead.metaAdName;
                await existingCollidedLead.save();
                existingUpdated += 1;
                break;
              }
            } else {
              throw createErr;
            }
          }
        }
      } else {
        if (!lead.ownerId && ownerId) {
          lead.ownerId = ownerId;
        }
        lead.formAnswers = parsed.formAnswers.length > 0 ? parsed.formAnswers : lead.formAnswers;
        lead.metaCampaignName = parsed.metaCampaignName || lead.metaCampaignName;
        lead.metaAdName = parsed.metaAdName || lead.metaAdName;
        if (!lead.metaLeadId && leadIdStr) {
          lead.metaLeadId = leadIdStr;
        }
        await lead.save();
        existingUpdated += 1;
      }
    } catch (singleLeadErr) {
      failedCount += 1;
      syncErrors.push(singleLeadErr.message);
      console.error('[MetaSync] Error syncing individual lead:', singleLeadErr.message);
    }
  }

  // Update connection, page, and form sync info
  const syncTimestamp = new Date();
  if (formMeta) {
    formMeta.lastSyncedAt = syncTimestamp;
  }
  targetPage.lastSyncedAt = syncTimestamp;
  connection.lastSyncAt = syncTimestamp;
  connection.lastSyncStatus = failedCount > 0 && newlyCreated === 0 && existingUpdated === 0 ? 'FAILED' : 'SUCCESS';
  connection.lastSyncMessage = failedCount > 0
    ? `Imported ${newlyCreated} new, ${existingUpdated} existing, ${failedCount} failed`
    : `Imported ${newlyCreated} new leads (${existingUpdated} existing) from form`;
  connection.lastErrorMessage = syncErrors[0] || '';
  const totalInCrm = await Lead.countDocuments({ organizationId, source: 'Meta Lead Ads' });
  connection.totalLeadsImported = Math.max((connection.totalLeadsImported || 0) + newlyCreated, totalInCrm);
  await connection.save();

  // Broadcast sync event to frontend strictly within this organization
  broadcastToOrganization(organizationId, 'leads_synced', {
    formId: formIdStr,
    newlyCreated,
    existingUpdated,
    failedCount,
    totalFetched: rawLeads.length,
  });

  return {
    totalFetched: rawLeads.length,
    newlyCreated,
    existingUpdated,
    failedCount,
    errors: syncErrors,
  };
};

/**
 * Reconcile / import historical leads across ALL selected Pages & Lead Forms in an organization
 */
const syncAllForms = async (organizationId, limitPerForm = 50) => {
  const connection = await MetaConnection.findOne({
    organizationId,
    status: { $ne: 'DISCONNECTED' },
  }).lean();

  if (!connection) {
    const err = new Error('No active Meta connection found for this organization');
    err.statusCode = 400;
    throw err;
  }

  let formsSynced = 0;
  let totalFetched = 0;
  let newlyCreated = 0;
  let existingUpdated = 0;
  let failedCount = 0;
  const perForm = [];

  for (const page of connection.selectedPages || []) {
    if (page.isSelected === false) continue;
    for (const form of page.forms || []) {
      if (form.isSelected === false) continue;
      formsSynced += 1;
      try {
        const res = await syncFormLeads(organizationId, form.formId, limitPerForm, page.pageId);
        totalFetched += res.totalFetched || 0;
        newlyCreated += res.newlyCreated || 0;
        existingUpdated += res.existingUpdated || 0;
        failedCount += res.failedCount || 0;
        perForm.push({
          pageId: page.pageId,
          pageName: page.pageName,
          formId: form.formId,
          formName: form.formName,
          ...res,
        });
      } catch (formErr) {
        failedCount += 1;
        perForm.push({
          pageId: page.pageId,
          pageName: page.pageName,
          formId: form.formId,
          formName: form.formName,
          error: formErr.message,
        });
      }
    }
  }

  return {
    formsSynced,
    totalFetched,
    newlyCreated,
    existingUpdated,
    failedCount,
    perForm,
  };
};

module.exports = {
  processWebhookLeadgenEntry,
  syncFormLeads,
  syncAllForms,
  generateLeadCode,
};

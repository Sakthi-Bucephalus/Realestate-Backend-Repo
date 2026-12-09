const InstagramMedia = require('../../models/InstagramMedia');
const InstagramPublishingJob = require('../../models/InstagramPublishingJob');
const { INSTAGRAM_INTEGRATION_METHODS } = require('../../constants/instagram');
const { getGraphVersion, createInstagramApiError } = require('./instagramOAuthService');
const { getAccountRuntimeCredentials } = require('./instagramAccountService');
const { saveDraftMedia } = require('./instagramMediaService');
const { emitInstagramNotification } = require('./instagramNotificationService');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getApiHostAndNode = (account) => {
  const version = getGraphVersion();
  const isIgLogin = account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN;
  const host = isIgLogin ? 'https://graph.instagram.com' : 'https://graph.facebook.com';
  const node = isIgLogin ? encodeURIComponent(account.instagramUserId) : encodeURIComponent(account.instagramUserId);
  return { host, node, version };
};

/**
 * Create official Meta IG media container & poll until ready for publishing
 */
const createAndWaitMediaContainer = async ({ account, token, media }) => {
  const { host, node, version } = getApiHostAndNode(account);

  if (!media.mediaUrl) {
    throw new Error('A publicly accessible HTTPS media URL is required by Meta to publish to Instagram.');
  }

  // Validate that URL is reachable (not localhost unless mocked in tests)
  if (
    process.env.NODE_ENV === 'production' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(media.mediaUrl)
  ) {
    throw new Error(
      'Meta servers cannot download media from localhost. Configure a public HTTPS BACKEND_PUBLIC_URL or provide a public HTTPS media URL.'
    );
  }

  const isReel = media.mediaProductType === 'REELS' || media.mediaType === 'REELS';
  const params = new URLSearchParams({
    caption: media.caption || '',
    access_token: token,
  });

  if (isReel) {
    params.set('media_type', 'REELS');
    params.set('video_url', media.mediaUrl);
  } else {
    params.set('image_url', media.mediaUrl);
  }

  const createRes = await fetch(`${host}/${version}/${node}/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const createData = await createRes.json();

  if (!createRes.ok || createData.error || !createData.id) {
    throw createInstagramApiError(createData.error, 'Failed to create Meta Instagram media container');
  }

  const containerId = String(createData.id);
  media.metaContainerId = containerId;
  media.status = 'PROCESSING';
  await media.save();

  // Poll container status (required especially for Reels video transcoding)
  const maxPolls = isReel ? 8 : 3;
  for (let i = 0; i < maxPolls; i += 1) {
    const statusUrl = `${host}/${version}/${encodeURIComponent(containerId)}?fields=status_code,status&access_token=${encodeURIComponent(token)}`;
    const statusRes = await fetch(statusUrl);
    const statusData = await statusRes.json();

    if (!statusRes.ok || statusData.error) {
      throw createInstagramApiError(statusData.error, 'Failed to check Meta media container status');
    }

    const code = statusData.status_code;
    if (code === 'FINISHED' || code === 'PUBLISHED') {
      return containerId;
    }
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(`Meta media processing failed (${code}): ${statusData.status || 'Invalid media'}`);
    }

    if (i < maxPolls - 1) {
      await sleep(process.env.NODE_ENV === 'test' ? 20 : 2000);
    }
  }

  return containerId;
};

/**
 * Publish a media container via official Meta media_publish endpoint.
 * Never marks content PUBLISHED until Meta confirms a valid published igMediaId.
 */
const executePublishJob = async (job) => {
  const media = await InstagramMedia.findOne({
    _id: job.mediaRecordId,
    organizationId: job.organizationId,
  });

  if (!media) {
    job.status = 'FAILED';
    job.lastError = 'Associated InstagramMedia record not found';
    await job.save();
    return job;
  }

  // Duplicate publishing prevention
  if (media.status === 'PUBLISHED' && media.igMediaId) {
    job.status = 'PUBLISHED';
    job.publishedIgMediaId = media.igMediaId;
    job.publishedAt = media.publishedAt || new Date();
    await job.save();
    return job;
  }

  job.status = 'UPLOADING';
  job.attemptCount += 1;
  job.logs.push({ stage: 'UPLOADING', message: `Attempt ${job.attemptCount} started` });
  await job.save();

  media.status = 'UPLOADING';
  media.lastError = '';
  await media.save();

  try {
    const { account, token } = await getAccountRuntimeCredentials(
      job.organizationId,
      job.instagramAccountId
    );
    const { host, node, version } = getApiHostAndNode(account);

    const containerId = await createAndWaitMediaContainer({ account, token, media });
    job.containerId = containerId;
    job.status = 'PUBLISHING';
    job.logs.push({ stage: 'PUBLISHING', message: `Container ${containerId} ready; calling media_publish` });
    await job.save();

    media.status = 'PUBLISHING';
    await media.save();

    const publishRes = await fetch(`${host}/${version}/${node}/media_publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        creation_id: containerId,
        access_token: token,
      }).toString(),
    });
    const publishData = await publishRes.json();

    if (!publishRes.ok || publishData.error || !publishData.id) {
      throw createInstagramApiError(publishData.error, 'Meta media_publish did not confirm publication');
    }

    const publishedId = String(publishData.id);
    let permalink = '';
    try {
      const detailRes = await fetch(
        `${host}/${version}/${encodeURIComponent(publishedId)}?fields=id,permalink,media_url,thumbnail_url,timestamp&access_token=${encodeURIComponent(token)}`
      );
      const detailData = await detailRes.json();
      if (detailRes.ok && !detailData.error) {
        permalink = detailData.permalink || '';
      }
    } catch {
      // Non-fatal
    }

    const now = new Date();
    media.igMediaId = publishedId;
    media.permalink = permalink;
    media.status = 'PUBLISHED';
    media.publishedAt = now;
    media.lastError = '';
    await media.save();

    job.status = 'PUBLISHED';
    job.publishedIgMediaId = publishedId;
    job.publishedAt = now;
    job.lastError = '';
    job.logs.push({ stage: 'PUBLISHED', message: `Published to Instagram as ${publishedId}` });
    await job.save();

    await emitInstagramNotification({
      organizationId: job.organizationId,
      instagramAccountId: job.instagramAccountId,
      type: 'publishing_completed',
      title: `Instagram ${media.mediaProductType === 'REELS' ? 'Reel' : 'Post'} Published`,
      message: `Content published successfully to @${account.username}.`,
      linkUrl: '/instagram/posts-reels',
      metadata: { mediaId: media._id, igMediaId: publishedId },
      preferredRecipientId: job.createdBy,
    });

    return job;
  } catch (err) {
    const backoffMinutes = [1, 5, 15];
    const canRetry = job.attemptCount < job.maxAttempts && !err.isTokenError && !err.isPermissionError;

    media.status = 'FAILED';
    media.lastError = err.message;
    await media.save();

    job.status = 'FAILED';
    job.lastError = err.message;
    job.nextRetryAt = canRetry
      ? new Date(Date.now() + (backoffMinutes[job.attemptCount - 1] || 15) * 60 * 1000)
      : null;
    job.logs.push({ stage: 'FAILED', message: err.message });
    await job.save();

    await emitInstagramNotification({
      organizationId: job.organizationId,
      instagramAccountId: job.instagramAccountId,
      type: 'publishing_failed',
      title: `Instagram Publishing Failed`,
      message: err.message,
      linkUrl: '/instagram/posts-reels',
      metadata: { mediaId: media._id, jobId: job._id },
      preferredRecipientId: job.createdBy,
    });

    throw err;
  }
};

/**
 * Publish Now or Schedule Post/Reel
 */
const submitMediaForPublishing = async ({ organizationId, ownerId, userId, payload, scheduleAt = null }) => {
  const media = await saveDraftMedia({ organizationId, ownerId, userId, payload });

  if (!media.mediaUrl) {
    const err = new Error('Please upload media or provide a valid public HTTPS media URL before publishing.');
    err.statusCode = 400;
    throw err;
  }

  if (media.status === 'PUBLISHED' && media.igMediaId) {
    const err = new Error('This media item has already been published to Instagram.');
    err.statusCode = 409;
    throw err;
  }

  const isScheduled = Boolean(scheduleAt && new Date(scheduleAt).getTime() > Date.now() + 30000);
  const idempotencyKey = `ig_pub_${organizationId}_${media._id}_${Date.now()}`;

  if (isScheduled) {
    media.status = 'SCHEDULED';
    media.scheduledAt = new Date(scheduleAt);
    await media.save();

    const job = await InstagramPublishingJob.create({
      organizationId,
      instagramAccountId: media.instagramAccountId,
      mediaRecordId: media._id,
      createdBy: userId,
      mediaProductType: media.mediaProductType === 'REELS' ? 'REELS' : 'FEED',
      status: 'SCHEDULED',
      scheduledAt: media.scheduledAt,
      idempotencyKey,
      logs: [{ stage: 'SCHEDULED', message: `Scheduled for ${media.scheduledAt.toISOString()}` }],
    });

    return { media, job, scheduled: true };
  }

  const job = await InstagramPublishingJob.create({
    organizationId,
    instagramAccountId: media.instagramAccountId,
    mediaRecordId: media._id,
    createdBy: userId,
    mediaProductType: media.mediaProductType === 'REELS' ? 'REELS' : 'FEED',
    status: 'PUBLISHING',
    scheduledAt: new Date(),
    idempotencyKey,
  });

  await executePublishJob(job);
  const refreshedMedia = await InstagramMedia.findById(media._id).lean();
  return { media: refreshedMedia, job, scheduled: false };
};

/**
 * Periodic worker called by jobService.js every 60 seconds
 */
const processDueScheduledPublishingJobs = async () => {
  const now = new Date();
  const dueJobs = await InstagramPublishingJob.find({
    $or: [
      { status: 'SCHEDULED', scheduledAt: { $lte: now } },
      { status: 'FAILED', nextRetryAt: { $ne: null, $lte: now } },
    ],
  }).limit(10);

  for (const job of dueJobs) {
    try {
      if (job.status === 'SCHEDULED') {
        await emitInstagramNotification({
          organizationId: job.organizationId,
          instagramAccountId: job.instagramAccountId,
          type: 'scheduled_content_due',
          title: 'Scheduled Instagram Content Due',
          message: `Executing scheduled ${job.mediaProductType} publishing job.`,
          linkUrl: '/instagram/posts-reels',
          preferredRecipientId: job.createdBy,
        });
      }
      job.nextRetryAt = null;
      await executePublishJob(job);
    } catch (err) {
      console.error(`[InstagramPublisher] Scheduled job ${job._id} error:`, err.message);
    }
  }
};

module.exports = {
  executePublishJob,
  submitMediaForPublishing,
  processDueScheduledPublishingJobs,
};

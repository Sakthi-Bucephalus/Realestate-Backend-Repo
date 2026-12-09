const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const InstagramMedia = require('../../models/InstagramMedia');
const { INSTAGRAM_INTEGRATION_METHODS } = require('../../constants/instagram');
const { getGraphVersion, createInstagramApiError } = require('./instagramOAuthService');
const { getAccountRuntimeCredentials, getOwnedAccount } = require('./instagramAccountService');
const { validateHttpsUrl } = require('./instagramCtaValidationService');

const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/png'];
const ALLOWED_VIDEO_MIMES = ['video/mp4', 'video/quicktime'];
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB official IG feed image limit
const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // 100MB

const getUploadRoot = () => path.resolve(__dirname, '../../../uploads/instagram');

/**
 * Validate raw uploaded media buffer (magic bytes + MIME + size) and store locally
 */
const saveUploadedMediaFile = async ({ organizationId, buffer, mimeType, originalName }) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Uploaded file buffer is empty.');
    err.statusCode = 400;
    throw err;
  }

  const normalizedMime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const isImage = ALLOWED_IMAGE_MIMES.includes(normalizedMime);
  const isVideo = ALLOWED_VIDEO_MIMES.includes(normalizedMime);

  if (!isImage && !isVideo) {
    const err = new Error('Unsupported media format. Allowed: JPEG, PNG for Posts; MP4, MOV for Reels.');
    err.statusCode = 400;
    throw err;
  }

  if (isImage && buffer.length > MAX_IMAGE_BYTES) {
    const err = new Error('Image exceeds maximum allowed size of 8 MB.');
    err.statusCode = 400;
    throw err;
  }

  if (isVideo && buffer.length > MAX_VIDEO_BYTES) {
    const err = new Error('Video exceeds maximum allowed size of 100 MB.');
    err.statusCode = 400;
    throw err;
  }

  // Basic magic byte verification
  if (normalizedMime === 'image/jpeg' && !(buffer[0] === 0xff && buffer[1] === 0xd8)) {
    const err = new Error('File content does not match JPEG signature.');
    err.statusCode = 400;
    throw err;
  }
  if (
    normalizedMime === 'image/png' &&
    !(buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)
  ) {
    const err = new Error('File content does not match PNG signature.');
    err.statusCode = 400;
    throw err;
  }

  const extMap = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
  };
  const ext = extMap[normalizedMime] || path.extname(originalName || '') || '.bin';
  const safeOrg = String(organizationId).replace(/[^a-zA-Z0-9_-]/g, '');
  const orgDir = path.join(getUploadRoot(), safeOrg);
  await fs.promises.mkdir(orgDir, { recursive: true });

  const fileName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const fullPath = path.join(orgDir, fileName);
  await fs.promises.writeFile(fullPath, buffer);

  const publicBase = (process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`).replace(/\/+$/, '');
  const relativePath = `/uploads/instagram/${safeOrg}/${fileName}`;
  const publicUrl = `${publicBase}${relativePath}`;

  return {
    fileName,
    relativePath,
    publicUrl,
    mimeType: normalizedMime,
    fileSize: buffer.length,
    mediaType: isVideo ? 'REELS' : 'IMAGE',
    mediaProductType: isVideo ? 'REELS' : 'FEED',
  };
};

/**
 * Sync recent published media from Meta Graph API (paginated, avoids unbounded loading)
 */
const syncAccountMediaFromMeta = async ({ organizationId, accountId, limit = 25 }) => {
  const { account, token } = await getAccountRuntimeCredentials(organizationId, accountId);
  const version = getGraphVersion();
  const host =
    account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
      ? 'https://graph.instagram.com'
      : 'https://graph.facebook.com';

  const targetNode =
    account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
      ? 'me'
      : encodeURIComponent(account.instagramUserId);

  const batchLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 25));
  const fields = 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count';
  const url = `${host}/${version}/${targetNode}/media?fields=${fields}&limit=${batchLimit}&access_token=${encodeURIComponent(token)}`;

  const res = await fetch(url);
  const data = await res.json();

  if (!res.ok || data.error) {
    throw createInstagramApiError(data.error, 'Failed to sync Instagram media from Meta');
  }

  let syncedCount = 0;
  for (const item of data.data || []) {
    const igMediaId = String(item.id);
    const isReels =
      item.media_product_type === 'REELS' ||
      (item.media_type === 'VIDEO' && item.media_product_type !== 'FEED');

    await InstagramMedia.findOneAndUpdate(
      { organizationId, instagramAccountId: account._id, igMediaId },
      {
        $set: {
          ownerId: account.ownerId,
          mediaType: isReels ? 'REELS' : (item.media_type || 'IMAGE'),
          mediaProductType: isReels ? 'REELS' : 'FEED',
          caption: (item.caption || '').slice(0, 2200),
          mediaUrl: item.media_url || '',
          thumbnailUrl: item.thumbnail_url || item.media_url || '',
          permalink: item.permalink || '',
          status: 'PUBLISHED',
          publishedAt: item.timestamp ? new Date(item.timestamp) : new Date(),
          likesCount: item.like_count || 0,
          commentsCount: item.comments_count || 0,
          source: 'SYNCED_FROM_META',
        },
      },
      { upsert: true, new: true }
    );
    syncedCount += 1;
  }

  account.lastSyncedAt = new Date();
  account.lastSyncStatus = 'SUCCESS';
  await account.save();

  return {
    syncedCount,
    hasNextPage: Boolean(data.paging?.next),
  };
};

/**
 * Fetch active Instagram Stories from Meta Graph API (read-only official support)
 */
const fetchActiveStoriesFromMeta = async ({ organizationId, accountId }) => {
  const { account, token } = await getAccountRuntimeCredentials(organizationId, accountId);
  const version = getGraphVersion();
  const host =
    account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
      ? 'https://graph.instagram.com'
      : 'https://graph.facebook.com';
  const targetNode =
    account.integrationMethod === INSTAGRAM_INTEGRATION_METHODS.INSTAGRAM_LOGIN
      ? 'me'
      : encodeURIComponent(account.instagramUserId);

  const fields = 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp';
  const url = `${host}/${version}/${targetNode}/stories?fields=${fields}&limit=25&access_token=${encodeURIComponent(token)}`;

  const res = await fetch(url);
  const data = await res.json();

  if (!res.ok || data.error) {
    throw createInstagramApiError(data.error, 'Failed to retrieve active Instagram Stories');
  }

  return (data.data || []).map((s) => ({
    storyId: String(s.id),
    caption: s.caption || '',
    mediaType: s.media_type || 'IMAGE',
    mediaUrl: s.media_url || '',
    thumbnailUrl: s.thumbnail_url || s.media_url || '',
    permalink: s.permalink || '',
    timestamp: s.timestamp || null,
  }));
};

/**
 * List Instagram Media with server-side filtering, lazy pagination, and KPI summary counts
 */
const listMedia = async ({ organizationId, queryParams = {} }) => {
  const {
    accountId = '',
    tab = 'all', // all | posts | reels | scheduled | published | drafts | failed
    status = '',
    mediaType = '',
    search = '',
    startDate = '',
    endDate = '',
    page = 1,
    limit = 12,
  } = queryParams;

  const baseFilter = { organizationId };
  if (accountId) baseFilter.instagramAccountId = accountId;

  const query = { ...baseFilter };

  if (tab === 'posts') {
    query.mediaProductType = 'FEED';
  } else if (tab === 'reels') {
    query.mediaProductType = 'REELS';
  } else if (tab === 'scheduled') {
    query.status = 'SCHEDULED';
  } else if (tab === 'published') {
    query.status = 'PUBLISHED';
  } else if (tab === 'drafts') {
    query.status = 'DRAFT';
  } else if (tab === 'failed') {
    query.status = 'FAILED';
  }

  if (status) query.status = status;
  if (mediaType) query.mediaType = mediaType;

  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) query.createdAt.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.createdAt.$lte = end;
    }
  }

  if (search) {
    const regex = new RegExp(search, 'i');
    query.$or = [{ caption: regex }, { locationName: regex }, { igMediaId: regex }];
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 12));
  const skip = (pageNum - 1) * limitNum;

  const [items, total, summaryAgg] = await Promise.all([
    InstagramMedia.find(query)
      .populate('instagramAccountId', 'username name profilePictureUrl')
      .populate('ctaLinkConfig.relatedAutomationId', 'name type status')
      .sort({ publishedAt: -1, scheduledAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    InstagramMedia.countDocuments(query),
    InstagramMedia.aggregate([
      { $match: baseFilter },
      {
        $group: {
          _id: null,
          totalPosts: { $sum: { $cond: [{ $eq: ['$mediaProductType', 'FEED'] }, 1, 0] } },
          totalReels: { $sum: { $cond: [{ $eq: ['$mediaProductType', 'REELS'] }, 1, 0] } },
          scheduled: { $sum: { $cond: [{ $eq: ['$status', 'SCHEDULED'] }, 1, 0] } },
          published: { $sum: { $cond: [{ $eq: ['$status', 'PUBLISHED'] }, 1, 0] } },
          drafts: { $sum: { $cond: [{ $eq: ['$status', 'DRAFT'] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ['$status', 'FAILED'] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const summary = summaryAgg[0] || {
    totalPosts: 0,
    totalReels: 0,
    scheduled: 0,
    published: 0,
    drafts: 0,
    failed: 0,
  };

  return {
    items,
    summary,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.ceil(total / limitNum),
      hasMore: skip + items.length < total,
    },
  };
};

/**
 * Validate and normalize optional CTA Link config on a Post/Reel
 */
const normalizeMediaCtaConfig = (ctaLinkConfig = {}) => {
  if (!ctaLinkConfig || (!ctaLinkConfig.url && !ctaLinkConfig.label)) {
    return { label: '', url: '', relatedAutomationId: null, usageType: 'NONE' };
  }
  if (ctaLinkConfig.url) {
    const check = validateHttpsUrl(ctaLinkConfig.url);
    if (!check.valid) {
      const err = new Error(`Content Link URL invalid: ${check.error}`);
      err.statusCode = 400;
      throw err;
    }
    return {
      label: String(ctaLinkConfig.label || '').trim().slice(0, 80),
      url: check.normalizedUrl,
      relatedAutomationId: ctaLinkConfig.relatedAutomationId || null,
      usageType: ctaLinkConfig.usageType || 'COMMENT_TO_DM',
    };
  }
  return {
    label: String(ctaLinkConfig.label || '').trim().slice(0, 80),
    url: '',
    relatedAutomationId: ctaLinkConfig.relatedAutomationId || null,
    usageType: ctaLinkConfig.usageType || 'COMMENT_TO_DM',
  };
};

const saveDraftMedia = async ({ organizationId, ownerId, userId, payload }) => {
  const account = await getOwnedAccount(organizationId, payload.instagramAccountId);
  const ctaLinkConfig = normalizeMediaCtaConfig(payload.ctaLinkConfig);
  const isReels = payload.mediaProductType === 'REELS' || payload.mediaType === 'REELS';

  if (payload.mediaId) {
    const existing = await InstagramMedia.findOne({ _id: payload.mediaId, organizationId });
    if (!existing) {
      const err = new Error('Media record not found');
      err.statusCode = 404;
      throw err;
    }
    if (existing.status === 'PUBLISHED') {
      // Only editable fields for published items in CRM: caption/ctaLinkConfig metadata
      if (payload.ctaLinkConfig !== undefined) existing.ctaLinkConfig = ctaLinkConfig;
      await existing.save();
      return existing;
    }
    existing.instagramAccountId = account._id;
    existing.mediaType = isReels ? 'REELS' : (payload.mediaType || 'IMAGE');
    existing.mediaProductType = isReels ? 'REELS' : 'FEED';
    existing.caption = String(payload.caption || '').slice(0, 2200);
    existing.mediaUrl = payload.mediaUrl || existing.mediaUrl;
    existing.thumbnailUrl = payload.thumbnailUrl || payload.mediaUrl || existing.thumbnailUrl;
    existing.locationName = payload.locationName || '';
    existing.ctaLinkConfig = ctaLinkConfig;
    existing.status = 'DRAFT';
    await existing.save();
    return existing;
  }

  return InstagramMedia.create({
    organizationId,
    ownerId,
    instagramAccountId: account._id,
    mediaType: isReels ? 'REELS' : (payload.mediaType || 'IMAGE'),
    mediaProductType: isReels ? 'REELS' : 'FEED',
    caption: String(payload.caption || '').slice(0, 2200),
    mediaUrl: payload.mediaUrl || '',
    thumbnailUrl: payload.thumbnailUrl || payload.mediaUrl || '',
    localFilePath: payload.localFilePath || '',
    mimeType: payload.mimeType || '',
    fileSize: Number(payload.fileSize || 0),
    locationName: payload.locationName || '',
    status: 'DRAFT',
    ctaLinkConfig,
    source: 'CREATED_IN_CRM',
    createdBy: userId,
  });
};

module.exports = {
  getUploadRoot,
  saveUploadedMediaFile,
  syncAccountMediaFromMeta,
  fetchActiveStoriesFromMeta,
  listMedia,
  normalizeMediaCtaConfig,
  saveDraftMedia,
};

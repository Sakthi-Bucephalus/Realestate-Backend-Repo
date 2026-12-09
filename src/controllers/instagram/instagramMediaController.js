const InstagramMedia = require('../../models/InstagramMedia');
const InstagramPublishingJob = require('../../models/InstagramPublishingJob');
const { resolveOwnerContext } = require('../../utils/ownerContext');
const mediaService = require('../../services/instagram/instagramMediaService');
const publishingService = require('../../services/instagram/instagramPublishingService');

const uploadMediaBinary = async (req, res, next) => {
  try {
    const mimeType = req.headers['content-type'];
    const originalName = req.headers['x-file-name'] || 'upload';
    const saved = await mediaService.saveUploadedMediaFile({
      organizationId: req.organizationId,
      buffer: req.body,
      mimeType,
      originalName: decodeURIComponent(String(originalName)),
    });
    return res.status(201).json({
      success: true,
      message: 'Media uploaded and validated',
      data: saved,
    });
  } catch (err) {
    next(err);
  }
};

const syncMediaFromMeta = async (req, res, next) => {
  try {
    const { accountId, limit = 25 } = req.body || {};
    if (!accountId) {
      return res.status(400).json({ success: false, message: 'accountId is required' });
    }
    const result = await mediaService.syncAccountMediaFromMeta({
      organizationId: req.organizationId,
      accountId,
      limit,
    });
    return res.json({
      success: true,
      message: `Synchronized ${result.syncedCount} media item(s) from Instagram`,
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

const getActiveStories = async (req, res, next) => {
  try {
    const { accountId } = req.query;
    if (!accountId) {
      return res.status(400).json({ success: false, message: 'accountId is required' });
    }
    const stories = await mediaService.fetchActiveStoriesFromMeta({
      organizationId: req.organizationId,
      accountId,
    });
    return res.json({ success: true, data: stories });
  } catch (err) {
    next(err);
  }
};

const listMedia = async (req, res, next) => {
  try {
    const result = await mediaService.listMedia({
      organizationId: req.organizationId,
      queryParams: req.query,
    });
    return res.json({
      success: true,
      data: result.items,
      summary: result.summary,
      pagination: result.pagination,
    });
  } catch (err) {
    next(err);
  }
};

const saveDraft = async (req, res, next) => {
  try {
    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    const saved = await mediaService.saveDraftMedia({
      organizationId,
      ownerId,
      userId,
      payload: req.body,
    });
    return res.status(201).json({
      success: true,
      message: 'Draft saved',
      data: saved,
    });
  } catch (err) {
    next(err);
  }
};

const publishOrSchedule = async (req, res, next) => {
  try {
    const { organizationId, ownerId, userId } = await resolveOwnerContext(req.user);
    const { scheduledAt = null, ...payload } = req.body || {};
    const result = await publishingService.submitMediaForPublishing({
      organizationId,
      ownerId,
      userId,
      payload,
      scheduleAt: scheduledAt,
    });
    return res.status(201).json({
      success: true,
      message: result.scheduled
        ? 'Content scheduled for publishing'
        : 'Content published to Instagram!',
      data: result,
    });
  } catch (err) {
    next(err);
  }
};

const deleteMedia = async (req, res, next) => {
  try {
    const media = await InstagramMedia.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!media) {
      return res.status(404).json({ success: false, message: 'Media record not found' });
    }
    if (media.status === 'PUBLISHED' && media.source === 'SYNCED_FROM_META') {
      return res.status(400).json({
        success: false,
        message: 'Meta Graph API does not allow deleting published Instagram posts via third-party API. Delete directly from the Instagram app, then refresh.',
      });
    }
    await InstagramPublishingJob.updateMany(
      { organizationId: req.organizationId, mediaRecordId: media._id, status: 'SCHEDULED' },
      { $set: { status: 'CANCELLED' } }
    );
    await media.deleteOne();
    return res.json({ success: true, message: 'Content removed from CRM library' });
  } catch (err) {
    next(err);
  }
};

const listPublishingJobs = async (req, res, next) => {
  try {
    const jobs = await InstagramPublishingJob.find({ organizationId: req.organizationId })
      .populate('mediaRecordId', 'caption mediaType mediaProductType status thumbnailUrl')
      .populate('instagramAccountId', 'username')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ success: true, data: jobs });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  uploadMediaBinary,
  syncMediaFromMeta,
  getActiveStories,
  listMedia,
  saveDraft,
  publishOrSchedule,
  deleteMedia,
  listPublishingJobs,
};

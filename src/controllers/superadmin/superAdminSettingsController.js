const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');
const { getPlatformSettings } = require('../../services/subscriptionService');
const {
  decodeBase64Image,
  saveQrCodeImage,
  removeOldQrFileSafely,
} = require('../../services/uploadService');

const logAudit = async (adminId, adminName, action, details = {}, req = null) => {
  try {
    await SuperAdminAuditLog.create({
      superAdminId: adminId,
      superAdminName: adminName || 'Super Admin',
      action,
      entityType: 'PlatformSettings',
      entityId: 'default',
      details,
      ipAddress: req?.ip || '',
      userAgent: req?.headers ? req.headers['user-agent'] || '' : '',
    });
  } catch (err) {
    console.error('[SuperAdminAudit] Settings log error:', err.message);
  }
};

const getSettings = async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    return res.json({
      success: true,
      data: settings,
    });
  } catch (err) {
    next(err);
  }
};

const updateSubscriptionSettings = async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    const {
      planName,
      planDescription,
      price,
      currency,
      durationUnit,
      durationValue,
      freeTrialDays,
      freeTrialPlanName,
      paymentInstructions,
      globalSubscriptionEnforcement,
      autoActivateOnApproval,
      allowEarlyRenewal,
      earlyRenewalPreserveDays,
      reminders,
    } = req.body || {};

    if (planName !== undefined) settings.planName = String(planName).trim() || settings.planName;
    if (planDescription !== undefined) settings.planDescription = String(planDescription).trim();
    if (price !== undefined) {
      const p = Number(price);
      if (Number.isNaN(p) || p < 0) {
        return res.status(400).json({ success: false, message: 'Price must be a valid non-negative number.' });
      }
      settings.price = p;
    }
    if (currency !== undefined) settings.currency = String(currency).trim() || 'INR';
    if (durationUnit !== undefined && ['days', 'months'].includes(durationUnit)) {
      settings.durationUnit = durationUnit;
    }
    if (durationValue !== undefined) {
      const dv = parseInt(durationValue, 10);
      if (!dv || dv < 1) {
        return res.status(400).json({ success: false, message: 'Duration value must be at least 1.' });
      }
      settings.durationValue = dv;
    }
    if (freeTrialDays !== undefined) {
      const td = parseInt(freeTrialDays, 10);
      if (!td || td < 1 || td > 365) {
        return res.status(400).json({ success: false, message: 'Free trial duration must be between 1 and 365 days.' });
      }
      settings.freeTrialDays = td;
    }
    if (freeTrialPlanName !== undefined) {
      settings.freeTrialPlanName = String(freeTrialPlanName).trim() || settings.freeTrialPlanName;
    }
    if (paymentInstructions !== undefined) {
      settings.paymentInstructions = String(paymentInstructions).trim();
    }
    if (globalSubscriptionEnforcement !== undefined) {
      settings.globalSubscriptionEnforcement = Boolean(globalSubscriptionEnforcement);
    }
    if (autoActivateOnApproval !== undefined) {
      settings.autoActivateOnApproval = Boolean(autoActivateOnApproval);
    }
    if (allowEarlyRenewal !== undefined) {
      settings.allowEarlyRenewal = Boolean(allowEarlyRenewal);
    }
    if (earlyRenewalPreserveDays !== undefined) {
      settings.earlyRenewalPreserveDays = Boolean(earlyRenewalPreserveDays);
    }

    if (reminders !== undefined && typeof reminders === 'object') {
      if (reminders.enabled !== undefined) {
        settings.reminders.enabled = Boolean(reminders.enabled);
      }
      if (Array.isArray(reminders.schedule)) {
        const sanitizedSchedule = reminders.schedule
          .map((item) => ({
            daysBefore: Math.max(0, Math.min(90, parseInt(item.daysBefore, 10) || 0)),
            enabled: item.enabled !== false,
            message: String(
              item.message ||
                'Your LevoraLead subscription expires in {days} day(s). Renew now to continue enjoying unlimited access.'
            ).trim(),
          }))
          .sort((a, b) => b.daysBefore - a.daysBefore);
        settings.reminders.schedule = sanitizedSchedule;
      }
    }

    settings.updatedBy = req.superAdmin._id;
    await settings.save();

    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'SUBSCRIPTION_SETTINGS_UPDATED',
      {
        planName: settings.planName,
        price: settings.price,
        durationUnit: settings.durationUnit,
        durationValue: settings.durationValue,
        freeTrialDays: settings.freeTrialDays,
        globalSubscriptionEnforcement: settings.globalSubscriptionEnforcement,
      },
      req
    );

    return res.json({
      success: true,
      message: 'Subscription settings saved and applied across the platform.',
      data: settings,
    });
  } catch (err) {
    next(err);
  }
};

const uploadQrCode = async (req, res, next) => {
  try {
    let buffer;
    let declaredMime = '';

    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      buffer = req.body;
      declaredMime = req.headers['content-type'] || '';
    } else if (req.body?.qrBase64) {
      const decoded = decodeBase64Image(req.body.qrBase64, req.body.mimeType || '');
      buffer = decoded.buffer;
      declaredMime = decoded.declaredMime;
    } else {
      return res.status(400).json({
        success: false,
        message: 'QR code image payload is required (PNG, JPG, JPEG, or WEBP).',
      });
    }

    const saved = await saveQrCodeImage({ buffer, declaredMime });
    const settings = await getPlatformSettings();
    const oldQrPath = settings.qrCodePath;

    settings.qrCodePath = saved.relativePath;
    settings.qrCodeMeta = {
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      fileSize: saved.fileSize,
      uploadedAt: new Date(),
      uploadedBy: req.superAdmin._id,
    };
    settings.updatedBy = req.superAdmin._id;
    await settings.save();

    // Only remove old QR file AFTER new QR is safely written and persisted in DB
    if (oldQrPath && oldQrPath !== saved.relativePath) {
      await removeOldQrFileSafely(oldQrPath);
    }

    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'PAYMENT_QR_UPDATED',
      {
        qrCodePath: saved.relativePath,
        fileName: saved.fileName,
        mimeType: saved.mimeType,
        fileSize: saved.fileSize,
      },
      req
    );

    return res.status(201).json({
      success: true,
      message: 'Payment QR code uploaded and activated successfully.',
      data: {
        qrCodePath: settings.qrCodePath,
        qrCodeMeta: settings.qrCodeMeta,
      },
    });
  } catch (err) {
    next(err);
  }
};

const updateNotificationSettings = async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    const prefs = req.body || {};

    const nextPrefs = {
      soundEnabled:
        prefs.soundEnabled !== undefined
          ? Boolean(prefs.soundEnabled)
          : settings.notificationPreferences.soundEnabled,
      paymentNotification:
        prefs.paymentNotification !== undefined
          ? Boolean(prefs.paymentNotification)
          : settings.notificationPreferences.paymentNotification,
      registrationNotification:
        prefs.registrationNotification !== undefined
          ? Boolean(prefs.registrationNotification)
          : settings.notificationPreferences.registrationNotification,
      subscriptionNotification:
        prefs.subscriptionNotification !== undefined
          ? Boolean(prefs.subscriptionNotification)
          : settings.notificationPreferences.subscriptionNotification,
      systemAlertNotification:
        prefs.systemAlertNotification !== undefined
          ? Boolean(prefs.systemAlertNotification)
          : settings.notificationPreferences.systemAlertNotification,
      volume:
        prefs.volume !== undefined
          ? Math.max(0, Math.min(1, Number(prefs.volume)))
          : settings.notificationPreferences.volume,
    };

    settings.notificationPreferences = nextPrefs;
    settings.updatedBy = req.superAdmin._id;
    await settings.save();

    await logAudit(
      req.superAdmin._id,
      req.superAdmin.fullName,
      'NOTIFICATION_SETTINGS_UPDATED',
      nextPrefs,
      req
    );

    return res.json({
      success: true,
      message: 'Notification preferences saved.',
      data: settings.notificationPreferences,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getSettings,
  updateSubscriptionSettings,
  uploadQrCode,
  updateNotificationSettings,
};

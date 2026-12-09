const {
  INSTAGRAM_MAX_CONFIGURED_BUTTONS,
  INSTAGRAM_MESSAGE_FORMATS,
} = require('../../constants/instagram');

const UNSAFE_SCHEMES = ['javascript:', 'data:', 'vbscript:', 'file:', 'about:', 'blob:'];

/**
 * Validate destination URL: allow HTTPS URLs by default and reject unsafe schemes.
 */
const validateHttpsUrl = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'Destination URL is required.' };
  }

  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();

  for (const scheme of UNSAFE_SCHEMES) {
    if (lower.startsWith(scheme)) {
      return { valid: false, error: `Unsafe URL scheme "${scheme}" is not permitted.` };
    }
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid URL format. Must be a valid https:// URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Only HTTPS destination URLs are permitted for Instagram CTA buttons.',
    };
  }

  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    return { valid: false, error: 'Destination URL must include a valid public domain name.' };
  }

  return { valid: true, normalizedUrl: parsed.toString() };
};

/**
 * Validate up to 4 configured CTA buttons and check format-specific delivery limits.
 * Never silently strips configured buttons.
 */
const validateCtaButtons = (buttons = [], messageFormat = 'button_template', options = {}) => {
  const { requireDeliveryCompliance = false } = options;
  const errors = [];
  const warnings = [];

  if (!Array.isArray(buttons)) {
    return {
      valid: false,
      errors: ['ctaButtons must be an array.'],
      warnings: [],
      normalizedButtons: [],
      activeDeliveryButtons: [],
      formatMeta: INSTAGRAM_MESSAGE_FORMATS[messageFormat] || INSTAGRAM_MESSAGE_FORMATS.button_template,
      exceedsDeliveryLimit: false,
    };
  }

  if (buttons.length > INSTAGRAM_MAX_CONFIGURED_BUTTONS) {
    errors.push(`Maximum ${INSTAGRAM_MAX_CONFIGURED_BUTTONS} CTA buttons can be configured per automation.`);
  }

  const formatMeta =
    INSTAGRAM_MESSAGE_FORMATS[messageFormat] || INSTAGRAM_MESSAGE_FORMATS.button_template;

  const seenLabels = new Set();
  const seenUrls = new Set();
  const normalizedButtons = [];

  buttons.forEach((btn, idx) => {
    const label = String(btn?.label || '').trim();
    const urlRaw = String(btn?.url || '').trim();
    const type = ['web_url', 'postback', 'phone', 'link'].includes(btn?.type) ? btn.type : 'web_url';
    const order = typeof btn?.order === 'number' ? btn.order : idx;
    const enabled = btn?.enabled !== false;
    const selectedForDelivery = btn?.selectedForDelivery !== false;

    if (!label) {
      errors.push(`Button #${idx + 1}: Button label is required.`);
    } else if (label.length > 80) {
      errors.push(`Button #${idx + 1}: Button label cannot exceed 80 characters.`);
    }

    const labelKey = label.toLowerCase();
    if (label && seenLabels.has(labelKey)) {
      errors.push(`Duplicate button label "${label}". Each CTA button must have a unique label.`);
    }
    if (label) seenLabels.add(labelKey);

    const urlCheck = validateHttpsUrl(urlRaw);
    if (!urlCheck.valid) {
      errors.push(`Button "${label || `#${idx + 1}`}": ${urlCheck.error}`);
    } else {
      const urlKey = urlCheck.normalizedUrl.toLowerCase();
      if (seenUrls.has(urlKey)) {
        errors.push(`Duplicate destination URL "${urlCheck.normalizedUrl}". Use unique URLs per CTA button.`);
      }
      seenUrls.add(urlKey);
    }

    normalizedButtons.push({
      ...(btn?._id ? { _id: btn._id } : {}),
      label,
      url: urlCheck.valid ? urlCheck.normalizedUrl : urlRaw,
      type,
      order,
      enabled,
      selectedForDelivery,
    });
  });

  normalizedButtons.sort((a, b) => a.order - b.order);
  normalizedButtons.forEach((b, i) => {
    b.order = i;
  });

  const activeDeliveryButtons = normalizedButtons.filter((b) => b.enabled && b.selectedForDelivery);
  const maxDelivered = formatMeta.maxDeliveredButtons;
  const exceedsDeliveryLimit = activeDeliveryButtons.length > maxDelivered;

  if (exceedsDeliveryLimit) {
    const warningMsg =
      maxDelivered === 0
        ? `Selected format "${formatMeta.label}" does not support clickable CTA buttons (${activeDeliveryButtons.length} currently marked for delivery). Switch to Button Template or uncheck buttons for delivery.`
        : `Selected format "${formatMeta.label}" supports at most ${maxDelivered} delivered CTA buttons, but ${activeDeliveryButtons.length} are currently selected for delivery. Please disable or unselect ${activeDeliveryButtons.length - maxDelivered} button(s) for delivery; configured buttons will remain saved.`;
    warnings.push(warningMsg);

    if (requireDeliveryCompliance) {
      errors.push(warningMsg);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    normalizedButtons,
    activeDeliveryButtons,
    formatMeta,
    exceedsDeliveryLimit,
  };
};

module.exports = {
  validateHttpsUrl,
  validateCtaButtons,
};

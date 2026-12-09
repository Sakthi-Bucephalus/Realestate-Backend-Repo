/**
 * Shared keyword matching & personalization utilities for DM, Comment, and Story automations
 */

const normalizeText = (text = '', caseSensitive = false) => {
  const str = String(text || '').trim();
  return caseSensitive ? str : str.toLowerCase();
};

const evaluateAutomationMatch = (automation, incomingText = '', now = new Date()) => {
  if (!automation || automation.status !== 'ACTIVE') {
    return { matched: false, reason: 'INACTIVE' };
  }

  const startDate = automation.settings?.startDate ? new Date(automation.settings.startDate) : null;
  const endDate = automation.settings?.endDate ? new Date(automation.settings.endDate) : null;
  if (startDate && now < startDate) {
    return { matched: false, reason: 'NOT_STARTED' };
  }
  if (endDate && now > endDate) {
    return { matched: false, reason: 'EXPIRED' };
  }

  const caseSensitive = Boolean(automation.triggers?.caseSensitive);
  const rawIncoming = String(incomingText || '').trim();
  const normalizedIncoming = normalizeText(rawIncoming, caseSensitive);

  // Check opt-out keywords first
  const optOutKeywords = (automation.settings?.optOutKeywords || []).map((k) =>
    normalizeText(k, false)
  );
  if (optOutKeywords.some((kw) => kw && normalizedIncoming.toLowerCase() === kw)) {
    return { matched: false, reason: 'OPT_OUT' };
  }

  // Check exclusion keywords
  const exclusions = (automation.triggers?.exclusionKeywords || [])
    .map((k) => normalizeText(k, caseSensitive))
    .filter(Boolean);

  for (const ex of exclusions) {
    if (normalizedIncoming.includes(ex)) {
      return { matched: false, reason: 'EXCLUSION_MATCHED', exclusionKeyword: ex };
    }
  }

  const matchType = automation.triggers?.matchType || 'CONTAINS';
  const keywords = (automation.triggers?.keywords || [])
    .map((k) => normalizeText(k, caseSensitive))
    .filter(Boolean);

  if (matchType === 'ANY') {
    return {
      matched: rawIncoming.length > 0,
      matchedKeyword: keywords[0] || '*',
    };
  }

  if (keywords.length === 0) {
    return { matched: false, reason: 'NO_KEYWORDS_CONFIGURED' };
  }

  if (matchType === 'EXACT') {
    const matchedKeyword = keywords.find((kw) => normalizedIncoming === kw);
    return matchedKeyword
      ? { matched: true, matchedKeyword }
      : { matched: false, reason: 'NO_MATCH' };
  }

  // CONTAINS (default)
  const matchedKeyword = keywords.find((kw) => normalizedIncoming.includes(kw));
  return matchedKeyword
    ? { matched: true, matchedKeyword }
    : { matched: false, reason: 'NO_MATCH' };
};

const renderPersonalizedText = (template = '', context = {}) => {
  const name = context.name || context.username || 'there';
  const firstName = String(name).split(/\s+/)[0] || name;
  const username = context.username ? `@${String(context.username).replace(/^@/, '')}` : 'there';
  const accountUsername = context.accountUsername
    ? `@${String(context.accountUsername).replace(/^@/, '')}`
    : '';

  return String(template || '')
    .replace(/\{\{\s*name\s*\}\}/gi, name)
    .replace(/\{\{\s*first_name\s*\}\}/gi, firstName)
    .replace(/\{\{\s*username\s*\}\}/gi, username)
    .replace(/\{\{\s*account_username\s*\}\}/gi, accountUsername);
};

module.exports = {
  normalizeText,
  evaluateAutomationMatch,
  renderPersonalizedText,
};

/**
 * Official Instagram Business API Constants, Limits & Defaults
 */

const INSTAGRAM_INTEGRATION_METHODS = {
  INSTAGRAM_LOGIN: 'INSTAGRAM_LOGIN',
  FACEBOOK_LOGIN: 'FACEBOOK_LOGIN',
};

const INSTAGRAM_LOGIN_SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
  'instagram_business_content_publish',
];

const INSTAGRAM_FACEBOOK_LOGIN_SCOPES = [
  'instagram_basic',
  'instagram_manage_messages',
  'instagram_manage_comments',
  'instagram_content_publish',
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_metadata',
];

const INSTAGRAM_MAX_CONFIGURED_BUTTONS = 4;

// Official Instagram Messaging Template Button Limits
const INSTAGRAM_MESSAGE_FORMATS = {
  button_template: {
    key: 'button_template',
    label: 'Button Template (Official Interactive Buttons)',
    maxDeliveredButtons: 3,
    supportsClickableButtons: true,
    description: 'Supports up to 3 clickable URL buttons in a single Instagram DM.',
  },
  generic_template: {
    key: 'generic_template',
    label: 'Generic Card Template',
    maxDeliveredButtons: 3,
    supportsClickableButtons: true,
    description: 'Rich card with title/subtitle and up to 3 clickable URL buttons.',
  },
  text_with_links: {
    key: 'text_with_links',
    label: 'Plain Text Message',
    maxDeliveredButtons: 0,
    supportsClickableButtons: false,
    description: 'Sends plain text only (no interactive CTA button template).',
  },
};

const INSTAGRAM_AUTOMATION_TYPES = {
  DM: 'DM',
  COMMENT: 'COMMENT',
  STORY: 'STORY',
};

const INSTAGRAM_NOTIFICATION_TYPES = [
  'instagram_account_connected',
  'instagram_account_disconnected',
  'token_expired',
  'automation_activated',
  'automation_paused',
  'new_conversation',
  'new_lead_generated',
  'message_sent',
  'message_failed',
  'comment_automation_triggered',
  'publishing_completed',
  'publishing_failed',
  'scheduled_content_due',
  'meta_api_permission_error',
];

const DEFAULT_QUALIFICATION_QUESTIONS = [
  {
    key: 'interested_property',
    question: 'Which property are you interested in?',
    fieldMapping: 'notes',
    required: false,
  },
  {
    key: 'budget',
    question: 'What is your budget?',
    fieldMapping: 'budgetMax',
    required: false,
  },
  {
    key: 'preferred_location',
    question: 'Which location do you prefer?',
    fieldMapping: 'preferredLocation',
    required: false,
  },
  {
    key: 'property_type',
    question: 'Are you looking for a plot, villa or apartment?',
    fieldMapping: 'preferredPropertyType',
    required: false,
  },
  {
    key: 'purchase_timeline',
    question: 'When are you planning to purchase?',
    fieldMapping: 'notes',
    required: false,
  },
  {
    key: 'site_visit',
    question: 'Would you like to schedule a site visit?',
    fieldMapping: 'notes',
    required: false,
  },
];

module.exports = {
  INSTAGRAM_INTEGRATION_METHODS,
  INSTAGRAM_LOGIN_SCOPES,
  INSTAGRAM_FACEBOOK_LOGIN_SCOPES,
  INSTAGRAM_MAX_CONFIGURED_BUTTONS,
  INSTAGRAM_MESSAGE_FORMATS,
  INSTAGRAM_AUTOMATION_TYPES,
  INSTAGRAM_NOTIFICATION_TYPES,
  DEFAULT_QUALIFICATION_QUESTIONS,
};

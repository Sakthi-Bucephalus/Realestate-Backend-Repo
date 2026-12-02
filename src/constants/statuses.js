const LEAD_STATUSES = {
  NEW: 'New',
  HOT: 'Hot',
  WARM: 'Warm',
  COLD: 'Cold',
  INTERESTED: 'Interested',
  NOT_INTERESTED: 'Not Interested',
  IN_PROGRESS: 'In Progress',
  CONTACTED: 'Contacted',
  SITE_VISIT_SCHEDULED: 'Site Visit Scheduled',
  NEGOTIATION: 'Negotiation',
  CONVERTED: 'Converted',
  LOST: 'Lost',
};

const LEAD_PRIORITIES = {
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
  URGENT: 'Urgent',
};

const LEAD_SOURCES = [
  'Meta Lead Ads',
  'Facebook',
  'Instagram',
  'Website',
  'Referral',
  'Walk-in',
  'Social Media',
  'Advertisement',
  'Cold Call',
  'Channel Partner',
  'Other',
];

const PROPERTY_TYPES = {
  RESIDENTIAL_PLOT: 'Residential Plot',
  VILLA_HOUSE: 'Villa / House',
  APARTMENT: 'Apartment',
  COMMERCIAL: 'Commercial',
  LAND: 'Agricultural Land',
  INDUSTRIAL: 'Industrial',
};

const PROPERTY_AVAILABILITY = {
  AVAILABLE: 'Available',
  RESERVED: 'Reserved',
  SOLD: 'Sold',
  INACTIVE: 'Inactive',
};

const AREA_UNITS = ['sq.ft', 'sq.yd', 'acres', 'cents', 'guntha'];

const SITE_VISIT_STATUSES = {
  SCHEDULED: 'Scheduled',
  ON_THE_WAY: 'On The Way',
  CHECKED_IN: 'Checked In',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  MISSED: 'Missed',
  RESCHEDULED: 'Rescheduled',
  NO_SHOW: 'No Show',
};

const GPS_VERIFICATION_STATUSES = {
  VERIFIED: 'GPS Verified',
  OUTSIDE_PROPERTY: 'Outside Property Location',
  POOR_ACCURACY: 'Poor GPS Accuracy',
  PROPERTY_NOT_CONFIGURED: 'Property GPS Not Configured',
  PERMISSION_DENIED: 'GPS Permission Denied',
  UNAVAILABLE: 'GPS Unavailable',
  MANUALLY_OVERRIDDEN: 'Manually Overridden',
};

const SITE_VISIT_OUTCOMES = [
  'Pending Visit',
  'Interested',
  'Highly Interested',
  'Negotiation Required',
  'Follow-up Required',
  'Not Interested',
  'Site Visit Completed',
  'Ready to Book',
  'Negotiating Price',
  'Needs Follow-up',
  'Budget Mismatch',
  'Location Not Preferred',
  'Did Not Turn Up',
  'Other',
];

const BOOKING_STATUSES = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Pending Approval',
  CONFIRMED: 'Confirmed',
  CANCELLED: 'Cancelled',
  COMPLETED: 'Completed',
};

const PAYMENT_METHODS = [
  'Bank Transfer (NEFT/RTGS/IMPS)',
  'UPI',
  'Cheque',
  'Cash',
  'Demand Draft',
  'Credit/Debit Card',
];

const PAYMENT_STATUSES = {
  PENDING: 'Pending',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  REFUNDED: 'Refunded',
  CANCELLED: 'Cancelled',
};

const PAYMENT_TYPES = [
  'Booking Advance',
  'Installment',
  'Part Payment',
  'Final Settlement',
  'Registration Fees',
  'Other Charge',
];

const EMPLOYEE_STATUSES = {
  ACTIVE: 'Active',
  INACTIVE: 'Inactive',
  ONBOARDING: 'Onboarding',
};

const ACCOUNT_STATUSES = {
  PENDING_VERIFICATION: 'pending_verification',
  PENDING_APPROVAL: 'pending_approval',
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  DEACTIVATED: 'deactivated',
};

const AUDIT_ACTIONS = {
  LOGIN: 'LOGIN',
  LOGOUT: 'LOGOUT',
  LOGIN_FAILED: 'LOGIN_FAILED',
  MD_REGISTERED: 'MD_REGISTERED',
  OTP_VERIFIED: 'OTP_VERIFIED',
  USER_CREATED: 'USER_CREATED',
  USER_UPDATED: 'USER_UPDATED',
  USER_STATUS_CHANGED: 'USER_STATUS_CHANGED',
  USER_SUSPENDED: 'USER_SUSPENDED',
  USER_REACTIVATED: 'USER_REACTIVATED',
  DIRECTOR_DELEGATION_CHANGED: 'DIRECTOR_DELEGATION_CHANGED',
  PASSWORD_RESET: 'PASSWORD_RESET',
  PERMISSION_UPDATED: 'PERMISSION_UPDATED',
  MODULE_TOGGLED: 'MODULE_TOGGLED',
  LEAD_CREATED: 'LEAD_CREATED',
  LEAD_UPDATED: 'LEAD_UPDATED',
  LEAD_CONVERTED: 'LEAD_CONVERTED',
  PROPERTY_CREATED: 'PROPERTY_CREATED',
  PROPERTY_UPDATED: 'PROPERTY_UPDATED',
  PROPERTY_STATUS_CHANGED: 'PROPERTY_STATUS_CHANGED',
  PROPERTY_GPS_UPDATED: 'PROPERTY_GPS_UPDATED',
  SITE_VISIT_SCHEDULED: 'SITE_VISIT_SCHEDULED',
  SITE_VISIT_UPDATED: 'SITE_VISIT_UPDATED',
  SITE_VISIT_ASSIGNED: 'SITE_VISIT_ASSIGNED',
  SITE_VISIT_RESCHEDULED: 'SITE_VISIT_RESCHEDULED',
  SITE_VISIT_CANCELLED: 'SITE_VISIT_CANCELLED',
  SITE_VISIT_STATUS_CHANGED: 'SITE_VISIT_STATUS_CHANGED',
  SITE_VISIT_CHECK_IN: 'SITE_VISIT_CHECK_IN',
  SITE_VISIT_CHECK_OUT: 'SITE_VISIT_CHECK_OUT',
  SITE_VISIT_GPS_OVERRIDE: 'SITE_VISIT_GPS_OVERRIDE',
  SITE_VISIT_MISSED: 'SITE_VISIT_MISSED',
  SITE_VISIT_OUTCOME: 'SITE_VISIT_OUTCOME',
  BOOKING_CREATED: 'BOOKING_CREATED',
  BOOKING_CONFIRMED: 'BOOKING_CONFIRMED',
  BOOKING_CANCELLED: 'BOOKING_CANCELLED',
  PAYMENT_RECORDED: 'PAYMENT_RECORDED',
  PAYMENT_REVERSED: 'PAYMENT_REVERSED',
  DATA_EXPORTED: 'DATA_EXPORTED',
};

module.exports = {
  LEAD_STATUSES,
  LEAD_PRIORITIES,
  LEAD_SOURCES,
  PROPERTY_TYPES,
  PROPERTY_AVAILABILITY,
  AREA_UNITS,
  SITE_VISIT_STATUSES,
  GPS_VERIFICATION_STATUSES,
  SITE_VISIT_OUTCOMES,
  BOOKING_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  PAYMENT_TYPES,
  EMPLOYEE_STATUSES,
  ACCOUNT_STATUSES,
  AUDIT_ACTIONS,
};

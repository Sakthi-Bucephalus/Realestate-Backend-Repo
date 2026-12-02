const SiteVisit = require('../models/SiteVisit');
const SiteVisitAuditLog = require('../models/SiteVisitAuditLog');
const Property = require('../models/Property');
const User = require('../models/User');
const { ROLES } = require('../constants/roles');
const {
  SITE_VISIT_STATUSES,
  GPS_VERIFICATION_STATUSES,
} = require('../constants/statuses');
const {
  buildSiteVisitScopeQuery,
  canAccessSiteVisit,
  isMonitoringRole,
} = require('../utils/dataScope');
const { hasValidPropertyCoordinates } = require('../utils/geo');
const { handleSseConnection } = require('../services/realtimeService');

const rejectReferrals = (req, res) => {
  if (req.user?.role === ROLES.REFERRALS) {
    res.status(403).json({
      success: false,
      message: 'Forbidden: Referral accounts do not have GPS monitoring access.',
    });
    return true;
  }
  return false;
};

/**
 * Helper to apply monitoring / history filters on top of role scope query.
 */
const buildFilteredVisitQuery = async (req) => {
  const {
    search = '',
    employeeSearch = '',
    customerSearch = '',
    propertySearch = '',
    businessUnit = '',
    zone = '',
    team = '',
    visitStatus = '',
    gpsStatus = '',
    assignedTo = '',
    propertyId = '',
    date = '',
    startDate = '',
    endDate = '',
  } = req.query;

  const query = buildSiteVisitScopeQuery(req.user, {});

  if (businessUnit) {
    query.$and = [...(query.$and || []), { businessUnit: new RegExp(`^${businessUnit}$`, 'i') }];
  }
  if (zone) {
    query.$and = [...(query.$and || []), { zone: new RegExp(`^${zone}$`, 'i') }];
  }
  if (team) {
    query.$and = [...(query.$and || []), { team: new RegExp(`^${team}$`, 'i') }];
  }
  if (visitStatus) {
    query.$and = [...(query.$and || []), { status: visitStatus }];
  }
  if (propertyId) {
    query.$and = [...(query.$and || []), { propertyId }];
  }
  if (assignedTo && isMonitoringRole(req.user)) {
    query.$and = [...(query.$and || []), { assignedTo }];
  }

  if (gpsStatus) {
    if (gpsStatus === 'No GPS' || gpsStatus === 'Pending') {
      query['checkIn.serverTimestamp'] = null;
    } else {
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { 'checkIn.verificationStatus': gpsStatus },
            { 'checkOut.verificationStatus': gpsStatus },
          ],
        },
      ];
    }
  }

  if (date) {
    const start = new Date(date);
    start.setHours(0, 0, 0, 0);
    const end = new Date(date);
    end.setHours(23, 59, 59, 999);
    query.scheduledTime = { $gte: start, $lte: end };
  } else if (startDate || endDate) {
    query.scheduledTime = {};
    if (startDate) query.scheduledTime.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.scheduledTime.$lte = end;
    }
  }

  if (employeeSearch) {
    const empRegex = new RegExp(employeeSearch.trim(), 'i');
    const matchedEmps = await User.find({
      organizationId: req.organizationId,
      $or: [{ firstName: empRegex }, { lastName: empRegex }, { employeeId: empRegex }],
    })
      .select('_id')
      .lean();
    query.$and = [
      ...(query.$and || []),
      { assignedTo: { $in: matchedEmps.map((e) => e._id) } },
    ];
  }

  if (customerSearch) {
    const custRegex = new RegExp(customerSearch.trim(), 'i');
    query.$and = [
      ...(query.$and || []),
      { $or: [{ visitorName: custRegex }, { visitorPhone: custRegex }] },
    ];
  }

  if (propertySearch) {
    const propRegex = new RegExp(propertySearch.trim(), 'i');
    const matchedProps = await Property.find({
      organizationId: req.organizationId,
      $or: [
        { title: propRegex },
        { unitNumber: propRegex },
        { projectName: propRegex },
        { 'location.city': propRegex },
        { 'location.locality': propRegex },
      ],
    })
      .select('_id')
      .lean();
    query.$and = [
      ...(query.$and || []),
      { propertyId: { $in: matchedProps.map((p) => p._id) } },
    ];
  }

  if (search) {
    const regex = new RegExp(search.trim(), 'i');
    const [matchedEmps, matchedProps] = await Promise.all([
      User.find({
        organizationId: req.organizationId,
        $or: [{ firstName: regex }, { lastName: regex }],
      })
        .select('_id')
        .lean(),
      Property.find({
        organizationId: req.organizationId,
        $or: [{ title: regex }, { unitNumber: regex }, { 'location.locality': regex }],
      })
        .select('_id')
        .lean(),
    ]);

    query.$and = [
      ...(query.$and || []),
      {
        $or: [
          { visitCode: regex },
          { visitorName: regex },
          { visitorPhone: regex },
          { assignedTo: { $in: matchedEmps.map((e) => e._id) } },
          { propertyId: { $in: matchedProps.map((p) => p._id) } },
        ],
      },
    ];
  }

  return query;
};

/**
 * Computes monitoring semantics strictly from stored GPS records.
 */
const formatMonitoringVisit = (visit) => {
  const hasCheckInGps = Boolean(visit.checkIn?.captured && visit.checkIn?.latitude != null);
  const hasCheckOutGps = Boolean(visit.checkOut?.captured && visit.checkOut?.latitude != null);

  let monitoringState = 'NO_GPS';
  if (visit.status === SITE_VISIT_STATUSES.COMPLETED && hasCheckOutGps) {
    monitoringState = 'CHECKED_OUT';
  } else if (visit.status === SITE_VISIT_STATUSES.CHECKED_IN && hasCheckInGps) {
    monitoringState = 'CHECKED_IN';
  } else if (hasCheckOutGps) {
    monitoringState = 'CHECKED_OUT';
  } else if (hasCheckInGps) {
    monitoringState = visit.status === SITE_VISIT_STATUSES.COMPLETED ? 'CHECKED_OUT' : 'CHECKED_IN';
  }

  const propConfigured = hasValidPropertyCoordinates(visit.propertyId);

  return {
    ...visit,
    monitoringState,
    propertyGpsConfigured: propConfigured,
  };
};

// 1. Live GPS Monitoring Feed (3-Panel Dashboard for authorized management)
const getLiveMonitoringFeed = async (req, res, next) => {
  try {
    if (rejectReferrals(req, res)) return;
    if (!isMonitoringRole(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Live GPS Monitoring is restricted to authorized management roles.',
      });
    }

    const query = await buildFilteredVisitQuery(req);

    const [visits, scopedAllVisits] = await Promise.all([
      SiteVisit.find(query)
        .populate('propertyId', 'title unitNumber projectName propertyCode location propertyType pricing')
        .populate('assignedTo', 'firstName lastName email phone role department zone team avatar employeeId')
        .populate('leadId', 'name phone email leadCode status')
        .populate('customerId', 'name phone email customerCode')
        .sort({ 'lastKnownLocation.serverTimestamp': -1, scheduledTime: -1 })
        .limit(150)
        .lean(),
      SiteVisit.find(buildSiteVisitScopeQuery(req.user, {}))
        .select('zone team businessUnit assignedTo propertyId')
        .populate('assignedTo', 'firstName lastName')
        .populate('propertyId', 'title unitNumber')
        .lean(),
    ]);

    const formatted = visits.map(formatMonitoringVisit);

    const zones = Array.from(new Set(scopedAllVisits.map((v) => v.zone).filter(Boolean))).sort();
    const teams = Array.from(new Set(scopedAllVisits.map((v) => v.team).filter(Boolean))).sort();
    const businessUnits = Array.from(
      new Set(scopedAllVisits.map((v) => v.businessUnit).filter(Boolean))
    ).sort();

    const employeeMap = new Map();
    const propertyMap = new Map();
    for (const v of scopedAllVisits) {
      if (v.assignedTo?._id) {
        employeeMap.set(String(v.assignedTo._id), {
          _id: v.assignedTo._id,
          name: `${v.assignedTo.firstName} ${v.assignedTo.lastName}`.trim(),
        });
      }
      if (v.propertyId?._id) {
        propertyMap.set(String(v.propertyId._id), {
          _id: v.propertyId._id,
          title: `${v.propertyId.title} (#${v.propertyId.unitNumber})`,
        });
      }
    }

    return res.json({
      success: true,
      data: formatted,
      summary: {
        total: formatted.length,
        checkedIn: formatted.filter((v) => v.monitoringState === 'CHECKED_IN').length,
        checkedOut: formatted.filter((v) => v.monitoringState === 'CHECKED_OUT').length,
        noGps: formatted.filter((v) => v.monitoringState === 'NO_GPS').length,
        gpsVerified: formatted.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.VERIFIED
        ).length,
        outsideGeofence: formatted.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY
        ).length,
      },
      filterOptions: {
        zones,
        teams,
        businessUnits,
        employees: Array.from(employeeMap.values()),
        properties: Array.from(propertyMap.values()),
      },
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
};

// 2. GPS Overview & Business-Owner Analytics (100% real DB records)
const getGpsOverviewAndAnalytics = async (req, res, next) => {
  try {
    if (rejectReferrals(req, res)) return;

    const { startDate = '', endDate = '', zone = '', team = '' } = req.query;
    const scopeQuery = buildSiteVisitScopeQuery(req.user, {});

    if (zone) scopeQuery.zone = new RegExp(`^${zone}$`, 'i');
    if (team) scopeQuery.team = new RegExp(`^${team}$`, 'i');
    if (startDate || endDate) {
      scopeQuery.scheduledTime = {};
      if (startDate) scopeQuery.scheduledTime.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        scopeQuery.scheduledTime.$lte = end;
      }
    }

    const visits = await SiteVisit.find(scopeQuery)
      .populate('assignedTo', 'firstName lastName role zone team department avatar')
      .populate('propertyId', 'title unitNumber location')
      .lean();

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    let todayCheckIns = 0;
    let todayCheckOuts = 0;
    let gpsVerified = 0;
    let outsideProperty = 0;
    let poorAccuracy = 0;
    let pendingGpsRecords = 0;
    let checkedInVisits = 0;
    let checkedOutVisits = 0;
    let manuallyOverridden = 0;
    let completedVisits = 0;
    let missedVisits = 0;
    let cancelledVisits = 0;
    let followUpsPending = 0;
    let positiveOutcomes = 0;

    const POSITIVE_OUTCOMES = [
      'Interested',
      'Highly Interested',
      'Negotiation Required',
      'Ready to Book',
      'Site Visit Completed',
    ];

    const empMap = new Map();
    const teamMap = new Map();

    for (const v of visits) {
      const hasCheckIn = Boolean(v.checkIn?.serverTimestamp);
      const hasCheckOut = Boolean(v.checkOut?.serverTimestamp);
      const checkInStatus = v.checkIn?.verificationStatus || '';

      if (hasCheckIn && v.checkIn.serverTimestamp >= todayStart && v.checkIn.serverTimestamp <= todayEnd) {
        todayCheckIns += 1;
      }
      if (hasCheckOut && v.checkOut.serverTimestamp >= todayStart && v.checkOut.serverTimestamp <= todayEnd) {
        todayCheckOuts += 1;
      }

      if (checkInStatus === GPS_VERIFICATION_STATUSES.VERIFIED) gpsVerified += 1;
      else if (checkInStatus === GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY) outsideProperty += 1;
      else if (checkInStatus === GPS_VERIFICATION_STATUSES.POOR_ACCURACY) poorAccuracy += 1;
      else if (checkInStatus === GPS_VERIFICATION_STATUSES.MANUALLY_OVERRIDDEN) manuallyOverridden += 1;

      if (!hasCheckIn && ![SITE_VISIT_STATUSES.CANCELLED, SITE_VISIT_STATUSES.MISSED].includes(v.status)) {
        pendingGpsRecords += 1;
      }

      if (v.status === SITE_VISIT_STATUSES.CHECKED_IN) checkedInVisits += 1;
      if (v.status === SITE_VISIT_STATUSES.COMPLETED) {
        completedVisits += 1;
        if (hasCheckOut) checkedOutVisits += 1;
      }
      if (v.status === SITE_VISIT_STATUSES.MISSED || v.status === SITE_VISIT_STATUSES.NO_SHOW) {
        missedVisits += 1;
      }
      if (v.status === SITE_VISIT_STATUSES.CANCELLED) cancelledVisits += 1;

      if (v.nextFollowUpDate && new Date(v.nextFollowUpDate) >= todayStart) {
        followUpsPending += 1;
      }
      if (POSITIVE_OUTCOMES.includes(v.outcome)) {
        positiveOutcomes += 1;
      }

      // Employee aggregation
      const empId = String(v.assignedTo?._id || v.assignedTo || 'unassigned');
      if (!empMap.has(empId)) {
        empMap.set(empId, {
          employeeId: empId,
          name: v.assignedTo
            ? `${v.assignedTo.firstName} ${v.assignedTo.lastName}`.trim()
            : 'Unassigned',
          role: v.assignedTo?.role || '',
          zone: v.assignedTo?.zone || v.zone || 'Unassigned',
          team: v.assignedTo?.team || v.team || 'Unassigned',
          totalVisits: 0,
          completedVisits: 0,
          gpsVerifiedVisits: 0,
          outsideGeofenceCount: 0,
          missedVisits: 0,
          cancelledVisits: 0,
          followUpCompleted: 0,
          positiveOutcomes: 0,
          totalDurationMinutes: 0,
          durationCount: 0,
        });
      }
      const empStat = empMap.get(empId);
      empStat.totalVisits += 1;
      if (v.status === SITE_VISIT_STATUSES.COMPLETED) empStat.completedVisits += 1;
      if (checkInStatus === GPS_VERIFICATION_STATUSES.VERIFIED) empStat.gpsVerifiedVisits += 1;
      if (checkInStatus === GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY) empStat.outsideGeofenceCount += 1;
      if (v.status === SITE_VISIT_STATUSES.MISSED || v.status === SITE_VISIT_STATUSES.NO_SHOW) {
        empStat.missedVisits += 1;
      }
      if (v.status === SITE_VISIT_STATUSES.CANCELLED) empStat.cancelledVisits += 1;
      if (v.nextFollowUpDate || v.outcome === 'Follow-up Required') empStat.followUpCompleted += 1;
      if (POSITIVE_OUTCOMES.includes(v.outcome)) empStat.positiveOutcomes += 1;
      if (typeof v.durationMinutes === 'number') {
        empStat.totalDurationMinutes += v.durationMinutes;
        empStat.durationCount += 1;
      }

      // Team aggregation
      const teamName = v.team || v.assignedTo?.team || 'General Team';
      if (!teamMap.has(teamName)) {
        teamMap.set(teamName, {
          team: teamName,
          zone: v.zone || v.assignedTo?.zone || 'All',
          totalVisits: 0,
          completedVisits: 0,
          gpsVerifiedVisits: 0,
          outsideGeofenceCount: 0,
          missedVisits: 0,
        });
      }
      const tStat = teamMap.get(teamName);
      tStat.totalVisits += 1;
      if (v.status === SITE_VISIT_STATUSES.COMPLETED) tStat.completedVisits += 1;
      if (checkInStatus === GPS_VERIFICATION_STATUSES.VERIFIED) tStat.gpsVerifiedVisits += 1;
      if (checkInStatus === GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY) tStat.outsideGeofenceCount += 1;
      if (v.status === SITE_VISIT_STATUSES.MISSED || v.status === SITE_VISIT_STATUSES.NO_SHOW) {
        tStat.missedVisits += 1;
      }
    }

    // Visit Compliance Score (excluding cancelled visits from denominator)
    const validScheduledVisits = Math.max(0, visits.length - cancelledVisits);
    const compliancePercentage =
      validScheduledVisits > 0
        ? Math.round((completedVisits / validScheduledVisits) * 100)
        : 0;
    const totalCapturedCheckIns = visits.filter((v) => v.checkIn?.captured).length;
    const gpsVerificationRate =
      totalCapturedCheckIns > 0
        ? Math.round((gpsVerified / totalCapturedCheckIns) * 100)
        : 0;

    // Daily Trends (Last 14 days)
    const dailyTrends = [];
    for (let i = 13; i >= 0; i -= 1) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
      const dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
      const dayVisits = visits.filter(
        (v) => new Date(v.scheduledTime) >= dayStart && new Date(v.scheduledTime) <= dayEnd
      );
      dailyTrends.push({
        label: dayStart.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' }),
        date: dayStart.toISOString().slice(0, 10),
        total: dayVisits.length,
        completed: dayVisits.filter((v) => v.status === SITE_VISIT_STATUSES.COMPLETED).length,
        verified: dayVisits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.VERIFIED
        ).length,
        outside: dayVisits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY
        ).length,
        missed: dayVisits.filter((v) => v.status === SITE_VISIT_STATUSES.MISSED).length,
      });
    }

    // Weekly Trends (Last 8 weeks)
    const weeklyTrends = [];
    for (let w = 7; w >= 0; w -= 1) {
      const weekEnd = new Date(now);
      weekEnd.setDate(weekEnd.getDate() - w * 7);
      weekEnd.setHours(23, 59, 59, 999);
      const weekStart = new Date(weekEnd);
      weekStart.setDate(weekStart.getDate() - 6);
      weekStart.setHours(0, 0, 0, 0);

      const wVisits = visits.filter(
        (v) => new Date(v.scheduledTime) >= weekStart && new Date(v.scheduledTime) <= weekEnd
      );
      weeklyTrends.push({
        label: `${weekStart.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' })}`,
        total: wVisits.length,
        completed: wVisits.filter((v) => v.status === SITE_VISIT_STATUSES.COMPLETED).length,
        verified: wVisits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.VERIFIED
        ).length,
        outside: wVisits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY
        ).length,
      });
    }

    // Monthly Trends (Last 6 months)
    const monthlyTrends = [];
    for (let m = 5; m >= 0; m -= 1) {
      const mStart = new Date(now.getFullYear(), now.getMonth() - m, 1, 0, 0, 0, 0);
      const mEnd = new Date(now.getFullYear(), now.getMonth() - m + 1, 0, 23, 59, 59, 999);
      const mVisits = visits.filter(
        (v) => new Date(v.scheduledTime) >= mStart && new Date(v.scheduledTime) <= mEnd
      );
      monthlyTrends.push({
        label: mStart.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' }),
        total: mVisits.length,
        completed: mVisits.filter((v) => v.status === SITE_VISIT_STATUSES.COMPLETED).length,
        verified: mVisits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.VERIFIED
        ).length,
        outside: mVisits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY
        ).length,
      });
    }

    // Transparent Employee Performance Ranking
    const employeeRanking = Array.from(empMap.values())
      .map((e) => {
        const valid = Math.max(0, e.totalVisits - e.cancelledVisits);
        const completionRate = valid > 0 ? Math.round((e.completedVisits / valid) * 100) : 0;
        const avgDurationMinutes =
          e.durationCount > 0 ? Math.round(e.totalDurationMinutes / e.durationCount) : 0;
        // Transparent composite operational score (not equated with sales)
        const operationalScore =
          e.completedVisits * 10 +
          e.gpsVerifiedVisits * 5 +
          e.positiveOutcomes * 8 +
          e.followUpCompleted * 3 -
          e.missedVisits * 7;

        return {
          ...e,
          completionRate,
          avgDurationMinutes,
          operationalScore,
        };
      })
      .sort((a, b) => b.operationalScore - a.operationalScore || b.completedVisits - a.completedVisits);

    const teamPerformance = Array.from(teamMap.values()).map((t) => ({
      ...t,
      completionRate: t.totalVisits > 0 ? Math.round((t.completedVisits / t.totalVisits) * 100) : 0,
      verificationRate:
        t.completedVisits > 0 ? Math.round((t.gpsVerifiedVisits / t.completedVisits) * 100) : 0,
    }));

    const verificationBreakdown = [
      { status: GPS_VERIFICATION_STATUSES.VERIFIED, count: gpsVerified },
      { status: GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY, count: outsideProperty },
      { status: GPS_VERIFICATION_STATUSES.POOR_ACCURACY, count: poorAccuracy },
      { status: GPS_VERIFICATION_STATUSES.MANUALLY_OVERRIDDEN, count: manuallyOverridden },
      {
        status: GPS_VERIFICATION_STATUSES.PROPERTY_NOT_CONFIGURED,
        count: visits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.PROPERTY_NOT_CONFIGURED
        ).length,
      },
      {
        status: GPS_VERIFICATION_STATUSES.PERMISSION_DENIED,
        count: visits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.PERMISSION_DENIED
        ).length,
      },
      {
        status: GPS_VERIFICATION_STATUSES.UNAVAILABLE,
        count: visits.filter(
          (v) => v.checkIn?.verificationStatus === GPS_VERIFICATION_STATUSES.UNAVAILABLE
        ).length,
      },
    ];

    return res.json({
      success: true,
      data: {
        overview: {
          totalGpsVisits: visits.length,
          todayCheckIns,
          todayCheckOuts,
          gpsVerified,
          outsideProperty,
          poorAccuracy,
          pendingGpsRecords,
          checkedInVisits,
          checkedOutVisits,
          manuallyOverridden,
        },
        complianceScore: {
          scheduledVisits: visits.length,
          validScheduledVisits,
          completedVisits,
          gpsVerifiedVisits: gpsVerified,
          missedVisits,
          cancelledVisits,
          compliancePercentage,
          gpsVerificationRate,
          formulaDescription:
            'Compliance % = Completed Visits / (Total Scheduled Visits - Cancelled Visits) × 100. GPS Verification Rate = GPS Verified Check-ins / Captured GPS Check-ins × 100.',
        },
        trends: {
          daily: dailyTrends,
          weekly: weeklyTrends,
          monthly: monthlyTrends,
        },
        verificationBreakdown,
        employeeRanking,
        teamPerformance,
        businessInsights: {
          totalVisits: visits.length,
          completedVisits,
          followUpsPending,
          positiveOutcomes,
          outsideGeofenceRate:
            totalCapturedCheckIns > 0
              ? Math.round((outsideProperty / totalCapturedCheckIns) * 100)
              : 0,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Builds distinct filter options scoped to the user's authorized visits.
 */
const getScopedFilterOptions = async (user) => {
  const scopedVisits = await SiteVisit.find(buildSiteVisitScopeQuery(user, {}))
    .select('zone team businessUnit assignedTo propertyId')
    .populate('assignedTo', 'firstName lastName')
    .populate('propertyId', 'title unitNumber')
    .lean();

  const zones = Array.from(new Set(scopedVisits.map((v) => v.zone).filter(Boolean))).sort();
  const teams = Array.from(new Set(scopedVisits.map((v) => v.team).filter(Boolean))).sort();
  const businessUnits = Array.from(
    new Set(scopedVisits.map((v) => v.businessUnit).filter(Boolean))
  ).sort();

  const employeeMap = new Map();
  const propertyMap = new Map();
  for (const v of scopedVisits) {
    if (v.assignedTo?._id) {
      employeeMap.set(String(v.assignedTo._id), {
        _id: v.assignedTo._id,
        name: `${v.assignedTo.firstName} ${v.assignedTo.lastName}`.trim(),
      });
    }
    if (v.propertyId?._id) {
      propertyMap.set(String(v.propertyId._id), {
        _id: v.propertyId._id,
        title: `${v.propertyId.title} (#${v.propertyId.unitNumber})`,
      });
    }
  }

  return {
    zones,
    teams,
    businessUnits,
    employees: Array.from(employeeMap.values()),
    properties: Array.from(propertyMap.values()),
  };
};

// 3. GPS Check-In History (Paginated, Sortable, Filterable)
const getCheckInHistory = async (req, res, next) => {
  try {
    if (rejectReferrals(req, res)) return;

    const {
      page = 1,
      limit = 20,
      sortBy = 'checkIn.serverTimestamp',
      sortOrder = 'desc',
    } = req.query;

    const query = await buildFilteredVisitQuery(req);
    query['checkIn.serverTimestamp'] = { $ne: null };

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const allowedSort = [
      'checkIn.serverTimestamp',
      'checkIn.distanceFromProperty',
      'checkIn.accuracy',
      'checkIn.verificationStatus',
      'scheduledTime',
    ];
    const sortField = allowedSort.includes(sortBy) ? sortBy : 'checkIn.serverTimestamp';
    const sortDir = sortOrder === 'asc' ? 1 : -1;

    const [records, total, filterOptions] = await Promise.all([
      SiteVisit.find(query)
        .populate('propertyId', 'title unitNumber projectName location propertyType')
        .populate('assignedTo', 'firstName lastName email phone zone team avatar')
        .populate('leadId', 'name phone leadCode')
        .populate('customerId', 'name phone customerCode')
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      SiteVisit.countDocuments(query),
      getScopedFilterOptions(req.user),
    ]);

    return res.json({
      success: true,
      data: records,
      filterOptions,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    next(err);
  }
};

// 4. GPS Check-Out History (Paginated, Sortable, Filterable)
const getCheckOutHistory = async (req, res, next) => {
  try {
    if (rejectReferrals(req, res)) return;

    const {
      page = 1,
      limit = 20,
      sortBy = 'checkOut.serverTimestamp',
      sortOrder = 'desc',
    } = req.query;

    const query = await buildFilteredVisitQuery(req);
    query['checkOut.serverTimestamp'] = { $ne: null };

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const allowedSort = [
      'checkOut.serverTimestamp',
      'checkOut.distanceFromProperty',
      'checkOut.accuracy',
      'durationMinutes',
      'scheduledTime',
    ];
    const sortField = allowedSort.includes(sortBy) ? sortBy : 'checkOut.serverTimestamp';
    const sortDir = sortOrder === 'asc' ? 1 : -1;

    const [records, total, filterOptions] = await Promise.all([
      SiteVisit.find(query)
        .populate('propertyId', 'title unitNumber projectName location propertyType')
        .populate('assignedTo', 'firstName lastName email phone zone team avatar')
        .populate('leadId', 'name phone leadCode')
        .populate('customerId', 'name phone customerCode')
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      SiteVisit.countDocuments(query),
      getScopedFilterOptions(req.user),
    ]);

    return res.json({
      success: true,
      data: records,
      filterOptions,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    next(err);
  }
};

// 5. Map Records (Authorized visits with coordinates + Properties with/without coordinates)
const getMapRecords = async (req, res, next) => {
  try {
    if (rejectReferrals(req, res)) return;

    const query = await buildFilteredVisitQuery(req);

    const [visits, properties, filterOptions] = await Promise.all([
      SiteVisit.find(query)
        .populate('propertyId', 'title unitNumber projectName location propertyType pricing')
        .populate('assignedTo', 'firstName lastName email phone role zone team avatar')
        .populate('leadId', 'name phone leadCode')
        .populate('customerId', 'name phone customerCode')
        .sort({ scheduledTime: -1 })
        .limit(200)
        .lean(),
      Property.find({ organizationId: req.organizationId })
        .select('propertyCode title unitNumber projectName propertyType status location pricing')
        .lean(),
      getScopedFilterOptions(req.user),
    ]);

    return res.json({
      success: true,
      data: {
        visits: visits.map(formatMonitoringVisit),
        properties: properties.map((p) => ({
          ...p,
          gpsConfigured: hasValidPropertyCoordinates(p),
        })),
        filterOptions,
      },
    });
  } catch (err) {
    next(err);
  }
};

// 6. Selected Visit GPS Details
const getVisitGpsDetails = async (req, res, next) => {
  try {
    if (rejectReferrals(req, res)) return;

    const visit = await SiteVisit.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    })
      .populate('propertyId', 'title unitNumber projectName location propertyType pricing')
      .populate('assignedTo', 'firstName lastName email phone role zone team avatar')
      .populate('leadId', 'name phone email leadCode')
      .populate('customerId', 'name phone email customerCode')
      .lean();

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Site visit not found' });
    }
    if (!canAccessSiteVisit(req.user, visit)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Scope access denied.' });
    }

    const auditLogs = await SiteVisitAuditLog.find({
      siteVisitId: visit._id,
      organizationId: req.organizationId,
    })
      .sort({ serverTimestamp: -1 })
      .lean();

    return res.json({
      success: true,
      data: {
        ...formatMonitoringVisit(visit),
        auditLogs,
      },
    });
  } catch (err) {
    next(err);
  }
};

// 7. SSE Stream for Live GPS Monitoring updates (stored record notifications only)
const streamGpsMonitoring = (req, res) => {
  if (rejectReferrals(req, res)) return;
  if (!isMonitoringRole(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Forbidden: Live GPS Monitoring stream is restricted to authorized management roles.',
    });
  }
  return handleSseConnection(req, res);
};

module.exports = {
  getLiveMonitoringFeed,
  getGpsOverviewAndAnalytics,
  getCheckInHistory,
  getCheckOutHistory,
  getMapRecords,
  getVisitGpsDetails,
  streamGpsMonitoring,
};

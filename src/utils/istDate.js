const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // Asia/Kolkata is fixed UTC+05:30 (no DST)

/**
 * Shift a UTC Date to an "IST wall-clock" Date whose UTC getters match Asia/Kolkata wall clock.
 */
const toIstWallClock = (date = new Date()) => {
  return new Date(new Date(date).getTime() + IST_OFFSET_MS);
};

/**
 * Construct a real UTC Date representing YYYY-MM-DD HH:mm:ss.ms in Asia/Kolkata.
 */
const fromIstParts = (year, monthIndex, day, hours = 0, minutes = 0, seconds = 0, ms = 0) => {
  const utcWall = Date.UTC(year, monthIndex, day, hours, minutes, seconds, ms);
  return new Date(utcWall - IST_OFFSET_MS);
};

/**
 * Parse YYYY-MM-DD string safely.
 */
const parseYmd = (str) => {
  if (!str || typeof str !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str.trim());
  if (!match) return null;
  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, monthIndex: month - 1, day };
};

/**
 * Build UTC start/end Date bounds in Asia/Kolkata for date filter parameters.
 * Supported presets:
 *  - all_time (or '')
 *  - today
 *  - yesterday
 *  - tomorrow
 *  - this_week (Monday to Sunday IST)
 *  - last_week (Previous Monday to Sunday IST)
 *  - this_month
 *  - last_month
 *  - this_year
 *  - monthly (requires month: 1..12, year: YYYY)
 *  - custom (requires fromDate, toDate in YYYY-MM-DD)
 */
const resolveIstDateRange = ({
  datePreset = '',
  month = '',
  year = '',
  fromDate = '',
  toDate = '',
  now = new Date(),
} = {}) => {
  const preset = String(datePreset || '').trim().toLowerCase();
  const istNow = toIstWallClock(now);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const d = istNow.getUTCDate();

  if (preset === 'custom' || (fromDate && !preset) || (toDate && !preset)) {
    if (!fromDate || !toDate) {
      const err = new Error('Both From Date and To Date are required for a custom date range.');
      err.statusCode = 400;
      throw err;
    }
    const startParts = parseYmd(fromDate);
    const endParts = parseYmd(toDate);
    if (!startParts || !endParts) {
      const err = new Error('Invalid date format. Expected YYYY-MM-DD.');
      err.statusCode = 400;
      throw err;
    }
    const startDate = fromIstParts(startParts.year, startParts.monthIndex, startParts.day, 0, 0, 0, 0);
    const endDate = fromIstParts(endParts.year, endParts.monthIndex, endParts.day, 23, 59, 59, 999);
    if (startDate.getTime() > endDate.getTime()) {
      const err = new Error('From Date cannot be later than To Date.');
      err.statusCode = 400;
      throw err;
    }
    return { startDate, endDate, filterType: 'custom', label: `${fromDate} to ${toDate}` };
  }

  if (preset === 'monthly' || (month && year && !preset)) {
    const monthNum = parseInt(month, 10);
    const yearNum = parseInt(year, 10);
    if (!monthNum || monthNum < 1 || monthNum > 12 || !yearNum || yearNum < 2000 || yearNum > 2100) {
      const err = new Error('Valid month (1-12) and year are required for monthly filtering.');
      err.statusCode = 400;
      throw err;
    }
    const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
    const startDate = fromIstParts(yearNum, monthNum - 1, 1, 0, 0, 0, 0);
    const endDate = fromIstParts(yearNum, monthNum - 1, lastDay, 23, 59, 59, 999);
    return { startDate, endDate, filterType: 'monthly', label: `${yearNum}-${String(monthNum).padStart(2, '0')}` };
  }

  if (!preset || preset === 'all_time' || preset === 'all') {
    return { startDate: null, endDate: null, filterType: 'all_time', label: 'All Time' };
  }

  if (preset === 'today') {
    return {
      startDate: fromIstParts(y, m, d, 0, 0, 0, 0),
      endDate: fromIstParts(y, m, d, 23, 59, 59, 999),
      filterType: 'today',
      label: 'Today',
    };
  }

  if (preset === 'yesterday') {
    const prev = new Date(Date.UTC(y, m, d - 1));
    return {
      startDate: fromIstParts(prev.getUTCFullYear(), prev.getUTCMonth(), prev.getUTCDate(), 0, 0, 0, 0),
      endDate: fromIstParts(prev.getUTCFullYear(), prev.getUTCMonth(), prev.getUTCDate(), 23, 59, 59, 999),
      filterType: 'yesterday',
      label: 'Yesterday',
    };
  }

  if (preset === 'tomorrow') {
    const next = new Date(Date.UTC(y, m, d + 1));
    return {
      startDate: fromIstParts(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate(), 0, 0, 0, 0),
      endDate: fromIstParts(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate(), 23, 59, 59, 999),
      filterType: 'tomorrow',
      label: 'Tomorrow',
    };
  }

  if (preset === 'this_week') {
    // Monday-start calendar week in IST
    const dayOfWeek = istNow.getUTCDay(); // 0=Sun..6=Sat
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monday = new Date(Date.UTC(y, m, d + diffToMonday));
    const sunday = new Date(Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate() + 6));
    return {
      startDate: fromIstParts(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate(), 0, 0, 0, 0),
      endDate: fromIstParts(sunday.getUTCFullYear(), sunday.getUTCMonth(), sunday.getUTCDate(), 23, 59, 59, 999),
      filterType: 'this_week',
      label: 'This Week',
    };
  }

  if (preset === 'last_week') {
    const dayOfWeek = istNow.getUTCDay();
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const lastMonday = new Date(Date.UTC(y, m, d + diffToMonday - 7));
    const lastSunday = new Date(Date.UTC(lastMonday.getUTCFullYear(), lastMonday.getUTCMonth(), lastMonday.getUTCDate() + 6));
    return {
      startDate: fromIstParts(lastMonday.getUTCFullYear(), lastMonday.getUTCMonth(), lastMonday.getUTCDate(), 0, 0, 0, 0),
      endDate: fromIstParts(lastSunday.getUTCFullYear(), lastSunday.getUTCMonth(), lastSunday.getUTCDate(), 23, 59, 59, 999),
      filterType: 'last_week',
      label: 'Last Week',
    };
  }

  if (preset === 'last_7_days') {
    const sevenAgo = new Date(Date.UTC(y, m, d - 6));
    return {
      startDate: fromIstParts(sevenAgo.getUTCFullYear(), sevenAgo.getUTCMonth(), sevenAgo.getUTCDate(), 0, 0, 0, 0),
      endDate: fromIstParts(y, m, d, 23, 59, 59, 999),
      filterType: 'last_7_days',
      label: 'Last 7 Days',
    };
  }

  if (preset === 'this_month') {
    const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return {
      startDate: fromIstParts(y, m, 1, 0, 0, 0, 0),
      endDate: fromIstParts(y, m, lastDay, 23, 59, 59, 999),
      filterType: 'this_month',
      label: 'This Month',
    };
  }

  if (preset === 'last_month') {
    const prevMonthFirst = new Date(Date.UTC(y, m - 1, 1));
    const py = prevMonthFirst.getUTCFullYear();
    const pm = prevMonthFirst.getUTCMonth();
    const lastDay = new Date(Date.UTC(py, pm + 1, 0)).getUTCDate();
    return {
      startDate: fromIstParts(py, pm, 1, 0, 0, 0, 0),
      endDate: fromIstParts(py, pm, lastDay, 23, 59, 59, 999),
      filterType: 'last_month',
      label: 'Last Month',
    };
  }

  if (preset === 'this_year') {
    return {
      startDate: fromIstParts(y, 0, 1, 0, 0, 0, 0),
      endDate: fromIstParts(y, 11, 31, 23, 59, 59, 999),
      filterType: 'this_year',
      label: 'This Year',
    };
  }

  const err = new Error(`Unsupported date filter preset: ${datePreset}`);
  err.statusCode = 400;
  throw err;
};

/**
 * Format a Date in Asia/Kolkata for display (DD MMM YYYY).
 */
const formatDateIST = (date, includeTime = false) => {
  if (!date) return '';
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...(includeTime ? { hour: '2-digit', minute: '2-digit', hour12: true } : {}),
  });
};

/**
 * Calculate whole calendar days remaining from today (IST) to targetDate (IST).
 */
const getRemainingCalendarDaysIST = (targetDate, now = new Date()) => {
  if (!targetDate) return 0;
  const targetIst = toIstWallClock(targetDate);
  const nowIst = toIstWallClock(now);
  const targetDayUtc = Date.UTC(targetIst.getUTCFullYear(), targetIst.getUTCMonth(), targetIst.getUTCDate());
  const nowDayUtc = Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate());
  const diffDays = Math.ceil((targetDayUtc - nowDayUtc) / (24 * 60 * 60 * 1000));
  return Math.max(0, diffDays);
};

module.exports = {
  IST_OFFSET_MS,
  toIstWallClock,
  fromIstParts,
  parseYmd,
  resolveIstDateRange,
  formatDateIST,
  getRemainingCalendarDaysIST,
};

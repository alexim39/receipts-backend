// All business-day logic uses Africa/Lagos (WAT = UTC+1, no DST).
const WAT_OFFSET_MS = 60 * 60 * 1000;

function pad(n) {
  return String(n).padStart(2, '0');
}

function watShift(date = new Date()) {
  return new Date(date.getTime() + WAT_OFFSET_MS);
}

/** Today's date in WAT as YYYY-MM-DD */
function todayWAT(date = new Date()) {
  const d = watShift(date);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function currentMonthWAT(date = new Date()) {
  return todayWAT(date).slice(0, 7);
}

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidMonth(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}$/.test(value)) return false;
  const [y, m] = value.split('-').map(Number);
  return y >= 2000 && y <= 2100 && m >= 1 && m <= 12;
}

/** Add days to a YYYY-MM-DD string, returning YYYY-MM-DD */
function addDays(dateStr, days) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * UTC range [start, end) covering the given WAT calendar month.
 * Defaults to the current WAT month. The WAT month starts at 00:00 WAT,
 * which is 23:00 UTC on the last day of the previous month.
 */
function monthRangeWAT(monthStr, now = new Date()) {
  let month = monthStr;
  if (!month || !isValidMonth(month)) month = currentMonthWAT(now);
  const [y, m] = month.split('-').map(Number);

  const start = new Date(Date.UTC(y, m - 1, 1) - WAT_OFFSET_MS);
  const end = new Date(Date.UTC(y, m, 1) - WAT_OFFSET_MS);

  // First day of the next month as a date-only string (the reset date)
  const nextYear = m === 12 ? y + 1 : y;
  const nextMonth = m === 12 ? 1 : m + 1;
  const resetsOn = `${nextYear}-${pad(nextMonth)}-01`;

  return { month, start, end, resetsOn };
}

/** Returns 'overdue' | 'due-soon' | null for an unpaid invoice with a dueDate */
function dueState(dueDate, todayStr = todayWAT()) {
  if (!dueDate || !isValidDateOnly(dueDate)) return null;
  if (dueDate < todayStr) return 'overdue';
  if (dueDate <= addDays(todayStr, 3)) return 'due-soon';
  return null;
}

module.exports = {
  todayWAT,
  currentMonthWAT,
  isValidDateOnly,
  isValidMonth,
  addDays,
  monthRangeWAT,
  dueState,
  WAT_OFFSET_MS,
};

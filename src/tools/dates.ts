// Date filters of the sevdesk list endpoints (/Voucher, /CheckAccountTransaction)
// expect Unix seconds. Passing a calendar date through Number() yields NaN, which
// sevdesk either rejects ("Converting 'NaN' to unix timestamp failed") or answers
// with an empty list — the latter silently breaks duplicate checks.
//
// Calendar dates are interpreted in the client's time zone (sevdesk stores voucher
// dates as local midnight, e.g. 2026-11-25T00:00:00+01:00), default Europe/Vienna.

const DEFAULT_TIME_ZONE = process.env.SEVDESK_TIME_ZONE ?? "Europe/Vienna";

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UNIX_SECONDS = /^\d{1,11}$/;

// Offset (ms) of `timeZone` against UTC at the instant `utcMs`.
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - utcMs;
}

// Unix seconds of local midnight of y-m-d in `timeZone`. DST switches happen at
// 02:00/03:00 in Central Europe, so midnight itself is never ambiguous there.
function localMidnightUnix(y: number, m: number, d: number, timeZone: string): number {
  const utcMidnight = Date.UTC(y, m - 1, d);
  const offset = zoneOffsetMs(utcMidnight - zoneOffsetMs(utcMidnight, timeZone), timeZone);
  return Math.floor((utcMidnight - offset) / 1000);
}

/**
 * Convert a date filter value to Unix seconds.
 *
 * Accepts `YYYY-MM-DD` or Unix seconds (digits only). For a calendar date,
 * `bound: "start"` gives local midnight, `bound: "end"` the last second of that
 * day, so an end date is inclusive. Unix seconds pass through unchanged.
 * Anything else throws instead of letting the filter silently match nothing.
 */
export function toUnixSeconds(
  value: string,
  bound: "start" | "end",
  timeZone: string = DEFAULT_TIME_ZONE,
): number {
  const trimmed = value.trim();

  if (UNIX_SECONDS.test(trimmed)) return Number(trimmed);

  const match = ISO_DATE.exec(trimmed);
  if (match) {
    const [y, m, d] = match.slice(1).map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
      throw new Error(`Invalid date "${value}": no such calendar day`);
    }
    if (bound === "start") return localMidnightUnix(y, m, d, timeZone);
    const next = new Date(Date.UTC(y, m - 1, d + 1));
    return localMidnightUnix(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone) - 1;
  }

  throw new Error(`Invalid date "${value}": expected YYYY-MM-DD or Unix seconds`);
}

/** Convert an optional start/end pair; throws if start lies after end. */
export function dateRangeToUnix(
  startDate?: string,
  endDate?: string,
): { startDate?: number; endDate?: number } {
  const start = startDate ? toUnixSeconds(startDate, "start") : undefined;
  const end = endDate ? toUnixSeconds(endDate, "end") : undefined;
  if (start !== undefined && end !== undefined && start > end) {
    throw new Error(`startDate ${startDate} lies after endDate ${endDate}`);
  }
  return { startDate: start, endDate: end };
}

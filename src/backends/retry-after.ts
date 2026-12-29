/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into
 *  milliseconds. Returns null when the header is missing or unparseable.
 *  Used by the plain backend to surface the target-site 429 delay shape to
 *  throttle-aware callers (sitemap backoff and article retry). */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const LONG_DAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

const IMF_FIXDATE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

function utcDateMilliseconds(
  weekday: number,
  year: number,
  monthName: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  const month = MONTHS.indexOf(monthName);
  if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCDay() !== weekday
  ) {
    return null;
  }
  return date.getTime();
}

function parseHttpDate(value: string): number | null {
  let match = IMF_FIXDATE.exec(value);
  if (match) {
    const weekday = SHORT_DAYS.indexOf(match[1]);
    const [, , dd, month, yyyy, hh, mm, ss] = match;
    return utcDateMilliseconds(
      weekday,
      Number(yyyy),
      month,
      Number(dd),
      Number(hh),
      Number(mm),
      Number(ss),
    );
  }
  match = RFC850_DATE.exec(value);
  if (match) {
    const weekday = LONG_DAYS.indexOf(match[1]);
    const [, , dd, month, yy, hh, mm, ss] = match;
    const currentYear = new Date(Date.now()).getUTCFullYear();
    let year = Math.floor(currentYear / 100) * 100 + Number(yy);
    if (year > currentYear + 50) year -= 100;
    return utcDateMilliseconds(
      weekday,
      year,
      month,
      Number(dd),
      Number(hh),
      Number(mm),
      Number(ss),
    );
  }
  match = ASCTIME_DATE.exec(value);
  if (match) {
    const weekday = SHORT_DAYS.indexOf(match[1]);
    const [, , month, dd, hh, mm, ss, yyyy] = match;
    return utcDateMilliseconds(
      weekday,
      Number(yyyy),
      month,
      Number(dd.trim()),
      Number(hh),
      Number(mm),
      Number(ss),
    );
  }
  return null;
}

export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const parsed = parseHttpDate(trimmed);
  if (parsed === null) return null;
  return Math.max(0, parsed - Date.now());
}

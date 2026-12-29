/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into
 *  milliseconds. Returns null when the header is missing or unparseable.
 *  Used by the plain backend to surface the target-site 429 delay shape to
 *  throttle-aware callers (sitemap backoff and article retry). */
const HTTP_DATE_FORMATS = [
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/,
];

export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  if (!HTTP_DATE_FORMATS.some((pattern) => pattern.test(trimmed))) return null;
  const t = Date.parse(trimmed);
  if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  return null;
}
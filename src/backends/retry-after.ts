/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into
 *  milliseconds. Returns null when the header is missing or unparseable.
 *  Shared by the plain and firecrawl backends so every 429 surfaces the same
 *  delay shape to throttle-aware callers (the sitemap backoff). */
export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const t = Date.parse(trimmed);
  if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  return null;
}
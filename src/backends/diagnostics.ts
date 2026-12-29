export interface AddFailureFields {
  provider?: string;
  apiStatus?: number;
  status?: number;
  reason?: string;
}

export const REQUEST_TIMEOUT_REASON = 'request timed out';
export const BODY_READ_REASON = 'response body could not be read';
export const FIRECRAWL_EMPTY_HTML_REASON = 'firecrawl returned no HTML';

export function connectionFailureReason(provider: 'plain' | 'camofox' | 'firecrawl'): string {
  return `${provider} connection failed`;
}

export function responseDecodeReason(provider: 'firecrawl' | 'camofox'): string {
  return `${provider} response could not be decoded`;
}

export const FIRECRAWL_RESPONSE_REASON = responseDecodeReason('firecrawl');

const KNOWN_PROVIDERS = new Set(['plain', 'camofox', 'firecrawl']);
const KNOWN_REASONS = new Set([
  REQUEST_TIMEOUT_REASON,
  BODY_READ_REASON,
  FIRECRAWL_EMPTY_HTML_REASON,
  FIRECRAWL_RESPONSE_REASON,
  responseDecodeReason('camofox'),
  connectionFailureReason('plain'),
  connectionFailureReason('camofox'),
  connectionFailureReason('firecrawl'),
]);

export function isHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

export function isTimeoutError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'TimeoutError');
}

export function transportFailureReason(provider: 'plain' | 'camofox' | 'firecrawl', err: unknown): string {
  return isTimeoutError(err) ? REQUEST_TIMEOUT_REASON : connectionFailureReason(provider);
}

export function bodyReadFailureReason(err: unknown, decodeReason?: string): string {
  if (isTimeoutError(err)) return REQUEST_TIMEOUT_REASON;
  if (decodeReason && err instanceof SyntaxError) return decodeReason;
  return BODY_READ_REASON;
}

export function attachFailureDiagnostic(
  err: unknown,
  fields: { provider?: string; reason?: string; apiStatus?: number },
): unknown {
  if (err && typeof err === 'object') {
    const target = err as Record<string, unknown>;
    if (fields.provider !== undefined) target.provider = fields.provider;
    if (fields.reason !== undefined) target.reason = fields.reason;
    if (fields.apiStatus !== undefined) target.apiStatus = fields.apiStatus;
    return err;
  }
  const fallback = new Error(String(err)) as Error & AddFailureFields;
  if (fields.provider !== undefined) fallback.provider = fields.provider;
  if (fields.reason !== undefined) fallback.reason = fields.reason;
  if (fields.apiStatus !== undefined) fallback.apiStatus = fields.apiStatus;
  return fallback;
}

export function projectFailureFields(err: unknown): AddFailureFields {
  if (!err || typeof err !== 'object') return {};
  const e = err as Record<string, unknown>;
  const out: AddFailureFields = {};
  if (typeof e['provider'] === 'string' && KNOWN_PROVIDERS.has(e['provider'])) {
    out.provider = e['provider'];
  }
  if (isHttpStatus(e['apiStatus'])) out.apiStatus = e['apiStatus'];
  if (isHttpStatus(e['status'])) out.status = e['status'];
  const rawReason = e['reason'];
  if (typeof rawReason === 'string' && KNOWN_REASONS.has(rawReason)) out.reason = rawReason;
  else if (e['name'] === 'TimeoutError') out.reason = REQUEST_TIMEOUT_REASON;
  return out;
}

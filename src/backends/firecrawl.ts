import type { BackendFirecrawlConfig } from '../config.ts';
import type {
  FirecrawlResult,
  FirecrawlScrapeOpts,
} from '../contract.ts';

/**
 * firecrawl adapter — works against both cloud (api.firecrawl.dev) and
 * self-hosted base URLs. Produces cleaned main-content HTML natively
 * (`onlyMainContent`), plus passes through the scrape metadata object.
 */
/** Seconds to wait on a 429, honoring Retry-After (header or body) — capped. */
function retryAfterSeconds(res: Response, bodyText: string): number {
  const h = res.headers.get('retry-after');
  if (h) {
    const n = Number(h);
    if (Number.isFinite(n) && n >= 0) return Math.min(Math.ceil(n), 60);
    const d = Date.parse(h);
    if (Number.isFinite(d)) return Math.min(Math.max(Math.ceil((d - Date.now()) / 1000), 1), 60);
  }
  const m = bodyText.match(/retry after\s+(\d+)\s*s?/i);
  if (m) return Math.min(Math.max(Number(m[1]), 1), 60);
  return 25; // observed default from the API when no hint is given
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export const FIRECRAWL_EMPTY_HTML_REASON = 'firecrawl returned no HTML';
export const FIRECRAWL_CONNECTION_REASON = 'firecrawl connection failed';
export const FIRECRAWL_RESPONSE_REASON = 'firecrawl response could not be decoded';
export const FIRECRAWL_TIMEOUT_REASON = 'request timed out';

export interface FirecrawlRetryFailure {
  apiStatus?: number;
  status?: number;
  reason?: string;
}

export interface FirecrawlLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  onRetry?(waitSeconds: number): void;
  onRetryFailure?(failure: FirecrawlRetryFailure): void;
}

function isTimeoutError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'TimeoutError');
}

function attachDiagnostic(err: unknown, reason: string, apiStatus?: number): unknown {
  if (err && typeof err === 'object') {
    const target = err as Record<string, unknown>;
    target.provider = 'firecrawl';
    target.reason = reason;
    if (apiStatus !== undefined) target.apiStatus = apiStatus;
    return err;
  }
  const fallback = new Error(String(err)) as Error & { provider?: string; reason?: string; apiStatus?: number };
  fallback.provider = 'firecrawl';
  fallback.reason = reason;
  if (apiStatus !== undefined) fallback.apiStatus = apiStatus;
  return fallback;
}

function bodyFailureReason(err: unknown): string {
  if (isTimeoutError(err)) return FIRECRAWL_TIMEOUT_REASON;
  return err instanceof SyntaxError ? FIRECRAWL_RESPONSE_REASON : FIRECRAWL_CONNECTION_REASON;
}

function retryFailureFrom(err: unknown): FirecrawlRetryFailure {
  if (!err || typeof err !== 'object') return { reason: FIRECRAWL_RESPONSE_REASON };
  const e = err as Record<string, unknown>;
  const out: FirecrawlRetryFailure = {};
  const apiStatus = e['apiStatus'];
  if (typeof apiStatus === 'number' && apiStatus >= 100 && apiStatus <= 599) out.apiStatus = apiStatus;
  const status = e['status'];
  if (typeof status === 'number' && status >= 100 && status <= 599) out.status = status;
  const rawReason = e['reason'];
  const reason = typeof rawReason === 'string'
    ? rawReason
    : isTimeoutError(err) ? FIRECRAWL_TIMEOUT_REASON : undefined;
  if (reason) out.reason = reason;
  if (Object.keys(out).length === 0) out.reason = FIRECRAWL_RESPONSE_REASON;
  return out;
}

export class FirecrawlBackend {
  name = 'firecrawl';
  cfg: BackendFirecrawlConfig & { logger?: FirecrawlLogger };

  constructor(cfg: BackendFirecrawlConfig & { logger?: FirecrawlLogger }) {
    this.cfg = cfg;
  }

  base(): string {
    return this.cfg.base_url.replace(/\/+$/, '');
  }

  /**
   * POST one JSON body to a firecrawl endpoint with the shared auth header
   * and request timeout. Free-tier burst protection: on a 429, honor
   * Retry-After / the body's "retry after Ns" and retry once instead of
   * failing the whole call.
   */
  private notifyRetryFailure(err: unknown): void {
    this.cfg.logger?.onRetryFailure?.(retryFailureFrom(err));
  }

  private async postJson(
    path: string,
    body: Record<string, unknown>,
    logUrl: string,
  ): Promise<{ res: Response; retried: boolean }> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.cfg.api_key) headers['authorization'] = `Bearer ${this.cfg.api_key}`;

    const post = async (): Promise<Response> => {
      try {
        return await fetch(`${this.base()}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.cfg.request_timeout_ms),
        });
      } catch (e) {
        throw attachDiagnostic(e, isTimeoutError(e) ? FIRECRAWL_TIMEOUT_REASON : FIRECRAWL_CONNECTION_REASON);
      }
    };

    let res = await post();
    let retried = false;
    if (res.status === 429) {
      const bodyText = await res.text().catch(() => '');
      const waitSeconds = retryAfterSeconds(res, bodyText);
      this.cfg.logger?.info(
        { waitSeconds, url: logUrl },
        'firecrawl 429 — rate limited, waiting before retry',
      );
      this.cfg.logger?.onRetry?.(waitSeconds);
      await sleep(waitSeconds * 1000);
      retried = true;
      try {
        res = await post();
      } catch (e) {
        this.notifyRetryFailure(e);
        throw e;
      }
    }
    return { res, retried };
  }

  async scrape(url: string, opts?: FirecrawlScrapeOpts): Promise<FirecrawlResult> {
    const body: Record<string, unknown> = {
      url,
      formats: ['html'],
      onlyMainContent: true,
      ...(opts ?? {}),
    };

    let retried = false;
    try {
      const attempt = await this.postJson('/v2/scrape', body, url);
      const { res } = attempt;
      retried = attempt.retried;
      if (!res.ok) {
        const apiStatus = res.status;
        let text: string;
        try {
          text = await res.text();
        } catch (e) {
          throw attachDiagnostic(e, bodyFailureReason(e), apiStatus);
        }
        const err = new Error(
          `firecrawl /v2/scrape -> ${apiStatus}: ${text.slice(0, 300)}`,
        ) as Error & { apiStatus?: number; provider?: string };
        err.apiStatus = apiStatus;
        err.provider = 'firecrawl';
        throw err;
      }
      let json: { data?: { html?: string; metadata?: Record<string, unknown> } };
      try {
        json = (await res.json()) as { data?: { html?: string; metadata?: Record<string, unknown> } };
      } catch (e) {
        throw attachDiagnostic(e, bodyFailureReason(e));
      }
      const data = json.data ?? {};
      const metadata: Record<string, unknown> =
        data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
      const html = typeof data.html === 'string' ? data.html : '';
      if (!html) {
        const statusCode = Number(metadata.statusCode);
        if (Number.isFinite(statusCode) && statusCode >= 100 && statusCode <= 599) {
          const err = new Error(
            `firecrawl returned no HTML for ${url} -> ${statusCode}`,
          ) as Error & { status?: number; provider?: string; reason?: string };
          err.status = statusCode;
          err.provider = 'firecrawl';
          err.reason = FIRECRAWL_EMPTY_HTML_REASON;
          throw err;
        }
        const err = new Error('firecrawl returned no HTML for ' + url) as Error & { provider?: string; reason?: string };
        err.provider = 'firecrawl';
        err.reason = FIRECRAWL_EMPTY_HTML_REASON;
        throw err;
      }
      return { html, metadata };
    } catch (e) {
      if (retried) this.notifyRetryFailure(e);
      throw e;
    }
  }
}

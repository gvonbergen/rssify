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

export interface FirecrawlLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  onRetry?(waitSeconds: number): void;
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
  private async postJson(
    path: string,
    body: Record<string, unknown>,
    logUrl: string,
  ): Promise<Response> {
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
        const timedOut = Boolean(e && typeof e === 'object' && (e as { name?: unknown }).name === 'TimeoutError');
        const reason = timedOut ? FIRECRAWL_TIMEOUT_REASON : FIRECRAWL_CONNECTION_REASON;
        const err = new Error(reason) as Error & { provider?: string; reason?: string };
        err.provider = 'firecrawl';
        err.reason = reason;
        throw err;
      }
    };

    let res = await post();
    if (res.status === 429) {
      const bodyText = await res.text().catch(() => '');
      const waitSeconds = retryAfterSeconds(res, bodyText);
      this.cfg.logger?.info(
        { waitSeconds, url: logUrl },
        'firecrawl 429 — rate limited, waiting before retry',
      );
      this.cfg.logger?.onRetry?.(waitSeconds);
      await sleep(waitSeconds * 1000);
      res = await post();
    }
    return res;
  }

  async scrape(url: string, opts?: FirecrawlScrapeOpts): Promise<FirecrawlResult> {
    const body: Record<string, unknown> = {
      url,
      formats: ['html'],
      onlyMainContent: true,
      ...(opts ?? {}),
    };

    let res = await this.postJson('/v2/scrape', body, url);
    if (!res.ok) {
      const apiStatus = res.status;
      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        const err = (e && typeof e === 'object' ? e : new Error(String(e))) as Error & {
          apiStatus?: number;
          provider?: string;
        };
        err.apiStatus = apiStatus;
        err.provider = 'firecrawl';
        throw err;
      }
      const err = new Error(
        `firecrawl /v2/scrape -> ${apiStatus}: ${text.slice(0, 300)}`,
      ) as Error & { apiStatus?: number; provider?: string };
      err.apiStatus = apiStatus;
      err.provider = 'firecrawl';
      throw err;
    }
    const invalidResponse = () => {
      const err = new Error(FIRECRAWL_RESPONSE_REASON) as Error & { provider?: string; reason?: string };
      err.provider = 'firecrawl';
      err.reason = FIRECRAWL_RESPONSE_REASON;
      return err;
    };
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw invalidResponse();
    }
    if (!json || typeof json !== 'object') throw invalidResponse();
    const payload = json as { data?: unknown };
    const data = payload.data && typeof payload.data === 'object'
      ? payload.data as { html?: string; metadata?: Record<string, unknown> }
      : {};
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
  }
}

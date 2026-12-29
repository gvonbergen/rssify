import { firecrawlEndpoint, hasFirecrawlApiKey, type BackendFirecrawlConfig } from '../config.ts';
import type {
  DispatchGate,
  FirecrawlResult,
  FirecrawlScrapeOpts,
} from '../contract.ts';
import {
  FIRECRAWL_EMPTY_HTML_REASON,
  FIRECRAWL_RESPONSE_REASON,
  attachFailureDiagnostic,
  bodyReadFailureReason,
  transportFailureReason,
} from './diagnostics.ts';

/**
 * firecrawl adapter — works against both cloud (api.firecrawl.dev) and
 * self-hosted base URLs. Returns the requested HTML format and scrape metadata.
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

export interface FirecrawlLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  onRetry?(waitSeconds: number): void;
  onRetryFailure?(error: unknown): void;
}

export class FirecrawlBackend {
  name = 'firecrawl';
  cfg: BackendFirecrawlConfig & { logger?: FirecrawlLogger };

  constructor(cfg: BackendFirecrawlConfig & { logger?: FirecrawlLogger }) {
    this.cfg = cfg;
  }

  /**
   * POST one JSON body to a firecrawl endpoint with the shared auth header
   * and request timeout. Free-tier burst protection: on a 429, honor
   * Retry-After / the body's "retry after Ns" and retry once instead of
   * failing the whole call.
   */
  private notifyRetryFailure(err: unknown): void {
    this.cfg.logger?.onRetryFailure?.(err);
  }

  private async postJson(
    body: Record<string, unknown>,
    logUrl: string,
    dispatchGate?: DispatchGate,
  ): Promise<{ res: Response; retried: boolean }> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (hasFirecrawlApiKey(this.cfg)) headers['authorization'] = `Bearer ${this.cfg.api_key}`;

    const endpoint = firecrawlEndpoint(this.cfg);
    if (!endpoint) throw new Error('firecrawl base_url is not a usable http(s) endpoint');

    const post = (): Promise<Response> => {
      const start = () =>
        fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.cfg.request_timeout_ms),
        }).catch((e) => {
          throw attachFailureDiagnostic(e, { provider: 'firecrawl', reason: transportFailureReason(e) });
        });
      return dispatchGate ? dispatchGate(start) : start();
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
    const { dispatchGate, rawHtml = false, ...apiOpts } = opts ?? {};
    const format = rawHtml ? 'rawHtml' : 'html';
    const body: Record<string, unknown> = rawHtml
      ? { url, ...apiOpts, formats: ['rawHtml'], onlyMainContent: false }
      : { url, formats: ['html'], onlyMainContent: true, ...apiOpts };

    let retried = false;
    try {
      const attempt = await this.postJson(body, url, dispatchGate);
      const { res } = attempt;
      retried = attempt.retried;
      if (!res.ok) {
        const apiStatus = res.status;
        let text: string;
        try {
          text = await res.text();
        } catch (e) {
          throw attachFailureDiagnostic(e, { provider: 'firecrawl', apiStatus, reason: bodyReadFailureReason(e) });
        }
        const err = new Error(
          `firecrawl /v2/scrape -> ${apiStatus}: ${text.slice(0, 300)}`,
        ) as Error & { apiStatus?: number; provider?: string };
        err.apiStatus = apiStatus;
        err.provider = 'firecrawl';
        throw err;
      }
      let json: { data?: { html?: string; rawHtml?: string; metadata?: Record<string, unknown> } };
      try {
        json = (await res.json()) as { data?: { html?: string; rawHtml?: string; metadata?: Record<string, unknown> } };
      } catch (e) {
        throw attachFailureDiagnostic(e, { provider: 'firecrawl', reason: bodyReadFailureReason(e, FIRECRAWL_RESPONSE_REASON) });
      }
      const data = json.data ?? {};
      const metadata: Record<string, unknown> =
        data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
      const html = typeof data[format] === 'string' ? data[format] : '';
      const statusCode = Number(metadata.statusCode);
      const hasTargetStatus = Number.isFinite(statusCode) && statusCode >= 100 && statusCode <= 599;
      if (rawHtml ? html.trim() === '' : !html) {
        if (hasTargetStatus && !(rawHtml && statusCode >= 200 && statusCode < 300)) {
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
      if (dispatchGate && Number(metadata.statusCode) === 429) {
        throw Object.assign(new Error(`firecrawl target ${url} -> 429`), { status: 429, provider: 'firecrawl' });
      }
      if (rawHtml && hasTargetStatus && (statusCode < 200 || statusCode >= 300)) {
        throw Object.assign(new Error(`firecrawl target returned ${statusCode} for ${url}`), { status: statusCode, provider: 'firecrawl' });
      }
      return { html, metadata };
    } catch (e) {
      if (retried) this.notifyRetryFailure(e);
      throw e;
    }
  }
}

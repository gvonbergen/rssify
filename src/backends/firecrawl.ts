import type { BackendFirecrawlConfig } from '../config.ts';
import type {
  FirecrawlResult,
  FirecrawlScrapeOpts,
} from '../contract.ts';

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

    const post = (): Promise<Response> =>
      fetch(`${this.base()}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.request_timeout_ms),
      });

    let res = await post();
    if (res.status === 429) {
      const bodyText = await res.text().catch(() => '');
      const waitSeconds = retryAfterSeconds(res, bodyText);
      this.cfg.logger?.info(
        { waitSeconds, url: logUrl },
        'firecrawl 429 — rate limited, waiting before retry',
      );
      await sleep(waitSeconds * 1000);
      res = await post();
    }
    return res;
  }

  async scrape(url: string, opts?: FirecrawlScrapeOpts): Promise<FirecrawlResult> {
    const { rawHtml = false, ...apiOpts } = opts ?? {};
    const format = rawHtml ? 'rawHtml' : 'html';
    const body: Record<string, unknown> = rawHtml
      ? {
          url,
          ...apiOpts,
          formats: ['rawHtml'],
          onlyMainContent: false,
        }
      : {
          url,
          formats: ['html'],
          onlyMainContent: true,
          ...apiOpts,
        };

    const res = await this.postJson('/v2/scrape', body, url);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `firecrawl /v2/scrape -> ${res.status}: ${text.slice(0, 300)}`,
      );
    }
    const json = (await res.json()) as { data?: { html?: string; rawHtml?: string; metadata?: Record<string, unknown> } };
    const data = json.data ?? {};
    const metadata: Record<string, unknown> =
      data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
    const html = typeof data[format] === 'string' ? data[format] : '';
    const missingHtml = rawHtml ? html.trim() === '' : !html;
    const statusCode = Number(metadata.statusCode);
    const hasTargetStatus =
      Number.isFinite(statusCode) && statusCode >= 100 && statusCode <= 599;
    if (missingHtml) {
      if (rawHtml && hasTargetStatus && statusCode >= 200 && statusCode < 300) {
        throw new Error('firecrawl returned no HTML for ' + url);
      }
      if (hasTargetStatus) {
        const err = new Error(
          `firecrawl returned no HTML for ${url} -> ${statusCode}`,
        ) as Error & { status?: number };
        err.status = statusCode;
        throw err;
      }
      throw new Error('firecrawl returned no HTML for ' + url);
    }
    if (rawHtml && hasTargetStatus && (statusCode < 200 || statusCode >= 300)) {
      const err = new Error(
        `firecrawl target returned ${statusCode} for ${url}`,
      ) as Error & { status?: number };
      err.status = statusCode;
      throw err;
    }
    return { html, metadata };
  }
}

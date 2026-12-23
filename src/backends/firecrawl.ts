import type { BackendFirecrawlConfig } from '../config.ts';
import type {
  FirecrawlMapOpts,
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
    const body: Record<string, unknown> = {
      url,
      formats: ['html'],
      onlyMainContent: true,
      ...(opts ?? {}),
    };

    let res = await this.postJson('/v2/scrape', body, url);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`firecrawl /v2/scrape -> ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as { data?: { html?: string; metadata?: Record<string, unknown> } };
    const data = json.data ?? {};
    const html = typeof data.html === 'string' ? data.html : '';
    if (!html) throw new Error('firecrawl returned no HTML for ' + url);
    const metadata: Record<string, unknown> =
      data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
    return { html, metadata };
  }

  /**
   * The dedicated URL-map endpoint (`/v2/map`) — the sitemap-only discovery
   * call. Returns the mapped URLs as plain strings; the cloud API returns
   * `links` as objects (`{ url, ... }`), some variants return bare strings —
   * both shapes normalize to `string[]`. Throws on a non-2xx response or a
   * structurally invalid answer (no `links` array); the sitemap discovery
   * caller classifies a throw as unavailable and falls back.
   */
  async map(url: string, opts?: FirecrawlMapOpts): Promise<string[]> {
    const body: Record<string, unknown> = { url, ...(opts ?? {}) };
    const res = await this.postJson('/v2/map', body, url);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`firecrawl /v2/map -> ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json().catch(() => null)) as
      | { success?: boolean; links?: unknown }
      | null;
    if (!json || json.success === false || !Array.isArray(json.links)) {
      throw new Error('firecrawl /v2/map returned no links array for ' + url);
    }
    const out: string[] = [];
    for (const link of json.links) {
      const u =
        typeof link === 'string'
          ? link
          : typeof link === 'object' && link !== null
            ? (link as { url?: unknown }).url
            : undefined;
      if (typeof u === 'string' && u.trim()) out.push(u.trim());
    }
    return out;
  }
}

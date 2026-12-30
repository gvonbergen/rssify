import type { BackendPlainConfig } from '../config.ts';
import type { PlainConditionalResult, PlainFetchConditionalOpts } from '../contract.ts';
import { attachFailureDiagnostic, bodyReadFailureReason, transportFailureReason } from './diagnostics.ts';
import { parseRetryAfterMs } from './retry-after.ts';

/** Built-in User-Agent the plain engine sends when no custom
 *  `backends.plain.user_agent` is configured. Shared with the add-time
 *  robots.txt gate (src/robots.ts) so the politeness check evaluates the
 *  SAME identity the crawler actually sends. */
export const DEFAULT_PLAIN_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Plain `fetch` + central-Readability adapter for trivial, static,
 * SEO-friendly pages that need no JS or bot protection. Returns RAW html —
 * the app cleans it with @mozilla/readability (same path as camofox). This is
 * an example of how the pluggable adapter layer accommodates new engines
 * without touching scheduler/modules/feeds.
 */
export class PlainBackend {
  name = 'plain';
  cfg: BackendPlainConfig;

  constructor(cfg: BackendPlainConfig) {
    this.cfg = cfg;
  }

  private async request(
    url: string,
    opts?: { headers?: Record<string, string> },
    allowNotModified = false,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      // Browser-like defaults: sites like Forbes' WAF 403 on minimal/"bot"
      // accept headers, but allow a realistic Chrome header set.
      'user-agent': this.cfg.user_agent || DEFAULT_PLAIN_USER_AGENT,
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'same-origin',
      'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
      'upgrade-insecure-requests': '1',
      ...(opts?.headers ?? {}),
    };
    let res: Response;
    try {
      res = await fetch(url, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(this.cfg.request_timeout_ms),
      });
    } catch (e) {
      throw attachFailureDiagnostic(e, { provider: 'plain', reason: transportFailureReason(e) });
    }
    if (!res.ok && !(allowNotModified && res.status === 304)) {
      const err = new Error(`plain fetch ${url} -> ${res.status}`) as Error & {
        status?: number;
        provider?: string;
        retryAfterMs?: number;
      };
      err.status = res.status;
      err.provider = 'plain';
      if (res.status === 429) {
        // Surface Retry-After to sitemap backoff and plain article retry.
        const ra = parseRetryAfterMs(res.headers.get('retry-after'));
        if (ra !== null) err.retryAfterMs = ra;
        try {
          await res.body?.cancel();
        } catch {
          /* ignore cancellation failures */
        }
      }
      throw err;
    }
    return res;
  }

  async fetchDocument(
    url: string,
    opts?: { headers?: Record<string, string> },
  ): Promise<{ html: string; status: number; finalUrl: string | null }> {
    const res = await this.request(url, opts);
    try {
      const html = await res.text();
      return { html, status: res.status, finalUrl: res.url || null };
    } catch (e) {
      throw attachFailureDiagnostic(e, { provider: 'plain', reason: bodyReadFailureReason(e) });
    }
  }

  async fetch(url: string, opts?: { headers?: Record<string, string> }): Promise<string> {
    return (await this.fetchDocument(url, opts)).html;
  }

  /**
   * Conditional variant for sitemap revalidation. Sends the stored
   * validators and resolves a 304 instead of throwing, so the caller can
   * reuse its cached entries without downloading or reparsing the XML.
   */
  async fetchConditional(
    url: string,
    opts?: PlainFetchConditionalOpts,
  ): Promise<PlainConditionalResult> {
    const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
    if (opts?.etag) headers['if-none-match'] = opts.etag;
    if (opts?.lastModified) headers['if-modified-since'] = opts.lastModified;
    const res = await this.request(url, { headers }, true);
    const etag = res.headers.get('etag') ?? undefined;
    const lastModified = res.headers.get('last-modified') ?? undefined;
    if (res.status === 304) {
      return { status: 304, body: '', ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) };
    }
    return {
      status: res.status,
      body: await res.text(),
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
    };
  }
}

import { camofoxBaseUrl, type BackendCamofoxConfig } from '../config.ts';
import type { CamofoxFetchOpts } from '../contract.ts';
import {
  attachFailureDiagnostic,
  bodyReadFailureReason,
  responseDecodeReason,
  transportFailureReason,
} from './diagnostics.ts';

/**
 * camofox-browser REST API adapter (stealth Firefox). Endpoint is a REST API,
 * not raw CDP: POST /tabs creates a tab, POST /tabs/:id/evaluate runs JS to
 * grab `document.documentElement.outerHTML`, DELETE /tabs/:id cleans up.
 */
function sameNavigationDocument(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    ua.hash = '';
    ub.hash = '';
    return ua.toString() === ub.toString();
  } catch {
    return false;
  }
}

export class CamofoxBackend {
  name = 'camofox';
  cfg: BackendCamofoxConfig;

  constructor(cfg: BackendCamofoxConfig) {
    this.cfg = cfg;
  }

  base(): string {
    const base = camofoxBaseUrl(this.cfg.base_url);
    if (!base) throw new Error('Camofox is not configured: set backends.camofox.base_url');
    return base;
  }
  authHeaders(): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.cfg.access_key) h['authorization'] = `Bearer ${this.cfg.access_key}`;
    return h;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(this.base() + path, {
        method,
        headers: { 'content-type': 'application/json', ...this.authHeaders() },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.request_timeout_ms),
      });
    } catch (e) {
      throw attachFailureDiagnostic(e, { provider: 'camofox', reason: transportFailureReason(e) });
    }
    if (!res.ok) {
      const apiStatus = res.status;
      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        throw attachFailureDiagnostic(e, {
          provider: 'camofox',
          apiStatus,
          reason: bodyReadFailureReason(e),
        });
      }
      const err = new Error(`camofox ${method} ${path} -> ${apiStatus}: ${text.slice(0, 300)}`) as Error & {
        apiStatus?: number;
        provider?: string;
      };
      err.apiStatus = apiStatus;
      err.provider = 'camofox';
      throw err;
    }
    const ct = res.headers.get('content-type') ?? '';
    try {
      if (ct.includes('application/json')) return await res.json();
      return await res.text();
    } catch (e) {
      throw attachFailureDiagnostic(e, {
        provider: 'camofox',
        reason: bodyReadFailureReason(e, responseDecodeReason('camofox')),
      });
    }
  }

  /** Open a tab for url, run JS to return full-page HTML, then close the tab. */
  async fetch(url: string, opts?: CamofoxFetchOpts): Promise<string> {
    const r = await this.fetchWithStatus(url, opts);
    return r.html;
  }

  /** fetch() plus the target page's real HTTP status (null when unknowable). */
  async fetchWithStatus(
    url: string,
    opts?: CamofoxFetchOpts,
  ): Promise<{ html: string; status: number | null }> {
    const result = await this.fetchStatusResult(url, opts, false);
    return { html: result.html, status: result.status };
  }

  async fetchDocument(
    url: string,
    opts?: CamofoxFetchOpts,
  ): Promise<{ html: string; status: number | null; finalUrl: string | null }> {
    const result = await this.fetchStatusResult(url, opts, true);
    return {
      html: result.html,
      status: result.status,
      finalUrl: result.finalUrl ?? null,
    };
  }

  private async fetchStatusResult(
    url: string,
    opts: CamofoxFetchOpts | undefined,
    includeFinalUrl: boolean,
  ): Promise<{
    html: string;
    status: number | null;
    finalUrl?: string | null;
    throttlePublished?: boolean;
  }> {
    let lastErr: unknown;
    const runDispatch = opts?.dispatchGate ?? (<T>(start: () => Promise<T>) => start());
    const articleCall = opts?.dispatchGate !== undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = (await runDispatch(() =>
          this.fetchOnce(url, opts, true, includeFinalUrl) as Promise<
            string | {
              html: string;
              status: number | null;
              finalUrl?: string | null;
              throttlePublished?: boolean;
            }
          >,
        )) as {
          html: string;
          status: number | null;
          finalUrl?: string | null;
          throttlePublished?: boolean;
        };
        if (articleCall && result.status === 429) {
          const err = new Error(`camofox fetch ${url} -> 429`) as Error & {
            status?: number;
            cooldownPublished?: boolean;
          };
          err.status = 429;
          err.cooldownPublished = result.throttlePublished === true;
          throw err;
        }
        return result;
      } catch (e) {
        lastErr = e;
        // Retry transient 5xx once with a short pause — the browser can still
        // be booting right after the server starts (camofox marks it
        // "retryable":false but it recovers). 4xx errors are deterministic.
        const m = e instanceof Error ? e.message.match(/-> (\d{3}):/) : null;
        if (!m || !String(m[1]).startsWith('5')) throw e;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 2000));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private async fetchOnce(
    url: string,
    opts?: CamofoxFetchOpts,
    wantStatus = false,
    wantFinalUrl = false,
  ): Promise<
    string | {
      html: string;
      status: number | null;
      finalUrl?: string | null;
      throttlePublished?: boolean;
    }
  > {
    // camofox-browser v1.13+ requires sessionKey (a tab-group identifier; any
    // label works) alongside userId — we reuse user_id as the group label.
    const tab = (await this.request('POST', '/tabs', {
      userId: this.cfg.user_id,
      sessionKey: this.cfg.user_id,
      url,
    })) as { tabId: string };
    const { tabId } = tab;
    try {
      if (opts?.waitMs) {
        await new Promise((r) => setTimeout(r, opts.waitMs));
      }
      // camofox /evaluate runs a CDP-style *expression*, not a statement —
      // a top-level `return ...;` is a syntax error there (500). Normalize
      // the common statement style into an expression.
      // When wantStatus, the expression returns { status, html }: the real
      // HTTP status of the loaded page comes from the navigation timing entry
      // (Firefox 111+/Chrome 109+); null if the engine can't expose it.
      const statusExpr = wantFinalUrl
        ? `const nav = performance.getEntriesByType('navigation')[0]; const navUrl = nav && typeof nav.name === 'string' && nav.name ? nav.name : null; const locationUrl = typeof location !== 'undefined' ? location.href : null; return { status: nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : null, url: locationUrl, navigationUrl: navUrl, hasNavigation: !!nav, html: document.documentElement.outerHTML };`
        : `const nav = performance.getEntriesByType('navigation')[0]; return { status: nav && typeof nav.responseStatus === 'number' ? nav.responseStatus : null, html: document.documentElement.outerHTML };`;
      const js =
        opts?.evaluateJs ??
        (wantStatus
          ? `(() => { ${statusExpr} })()`
          : 'return document.documentElement.outerHTML;');
      const expression = js.trim().replace(/^return\s+/, '').replace(/;\s*$/, '');
      const evalRes = (await this.request('POST', `/tabs/${tabId}/evaluate`, {
        userId: this.cfg.user_id,
        expression,
      })) as {
        result?: unknown;
        value?: unknown;
      };
      const val = evalRes.result ?? evalRes.value;
      if (wantStatus) {
        if (val && typeof val === 'object') {
          const v = val as {
            html?: unknown;
            status?: unknown;
            url?: unknown;
            navigationUrl?: unknown;
            hasNavigation?: unknown;
          };
          const result: {
            html: string;
            status: number | null;
            finalUrl?: string | null;
          } = {
            html: typeof v.html === 'string' ? v.html : String(v.html ?? ''),
            status: typeof v.status === 'number' ? v.status : null,
          };
          if (wantFinalUrl) {
            const locationUrl = typeof v.url === 'string' && v.url ? v.url : null;
            const navigationUrl =
              typeof v.navigationUrl === 'string' && v.navigationUrl ? v.navigationUrl : null;
            if (navigationUrl) {
              result.finalUrl =
                locationUrl && sameNavigationDocument(navigationUrl, locationUrl)
                  ? locationUrl
                  : null;
            } else if (v.hasNavigation === true) {
              result.finalUrl = null;
            } else {
              result.finalUrl = locationUrl;
            }
          }
          if (result.status === 429 && opts?.dispatchGate !== undefined && opts?.onPublisherThrottle) {
            const published = await opts.onPublisherThrottle(url).catch(() => false);
            return { ...result, throttlePublished: published };
          }
          return result;
        }
        return {
          html: String(val ?? ''),
          status: null,
          ...(wantFinalUrl ? { finalUrl: null } : {}),
        };
      }
      if (typeof val === 'string') return val;
      if (val && typeof val === 'object' && 'html' in (val as object)) {
        const maybe = (val as { html?: unknown }).html;
        if (typeof maybe === 'string') return maybe;
      }
      return String(val ?? '');
    } finally {
      await this.request('DELETE', `/tabs/${tabId}?userId=${encodeURIComponent(this.cfg.user_id)}`).catch(() => {});
    }
  }
}

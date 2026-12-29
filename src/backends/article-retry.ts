import type { Backends, SitemapBackoffStore } from '../contract.ts';
import { normalizeUrl } from '../util.ts';

export const ARTICLE_RETRY_DEFAULT_MS = 5_000;
export const ARTICLE_RETRY_MAX_WAIT_MS = 30_000;

export class ArticleDeferredError extends Error {
  status = 429;
  retryAfterMs: number;
  engine?: string;
  constructor(url: string, retryAfterMs: number) {
    super(
      `article fetch ${url} -> 429 (deferred; retry after ${Math.ceil(retryAfterMs / 1000)}s)`,
    );
    this.name = 'ArticleDeferredError';
    this.retryAfterMs = retryAfterMs;
  }
}

export function isArticleDeferredError(err: unknown): err is ArticleDeferredError {
  return err instanceof ArticleDeferredError;
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function normalize(url: string): string {
  try {
    return normalizeUrl(url);
  } catch {
    return url;
  }
}

function sameDestination(a: string, b: string): boolean {
  return normalize(a) === normalize(b);
}

export function createMemoryCooldownStore(): SitemapBackoffStore {
  const deadlines = new Map<string, number>();
  return {
    async notBefore(host) {
      return deadlines.get(host) ?? 0;
    },
    async setNotBefore(host, notBeforeMs) {
      deadlines.set(host, Math.max(deadlines.get(host) ?? 0, notBeforeMs));
    },
  };
}

export interface ArticleWaitBudget {
  cutoff?: number;
}

export function createArticleWaitBudget(): ArticleWaitBudget {
  return {};
}

function ensureWaitBudget(budget: ArticleWaitBudget, now: number): number {
  if (budget.cutoff === undefined) budget.cutoff = now + ARTICLE_RETRY_MAX_WAIT_MS;
  return budget.cutoff;
}

export async function awaitHostCooldown(
  url: string,
  cooldown: SitemapBackoffStore,
  budget: ArticleWaitBudget,
): Promise<void> {
  const host = hostnameOf(url);
  for (;;) {
    const notBefore = await cooldown.notBefore(host);
    const now = Date.now();
    const remaining = notBefore - now;
    if (remaining <= 0) return;
    if (notBefore > ensureWaitBudget(budget, now)) {
      throw new ArticleDeferredError(url, remaining);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
}

export interface ArticleDestinationOptions {
  url: string;
  cooldown: SitemapBackoffStore;
  budget: ArticleWaitBudget;
}

export function withArticleCooldown(
  backends: Backends,
  opts: ArticleDestinationOptions,
): Backends {
  const { cooldown, url: targetUrl, budget } = opts;
  const gateFor = (requestedUrl: string) => async (): Promise<void> => {
    if (sameDestination(requestedUrl, targetUrl)) {
      await awaitHostCooldown(requestedUrl, cooldown, budget);
    }
  };
  const camofox: Backends['camofox'] = {
    ...backends.camofox,
    async fetch(url, fetchOpts) {
      const beforeDispatch = gateFor(url);
      return backends.camofox.fetch(url, { ...(fetchOpts ?? {}), beforeDispatch });
    },
  };
  return {
    ...backends,
    camofox,
    firecrawl: {
      ...backends.firecrawl,
      async scrape(url, scrapeOpts) {
        const beforeDispatch = gateFor(url);
        return backends.firecrawl.scrape(url, { ...(scrapeOpts ?? {}), beforeDispatch });
      },
    },
    plain: {
      ...backends.plain,
      async fetch(url, fetchOpts) {
        await gateFor(url)();
        return backends.plain.fetch(url, fetchOpts);
      },
    },
  };
}

export function withArticleRetry(
  backends: Backends,
  opts: ArticleDestinationOptions,
): Backends {
  const { cooldown, url: targetUrl, budget } = opts;
  return {
    ...backends,
    plain: {
      ...backends.plain,
      async fetch(url, fetchOpts) {
        if (!sameDestination(url, targetUrl)) {
          return backends.plain.fetch(url, fetchOpts);
        }
        await awaitHostCooldown(url, cooldown, budget);
        let retried = false;
        for (;;) {
          try {
            return await backends.plain.fetch(url, fetchOpts);
          } catch (error) {
            if (isArticleDeferredError(error)) throw error;
            const throttle = error as { status?: number; retryAfterMs?: number } | null;
            if (throttle?.status !== 429) throw error;
            const requested = throttle.retryAfterMs;
            const delay =
              typeof requested === 'number' && Number.isFinite(requested) && requested >= 0
                ? requested
                : ARTICLE_RETRY_DEFAULT_MS;
            const host = hostnameOf(url);
            const now = Date.now();
            const previous = await cooldown.notBefore(host);
            const notBefore = Math.max(previous, now + delay);
            await cooldown.setNotBefore(host, notBefore);
            if (notBefore > now) {
              const cutoff = ensureWaitBudget(budget, now);
              if (notBefore > cutoff || retried) {
                throw new ArticleDeferredError(url, Math.max(0, notBefore - Date.now()));
              }
              retried = true;
              await awaitHostCooldown(url, cooldown, budget);
              continue;
            }
            if (retried) throw error;
            retried = true;
          }
        }
      },
    },
  };
}

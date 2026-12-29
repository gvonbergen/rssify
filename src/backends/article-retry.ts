import type { Backends, SitemapBackoffStore } from '../contract.ts';

export const ARTICLE_RETRY_DEFAULT_MS = 5_000;
export const ARTICLE_RETRY_MAX_WAIT_MS = 30_000;

export class ArticleDeferredError extends Error {
  status = 429;
  retryAfterMs: number;
  constructor(url: string, retryAfterMs: number) {
    super(
      `plain fetch ${url} -> 429 (deferred; retry after ${Math.ceil(retryAfterMs / 1000)}s)`,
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

export async function awaitHostCooldown(
  url: string,
  cooldown: SitemapBackoffStore,
): Promise<void> {
  const host = hostnameOf(url);
  for (;;) {
    const notBefore = await cooldown.notBefore(host);
    const remaining = notBefore - Date.now();
    if (remaining <= 0) return;
    if (remaining > ARTICLE_RETRY_MAX_WAIT_MS) {
      throw new ArticleDeferredError(url, remaining);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
}

export interface ArticleDestinationOptions {
  url: string;
  cooldown: SitemapBackoffStore;
}

export function withArticleCooldown(
  backends: Backends,
  opts: ArticleDestinationOptions,
): Backends {
  const gate = async (url: string): Promise<void> => {
    if (url === opts.url) await awaitHostCooldown(url, opts.cooldown);
  };
  const camofox: Backends['camofox'] = {
    ...backends.camofox,
    async fetch(url, fetchOpts) {
      await gate(url);
      return backends.camofox.fetch(url, fetchOpts);
    },
  };
  if (typeof backends.camofox.fetchWithStatus === 'function') {
    camofox.fetchWithStatus = async (url) => {
      await gate(url);
      return backends.camofox.fetchWithStatus!(url);
    };
  }
  return {
    ...backends,
    camofox,
    firecrawl: {
      ...backends.firecrawl,
      async scrape(url, scrapeOpts) {
        await gate(url);
        return backends.firecrawl.scrape(url, scrapeOpts);
      },
    },
    plain: {
      ...backends.plain,
      async fetch(url, fetchOpts) {
        await gate(url);
        return backends.plain.fetch(url, fetchOpts);
      },
    },
  };
}

export function withArticleRetry(
  backends: Backends,
  opts: ArticleDestinationOptions,
): Backends {
  const { cooldown, url: targetUrl } = opts;
  return {
    ...backends,
    plain: {
      ...backends.plain,
      async fetch(url, fetchOpts) {
        if (url !== targetUrl) {
          return backends.plain.fetch(url, fetchOpts);
        }
        await awaitHostCooldown(url, cooldown);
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
            const previous = await cooldown.notBefore(host);
            await cooldown.setNotBefore(host, Math.max(previous, Date.now() + delay));
            if (delay > ARTICLE_RETRY_MAX_WAIT_MS || (retried && delay > 0)) {
              throw new ArticleDeferredError(url, delay);
            }
            if (retried) throw error;
            retried = true;
            await awaitHostCooldown(url, cooldown);
          }
        }
      },
    },
  };
}

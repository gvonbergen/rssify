import type { Backends, DispatchGate, SitemapBackoffStore } from '../contract.ts';
import { normalizeUrl } from '../util.ts';

export const ARTICLE_RETRY_DEFAULT_MS = 5_000;
export const ARTICLE_RETRY_MAX_WAIT_MS = 30_000;

export type ArticleDeferralReason = 'cooldown' | 'throttle' | 'exhausted';

export class ArticleDeferredError extends Error {
  retryAfterMs: number;
  engine?: string;
  dispatched?: boolean;
  reason: ArticleDeferralReason;
  storageError?: string;
  constructor(
    url: string,
    retryAfterMs: number,
    dispatched: boolean,
    reason: ArticleDeferralReason,
  ) {
    super(
      reason === 'throttle'
        ? `article fetch ${url} -> 429 (deferred; retry after ${Math.ceil(retryAfterMs / 1000)}s)`
        : reason === 'cooldown'
          ? `article fetch ${url} deferred — host cooldown active (retry after ${Math.ceil(retryAfterMs / 1000)}s)`
          : `article fetch ${url} skipped — already exhausted in this run`,
    );
    this.name = 'ArticleDeferredError';
    this.retryAfterMs = retryAfterMs;
    this.dispatched = dispatched;
    this.reason = reason;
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

export interface ArticleWaitBudget {
  cutoff?: number;
  dispatched?: boolean;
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
      throw new ArticleDeferredError(url, remaining, budget.dispatched === true, 'cooldown');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
}

export type PublisherEngine = 'plain' | 'camofox' | 'firecrawl';

export interface PublisherRetryInfo {
  provider: PublisherEngine;
  waitSeconds: number;
}

export interface ArticleDestinationOptions {
  url: string;
  cooldown: SitemapBackoffStore & { notBeforeSync(host: string): number };
  budget: ArticleWaitBudget;
  isExhaustedUrl?: (url: string) => boolean;
  onPublisherRetry?: (info: PublisherRetryInfo) => void;
}

export function withArticleCooldown(
  backends: Backends,
  opts: ArticleDestinationOptions & { onDispatch?: () => void },
): Backends {
  const { cooldown, url: targetUrl, budget, isExhaustedUrl } = opts;
  const exhaustedError = (requestedUrl: string): ArticleDeferredError =>
    new ArticleDeferredError(requestedUrl, 0, budget.dispatched === true, 'exhausted');
  const gateFor = (requestedUrl: string): DispatchGate => async (start) => {
    if (!sameDestination(requestedUrl, targetUrl)) return start();
    if (isExhaustedUrl?.(requestedUrl)) throw exhaustedError(requestedUrl);
    const host = hostnameOf(requestedUrl);
    for (;;) {
      const notBefore = cooldown.notBeforeSync(host);
      const now = Date.now();
      const remaining = notBefore - now;
      if (remaining <= 0) {
        if (isExhaustedUrl?.(requestedUrl)) throw exhaustedError(requestedUrl);
        budget.dispatched = true;
        opts.onDispatch?.();
        return start();
      }
      if (notBefore > ensureWaitBudget(budget, now)) {
        throw new ArticleDeferredError(
          requestedUrl,
          remaining,
          budget.dispatched === true,
          'cooldown',
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, remaining));
    }
  };
  const publishThrottle = async (requestedUrl: string): Promise<boolean> => {
    if (!sameDestination(requestedUrl, targetUrl)) return false;
    try {
      await cooldown.setNotBefore(
        hostnameOf(requestedUrl),
        Date.now() + ARTICLE_RETRY_DEFAULT_MS,
      );
      return true;
    } catch {
      return false;
    }
  };
  const camofox: Backends['camofox'] = {
    ...backends.camofox,
    async fetch(url, fetchOpts) {
      if (!sameDestination(url, targetUrl)) {
        return backends.camofox.fetch(url, fetchOpts);
      }
      return backends.camofox.fetch(url, {
        ...(fetchOpts ?? {}),
        dispatchGate: gateFor(url),
        onPublisherThrottle: publishThrottle,
      });
    },
  };
  if (typeof backends.camofox.fetchWithStatus === 'function') {
    camofox.fetchWithStatus = async (url, fetchOpts) => {
      if (!sameDestination(url, targetUrl)) {
        return backends.camofox.fetchWithStatus!(url, fetchOpts);
      }
      return backends.camofox.fetchWithStatus!(url, {
        ...(fetchOpts ?? {}),
        dispatchGate: gateFor(url),
        onPublisherThrottle: publishThrottle,
      });
    };
  }
  return {
    ...backends,
    camofox,
    firecrawl: {
      ...backends.firecrawl,
      async scrape(url, scrapeOpts) {
        if (!sameDestination(url, targetUrl)) {
          return backends.firecrawl.scrape(url, scrapeOpts);
        }
        return backends.firecrawl.scrape(url, {
          ...(scrapeOpts ?? {}),
          dispatchGate: gateFor(url),
        });
      },
    },
    plain: {
      ...backends.plain,
      async fetch(url, fetchOpts) {
        return gateFor(url)(() => backends.plain.fetch(url, fetchOpts));
      },
    },
  };
}

export function withArticleRetry(
  backends: Backends,
  opts: ArticleDestinationOptions,
): Backends {
  const { cooldown, url: targetUrl, budget, onPublisherRetry } = opts;
  const retry = async <T>(
    url: string,
    start: () => Promise<T>,
    provider: PublisherEngine,
  ): Promise<T> => {
    if (!sameDestination(url, targetUrl)) return start();
    await awaitHostCooldown(url, cooldown, budget);
    let retried = false;
    for (;;) {
      try {
        return await start();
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
        budget.dispatched = true;
        const published = (throttle as { cooldownPublished?: boolean }).cooldownPublished === true;
        let effective: number;
        try {
          if (!published) await cooldown.setNotBefore(host, Date.now() + delay);
          effective = cooldown.notBeforeSync(host);
        } catch (storageError) {
          const deferred = new ArticleDeferredError(url, delay, true, 'throttle');
          deferred.storageError = String(storageError);
          throw deferred;
        }
        const evaluatedAt = Date.now();
        const remaining = Math.max(0, effective - evaluatedAt);
        if (retried) {
          throw new ArticleDeferredError(url, remaining, true, 'throttle');
        }
        if (effective > evaluatedAt) {
          const cutoff = ensureWaitBudget(budget, evaluatedAt);
          if (effective > cutoff) {
            throw new ArticleDeferredError(url, remaining, true, 'throttle');
          }
          onPublisherRetry?.({ provider, waitSeconds: Math.ceil(remaining / 1000) });
          retried = true;
          try {
            await awaitHostCooldown(url, cooldown, budget);
            continue;
          } catch (waitError) {
            if (isArticleDeferredError(waitError)) throw waitError;
            const deferred = new ArticleDeferredError(url, delay, true, 'throttle');
            deferred.storageError = String(waitError);
            throw deferred;
          }
        }
        onPublisherRetry?.({ provider, waitSeconds: 0 });
        retried = true;
      }
    }
  };
  return {
    ...backends,
    plain: {
      ...backends.plain,
      fetch(url, fetchOpts) {
        return retry(url, () => backends.plain.fetch(url, fetchOpts), 'plain');
      },
    },
    camofox: {
      ...backends.camofox,
      fetch(url, fetchOpts) {
        return retry(url, () => backends.camofox.fetch(url, fetchOpts), 'camofox');
      },
      ...(typeof backends.camofox.fetchWithStatus === 'function'
        ? {
            fetchWithStatus(url: string, fetchOpts?: Parameters<NonNullable<Backends['camofox']['fetchWithStatus']>>[1]) {
              return retry(
                url,
                () => backends.camofox.fetchWithStatus!(url, fetchOpts),
                'camofox',
              );
            },
          }
        : {}),
    },
    firecrawl: {
      ...backends.firecrawl,
      scrape(url, scrapeOpts) {
        return retry(url, () => backends.firecrawl.scrape(url, scrapeOpts), 'firecrawl');
      },
    },
  };
}

export function articleBackendsForCandidate(
  backends: Backends,
  opts: {
    cooldown: ArticleDestinationOptions['cooldown'];
    url: string;
    onDispatch?: () => void;
    isExhaustedUrl?: (url: string) => boolean;
    onPublisherRetry?: (info: PublisherRetryInfo) => void;
  },
  pace: (backends: Backends) => Backends,
): Backends {
  const budget = createArticleWaitBudget();
  return withArticleRetry(
    pace(
      withArticleCooldown(backends, {
        cooldown: opts.cooldown,
        url: opts.url,
        budget,
        onDispatch: opts.onDispatch,
        isExhaustedUrl: opts.isExhaustedUrl,
      }),
    ),
    { cooldown: opts.cooldown, url: opts.url, budget, onPublisherRetry: opts.onPublisherRetry },
  );
}

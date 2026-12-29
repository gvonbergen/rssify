import type { Backends, DispatchGate, SitemapBackoffStore } from '../contract.ts';
import { normalizeUrl } from '../util.ts';

export const ARTICLE_RETRY_DEFAULT_MS = 5_000;
export const ARTICLE_RETRY_MAX_WAIT_MS = 30_000;

export type ArticleDeferralReason = 'cooldown' | 'throttle';

export class ArticleDeferredError extends Error {
  status = 429;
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
        : `article fetch ${url} deferred — host cooldown active (retry after ${Math.ceil(retryAfterMs / 1000)}s)`,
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
  const gateFor = (requestedUrl: string): DispatchGate => async (start) => {
    if (!sameDestination(requestedUrl, targetUrl)) return start();
    const host = hostnameOf(requestedUrl);
    for (;;) {
      const read = await cooldown.notBefore(host);
      const now = Date.now();
      if (read > now) {
        if (read > ensureWaitBudget(budget, now)) {
          throw new ArticleDeferredError(
            requestedUrl,
            read - now,
            budget.dispatched === true,
            'cooldown',
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, read - now));
        continue;
      }
      const latest =
        typeof cooldown.notBeforeSync === 'function'
          ? cooldown.notBeforeSync(host)
          : read;
      const checkedAt = Date.now();
      if (latest > checkedAt) {
        if (latest > ensureWaitBudget(budget, checkedAt)) {
          throw new ArticleDeferredError(
            requestedUrl,
            latest - checkedAt,
            budget.dispatched === true,
            'cooldown',
          );
        }
        continue;
      }
      budget.dispatched = true;
      return start();
    }
  };
  const camofox: Backends['camofox'] = {
    ...backends.camofox,
    async fetch(url, fetchOpts) {
      return backends.camofox.fetch(url, { ...(fetchOpts ?? {}), dispatchGate: gateFor(url) });
    },
  };
  return {
    ...backends,
    camofox,
    firecrawl: {
      ...backends.firecrawl,
      async scrape(url, scrapeOpts) {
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
            budget.dispatched = true;
            let effective: number;
            try {
              await cooldown.setNotBefore(host, Date.now() + delay);
              effective = await cooldown.notBefore(host);
            } catch (storageError) {
              const deferred = new ArticleDeferredError(url, delay, true, 'throttle');
              deferred.storageError = String(storageError);
              throw deferred;
            }
            const evaluatedAt = Date.now();
            if (effective > evaluatedAt) {
              const cutoff = ensureWaitBudget(budget, evaluatedAt);
              if (effective > cutoff || retried) {
                throw new ArticleDeferredError(
                  url,
                  effective - evaluatedAt,
                  true,
                  'throttle',
                );
              }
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
            if (retried) throw error;
            retried = true;
          }
        }
      },
    },
  };
}

export function articleBackendsForCandidate(
  backends: Backends,
  opts: { cooldown: SitemapBackoffStore; url: string },
  pace: (backends: Backends) => Backends,
): Backends {
  const budget = createArticleWaitBudget();
  return withArticleRetry(
    pace(withArticleCooldown(backends, { cooldown: opts.cooldown, url: opts.url, budget })),
    { cooldown: opts.cooldown, url: opts.url, budget },
  );
}

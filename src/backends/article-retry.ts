import type { Backends, SitemapBackoffStore } from '../contract.ts';

export const ARTICLE_RETRY_DEFAULT_MS = 5_000;
export const ARTICLE_RETRY_MAX_WAIT_MS = 30_000;

/** A 429 that cannot be recovered inline: the host cooldown is recorded and
 *  the candidate must be retried on a later run, not through fallback. */
export class ArticleDeferredError extends Error {
  status = 429;
  retryAfterMs: number;
  articleDeferred = true;
  constructor(url: string, retryAfterMs: number) {
    super(
      `plain fetch ${url} -> 429 (deferred; retry after ${Math.ceil(retryAfterMs / 1000)}s)`,
    );
    this.name = 'ArticleDeferredError';
    this.retryAfterMs = retryAfterMs;
  }
}

export function isArticleDeferredError(err: unknown): err is ArticleDeferredError {
  return (
    err instanceof ArticleDeferredError ||
    Boolean((err as { articleDeferred?: unknown } | null)?.articleDeferred)
  );
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** In-memory per-host cooldown for callers without a persistent store. */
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

/** Wait out an active per-host cooldown, or defer when it exceeds the inline
 *  budget. Callers invoke this both before and after pacing sleeps so a
 *  cooldown recorded by another concurrent request is never bypassed. */
export async function awaitHostCooldown(
  url: string,
  cooldown: SitemapBackoffStore,
  budgetMs = ARTICLE_RETRY_MAX_WAIT_MS,
): Promise<void> {
  const host = hostnameOf(url);
  for (;;) {
    const notBefore = await cooldown.notBefore(host);
    const remaining = notBefore - Date.now();
    if (remaining <= 0) return;
    if (remaining > budgetMs) throw new ArticleDeferredError(url, remaining);
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
}

export interface ArticleRetryOptions {
  /** Restrict retry/cooldown handling to this destination article URL. */
  url?: string;
  cooldown?: SitemapBackoffStore;
  budgetMs?: number;
}

/**
 * Retry one plain article request on a target 429. A shared per-host cooldown
 * is recorded from Retry-After (or 5s) and enforced at the destination
 * boundary. Delays beyond the inline budget are deferred with the deadline
 * retained instead of falling back immediately. Requests for any other URL
 * (captions, discovery, module-owned calls) pass through untouched.
 */
export function withArticleRetry(backends: Backends, opts: ArticleRetryOptions = {}): Backends {
  const cooldown = opts.cooldown ?? createMemoryCooldownStore();
  const budgetMs = opts.budgetMs ?? ARTICLE_RETRY_MAX_WAIT_MS;
  const targetUrl = opts.url;
  return {
    ...backends,
    plain: {
      ...backends.plain,
      async fetch(url, fetchOpts) {
        if (targetUrl !== undefined && url !== targetUrl) {
          return backends.plain.fetch(url, fetchOpts);
        }
        await awaitHostCooldown(url, cooldown, budgetMs);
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
            if (delay > budgetMs || (retried && delay > 0)) {
              throw new ArticleDeferredError(url, delay);
            }
            if (retried) throw error;
            retried = true;
            await awaitHostCooldown(url, cooldown, budgetMs);
          }
        }
      },
    },
  };
}

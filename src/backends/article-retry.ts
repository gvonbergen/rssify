import type { Backends } from '../contract.ts';

const DEFAULT_RETRY_MS = 5_000;
const MAX_RETRY_MS = 30_000;

/**
 * Retry one plain article request on a target 429. Unlike sitemap discovery
 * (which stops probing and persists a host cooldown), the article cascade
 * can recover inline, but must not wait indefinitely or retry before the
 * requested time. Apply outside the paced backend so both attempts are paced.
 * Discovery and provider-level retries are deliberately left untouched.
 */
export function withArticleRetry(backends: Backends): Backends {
  return {
    ...backends,
    plain: {
      ...backends.plain,
      async fetch(url, opts) {
        try {
          return await backends.plain.fetch(url, opts);
        } catch (error) {
          const throttle = error as { status?: number; retryAfterMs?: number } | null;
          if (throttle?.status !== 429) throw error;
          const requested = throttle.retryAfterMs;
          const delay = typeof requested === 'number' && requested >= 0 ? requested : DEFAULT_RETRY_MS;
          if (delay > MAX_RETRY_MS) throw error;
          if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
          return backends.plain.fetch(url, opts);
        }
      },
    },
  };
}

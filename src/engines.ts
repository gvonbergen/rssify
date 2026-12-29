import { camofoxConfigured, firecrawlConfigured, type AppConfig } from './config.ts';

/**
 * Config-driven fetch-engine priority ("fetch cascade").
 *
 * Engines are tried in priority order when scraping a destination article
 * page: the primary (first) engine fetches, and when it fails (network error,
 * bot gate, timeout) or yields an empty/near-empty cleaned extraction, the
 * next configured engine advances. Plain fetch is always tried first in the
 * default configuration; camofox and firecrawl remain optional, configured
 * fallbacks.
 *
 * Backward compatibility: `defaults.engine` (single engine) stays authoritative
 * whenever no priority list is configured — set `defaults.engine_priority: []`
 * (or omit per-site/global overrides) to restore exact single-engine behavior.
 */

export const ENGINE_NAMES = ['plain', 'camofox', 'firecrawl'] as const;

export type EngineName = (typeof ENGINE_NAMES)[number];

/**
 * Validate a configured priority list: must be a non-empty array of known
 * engine names (unknown entries are dropped, duplicates removed preserving
 * order). Returns null when nothing usable remains — the caller then falls
 * back to the next level (per-site → global → single `defaults.engine`).
 */
export function validateEnginePriority(value: unknown): EngineName[] | null {
  if (!Array.isArray(value)) return null;
  const names = value.filter(
    (v): v is EngineName =>
      typeof v === 'string' && (ENGINE_NAMES as readonly string[]).includes(v),
  );
  const deduped = [...new Set(names)];
  return deduped.length > 0 ? deduped : null;
}

/**
 * Resolve the ordered engine priority for one site. Precedence:
 * 1. per-site override — the site's config_json `extract.enginePriority`;
 * 2. the global `defaults.engine_priority` list;
 * 3. the legacy single-engine setting `defaults.engine` (exact old behavior).
 */
export function resolveEnginePriority(
  config: AppConfig,
  siteConfig: Record<string, unknown> | undefined,
): EngineName[] {
  const ext = (siteConfig?.['extract'] ?? {}) as Record<string, unknown>;
  const perSiteRaw = ext['enginePriority'];
  const perSite = validateEnginePriority(perSiteRaw);
  if (perSite) return perSite;
  if (Array.isArray(perSiteRaw) && perSiteRaw.length > 0) {
    return perSiteRaw.map(String) as EngineName[];
  }
  const globalRaw = config.defaults.engine_priority;
  const global = validateEnginePriority(globalRaw);
  if (global) return global;
  if (Array.isArray(globalRaw) && globalRaw.length > 0) {
    return globalRaw.map(String) as EngineName[];
  }
  return [config.defaults.engine];
}

/**
 * Never select an unconfigured backend. Returns an empty list when the
 * resolved priority has no eligible engine, so callers fail before dispatch.
 */
export function filterConfiguredEngines(
  engines: EngineName[],
  config: AppConfig,
): EngineName[] {
  const known = engines.filter((e): e is EngineName =>
    (ENGINE_NAMES as readonly string[]).includes(e),
  );
  const candidates = known.filter((e) => e !== 'camofox' || camofoxConfigured(config.backends.camofox));
  return candidates.filter(
    (e) => e !== 'firecrawl' || firecrawlConfigured(config.backends.firecrawl),
  );
}

export function resolveArticleEngines(
  config: AppConfig,
  siteConfig: Record<string, unknown> | undefined,
): { engines: EngineName[]; error: string | null } {
  const requested = resolveEnginePriority(config, siteConfig);
  const engines = filterConfiguredEngines(requested, config);
  return {
    engines,
    error:
      engines.length === 0
        ? `No configured article engine: priority [${requested.join(', ')}] has no available backend (configure backends.firecrawl.api_key or a self-hosted base_url, backends.camofox.base_url, or select plain)`
        : null,
  };
}

/** The primary engine for a site — the head of its resolved priority list. */
export function primaryEngine(
  config: AppConfig,
  siteConfig?: Record<string, unknown>,
): EngineName {
  return resolveEnginePriority(config, siteConfig)[0];
}

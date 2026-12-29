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
 * order). Returns null when no recognized entry remains.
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

function resolveEnginePriorityDetailed(
  config: AppConfig,
  siteConfig: Record<string, unknown> | undefined,
): { engines: EngineName[]; error: string | null } {
  const ext = (siteConfig?.['extract'] ?? {}) as Record<string, unknown>;
  const perSiteRaw = ext['enginePriority'];
  if (perSiteRaw !== undefined) {
    if (!Array.isArray(perSiteRaw)) {
      return {
        engines: [],
        error: `No configured article engine: extract.enginePriority must be a list naming one or more of: ${ENGINE_NAMES.join(', ')}`,
      };
    }
    if (perSiteRaw.length > 0) {
      const perSite = validateEnginePriority(perSiteRaw);
      if (perSite) return { engines: perSite, error: null };
      return {
        engines: [],
        error: `No configured article engine: extract.enginePriority must name one or more of: ${ENGINE_NAMES.join(', ')}`,
      };
    }
  }
  const globalRaw = config.defaults.engine_priority;
  if (globalRaw !== undefined) {
    if (!Array.isArray(globalRaw)) {
      return {
        engines: [],
        error: `No configured article engine: defaults.engine_priority must be a list naming one or more of: ${ENGINE_NAMES.join(', ')}`,
      };
    }
    if (globalRaw.length > 0) {
      const global = validateEnginePriority(globalRaw);
      if (global) return { engines: global, error: null };
      return {
        engines: [],
        error: `No configured article engine: defaults.engine_priority must name one or more of: ${ENGINE_NAMES.join(', ')}`,
      };
    }
  }
  const single = config.defaults.engine;
  if (typeof single === 'string' && (ENGINE_NAMES as readonly string[]).includes(single)) {
    return { engines: [single as EngineName], error: null };
  }
  return {
    engines: [],
    error: `No configured article engine: defaults.engine must be one of: ${ENGINE_NAMES.join(', ')}`,
  };
}

export function isStoredEnginePriorityInvalid(value: unknown): boolean {
  if (value === undefined) return false;
  if (!Array.isArray(value)) return true;
  return value.length > 0 && validateEnginePriority(value) === null;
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
  return resolveEnginePriorityDetailed(config, siteConfig).engines;
}

/**
 * Never select an unconfigured backend. Returns an empty list when the
 * resolved priority has no eligible engine, so callers fail before dispatch.
 */
export function filterConfiguredEngines(
  engines: EngineName[],
  config: AppConfig,
): EngineName[] {
  const candidates = engines.filter((e) => e !== 'camofox' || camofoxConfigured(config.backends.camofox));
  return candidates.filter(
    (e) => e !== 'firecrawl' || firecrawlConfigured(config.backends.firecrawl),
  );
}

export function resolveArticleEngines(
  config: AppConfig,
  siteConfig: Record<string, unknown> | undefined,
): { engines: EngineName[]; error: string | null } {
  const resolved = resolveEnginePriorityDetailed(config, siteConfig);
  if (resolved.error) return { engines: [], error: resolved.error };
  const engines = filterConfiguredEngines(resolved.engines, config);
  return {
    engines,
    error:
      engines.length === 0
        ? 'No configured article engine: the configured article engine priority has no available backend (configure backends.firecrawl.api_key or a self-hosted base_url, backends.camofox.base_url, or select plain)'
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

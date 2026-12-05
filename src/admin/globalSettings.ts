/**
 * Admin dashboard — global (config.yaml) settings primitives.
 *
 * v1 surface: every NON-SECRET setting the design's "Settings & backends"
 * page edits. Credentials (camofox access_key, firecrawl api_key, LLM
 * endpoint keys) are never read back, displayed, or writable from the admin
 * — they live in .env and are only surfaced as set/not-set booleans.
 *
 * All writes are single-key, list-aware (`configWriteValue`), and a submitted
 * value equal to the effective one is skipped, so a save touches exactly the
 * keys the user changed (keeping `${VAR}` references) and never rewrites unrelated
 * YAML. Validation is all-or-nothing: every field is validated before any
 * write happens, so a bad patch can never leave a half-saved config.
 */
import { isDeepStrictEqual } from 'node:util';
import { configGet, configWriteValue, loadConfig, type AppConfig, type ConfigPaths } from '../config.ts';
import { validateCron } from '../cron.ts';
import { ENGINE_NAMES, type EngineName } from '../engines.ts';
import { MAX_WEBSITE_ITEM_LIMIT } from '../server.ts';
import { resolveLlmEndpoints, type LlmEndpointConfig } from '../llm.ts';

export interface LlmEndpointView {
  name: string;
  baseUrl: string;
  model: string;
  requestTimeoutMs: number | null;
  /** Key present in .env/config after ${VAR} expansion — value never exposed. */
  hasKey: boolean;
}

export interface GlobalSettings {
  schedule: string;
  scheduleJitterSeconds: number;
  websiteItemLimit: number;
  feedItemLimit: number;
  keepContentForever: boolean;
  engine: EngineName;
  enginePriority: EngineName[];
  scrapeConcurrency: number;
  scrapeDelayLowerSec: number;
  scrapeDelayUpperSec: number;
  discoverMax: number;
  follow: boolean;
  followDepth: number;
  followUntil404: boolean;
  waitMs: number;
  ignoreImages: boolean;
  storeRaw: boolean;
  urlBlacklist: string[];
  skipUrlPatterns: string[];
  boilerplateMarkers: string[];
  publicUrl: string;
  camofox: { baseUrl: string; userId: string; requestTimeoutMs: number; accessKeySet: boolean };
  firecrawl: { mode: 'cloud' | 'selfhosted'; baseUrl: string; requestTimeoutMs: number; apiKeySet: boolean };
  plain: { userAgent: string; requestTimeoutMs: number };
  llmPriority: string[];
  llmLanguage: string;
  llmRequestTimeoutMs: number;
  llmEndpoints: LlmEndpointView[];
  llmOrder: LlmOrder;
}

export interface LlmOrder {
  /** Every usable endpoint: the tried ones in runtime order, then the rest in config order. */
  order: string[];
  /** The endpoints runtime currently tries, in order. */
  tried: string[];
}

export function llmEndpointOrder(config: AppConfig, siteConfig?: Record<string, unknown>): LlmOrder {
  const names = (site?: Record<string, unknown>) => resolveLlmEndpoints(config, site).endpoints.map((e) => e.name);
  const tried = [...new Set(names(siteConfig))];
  return { order: [...new Set([...tried, ...names({ llm: { priority: [] } })])], tried };
}

export interface FieldError {
  field: string;
  message: string;
}

/**
 * Every writable global setting, addressed by the same name the pages use.
 * A patch is a partial: only provided fields are validated and written.
 */
export type GlobalSettingsPatch = {
  schedule?: string;
  scheduleJitterSeconds?: number;
  websiteItemLimit?: number;
  feedItemLimit?: number;
  keepContentForever?: boolean;
  engine?: EngineName;
  enginePriority?: EngineName[];
  scrapeConcurrency?: number;
  scrapeDelayLowerSec?: number;
  scrapeDelayUpperSec?: number;
  discoverMax?: number;
  follow?: boolean;
  followDepth?: number;
  followUntil404?: boolean;
  waitMs?: number;
  ignoreImages?: boolean;
  storeRaw?: boolean;
  urlBlacklist?: string[];
  skipUrlPatterns?: string[];
  boilerplateMarkers?: string[];
  publicUrl?: string;
  camofoxBaseUrl?: string;
  camofoxUserId?: string;
  camofoxRequestTimeoutMs?: number;
  firecrawlMode?: 'cloud' | 'selfhosted';
  firecrawlBaseUrl?: string;
  firecrawlRequestTimeoutMs?: number;
  plainUserAgent?: string;
  plainRequestTimeoutMs?: number;
  llmPriority?: string[];
  llmLanguage?: string;
  llmRequestTimeoutMs?: number;
};

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}
function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function stringList(value: unknown, field: string, errors: FieldError[]): string[] | null {
  if (!Array.isArray(value) || value.some((s) => typeof s !== 'string' || s.trim() === '')) {
    errors.push({ field, message: 'must be a list of non-empty strings' });
    return null;
  }
  // A single pasted JSON array is a classic copy-paste mistake — it would
  // silently stop matching; reject it with an actionable message.
  const jsonish = (value as string[]).find((s) => s.trim().startsWith('[') && s.trim().endsWith(']'));
  if (jsonish) {
    errors.push({
      field,
      message: `entry "${jsonish.trim().slice(0, 40)}…" looks like a pasted JSON array — provide one value per list entry`,
    });
    return null;
  }
  return (value as string[]).map((s) => s.trim());
}

function httpUrl(value: string): string | null {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return value;
  } catch {
    return null;
  }
}

/**
 * Validate a global-settings patch against the CURRENT config (some rules
 * depend on it: llmPriority names must match configured endpoints).
 * Returns the list of errors — empty when the patch is fully valid.
 */
export function validateGlobalPatch(patch: GlobalSettingsPatch, config: AppConfig): FieldError[] {
  const errors: FieldError[] = [];
  const p = patch;
  if (p.schedule !== undefined) {
    if (typeof p.schedule !== 'string' || p.schedule.trim() === '') errors.push({ field: 'schedule', message: 'must be a non-empty cron expression' });
    else if (!validateCron(p.schedule.trim())) errors.push({ field: 'schedule', message: `invalid cron expression: ${p.schedule.trim()}` });
  }
  if (p.scheduleJitterSeconds !== undefined && !isNonNegativeNumber(p.scheduleJitterSeconds))
    errors.push({ field: 'scheduleJitterSeconds', message: 'must be a number ≥ 0' });
  if (
    p.websiteItemLimit !== undefined &&
    (!Number.isInteger(p.websiteItemLimit) || p.websiteItemLimit < 1 || p.websiteItemLimit > MAX_WEBSITE_ITEM_LIMIT)
  )
    errors.push({ field: 'websiteItemLimit', message: `must be an integer between 1 and ${MAX_WEBSITE_ITEM_LIMIT}` });
  if (p.feedItemLimit !== undefined && (!isPositiveInt(p.feedItemLimit) || p.feedItemLimit > 100_000))
    errors.push({ field: 'feedItemLimit', message: 'must be an integer between 1 and 100000' });
  if (p.keepContentForever !== undefined && typeof p.keepContentForever !== 'boolean')
    errors.push({ field: 'keepContentForever', message: 'must be true or false' });
  if (p.engine !== undefined && !ENGINE_NAMES.includes(p.engine))
    errors.push({ field: 'engine', message: `must be one of: ${ENGINE_NAMES.join(', ')}` });
  if (p.enginePriority !== undefined) {
    if (!Array.isArray(p.enginePriority) || p.enginePriority.length > ENGINE_NAMES.length || !p.enginePriority.every((e) => ENGINE_NAMES.includes(e)))
      errors.push({ field: 'enginePriority', message: `entries must be drawn from: ${ENGINE_NAMES.join(', ')} (no duplicates, order matters)` });
    else if (new Set(p.enginePriority).size !== p.enginePriority.length)
      errors.push({ field: 'enginePriority', message: 'contains duplicate engines' });
  }
  if (p.scrapeConcurrency !== undefined && !isPositiveInt(p.scrapeConcurrency))
    errors.push({ field: 'scrapeConcurrency', message: 'must be a positive integer' });
  if (p.scrapeDelayLowerSec !== undefined && !isNonNegativeNumber(p.scrapeDelayLowerSec))
    errors.push({ field: 'scrapeDelayLowerSec', message: 'must be a number ≥ 0' });
  if (p.scrapeDelayUpperSec !== undefined && !isNonNegativeNumber(p.scrapeDelayUpperSec))
    errors.push({ field: 'scrapeDelayUpperSec', message: 'must be a number ≥ 0' });
  if (p.scrapeDelayLowerSec !== undefined || p.scrapeDelayUpperSec !== undefined) {
    const lower = p.scrapeDelayLowerSec ?? config.defaults.scrape_delay.lower_sec;
    const upper = p.scrapeDelayUpperSec ?? config.defaults.scrape_delay.upper_sec;
    if (Number(lower) > Number(upper))
      errors.push({
        field: p.scrapeDelayLowerSec !== undefined ? 'scrapeDelayLowerSec' : 'scrapeDelayUpperSec',
        message: 'lower bound must not exceed the upper bound',
      });
  }
  if (p.discoverMax !== undefined && (!isPositiveInt(p.discoverMax) || p.discoverMax > 100_000))
    errors.push({ field: 'discoverMax', message: 'must be a positive integer (≤ 100000)' });
  if (p.follow !== undefined && typeof p.follow !== 'boolean') errors.push({ field: 'follow', message: 'must be true or false' });
  if (p.followDepth !== undefined && (!Number.isInteger(p.followDepth) || p.followDepth < 0 || p.followDepth > 8))
    errors.push({ field: 'followDepth', message: 'must be an integer between 0 and 8' });
  if (p.followUntil404 !== undefined && typeof p.followUntil404 !== 'boolean')
    errors.push({ field: 'followUntil404', message: 'must be true or false' });
  if (p.waitMs !== undefined && !isNonNegativeNumber(p.waitMs))
    errors.push({ field: 'waitMs', message: 'must be a number ≥ 0' });
  if (p.ignoreImages !== undefined && typeof p.ignoreImages !== 'boolean')
    errors.push({ field: 'ignoreImages', message: 'must be true or false' });
  if (p.storeRaw !== undefined && typeof p.storeRaw !== 'boolean')
    errors.push({ field: 'storeRaw', message: 'must be true or false' });
  // List fields validate only when provided (an omitted key is untouched).
  const urlBlacklist =
    p.urlBlacklist !== undefined ? stringList(p.urlBlacklist, 'urlBlacklist', errors) : undefined;
  if (urlBlacklist && urlBlacklist.some((s) => /\s/.test(s)))
    errors.push({ field: 'urlBlacklist', message: 'entries are host patterns — no whitespace allowed' });
  if (p.skipUrlPatterns !== undefined) stringList(p.skipUrlPatterns, 'skipUrlPatterns', errors);
  if (p.boilerplateMarkers !== undefined) stringList(p.boilerplateMarkers, 'boilerplateMarkers', errors);
  if (p.publicUrl !== undefined) {
    if (p.publicUrl.trim() === '') {
      /* empty clears the override — valid */
    } else if (!httpUrl(p.publicUrl.trim()))
      errors.push({ field: 'publicUrl', message: 'must be an http(s) URL (or empty to clear)' });
  }
  if (p.camofoxBaseUrl !== undefined && !httpUrl(p.camofoxBaseUrl))
    errors.push({ field: 'camofoxBaseUrl', message: 'must be a valid http(s) URL' });
  if (p.camofoxUserId !== undefined && (typeof p.camofoxUserId !== 'string' || p.camofoxUserId.length > 200))
    errors.push({ field: 'camofoxUserId', message: 'must be a string (≤ 200 chars)' });
  if (p.camofoxRequestTimeoutMs !== undefined && !isPositiveInt(p.camofoxRequestTimeoutMs))
    errors.push({ field: 'camofoxRequestTimeoutMs', message: 'must be a positive integer (ms)' });
  if (p.firecrawlMode !== undefined && p.firecrawlMode !== 'cloud' && p.firecrawlMode !== 'selfhosted')
    errors.push({ field: 'firecrawlMode', message: 'must be "cloud" or "selfhosted"' });
  if (p.firecrawlBaseUrl !== undefined && !httpUrl(p.firecrawlBaseUrl))
    errors.push({ field: 'firecrawlBaseUrl', message: 'must be a valid http(s) URL' });
  if (p.firecrawlRequestTimeoutMs !== undefined && !isPositiveInt(p.firecrawlRequestTimeoutMs))
    errors.push({ field: 'firecrawlRequestTimeoutMs', message: 'must be a positive integer (ms)' });
  if (p.plainUserAgent !== undefined && (typeof p.plainUserAgent !== 'string' || p.plainUserAgent.length > 500))
    errors.push({ field: 'plainUserAgent', message: 'must be a string (≤ 500 chars)' });
  if (p.plainRequestTimeoutMs !== undefined && !isPositiveInt(p.plainRequestTimeoutMs))
    errors.push({ field: 'plainRequestTimeoutMs', message: 'must be a positive integer (ms)' });
  if (p.llmPriority !== undefined) {
    const names = (config.backends.llm ?? []).map((e) => e.name);
    if (!Array.isArray(p.llmPriority) || p.llmPriority.some((n) => typeof n !== 'string')) {
      errors.push({ field: 'llmPriority', message: 'must be a list of endpoint names' });
    } else {
      for (const n of p.llmPriority) {
        if (!names.includes(n))
          errors.push({ field: 'llmPriority', message: `unknown endpoint '${n}' — configured endpoints: ${names.join(', ') || '(none)'}` });
      }
      if (new Set(p.llmPriority).size !== p.llmPriority.length)
        errors.push({ field: 'llmPriority', message: 'contains duplicate endpoint names' });
    }
  }
  if (p.llmLanguage !== undefined && (typeof p.llmLanguage !== 'string' || p.llmLanguage.trim() === '' || p.llmLanguage.length > 16))
    errors.push({ field: 'llmLanguage', message: 'must be a non-empty language code (e.g. "auto", "de", "en")' });
  if (p.llmRequestTimeoutMs !== undefined && !isPositiveInt(p.llmRequestTimeoutMs))
    errors.push({ field: 'llmRequestTimeoutMs', message: 'must be a positive integer (ms)' });
  return errors;
}

/** Read the effective (merged, env-expanded) config as the admin's flat view. */
export function readGlobalSettings(paths: ConfigPaths = {}): GlobalSettings {
  const cfg = loadConfig(paths);
  const llmEndpoints: LlmEndpointView[] = (cfg.backends.llm ?? [])
    .filter((e): e is LlmEndpointConfig => !!e && typeof e.name === 'string')
    .map((e) => ({
      name: e.name,
      baseUrl: e.base_url,
      model: e.model,
      requestTimeoutMs: e.request_timeout_ms ?? null,
      hasKey: typeof e.api_key === 'string' && e.api_key.trim() !== '',
    }));
  return {
    schedule: cfg.defaults.schedule,
    scheduleJitterSeconds: cfg.defaults.schedule_jitter_seconds,
    websiteItemLimit: cfg.defaults.website_item_limit,
    feedItemLimit: cfg.defaults.feed_item_limit,
    keepContentForever: cfg.storage.keep_content_forever,
    engine: cfg.defaults.engine,
    enginePriority: [...cfg.defaults.engine_priority],
    scrapeConcurrency: cfg.defaults.scrape_concurrency,
    scrapeDelayLowerSec: cfg.defaults.scrape_delay.lower_sec,
    scrapeDelayUpperSec: cfg.defaults.scrape_delay.upper_sec,
    discoverMax: cfg.defaults.discover_max,
    follow: cfg.defaults.follow,
    followDepth: cfg.defaults.follow_depth,
    followUntil404: cfg.defaults.follow_until_404,
    waitMs: cfg.defaults.wait_ms,
    ignoreImages: cfg.defaults.ignore_images,
    storeRaw: cfg.defaults.store_raw,
    urlBlacklist: [...cfg.defaults.url_blacklist],
    skipUrlPatterns: [...cfg.defaults.skip_url_patterns],
    boilerplateMarkers: [...cfg.defaults.boilerplate_markers],
    publicUrl: cfg.server.public_url ?? '',
    camofox: {
      baseUrl: cfg.backends.camofox.base_url,
      userId: cfg.backends.camofox.user_id,
      requestTimeoutMs: cfg.backends.camofox.request_timeout_ms,
      accessKeySet: cfg.backends.camofox.access_key.trim() !== '',
    },
    firecrawl: {
      mode: cfg.backends.firecrawl.mode,
      baseUrl: cfg.backends.firecrawl.base_url,
      requestTimeoutMs: cfg.backends.firecrawl.request_timeout_ms,
      apiKeySet: cfg.backends.firecrawl.api_key.trim() !== '',
    },
    plain: {
      userAgent: cfg.backends.plain.user_agent,
      requestTimeoutMs: cfg.backends.plain.request_timeout_ms,
    },
    llmPriority: [...cfg.defaults.llm.priority],
    llmLanguage: cfg.defaults.llm.language,
    llmRequestTimeoutMs: cfg.defaults.llm.request_timeout_ms,
    llmEndpoints,
    llmOrder: llmEndpointOrder(cfg),
  };
}

export interface ApplyGlobalResult {
  /** Dotted config.yaml paths written by this save (in write order). */
  changed: string[];
}

function sameValue(current: unknown, next: unknown): boolean {
  return typeof next === 'object' ? isDeepStrictEqual(current, next) : String(current ?? '') === String(next);
}

/**
 * Validate a patch (all-or-nothing) and write each changed key to config.yaml.
 * Throws with the full error list on invalid input — nothing is written.
 * Secret paths cannot appear in a patch at all (the type has no room for
 * them) and are refused by configWriteValue as defense in depth.
 */
export function applyGlobalSettings(
  patch: GlobalSettingsPatch,
  paths: ConfigPaths = {},
): ApplyGlobalResult {
  const cfg = loadConfig(paths);
  const errors = validateGlobalPatch(patch, cfg);
  if (errors.length > 0) {
    throw new Error(`Invalid settings: ${errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
  }
  const w: Array<[string, unknown]> = [];
  const p = patch;
  if (p.schedule !== undefined) w.push(['defaults.schedule', p.schedule.trim()]);
  if (p.scheduleJitterSeconds !== undefined) w.push(['defaults.schedule_jitter_seconds', p.scheduleJitterSeconds]);
  if (p.websiteItemLimit !== undefined) w.push(['defaults.website_item_limit', p.websiteItemLimit]);
  if (p.feedItemLimit !== undefined) w.push(['defaults.feed_item_limit', p.feedItemLimit]);
  if (p.keepContentForever !== undefined) w.push(['storage.keep_content_forever', p.keepContentForever]);
  if (p.engine !== undefined) w.push(['defaults.engine', p.engine]);
  if (p.enginePriority !== undefined) w.push(['defaults.engine_priority', p.enginePriority]);
  if (p.scrapeConcurrency !== undefined) w.push(['defaults.scrape_concurrency', p.scrapeConcurrency]);
  if (p.scrapeDelayLowerSec !== undefined) w.push(['defaults.scrape_delay.lower_sec', p.scrapeDelayLowerSec]);
  if (p.scrapeDelayUpperSec !== undefined) w.push(['defaults.scrape_delay.upper_sec', p.scrapeDelayUpperSec]);
  if (p.discoverMax !== undefined) w.push(['defaults.discover_max', p.discoverMax]);
  if (p.follow !== undefined) w.push(['defaults.follow', p.follow]);
  if (p.followDepth !== undefined) w.push(['defaults.follow_depth', p.followDepth]);
  if (p.followUntil404 !== undefined) w.push(['defaults.follow_until_404', p.followUntil404]);
  if (p.waitMs !== undefined) w.push(['defaults.wait_ms', p.waitMs]);
  if (p.ignoreImages !== undefined) w.push(['defaults.ignore_images', p.ignoreImages]);
  if (p.storeRaw !== undefined) w.push(['defaults.store_raw', p.storeRaw]);
  if (p.urlBlacklist !== undefined) w.push(['defaults.url_blacklist', p.urlBlacklist]);
  if (p.skipUrlPatterns !== undefined) w.push(['defaults.skip_url_patterns', p.skipUrlPatterns]);
  if (p.boilerplateMarkers !== undefined) w.push(['defaults.boilerplate_markers', p.boilerplateMarkers]);
  if (p.publicUrl !== undefined) w.push(['server.public_url', p.publicUrl.trim()]);
  if (p.camofoxBaseUrl !== undefined) w.push(['backends.camofox.base_url', p.camofoxBaseUrl]);
  if (p.camofoxUserId !== undefined) w.push(['backends.camofox.user_id', p.camofoxUserId]);
  if (p.camofoxRequestTimeoutMs !== undefined) w.push(['backends.camofox.request_timeout_ms', p.camofoxRequestTimeoutMs]);
  if (p.firecrawlMode !== undefined) w.push(['backends.firecrawl.mode', p.firecrawlMode]);
  if (p.firecrawlBaseUrl !== undefined) w.push(['backends.firecrawl.base_url', p.firecrawlBaseUrl]);
  if (p.firecrawlRequestTimeoutMs !== undefined) w.push(['backends.firecrawl.request_timeout_ms', p.firecrawlRequestTimeoutMs]);
  if (p.plainUserAgent !== undefined) w.push(['backends.plain.user_agent', p.plainUserAgent]);
  if (p.plainRequestTimeoutMs !== undefined) w.push(['backends.plain.request_timeout_ms', p.plainRequestTimeoutMs]);
  // The reorder editor submits its rendered order even when untouched.
  if (p.llmPriority !== undefined && !isDeepStrictEqual(p.llmPriority, llmEndpointOrder(cfg).order))
    w.push(['defaults.llm.priority', p.llmPriority]);
  if (p.llmLanguage !== undefined) w.push(['defaults.llm.language', p.llmLanguage]);
  if (p.llmRequestTimeoutMs !== undefined) w.push(['defaults.llm.request_timeout_ms', p.llmRequestTimeoutMs]);
  const writes = w.filter(([key, value]) => !sameValue(configGet(key, paths), value));
  for (const [key, value] of writes) configWriteValue(key, value, paths);
  return { changed: writes.map(([key]) => key) };
}

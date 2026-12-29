/**
 * Admin dashboard — global (config.yaml) settings primitives.
 *
 * v1 surface: every NON-SECRET setting the design's "Settings & backends"
 * page edits. Secret values are never READ BACK or displayed from the admin:
 * the camofox access_key / firecrawl api_key / LLM endpoint api_key fields
 * render masked (set/not-set indicator, value never echoed) and are written
 * through the existing secret path — configSet puts the two backend keys in
 * .env (never config.yaml); an empty submission keeps the current value,
 * a non-empty one replaces it.
 *
 * All writes are single-key, list-aware (`configWriteValue`), and a submitted
 * value equal to the effective one is skipped, so a save touches exactly the
 * keys the user changed (keeping `${VAR}` references) and never rewrites unrelated
 * YAML. Validation is all-or-nothing: every field is validated before any
 * write happens, so a bad patch can never leave a half-saved config.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { configGet, configSet, configWriteValue, firecrawlEndpoint, loadConfig, loadEnvFile, resolveConfigPaths, resolveSitemapLanguages, setEnvVar, type AppConfig, type ConfigPaths } from '../config.ts';
import { validateCron } from '../cron.ts';
import { ENGINE_NAMES, isStoredEnginePriorityInvalid, validateEnginePriority, type EngineName } from '../engines.ts';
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
  /** Displayed value: the configured jitter, or the built-in default (1800) when unset. */
  scheduleJitterSeconds: number;
  websiteItemLimit: number;
  feedItemLimit: number;
  keepContentForever: boolean;
  engine: EngineName;
  enginePriority: EngineName[];
  enginePriorityInvalid: boolean;
  scrapeConcurrency: number;
  scrapeDelayLowerSec: number;
  scrapeDelayUpperSec: number;
  discoverMax: number;
  sitemapLanguages: string[];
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
  sitemapLanguages?: string[];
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
  /** Camofox access key — written to .env via configSet. Empty string keeps the current value. */
  camofoxAccessKey?: string;
  /** Firecrawl API key — written to .env via configSet. Empty string keeps the current value. */
  firecrawlApiKey?: string;
  /**
   * LLM endpoint definitions (same count and order as backends.llm). The
   * pinned admin.js serialises `llmEndpoints.<i>.<field>` dotted names into
   * a numeric-keyed object — normalizeLlmEndpoints converts that to an array.
   * Endpoint NAMES are identity (referenced by the priority lists) and are
   * not part of the patch; adding/removing/renaming stays a config.yaml edit.
   */
  llmEndpoints?: LlmEndpointPatch[] | { [index: string]: LlmEndpointPatch };
};

export interface LlmEndpointPatch {
  baseUrl?: string;
  model?: string;
  /** Empty string (or omitted) keeps the current api_key. */
  apiKey?: string;
  /** Omitted keeps the current timeout. */
  requestTimeoutMs?: number;
}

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
  return (value as string[]).map((s) => s.trim());
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

type RawLlmEntry = Record<string, unknown>;

function llmKeyTarget(raw: RawLlmEntry | undefined, name: string): { envVar: string; referenced: boolean } | { error: string } {
  const ref = typeof raw?.api_key === 'string' ? /^\$\{([^}]*)\}$/.exec(raw.api_key.trim()) : null;
  if (!ref) return { envVar: `LLM_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`, referenced: false };
  if (!/^[A-Z0-9_]+$/.test(ref[1])) return { error: `api_key references '${ref[1]}', which is not a plain UPPER_CASE .env variable name — fix it in config.yaml before setting its key` };
  return { envVar: ref[1], referenced: true };
}

function secretError(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return 'must be a string (≤ 512 chars)';
  if (CONTROL_CHARS.test(value)) return 'must not contain newlines or other control characters';
  return null;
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
export function validateGlobalPatch(patch: GlobalSettingsPatch, config: AppConfig, rawLlm: RawLlmEntry[] = []): FieldError[] {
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
    if (!Array.isArray(p.enginePriority)) {
      errors.push({ field: 'enginePriority', message: `entries must be drawn from: ${ENGINE_NAMES.join(', ')} (no duplicates, order matters)` });
    } else if (new Set(p.enginePriority).size !== p.enginePriority.length) {
      errors.push({ field: 'enginePriority', message: 'contains duplicate engines' });
    } else if (p.enginePriority.length > 0) {
      const names = validateEnginePriority(p.enginePriority);
      if (names === null || names.length !== p.enginePriority.length)
        errors.push({ field: 'enginePriority', message: `entries must be drawn from: ${ENGINE_NAMES.join(', ')} (no duplicates, order matters)` });
    }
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
  if (p.sitemapLanguages !== undefined) {
    const langs = stringList(p.sitemapLanguages, 'sitemapLanguages', errors);
    if (langs) {
      if (langs.length === 0) {
        errors.push({ field: 'sitemapLanguages', message: 'at least one language is required' });
      }
      const bad = langs.filter((l) => !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i.test(l));
      if (bad.length) {
        errors.push({
          field: 'sitemapLanguages',
          message: `invalid language code(s): ${bad.join(', ')} (use e.g. en, de, en-US)`,
        });
      }
    }
  }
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
  if (p.camofoxBaseUrl !== undefined && p.camofoxBaseUrl !== '' && !httpUrl(p.camofoxBaseUrl))
    errors.push({ field: 'camofoxBaseUrl', message: 'must be a valid http(s) URL' });
  if (p.camofoxUserId !== undefined && (typeof p.camofoxUserId !== 'string' || p.camofoxUserId.length > 200))
    errors.push({ field: 'camofoxUserId', message: 'must be a string (≤ 200 chars)' });
  if (p.camofoxRequestTimeoutMs !== undefined && !isPositiveInt(p.camofoxRequestTimeoutMs))
    errors.push({ field: 'camofoxRequestTimeoutMs', message: 'must be a positive integer (ms)' });
  if (p.firecrawlMode !== undefined && p.firecrawlMode !== 'cloud' && p.firecrawlMode !== 'selfhosted')
    errors.push({ field: 'firecrawlMode', message: 'must be "cloud" or "selfhosted"' });
  if (
    p.firecrawlBaseUrl !== undefined &&
    firecrawlEndpoint({ ...config.backends.firecrawl, base_url: p.firecrawlBaseUrl }) === null
  )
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
  if (p.camofoxAccessKey !== undefined) {
    const msg = secretError(p.camofoxAccessKey);
    if (msg) errors.push({ field: 'camofoxAccessKey', message: msg });
  }
  if (p.firecrawlApiKey !== undefined) {
    const msg = secretError(p.firecrawlApiKey);
    if (msg) errors.push({ field: 'firecrawlApiKey', message: msg });
  }
  if (p.llmEndpoints !== undefined) {
    const current = (config.backends.llm ?? []).filter((e): e is LlmEndpointConfig => !!e && typeof e.name === 'string');
    const entries = normalizeLlmEndpoints(p.llmEndpoints, current.length, errors);
    if (entries) {
      entries.forEach((e, i) => {
        if (e.baseUrl !== undefined && !httpUrl(e.baseUrl))
          errors.push({ field: `llmEndpoints.${i}.baseUrl`, message: `must be a valid http(s) URL (endpoint '${current[i].name}')` });
        if (e.model !== undefined && (e.model.trim() === '' || e.model.length > 200))
          errors.push({ field: `llmEndpoints.${i}.model`, message: `must be a non-empty model name ≤ 200 chars (endpoint '${current[i].name}')` });
        if (e.apiKey !== undefined) {
          const msg = secretError(e.apiKey);
          if (msg) errors.push({ field: `llmEndpoints.${i}.apiKey`, message: `${msg} (endpoint '${current[i].name}')` });
          else if (typeof e.apiKey === 'string' && e.apiKey.trim() !== '') {
            const target = llmKeyTarget(rawLlm[i], current[i].name);
            if ('error' in target) errors.push({ field: `llmEndpoints.${i}.apiKey`, message: `${target.error} (endpoint '${current[i].name}')` });
            else if (!target.referenced) {
              const other = current.find((o, j) => {
                if (j === i) return false;
                const t = llmKeyTarget(rawLlm[j], o.name);
                return 'envVar' in t && t.envVar === target.envVar;
              });
              if (other)
                errors.push({
                  field: `llmEndpoints.${i}.apiKey`,
                  message: `endpoint name collides with '${other.name}' in the reserved .env variable ${target.envVar} — rename one endpoint in config.yaml before setting its key`,
                });
            }
          }
        }
        if (e.requestTimeoutMs !== undefined && !isPositiveInt(e.requestTimeoutMs))
          errors.push({ field: `llmEndpoints.${i}.requestTimeoutMs`, message: `must be a positive integer (ms) (endpoint '${current[i].name}')` });
      });
    }
  }
  return errors;
}

/**
 * Accept the llmEndpoints patch value as an array of exactly the submitted
 * entries, each at its own index. The pinned admin.js builds a numeric-keyed
 * OBJECT for `llmEndpoints.<i>.<field>` dotted names (unchanged fields are
 * omitted, so indices can be sparse): unsent slots become empty patches, and
 * any index beyond the configured endpoint count is rejected.
 */
function normalizeLlmEndpoints(
  value: GlobalSettingsPatch['llmEndpoints'],
  count: number,
  errors: FieldError[],
): LlmEndpointPatch[] | null {
  const tooMany = 'removing endpoints is a config.yaml edit — the dashboard edits the existing ones';
  let arr: LlmEndpointPatch[];
  if (Array.isArray(value)) {
    arr = value;
  } else {
    const rec = value as unknown as { [index: string]: LlmEndpointPatch | undefined };
    const keys = value && typeof value === 'object' ? Object.keys(rec) : null;
    if (!keys || keys.some((k) => !/^(0|[1-9][0-9]{0,5})$/.test(k))) {
      errors.push({ field: 'llmEndpoints', message: 'must be a list of endpoint definitions' });
      return null;
    }
    if (keys.some((k) => Number(k) >= count)) {
      errors.push({ field: 'llmEndpoints', message: tooMany });
      return null;
    }
    const size = Math.max(-1, ...keys.map(Number)) + 1;
    arr = Array.from({ length: size }, (_, i) => (keys.includes(String(i)) ? (rec[String(i)] as LlmEndpointPatch) : {}));
  }
  if (arr.some((e) => !e || typeof e !== 'object')) {
    errors.push({ field: 'llmEndpoints', message: 'entries must be objects' });
    return null;
  }
  if (arr.length > count) {
    errors.push({ field: 'llmEndpoints', message: tooMany });
    return null;
  }
  return arr;
}

/** Read the effective (merged, env-expanded) config as the admin's flat view. */
export function readGlobalSettings(paths: ConfigPaths = {}): GlobalSettings {
  const cfg = loadConfig(paths);
  // set/not-set flags are TRUE when a key is resolvable: the resolved
  // config value is non-empty OR the dedicated .env variable exists. A
  // fresh install has empty literal keys in config.yaml, so the env check
  // is what makes a configSet(.env) write visible as "set" here.
  const env = loadEnvFile(resolveConfigPaths(paths).envPath);
  const rawEnginePriority: unknown = cfg.defaults.engine_priority;
  const enginePriority = Array.isArray(rawEnginePriority)
    ? [...new Set(rawEnginePriority.filter(
        (e): e is EngineName => typeof e === 'string' && (ENGINE_NAMES as readonly string[]).includes(e),
      ))]
    : [];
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
    // The GUI shows the built-in default when the setting is unset (a null
    // in config.yaml), not 0/blank: 1800 is what the scheduler would apply.
    scheduleJitterSeconds: cfg.defaults.schedule_jitter_seconds ?? 1800,
    websiteItemLimit: cfg.defaults.website_item_limit,
    feedItemLimit: cfg.defaults.feed_item_limit,
    keepContentForever: cfg.storage.keep_content_forever,
    engine: cfg.defaults.engine,
    enginePriority,
    enginePriorityInvalid: isStoredEnginePriorityInvalid(rawEnginePriority),
    scrapeConcurrency: cfg.defaults.scrape_concurrency,
    scrapeDelayLowerSec: cfg.defaults.scrape_delay.lower_sec,
    scrapeDelayUpperSec: cfg.defaults.scrape_delay.upper_sec,
    discoverMax: cfg.defaults.discover_max,
    sitemapLanguages: resolveSitemapLanguages(cfg),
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
      accessKeySet:
        cfg.backends.camofox.access_key.trim() !== '' ||
        (env.CAMOFOX_ACCESS_KEY ?? '').trim() !== '',
    },
    firecrawl: {
      mode: cfg.backends.firecrawl.mode,
      baseUrl: cfg.backends.firecrawl.base_url,
      requestTimeoutMs: cfg.backends.firecrawl.request_timeout_ms,
      apiKeySet:
        cfg.backends.firecrawl.api_key.trim() !== '' ||
        (env.FIRECRAWL_API_KEY ?? '').trim() !== '',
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

/** The on-disk (unexpanded) named `backends.llm` entries, index-aligned with the view. */
function rawLlmEndpoints(paths: ConfigPaths): Array<Record<string, unknown>> {
  const { configPath } = resolveConfigPaths(paths);
  if (!existsSync(configPath)) return [];
  const disk = YAML.parse(readFileSync(configPath, 'utf8')) as { backends?: { llm?: unknown } } | null;
  const list = disk?.backends?.llm;
  if (!Array.isArray(list)) return [];
  return list.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && typeof (e as { name?: unknown }).name === 'string');
}

function ensureEnvReference(backend: string, field: string, envVar: string, paths: ConfigPaths): void {
  const { configPath } = resolveConfigPaths(paths);
  const disk = (existsSync(configPath) ? YAML.parse(readFileSync(configPath, 'utf8')) : null) as Record<string, unknown> | null;
  const root = disk && typeof disk === 'object' ? disk : {};
  const backends = (root.backends && typeof root.backends === 'object' ? root.backends : (root.backends = {})) as Record<string, unknown>;
  const section = (backends[backend] && typeof backends[backend] === 'object' ? backends[backend] : (backends[backend] = {})) as Record<string, unknown>;
  const reference = `\${${envVar}}`;
  if (section[field] === reference) return;
  section[field] = reference;
  writeFileSync(configPath, YAML.stringify(root), 'utf8');
}

export interface ApplyGlobalResult {
  /**
   * Setting paths written by this save (in write order). Non-secret keys go
   * to config.yaml; the camofox/firecrawl keys go to .env via configSet.
   */
  changed: string[];
}

function sameValue(current: unknown, next: unknown): boolean {
  return typeof next === 'object' ? isDeepStrictEqual(current, next) : String(current ?? '') === String(next);
}

/**
 * Validate a patch (all-or-nothing) and write each changed key.
 * Throws with the full error list on invalid input — nothing is written.
 * config.yaml writes refuse secret paths (configWriteValue) as defense in
 * depth; the two editable secret keys go exclusively through configSet (.env).
 */
export function applyGlobalSettings(
  patch: GlobalSettingsPatch,
  paths: ConfigPaths = {},
): ApplyGlobalResult {
  const cfg = loadConfig(paths);
  const errors = validateGlobalPatch(patch, cfg, rawLlmEndpoints(paths));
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
  if (p.enginePriority !== undefined && !(isStoredEnginePriorityInvalid(cfg.defaults.engine_priority) && p.enginePriority.length === 0))
    w.push(['defaults.engine_priority', p.enginePriority]);
  if (p.scrapeConcurrency !== undefined) w.push(['defaults.scrape_concurrency', p.scrapeConcurrency]);
  if (p.scrapeDelayLowerSec !== undefined) w.push(['defaults.scrape_delay.lower_sec', p.scrapeDelayLowerSec]);
  if (p.scrapeDelayUpperSec !== undefined) w.push(['defaults.scrape_delay.upper_sec', p.scrapeDelayUpperSec]);
  if (p.discoverMax !== undefined) w.push(['defaults.discover_max', p.discoverMax]);
  if (p.sitemapLanguages !== undefined) {
    const normalized: string[] = [];
    for (const raw of p.sitemapLanguages) {
      const code = raw.trim().toLowerCase();
      if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(code)) continue;
      if (!normalized.includes(code)) normalized.push(code);
    }
    w.push(['defaults.sitemap_languages', normalized]);
  }
  if (p.follow !== undefined) w.push(['defaults.follow', p.follow]);
  if (p.followDepth !== undefined) w.push(['defaults.follow_depth', p.followDepth]);
  if (p.followUntil404 !== undefined) w.push(['defaults.follow_until_404', p.followUntil404]);
  if (p.waitMs !== undefined) w.push(['defaults.wait_ms', p.waitMs]);
  if (p.ignoreImages !== undefined) w.push(['defaults.ignore_images', p.ignoreImages]);
  if (p.storeRaw !== undefined) w.push(['defaults.store_raw', p.storeRaw]);
  if (p.urlBlacklist !== undefined) w.push(['defaults.url_blacklist', p.urlBlacklist.map((s) => s.trim())]);
  if (p.skipUrlPatterns !== undefined) w.push(['defaults.skip_url_patterns', p.skipUrlPatterns.map((s) => s.trim())]);
  if (p.boilerplateMarkers !== undefined)
    w.push(['defaults.boilerplate_markers', p.boilerplateMarkers.map((s) => s.trim())]);
  if (p.publicUrl !== undefined) w.push(['server.public_url', p.publicUrl.trim()]);
  if (p.camofoxBaseUrl !== undefined) w.push(['backends.camofox.base_url', p.camofoxBaseUrl]);
  if (p.camofoxUserId !== undefined) w.push(['backends.camofox.user_id', p.camofoxUserId]);
  if (p.camofoxRequestTimeoutMs !== undefined) w.push(['backends.camofox.request_timeout_ms', p.camofoxRequestTimeoutMs]);
  if (p.firecrawlMode !== undefined) w.push(['backends.firecrawl.mode', p.firecrawlMode]);
  if (p.firecrawlBaseUrl !== undefined) w.push(['backends.firecrawl.base_url', p.firecrawlBaseUrl]);
  if (p.firecrawlRequestTimeoutMs !== undefined) w.push(['backends.firecrawl.request_timeout_ms', p.firecrawlRequestTimeoutMs]);
  if (p.plainUserAgent !== undefined) w.push(['backends.plain.user_agent', p.plainUserAgent]);
  if (p.plainRequestTimeoutMs !== undefined) w.push(['backends.plain.request_timeout_ms', p.plainRequestTimeoutMs]);
  // The reorder editor submits its rendered order even when untouched; a
  // changed order writes exactly the submitted configured endpoints.
  if (p.llmPriority !== undefined && !isDeepStrictEqual(p.llmPriority, llmEndpointOrder(cfg).order))
    w.push(['defaults.llm.priority', p.llmPriority]);
  if (p.llmLanguage !== undefined) w.push(['defaults.llm.language', p.llmLanguage]);
  if (p.llmRequestTimeoutMs !== undefined) w.push(['defaults.llm.request_timeout_ms', p.llmRequestTimeoutMs]);
  // LLM endpoint definitions: merge each submitted field over the RAW
  // on-disk entry (never the env-expanded one, so `${VAR}` references and
  // untouched fields stay byte-identical). Names are identity. A typed API
  // key goes to .env — into the variable the entry's api_key already
  // references, else LLM_<NAME>_API_KEY — and config.yaml keeps the reference,
  // never the typed value.
  const envWrites: Array<[string, string, string]> = [];
  if (p.llmEndpoints !== undefined) {
    const expanded = (cfg.backends.llm ?? []).filter((e): e is LlmEndpointConfig => !!e && typeof e.name === 'string');
    const entries = normalizeLlmEndpoints(p.llmEndpoints, expanded.length, [])!;
    const current = rawLlmEndpoints(paths);
    const merged = current.map((e, i) => {
      const sub = entries[i];
      if (!sub) return e;
      const next: Record<string, unknown> = { ...e };
      if (sub.baseUrl !== undefined && sub.baseUrl !== expanded[i].base_url) next.base_url = sub.baseUrl;
      if (sub.model !== undefined && sub.model !== expanded[i].model) next.model = sub.model;
      if (sub.requestTimeoutMs !== undefined && sub.requestTimeoutMs !== expanded[i].request_timeout_ms)
        next.request_timeout_ms = sub.requestTimeoutMs;
      if (sub.apiKey !== undefined && sub.apiKey.trim() !== '') {
        const target = llmKeyTarget(e, expanded[i].name) as { envVar: string; referenced: boolean };
        if (!target.referenced) next.api_key = `\${${target.envVar}}`;
        envWrites.push([`backends.llm.${i}.api_key`, target.envVar, sub.apiKey.trim()]);
      }
      return next;
    });
    if (!isDeepStrictEqual(merged, current)) w.push(['backends.llm', merged]);
  }
  const writes = w.filter(([key, value]) => !sameValue(configGet(key, paths), value));
  // Secrets go to .env FIRST: a config.yaml `${VAR}` reference must never
  // point at a variable whose write failed. Values are never logged.
  const changed: string[] = writes.map(([key]) => key);
  const envChanged: string[] = [];
  for (const [key, envVar, value] of envWrites) {
    setEnvVar(envVar, value, paths);
    envChanged.push(key);
  }
  const referenceWrites: Array<['camofox' | 'firecrawl', string, string]> = [];
  if (p.camofoxAccessKey !== undefined && p.camofoxAccessKey.trim() !== '') {
    const envVar = configSet('backends.camofox.access_key', p.camofoxAccessKey, paths)!;
    referenceWrites.push(['camofox', 'access_key', envVar]);
    envChanged.push('backends.camofox.access_key');
  }
  if (p.firecrawlApiKey !== undefined && p.firecrawlApiKey.trim() !== '') {
    const envVar = configSet('backends.firecrawl.api_key', p.firecrawlApiKey, paths)!;
    referenceWrites.push(['firecrawl', 'api_key', envVar]);
    envChanged.push('backends.firecrawl.api_key');
  }
  for (const [backend, field, envVar] of referenceWrites) ensureEnvReference(backend, field, envVar, paths);
  for (const [key, value] of writes) configWriteValue(key, value, paths);
  changed.push(...envChanged);
  return { changed };
}

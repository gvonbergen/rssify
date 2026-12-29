import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import YAML from 'yaml';
import { ROOT } from './logger.ts';
import type { LlmEndpointConfig } from './llm.ts';

export const CONFIG_PATH = join(ROOT, 'config.yaml');
export const ENV_PATH = join(ROOT, '.env');

export interface BackendCamofoxConfig {
  /** Explicit HTTP(S) endpoint; empty disables Camofox. */
  base_url: string;
  access_key: string;
  user_id: string;
  request_timeout_ms: number;
}
export interface BackendFirecrawlConfig {
  mode: 'cloud' | 'selfhosted';
  base_url: string;
  api_key: string;
  request_timeout_ms: number;
}
export interface BackendPlainConfig {
  request_timeout_ms: number;
  user_agent: string;
}
export interface AppConfig {
  server: { host: string; port: number; domain?: string; public_url?: string };
  backends: {
    camofox: BackendCamofoxConfig;
    firecrawl: BackendFirecrawlConfig;
    plain: BackendPlainConfig;
    /**
     * Named LLM endpoints (OpenAI-compatible /chat/completions) — a local
     * vLLM instance and/or OpenRouter — used by the youtube-channel source
     * type to summarize video transcripts. `[]` (the default) means no LLM:
     * youtube channels then fall back to the video's own description. The
     * ORDER in which a site's requests are sent is `defaults.llm.priority`
     * (per-feed override: the site's config_json `llm.priority`); an
     * endpoint's api_key belongs in .env, never in config.yaml.
     */
    llm: LlmEndpointConfig[];
  };
  defaults: {
    schedule: string;
    engine: 'camofox' | 'firecrawl' | 'plain';
    /** Ordered fetch-engine priority (the "fetch cascade"). Destination
     * article pages are fetched through the first engine; on fetch failure,
     * bot gate, or an empty/near-empty cleaned extraction the next engine in
     * the list advances. Plain fetch is tried first by default; camofox and
     * firecrawl are fallbacks (camofox is skipped unless its base_url is an
     * explicit HTTP(S) URL, and firecrawl is skipped unless an API key or an
     * explicit non-default endpoint is configured). An empty list disables the
     * cascade and restores exact single-engine behavior via `engine`. Per-site
     * override: config_json `extract.enginePriority`. */
    engine_priority: Array<'camofox' | 'firecrawl' | 'plain'>;
    /** Source-URL blacklist (host patterns): candidates whose URL — or
     *  canonical URL after a redirect — matches an entry are skipped BEFORE
     *  any fetch (no engine credits spent) and never persisted. An entry is
     *  a hostname ("youtube.com" — matches the host and every subdomain,
     *  e.g. www./m./music.) optionally with a path prefix
     *  ("youtube.com/shorts") to narrow the match to that path. YouTube
     *  (youtube.com + youtu.be) is excluded from ingestion by default.
     *  Per-site override: config_json `extract.urlBlacklist` REPLACES this
     *  list for the site (an empty array disables blacklisting there). */
    url_blacklist: string[];
    /** Narrow non-article URL-pattern filter: wildcard patterns ("*" = any
     *  run of characters) matched against `<host><pathname>` — for feed
     *  sources that periodically link non-article destinations (fund quote
     *  pages, chart widgets, report landing pages) without banning the
     *  whole host. Empty by default. Per-site override: config_json
     *  `extract.skipUrlPatterns` REPLACES this list. */
    skip_url_patterns: string[];
    /**
     * LLM settings for the youtube-channel summarization (src/llm.ts):
     * `priority` is the ORDER of `backends.llm` names — local vLLM first,
     * OpenRouter as failover by default; `language` is the summary language
     * ('auto' = follow the video's spoken/default audio language, or an explicit code
     * like 'en'/'de'); `request_timeout_ms` is the default LLM request
     * timeout (a per-endpoint request_timeout_ms wins). Per-feed override in
     * the site's config_json: `"llm": { "priority": [...], "language": "de" }`.
     */
    llm: {
      priority: string[];
      language: string;
      request_timeout_ms: number;
    };
    /** Recurring boilerplate block markers trimmed from cleaned article HTML
     *  (consent banners, "Preferred Sources" widgets, "Advt" ad labels, app
     *  promos, © footer plates, related-content tails). Blocks whose own text
     *  is short (< 600 chars) and matches a marker are removed by the
     *  cleaning pass — long article text is never touched. Per-site override:
     *  config_json `extract.boilerplateMarkers` REPLACES this list (an empty
     *  array disables trimming for that site). */
    boilerplate_markers: string[];
    /** Maximum articles shown per feed on the HTML index by default. */
    website_item_limit: number;
    feed_item_limit: number;
    scrape_concurrency: number;
    /** Random delay band (seconds) between requests to a site; 0 = no delay.
     *  Per-site override lives in the site's config_json `scrape_delay`. */
    scrape_delay: { lower_sec: number; upper_sec: number };
    /** Max candidate articles collected per discovery run; per-site override
     *  lives in the site's config_json `extract.max`. */
    discover_max: number;
    /** Languages preferred when auto-selecting NEW verified, dated article
     *  sitemap sources at add time. Saved per-feed selections are never
     *  rewritten when this changes. */
    sitemap_languages: string[];
    /** Follow category-scoped pagination/listing pages during discovery
     *  (global switch; per-site override: config_json `extract.follow`). */
    follow: boolean;
    /** How many follow pages to fetch beyond the index page (global default;
     *  per-site override: config_json `extract.followDepth`). Total page
     *  fetches per discovery = 1 (index) + follow_depth. */
    follow_depth: number;
    /** Follow pagination until a page returns HTTP 404 (the real end of the
     *  chain) instead of a fixed follow_depth. Global switch; per-site
     *  override: config_json `extract.followUntil404`. */
    follow_until_404: boolean;
    /** Extra render wait (ms) after the page loads before the engine grabs
     *  the HTML, for JS sites whose article bodies lazy-load (A default of 0
     *  keeps current behavior for everyone else). Per-site override:
     *  config_json `extract.waitMs`. */
    wait_ms: number;
    /** Strip pictures from served article content (text-only feeds). Global
     *  switch; per-site override lives in the site's config_json
     *  `ignore_images`. */
    ignore_images: boolean;
    /** Per-site random jitter (seconds) added to each scheduled run so sites
     *  don't all fire at the same cron minute; 0 disables. */
    schedule_jitter_seconds: number;
    /** Keep the raw fetched HTML beside the cleaned article
     *  (data/<site>/<hash>.raw.html) so later reprocessing (new cleaning
     *  rules, date fixes) can re-run locally without re-scraping the site.
     *  Global switch; per-site override: config_json `extract.storeRaw`. */
    store_raw: boolean;
  };
  storage: {
    data_dir: string;
    db_path: string;
    keep_content_forever: boolean;
  };
}

export const DEFAULT_CONFIG: AppConfig = {
  server: { host: '127.0.0.1', port: 3000 },
  backends: {
    camofox: {
      base_url: '',
      access_key: '',
      user_id: 'rssify',
      request_timeout_ms: 60000,
    },
    firecrawl: {
      mode: 'cloud',
      base_url: 'https://api.firecrawl.dev',
      api_key: '',
      request_timeout_ms: 60000,
    },
    plain: {
      request_timeout_ms: 60000,
      user_agent: '',
    },
    llm: [],
  },
  defaults: {
    schedule: '0 */6 * * *',
    engine: 'firecrawl',
    engine_priority: ['plain', 'camofox', 'firecrawl'],
    url_blacklist: ['youtube.com', 'youtu.be'],
    skip_url_patterns: [],
    llm: {
      priority: ['vllm', 'openrouter'],
      language: 'auto',
      request_timeout_ms: 120000,
    },
    boilerplate_markers: [
      'add to google preferred sources',
      'appears first in google search top stories',
      'we use cookies',
      'i agree to the updated privacy policy',
      'manage cookie preferences',
      'manage preferences',
      'advt',
      'download our app',
      'get the app',
      'install our app',
      'you may also like',
      'all rights reserved',
    ],
    website_item_limit: 10,
    feed_item_limit: 10,
    scrape_concurrency: 2,
    scrape_delay: { lower_sec: 2, upper_sec: 5 },
    discover_max: 100,
    sitemap_languages: ['en', 'de'],
    follow: true,
    follow_depth: 3,
    follow_until_404: false,
    wait_ms: 0,
    ignore_images: false,
    store_raw: true,
    schedule_jitter_seconds: 1800,
  },
  storage: {
    data_dir: './data',
    db_path: './data/state.sqlite',
    keep_content_forever: true,
  },
};

/** Canonical Camofox base URL: HTTP(S), optional path prefix, no credentials/query/fragment. */
export function camofoxBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  const basePath = url.pathname.replace(/\/+$/, '');
  return url.origin + basePath;
}

/** A URL, not an access key or engine preference, enables Camofox. */
export function camofoxConfigured(config: BackendCamofoxConfig): boolean {
  return camofoxBaseUrl(config.base_url) !== null;
}

export function hasFirecrawlApiKey(config: BackendFirecrawlConfig): boolean {
  return typeof config.api_key === 'string' && config.api_key.trim() !== '';
}

export function firecrawlEndpoint(config: BackendFirecrawlConfig): string | null {
  if (typeof config.base_url !== 'string') return null;
  let url: URL;
  try {
    url = new URL(config.base_url.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname = `${basePath}/v2/scrape`;
  return url.toString();
}

export function firecrawlConfigured(config: BackendFirecrawlConfig): boolean {
  const endpoint = firecrawlEndpoint(config);
  if (!endpoint) return false;
  if (hasFirecrawlApiKey(config)) return true;
  return new URL(endpoint).origin !== 'https://api.firecrawl.dev';
}

/** Effective sitemap recommendation languages, defensively normalized. */
export function resolveSitemapLanguages(config: AppConfig): string[] {
  const raw = config.defaults?.sitemap_languages;
  if (!Array.isArray(raw)) return ['en', 'de'];
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const code = value.trim().toLowerCase();
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(code)) continue;
    if (!out.includes(code)) out.push(code);
  }
  return out.length ? out : ['en', 'de'];
}

/** File locations may be overridden by tests or embedding applications. */
export interface ConfigPaths {
  configPath?: string;
  envPath?: string;
}

/**
 * Resolve config file locations: explicit paths win, then the process-level
 * RSSIFY_CONFIG_PATH / RSSIFY_ENV_PATH overrides, then the repo defaults.
 * The env override keeps tests and child CLI runs off the developer's root
 * config.yaml.
 */
export function resolveConfigPaths(paths: ConfigPaths): Required<ConfigPaths> {
  const envConfig = process.env.RSSIFY_CONFIG_PATH?.trim();
  const envEnv = process.env.RSSIFY_ENV_PATH?.trim();
  return {
    configPath: paths.configPath ?? (envConfig ? envConfig : CONFIG_PATH),
    envPath: paths.envPath ?? (envEnv ? envEnv : ENV_PATH),
  };
}

/** Minimal .env parser → map. */
export function loadEnvFile(path = ENV_PATH): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export const ADMIN_PASSWORD_ENV = 'ADMIN_PASSWORD';
export const ADMIN_PASSWORD_MANAGED_MESSAGE =
  'The admin password is managed by the process environment (ADMIN_PASSWORD). Change it there and redeploy or recreate the container with the updated environment.';

export function isAdminPasswordEnvironmentManaged(): boolean {
  return process.env[ADMIN_PASSWORD_ENV] !== undefined;
}

/** Resolve startup-only bind settings without modifying the loaded config. */
export function resolveServeBind(
  server: AppConfig['server'],
  flags: { host?: string; port?: string },
): { host: string; port: number } {
  const env = loadEnvFile(resolveConfigPaths({}).envPath);
  function select(key: 'host' | 'port', variable: 'RSSIFY_HOST' | 'RSSIFY_PORT') {
    if (flags[key] !== undefined) return { value: flags[key], source: `--${key}`, validate: false };
    if (process.env[variable] !== undefined) return { value: process.env[variable], source: `process environment ${variable}`, validate: true };
    if (env[variable] !== undefined) return { value: env[variable], source: `.env ${variable}`, validate: true };
    return { value: server[key], source: `server.${key}`, validate: false };
  }

  const selectedHost = select('host', 'RSSIFY_HOST');
  let host: string;
  if (selectedHost.validate) {
    host = typeof selectedHost.value === 'string' ? selectedHost.value.trim() : '';
    if (!isIP(host) && !/^[a-z\d_](?:[a-z\d_.-]*[a-z\d_])?\.?$/i.test(host)) {
      throw new Error(`${selectedHost.source} must be a hostname or IP address`);
    }
  } else {
    host = String(selectedHost.value ?? '');
  }
  const selectedPort = select('port', 'RSSIFY_PORT');
  let port: number;
  if (selectedPort.validate) {
    const rawPort = String(selectedPort.value).trim();
    port = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) {
      throw new Error(`${selectedPort.source} must be an integer from 1 to 65535`);
    }
  } else {
    port = Number(selectedPort.value);
  }
  return { host, port };
}

/** Expand `${VAR}` references in a string against the env map + process.env. */
function expand(value: string, env: Record<string, string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = env[name] ?? process.env[name] ?? '';
    return v;
  });
}

function walk(obj: unknown, env: Record<string, string>): unknown {
  if (typeof obj === 'string') return expand(obj, env);
  if (Array.isArray(obj)) return obj.map((x) => walk(x, env));
  if (obj && typeof obj === 'object') {
    const o = obj as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o)) out[k] = walk(o[k], env);
    return out;
  }
  return obj;
}

/** Deep-merge defaults with config.yaml, expanding ${VAR}. */
export function loadConfig(paths: ConfigPaths = {}): AppConfig {
  const resolved = resolveConfigPaths(paths);
  const env = { ...loadEnvFile(resolved.envPath) };
  let disk: unknown = {};
  if (existsSync(resolved.configPath)) {
    disk = YAML.parse(readFileSync(resolved.configPath, 'utf8')) ?? {};
  }
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG) as unknown, disk);
  preserveExplicitNullConfig(merged, disk);
  const config = walk(merged, env) as AppConfig;
  const diskDefaults =
    disk && typeof disk === 'object' && !Array.isArray(disk)
      ? (disk as { defaults?: unknown }).defaults
      : undefined;
  const hasDiskEngine =
    !!diskDefaults &&
    typeof diskDefaults === 'object' &&
    !Array.isArray(diskDefaults) &&
    Object.prototype.hasOwnProperty.call(diskDefaults, 'engine');
  // Keep explicit selections and the legacy default for configured Firecrawl.
  // With no selection or usable Firecrawl backend, match fresh config files.
  if (!hasDiskEngine && config.defaults.engine === 'firecrawl' && !firecrawlConfigured(config.backends.firecrawl)) {
    config.defaults.engine = 'plain';
  }
  return config;
}

/** Ensure config.yaml + .env exist with defaults on first run. */
export function ensureConfig(paths: ConfigPaths = {}): void {
  const resolved = resolveConfigPaths(paths);
  mkdirSync(dirname(resolved.configPath), { recursive: true });
  if (!existsSync(resolved.configPath)) {
    const generated = structuredClone(DEFAULT_CONFIG);
    generated.defaults.engine = 'plain';
    writeFileSync(resolved.configPath, YAML.stringify(generated), 'utf8');
  }
  mkdirSync(dirname(resolved.envPath), { recursive: true });
  if (!existsSync(resolved.envPath)) {
    writeFileSync(
      resolved.envPath,
      '# RSSify secrets — never commit this file.\nCAMOFOX_ACCESS_KEY=\nFIRECRAWL_API_KEY=\n',
      'utf8',
    );
  }
}

/**
 * Resolve the effective boilerplate-marker list for a site: per-site
 * config_json `extract.boilerplateMarkers` (string array) REPLACES the global
 * `defaults.boilerplate_markers`; anything that is not a string array falls
 * back to the global list. An empty per-site array disables trimming.
 */
export function resolveBoilerplateMarkers(
  config: AppConfig,
  siteConfig: Record<string, unknown> | undefined,
): string[] {
  const ext = (siteConfig?.['extract'] ?? {}) as Record<string, unknown>;
  const perSite = ext['boilerplateMarkers'] ?? ext['boilerplate_markers'];
  if (Array.isArray(perSite)) return perSite.map(String).filter((s) => s.trim() !== '');
  const global = config.defaults.boilerplate_markers;
  return Array.isArray(global) ? global : [];
}

function preserveExplicitNullConfig(merged: unknown, disk: unknown): void {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(merged) || !isObj(disk)) return;
  const diskDefaults = disk['defaults'];
  if (isObj(diskDefaults) && Object.prototype.hasOwnProperty.call(diskDefaults, 'engine_priority') && diskDefaults['engine_priority'] === null) {
    const mergedDefaults = merged['defaults'];
    if (isObj(mergedDefaults)) mergedDefaults['engine_priority'] = null;
  }
  if (isObj(diskDefaults) && Object.prototype.hasOwnProperty.call(diskDefaults, 'engine') && diskDefaults['engine'] === null) {
    const mergedDefaults = merged['defaults'];
    if (isObj(mergedDefaults)) mergedDefaults['engine'] = null;
  }
  const diskBackends = disk['backends'];
  const diskFirecrawl = isObj(diskBackends) ? diskBackends['firecrawl'] : undefined;
  if (isObj(diskFirecrawl) && Object.prototype.hasOwnProperty.call(diskFirecrawl, 'base_url') && diskFirecrawl['base_url'] === null) {
    const mergedBackends = merged['backends'];
    const mergedFirecrawl = isObj(mergedBackends) ? mergedBackends['firecrawl'] : undefined;
    if (isObj(mergedFirecrawl)) mergedFirecrawl['base_url'] = null;
  }
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined || override === null) return base;
  if (Array.isArray(base) && Array.isArray(override)) return override;
  if (
    base &&
    typeof base === 'object' &&
    override &&
    typeof override === 'object' &&
    !Array.isArray(base) &&
    !Array.isArray(override)
  ) {
    const b = base as Record<string, unknown>;
    const o = override as Record<string, unknown>;
    const out: Record<string, unknown> = { ...b };
    for (const k of Object.keys(o)) out[k] = deepMerge(b[k], o[k]);
    return out;
  }
  return override;
}

/** Get a dotted path value from the on-disk (merged, expanded) config. */
export function configGet(path: string, paths: ConfigPaths = {}): unknown {
  const cfg = loadConfig(paths) as unknown as Record<string, unknown>;
  const parts = path.split('.');
  let cur: unknown = cfg;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else return undefined;
  }
  return cur;
}

/**
 * Set a dotted-path config key on-disk. Keys ending in `.api_key` (or
 * containing `KEY`), plus `admin.password`, are treated as secrets and
 * written to `.env` instead of config.yaml. Returns the key name written to
 * .env if it was a secret. `paths` exists so callers can safely target an
 * isolated config directory.
 */
export function configSet(path: string, value: string, paths: ConfigPaths = {}): string | null {
  const resolved = resolveConfigPaths(paths);
  const configPath = resolved.configPath;
  const envPath = resolved.envPath;
  // Secrets → .env
  if (/\.(api_key|access_key)$/.test(path) || /KEY/.test(path) || path === 'admin.password') {
    const secretKeys: Record<string, string> = {
      'backends.firecrawl.api_key': 'FIRECRAWL_API_KEY',
      'backends.camofox.access_key': 'CAMOFOX_ACCESS_KEY',
      // Admin dashboard password (/admin login). Note: the generic /KEY/-
      //style secret test below does NOT match this path — it is matched
      //explicitly by name here, and configWriteValue refuses it as a secret.
      'admin.password': ADMIN_PASSWORD_ENV,
    };
    const envName = secretKeys[path];
    if (!envName) throw new Error(`No known secret env var for path '${path}'`);
    setEnvVar(envName, value, paths);
    return envName;
  }
  // Non-secret → config.yaml
  mkdirSync(dirname(configPath), { recursive: true });
  let disk: Record<string, unknown> = {};
  if (existsSync(configPath)) disk = YAML.parse(readFileSync(configPath, 'utf8')) ?? {};
  const parts = path.split('.');
  const coerced = coerce(value);
  let cur = disk;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = coerced;
  writeFileSync(configPath, YAML.stringify(disk), 'utf8');
  return null;
}

/**
 * Write a typed value (number, boolean, array, nested object) to a dotted
 * config.yaml path on disk, writing it verbatim. Unlike `configSet` (which
 * coerces CLI strings, so arrays arrive as one quoted string), this is the
 * list-aware writer the admin settings backend uses for list-valued keys
 * (engine_priority, url_blacklist, boilerplate_markers, …). Secret paths are
 * refused: secrets belong in .env via configSet.
 */
export function configWriteValue(path: string, value: unknown, paths: ConfigPaths = {}): void {
  if (
    /(^|\.)api_key$/.test(path) ||
    /(^|\.)access_key$/.test(path) ||
    /KEY/.test(path) ||
    path === 'admin.password'
  ) {
    throw new Error(`Refusing to write secret '${path}' — secrets belong in .env (configSet)`);
  }
  const resolved = resolveConfigPaths(paths);
  const configPath = resolved.configPath;
  mkdirSync(dirname(configPath), { recursive: true });
  let disk: Record<string, unknown> = {};
  if (existsSync(configPath)) disk = YAML.parse(readFileSync(configPath, 'utf8')) ?? {};
  const parts = path.split('.');
  let cur = disk;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (typeof cur[k] !== 'object' || cur[k] === null || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
  writeFileSync(configPath, YAML.stringify(disk), 'utf8');
}

/**
 * Set one variable in .env (created if missing), leaving the others as they
 * are. Refuses ADMIN_PASSWORD while the process environment defines it.
 */
export function setEnvVar(name: string, value: string, paths: ConfigPaths = {}): void {
  if (name === ADMIN_PASSWORD_ENV && isAdminPasswordEnvironmentManaged()) {
    throw new Error(ADMIN_PASSWORD_MANAGED_MESSAGE);
  }
  const envPath = resolveConfigPaths(paths).envPath;
  const env = loadEnvFile(envPath);
  env[name] = value;
  writeEnvFile(env, envPath);
}

function writeEnvFile(env: Record<string, string>, path = ENV_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  const lines = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  writeFileSync(path, lines.join('\n') + '\n', 'utf8');
}

function coerce(s: string): unknown {
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s !== '' && !Number.isNaN(Number(s))) return Number(s);
  return s;
}

/**
 * The scraper-module contract shared between the app and the site modules
 * (loaded from `sites/<site>.ts`). Scraper modules may `import type` these
 * interfaces, plus pure helpers from `../src/util.ts`. They must NEVER import
 * the backend adapters — all network access goes through the injected
 * `backends` object.
 *
 * Modules must be type-strippable TS (erasable syntax only) with explicit
 * `.ts` extensions on relative imports.
 */

import type { LlmEndpointConfig, LlmFetch } from './llm.ts';

/** Type of a structured-logger like pino. */
export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  child?(bindings: Record<string, unknown>): Logger;
}

/** A registered section of a site — the ONLY area of the domain scraped. */
export interface SectionRef {
  section: string;
  indexUrl: string;
}

/** A candidate article URL discovered from an index page. */
export interface DiscoveredItem {
  url: string;
  hintTitle?: string;
  hintDate?: string;
  /** Valid source-selected publication date, not an ordinary listing hint. */
  publishedAtOverride?: string;
  sitemapPriorEmittedAt?: number;
  /**
   * Module-owned payload passed through from discover() to parse() (the app
   * never interprets it). Feed-based sources (e.g. youtube-channel) use it to
   * carry feed-entry fields — description, thumbnail — that the destination
   * page alone does not provide.
   */
  payload?: unknown;
}

/**
 * The result of parsing one article. Generic article engines return raw page
 * HTML, which the app cleans with @mozilla/readability. Metadata is filled centrally by the app;
 * set a field here only to override the site's structured data when it is wrong.
 */
export interface Article {
  url: string;
  title: string;
  html: string;
  /**
   * Set `true` when `html` is already cleaned main content. Leave unset/false
   * for raw page HTML, which the app cleans with @mozilla/readability.
   */
  cleaned?: boolean;
  /** Pre-cleaned module path: pass through scrape/module metadata here. */
  metadata?: Record<string, unknown>;
  publishedAt?: string; // ISO 8601 if discoverable
  /** Set by generic parse when publishedAt was derived from page metadata/hint. */
  publishedAtDerived?: boolean;
  author?: string;
  bylineImage?: string;
  /**
   * Set when parse() decided NOT to index this candidate right now, instead of
   * throwing (a transient condition the module retries on a later run — e.g. a
   * YouTube video that is not playable or whose transcript is still pending).
   * The value is a short machine-readable reason logged with the skip; the run
   * counts it as a deliberate skip, never as an error or a new item. The module
   * owns the retry bookkeeping (it can re-discover the candidate later).
   * `html` may be empty when set.
   */
  skip?: string;
}

/** A sitemap URL discovered at add time or from a selected index. */
export type SitemapSourceState = 'verified' | 'unverified' | 'failed' | 'empty' | 'throttled';
export type SitemapSourceKind = 'index' | 'urlset' | 'unknown';
export type SitemapContentKind = 'article' | 'static' | 'video' | 'unknown';
export type SitemapSelectionSource = 'auto' | 'user';

/**
 * Per-feed sitemap inventory row. `selected` is the ONLY runtime approval:
 * discovery scrapes selected sources and never silently substitutes an
 * unselected one. `selectionSource` distinguishes an automatic recommendation
 * from an explicit operator choice, so re-discovery never re-selects a source
 * the operator cleared.
 */
export interface SitemapSourceRecord {
  url: string;
  origin: 'advertised' | 'conventional' | 'index' | 'last-good' | 'manual';
  parentUrl?: string;
  state: SitemapSourceState;
  kind: SitemapSourceKind;
  /** Detected language codes (e.g. ['en'], ['de'], ['fr']); [] = no signal. */
  languages: string[];
  content: SitemapContentKind;
  selected: boolean;
  selectionSource: SitemapSelectionSource;
  entryCount: number;
  sampleCount: number;
  lastVerifiedAt: number | null;
  /** Child lastmod advertised by a parent index — a scheduling hint only. */
  lastmod?: string;
  note?: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

/** Per-sitemap conditional-request validators + bounded scan schedule. */
export interface SitemapScanRecord {
  url: string;
  etag?: string;
  lastModified?: string;
  contentHash?: string;
  lastScanAt: number;
  nextScanAt: number;
  lastStatus: 'ok' | 'absent' | 'unavailable' | 'throttled' | 'not-modified';
  entryCount: number;
  unchangedCount: number;
}

/** One cached `<url>` (or child `<sitemap>`) entry of a sitemap source. */
export interface SitemapEntryRecord {
  url: string;
  lastmod?: string;
  position: number;
  /** Last time this entry was handed to the scrape pipeline (rotation). */
  lastEmittedAt?: number;
}

export interface SitemapDoc {
  kind: 'urlset' | 'index';
  /** `<url>` entries of a urlset, or `<sitemap>` entries of an index. */
  entries: SitemapEntry[];
  /** True when the document had more accepted entries than the entry cap. */
  truncated?: boolean;
}

export interface SitemapEntry {
  /** `<loc>` text, resolved to an absolute URL by the caller's filters. */
  url: string;
  /** `<lastmod>` text, verbatim (validated before use as a date hint). */
  lastmod?: string;
}

/** One raw sitemap probe, shared between add-time discovery and inventory. */
export interface SitemapProbeRecord {
  url: string;
  status: 'ok' | 'absent' | 'unavailable' | 'throttled';
  xml?: string;
  doc?: SitemapDoc;
  reason?: string;
  retryAfterMs?: number;
  fetchedAt: number;
}

/**
 * Per-site sitemap persistence. Runtime contexts always provide one; the
 * `runtime` mode scrapes SELECTED sources only. `setup` is the add-time
 * inventory mode: it may probe candidates to classify them, but never changes
 * an existing selection.
 */
export interface SitemapStore {
  readonly mode: 'runtime' | 'setup';
  listSources(): Promise<SitemapSourceRecord[]>;
  upsertSources(records: SitemapSourceRecord[]): Promise<void>;
  getScan(url: string): Promise<SitemapScanRecord | null>;
  setScan(url: string, scan: SitemapScanRecord): Promise<void>;
  getEntries(url: string): Promise<SitemapEntryRecord[]>;
  replaceEntries(url: string, entries: SitemapEntryRecord[]): Promise<void>;
  markEmitted?(sourceUrl: string, urls: string[], at: number): Promise<void>;
  clearEmitted?(urls: string[]): Promise<void>;
}

/** Per-site key/value persistence scoped to the module's own site. */
export interface ScraperKV {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
}

/** Per-host sitemap throttle backoff (HTTP 429 cooldown). App-wired over the
 *  `sitemap_backoff` table so a host that answered 429 stays backed off
 *  across runs — and across sites that share the host. Optional on
 *  ScraperContext: contexts without it (dry runs, tests) simply never
 *  consult or persist a cooldown. */
export interface SitemapBackoffStore {
  /** Cooldown expiry for a host (epoch ms); 0 when none is stored. */
  notBefore(host: string): Promise<number>;
  /** Start/extend a cooldown for a host until an epoch-ms timestamp. */
  setNotBefore(host: string, notBeforeMs: number): Promise<void>;
}

/** Context injected into discover/parse: logger + the site's config inputs. */
export interface ScraperContext {
  logger: Logger;
  /** The per-site configurable inputs registered at add time (opaque to the app). */
  config: Record<string, unknown>;
  kv: ScraperKV;
  /** App-wired per-site sitemap inventory + scan state. Absent in legacy
   *  unit-test contexts, which keep the pre-selection discovery behavior. */
  sitemapStore?: SitemapStore;
  /** Add-time probe cache shared by the dry run and inventory pass. */
  sitemapProbeCache?: Map<string, SitemapProbeRecord>;
  /** Global default languages for sitemap recommendations (defaults
   *  ['en','de']); saved per-feed selections are never rewritten by it. */
  sitemapLanguages?: string[];
  /** App-wired known-URL check (normalized URL or its slash twin). Lets
   *  discovery rotate past already-stored entries to unseen ones. */
  isKnownUrl?: (url: string) => boolean | Promise<boolean>;
  /** App-wired run-local exhausted-article check (slash-insensitive). Lets
   *  discovery exclude already-deferred URLs before candidate caps. */
  isExhaustedUrl?: (url: string) => boolean;
  /** App-wired per-host sitemap throttle backoff (see SitemapBackoffStore);
   *  absent in dry-run/test contexts, which never persist a cooldown. */
  sitemapBackoff?: SitemapBackoffStore;
  /** The primary scrape engine for this site (the head of the configured
   * engine-priority cascade — `defaults.engine` when no priority list is
   * configured). Fallbacks through the rest of the list are handled by the
   * app's fetch cascade, not by modules. */
  engine: string;
  /** Global default discovery candidate cap (`defaults.discover_max`); a
   *  per-site config may override via `extract.max`. */
  discoverMax: number;
  /** Global follow switch (`defaults.follow`); per-site override via
   *  `extract.follow`. */
  follow: boolean;
  /** Global follow depth (`defaults.follow_depth`); per-site override via
   *  `extract.followDepth`. */
  followDepth: number;
  /** Global "follow until 404" switch (`defaults.follow_until_404`); per-site
   *  override via `extract.followUntil404`. When on, pagination is followed
   *  until a page returns HTTP 404 instead of a fixed depth. */
  followUntil404: boolean;
  /** Global extra render wait MS (`defaults.wait_ms`); per-site override via
   *  `extract.waitMs`. Passed to JS-capable engines when fetching article
   *  pages so lazy-loaded bodies are present before extraction. */
  waitMs: number;
  /**
   * App-resolved LLM settings for this site (global `backends.llm` +
   * `defaults.llm`, per-feed override in the site's config_json `llm`):
   * `endpoints` in priority order (= failover order) and the summary
   * `language` ('auto' = follow the source content's language, or an explicit
   * code like 'en'/'de'). `fetch` is the injectable chat/completions
   * transport (tests stub it; production uses the global fetch). Only
   * LLM-consuming sources (youtube-channel) use this; all other modules
   * ignore it.
   */
  llm?: {
    endpoints: LlmEndpointConfig[];
    language: string;
    fetch?: LlmFetch;
  };
}

/**
 * The app-driven fetch cascade for one candidate article. When the primary
 * fetch succeeds but cleaning yields an empty/near-empty body (or cleaning
 * fails outright), persistArticle advances through the remaining configured
 * engines in priority order and re-fetches the page through `refetch`.
 */
export interface FetchCascade {
  /** Ordered, availability-filtered engine names (plain first by default). */
  engines: string[];
  /** Index into `engines` of the engine that produced the initial article. */
  startIndex: number;
  /** Fetch the article again through the named engine. */
  refetch(engine: string): Promise<Article>;
}

/** firecrawl scrape result: requested HTML (main-content by default, raw when requested) plus the scrape response metadata object. */
export interface FirecrawlResult {
  html: string;
  metadata: Record<string, unknown>;
}

export const SITEMAP_EMIT_RETRY_MS = 24 * 60 * 60 * 1000;

export type DispatchGate = <T>(start: () => Promise<T>) => Promise<T>;

export function formatSitemapDeadline(notBefore: number): string {
  const date = new Date(notBefore);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(notBefore);
}

export class LocalDispatchCooldownError extends Error {
  readonly host: string;
  readonly notBefore: number;
  constructor(host: string, notBefore: number) {
    super(`Publisher sitemap cooldown for ${host} is active; retry at or after ${formatSitemapDeadline(notBefore)}`);
    this.name = 'LocalDispatchCooldownError';
    this.host = host;
    this.notBefore = notBefore;
  }
}

export interface CamofoxFetchOpts {
  waitMs?: number;
  evaluateJs?: string;
  dispatchGate?: DispatchGate;
  onPublisherThrottle?: (url: string) => Promise<boolean>;
}

export interface PlainFetchOpts {
  headers?: Record<string, string>;
}

export interface PlainFetchConditionalOpts extends PlainFetchOpts {
  /** Stored validators; sent as If-None-Match / If-Modified-Since. */
  etag?: string;
  lastModified?: string;
}

export interface PlainConditionalResult {
  status: number;
  body: string;
  etag?: string;
  lastModified?: string;
}

export interface FirecrawlScrapeOpts {
  /** Request rawHtml instead of the default main-content HTML. */
  rawHtml?: boolean;
  /** Milliseconds to wait for JS rendering (the API accepts a number; some
   *  self-hosted builds also accept "6s"-style strings). */
  waitFor?: number | string;
  maxDepth?: number;
  dispatchGate?: DispatchGate;
  // ... passed through to the firecrawl API as needed
}

/** Backend adapters injected into scraper modules. */
export interface Backends {
  camofox: {
    /** Returns the raw page HTML (to be cleaned by the app with readability). */
    fetch(url: string, opts?: CamofoxFetchOpts): Promise<string>;
    /** Like fetch() but also reports the target page's HTTP status (404 for
     *  not-found pages); used by the "follow until 404" discovery mode.
     *  Returns status null when the engine cannot determine it. */
    fetchWithStatus?(url: string): Promise<{ html: string; status: number | null }>;
    fetchDocument?(
      url: string,
      opts?: CamofoxFetchOpts,
    ): Promise<{ html: string; status: number | null; finalUrl: string | null }>;
  };
  firecrawl: {
    /** Returns HTML (raw when requested) plus the scrape metadata object. */
    scrape(url: string, opts?: FirecrawlScrapeOpts): Promise<FirecrawlResult>;
  };
  plain: {
    /** Plain fetch → raw page HTML (cleaned by the app with readability). */
    fetch(url: string, opts?: PlainFetchOpts): Promise<string>;
    /**
     * Optional conditional fetch used by incremental sitemap retrieval.
     * Returns the raw body plus HTTP validators; a 304 resolves with
     * `status: 304` and an empty body. Backends without it force bounded
     * refresh scheduling instead of a silent backend switch.
     */
    fetchConditional?(url: string, opts?: PlainFetchConditionalOpts): Promise<PlainConditionalResult>;
    fetchDocument?(
      url: string,
      opts?: PlainFetchOpts,
    ): Promise<{ html: string; status: number; finalUrl: string | null }>;
  };
}

/** The minimal hard contract the app relies on. */
export interface SiteScraper {
  site: string; // informational; must match the site row
  /**
   * Called once per registered section. MUST NOT crawl beyond `section.indexUrl`.
   */
  discover(
    ctx: ScraperContext,
    backends: Backends,
    section: SectionRef,
  ): Promise<DiscoveredItem[]>;
  /** Parse one discovered article → cleaned-ready Article. */
  parse(
    ctx: ScraperContext,
    backends: Backends,
    item: DiscoveredItem,
  ): Promise<Article>;
  // Modules may export extra fields; the app ignores unknown ones.
  [key: string]: unknown;
}

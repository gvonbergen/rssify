import {
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { ROOT } from './logger.ts';
import { resolveSitemapLanguages, type AppConfig } from './config.ts';
import { buildBackends, type EngineName } from './backends/index.ts';
import { resolveArticleEngines } from './engines.ts';
import { INVALID_SAMPLE_REASON, projectFailureFields, type AddFailureFields } from './backends/diagnostics.ts';
import type { FirecrawlLogger } from './backends/firecrawl.ts';
import {
  articleCooldownStore,
  getSection,
  getSite,
  insertSection,
  insertSite,
  listSitemapSources,
  replaceSitemapSources,
  sitemapBackoffGet,
  sitemapBackoffStore,
  updateSiteConfig,
  type Db,
} from './db.ts';
import { extractMetadata } from './clean.ts';
import {
  genericModuleSource,
  profileFromSnapshot,
  YOUTUBE_CHANNEL_TEMPLATE,
} from './extract/profile.ts';
import { isValidIdentifier, nowMs, slugify } from './util.ts';
import { checkAddRobots, crawlerUserAgent, enforceAddRobots } from './robots.ts';
import {
  createMemorySitemapStore,
  discoverSitemapInventory,
  withAdvertisedSitemaps,
} from './extract/sitemap.ts';
import { articleBackendsForCandidate, isArticleDeferredError, type PublisherRetryInfo } from './backends/article-retry.ts';
import { matchSkipPatterns, matchUrlBlacklist, resolveSkipUrlPatterns, resolveUrlBlacklist } from './skip.ts';
import { withRateLimit, delayBandMs, requestPacer } from './scraper.ts';
import { resolveLlmEndpoints, type LlmEndpointConfig } from './llm.ts';
import {
  extractChannelHandle,
  extractChannelId,
  parseChannelFeed,
  type ChannelFeed,
} from './youtube.ts';
import type {
  Article,
  Backends,
  DiscoveredItem,
  Logger,
  ScraperContext,
  ScraperKV,
  SectionRef,
  SiteScraper,
  SitemapProbeRecord,
  SitemapSourceRecord,
  SitemapStore,
} from './contract.ts';
import { LocalDispatchCooldownError, formatSitemapDeadline } from './contract.ts';
import { isGoogleAlertsFeedPath } from './googleAlerts.ts';

/** Shared module implementing the `youtube-channel` source type: every
 * `rssify add <channel-url>` creates its own site row (config_json carries
 * the channel id) pointing at this single module — no per-site file. */
export const YOUTUBE_CHANNEL_MODULE = 'sites/youtube-channel.ts';

/** Reserved route names that can never be site or section identifiers. */
export const RESERVED = new Set(['health', 'opml', 'item', 'status', 'admin']);

export function deriveSectionId(url: string): string {
  const u = new URL(url);
  const segs = u.pathname.split('/').filter(Boolean);
  let id = 'index';
  if (segs.length) id = slugify(segs[segs.length - 1]);
  return id || 'index';
}

function optionalIndexUrl(url: string, sectionId: string): string {
  const u = new URL(url);
  const segs = u.pathname.split('/').filter(Boolean);
  if (segs.length) return u.origin + '/' + segs.join('/');
  return u.origin;
}

export interface AddSnapshot {
  url: string;
  title: string;
  html: string; // full fetched raw HTML (a snapshot of the page)
}

/**
 * Fetch the index page via the configured scrape engine and produce the
 * snapshot the generic auto-extraction profiles from.
 */
async function buildAddSnapshot(
  backends: Backends,
  engine: EngineName,
  url: string,
  log: string[],
  onEvent?: (event: AddEvent) => void,
): Promise<AddSnapshot> {
  log.push(`add: fetching index page via '${engine}' backend...`);
  onEvent?.({ stage: 'index-fetch' });
  let html: string;
  if (engine === 'firecrawl') {
    const r = await backends.firecrawl.scrape(url, {});
    html = r.html;
  } else if (engine === 'camofox') {
    html = await backends.camofox.fetch(url, {});
  } else {
    html = await backends.plain.fetch(url, {});
  }
  if (!html) throw new AddValidationError(`the '${engine}' engine returned empty content for ${url}`, 'the fetch engine returned an empty listing page');

  const meta = extractMetadata(html, url);
  const pageTitle = meta.title || extractTitle(html) || url;

  return { url, title: pageTitle, html };
}

/** Simple <title> fallback for pages with no useful metadata. */
function extractTitle(html: string): string {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].trim().slice(0, 200) : '';
}

/** Hostname fallback for a feed title ("thepaypers.com", not the full URL). */
function prettyHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/**
 * Recognize a YouTube channel URL: `/channel/UC…` (the id is right there) or
 * `/@handle` (the id must be resolved from the fetched page). Returns the
 * known parts, or null for any non-channel URL.
 */
export function detectYouTubeChannelUrl(
  url: string,
): { channelId: string | null; handle: string | null } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return null;
  const ch = u.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})\/?$/);
  if (ch) return { channelId: ch[1], handle: null };
  const h = u.pathname.match(/^\/@([A-Za-z0-9._-]+)\/?$/);
  if (h) return { channelId: null, handle: `@${h[1]}` };
  return null;
}

/**
 * True for a single-video URL (watch/shorts/embed/live) — not a channel page.
 * `add` uses this for a friendlier error than the generic flow's failure.
 */
export function isYouTubeVideoUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!/(^|\.)youtube\.com$/i.test(u.hostname)) return false;
  return u.pathname === '/watch' || /^\/(?:shorts|embed|live)\//.test(u.pathname);
}

/** Any YouTube-owned URL, including shapes this explicit source cannot ingest. */
function isYouTubeUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)youtube\.com$/i.test(host) || /(^|\.)youtu\.be$/i.test(host);
  } catch {
    return false;
  }
}

/**
 * Live log: an array proxy that also echoes each line as it is pushed, so
 * `rssify add` shows progress instead of printing everything at the end.
 */
function liveLog(echo: (line: string) => void = (l) => process.stderr.write(l + '\n')): string[] {
  const arr: string[] = [];
  return new Proxy(arr, {
    get(target, prop) {
      if (prop === 'push') {
        return (line: string) => {
          target.push(line);
          echo(line);
          return target.length;
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

function sidecarConfig(moduleDir: string, ident: string): { config: Record<string, unknown>; title: string; description: string } | null {
  const p = join(ROOT, moduleDir, `${ident}.config.json`);
  if (!existsSync(p)) return null;
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
  const { title = '', description = '', ...config } = json;
  return { config: config as Record<string, unknown>, title: String(title || ident), description: String(description || '') };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function articlePolicySnapshot(config: Record<string, unknown> | undefined): Record<string, unknown> {
  const ext = isPlainObject(config?.['extract']) ? (config['extract'] as Record<string, unknown>) : {};
  return {
    enginePriority: ext['enginePriority'],
    urlBlacklist: ext['urlBlacklist'],
    url_blacklist: ext['url_blacklist'],
    skipUrlPatterns: ext['skipUrlPatterns'],
    skip_url_patterns: ext['skip_url_patterns'],
  };
}

class SectionArticlePolicyChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SectionArticlePolicyChangedError';
  }
}

function assertSectionArticlePolicyUnchanged(
  db: Db,
  site: string,
  expected: Record<string, unknown>,
): void {
  const row = getSite(db, site);
  if (!row) throw new SectionArticlePolicyChangedError(`site '${site}' no longer exists — section add aborted`);
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(row.config_json);
  } catch {
    cfg = {};
  }
  if (!isDeepStrictEqual(articlePolicySnapshot(cfg), expected)) {
    throw new SectionArticlePolicyChangedError(`article policy for site '${site}' changed while adding the section — retry the add`);
  }
}

function withoutArticlePolicyKeys(config: Record<string, unknown>): Record<string, unknown> {
  const out = { ...config };
  const ext = out['extract'];
  if (isPlainObject(ext)) {
    const cleaned = { ...ext };
    delete cleaned['enginePriority'];
    delete cleaned['urlBlacklist'];
    delete cleaned['url_blacklist'];
    delete cleaned['skipUrlPatterns'];
    delete cleaned['skip_url_patterns'];
    out['extract'] = cleaned;
  }
  return out;
}

function mergeConfigDefaults(
  defaults: Record<string, unknown>,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    const prior = out[key];
    out[key] = isPlainObject(prior) && isPlainObject(value)
      ? mergeConfigDefaults(prior, value)
      : value;
  }
  return out;
}

function sameSitemapVerification(a: SitemapSourceRecord, b: SitemapSourceRecord): boolean {
  return (
    a.origin === b.origin &&
    a.state === b.state &&
    a.kind === b.kind &&
    a.languages.join('\0') === b.languages.join('\0') &&
    a.content === b.content &&
    a.entryCount === b.entryCount &&
    a.sampleCount === b.sampleCount &&
    a.lastVerifiedAt === b.lastVerifiedAt &&
    (a.note ?? null) === (b.note ?? null)
  );
}

function sitemapHintsChanged(row: SitemapSourceRecord, prior: SitemapSourceRecord | undefined): boolean {
  if (!prior) return true;
  return (
    (row.parentUrl ?? null) !== (prior.parentUrl ?? null) ||
    (row.lastmod ?? null) !== (prior.lastmod ?? null) ||
    row.lastSeenAt !== prior.lastSeenAt
  );
}

function reconcileSitemapInventory(
  current: SitemapSourceRecord[],
  setup: SitemapSourceRecord[],
  snapshot: SitemapSourceRecord[],
  liveHasSelection: boolean,
): SitemapSourceRecord[] {
  const setupByUrl = new Map(setup.map((r) => [r.url, r]));
  const snapshotByUrl = new Map(snapshot.map((r) => [r.url, r]));
  const snapshotUrls = new Set(snapshot.map((r) => r.url));
  const currentUrls = new Set(current.map((r) => r.url));
  const merged: SitemapSourceRecord[] = [];
  for (const row of current) {
    const incoming = setupByUrl.get(row.url);
    if (!incoming) {
      merged.push({ ...row });
      continue;
    }
    const prior = snapshotByUrl.get(row.url);
    const liveVerifiedAt = row.lastVerifiedAt;
    const setupVerifiedAt = incoming.lastVerifiedAt;
    let liveVerificationWins: boolean;
    if (liveVerifiedAt !== setupVerifiedAt) {
      liveVerificationWins =
        liveVerifiedAt !== null && (setupVerifiedAt === null || liveVerifiedAt > setupVerifiedAt);
    } else {
      liveVerificationWins =
        (!prior || !sameSitemapVerification(row, prior)) &&
        (!prior || sameSitemapVerification(incoming, prior));
    }
    const verification = liveVerificationWins ? row : incoming;
    const hints = sitemapHintsChanged(row, prior) ? row : incoming;
    const next: SitemapSourceRecord = { ...verification };
    if (hints.parentUrl) next.parentUrl = hints.parentUrl;
    else delete next.parentUrl;
    if (hints.lastmod) next.lastmod = hints.lastmod;
    else delete next.lastmod;
    next.lastSeenAt = hints.lastSeenAt;
    next.selected = row.selected;
    next.selectionSource = row.selectionSource;
    next.firstSeenAt = row.firstSeenAt;
    merged.push(next);
  }
  for (const incoming of setup) {
    if (currentUrls.has(incoming.url) || snapshotUrls.has(incoming.url)) continue;
    merged.push({
      ...incoming,
      selected: liveHasSelection && incoming.selected,
    });
  }
  return merged;
}

async function loadScraperFor(site: string, modulePath: string): Promise<SiteScraper> {
  const abs = join(ROOT, modulePath);
  const mod = await import(pathToFileURL(abs).href );
  const s = mod.default ?? mod;
  if (!s || typeof s.discover !== 'function' || typeof s.parse !== 'function') {
    throw new Error('module does not implement discover()/parse()');
  }
  return s;
}

function dryRunContext(
  configInputs: Record<string, unknown>,
  section: string,
  logBuf: string[],
  engine: string,
  discoverMax: number,
  follow: boolean,
  followDepth: number,
  followUntil404: boolean,
  llm?: { endpoints: LlmEndpointConfig[]; language: string },
  sitemap?: {
    store?: SitemapStore;
    probeCache?: Map<string, SitemapProbeRecord>;
    languages?: string[];
    backoff?: ScraperContext['sitemapBackoff'];
  },
  onEvent?: (event: AddEvent) => void,
): ScraperContext {
  const kv: ScraperKV = {
    get: async () => null,
    set: async () => {},
    del: async () => {},
  };
  const emitSitemapEvent = (args: unknown[]): void => {
    if (!onEvent || args.length < 2 || typeof args[0] !== 'object' || typeof args[1] !== 'string') return;
    const msg = args[1];
    if (msg === 'sitemap: discovered candidates') {
      onEvent({ stage: 'sitemap-candidates' });
    } else if (
      msg ===
        'sitemap: HTTP 429 — per-host backoff recorded; no further sitemap probes and no listing fallback this run'
    ) {
      onEvent({ stage: 'sitemap-throttled' });
    } else if (
      msg ===
        'sitemap: host is in a throttle backoff from an earlier run — skipping sitemap probes and listing fallback'
    ) {
      onEvent({ stage: 'sitemap-cooldown' });
    }
  };
  return {
    logger: {
      info: (...a) => {
        emitSitemapEvent(a);
        logBuf.push('[dry] ' + a.map(formatLogArg).join(' '));
      },
      warn: (...a) => logBuf.push('[dry:warn] ' + a.map(formatLogArg).join(' ')),
      error: (...a) => logBuf.push('[dry:error] ' + a.map(formatLogArg).join(' ')),
      debug: () => {},
    },
    config: configInputs,
    kv,
    ...(sitemap?.store ? { sitemapStore: sitemap.store } : {}),
    ...(sitemap?.probeCache ? { sitemapProbeCache: sitemap.probeCache } : {}),
    ...(sitemap?.backoff ? { sitemapBackoff: sitemap.backoff } : {}),
    sitemapLanguages: sitemap?.languages ?? ['en', 'de'],
    engine,
    discoverMax,
    follow,
    followDepth,
    followUntil404,
    waitMs: 0,
    ...(llm ? { llm } : {}),
  };
}

function isSitemapThrottledError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'SitemapThrottledError');
}

/** Log + return the add-time sitemap inventory summary. */
function sitemapSetupSummary(
  log: string[],
  sources: SitemapSourceRecord[],
  languages: string[],
  autoSelect: boolean,
  onEvent?: (event: AddEvent) => void,
  inventoryState?: 'partial' | 'throttled',
): SitemapSourceRecord[] {
  const selected = sources.filter((s) => s.selected);
  const verified = sources.filter((s) => s.state === 'verified').length;
  onEvent?.({
    stage: 'sitemap-inventory',
    ...(inventoryState ? { sitemapInventory: inventoryState } : {}),
  });
  log.push(
    `sitemap sources: ${sources.length} discovered (${verified} verified), ` +
      `${selected.length} selected for languages ${languages.join(', ') || '(none)'}` +
      (selected.length ? `: ${selected.map((s) => s.url).join(', ')}` : ''),
  );
  if (!selected.length) {
    log.push(
      autoSelect
        ? 'sitemap sources: no suitable article source was verified — scrapes will use the registered listing page'
        : 'sitemap sources: this existing feed has no saved selection — review the discovered sources in Admin; scrapes will use the registered listing page until sources are selected',
    );
  }
  return sources;
}

/** Every dry-run candidate was deferred by the source itself (not an error). */
export class DryRunDeferredError extends Error {}

class DryRunInsufficientCandidatesError extends Error {
  count: number;
  constructor(count: number) {
    super(`found only ${count} candidate(s)`);
    this.name = 'DryRunInsufficientCandidatesError';
    this.count = count;
  }
}

export type AddPhase =
  | 'registration-check'
  | 'robots-check'
  | 'index-fetch'
  | 'feed-profile'
  | 'dry-run-discover'
  | 'dry-run-parse'
  | 'sitemap-check'
  | 'channel-resolve'
  | 'channel-feed-check'
  | 'registration';

export type AddTerminalPhase = AddPhase | 'dry-run-validation';

export type RobotsStatus = 'allowed' | 'denied' | 'unavailable' | 'no-file';

export interface AddFailureDetails extends AddFailureFields {
  phase?: AddTerminalPhase;
  lastSample?: AddFailureFields;
}

export type AddEvent =
  | { stage: AddPhase }
  | { stage: 'robots'; robotsStatus: RobotsStatus }
  | { stage: 'sitemap-candidates' | 'sitemap-throttled' | 'sitemap-cooldown' | 'dry-run-failed' | 'registered' }
  | { stage: 'sitemap-inventory'; sitemapInventory?: 'partial' | 'throttled' }
  | ({ stage: 'candidate-parse-failed' } & AddFailureFields)
  | { stage: 'provider-retry'; provider: 'firecrawl'; apiStatus: 429; waitSeconds: number }
  | { stage: 'provider-retry'; provider: PublisherRetryInfo['provider']; status: 429; waitSeconds: number }
  | ({ stage: 'provider-retry-failed'; provider: 'firecrawl' } & Omit<AddFailureFields, 'provider'>);

export type AddEventStage = AddEvent['stage'];

class AddValidationError extends Error {
  readonly reason?: string;
  readonly phase?: AddTerminalPhase;

  constructor(message: string, reason?: string, cause?: unknown, phase?: AddTerminalPhase) {
    super(message, { cause });
    this.reason = reason;
    this.phase = phase;
  }
}

class SampleParseError extends AddValidationError {}

/** Only bounded status codes and application-authored categories leave the add service. */
export function addFailureDetails(error: unknown): AddFailureDetails {
  let reason: string | undefined;
  let phase: AddTerminalPhase | undefined;
  let sampleExhausted = false;
  while (error instanceof AddValidationError) {
    reason ??= error.reason;
    phase ??= error.phase;
    if (error instanceof SampleParseError) sampleExhausted = true;
    error = error.cause;
  }
  if (error instanceof DryRunDeferredError) reason = 'sample articles were not ready';
  const causeFields = projectAddFailureFields(error);
  const { reason: causeReason, ...causeStatus } = causeFields;
  const lastSample = sampleExhausted && Object.keys(causeFields).length > 0
    ? { ...causeStatus, ...(causeReason ? { reason: causeReason } : {}) }
    : undefined;
  if (sampleExhausted) {
    return {
      ...(phase ? { phase } : {}),
      reason: reason ?? causeReason,
      ...(lastSample ? { lastSample } : {}),
    };
  }
  return {
    ...causeStatus,
    ...(phase ? { phase } : {}),
    reason: reason ?? causeReason,
  };
}

function projectAddFailureFields(error: unknown): AddFailureFields {
  if (error instanceof LocalDispatchCooldownError) return { reason: 'publisher sitemap cooldown active' };
  if (!isArticleDeferredError(error)) return projectFailureFields(error);
  return error.reason === 'throttle'
    ? { ...projectFailureFields({ provider: error.engine }), status: 429 }
    : { reason: 'article host cooldown active' };
}

function providerRetryLogger(onEvent?: (event: AddEvent) => void): FirecrawlLogger | undefined {
  if (!onEvent) return undefined;
  return {
    info: () => {},
    onRetry: (waitSeconds) =>
      onEvent({ stage: 'provider-retry', provider: 'firecrawl', apiStatus: 429, waitSeconds }),
    onRetryFailure: (error) => {
      const { provider: _provider, ...fields } = projectFailureFields(error);
      onEvent({ stage: 'provider-retry-failed', provider: 'firecrawl', ...fields });
    },
  };
}

/**
 * Dry run: load module, discover on the initial section, then parse candidates
 * until one validates (up to 3 tries). It writes no site/section/content state
 * and no module files, but a sample that receives a publisher 429 persists the
 * shared per-host article cooldown in the DB. An LLM-consuming module
 * (youtube-channel) may make its transcript/LLM calls — that is the point of
 * validating the pipeline at add time.
 */
export async function dryRun(opts: {
  site: string;
  modulePath: string;
  section: SectionRef;
  configInputs: Record<string, unknown>;
  backends: Backends;
  logBuf: string[];
  engine: string;
  discoverMax?: number;
  follow?: boolean;
  followDepth?: number;
  followUntil404?: boolean;
  llm?: { endpoints: LlmEndpointConfig[]; language: string };
  articleEngines: EngineName[];
  urlBlacklist: string[];
  skipUrlPatterns: string[];
  minCandidates?: number;
  sitemapStore?: SitemapStore;
  sitemapProbeCache?: Map<string, SitemapProbeRecord>;
  sitemapLanguages?: string[];
  sitemapBackoff?: ScraperContext['sitemapBackoff'];
  articleBackendsFor?: (url: string) => Backends;
  onEvent?: (event: AddEvent) => void;
}): Promise<{ candidates: DiscoveredItem[]; article: Article }> {
  opts.onEvent?.({ stage: 'dry-run-discover' });
  const scraper = await loadScraperFor(opts.site, opts.modulePath);
  let sitemapBlock: 'cooldown' | 'throttled' | undefined;
  const trackedEvent = (event: AddEvent): void => {
    if (event.stage === 'sitemap-cooldown') sitemapBlock = 'cooldown';
    else if (event.stage === 'sitemap-throttled') sitemapBlock = 'throttled';
    opts.onEvent?.(event);
  };
  const ctx = dryRunContext(
    opts.configInputs,
    opts.section.section,
    opts.logBuf,
    opts.engine,
    opts.discoverMax ?? 100,
    opts.follow ?? true,
    opts.followDepth ?? 3,
    opts.followUntil404 ?? false,
    opts.llm,
    {
      store: opts.sitemapStore,
      probeCache: opts.sitemapProbeCache,
      languages: opts.sitemapLanguages,
      backoff: opts.sitemapBackoff,
    },
    trackedEvent,
  );
  const discovered = await scraper.discover(ctx, opts.backends, opts.section);
  if (!discovered || discovered.length === 0) {
    const reason = sitemapBlock === 'cooldown'
      ? 'publisher sitemap cooldown from an earlier run skipped discovery'
      : sitemapBlock === 'throttled'
        ? 'publisher sitemap requests were rate limited before any articles were found'
        : 'no candidate articles found';
    throw new AddValidationError('discover returned no candidates for the index URL', reason);
  }
  if (opts.minCandidates !== undefined && discovered.length < opts.minCandidates) {
    throw new DryRunInsufficientCandidatesError(discovered.length);
  }
  const allowedCandidates = discovered.filter(
    (cand) =>
      !matchUrlBlacklist(cand.url, opts.urlBlacklist) && !matchSkipPatterns(cand.url, opts.skipUrlPatterns),
  );
  if (allowedCandidates.length === 0) {
    throw new Error('discover returned no usable candidates for the index URL');
  }
  opts.onEvent?.({ stage: 'dry-run-parse' });
  const articleBackendsFor = opts.articleBackendsFor ?? (() => opts.backends);
  const article = await parseFirstValid(
    scraper,
    ctx,
    allowedCandidates,
    opts.logBuf,
    articleBackendsFor,
    opts.articleEngines,
    opts.onEvent,
  );
  return { candidates: discovered, article };
}

/** Try up to 3 candidates before giving up on the dry-run validation parse. */
async function parseFirstValid(
  scraper: SiteScraper,
  ctx: ScraperContext,
  candidates: DiscoveredItem[],
  logBuf: string[],
  articleBackendsFor: (url: string) => Backends,
  articleEngines: EngineName[],
  onEvent?: (event: AddEvent) => void,
): Promise<Article> {
  let lastErr: unknown = null;
  let attempted = 0;
  let deferred = 0;
  for (const cand of candidates.slice(0, 3)) {
    attempted++;
    const articleBackends = articleBackendsFor(cand.url);
    for (const engine of articleEngines) {
      const attemptCtx = engine === ctx.engine ? ctx : { ...ctx, engine };
      try {
        const article = await scraper.parse(attemptCtx, articleBackends, cand);
        if (article?.skip) {
          // A module-declared deferral (e.g. a scheduled YouTube premiere): the
          // candidate is deliberately not indexed yet — try the next one.
          deferred++;
          lastErr = new Error(`parse deferred ${cand.url} (${article.skip})`);
          logBuf.push(`dry-run parse deferred ${cand.url}: ${article.skip}`);
          break;
        }
        // An empty title is valid here: generic modules leave the title to
        // central metadata extraction so missing sitemap hints cannot shadow a
        // real page headline with a placeholder (persistArticle supplies the
        // final fallback when the page truly has none).
        if (
          article &&
          article.url &&
          typeof article.title === 'string' &&
          typeof article.html === 'string' &&
          article.html
        ) {
          return article;
        }
        lastErr = Object.assign(new Error(`parse returned an invalid Article for ${cand.url} (url and non-empty html required)`), { reason: INVALID_SAMPLE_REASON });
        onEvent?.({ stage: 'candidate-parse-failed', reason: INVALID_SAMPLE_REASON });
      } catch (e) {
        if (e instanceof LocalDispatchCooldownError) throw e;
        lastErr = e;
        logBuf.push(`dry-run parse of ${cand.url} via ${engine} failed: ${String(e).slice(0, 160)}`);
        if (e instanceof SectionArticlePolicyChangedError) throw e;
        if (isArticleDeferredError(e)) e.engine ??= engine;
        onEvent?.({ stage: 'candidate-parse-failed', ...projectAddFailureFields(e) });
        if (isArticleDeferredError(e)) break;
      }
    }
  }
  if (deferred > 0 && deferred === attempted) {
    // Every inspected candidate is deferred by the source itself — not a
    // configuration error, so the caller must not report a failure.
    throw new DryRunDeferredError(`parse deferred the first candidates: ${String(lastErr)}`);
  }
  throw new SampleParseError(`parse failed for the first candidates: ${String(lastErr)}`, 'could not parse the sampled articles', lastErr);
}

export interface AddResult {
  site: string;
  section: string;
  newDomain: boolean;
  log: string[];
  /** Add-time sitemap inventory (verification state + saved selections). */
  sitemapSources?: SitemapSourceRecord[];
}

/**
 * `rssify add <url>` — Mode A (new domain): fetch the index, auto-extract,
 * dry-run, commit site + initial section. Mode B (existing domain): derive
 * section id, dry-run, commit section only. Returns registered identifiers
 * + log for reporting.
 *
 * `opts.force` is the explicit add-time robots.txt override: a denied
 * robots.txt refuses the add unless the caller passes it. The flag is
 * scoped to this call — nothing about it is persisted, and runtime
 * fetching never consults robots.txt.
 *
 * `opts.onLog` receives every progress line as it is produced (the admin
 * "Add feed" launch reports them while the add runs in the background).
 * The CLI passes nothing and keeps the live stderr echo — the default.
 */
export async function add(
  db: Db,
  config: AppConfig,
  url: string,
  name?: string,
  opts: {
    force?: boolean;
    onLog?: (line: string) => void;
    onEvent?: (event: AddEvent) => void;
  } = {},
): Promise<AddResult> {
  const log: string[] = liveLog(opts.onLog);
  const emit = opts.onEvent;

  const parsedUrl = URL.parse(url);
  if (parsedUrl && isGoogleAlertsFeedPath(parsedUrl)) {
    throw new AddValidationError(
      'private Google Alerts URLs must be registered with `rssify gnews add <topic> <feed-url>`, not the generic add command',
      'register Google Alerts feeds with `rssify gnews add`',
    );
  }

  // A YouTube channel URL is an explicit source type: it gets a dedicated
  // site record backed by the shared youtube-channel module — neither the
  // existing-domain section logic (mode B) nor the generic discovery applies.
  if (detectYouTubeChannelUrl(url)) {
    return await youtubeChannelAdd(db, config, url, name?.trim() ?? '', log, emit);
  }
  if (isYouTubeVideoUrl(url)) {
    throw new AddValidationError(
      'that is a single video, not a channel — pass the channel page (https://www.youtube.com/@handle or /channel/UC…) to subscribe to its videos',
      'submit a YouTube channel URL, not a video URL',
    );
  }
  if (isYouTubeUrl(url)) {
    throw new AddValidationError(
      'unsupported YouTube URL — pass a channel page (https://www.youtube.com/@handle or /channel/UC…) to subscribe to its videos',
      'unsupported YouTube URL; submit a channel URL',
    );
  }

  const existingSite = findSiteForUrl(db, url);
  // The site name is user-owned and never auto-discovered, so new sites
  // require --name. Adding a subcategory to an already-registered site is
  // fine without it: the site keeps its existing title (Mode B never used
  // the name argument anyway).
  if ((!name || !name.trim()) && !existingSite) {
    throw new AddValidationError('a display name is required for a new site — pass it with --name (e.g. `rssify add <url> --name "My Feed"`)', 'a display name is required for a new feed');
  }
  if (!existingSite && deriveSectionId(url) === 'admin') {
    throw new AddValidationError("derived section 'admin' is invalid or reserved", 'the derived section name is reserved');
  }
  let storedSiteConfig: Record<string, unknown> = {};
  let mergedSiteConfig: Record<string, unknown> = {};
  let sidecarSiteConfig: Record<string, unknown> | null = null;
  let savedArticlePolicy: Record<string, unknown> | null = null;
  if (existingSite) {
    try {
      storedSiteConfig = JSON.parse(existingSite.config_json);
    } catch {
      storedSiteConfig = {};
    }
    const sidecar = sidecarConfig('sites', existingSite.site);
    sidecarSiteConfig = sidecar ? withoutArticlePolicyKeys(sidecar.config) : null;
    mergedSiteConfig = sidecarSiteConfig
      ? mergeConfigDefaults(sidecarSiteConfig, storedSiteConfig)
      : storedSiteConfig;
    savedArticlePolicy = articlePolicySnapshot(storedSiteConfig);
  }
  // A prior sitemap 429 applies to the submitted host before any publisher
  // request, even when --force overrides robots rules. Discovery and inventory
  // retain their own checks in case the cooldown changes later in the Add.
  const host = parsedUrl?.hostname;
  const notBefore = host && config.defaults.engine === 'plain' ? sitemapBackoffGet(db, host) : 0;
  if (host && notBefore > nowMs()) {
    const retryAt = formatSitemapDeadline(notBefore);
    log.push(`host=${host} retryAt=${retryAt} sitemap: registration skipped — host cooldown active`);
    emit?.({ stage: 'sitemap-cooldown' });
    throw new LocalDispatchCooldownError(host, notBefore);
  }
  const assertRequestCooldown = (requestUrl: string): void => {
    let requestHost: string;
    try {
      requestHost = new URL(requestUrl).hostname;
    } catch {
      return;
    }
    const until = sitemapBackoffGet(db, requestHost);
    if (until > nowMs()) {
      const retryAt = formatSitemapDeadline(until);
      log.push(`host=${requestHost} retryAt=${retryAt} sitemap: request skipped — host cooldown active`);
      throw new LocalDispatchCooldownError(requestHost, until);
    }
  };
  const resolvedArticle = resolveArticleEngines(config, existingSite ? storedSiteConfig : {});
  if (resolvedArticle.error) throw new Error(resolvedArticle.error);
  const articleEngines = resolvedArticle.engines;
  const engine = config.defaults.engine;
  const band = delayBandMs(mergedSiteConfig, config.defaults.scrape_delay);
  const pacingLog = rateLimitLogger(log);
  const preflightPacer = requestPacer(band, {
    info: (...args: unknown[]) => {
      const [fields, ...rest] = args;
      if (fields && typeof fields === 'object' && 'url' in fields) {
        const { url: _url, ...withoutUrl } = fields as Record<string, unknown>;
        pacingLog.info(withoutUrl, ...rest);
      }
    },
  });
  const beforeRequest = async (requestUrl: string): Promise<void> => {
    await preflightPacer(requestUrl);
  };
  const guardPlain = (b: Backends): Backends => {
    const plain: Backends['plain'] = {
      ...b.plain,
      fetch: async (requestUrl, opts) => {
        assertRequestCooldown(requestUrl);
        return b.plain.fetch(requestUrl, opts);
      },
    };
    if (b.plain.fetchDocument) {
      plain.fetchDocument = async (requestUrl, opts) => {
        assertRequestCooldown(requestUrl);
        return b.plain.fetchDocument!(requestUrl, opts);
      };
    }
    if (b.plain.fetchConditional) {
      plain.fetchConditional = async (requestUrl, opts) => {
        assertRequestCooldown(requestUrl);
        return b.plain.fetchConditional!(requestUrl, opts);
      };
    }
    return { ...b, plain };
  };
  const makePaced = (b: Backends, privateUrls?: ReadonlySet<string>): Backends =>
    withRateLimit(b, band, existingSite?.site ?? '', pacingLog, privateUrls);
  // robots.txt gate (ADD-TIME ONLY) — runs before ANY discovery or
  // registration side effect (no index fetch, no module writes, no DB rows):
  // a robots.txt that disallows the requested URL refuses the add unless
  // --force was explicitly passed. The explicit youtube-channel source above
  // is exempt (it consumes the channel's official Atom feed, not scraped
  // pages); runtime scraping/discovery never consult robots.txt.
  emit?.({ stage: 'robots-check' });
  const robots = await checkAddRobots({
    url,
    userAgent: crawlerUserAgent(config),
    ...(engine === 'plain' ? { beforeRequest, beforeDispatch: assertRequestCooldown } : {}),
  });
  try {
    enforceAddRobots(robots, { url, force: opts.force, log });
  } catch (e) {
    throw new AddValidationError((e as Error).message, 'robots.txt disallows crawling the requested page');
  }
  emit?.({ stage: 'robots', robotsStatus: robots.status });
  // The same robots.txt response also carries the site's advertised sitemap
  // locations (`Sitemap:` directives). They feed registration-time discovery
  // and are persisted with the site config for later runs — runtime
  // discovery reads the persisted list and never re-fetches robots.txt.
  const advertisedSitemaps = robots.sitemaps;
  if (advertisedSitemaps.length) {
    log.push(
      `robots: ${advertisedSitemaps.length} advertised sitemap URL(s) captured for discovery: ${advertisedSitemaps.join(', ')}`,
    );
  }
  const backends = buildBackends(config, providerRetryLogger(emit));
  const registrationBackends = engine === 'plain' ? guardPlain(backends) : backends;
  const pacedBackends = makePaced(registrationBackends);

  if (existingSite) {
    emit?.({ stage: 'registration-check' });
    // ---- Mode B: section add on an existing site ----
    const section = deriveSectionId(url);
    const modulePath = existingSite.module_path;
    if (!isValidIdentifier(section) || RESERVED.has(section)) {
      throw new AddValidationError(`derived section '${section}' is invalid or reserved`, 'the derived section name is invalid or reserved');
    }
    if (getSection(db, existingSite.site, section)) {
      throw new AddValidationError(`section '${section}' already registered on site '${existingSite.site}'`, 'the feed section is already registered');
    }
    // This add's robots.txt capture feeds the registration-time dry run;
    // the persisted site config is refreshed alongside the section commit.
    const configInputs = withAdvertisedSitemaps(mergedSiteConfig, advertisedSitemaps);
    const indexUrl = optionalIndexUrl(url, section);
    const title = prettify(section);
    const sectionRef: SectionRef = { section, indexUrl };
    const sitemapBackoff = sitemapBackoffStore(db);
    const articleCooldown = articleCooldownStore(db);
    const sectionArticlePolicy = savedArticlePolicy!;
    const articleBackendsFor = (targetUrl: string): Backends =>
      articleBackendsForCandidate(
        registrationBackends,
        {
          cooldown: articleCooldown,
          url: targetUrl,
          onDispatch: () =>
            assertSectionArticlePolicyUnchanged(db, existingSite.site, sectionArticlePolicy),
          onPublisherRetry: (info) =>
            emit?.({ stage: 'provider-retry', provider: info.provider, status: 429, waitSeconds: info.waitSeconds }),
        },
        makePaced,
      );
    const existingSources = listSitemapSources(db, existingSite.site);
    const sitemapStore = createMemorySitemapStore(existingSources, 'setup');
    const sitemapProbeCache = new Map<string, SitemapProbeRecord>();
    const sitemapLanguages = resolveSitemapLanguages(config);
    if (savedArticlePolicy) assertSectionArticlePolicyUnchanged(db, existingSite.site, savedArticlePolicy);
    const urlBlacklist = resolveUrlBlacklist(config, storedSiteConfig);
    const skipUrlPatterns = resolveSkipUrlPatterns(config, storedSiteConfig);
    await dryRun({
      site: existingSite.site,
      modulePath,
      section: sectionRef,
      configInputs,
      backends: pacedBackends,
      articleBackendsFor,
      logBuf: log,
      engine,
      articleEngines,
      urlBlacklist,
      skipUrlPatterns,
      discoverMax: config.defaults.discover_max,
      follow: config.defaults.follow,
      followDepth: config.defaults.follow_depth,
      followUntil404: config.defaults.follow_until_404,
      sitemapStore,
      sitemapProbeCache,
      sitemapLanguages,
      sitemapBackoff,
      onEvent: emit,
    });
    // Inventory: an existing feed with saved sources may auto-select newly
    // discovered QUALIFIED ones (verified article sources with credible
    // article dates in the configured languages); a legacy feed with NO
    // saved selection stays explicitly unselected (never silently approve
    // sources for it). Saved selections are never changed.
    const inventoryCtx = dryRunContext(
      configInputs,
      section,
      log,
      engine,
      config.defaults.discover_max,
      config.defaults.follow,
      config.defaults.follow_depth,
      config.defaults.follow_until_404,
      undefined,
      {
        store: sitemapStore,
        probeCache: sitemapProbeCache,
        languages: sitemapLanguages,
        backoff: sitemapBackoff,
      },
    );
    emit?.({ stage: 'sitemap-check' });
    let inventory: SitemapSourceRecord[] = [];
    let inventoryState: 'partial' | 'throttled' | undefined;
    try {
      inventory = await discoverSitemapInventory({
        ctx: inventoryCtx,
        backends: pacedBackends,
        section: sectionRef,
        config: configInputs,
        store: sitemapStore,
        languages: sitemapLanguages,
        autoSelect: true,
      });
    } catch (e) {
      inventoryState = isSitemapThrottledError(e) ? 'throttled' : 'partial';
      log.push(`sitemap inventory warning: ${String((e as Error)?.message ?? e)}`);
      inventory = await sitemapStore.listSources();
    }
    let committedInventory = inventory;
    db.transaction(() => {
      assertSectionArticlePolicyUnchanged(db, existingSite.site, sectionArticlePolicy);
      const currentRow = getSite(db, existingSite.site);
      let currentConfig: Record<string, unknown> = {};
      try {
        currentConfig = JSON.parse(currentRow?.config_json ?? '{}');
      } catch {
        currentConfig = {};
      }
      const nextConfig = withAdvertisedSitemaps(
        sidecarSiteConfig
          ? mergeConfigDefaults(sidecarSiteConfig, currentConfig)
          : currentConfig,
        advertisedSitemaps,
      );
      const currentSources = listSitemapSources(db, existingSite.site);
      const liveHasSelection = currentSources.some((s) => s.selected);
      const reconciled = reconcileSitemapInventory(
        currentSources,
        inventory,
        existingSources,
        liveHasSelection,
      );
      insertSection(db, {
        site: existingSite.site,
        section,
        index_url: indexUrl,
        title,
        description: '',
        created_at: nowMs(),
      });
      updateSiteConfig(db, existingSite.site, JSON.stringify(nextConfig));
      replaceSitemapSources(db, existingSite.site, reconciled);
      committedInventory = listSitemapSources(db, existingSite.site);
      sitemapSetupSummary(log, committedInventory, sitemapLanguages, liveHasSelection, emit, inventoryState);
      emit?.({ stage: 'registration' });
    })();
    log.push(`Registered section '${section}' on existing site '${existingSite.site}' (index: ${indexUrl})`);
    return { site: existingSite.site, section, newDomain: false, log, sitemapSources: committedInventory };
  }

  // ---- Mode A: the app realizes extraction on its own (generic adaptive
  //      discovery needs no per-site JS). Reaching here means the site is new,
  //      so the name is guaranteed non-empty (the guard above threw otherwise).
  //      There is no escalation path: when auto-discovery cannot cover the
  //      site the add fails with an actionable error and nothing is registered.
  const siteName = name as string;
  const snapshotBackends = engine === 'plain'
    ? makePaced(registrationBackends, new Set([url]))
    : backends;
  const snapshot = await buildAddSnapshot(snapshotBackends, engine, url, log, emit);
  const auto = await tryGenericAdd(
    db,
    config,
    url,
    engine,
    snapshot,
    siteName,
    advertisedSitemaps,
    log,
    articleEngines,
    { backends: registrationBackends, pacedBackends, makePaced },
    emit,
  );
  if (auto.ok) return auto.result;
  throw new AddValidationError(auto.detail, auto.reason, auto.cause, auto.phase);
}

/** Outcome of the generic auto-extraction attempt: the registered site, or
 *  the actionable reason it could not be registered (a failed attempt writes
 *  nothing back: the generated module/sidecar are removed again). */
type GenericAddOutcome =
  | { ok: true; result: AddResult }
  | { ok: false; detail: string; reason?: string; cause?: unknown; phase?: AddTerminalPhase };

/**
 * App-authored site: probe the fetched page, generate a thin generic
 * module + an adaptive profile, dry-run, and commit.
 */
async function tryGenericAdd(
  db: Db,
  config: AppConfig,
  url: string,
  engine: EngineName,
  snapshot: AddSnapshot,
  name: string,
  advertisedSitemaps: string[],
  log: string[],
  articleEngines: EngineName[],
  { backends, pacedBackends, makePaced }: {
    backends: Backends;
    pacedBackends: Backends;
    makePaced: (backends: Backends) => Backends;
  },
  onEvent?: (event: AddEvent) => void,
): Promise<GenericAddOutcome> {
  onEvent?.({ stage: 'feed-profile' });
  const section = deriveSectionId(url);
  const indexUrl = optionalIndexUrl(url, section);
  let base = deriveBaseIdent(url);
  if (!isValidIdentifier(base)) base = 'site';
  let ident = base;
  for (let n = 2; getSite(db, ident) || RESERVED.has(ident) || existsSync(join(ROOT, 'sites', `${ident}.ts`)); n++) {
    ident = `${base}-${n}`;
  }

  const modulePath = `sites/${ident}.ts`;
  writeFileSync(join(ROOT, modulePath), genericModuleSource(ident), 'utf8');
  const sidecar = profileFromSnapshot({
    html: snapshot.html,
    url,
    title: snapshot.title,
    max: config.defaults.discover_max,
    defaultMax: config.defaults.discover_max,
    follow: config.defaults.follow,
    followDepth: config.defaults.follow_depth,
    defaultFollow: config.defaults.follow,
    defaultFollowDepth: config.defaults.follow_depth,
    followUntil404: config.defaults.follow_until_404,
    defaultFollowUntil404: config.defaults.follow_until_404,
  });
  const configFile = join(ROOT, 'sites', `${ident}.config.json`);
  writeFileSync(configFile, JSON.stringify(sidecar, null, 2), 'utf8');

  // The sidecar FILE stays authoring-owned (profile knobs only); the
  // robots-advertised sitemap URLs are app-persisted config, merged into
  // the dry-run inputs and the stored config_json here.
  const configJson = withAdvertisedSitemaps(sidecar, advertisedSitemaps);

  const sitemapBackoff = sitemapBackoffStore(db);
  const articleCooldown = articleCooldownStore(db);
  const articleBackendsFor = (targetUrl: string): Backends =>
    articleBackendsForCandidate(
      backends,
      {
        cooldown: articleCooldown,
        url: targetUrl,
        onPublisherRetry: (info) =>
          onEvent?.({ stage: 'provider-retry', provider: info.provider, status: 429, waitSeconds: info.waitSeconds }),
      },
      makePaced,
    );

  const sectionRef: SectionRef = { section, indexUrl };
  const sitemapStore = createMemorySitemapStore([], 'setup');
  const sitemapProbeCache = new Map<string, SitemapProbeRecord>();
  const sitemapLanguages = resolveSitemapLanguages(config);
  const urlBlacklist = resolveUrlBlacklist(config, configJson);
  const skipUrlPatterns = resolveSkipUrlPatterns(config, configJson);
  try {
    await dryRun({
      site: ident,
      modulePath,
      section: sectionRef,
      configInputs: configJson,
      backends: pacedBackends,
      articleBackendsFor,
      logBuf: log,
      engine,
      articleEngines,
      urlBlacklist,
      skipUrlPatterns,
      minCandidates: 3,
      discoverMax: config.defaults.discover_max,
      follow: config.defaults.follow,
      followDepth: config.defaults.follow_depth,
      followUntil404: config.defaults.follow_until_404,
      sitemapStore,
      sitemapProbeCache,
      sitemapLanguages,
      sitemapBackoff,
      onEvent,
    });
  } catch (e) {
    onEvent?.({ stage: 'dry-run-failed' });
    if (e instanceof LocalDispatchCooldownError) {
      rmSync(join(ROOT, modulePath), { force: true });
      rmSync(configFile, { force: true });
      throw e;
    }
    let why: string;
    if (e instanceof DryRunInsufficientCandidatesError) {
      log.push(`auto-extraction found only ${e.count} candidate(s)`);
      why = e.message;
    } else {
      log.push(`auto-extraction dry-run failed: ${String(e)}`);
      why = String(e).replace(/^Error:\s*/, '');
    }
    rmSync(join(ROOT, modulePath), { force: true });
    rmSync(configFile, { force: true });
    return {
      ok: false,
      detail: discoveryFailureDetail(url, log, why),
      cause: e,
      ...(e instanceof DryRunInsufficientCandidatesError
        ? { reason: 'fewer than three candidate articles found', phase: 'dry-run-validation' as const }
        : {}),
    };
  }

  // Bounded inventory + sample validation (no article crawling): list every
  // advertised/conventional source, probe a bounded sample (roots + BOTH ends
  // of each index's document order, plus any evidence the dry run already
  // cached), and auto-select qualified article sources — verified, credible
  // article dates, configured languages. Unqualified/newly discovered
  // sources stay unchecked candidates for the operator.
  const inventoryCtx = dryRunContext(
    configJson,
    section,
    log,
    engine,
    config.defaults.discover_max,
    config.defaults.follow,
    config.defaults.follow_depth,
    config.defaults.follow_until_404,
    undefined,
    {
      store: sitemapStore,
      probeCache: sitemapProbeCache,
      languages: sitemapLanguages,
      backoff: sitemapBackoff,
    },
  );
  onEvent?.({ stage: 'sitemap-check' });
  let inventory: SitemapSourceRecord[] = [];
  let inventoryState: 'partial' | 'throttled' | undefined;
  try {
    inventory = await discoverSitemapInventory({
      ctx: inventoryCtx,
      backends: pacedBackends,
      section: sectionRef,
      config: configJson,
      store: sitemapStore,
      languages: sitemapLanguages,
      autoSelect: true,
    });
  } catch (e) {
    // A 429 during the inventory pass must not undo a successful dry run;
    // the sources probed so far are still persisted below.
    inventoryState = isSitemapThrottledError(e) ? 'throttled' : 'partial';
    log.push(`sitemap inventory warning: ${String((e as Error)?.message ?? e)}`);
    inventory = await sitemapStore.listSources();
  }
  sitemapSetupSummary(log, inventory, sitemapLanguages, true, onEvent, inventoryState);

  // Feed name is user-provided (mandatory) — never lifted from the page. The
  // sidecar/snapshot title stays available as context only.
  const title = name.trim() || prettify(ident);
  onEvent?.({ stage: 'registration' });
  insertSite(db, {
    site: ident,
    url: new URL(url).origin,
    title,
    description: (sidecar.description as string) || '',
    schedule: config.defaults.schedule,
    config_json: JSON.stringify(configJson),
    module_path: modulePath,
    private: 0,
    created_at: nowMs(),
  });
  insertSection(db, {
    site: ident,
    section,
    index_url: indexUrl,
    title: prettify(section),
    description: '',
    created_at: nowMs(),
  });
  replaceSitemapSources(db, ident, inventory);
  log.push(`Registered site '${ident}' with auto-extracted template (section '${section}', index ${indexUrl})`);
  return { ok: true, result: { site: ident, section, newDomain: true, log, sitemapSources: inventory } };
}

function formatLogArg(arg: unknown): string {
  if (arg && typeof arg === 'object') {
    return Object.entries(arg as Record<string, unknown>)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' ');
  }
  return String(arg);
}

/** Send shared request-pacing diagnostics to the Add log. */
function rateLimitLogger(log: string[]): Logger {
  return {
    info: (...a) => log.push(a.map(formatLogArg).join(' ')),
    warn: (...a) => log.push(a.map(formatLogArg).join(' ')),
    error: (...a) => log.push('[add:error] ' + a.map(formatLogArg).join(' ')),
    debug: () => {},
  };
}

interface SitemapVerdict {
  priority: number;
  text: string;
}

function classifySitemapLogLine(line: string): SitemapVerdict | null {
  const msgAt = line.indexOf('sitemap: ');
  if (msgAt === -1) return null;
  const msg = line.slice(msgAt + 'sitemap: '.length);
  if (msg.startsWith('all sitemap sources exhausted')) return null;
  const urlMatch = line.slice(0, msgAt).match(/(?:^|\s)url=(\S+)/);
  const probedUrl = urlMatch ? urlMatch[1] : null;
  const subject = probedUrl ?? 'the sitemap probe';
  if (msg.startsWith('discovered candidates')) {
    return {
      priority: 0,
      text: `${subject} yielded article candidates; the failure came after sitemap discovery`,
    };
  }
  if (msg.startsWith('no usable article URLs')) {
    return {
      priority: 1,
      text: `${subject} exists but yielded no usable article URLs for this section`,
    };
  }
  if (msg.startsWith('location unusable')) {
    return {
      priority: 2,
      text: `${subject} exists but could not be used for discovery`,
    };
  }
  if (msg.startsWith('section entries exceed the entry cap')) {
    return { priority: 2, text: `${subject} exists but exceeded the sitemap entry cap` };
  }
  if (msg.startsWith('persisted sitemap URL is not same-origin')) {
    return {
      priority: 2,
      text: `the persisted sitemap ${probedUrl ?? ''} was skipped because it is not same-origin`,
    };
  }
  if (msg.startsWith('HTTP 429 — per-host backoff recorded')) {
    return {
      priority: 2,
      text: `${subject} answered HTTP 429 (rate limited); no further sitemap probes and no listing fallback ran`,
    };
  }
  if (msg.startsWith('child fetch failed') || msg.startsWith('child is not a recognizable sitemap')) {
    return {
      priority: 3,
      text: `the sitemap index child ${probedUrl ?? ''} could not be fetched or parsed`,
    };
  }
  if (msg.startsWith('no sitemap at this location')) {
    return { priority: 4, text: 'the site publishes no /sitemap.xml, /sitemap_index.xml, or /wp-sitemap.xml' };
  }
  return { priority: 5, text: 'the sitemap probe recorded no verdict' };
}

/**
 * Actionable failure detail for a generic add that could not cover the site.
 * Classifies each concrete source outcome from the discovery log so the
 * reported verdict names the actual probe that failed.
 */
function discoveryFailureDetail(url: string, log: string[], why: string): string {
  let best: SitemapVerdict | null = null;
  for (const line of log) {
    const verdict = classifySitemapLogLine(line);
    if (!verdict) continue;
    if (!best || verdict.priority <= best.priority) best = verdict;
  }
  const sitemap = best ? best.text : 'the sitemap probe recorded no verdict';
  return (
    `auto-discovery could not register ${url}: ${why}. ` +
    `Sitemap: ${sitemap}. ` +
    `Nothing was registered. Retry with a section URL that lists articles directly, ` +
    `or check that the site serves its pages and sitemaps to plain HTTP clients.`
  );
}

/**
 * `rssify add <channel-url>` for the youtube-channel source type (no
 * generic discovery):
 *  1. resolve the UC… channel id — from the URL (`/channel/UC…`) or from the
 *     fetched channel page (`/@handle` → canonical link / channelId field);
 *  2. validate the channel's native Atom feed (the polled source);
 *  3. commit one site row (config_json: the channel id + an explicit-source
 *     extract block that disables the URL blacklist and the engine cascade)
 *     and a single 'videos' section pointing at the feed URL;
 *  4. best-effort dry run (discover + parse one video, exercising the
 *     transcript + LLM path) — a failure only warns: the video description
 *     is the designed fallback, so the add stands on the validated feed.
 */
async function youtubeChannelAdd(
  db: Db,
  config: AppConfig,
  url: string,
  name: string,
  log: string[],
  onEvent?: (event: AddEvent) => void,
): Promise<AddResult> {
  log.push('add: YouTube channel URL — creating an explicit `youtube-channel` source (no generic discovery)');
  const backends = buildBackends(config);

  const detected = detectYouTubeChannelUrl(url)!;
  let channelId = detected.channelId;
  let handle = detected.handle;
  const alreadyRegistered = (existingSite: string): AddResult => {
    log.push(`add: channel ${channelId} is already registered as site '${existingSite}' — no duplicate created`);
    return { site: existingSite, section: 'videos', newDomain: false, log };
  };
  const registered = channelId ? findYouTubeChannelSite(db, channelId) : undefined;
  if (registered) return alreadyRegistered(registered);

  if (!channelId) {
    onEvent?.({ stage: 'channel-resolve' });
    log.push(`add: fetching channel page ${url} …`);
    try {
      const html = await backends.plain.fetch(url);
      channelId = extractChannelId(url, html);
      if (!handle) handle = extractChannelHandle(html);
    } catch (e) {
      throw new AddValidationError(`could not resolve the channel id (UC…) from ${url}: ${String(e)}`, 'could not resolve the channel ID', e);
    }
  }
  if (!channelId) throw new AddValidationError(`no channel id (UC…) found at ${url}`, 'no channel ID found');
  log.push(`add: channel ${channelId}${handle ? ` (${handle})` : ''}`);
  onEvent?.({ stage: 'registration-check' });

  const existingChannel = findYouTubeChannelSite(db, channelId);
  if (existingChannel) return alreadyRegistered(existingChannel);
  if (!name) {
    throw new AddValidationError(
      'a display name is required for a new YouTube channel feed — pass it with --name (e.g. `rssify add https://www.youtube.com/@handle --name "My Channel"`)',
      'a display name is required for a new channel feed',
    );
  }

  const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
  log.push(`add: checking the channel feed ${feedUrl}`);
  onEvent?.({ stage: 'channel-feed-check' });
  let feed: ChannelFeed;
  try {
    const xml = await backends.plain.fetch(feedUrl, {
      headers: { accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8' },
    });
    feed = parseChannelFeed(xml);
  } catch (e) {
    throw new AddValidationError(`could not fetch the channel feed: ${String(e)}`, 'could not read the channel feed', e);
  }
  if (feed.videos.length === 0) {
    throw new AddValidationError(`the channel feed has no video entries (${feed.feedTitle || channelId})`, 'the channel feed has no video entries');
  }
  const channelName = feed.authorName;
  log.push(`add: feed OK — ${feed.videos.length} video(s), channel "${channelName}"`);

  // Site id: youtube-<handle> (or the lowercased channel id), deduped.
  let base = handle ? slugify(handle.replace(/^@/, '')) : slugify(channelId.toLowerCase());
  if (!isValidIdentifier(base)) base = 'channel';
  let ident = `youtube-${base}`;
  for (
    let n = 2;
    getSite(db, ident) || RESERVED.has(ident) || existsSync(join(ROOT, 'sites', `${ident}.ts`));
    n++
  ) {
    ident = `youtube-${base}-${n}`;
  }

  const sectionRef: SectionRef = { section: 'videos', indexUrl: feedUrl };
  const configJson: Record<string, unknown> = {
    // 'youtube-channel' (not 'generic') → runSiteScrape's reprofile
    // self-heal and the generic reprocess/reprofile commands never rewrite
    // this module: it is an explicit source, not a scraped site.
    template: YOUTUBE_CHANNEL_TEMPLATE,
    youtube: { channelId, handle: handle ?? null, name: channelName },
    // Explicit source: no URL blacklist (the items ARE this channel's watch
    // pages — the global youtube.com default would skip all of them), and a
    // single plain engine (no cascade re-fetching a watch page whose body is
    // an LLM summary).
    extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] },
  };

  onEvent?.({ stage: 'registration' });
  insertSite(db, {
    site: ident,
    url: `https://www.youtube.com/channel/${channelId}`,
    title: name,
    description: `YouTube channel: ${channelName} (${channelId})`,
    schedule: config.defaults.schedule,
    config_json: JSON.stringify(configJson),
    module_path: YOUTUBE_CHANNEL_MODULE,
    private: 0,
    created_at: nowMs(),
  });
  insertSection(db, {
    site: ident,
    section: 'videos',
    index_url: feedUrl,
    title: 'Videos',
    description: '',
    created_at: nowMs(),
  });
  log.push(`Registered YouTube channel site '${ident}' (module ${YOUTUBE_CHANNEL_MODULE})`);
  onEvent?.({ stage: 'registered' });

  // Best-effort dry run: exercises the transcript + LLM path for one video.
  // A failure only warns — the video description is the designed fallback.
  try {
    const dry = await dryRun({
      site: ident,
      modulePath: YOUTUBE_CHANNEL_MODULE,
      section: sectionRef,
      configInputs: configJson,
      backends,
      logBuf: log,
      engine: config.defaults.engine,
      articleEngines: ['plain'],
      urlBlacklist: [],
      skipUrlPatterns: [],
      discoverMax: config.defaults.discover_max,
      follow: config.defaults.follow,
      followDepth: config.defaults.follow_depth,
      followUntil404: config.defaults.follow_until_404,
      llm: resolveLlmEndpoints(config, configJson),
      onEvent,
    });
    log.push(`dry run: parsed "${dry.article.title}" (${dry.article.html.length} chars)`);
  } catch (e) {
    if (e instanceof DryRunDeferredError) {
      // The channel's newest videos are deferred (upcoming premieres/streams):
      // a registered source is fine — it indexes them once they are playable.
      log.push(`dry run: ${String(e)} — the new video(s) will be indexed once they are playable`);
    } else {
      log.push(`dry run warning: ${String(e)}`);
    }
  }

  return { site: ident, section: 'videos', newDomain: true, log };
}

function deriveBaseIdent(url: string): string {
  const host = new URL(url).hostname.replace(/^www\./i, '');
  // Use the registrable domain (last two labels), not the subdomain:
  // investor.visa.com -> visa, finance.yahoo.com -> yahoo, thepaypers.com -> thepaypers.
  const labels = host.split('.');
  const main = labels.length > 2 ? labels.slice(-2)[0] : labels[0];
  return slugify(main || host) || 'site';
}

function findYouTubeChannelSite(db: Db, channelId: string): string | undefined {
  const rows = db.prepare('SELECT site, config_json FROM sites').all() as { site: string; config_json: string }[];
  for (const row of rows) {
    try {
      const cfg = JSON.parse(row.config_json || '{}') as Record<string, unknown>;
      const youtube = cfg['youtube'] as Record<string, unknown> | undefined;
      if (youtube && youtube['channelId'] === channelId) return row.site;
    } catch {
      /* malformed config_json cannot identify a channel */
    }
  }
  return undefined;
}

function findSiteForUrl(db: Db, url: string): { site: string; module_path: string; config_json: string } | undefined {
  const origin = new URL(url).origin;
  const sites = db.prepare('SELECT * FROM sites').all() as { site: string; url: string; module_path: string; config_json: string }[];
  return sites.find((s) => s.url === origin || s.url === origin + '/') as
    | { site: string; module_path: string; config_json: string }
    | undefined;
}

function prettify(id: string): string {
  return id
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}


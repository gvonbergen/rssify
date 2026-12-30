import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  addItemSection,
  articleCooldownStore,
  finishRun,
  getSection,
  getSite,
  insertItem,
  insertRun,
  itemBelongsToSite,
  kvDel,
  kvGet,
  kvSet,
  listSections,
  parseSiteConfig,
  sitemapBackoffStore,
  sitemapStore,
  updateSiteLastScrape,
  type Db,
  type ScrapeQuality,
  type SiteRow,
} from './db.ts';
import type { AppConfig } from './config.ts';
import { firecrawlConfigured, hasFirecrawlApiKey, resolveBoilerplateMarkers, resolveSitemapLanguages } from './config.ts';
import { buildBackends } from './backends/index.ts';
import { fetchRawArticle } from './articleFetch.ts';
export { buildBackends };
import { absolutize, extractMetadata, inspectStory, storyTitleKey, stripAdBlocks, stripBoilerplateBlocks, textFromHtml, withHeroImage } from './clean.ts';
import { cleanHtmlAsync } from './cleanRunner.ts';
import { load } from 'cheerio';
import { isEligiblePublishedDate, normalizeUrl, sha1, nowMs } from './util.ts';
import { GOOGLE_ALERTS_SITE } from './googleAlerts.ts';
import { LocalDispatchCooldownError } from './contract.ts';
import { ROOT, siteLogger, type Logger } from './logger.ts';
import { choosePublishedDate } from './extract/generic.ts';
import { reprofileSite, GENERIC_TEMPLATE, YOUTUBE_CHANNEL_TEMPLATE } from './extract/profile.ts';
import type {
  Article,
  Backends,
  DiscoveredItem,
  FetchCascade,
  ScraperContext,
  SiteScraper,
  SitemapStore,
} from './contract.ts';
import {
  ArticleDeferredError,
  articleBackendsForCandidate,
  isArticleDeferredError,
} from './backends/article-retry.ts';
import { resolveArticleEngines, type EngineName } from './engines.ts';
import { resolveLlmEndpoints } from './llm.ts';
import { looksLikeJunkBody } from './quality.ts';
import {
  matchSkipPatterns,
  matchUrlBlacklist,
  resolveSkipUrlPatterns,
  resolveUrlBlacklist,
} from './skip.ts';

/** Cache of loaded scraper module instances, keyed by site (with mtime bust). */
async function loadScraper(site: string, modulePath: string): Promise<SiteScraper> {
  const abs = resolve(ROOT, modulePath);
  const url = pathToFileURL(abs).href ;
  const mod = await import(url);
  const scraper: SiteScraper = mod.default ?? mod;
  if (!scraper || typeof scraper.discover !== 'function' || typeof scraper.parse !== 'function') {
    throw new Error(`Module ${modulePath} does not implement discover() and parse()`);
  }
  return scraper;
}

export function makeContext(
  db: Db,
  site: string,
  config: AppConfig,
  section: string,
  engine?: string,
): ScraperContext {
  const row = getSite(db, site);
  let configInputs: Record<string, unknown> = {};
  try {
    configInputs = JSON.parse(row?.config_json ?? '{}');
  } catch {
    configInputs = {};
  }
  const log: Logger = siteLogger(site).child({ section });
  // Lazy per-context known-URL set: sitemap discovery uses it to rotate past
  // already-stored entries so capped/undated unseen URLs are not starved.
  let knownUrls: Promise<Set<string>> | null = null;
  const loadKnownUrls = (): Promise<Set<string>> => {
    if (!knownUrls) {
      knownUrls = Promise.resolve().then(() => {
        const rows = db.prepare('SELECT url FROM items WHERE site=?').all(site) as { url: string }[];
        const set = new Set<string>();
        for (const row of rows) {
          try {
            const norm = normalizeUrl(row.url).replace(/\/+$/, '');
            set.add(norm);
            set.add(norm + '/');
          } catch {
            /* ignore malformed stored URLs */
          }
        }
        return set;
      });
    }
    return knownUrls;
  };
  return {
    logger: log,
    config: configInputs,
    kv: {
      get: async (key) => kvGet(db, site, key),
      set: async (key, value) => kvSet(db, site, key, value),
      del: async (key) => kvDel(db, site, key),
    },
    sitemapBackoff: sitemapBackoffStore(db),
    sitemapStore: sitemapStore(db, site),
    sitemapLanguages: resolveSitemapLanguages(config),
    isKnownUrl: async (url: string) => {
      const set = await loadKnownUrls();
      try {
        const norm = normalizeUrl(url).replace(/\/+$/, '');
        return set.has(norm) || set.has(norm + '/');
      } catch {
        return false;
      }
    },
    engine: engine ?? config.defaults.engine,
    discoverMax: config.defaults.discover_max,
    follow: config.defaults.follow,
    followDepth: config.defaults.follow_depth,
    followUntil404: config.defaults.follow_until_404,
    waitMs: config.defaults.wait_ms,
    llm: resolveLlmEndpoints(config, configInputs),
  };
}

function parseIso(iso?: string): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

// --- Per-site random scrape delay + rate-limit logging ---
export interface DelayBand {
  lowerMs: number;
  upperMs: number;
}

/**
 * Effective delay band for a site (ms): the site's config_json `scrape_delay`
 * overrides the instance-wide `defaults.scrape_delay`. 0 = no delay.
 */
export function delayBandMs(
  siteConfig: Record<string, unknown> | undefined,
  globalDefault: AppConfig['defaults']['scrape_delay'],
): DelayBand {
  const toMs = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
  };
  let lower = toMs(globalDefault?.lower_sec);
  let upper = toMs(globalDefault?.upper_sec);
  const sc = siteConfig?.['scrape_delay'];
  if (sc && typeof sc === 'object') {
    const s = sc as Record<string, unknown>;
    if (s.lower_sec !== undefined) lower = toMs(s.lower_sec);
    if (s.upper_sec !== undefined) upper = toMs(s.upper_sec);
  }
  if (upper < lower) [upper, lower] = [lower, upper];
  return { lowerMs: lower, upperMs: upper };
}

function randomMs(lowerMs: number, upperMs: number): number {
  if (upperMs <= lowerMs) return lowerMs;
  return lowerMs + Math.floor(Math.random() * (upperMs - lowerMs + 1));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Likely rate-limiter responses (429/403/etc.) or mention of throttling. */
function isThrottle(msg: string): boolean {
  if (/\b(403|420|429|503|529)\b/.test(msg)) return true;
  return /rate.?limit|throttl|too many requests|retry[- ]after/i.test(msg);
}

/** Pull the HTTP status out of an error message without tripping over
 *  IPs/ports (e.g. "plain fetch http://127.0.0.1:65292/a -> 429"). */
function extractStatus(msg: string): string | undefined {
  const m = msg.match(/->\s*(\d{3})\s*$/);
  if (m) return m[1];
  return (msg.match(/\b[45]\d\d\b/g) || []).at(-1);
}

/** Shared pre-request delay for backend calls and plain Add preflight. */
export function requestPacer(band: DelayBand, log: Pick<Logger, 'info'>, privateUrls?: ReadonlySet<string>) {
  return async (url: string): Promise<number> => {
    const ms = randomMs(band.lowerMs, band.upperMs);
    if (ms > 0) {
      log.info(
        { url: privateUrls?.has(url) ? '[private feed URL]' : url, delayMs: ms, lowerMs: band.lowerMs, upperMs: band.upperMs },
        'rate-limit: sleeping before request',
      );
      await sleep(ms);
    }
    return ms;
  };
}

/**
 * Wrap the backends handed to a module so every request is preceded by a random
 * sleep in the site's band and each outcome is logged (delay, latency, bytes,
 * status). Throttling responses surface as warnings so you can tune the band.
 */
export function withRateLimit(
  backends: Backends,
  band: DelayBand,
  site: string,
  log: Pick<Logger, 'info' | 'warn'>,
  privateUrls?: ReadonlySet<string>,
): Backends {
  if (band.lowerMs <= 0 && band.upperMs <= 0) return backends;

  const before = requestPacer(band, log, privateUrls);
  const after = (url: string, ms: number, ok: boolean, extra: Record<string, unknown>, err?: unknown) => {
    const msg = String(extra.err ?? '');
    const status = extractStatus(msg);
    if (privateUrls?.has(url)) {
      url = '[private feed URL]';
      if (!ok) extra = { ...extra, err: 'Private feed request failed' };
    }
    if (!ok && err instanceof LocalDispatchCooldownError) {
      log.info({ url, delayMs: ms, ...extra }, 'rate-limit: request skipped — host cooldown active');
    } else if (extra.deferred === true) {
      const { deferred: _deferred, deferredReason, ...rest } = extra;
      log.info(
        { url, delayMs: ms, ...rest },
        deferredReason === 'exhausted'
          ? 'rate-limit: request skipped — already exhausted in this run'
          : 'rate-limit: request deferred — host cooldown active',
      );
    } else if (!ok && isThrottle(msg)) {
      log.warn(
        { url, status, delayMs: ms, ...extra },
        'rate-limit: likely throttled — consider raising the scrape_delay band',
      );
    } else {
      log.info({ url, status, delayMs: ms, ...extra }, ok ? 'rate-limit: request ok' : 'rate-limit: request failed');
    }
  };

  const wrapFetch =
    (inner: (url: string, opts?: unknown) => Promise<string>) =>
    async (url: string, opts?: unknown): Promise<string> => {
      const ms = await before(url);
      const t0 = Date.now();
      try {
        const res = await inner(url, opts);
        after(url, ms, true, { latencyMs: Date.now() - t0, bytes: res.length });
        return res;
      } catch (e) {
        after(url, ms, false, {
          latencyMs: Date.now() - t0,
          err: String((e as Error)?.message ?? e),
          ...(isArticleDeferredError(e)
            ? { deferred: true, ...(e.reason === 'exhausted' ? { deferredReason: 'exhausted' } : {}) }
            : {}),
        }, e);
        throw e;
      }
    };

  const wrapHtmlResult =
    <T extends { html: string }>(inner: (url: string, opts?: unknown) => Promise<T>) =>
    async (url: string, opts?: unknown): Promise<T> => {
      const ms = await before(url);
      const t0 = Date.now();
      try {
        const res = await inner(url, opts);
        after(url, ms, true, { latencyMs: Date.now() - t0, bytes: res.html?.length ?? 0 });
        return res;
      } catch (e) {
        after(url, ms, false, {
          latencyMs: Date.now() - t0,
          err: String((e as Error)?.message ?? e),
          ...(isArticleDeferredError(e)
            ? { deferred: true, ...(e.reason === 'exhausted' ? { deferredReason: 'exhausted' } : {}) }
            : {}),
        }, e);
        throw e;
      }
    };
  const plain: Backends['plain'] = {
    fetch: wrapFetch((u, o) => backends.plain.fetch(u, o as never)),
  };
  if (typeof backends.plain.fetchDocument === 'function') {
    plain.fetchDocument = wrapHtmlResult((u, o) => backends.plain.fetchDocument!(u, o as never));
  }
  if (typeof backends.plain.fetchConditional === 'function') {
    plain.fetchConditional = async (url, opts) => {
      const ms = await before(url);
      const t0 = Date.now();
      try {
        const res = await backends.plain.fetchConditional!(url, opts);
        after(url, ms, true, { latencyMs: Date.now() - t0, bytes: res.body?.length ?? 0 });
        return res;
      } catch (e) {
        after(url, ms, false, { latencyMs: Date.now() - t0, err: String((e as Error)?.message ?? e) }, e);
        throw e;
      }
    };
  }
  const camofox: Backends['camofox'] = {
    fetch: wrapFetch((u, o) => backends.camofox.fetch(u, o as never)),
  };
  if (typeof backends.camofox.fetchDocument === 'function') {
    camofox.fetchDocument = wrapHtmlResult((u, o) => backends.camofox.fetchDocument!(u, o as never));
  }
  return {
    camofox,
    firecrawl: {
      scrape: wrapHtmlResult((u, o) => backends.firecrawl.scrape(u, o as never)),
    },
    plain,
  } as Backends;
}

function normalizeEmissionUrl(url: string): string {
  try {
    return normalizeUrl(url);
  } catch {
    return url;
  }
}

function exhaustedUrlKey(url: string): string {
  let normalized: string;
  try {
    normalized = normalizeUrl(url);
  } catch {
    return url;
  }
  try {
    const parsed = new URL(normalized);
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return parsed.toString();
  } catch {
    return normalized;
  }
}

async function restoreBlockedEmissions(
  store: SitemapStore,
  blocked: Map<string, number>,
): Promise<void> {
  if (blocked.size === 0) return;
  const wanted = new Map<string, number>();
  for (const [url, prior] of blocked) wanted.set(normalizeEmissionUrl(url), prior);
  for (const source of await store.listSources()) {
    if (!source.selected) continue;
    const entries = await store.getEntries(source.url);
    let changed = false;
    for (const entry of entries) {
      const key = normalizeEmissionUrl(entry.url);
      if (!wanted.has(key)) continue;
      const target = wanted.get(key) ?? 0;
      if (entry.lastEmittedAt !== target) {
        entry.lastEmittedAt = target;
        changed = true;
      }
    }
    if (changed) await store.replaceEntries(source.url, entries);
  }
}

interface ScrapeResult {
  status: 'ok' | 'error' | 'partial';
  discovered: number;
  newItems: number;
  error: string | null;
}

/** Minimum cleaned-body length (chars) for an extraction to count as "good". */
const MIN_QUALITY_BODY = 200;
/** Picture-item gate: cleaned text below this length can still be a photo card. */
const PICTURE_ITEM_MAX_TEXT = 500;
/** A paragraph counts as substantial text at this many chars. */
const PICTURE_ITEM_MIN_PARA = 80;
/** Below this share of substantial paragraphs, a short image page is a photo card. */
const PICTURE_ITEM_MAX_RATIO = 0.7;
/** Re-probe the site profile at most this often (self-correction guard). */
const REPROFILE_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * Run a scrape for one site (optionally restricted to one section).
 * Serializes per-site with an in-flight guard. Returns summary stats.
 */
export async function runSiteScrape(
  db: Db,
  config: AppConfig,
  site: string,
  section?: string,
): Promise<ScrapeResult | null> {
  if (inflight.has(site)) {
    siteLogger(site).warn('scrape skipped: another run already in flight');
    return null;
  }
  const row = getSite(db, site);
  if (!row) return null;

  inflight.add(site);
  const startedAt = nowMs();
  const runId = insertRun(db, site, startedAt);
  const log = siteLogger(site);

  let discovered = 0;
  let newItems = 0;
  let status: ScrapeResult['status'] = 'ok';
  const errors: string[] = [];
  // Run summary for the dashboard: how many candidate articles were
  // attempted and how many were retrieved/parsed successfully (per section,
  // summed).
  let attempts = 0;
  let succeeded = 0;
  const quality: ScrapeQuality = { parsed: 0, bodyGood: 0, dateGood: 0 };

  try {
    const scraper = await loadScraper(site, row.module_path);
    let siteCfg: Record<string, unknown> = {};
    try {
      siteCfg = JSON.parse(row.config_json ?? '{}');
    } catch {
      siteCfg = {};
    }
    const band = delayBandMs(siteCfg, config.defaults.scrape_delay);
    // Config-driven fetch-cascade order for DESTINATION ARTICLE PAGES: the
    // primary engine fetches first, and on failure (or a near-empty cleaned
    // extraction, advanced inside persistArticle) the next configured engine
    // takes over. Discovery is NOT cascaded and NOT priority-driven — index/
    // listing pages keep the legacy single `defaults.engine` (the browser
    // default that pre-dates the cascade), so existing sites whose listing
    // pages need a rendered browser keep working; Google Alerts Atom feed
    // discovery is hardcoded plain HTTP in its module.
    const youtubeChannel = siteCfg.template === YOUTUBE_CHANNEL_TEMPLATE;
    const resolvedEngines = youtubeChannel
      ? { engines: ['plain'] as EngineName[], error: null as string | null }
      : resolveArticleEngines(config, siteCfg);
    const engines = resolvedEngines.engines;
    log.info({ engines }, 'fetch cascade: engine priority for article pages');
    if (resolvedEngines.error) {
      log.error({ engines }, resolvedEngines.error);
      status = 'error';
      errors.push(resolvedEngines.error);
      return { status, discovered, newItems, error: errors[0] ?? null };
    }
    // Configurable source-URL skip rules (checked BEFORE any fetch):
    //  - url_blacklist — host-pattern skip list (YouTube by default);
    //  - skip_url_patterns — narrow non-article destination filter.
    // Both are logged with the matched entry/pattern so the skip semantics
    // are observable, and are overridable per site (extract.urlBlacklist /
    // extract.skipUrlPatterns replace the global lists).
    const urlBlacklist = resolveUrlBlacklist(config, siteCfg);
    const skipPatterns = resolveSkipUrlPatterns(config, siteCfg);
    if (band.upperMs > 0) {
      log.info(
        { site, lowerMs: band.lowerMs, upperMs: band.upperMs },
        'rate-limit: random scrape delay enabled',
      );
    }
    const cooldown = articleCooldownStore(db);
    const rawBackends = buildBackends(config, log);
    const sections = section
      ? [getSection(db, site, section)].filter((x): x is NonNullable<typeof x> => !!x)
      : listSections(db, site);
    const privateUrls = site === GOOGLE_ALERTS_SITE ? new Set(sections.map((sec) => sec.index_url)) : undefined;
    const paceArticle = (b: Backends): Backends => withRateLimit(b, band, site, log, privateUrls);
    const backends: Backends = paceArticle(rawBackends);
    const runtimeSitemapStore = sitemapStore(db, site);

    if (section && sections.length === 0) {
      log.warn(`unknown section '${section}' on site '${site}' — register it first with \`rssify add <section-index-url>\``);
      status = 'error';
      errors.push(`unknown section '${section}'`);
      return { status, discovered, newItems, error: errors[0] ?? null };
    }

    if (sections.length === 0) {
      log.warn('no sections to scrape');
      status = 'error';
      errors.push('no sections registered');
      return { status, discovered, newItems, error: errors[0] ?? null };
    }

    const exhaustedUrls = new Set<string>();
    const deferredEmissionUrls = new Set<string>();
    for (const sec of sections) {
      const secLog = siteLogger(site).child({ section: sec.section });
      const blockedUrls = new Map<string, number>();
      let candidates: DiscoveredItem[];
      try {
        const ctx = makeContext(db, site, config, sec.section);
        ctx.isExhaustedUrl = (url: string) => exhaustedUrls.has(exhaustedUrlKey(url));
        candidates = await scraper.discover(ctx, backends, {
          section: sec.section,
          indexUrl: sec.index_url,
        });
      } catch (e) {
        const error = privateUrls?.has(sec.index_url) ? 'Could not read the private Google Alerts feed' : String(e);
        secLog.error({ err: error }, 'discover failed');
        errors.push(`discover[${sec.section}]: ${error}`);
        status = 'partial';
        continue;
      }
      discovered += candidates.length;
      secLog.info({ candidates: candidates.length }, 'discovered candidates');

      if (candidates.length === 0) continue;
      secLog.info(
        { candidates: candidates.length, concurrency: config.defaults.scrape_concurrency },
        'parse phase: starting',
      );

      // Bounded concurrency of the fetch/parse step. Candidates we
      // already have are skipped BEFORE fetching — re-scrapes don't burn engine
      // credits on duplicates. persistArticle re-checks after parse (canonical
      // may differ); this is just the cheap fast path.
      const fresh: { cand: DiscoveredItem; i: number }[] = [];
      let skippedKnown = 0;
      let skippedListing = 0;
      let skippedBlacklisted = 0;
      let skippedFiltered = 0;
      let skippedDeferred = 0;
      // Safety net on top of discovery's per-section isListing(): a URL whose
      // pathname matches ANY registered section index of this site (same or
      // another section, incl. ?page= variants) is a listing page — it must
      // never be parsed as an article.
      const sectionIndexPaths = new Set(
        listSections(db, site).map((s) => {
          try {
            return new URL(s.index_url).pathname.replace(/\/+$/, '');
          } catch {
            return '';
          }
        }),
      );
      candidates.forEach((cand, i) => {
        try {
          if (sectionIndexPaths.has(new URL(cand.url).pathname.replace(/\/+$/, ''))) {
            skippedListing++;
            return;
          }
          // Blacklist + non-article pattern filter run BEFORE the dedupe scan
          // and before any fetch: a blacklisted YouTube watch page or a
          // quote/chart destination must never spend engine credits.
          const blEntry = matchUrlBlacklist(cand.url, urlBlacklist);
          if (blEntry) {
            skippedBlacklisted++;
            secLog.info({ url: cand.url, entry: blEntry }, 'blacklisted source URL — skipped before fetch');
            return;
          }
          const skipPattern = matchSkipPatterns(cand.url, skipPatterns);
          if (skipPattern) {
            skippedFiltered++;
            secLog.info({ url: cand.url, pattern: skipPattern }, 'non-article URL pattern — skipped before fetch');
            return;
          }
          const normalizedKey = exhaustedUrlKey(cand.url);
          if (exhaustedUrls.has(normalizedKey)) {
            skippedDeferred++;
            if (cand.sitemapPriorEmittedAt !== undefined) {
              blockedUrls.set(cand.url, cand.sitemapPriorEmittedAt);
            }
            return;
          }
          // Slash-insensitive: sites sometimes link the same article with and
          // without a trailing slash — either form counts as known. Both
          // spellings are checked: a listing may link "/slug" while the
          // article's canonical (and thus its stored hash) is "/slug/".
          const hs = sha1BothSlashSpellings(normalizeUrl(cand.url));
          if (hs.some((h) => itemBelongsToSite(db, site, h))) {
            skippedKnown++;
            return;
          }
        } catch {
          /* keep the candidate if its URL can't be normalized */
        }
        fresh.push({ cand, i });
      });
      if (skippedKnown > 0 || skippedListing > 0 || skippedBlacklisted > 0 || skippedFiltered > 0 || skippedDeferred > 0) {
        secLog.info(
          { skippedKnown, skippedListing, skippedBlacklisted, skippedFiltered, skippedDeferred, total: candidates.length },
          'parse: skipping already-known, listing, blacklisted, non-article or already-deferred candidates',
        );
      }
      const indexed = fresh.map(({ cand, i }) => ({ cand, i }));
      const results = await mapLimit(indexed, config.defaults.scrape_concurrency, async ({ cand, i }) => {
        const total = fresh.length;
        const t0 = Date.now();
        if (exhaustedUrls.has(exhaustedUrlKey(cand.url))) {
          if (cand.sitemapPriorEmittedAt !== undefined) {
            blockedUrls.set(cand.url, cand.sitemapPriorEmittedAt);
          }
          secLog.info({ idx: i + 1, total, url: cand.url }, 'parse: already exhausted earlier in this run — skipped');
          return {
            cand: cand.url,
            ok: false,
            inserted: 0,
            bodyGood: false,
            dateGood: false,
            paywalled: false,
            picture: false,
            deferred: true,
            dispatched: false,
          } as const;
        }
        secLog.info({ idx: i + 1, total, url: cand.url }, 'parse: fetching article');
        // --- fetch cascade, part 1 (fetch errors): try the primary engine,
        // then advance through the next configured engines on fetch failure
        // (network error, bot gate, timeout, non-2xx). The quality-triggered
        // part (empty/near-empty cleaned body) advances inside persistArticle
        // via the FetchCascade seam below. ---
        let article: Article | null = null;
        let usedIdx = -1;
        const articleBackends = youtubeChannel
          ? backends
          : articleBackendsForCandidate(
              rawBackends,
              {
                cooldown,
                url: cand.url,
                isExhaustedUrl: (url: string) => exhaustedUrls.has(exhaustedUrlKey(url)),
              },
              paceArticle,
            );
        const defer = (err: InstanceType<typeof ArticleDeferredError>) => {
          const dispatched = err.dispatched === true;
          if (dispatched) {
            exhaustedUrls.add(exhaustedUrlKey(cand.url));
            deferredEmissionUrls.add(cand.url);
          } else if (cand.sitemapPriorEmittedAt !== undefined) {
            blockedUrls.set(cand.url, cand.sitemapPriorEmittedAt);
          }
          if (err.storageError) {
            secLog.warn(
              { idx: i + 1, total, url: cand.url, err: err.storageError },
              'parse: article cooldown storage failed',
            );
          }
          secLog.info(
            {
              idx: i + 1,
              total,
              url: cand.url,
              engine: err.engine ?? 'article',
              ...(err.reason === 'exhausted' ? {} : { retryAfterMs: err.retryAfterMs }),
            },
            err.reason === 'throttle'
              ? 'parse: article fetch throttled — deferred to a later run'
              : err.reason === 'exhausted'
                ? 'parse: article skipped — already exhausted in this run'
                : 'parse: article deferred — host cooldown active',
          );
          return {
            cand: cand.url,
            ok: false,
            inserted: 0,
            bodyGood: false,
            dateGood: false,
            paywalled: false,
            picture: false,
            deferred: true,
            dispatched: err.dispatched === true,
          } as const;
        };
        let lastErr: unknown = null;
        for (let e = 0; e < engines.length; e++) {
          try {
            const ctx = makeContext(db, site, config, sec.section, engines[e]);
            article = await scraper.parse(ctx, articleBackends, cand);
            usedIdx = e;
            break;
          } catch (err) {
            if (isArticleDeferredError(err)) {
              if (!err.engine) err.engine = engines[e];
              return defer(err);
            }
            lastErr = err;
            secLog.warn(
              { idx: i + 1, total, url: cand.url, engine: engines[e], err: String(err) },
              'parse: engine fetch failed — advancing to next engine',
            );
          }
        }
        if (!article) {
          // Legacy direct firecrawl retry for bot-gated 403s. Only relevant
          // when firecrawl was NOT already tried by the cascade above (when
          // configured it is part of the engine list and already ran).
          const msg = String(lastErr);
          if (hasFirecrawlApiKey(config.backends.firecrawl) && firecrawlConfigured(config.backends.firecrawl) && !engines.includes('firecrawl') && /(->|status|HTTP)\s*403/.test(msg)) {
            try {
              const raw = await fetchRawArticle(articleBackends, 'firecrawl', cand.url);
              if (raw) {
                const rawMeta = extractMetadata(raw, cand.url);
                const fbArticle: Article = {
                  url: cand.url,
                  title: cand.hintTitle || '',
                  html: raw,
                  publishedAt: choosePublishedDate(rawMeta.publishedAt, cand.hintDate),
                  publishedAtDerived: true,
                };
                const res = await persistArticle(
                  db,
                  config,
                  site,
                  sec.section,
                  cand,
                  fbArticle,
                  articleBackends,
                  secLog,
                  undefined,
                  0,
                  'firecrawl',
                );
                secLog.info(
                  { idx: i + 1, total, url: cand.url, inserted: res.inserted, ms: Date.now() - t0 },
                  res.inserted ? 'parse: firecrawl fallback ok — new item' : 'parse: firecrawl fallback ok — duplicate',
                );
                return { cand: cand.url, ok: true, inserted: res.inserted, bodyGood: res.bodyGood, dateGood: res.dateGood, paywalled: !!res.paywalled, picture: !!res.pictureItem, dispatched: true } as const;
              }
            } catch (e2) {
              if (isArticleDeferredError(e2)) {
                if (!e2.engine) e2.engine = 'firecrawl';
                return defer(e2);
              }
              secLog.warn({ url: cand.url, err: String(e2) }, 'firecrawl fallback failed');
            }
          }
          secLog.error(
            { idx: i + 1, total, url: cand.url, err: String(lastErr), ms: Date.now() - t0 },
            'parse failed',
          );
          errors.push(`parse ${cand.url}: ${String(lastErr)}`);
          return { cand: cand.url, ok: false, inserted: 0, bodyGood: false, dateGood: false, paywalled: false, picture: false, dispatched: true } as const;
        }
        // --- fetch cascade, part 2 (quality): persistArticle advances through
        // the remaining engines when the cleaned body comes back empty or
        // near-empty. Skipped entirely for single-engine sites (no cascade —
        // exact legacy behavior). ---
        const cascade: FetchCascade | undefined = engines.length > 1
          ? {
              engines,
              startIndex: usedIdx,
              refetch: async (engine: string) => {
                const ctx = makeContext(db, site, config, sec.section, engine);
                try {
                  return await scraper.parse(ctx, articleBackends, cand);
                } catch (e) {
                  if (isArticleDeferredError(e) && !e.engine) e.engine = engine;
                  throw e;
                }
              },
            }
          : undefined;
        try {
          const res = await persistArticle(
            db,
            config,
            site,
            sec.section,
            cand,
            article,
            articleBackends,
            secLog,
            cascade,
            usedIdx,
            engines[usedIdx],
          );
          secLog.info(
            { idx: i + 1, total, url: cand.url, inserted: res.inserted, paywalled: !!res.paywalled, blacklisted: !!res.blacklisted, ms: Date.now() - t0 },
            res.blacklisted
              ? 'parse: blacklisted/non-article canonical URL — skipped'
              : res.paywalled
                ? 'parse: paywall — skipped'
                : res.skipped
                  ? 'parse: deferred by the module — skipped (retried on a later run)'
                  : res.inserted
                  ? 'parse: ok — new item'
                  : 'parse: duplicate — skipped',
          );
          return { cand: cand.url, ok: true, inserted: res.inserted, bodyGood: res.bodyGood, dateGood: res.dateGood, paywalled: !!res.paywalled, picture: !!res.pictureItem, deferred: !!res.skipped, dispatched: true } as const;
        } catch (e) {
          if (isArticleDeferredError(e)) {
            if (!e.engine) e.engine = engines[usedIdx] ?? engines[0];
            return defer(e);
          }
          secLog.error(
            { idx: i + 1, total, url: cand.url, err: String(e), ms: Date.now() - t0 },
            'parse failed',
          );
          errors.push(`parse ${cand.url}: ${String(e)}`);
          return { cand: cand.url, ok: false, inserted: 0, bodyGood: false, dateGood: false, paywalled: false, picture: false, dispatched: true } as const;
        }
      });
      if (blockedUrls.size > 0) {
        try {
          await restoreBlockedEmissions(runtimeSitemapStore, blockedUrls);
        } catch (e) {
          secLog.warn({ urls: [...blockedUrls.keys()], err: String(e) }, 'parse: could not restore blocked sitemap emissions');
        }
      }
      const { newItems: secNewItems, paywalled, pictures, deferred } = summarizeParseResults(results, quality);
      newItems += secNewItems;

      const failed = results.filter((r) => !r.ok && !r.deferred).length;
      const succeededCount = results.filter((r) => r.ok).length;
      const attemptedCount = results.filter((r) => !(r.deferred && r.dispatched === false)).length;
      attempts += attemptedCount;
      succeeded += succeededCount;
      if (failed > 0 && failed < results.length) status = 'partial';
      // Only when there WERE parse attempts: all of them failed (results is
      // empty when every candidate was skipped as already-known).
      if (results.length > 0 && failed === results.length) status = 'partial';
      secLog.info({ candidates: candidates.length, failed, paywalled, pictures, deferred }, 'section scrape complete');
    }

    if (deferredEmissionUrls.size > 0) {
      try {
        await runtimeSitemapStore.clearEmitted?.([...deferredEmissionUrls]);
      } catch (e) {
        log.warn({ urls: [...deferredEmissionUrls], err: String(e) }, 'parse: could not release deferred sitemap emissions');
      }
    }

    if (errors.length > 0 && status === 'ok') status = 'partial';

    // --- in-place refresh of items a source published without their content
    // (the youtube-channel premature-item fix). Runs only when the module
    // implements the hook; a module that does not is unchanged. Deliberate
    // skips of already-published items are never errors.
    if (typeof scraper.refreshStoredItems === 'function') {
      await runStoredItemRefresh(db, config, site, scraper, row, log);
    }

    // --- Extraction-quality summary + self-correction (generic sites only) ---
    if (quality.parsed > 0) {
      const bodyRate = quality.bodyGood / quality.parsed;
      const dateRate = quality.dateGood / quality.parsed;
      log.info(
        { parsed: quality.parsed, bodyGood: quality.bodyGood, dateGood: quality.dateGood, bodyRate: +bodyRate.toFixed(2), dateRate: +dateRate.toFixed(2) },
        'extraction quality',
      );
      const weak = bodyRate < 0.6 || dateRate < 0.6;
      if (weak && siteCfg.template === GENERIC_TEMPLATE) {
        const lastReprofile = Number(kvGet(db, site, 'reprofiled_at') ?? 0);
        if (nowMs() - lastReprofile > REPROFILE_COOLDOWN_MS) {
          log.warn(
            { bodyRate: +bodyRate.toFixed(2), dateRate: +dateRate.toFixed(2) },
            'extraction quality low — re-probing site profile',
          );
          try {
            await reprofileSite(db, config, site, {
              info: (m) => log.info(m),
              warn: (m) => log.warn(m),
            });
            kvSet(db, site, 'reprofiled_at', String(nowMs()));
          } catch (re) {
            log.error({ err: String(re) }, 'reprofile failed');
          }
        }
      }
    }
  } catch (e) {
    log.error({ err: String(e) }, 'scrape run failed');
    status = 'error';
    errors.push(String(e));
  } finally {
    const finishedAt = nowMs();
    finishRun(db, runId, finishedAt, status, {
      discovered,
      newItems,
      error: errors[0] ?? null,
      excerpt: errors.slice(0, 5).join('\n').slice(0, 2000),
      quality,
      attempts,
      succeeded,
    });
    updateSiteLastScrape(db, site, finishedAt, status, errors[0] ?? null);
    inflight.delete(site);
  }
  return { status, discovered, newItems, error: errors[0] ?? null };
}

const BOT_GATE_MARKERS = [
  'cf-chl', // Cloudflare challenge script
  'challenge-platform', // Cloudflare Turnstile
  'cf-browser-verification',
  'cf-challenge',
  '__cf_chl_',
  'just a moment', // Cloudflare interstitial <title>
  'captcha-delivery', // DataDome interstitial iframe/script host
  'datadome', // DataDome bot-protection markers (js config, tags)
];

/**
 * Heuristic: is this HTML a bot-protection interstitial (e.g. a Cloudflare
 * "Just a moment…" challenge page) instead of real content? Such pages come
 * back with HTTP 200/403 and no article body, so readability finds nothing.
 */
export function looksBotGated(html: string): boolean {
  if (!html || html.length < 200) return false;
  const lower = html.toLowerCase();
  return BOT_GATE_MARKERS.some((m) => lower.includes(m));
}

/**
 * Heuristic: is this cleaned result a *picture item* (a licensable photo-wire
 * card: one image plus a short caption and metadata scaffolding) rather than a
 * text article? Such pages are legitimate feed items — a caption + image is
 * real content for a picture wire — but they must not be scored as a weak
 * text article in the extraction-quality rates.
 *
 * Classification (verified against live fixtures in the 2026-09 extraction
 * diagnostic): img count >= 1 AND cleaned text < 500 chars AND substantial-text
 * ratio < 0.7. The ratio (paragraphs of >= 80 chars / total paragraphs) is what
 * separates a Reuters Connect photo card (1 substantial paragraph among 13
 * scaffolding fragments) from a readable single-paragraph quicktake, which
 * Readability may collapse into ONE long <p> (ratio 1.0).
 */
export function looksLikePictureItem(content: string, text: string): boolean {
  if (!content || !text) return false;
  const imgCount = (content.match(/<img\b/gi) ?? []).length;
  if (imgCount < 1) return false;
  const trimmed = text.trim();
  if (trimmed.length >= PICTURE_ITEM_MAX_TEXT) return false;
  const paras: string[] = [];
  const $ = load(content);
  $('p').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t) paras.push(t);
  });
  // No paragraph structure at all → treat the whole text as one paragraph
  // (conservative: a contiguous text blob is substantial, not scaffolding).
  if (paras.length === 0) return false;
  const substantial = paras.filter((p) => p.length >= PICTURE_ITEM_MIN_PARA).length;
  return substantial / paras.length < PICTURE_ITEM_MAX_RATIO;
}

/**
 * Persist a parsed article: normalize/dedup, clean + extract metadata, write
 * data/<site>/<hash>.html, insert item + section membership.
 * Returns 1 if a new item row was written, else 0.
 *
 * Exported as a test seam (backend-injected persistence without a scrape run);
 * behavior is identical to the internal call path.
 */
export function isPaywalledText(text: string, siteCfg: Record<string, unknown>): boolean {
  if (!text) return false;
  const extract = (siteCfg['extract'] ?? {}) as Record<string, unknown>;
  const markers = Array.isArray(extract['paywall_markers'])
    ? (extract['paywall_markers'] as unknown[]).map(String)
    : [];
  if (markers.length === 0) return false;
  const lower = text.toLowerCase();
  return markers.some((m) => m && lower.includes(m.toLowerCase()));
}

export async function persistArticle(
  db: Db,
  config: AppConfig,
  site: string,
  section: string,
  cand: DiscoveredItem,
  article: Article,
  backends: Backends,
  log: Logger,
  /** Fetch-cascade seam (quality-triggered engine fallback): when the cleaned
   * body comes back empty/near-empty (or cleaning fails), advance through the
   * remaining engines and re-fetch. Undefined for single-engine sites — exact
   * legacy behavior. */
  cascade?: FetchCascade,
  /** Index into cascade.engines of the engine that produced `article`. */
  usedEngineIndex?: number,
  /** Engine that produced `article` (for legacy single-engine provenance). */
  sourceEngine?: string,
): Promise<{ inserted: number; bodyGood: boolean; dateGood: boolean; paywalled?: boolean; pictureItem?: boolean; blacklisted?: boolean; skipped?: boolean }> {
  if (!article || typeof article.html !== 'string' || !article.html) {
    // A module-declared transient skip carries no article: it is a deliberate
    // "not now", not a failure (the module retries the candidate itself).
    if (article?.skip) {
      log.info({ url: article.url || cand.url, skip: article.skip }, 'parse: skipped (module deferred the candidate)');
      return { inserted: 0, bodyGood: false, dateGood: false, skipped: true };
    }
    throw new Error('parse returned empty article (no html)');
  }
  if (!article.url) article.url = cand.url;
  article.url = normalizeUrl(article.url);
  article.title = article.title || cand.hintTitle || '';

  // --- site config (per-site ad/paywall filters) ---
  const adRow = getSite(db, site);
  let adSiteCfg: Record<string, unknown> = {};
  try {
    adSiteCfg = JSON.parse(adRow?.config_json ?? '{}');
  } catch {
    adSiteCfg = {};
  }
  const adExtract = (adSiteCfg['extract'] ?? {}) as Record<string, unknown>;
  const adMarkers = Array.isArray(adExtract['ad_markers'])
    ? (adExtract['ad_markers'] as unknown[]).map(String)
    : [];
  const boilerplateMarkers = resolveBoilerplateMarkers(config, adSiteCfg);

  // --- cleaning + metadata (centralized), with quality-triggered engine
  //     fallback (fetch cascade part 2) ---
  // Each attempt cleans one fetched article. When cleaning fails outright or
  // the extraction is empty/near-empty (below MIN_QUALITY_BODY and not a
  // picture item — a caption + image is legitimate content, never a reason to
  // burn fallback-engine credits), the next configured engine advances via
  // the cascade's refetch and the attempt repeats. Without a cascade this is
  // byte-for-byte the legacy single-attempt path.
  let content: string = '';
  let text: string = '';
  let meta: ReturnType<typeof extractMetadata> = {};
  let ownedTitle: string | undefined;
  let attempt: Article = article;
  let engineIdx = usedEngineIndex ?? 0;
  let expectedStory: { title?: string; siblings?: string[]; unresolved?: string[] } = {
    title: cand.hintTitle || article.title || undefined,
  };

  for (;;) {
    let aContent: string = '';
    let aText: string = '';
    let aMeta: ReturnType<typeof extractMetadata> = {};
    let aOwnedTitle: string | undefined;
    let ok = false;
    let extractionError: Error | null = null;

    if (attempt.cleaned === true) {
      // pre-cleaned module path: html already cleaned; metadata comes via Article.metadata
      aContent = absolutizeBody(attempt.html, attempt.url);
      if (boilerplateMarkers.length) {
        aContent = stripBoilerplateBlocks(aContent, boilerplateMarkers);
      }
      if (adMarkers.length) {
        aContent = stripAdBlocks(aContent, adMarkers);
      }
      aText = textFromHtml(aContent);
      aMeta = firecrawlMetadata(attempt.metadata);
      ok = true;
    } else {
      // raw path (Firecrawl/camofox/plain): raw page → readability + metadata extraction
      // (worker-threaded cleaner: jsdom 29's per-window retention leak is
      // recycled away by cleanHtmlAsync instead of accumulating in this
      // process)
      const attemptStory = expectedStory;
      const cleaned = await cleanHtmlAsync(attempt.html, attempt.url, { adMarkers, boilerplateMarkers, expectedStory: attemptStory, log });
      const evidence = inspectStory(attempt.html, attempt.url, attemptStory);
      if (evidence) {
        expectedStory = {
          title: evidence.title ?? expectedStory.title,
          siblings: [...new Set([...(expectedStory.siblings ?? []), ...evidence.siblings])],
          unresolved: evidence.unresolved?.length
            ? [...new Set([...(expectedStory.unresolved ?? []), ...evidence.unresolved])]
            : expectedStory.unresolved,
        };
      }
      if (cleaned) {
        aContent = cleaned.content;
        aText = cleaned.text;
        aMeta = extractMetadata(attempt.html, attempt.url, { expectedStory: attemptStory });
        aOwnedTitle = evidence?.title;
        ok = true;
      } else {
        extractionError = new Error('readability could not extract article content');
      }
    }

    const canAdvance = cascade !== undefined && engineIdx + 1 < cascade.engines.length;
    // Picture-item classification is shared by the near-empty and junk
    // triggers: a caption + image card is legitimate content, never a reason
    // to burn fallback-engine credits.
    const picture = looksLikePictureItem(aContent, aText);
    if (ok) {
      // Quality triggers on a SUCCESSFUL extraction, either of:
      //  - near-empty: text below the good-body threshold, or
      //  - junk: a marker/structure-classified gate/error/consent/offer/footer
      //    body (src/quality.ts) — substantial-length responses such as the
      //    FT subscription-offer wall (1,385 words) or the Moneycontrol
      //    consent form that no word count alone can catch.
      // Picture items are exempt from both.
      const nearEmpty =
        (aText.trim().length < MIN_QUALITY_BODY || looksLikeJunkBody(aText, aContent).junk) &&
        !picture;
      if (!nearEmpty || !canAdvance) {
        content = aContent;
        text = aText;
        meta = aMeta;
        ownedTitle = aOwnedTitle;
        break;
      }
    } else if (!canAdvance) {
      // Engines exhausted (or no cascade). Preserve the legacy bot-gate
      // firecrawl fallback exactly for the single-engine path: the fetch
      // returned a bot-protection interstitial (e.g. Cloudflare challenge)
      // with no article. Retry once through Firecrawl (headless browser) when
      // it is configured, requesting raw HTML so the same Readability
      // pipeline cleans it. (When a cascade is active this case is handled by
      // advancing to the firecrawl engine — configured engines include it.)
      if (cascade === undefined && attempt.cleaned !== true && sourceEngine !== 'firecrawl' && looksBotGated(attempt.html) && hasFirecrawlApiKey(config.backends.firecrawl) && firecrawlConfigured(config.backends.firecrawl)) {
        let raw: string;
        try {
          raw = await fetchRawArticle(backends, 'firecrawl', attempt.url);
        } catch (e) {
          if (isArticleDeferredError(e)) {
            if (!e.engine) e.engine = 'firecrawl';
            throw e;
          }
          throw new Error(`readability could not extract article content (firecrawl fallback failed: ${String((e as Error)?.message ?? e)})`);
        }
        if (!raw) {
          throw new Error('readability could not extract article content (firecrawl fallback returned no html)');
        }
        log.info({ url: attempt.url }, 'bot-gated page — firecrawl fallback used');
        const recoveredMeta = extractMetadata(raw, attempt.url, { expectedStory });
        const hasModuleDate = attempt.publishedAtDerived !== true && attempt.publishedAt !== undefined;
        const moduleDate = hasModuleDate ? attempt.publishedAt : undefined;
        attempt = {
          ...attempt,
          html: raw,
          publishedAt: moduleDate ?? choosePublishedDate(recoveredMeta.publishedAt, cand.hintDate),
          publishedAtDerived: hasModuleDate ? attempt.publishedAtDerived : true,
        };
        sourceEngine = 'firecrawl';
        continue;
      }
      throw extractionError ?? new Error('readability could not extract article content');
    }

    // Advance: re-fetch the page through the next configured engine.
    engineIdx += 1;
    const nextEngine = cascade!.engines[engineIdx];
    const junkReason = looksLikeJunkBody(aText, aContent).reason;
    log.info(
      {
        url: attempt.url,
        engine: nextEngine,
        reason: !ok ? 'extraction failed' : junkReason ?? 'near-empty extraction',
      },
      `fetch cascade: advancing to '${nextEngine}'`,
    );
    try {
      const next = await cascade!.refetch(nextEngine);
      if (!next || typeof next.html !== 'string' || !next.html) {
        throw new Error('refetch returned empty article (no html)');
      }
      next.url = normalizeUrl(next.url || attempt.url);
      next.title = next.title || attempt.title;
      attempt = next;
    } catch (e) {
      if (isArticleDeferredError(e)) throw e;
      log.warn(
        { url: attempt.url, engine: nextEngine, err: String(e) },
        `fetch cascade: '${nextEngine}' refetch failed — advancing`,
      );
    }
  }

  // The winning attempt is the content source: its title/date/metadata (and
  // raw html for reprocessing) must feed every downstream step, not the
  // primary engine's discarded attempt.
  article = attempt;

  // --- paywall filter (per-site opt-in) ---
  // Some sites (e.g. Electronic Payments International) gate a subset of
  // articles behind a paywall. The page still fetches fine, but readability
  // extracts only the "Unlock FREE Access…" stub instead of the body.
  // When the site's config lists `extract.paywall_markers`, a cleaned article
  // whose text contains any of those markers is treated as premium content
  // and NOT stored (counted as a paywall skip, never as a failure).
  const paywallRow = getSite(db, site);
  let paywallSiteCfg: Record<string, unknown> = {};
  try {
    paywallSiteCfg = JSON.parse(paywallRow?.config_json ?? '{}');
  } catch {
    paywallSiteCfg = {};
  }
  if (isPaywalledText(text, paywallSiteCfg)) {
    return { inserted: 0, bodyGood: false, dateGood: false, paywalled: true };
  }

  // The scoped raw body and its owned headline are one decision. Otherwise
  // preserve the ordinary precedence: module explicit > structured metadata > hint.
  const siblingTitles = new Set((expectedStory.siblings ?? []).map(storyTitleKey).filter(Boolean));
  const usableTitle = (value: string | undefined): string | undefined =>
    value && !siblingTitles.has(storyTitleKey(value)) ? value : undefined;
  const title = ownedTitle || usableTitle(article.title) || usableTitle(meta.title) || usableTitle(cand.hintTitle) || 'Untitled';
  const author = article.author ?? meta.author ?? undefined;
  const bylineImage = article.bylineImage ?? meta.image ?? undefined;
  // --- canonical URL → hash; re-check dedup (canonical may differ) ---
  // Only SAME-ORIGIN canonicals are trusted: a cross-domain canonical (e.g.
  // Industry Dive sister sites publishing the same story) would move items off
  // the followed domain and defeat pre-parse dedupe. Fall back to og:url, then
  // to the fetched URL itself.
  const ownOrigin = new URL(article.url).origin;
  const sameOrigin = (u: string | undefined): boolean => {
    if (!u) return false;
    try {
      return new URL(u).origin === ownOrigin;
    } catch {
      return false;
    }
  };
  const canonical = normalizeUrl(
    sameOrigin(meta.canonical)
      ? (meta.canonical as string)
      : sameOrigin(meta.ogUrl)
        ? (meta.ogUrl as string)
        : article.url,
  );
  const hs = sha1SlashInsensitive(canonical);
  const hash = hs[0];

  // Blacklist re-check on the RESOLVED canonical URL: a redirect or canonical
  // link can land the stored article on a blacklisted host (e.g. a publisher
  // canonicalizing into youtube.com). The candidate URL was already filtered
  // before the fetch; this is the defense for canonical drift.
  {
    const siteCfgRow = getSite(db, site);
    let skipSiteCfg: Record<string, unknown> = {};
    try {
      skipSiteCfg = JSON.parse(siteCfgRow?.config_json ?? '{}');
    } catch {
      skipSiteCfg = {};
    }
    const blEntry = matchUrlBlacklist(canonical, resolveUrlBlacklist(config, skipSiteCfg));
    if (blEntry) {
      log.info({ url: canonical, entry: blEntry }, 'canonical URL is blacklisted — not persisted');
      return { inserted: 0, bodyGood: false, dateGood: false, blacklisted: true };
    }
    const skipPattern = matchSkipPatterns(canonical, resolveSkipUrlPatterns(config, skipSiteCfg));
    if (skipPattern) {
      log.info({ url: canonical, pattern: skipPattern }, 'canonical URL matches a non-article pattern — not persisted');
      return { inserted: 0, bodyGood: false, dateGood: false, blacklisted: true };
    }
  }

  if (itemBelongsToSite(db, site, hash)) {
    // Already known (possibly under another section) → just add membership.
    addItemSection(db, site, section, hash);
    return { inserted: 0, bodyGood: false, dateGood: false };
  }
  if (hs.length > 1 && itemBelongsToSite(db, site, hs[1])) {
    // Same article stored under the trailing-slash twin URL.
    addItemSection(db, site, section, hs[1]);
    return { inserted: 0, bodyGood: false, dateGood: false };
  }

  // --- og:image hero recovery: when the cleaned article has no in-body
  // image but the source declares one (og:image / JSON-LD image), restore it
  // as a hero figure. Only http(s) URLs are ever injected (the same safety
  // rule the sanitizer applies to stored images); text-only feeds strip it
  // again at serve time. ---
  content = withHeroImage(content, meta.image, article.url);

  // Bound the winning attempt's dates against the very same first_seen we
  // insert. An ineligible date must not mask an eligible lower-priority source.
  const firstSeen = nowMs();
  const overrideMs = parseIso(cand.publishedAtOverride);
  const overrideEligible = isEligiblePublishedDate(overrideMs, firstSeen);
  const winningPublished = article.publishedAtDerived === true
    ? choosePublishedDate(meta.publishedAt, cand.hintDate)
    : article.publishedAt;
  const dateCandidates = [
    overrideMs,
    parseIso(winningPublished),
    ...(meta.explicitPublishedAtCandidates ?? []).map(parseIso),
    parseIso(meta.publishedAt),
    parseIso(cand.hintDate),
  ];
  const publishedMs = dateCandidates.find((timestamp) => isEligiblePublishedDate(timestamp, firstSeen));
  const explicitDate = overrideEligible;
  const rejectedFuture = dateCandidates.some((timestamp) => timestamp !== null && Number.isFinite(timestamp));

  db.exec('BEGIN IMMEDIATE');
  let committed = false;
  try {
    if (itemBelongsToSite(db, site, hash)) {
      addItemSection(db, site, section, hash);
      db.exec('COMMIT');
      committed = true;
      return { inserted: 0, bodyGood: false, dateGood: false };
    }
    if (hs.length > 1 && itemBelongsToSite(db, site, hs[1])) {
      addItemSection(db, site, section, hs[1]);
      db.exec('COMMIT');
      committed = true;
      return { inserted: 0, bodyGood: false, dateGood: false };
    }

    // --- persist content file ---
    const dataDir = resolve(ROOT, config.storage.data_dir, site);
    mkdirSync(dataDir, { recursive: true });
    const fileName = `${hash}.html`;
    const contentPath = join(config.storage.data_dir, site, fileName);
    writeFileSync(join(dataDir, fileName), content, 'utf8');

    // --- keep the raw scrape beside the cleaned article so later reprocessing
    // (new cleaning rules, date fixes) can re-run locally without re-scraping.
    // Raw-fetch engines carry raw page HTML in `article.html`; pre-cleaned
    // site-module articles (`cleaned: true`) have nothing raw to save. ---
    let rawPath: string | null = null;
    if (article.cleaned !== true && config.defaults.store_raw) {
      const siteRow = getSite(db, site);
      let siteCfg: Record<string, unknown> = {};
      try {
        siteCfg = JSON.parse(siteRow?.config_json ?? '{}');
      } catch {
        siteCfg = {};
      }
      const ext = (siteCfg['extract'] ?? {}) as Record<string, unknown>;
      const storeRaw =
        ext['storeRaw'] !== undefined
          ? Boolean(ext['storeRaw'])
          : config.defaults.store_raw;
      if (storeRaw) {
        const rawFileName = `${hash}.raw.html`;
        writeFileSync(join(dataDir, rawFileName), article.html, 'utf8');
        rawPath = join(config.storage.data_dir, site, rawFileName);
      }
    }

    if (meta || author || bylineImage) {
      const sidecar: Record<string, unknown> = {};
      if (author) sidecar['author'] = author;
      if (bylineImage) sidecar['bylineImage'] = bylineImage;
      if (otherMeta(meta)) sidecar['metadata'] = otherMeta(meta);
      writeFileSync(join(dataDir, `${hash}.meta.json`), JSON.stringify(sidecar, null, 2), 'utf8');
    }

    // --- insert row + membership ---
    try {
      insertItem(db, {
        site,
        hash,
        url: canonical,
        title,
        published_at: publishedMs ?? (rejectedFuture ? firstSeen : null),
        published_at_explicit: explicitDate ? 1 : 0,
        first_seen: firstSeen,
        content_path: contentPath,
        content_hash: sha1(content),
        raw_path: rawPath,
      });
    } catch (e) {
      // Race: another worker inserted the same URL between our dedupe scan and
      // this INSERT (concurrent scrape). Treat as a duplicate, not a failure.
      if (e instanceof Error && /UNIQUE constraint failed: items\.site, items\.hash/i.test(e.message)) {
        addItemSection(db, site, section, hash);
        db.exec('COMMIT');
        committed = true;
        return { inserted: 0, bodyGood: false, dateGood: false };
      }
      throw e;
    }
    addItemSection(db, site, section, hash);
    db.exec('COMMIT');
    committed = true;
  } catch (error) {
    if (!committed) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* transaction may already be closed */
      }
    }
    throw error;
  }
  const bodyGood = text.trim().length >= MIN_QUALITY_BODY;
  // A picture item (photo card: image + caption + scaffolding) is stored like
  // any article, but carries no article body — the quality summary must not
  // score it as a text article (see summarizeParseResults).
  const pictureItem = looksLikePictureItem(content, text);
  return { inserted: 1, bodyGood, dateGood: publishedMs !== undefined, pictureItem };
}

/** Absolutize relative src/href in already-cleaned HTML (pre-cleaned module path). */
function absolutizeBody(html: string, baseUrl: string): string {
  return absolutize(html, baseUrl);
}

function firecrawlMetadata(metadata?: Record<string, unknown>): Partial<{
  title: string;
  author: string;
  publishedAt: string;
  image: string;
  canonical: string;
  ogUrl: string;
}> {
  if (!metadata) return {};
  const m = metadata as Record<string, unknown>;
  const first = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = m[k];
      if (typeof v === 'string' && v) return v;
    }
    return undefined;
  };
  return {
    title: first('title', 'og:title', 'twitterTitle'),
    author: first('author', 'og:author'),
    publishedAt: first('datePublished', 'publishedAt', 'article:published_time'),
    image: first('og:image', 'image'),
    canonical: first('canonicalUrl', 'canonical'),
    ogUrl: first('og:url', 'ogUrl'),
  };
}

function otherMeta(
  meta: ReturnType<typeof extractMetadata>,
): Record<string, unknown> | undefined {
  const m: Record<string, unknown> = {};
  if (meta.title) m['title'] = meta.title;
  if (meta.author) m['author'] = meta.author;
  if (meta.publishedAt) m['publishedAt'] = meta.publishedAt;
  if (meta.image) m['image'] = meta.image;
  if (meta.canonical) m['canonical'] = meta.canonical;
  return Object.keys(m).length ? m : undefined;
}

const inflight = new Set<string>();

/**
 * True while a scrape of this site is in flight in this process. The one
 * guard the scheduler, the CLI and the admin "Scrape now" launch all consult,
 * so a duplicate launch can never start a second run for the site.
 */
export function isScrapeInFlight(site: string): boolean {
  return inflight.has(site);
}

/**
 * Optional module hook: refresh already-published items that lack their
 * content, in place.
 */
export type StoredItemRefresher = (
  ctx: ScraperContext,
  backends: Backends,
  opts: { db: Db; site: string; config: AppConfig; log: Logger; explicit?: boolean },
) => Promise<{ refreshed: number; checked: number }>;

/**
 * Execute a module's `refreshStoredItems` hook after its scrape. A hook failure
 * is logged and never fails the run: the freshly scraped items are already
 * stored, and the refresh retries on the next run.
 */
async function runStoredItemRefresh(
  db: Db,
  config: AppConfig,
  site: string,
  scraper: SiteScraper,
  row: SiteRow,
  log: Logger,
): Promise<void> {
  let siteCfg: Record<string, unknown> = {};
  try {
    siteCfg = JSON.parse(row.config_json ?? '{}');
  } catch {
    siteCfg = {};
  }
  const band = delayBandMs(siteCfg, config.defaults.scrape_delay);
  const backends = withRateLimit(buildBackends(config, log), band, site, log);
  try {
    const res = await (scraper.refreshStoredItems as StoredItemRefresher)(
      makeContext(db, site, config, 'refresh'),
      backends,
      { db, site, config, log },
    );
    if (res.checked > 0 || res.refreshed > 0) {
      log.info(res, 'stored-item refresh complete');
    }
  } catch (e) {
    log.warn({ err: String(e) }, 'stored-item refresh failed — retried on the next run');
  }
}

/** Per-candidate outcome fed into the extraction-quality summary. */
export interface ParseOutcome {
  ok: boolean;
  inserted: number;
  bodyGood: boolean;
  dateGood: boolean;
  paywalled: boolean;
  /** Picture item: stored normally, but excluded from the quality rates. */
  picture: boolean;
  /** Module-declared transient skip (deferred candidate, nothing stored). */
  deferred?: boolean;
  dispatched?: boolean;
}

/**
 * Aggregate per-candidate outcomes into newItems / paywalled / pictures counts
 * and the extraction-quality tallies (mutating `quality`). Quality is measured
 * only on NEWLY INSERTED TEXT ARTICLES — a deduplicated re-parse says nothing
 * about extraction quality, a paywalled skip is deliberate, and a picture item
 * (caption + image card) is a legitimate stored item but has no article body
 * to score, so none of the three may drag the rates down.
 */
export function summarizeParseResults(
  results: readonly ParseOutcome[],
  quality: ScrapeQuality,
): { newItems: number; paywalled: number; pictures: number; deferred: number } {
  let newItems = 0;
  let paywalled = 0;
  let pictures = 0;
  let deferred = 0;
  for (const r of results) {
    newItems += r.inserted;
    if (r.paywalled) paywalled += 1;
    if (r.picture) pictures += 1;
    // A module-declared deferral stored nothing and says nothing about
    // extraction quality — it is counted as its own deliberate skip.
    if (r.deferred) {
      deferred += 1;
      continue;
    }
    if (r.ok && r.inserted > 0 && !r.picture) {
      quality.parsed += 1;
      if (r.bodyGood) quality.bodyGood += 1;
      if (r.dateGood) quality.dateGood += 1;
    }
  }
  return { newItems, paywalled, pictures, deferred };
}

/**
 * Trailing-slash-insensitive hash set: the same URL with and without a trailing
 * slash yields the same identity (sites sometimes link both spellings).
 */
function sha1SlashInsensitive(u: string): string[] {
  const h = sha1(u);
  const stripped = u.replace(/\/+$/, '');
  return stripped === u ? [h] : [h, sha1(stripped)];
}

/**
 * Both-spelling hash set for the pre-parse dedupe fast path. Unlike
 * sha1SlashInsensitive (which only ever *strips* a trailing slash), this
 * synthesizes the slash-ADDED twin too, so a candidate whose listing spelling
 * differs from the stored canonical (e.g. a16zcrypto links "/slug" but its
 * canonical is "/slug/") still counts as known BEFORE fetching.
 */
function sha1BothSlashSpellings(u: string): string[] {
  const stripped = u.replace(/\/+$/, '');
  return [...new Set([sha1(stripped), sha1(stripped + '/')])];
}

/** Run an async mapper with bounded concurrency. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, limit) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

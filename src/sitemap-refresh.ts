/**
 * `rssify sitemap refresh <site>` — the explicit, per-feed sitemap-hint
 * refresh for feeds that ALREADY exist.
 *
 * Feeds registered before the add-time robots.txt capture existed (or whose
 * robots.txt changed afterwards) have no advertised `discovery.sitemaps`
 * hints in their add-time inventory. This command closes that gap WITHOUT
 * changing crawl-time behavior: it reads the site's robots.txt ONCE on
 * demand (the only new robots request path — no automatic crawl-time fetch,
 * no bulk refresh), displays the advertised `Sitemap:` URLs, saves them to
 * the existing feed's config under the SAME persisted representation `add`
 * uses (`discovery.sitemaps` via `withAdvertisedSitemaps`) and mirrors them
 * into the feed's sitemap inventory as UNSELECTED candidates for Admin
 * review; runtime scrapes only Admin-selected sources. robots.txt is never
 * re-fetched at crawl time.
 *
 * Rules honored here:
 *  - Unsupported discovery is detected BEFORE any fetch or write: the
 *    explicit `youtube-channel` source and the Google News topics discover
 *    from Atom feeds and can never use site-sitemap hints — the command
 *    says so and does nothing.
 *  - Valid persisted hints are NEVER erased on a failed or empty
 *    auto-detection: an unreadable robots.txt, a missing file, or a file
 *    advertising nothing all leave the stored config untouched.
 *  - The write updates config_json (`updateSiteConfig`) plus unverified,
 *    unselected inventory rows (`syncAdvertisedInventory`); site/section IDs,
 *    articles, feed URLs, unrelated settings, saved selections and run
 *    history are preserved; module files are never rewritten (custom modules
 *    included).
 *  - `--dry-run` shows the set that would be saved without writing;
 *    `--sitemap-url <url>` (repeatable) saves explicit URLs instead of
 *    reading robots.txt at all.
 */

import type { AppConfig } from './config.ts';
import type { Db, SiteRow } from './db.ts';
import { getSite, listSitemapSources, updateSiteConfig, upsertSitemapSources } from './db.ts';
import { crawlerUserAgent, fetchAdvertisedSitemaps } from './robots.ts';
import {
  advertisedSitemapUrls,
  classifySitemapSource,
  withAdvertisedSitemaps,
} from './extract/sitemap.ts';
import { GENERIC_TEMPLATE, YOUTUBE_CHANNEL_TEMPLATE } from './extract/profile.ts';
import { YOUTUBE_CHANNEL_MODULE } from './add.ts';
import { normalizeUrl } from './util.ts';

/** Module path of the shared Google News source: its discovery parses each
 *  topic's Google Alerts Atom feed — sitemap hints can never apply. */
export const GOOGLENWS_MODULE = 'sites/googlenews.ts';

/** Which discovery implementation a site runs, classified from the site row
 *  (module path + the `template` marker in config_json — the same markers
 *  reprofile/reprocess use). */
export type SitemapConsumerKind = 'generic' | 'youtube-channel' | 'googlenews' | 'custom';

export interface SitemapConsumer {
  kind: SitemapConsumerKind;
  /** Human-readable verdict: why hints do/don't apply to this discovery. */
  note: string;
}

/**
 * Classify a site's discovery for sitemap-hint purposes:
 *  - `youtube-channel` (module path OR the `template` marker): the explicit
 *    channel source consumes the channel's Atom feed — hints never apply;
 *  - `googlenews` (the shared module path): Google Alerts Atom discovery —
 *    hints never apply;
 *  - `generic` (`template: "generic"`): the generated generic scraper runs
 *    sitemap-first discovery and its add-time inventory consumes
 *    `discovery.sitemaps` hints (runtime scrapes only selected rows);
 *  - `custom` (everything else): a hand-written module — hints are
 *    persisted for the feed, but only if its `discover()` reads them.
 */
export function classifySitemapConsumer(
  site: Pick<SiteRow, 'module_path' | 'config_json'>,
): SitemapConsumer {
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(site.config_json || '{}') as Record<string, unknown>;
  } catch {
    /* malformed config_json: no template marker — treat as custom */
  }
  const template = typeof cfg['template'] === 'string' ? (cfg['template'] as string) : undefined;
  if (site.module_path === YOUTUBE_CHANNEL_MODULE || template === YOUTUBE_CHANNEL_TEMPLATE) {
    return {
      kind: 'youtube-channel',
      note:
        "the explicit YouTube channel source consumes the channel's Atom feed, not site sitemaps — " +
        'persisted sitemap hints would never be used',
    };
  }
  if (site.module_path === GOOGLENWS_MODULE) {
    return {
      kind: 'googlenews',
      note:
        "Google News topic discovery parses the topic's Google Alerts Atom feed, not site sitemaps — " +
        'persisted sitemap hints would never be used',
    };
  }
  if (template === GENERIC_TEMPLATE) {
    return {
      kind: 'generic',
      note: 'generic discovery consumes the persisted discovery.sitemaps hints before the conventional probe locations',
    };
  }
  return {
    kind: 'custom',
    note:
      'custom discovery module — the hints are saved for the feed, but only the generic pipeline ' +
      'consumes discovery.sitemaps automatically; this module uses them only if its discover() ' +
      'reads discovery.sitemaps itself (e.g. via advertisedSitemapUrls)',
  };
}

/**
 * Validate explicit `--sitemap-url` values with the same rules the robots
 * harvest applies (`parseSitemapDirectives`): absolute http(s) URLs only,
 * normalized, deduped, document order. Throws listing every invalid value
 * when any fails — the caller writes nothing in that case.
 */
export function validateExplicitSitemapUrls(urls: string[]): string[] {
  const out: string[] = [];
  const bad: string[] = [];
  for (const raw of urls) {
    const value = raw.trim();
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      bad.push(raw);
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      bad.push(raw);
      continue;
    }
    const norm = normalizeUrl(u.href);
    if (!out.includes(norm)) out.push(norm);
  }
  if (bad.length) {
    throw new Error(
      `invalid sitemap URL(s) — expected absolute http(s) URLs: ${bad.join(', ')}`,
    );
  }
  return out;
}

export interface SitemapRefreshOptions {
  /** Explicit sitemap URLs (`--sitemap-url`); when non-empty they replace
   *  the robots.txt read entirely (no robots request is made). */
  sitemapUrls?: string[];
  /** Show the set that would be saved without writing to the DB. */
  dryRun?: boolean;
  /** Injection seam for tests (defaults to the global fetch). */
  fetchImpl?: typeof globalThis.fetch;
}

/**
 * - `updated`       — a new, different hint set was saved to config_json;
 * - `unchanged`     — the fresh set equals the persisted one; nothing written;
 * - `dry-run`       — a new set would be saved; nothing was written;
 * - `nothing-found` — robots.txt was readable but advertises no usable
 *   `Sitemap:` URLs; the persisted hints (if any) are kept;
 * - `no-file`       — robots.txt is missing (404/410); the persisted hints
 *   (if any) are kept;
 * - `fetch-failed`  — robots.txt could not be read (network/HTTP/timeout);
 *   the persisted hints (if any) are kept;
 * - `unsupported`   — the site's discovery module cannot use hints
 *   (youtube-channel / googlenews); nothing was fetched or written.
 */
export type SitemapRefreshStatus =
  | 'updated'
  | 'unchanged'
  | 'dry-run'
  | 'nothing-found'
  | 'no-file'
  | 'fetch-failed'
  | 'unsupported';

export interface SitemapRefreshOutcome {
  status: SitemapRefreshStatus;
  site: string;
  consumer: SitemapConsumer;
  /** The persisted hints BEFORE the operation (defensively validated). */
  previous: string[];
  /** The hint set that was saved, or that remains after the operation
   *  (every non-writing outcome keeps `previous` reachable here). */
  sitemaps: string[];
  /** The robots.txt that was read (robots path only). */
  robotsUrl?: string;
  /** Why nothing new was saved (unsupported/fetch-failed/no-file/nothing-found). */
  reason?: string;
  dryRun: boolean;
}

/**
 * Make advertised URLs visible in the per-feed inventory as UNVERIFIED and
 * UNSELECTED. Existing rows (and their saved selections) are preserved; an
 * explicit refresh never approves a source on the operator's behalf.
 */
function syncAdvertisedInventory(db: Db, site: string, urls: string[], siteUrl: string): void {
  let origin: string | null = null;
  try {
    origin = new URL(siteUrl).origin;
  } catch {
    origin = null;
  }
  const existing = new Map(listSitemapSources(db, site).map((r) => [r.url, r]));
  const now = Date.now();
  const records = urls.flatMap((url) => {
    if (!origin) return [];
    try {
      const u = new URL(url);
      if (!/^https?:$/i.test(u.protocol) || u.origin !== origin) return [];
    } catch {
      return [];
    }
    const prev = existing.get(url);
    if (prev) return [prev];
    const hints = classifySitemapSource(url, null);
    return [
      {
        url,
        origin: 'advertised' as const,
        state: 'unverified' as const,
        kind: 'unknown' as const,
        languages: hints.languages,
        content: hints.content,
        selected: false,
        selectionSource: 'auto' as const,
        entryCount: 0,
        sampleCount: 0,
        lastVerifiedAt: null,
        firstSeenAt: now,
        lastSeenAt: now,
      },
    ];
  });
  if (records.length) upsertSitemapSources(db, site, records);
}

/**
 * Refresh one existing feed's sitemap hints. See the module doc for the
 * full contract; throws `no such site: <site>` for an unknown identifier.
 */
export async function refreshSiteSitemaps(
  db: Db,
  config: AppConfig,
  site: string,
  opts: SitemapRefreshOptions = {},
): Promise<SitemapRefreshOutcome> {
  const row = getSite(db, site);
  if (!row) throw new Error(`no such site: ${site}`);
  const consumer = classifySitemapConsumer(row);
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(row.config_json || '{}') as Record<string, unknown>;
  } catch {
    cfg = {}; // malformed config_json: nothing parseable to preserve
  }
  const previous = advertisedSitemapUrls(cfg);
  const base = {
    site,
    consumer,
    previous,
    dryRun: opts.dryRun === true,
  };

  // Unsupported discovery is detected BEFORE any fetch or write: these
  // sources discover from Atom feeds and can never use site-sitemap hints,
  // so there is nothing honest to save (and no robots request to spend).
  if (consumer.kind === 'youtube-channel' || consumer.kind === 'googlenews') {
    return { ...base, status: 'unsupported', sitemaps: previous, reason: consumer.note };
  }

  let sitemaps: string[];
  let robotsUrl: string | undefined;
  if (opts.sitemapUrls && opts.sitemapUrls.length > 0) {
    // Explicit URLs replace the robots.txt read entirely — validation
    // throws (listing the invalid values) before anything is written.
    sitemaps = validateExplicitSitemapUrls(opts.sitemapUrls);
  } else {
    const hints = await fetchAdvertisedSitemaps({
      url: row.url,
      userAgent: crawlerUserAgent(config),
      fetchImpl: opts.fetchImpl,
    });
    robotsUrl = hints.robotsUrl;
    // A failed or empty auto-detection NEVER erases valid persisted hints:
    // every unreadable/missing/unadvertising outcome leaves the config as-is.
    if (hints.status === 'unavailable') {
      return {
        ...base,
        status: 'fetch-failed',
        sitemaps: previous,
        robotsUrl,
        reason: hints.reason ?? 'robots.txt could not be read',
      };
    }
    if (hints.status === 'no-file') {
      return {
        ...base,
        status: 'no-file',
        sitemaps: previous,
        robotsUrl,
        reason: `no robots.txt at ${hints.robotsUrl} — the site advertises no sitemap hints`,
      };
    }
    sitemaps = hints.sitemaps;
    if (!sitemaps.length) {
      return {
        ...base,
        status: 'nothing-found',
        sitemaps: previous,
        robotsUrl,
        reason: `${hints.robotsUrl} advertises no usable Sitemap: URLs`,
      };
    }
  }

  // An identical set leaves the stored config untouched (no churn write).
  if (sitemaps.length === previous.length && sitemaps.every((u, i) => u === previous[i])) {
    if (!base.dryRun) syncAdvertisedInventory(db, site, sitemaps, row.url);
    return { ...base, status: 'unchanged', sitemaps: previous, robotsUrl };
  }
  if (base.dryRun) {
    return { ...base, status: 'dry-run', sitemaps, robotsUrl };
  }
  // The ONE write: config_json only, through the same merge `add` uses —
  // every other config key (and the site/section rows, items, and run
  // history) is preserved; module files are never touched.
  updateSiteConfig(db, site, JSON.stringify(withAdvertisedSitemaps(cfg, sitemaps)));
  syncAdvertisedInventory(db, site, sitemaps, row.url);
  return { ...base, status: 'updated', sitemaps, robotsUrl };
}
import { load } from 'cheerio';
import type { Backends, DiscoveredItem, ScraperContext, SectionRef } from '../contract.ts';
import { normalizeUrl } from '../util.ts';
import { isArticleCandidateUrl } from './discover.ts';

/**
 * Sitemap-first discovery.
 *
 * Discovery reads the site's sitemaps instead of crawling index/follow
 * pages whenever an approved sitemap source yields usable article URLs.
 * The approved sources, IN ORDER (the first that yields candidates wins;
 * robots.txt `Sitemap:` directives at ADD time are a separate deliverable
 * and are the source of the advertised list):
 *
 *  1. the firecrawl URL-map endpoint (`/v2/map`, sitemap-only mode) — ONLY
 *     when firecrawl is the selected engine (`ctx.engine`); other engines
 *     never call it (engine isolation);
 *  2. the robots.txt-advertised sitemap URLs persisted at add time under
 *     the site config's `discovery.sitemaps` (never re-fetch robots.txt at
 *     crawl time);
 *  3. the conventional XML locations `<origin>/sitemap.xml`, then the
 *     alternate index location `<origin>/sitemap_index.xml` (the
 *     WordPress/Yoast plugin convention), then the WordPress core location
 *     `<origin>/wp-sitemap.xml`, over plain HTTP.
 *
 * Every source feeds the SAME pipeline: both standard XML shapes are
 * supported —
 *  - `<urlset>` with `<url><loc>` (+ optional `<lastmod>`) entries;
 *  - `<sitemapindex>` whose `<sitemap><loc>` children are fetched (bounded)
 *    and merged, nested indexes included.
 *
 * The result is filtered with the SAME article-shape filter the anchor/JSON
 * discovery applies (`isArticleCandidateUrl`), deduped through `normalizeUrl`,
 * ordered newest-`<lastmod>`-first (document order when no lastmod exists),
 * and capped at the discovery candidate limit — so sitemap candidates obey
 * every bound the listing crawl obeys.
 *
 * Absent vs. broken is distinguished and BOTH fall through to the next
 * source:
 *  - `absent` — HTTP 404/410: this location simply has no sitemap;
 *  - `unavailable` — fetch error, non-2xx, unparseable response, or zero
 *    usable article URLs (a soft-404 HTML page at a sitemap location lands
 *    here).
 * `discoverFromSitemap` returns null only when EVERY source is exhausted
 * without candidates, so the caller keeps its existing listing-page
 * discovery untouched.
 *
 * XML fetching is plain HTTP (sitemaps are machine-readable XML; browser
 * engines would render/mangle them). The backends handed to `discover` are
 * already rate-limit-wrapped by the app, so sitemap fetches honor
 * `scrape_delay`.
 */

/** Maximum child sitemaps fetched from one sitemap index (nested included). */
export const SITEMAP_MAX_INDEX_CHILDREN = 20;
/** Hard cap on section-matching raw entries collected from one sitemap tree. */
export const SITEMAP_MAX_ENTRIES = 20000;

/** The conventional sitemap locations direct XML discovery probes, in
 *  order: `/sitemap.xml` first, then the alternate index location
 *  `/sitemap_index.xml` (the WordPress/Yoast plugin convention), then the
 *  WordPress core location `/wp-sitemap.xml`. */
export const SITEMAP_PROBE_PATHS = [
  '/sitemap.xml',
  '/sitemap_index.xml',
  '/wp-sitemap.xml',
] as const;

/** Cap on robots-advertised sitemap URLs consumed per discovery run — a
 *  robots.txt is a fetched, site-controlled document, so its `Sitemap:`
 *  lines must not become unbounded fetch amplification. */
export const SITEMAP_MAX_ADVERTISED = 20;

/** The conventional sitemap location for an index URL, or null if invalid. */
export function sitemapUrlFor(indexUrl: string): string | null {
  try {
    return new URL(indexUrl).origin + '/sitemap.xml';
  } catch {
    return null;
  }
}

/**
 * Read the robots.txt-advertised sitemap URLs persisted at add time under
 * the site config's `discovery.sitemaps` key. Defensive: malformed entries
 * (non-strings, unparseable, non-http) are dropped and duplicates removed,
 * so a hand-edited config_json can never inject a bad fetch target.
 */
export function advertisedSitemapUrls(config: Record<string, unknown> | undefined): string[] {
  const discovery = config?.['discovery'];
  const list =
    discovery && typeof discovery === 'object' && !Array.isArray(discovery)
      ? (discovery as Record<string, unknown>)['sitemaps']
      : undefined;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of list) {
    if (typeof v !== 'string') continue;
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    const norm = normalizeUrl(u.href);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * Merge the robots-advertised sitemap URLs into a site config under the
 * `discovery.sitemaps` key (the add-time capture; `add` persists the result
 * in the site row's config_json). Existing keys — including any other
 * `discovery` contents — are preserved. An empty list is a no-op (the
 * persisted config is returned untouched).
 */
export function withAdvertisedSitemaps(
  inputs: Record<string, unknown>,
  sitemaps: string[],
): Record<string, unknown> {
  if (!sitemaps.length) return inputs;
  const existing = inputs['discovery'];
  const base =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return { ...inputs, discovery: { ...base, sitemaps: [...sitemaps] } };
}

export interface SitemapEntry {
  /** `<loc>` text, resolved to an absolute URL by the caller's filters. */
  url: string;
  /** `<lastmod>` text, verbatim (validated before use as a date hint). */
  lastmod?: string;
}

export interface SitemapDoc {
  kind: 'urlset' | 'index';
  /** `<url>` entries of a urlset, or `<sitemap>` entries of an index. */
  entries: SitemapEntry[];
  /** True when the document had more accepted entries than the entry cap. */
  truncated?: boolean;
}

interface SitemapParseOptions {
  accept?: (entry: SitemapEntry) => boolean;
  limit?: number;
}

/** Structural view of a parsed XML node (cheerio/domhandler nodes satisfy
 *  it; the package does not re-export its node types). Elements carry
 *  `tagName`; text/data nodes carry `data` and no `tagName`. */
interface XmlNode {
  tagName?: string;
  childNodes?: XmlNode[];
  data?: string;
}

/** Local name of an element, namespace prefixes stripped ("sm:loc" → "loc"). */
function localName(el: XmlNode): string {
  const tag = el.tagName ?? '';
  const colon = tag.indexOf(':');
  return (colon === -1 ? tag : tag.slice(colon + 1)).toLowerCase();
}

/** Element children of a node (text/comment nodes have no tagName). */
function elementChildren(el: XmlNode): XmlNode[] {
  return (el.childNodes ?? []).filter((c) => typeof c.tagName === 'string');
}

/** Concatenated text of a node's subtree (entities are already decoded). */
function nodeText(el: XmlNode): string {
  if (typeof el.data === 'string' && el.tagName === undefined) return el.data;
  return (el.childNodes ?? []).map(nodeText).join('');
}

/** Text of the first DIRECT child element with the given local name. */
function directChildText(el: XmlNode, name: string): string | undefined {
  for (const child of elementChildren(el)) {
    if (localName(child) !== name) continue;
    const text = nodeText(child).trim();
    if (text) return text;
  }
  return undefined;
}

/**
 * Parse a sitemap document. Returns null when the XML is not a recognizable
 * sitemap (missing/wrong root element — e.g. a soft-404 HTML page served with
 * HTTP 200). Namespace prefixes are tolerated; `<loc>` entities are decoded
 * by the XML parser.
 */
function parseSitemapXmlWith(xml: string, opts: SitemapParseOptions): SitemapDoc | null {
  if (!xml || !xml.trim()) return null;
  let elements: XmlNode[];
  try {
    const $ = load(xml, { xmlMode: true });
    elements = $('*')
      .toArray()
      .filter((el) => typeof (el as { tagName?: unknown }).tagName === 'string')
      .map((el) => el as unknown as XmlNode);
  } catch {
    return null;
  }
  const root = elements.find((el) => {
    const n = localName(el);
    return n === 'urlset' || n === 'sitemapindex';
  });
  if (!root) return null;
  const kind: SitemapDoc['kind'] = localName(root) === 'urlset' ? 'urlset' : 'index';
  const want = kind === 'urlset' ? 'url' : 'sitemap';
  const limit = kind === 'urlset' ? (opts.limit ?? SITEMAP_MAX_ENTRIES) : SITEMAP_MAX_ENTRIES;
  const accept = kind === 'urlset' ? opts.accept : undefined;
  const entries: SitemapEntry[] = [];
  let truncated = false;
  for (const el of elements) {
    if (localName(el) !== want) continue;
    const loc = directChildText(el, 'loc');
    if (!loc) continue;
    const entry: SitemapEntry = { url: loc };
    const lastmod = directChildText(el, 'lastmod');
    if (lastmod) entry.lastmod = lastmod;
    if (accept && !accept(entry)) continue;
    if (entries.length >= limit) {
      truncated = true;
      break;
    }
    entries.push(entry);
  }
  const doc: SitemapDoc = { kind, entries };
  if (truncated) doc.truncated = true;
  return doc;
}

export function parseSitemapXml(xml: string): SitemapDoc | null {
  return parseSitemapXmlWith(xml, {});
}

export type SitemapStatus = 'ok' | 'absent' | 'unavailable';

export interface SitemapFetchResult {
  status: SitemapStatus;
  /** The probed sitemap URL (or the unparseable index URL when invalid). */
  url: string;
  /** Parsed root document; non-null only when status === 'ok'. */
  doc: SitemapDoc | null;
  /** Why the sitemap could not be used (absent/unavailable only). */
  reason?: string;
}

/** Pull an HTTP status out of a plain-backend error ("plain fetch <url> -> 404"). */
function statusFromError(msg: string): number | null {
  const m = msg.match(/->\s*(\d{3})\s*$/);
  if (m) return Number(m[1]);
  const alt = (msg.match(/\b[45]\d\d\b/g) || []).at(-1);
  return alt ? Number(alt) : null;
}

/**
 * Fetch and parse the conventional `<origin>/sitemap.xml` through the plain
 * backend. Never throws: every failure mode is classified into the result.
 */
export async function fetchSitemap(
  indexUrl: string,
  backends: Backends,
  options?: SitemapParseOptions,
): Promise<SitemapFetchResult> {
  const url = sitemapUrlFor(indexUrl);
  if (!url) {
    return { status: 'unavailable', url: String(indexUrl), doc: null, reason: 'invalid index URL' };
  }
  return fetchSitemapAtUrl(url, backends, options);
}

/**
 * Fetch and parse ONE specific sitemap URL through the plain backend. Never
 * throws: every failure mode is classified into the result.
 */
export async function fetchSitemapAtUrl(
  url: string,
  backends: Backends,
  options?: SitemapParseOptions,
): Promise<SitemapFetchResult> {
  let xml: string;
  try {
    xml = await backends.plain.fetch(url);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    const st = statusFromError(msg);
    if (st === 404 || st === 410) {
      // Genuinely no sitemap — NOT a broken one.
      return { status: 'absent', url, doc: null, reason: `HTTP ${st}` };
    }
    return { status: 'unavailable', url, doc: null, reason: msg };
  }
  const doc = parseSitemapXmlWith(xml, options ?? {});
  if (!doc) {
    return {
      status: 'unavailable',
      url,
      doc: null,
      reason: 'response is not a recognizable sitemap (urlset or sitemapindex)',
    };
  }
  return { status: 'ok', url, doc };
}

function lastmodMs(e: SitemapEntry): number {
  if (!e.lastmod) return Number.NaN;
  const t = Date.parse(e.lastmod);
  return Number.isFinite(t) ? t : Number.NaN;
}

/**
 * Newest-`<lastmod>`-first, stable: dated entries sort by date descending
 * (ties keep document order), undated/implausible-lastmod entries follow in
 * document order. The rank-first shape is deliberate: comparing dates only
 * when BOTH sides have one and falling back to the index tiebreak otherwise
 * is an INCONSISTENT order (a<b, b<c, c<a cycles) that TimSort may expose —
 * dated entries must outrank undated ones as their own comparison rank.
 */
function sortByLastmodDesc(entries: SitemapEntry[]): SitemapEntry[] {
  return entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => {
      const am = lastmodMs(a.e);
      const bm = lastmodMs(b.e);
      const aHas = Number.isFinite(am);
      const bHas = Number.isFinite(bm);
      if (aHas && bHas) return am === bm ? a.i - b.i : bm - am;
      if (aHas !== bHas) return aHas ? -1 : 1;
      return a.i - b.i;
    })
    .map((x) => x.e);
}

/**
 * Fetch every child sitemap of a `<sitemapindex>` (newest child first when
 * the index carries `<lastmod>`), flattening their `<url>` entries. Bounded:
 * at most SITEMAP_MAX_INDEX_CHILDREN fetches (nested indexes count against
 * the same budget), at most SITEMAP_MAX_ENTRIES merged entries, and a
 * fetched-set guard against duplicate/cyclic child references. A failed or
 * unparseable child is logged and skipped — it never sinks the whole sitemap.
 */
async function collectIndexEntries(
  ctx: ScraperContext,
  backends: Backends,
  rootUrl: string,
  indexEntries: SitemapEntry[],
  accept: (entry: SitemapEntry) => boolean,
): Promise<SitemapEntry[] | null> {
  const queue = sortByLastmodDesc(indexEntries);
  const rootOrigin = new URL(rootUrl).origin;
  const fetched = new Set<string>([rootUrl]);
  const out: SitemapEntry[] = [];
  let budget = SITEMAP_MAX_INDEX_CHILDREN;
  while (queue.length > 0 && budget > 0) {
    const child = queue.shift()!;
    let resolved: URL;
    try {
      resolved = new URL(child.url, rootUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/i.test(resolved.protocol) || resolved.origin !== rootOrigin) continue;
    const norm = normalizeUrl(resolved.href);
    if (fetched.has(norm)) continue;
    fetched.add(norm);
    budget -= 1;
    let xml: string;
    try {
      xml = await backends.plain.fetch(norm);
    } catch (e) {
      ctx.logger.warn(
        { url: norm, err: String((e as Error)?.message ?? e) },
        'sitemap: child fetch failed — skipping',
      );
      continue;
    }
    const doc = parseSitemapXmlWith(xml, {
      accept,
      limit: SITEMAP_MAX_ENTRIES - out.length,
    });
    if (!doc) {
      ctx.logger.warn({ url: norm }, 'sitemap: child is not a recognizable sitemap — skipping');
      continue;
    }
    if (doc.truncated) return null;
    if (doc.kind === 'index') {
      // Nested index (rare): its children join the queue under the same budget.
      queue.push(...sortByLastmodDesc(doc.entries));
      continue;
    }
    for (const entry of doc.entries) out.push(entry);
  }
  return out;
}

/** Plausible `<lastmod>`: parseable, not before 1970, and never more than a
 *  day in the future (so it can never become a future published_at). */
function plausibleLastmod(s: string): boolean {
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return false;
  const y = new Date(t).getUTCFullYear();
  if (y < 1970) return false;
  return t <= Date.now() + 24 * 60 * 60 * 1000;
}

interface SectionScope {
  indexUrl: string;
  origin: string;
  indexPath: string;
  sectionPrefix: string;
}

function sectionScope(section: SectionRef): SectionScope | null {
  try {
    const base = new URL(section.indexUrl);
    const indexPath = base.pathname.replace(/\/+$/, '') || '/';
    return {
      indexUrl: section.indexUrl,
      origin: base.origin,
      indexPath,
      sectionPrefix: indexPath === '/' ? '' : indexPath + '/',
    };
  } catch {
    return null;
  }
}

function matchSectionEntry(e: SitemapEntry, scope: SectionScope): SitemapEntry | null {
  let u: URL;
  try {
    u = new URL(e.url, scope.indexUrl);
  } catch {
    return null;
  }
  if (!/^https?:$/i.test(u.protocol)) return null;
  if (u.origin !== scope.origin) return null;
  if (!isArticleCandidateUrl(u)) return null;
  const norm = normalizeUrl(u.href);
  let nu: URL;
  try {
    nu = new URL(norm);
  } catch {
    return null;
  }
  const path = nu.pathname.replace(/\/+$/, '') || '/';
  if (path === scope.indexPath) return null; // the section index itself is a listing page
  if (scope.sectionPrefix && !nu.pathname.startsWith(scope.sectionPrefix)) return null;
  const entry: SitemapEntry = { url: norm };
  if (e.lastmod && plausibleLastmod(e.lastmod)) entry.lastmod = e.lastmod;
  return entry;
}

/**
 * Apply the discovery filters to raw sitemap entries: http(s) + same-origin
 * only, the shared article-shape filter (`isArticleCandidateUrl` — binary
 * assets, non-article path shapes, single-segment nav roots), the section's
 * own path subtree (a site-root section covers the whole origin), the
 * section's own index path excluded (it is a listing page), `normalizeUrl`
 * dedupe, newest-lastmod-first ordering, and the `max` candidate cap.
 *
 * Section scoping runs before the per-section cap so a section's cap is filled
 * only by its own URLs. URLs outside the section prefix are not attributed to
 * this section; if none of the sitemap's usable article URLs belong to the
 * section, the empty result triggers the listing-crawl fallback so legacy
 * date-path discovery keeps working.
 */
function filterSitemapEntries(
  entries: SitemapEntry[],
  section: SectionRef,
  max: number,
): SitemapEntry[] {
  const scope = sectionScope(section);
  if (!scope) return [];
  const byUrl = new Map<string, SitemapEntry>();
  for (const e of entries) {
    const entry = matchSectionEntry(e, scope);
    if (!entry || byUrl.has(entry.url)) continue;
    byUrl.set(entry.url, entry);
  }
  return sortByLastmodDesc([...byUrl.values()]).slice(0, max);
}

/**
 * Run ONE sitemap SOURCE (a single URL — an advertised hint or a
 * conventional probe location) through the full discovery pipeline: fetch +
 * parse, index children (bounded, same-origin), the shared article/section
 * filters, dedupe, ordering, and caps. Returns the candidates, or null when
 * this source yields nothing usable — the caller then tries the next source.
 */
async function discoverFromSitemapLocation(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  scope: SectionScope,
  url: string,
  max: number,
): Promise<DiscoveredItem[] | null> {
  const accept = (entry: SitemapEntry): boolean => matchSectionEntry(entry, scope) !== null;
  const result = await fetchSitemapAtUrl(url, backends, { accept });
  if (result.status !== 'ok' || !result.doc) {
    if (result.status === 'absent') {
      ctx.logger.info(
        { url: result.url, reason: result.reason },
        'sitemap: no sitemap at this location — trying the next source',
      );
    } else {
      ctx.logger.warn(
        { url: result.url, reason: result.reason },
        'sitemap: location unusable — trying the next source',
      );
    }
    return null;
  }
  if (result.doc.truncated) {
    ctx.logger.warn(
      { url: result.url, kind: result.doc.kind, cap: SITEMAP_MAX_ENTRIES },
      'sitemap: section entries exceed the entry cap — trying the next source',
    );
    return null;
  }
  let entries = result.doc.entries;
  if (result.doc.kind === 'index') {
    const collected = await collectIndexEntries(ctx, backends, result.url, entries, accept);
    if (!collected) {
      ctx.logger.warn(
        { url: result.url, kind: result.doc.kind, cap: SITEMAP_MAX_ENTRIES },
        'sitemap: section entries exceed the entry cap — trying the next source',
      );
      return null;
    }
    entries = collected;
  }
  const kept = filterSitemapEntries(entries, section, max);
  if (kept.length === 0) {
    ctx.logger.info(
      { url: result.url, kind: result.doc.kind, entries: entries.length },
      'sitemap: no usable article URLs at this location — trying the next source',
    );
    return null;
  }
  ctx.logger.info(
    { url: result.url, kind: result.doc.kind, entries: entries.length, candidates: kept.length },
    'sitemap: discovered candidates',
  );
  return kept.map((e) => {
    const item: DiscoveredItem = { url: e.url };
    if (e.lastmod) item.hintDate = e.lastmod;
    return item;
  });
}

/**
 * The firecrawl-selected sitemap source: firecrawl's dedicated URL-map
 * endpoint (`/v2/map`) in sitemap-only mode — the sanctioned exception that
 * lets a firecrawl engine site discover from its sitemap through the API.
 * The map result rides the SAME article/section filters, dedupe, ordering
 * and caps as the XML sources (minus `<lastmod>` hints — the map returns
 * bare URLs). Never throws; any failure classifies as "no usable URLs" so
 * the caller advances to the next source.
 */
async function discoverFromFirecrawlMap(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  max: number,
): Promise<DiscoveredItem[] | null> {
  const firecrawl = backends.firecrawl;
  if (typeof firecrawl.map !== 'function') {
    ctx.logger.info(
      { url: section.indexUrl },
      'sitemap: firecrawl engine selected but the backend exposes no map endpoint — trying the next source',
    );
    return null;
  }
  let links: string[];
  try {
    links = await firecrawl.map(section.indexUrl, {
      sitemap: 'only',
      limit: SITEMAP_MAX_ENTRIES,
    });
  } catch (e) {
    ctx.logger.warn(
      { url: section.indexUrl, err: String((e as Error)?.message ?? e) },
      'sitemap: firecrawl map failed — trying the next source',
    );
    return null;
  }
  const entries: SitemapEntry[] = [];
  for (const link of Array.isArray(links) ? links : []) {
    if (typeof link === 'string' && link.trim()) entries.push({ url: link.trim() });
  }
  const kept = filterSitemapEntries(entries, section, max);
  if (kept.length === 0) {
    ctx.logger.info(
      { url: section.indexUrl, links: entries.length },
      'sitemap: firecrawl map yielded no usable article URLs — trying the next source',
    );
    return null;
  }
  ctx.logger.info(
    { url: section.indexUrl, links: entries.length, candidates: kept.length },
    'sitemap: discovered candidates via firecrawl map (sitemap only)',
  );
  return kept.map((e) => {
    const item: DiscoveredItem = { url: e.url };
    if (e.lastmod) item.hintDate = e.lastmod;
    return item;
  });
}

/**
 * One robots.txt-advertised sitemap URL (persisted at add time under
 * `discovery.sitemaps`). The same-origin gate runs BEFORE the fetch — the
 * same protection the sitemap-index children apply — then the full source
 * pipeline runs on the resolved URL.
 */
async function discoverFromAdvertisedSitemap(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  scope: SectionScope,
  hint: string,
  max: number,
): Promise<DiscoveredItem[] | null> {
  let u: URL;
  try {
    u = new URL(hint, section.indexUrl);
  } catch {
    return null;
  }
  if (!/^https?:$/i.test(u.protocol) || u.origin !== scope.origin) {
    ctx.logger.info({ url: hint }, 'sitemap: advertised sitemap is not same-origin — skipping');
    return null;
  }
  return discoverFromSitemapLocation(ctx, backends, section, scope, normalizeUrl(u.href), max);
}

/**
 * Sitemap-first discovery for one section, across the approved sitemap
 * sources IN ORDER — the first source that yields usable candidates wins:
 *
 *  1. the firecrawl map (`/v2/map`, sitemap only) — ONLY when firecrawl is
 *     the selected engine (engine isolation: never called for other
 *     engines);
 *  2. the robots.txt-advertised sitemap URLs persisted at add time
 *     (`discovery.sitemaps`, capped at `SITEMAP_MAX_ADVERTISED`; robots.txt
 *     itself is never re-fetched at crawl time);
 *  3. the conventional XML locations `/sitemap.xml`, then
 *     `/sitemap_index.xml`, then `/wp-sitemap.xml` (plain HTTP).
 *
 * Returns null only when EVERY source is exhausted without usable candidates
 * (absent/unavailable/zero section URLs/cap overflow), after logging which
 * cases applied — the caller then falls back to its existing listing
 * discovery. Never throws.
 *
 * The `<lastmod>` rides along as the discovery date hint: the article page's
 * own structured date still wins downstream (`choosePublishedDate`), and the
 * hint only fills the gap for pages that expose no date at all.
 */
export async function discoverFromSitemap(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  max: number,
): Promise<DiscoveredItem[] | null> {
  const scope = sectionScope(section);
  if (!scope) return null;

  // 1. firecrawl-selected engines discover through the dedicated map call.
  if ((ctx.engine ?? 'plain') === 'firecrawl') {
    const viaMap = await discoverFromFirecrawlMap(ctx, backends, section, max);
    if (viaMap) return viaMap;
  }

  // 2. robots-advertised sitemap URLs persisted at add time.
  const hints = advertisedSitemapUrls(ctx.config).slice(0, SITEMAP_MAX_ADVERTISED);
  for (const hint of hints) {
    const viaHint = await discoverFromAdvertisedSitemap(ctx, backends, section, scope, hint, max);
    if (viaHint) return viaHint;
  }

  // 3. conventional XML locations.
  for (const path of SITEMAP_PROBE_PATHS) {
    const viaXml = await discoverFromSitemapLocation(
      ctx,
      backends,
      section,
      scope,
      scope.origin + path,
      max,
    );
    if (viaXml) return viaXml;
  }

  ctx.logger.info(
    { url: section.indexUrl },
    'sitemap: all sitemap sources exhausted — falling back to listing discovery',
  );
  return null;
}

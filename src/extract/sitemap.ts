import { load } from 'cheerio';
import type { Backends, DiscoveredItem, ScraperContext, SectionRef } from '../contract.ts';
import { normalizeUrl } from '../util.ts';
import { isArticleCandidateUrl } from './discover.ts';

/**
 * Sitemap-first discovery.
 *
 * When a site publishes the conventional `<origin>/sitemap.xml`, its URLs are
 * a superset (or at least a cleaner list) of what the listing pages show —
 * discovery reads them instead of crawling index/follow pages. Only the
 * standard `/sitemap.xml` location is probed; robots.txt `Sitemap:` directives
 * are a separate deliverable and deliberately NOT consulted here.
 *
 * Both standard shapes are supported:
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
 * Absent vs. broken is distinguished and both fall back:
 *  - `absent` — HTTP 404/410: the site simply has no sitemap;
 *  - `unavailable` — fetch error, non-2xx, unparseable response, or zero
 *    usable article URLs (a soft-404 HTML page at /sitemap.xml lands here).
 * `discoverFromSitemap` returns null in every fallback case, so the caller
 * keeps its existing listing-page discovery untouched.
 *
 * Fetching is plain HTTP (sitemaps are machine-readable XML; browser engines
 * would render/mangle them). The backends handed to `discover` are already
 * rate-limit-wrapped by the app, so sitemap fetches honor `scrape_delay`.
 */

/** Maximum child sitemaps fetched from one sitemap index (nested included). */
export const SITEMAP_MAX_INDEX_CHILDREN = 20;
/** Hard cap on section-matching raw entries collected from one sitemap tree. */
export const SITEMAP_MAX_ENTRIES = 20000;

/** The conventional sitemap location for an index URL, or null if invalid. */
export function sitemapUrlFor(indexUrl: string): string | null {
  try {
    return new URL(indexUrl).origin + '/sitemap.xml';
  } catch {
    return null;
  }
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
 * Fetch and parse `<origin>/sitemap.xml` through the plain backend. Never
 * throws: every failure mode is classified into the result.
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
 * Sitemap-first discovery for one section. Returns the candidates when a
 * usable sitemap yields at least one article URL; returns null — after
 * logging which case applied — when the sitemap is absent, unavailable, or
 * yields nothing usable, so the caller falls back to its existing listing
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
  const accept = (entry: SitemapEntry): boolean => matchSectionEntry(entry, scope) !== null;
  const result = await fetchSitemap(section.indexUrl, backends, { accept });
  if (result.status !== 'ok' || !result.doc) {
    if (result.status === 'absent') {
      ctx.logger.info(
        { url: result.url, reason: result.reason },
        'sitemap: no sitemap.xml at the site origin — falling back to listing discovery',
      );
    } else {
      ctx.logger.warn(
        { url: result.url, reason: result.reason },
        'sitemap: sitemap.xml unusable — falling back to listing discovery',
      );
    }
    return null;
  }
  if (result.doc.truncated) {
    ctx.logger.warn(
      { url: result.url, kind: result.doc.kind, cap: SITEMAP_MAX_ENTRIES },
      'sitemap: section entries exceed the entry cap — falling back to listing discovery',
    );
    return null;
  }
  let entries = result.doc.entries;
  if (result.doc.kind === 'index') {
    const collected = await collectIndexEntries(ctx, backends, result.url, entries, accept);
    if (!collected) {
      ctx.logger.warn(
        { url: result.url, kind: result.doc.kind, cap: SITEMAP_MAX_ENTRIES },
        'sitemap: section entries exceed the entry cap — falling back to listing discovery',
      );
      return null;
    }
    entries = collected;
  }
  const kept = filterSitemapEntries(entries, section, max);
  if (kept.length === 0) {
    ctx.logger.info(
      { url: result.url, kind: result.doc.kind, entries: entries.length },
      'sitemap: no usable article URLs — falling back to listing discovery',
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

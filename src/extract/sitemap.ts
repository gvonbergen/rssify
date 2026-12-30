import { load } from 'cheerio';
import { LocalDispatchCooldownError, SITEMAP_EMIT_RETRY_MS } from '../contract.ts';
import type {
  Backends,
  DiscoveredItem,
  ScraperContext,
  SectionRef,
  SitemapContentKind,
  SitemapDoc,
  SitemapEntry,
  SitemapEntryRecord,
  SitemapProbeRecord,
  SitemapScanRecord,
  SitemapSourceRecord,
  SitemapStore,
} from '../contract.ts';
import { normalizeUrl, sha1 } from '../util.ts';
import { isArticleCandidateUrl } from './discover.ts';

export type {
  SitemapContentKind,
  SitemapDoc,
  SitemapEntry,
  SitemapEntryRecord,
  SitemapProbeRecord,
  SitemapScanRecord,
  SitemapSourceRecord,
  SitemapStore,
} from '../contract.ts';

/**
 * Sitemap-first discovery.
 *
 * Runtime contexts carry a SitemapStore and scrape ONLY explicitly selected
 * inventory rows (incremental revalidation, bounded child scheduling, and
 * exact-listing fallback — see discoverFromSelectedSources). Store-less and
 * add-time setup contexts use the legacy all-source order below (the first
 * source that yields candidates wins; the advertised list is harvested from
 * robots.txt `Sitemap:` directives at ADD time):
 *
 *  1. the last sitemap that produced accepted candidates for THIS section
 *     (promoted first when still same-origin — the memory is per-section, so
 *     a video-only sitemap that fed a video section is never auto-promoted
 *     into a written-article section);
 *  2. the robots.txt-advertised sitemap URLs persisted at add time under
 *     the site config's `discovery.sitemaps` (never re-fetch robots.txt at
 *     crawl time);
 *  3. the conventional XML locations `<origin>/sitemap.xml`, then the
 *     alternate index location `<origin>/sitemap_index.xml` (the
 *     WordPress/Yoast plugin convention), then the WordPress core location
 *     `<origin>/wp-sitemap.xml` (plain HTTP, or via the firecrawl scrape
 *     backend when firecrawl is the selected engine).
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
 * HTTP 429 is NOT "unavailable": it raises the internal throttle signal,
 * which stops every remaining probe and makes `discoverFromSitemap` return
 * an EMPTY (non-null) list — the caller must treat that as a final answer
 * and skip the listing crawl too. The per-host cooldown (server Retry-After
 * when usable, else `SITEMAP_BACKOFF_DEFAULT_MS`) is persisted in the
 * `sitemap_backoff` table; while it is active, later runs skip the probes
 * the same way instead of re-hammering a throttled host.
 *
 * XML fetching goes over plain HTTP — EXCEPT when the selected engine is
 * firecrawl: then every concrete sitemap XML URL (advertised hints,
 * conventional probes AND sitemap-index children) is fetched through the
 * firecrawl scrape backend instead. The provider answers with the sitemap
 * XML wrapped in an HTML shell (`<div id="webkit-xml-viewer-source-xml">`
 * around the `<urlset>`/`<sitemapindex>`), which `parseSitemapXmlWith`
 * locates inside; a target 404/410 arrives as `metadata.statusCode` on a
 * successful API call and is classified `absent` like the plain path; a
 * target 429 (either backend) raises the throttle signal, while a
 * firecrawl transport 429 is provider-level throttling and stays
 * unavailable without a target-host cooldown. The backends handed to
 * `discover` are already rate-limit-wrapped by the app, so
 * firecrawl-routed sitemap fetches honor `scrape_delay` too.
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

/** Default per-host sitemap backoff when a 429 carries no usable
 *  Retry-After: long enough that a throttled host is not re-probed within
 *  the same scheduling window, short enough that a later run retries soon. */
export const SITEMAP_BACKOFF_DEFAULT_MS = 60 * 60 * 1000; // 1 h

/** Bounded inventory size per feed (selected rows are kept first). */
export const SITEMAP_MAX_SOURCES = 100;
/** Add-time inventory probes are bounded: roots + a sample of index children
 *  (BOTH ends of each index's document order — a later shard such as
 *  articles-14.xml must not hide behind a head-only slice). */
export const SITEMAP_INVENTORY_MAX_PROBES = 40;
export const SITEMAP_INVENTORY_MAX_CHILDREN = 8;
/** Entries sampled per source to classify language/content. */
export const SITEMAP_INVENTORY_SAMPLE = 25;

/** Scheduling: indexes are revisited regularly, current children often,
 *  older children less often. Every interval is finite — an old/missing
 *  lastmod never removes a child from the rotation. */
export const SITEMAP_INDEX_RECHECK_MS = 6 * 60 * 60 * 1000;
export const SITEMAP_CURRENT_CHILD_RECHECK_MS = 6 * 60 * 60 * 1000;
export const SITEMAP_OLD_CHILD_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;
/** Backends without conditional-request support get a bounded refresh. */
export const SITEMAP_NO_VALIDATOR_RECHECK_MS = 24 * 60 * 60 * 1000;
/** A child is "current" when its reliable lastmod/URL date is this recent. */
export const SITEMAP_CURRENT_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;
/** Re-emit an attempted-but-unstored URL only after this long. */
export { SITEMAP_EMIT_RETRY_MS };

/** Language tokens recognized in sitemap/child URLs (en/de + common names). */
const LANGUAGE_TOKEN = String.raw`(?:en|de|fr|es|it|pt|nl|pl|ru|ja|zh|ko|ar|hi|tr|sv|da|fi|no|cs|el|he|uk|english|german|deutsch|french|spanish)`;
const LANGUAGE_EXACT = new RegExp(`^(?:${LANGUAGE_TOKEN})$`, 'i');
const LANGUAGE_SEGMENT = new RegExp(`^(?:${LANGUAGE_TOKEN})(?:-[a-z]{2})?$`, 'i');

function canonicalLanguageToken(token: string): string {
  const t = token.toLowerCase();
  if (t === 'english') return 'en';
  if (t === 'german' || t === 'deutsch') return 'de';
  if (t === 'french') return 'fr';
  if (t === 'spanish') return 'es';
  return t;
}

/** Detect a language code from a URL path segment, host prefix, or sitemap
 *  filename, or null. */
export function languageFromUrl(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const labels = u.hostname.toLowerCase().split('.');
  if (labels.length > 2) {
    for (const label of labels.slice(0, -2)) {
      if (LANGUAGE_EXACT.test(label)) return canonicalLanguageToken(label);
    }
  }
  for (const raw of u.pathname.split('/')) {
    const seg = raw.toLowerCase();
    if (!seg) continue;
    if (LANGUAGE_SEGMENT.test(seg)) {
      return canonicalLanguageToken(seg.split('-')[0]);
    }
    if (seg.endsWith('.xml') && seg.includes('sitemap')) {
      for (const part of seg.split(/[._-]+/)) {
        if (part && LANGUAGE_EXACT.test(part)) return canonicalLanguageToken(part);
      }
    }
  }
  return null;
}

/** True when every detected language is one of the preferred languages.
 *  No language signal is treated as compatible (benefit of the doubt);
 *  an explicit other-language signal excludes automatic selection. */
export function languagesSuitable(languages: string[], preferred: string[]): boolean {
  const want = new Set(preferred.map((l) => l.toLowerCase().split('-')[0]));
  const seen = languages.map((l) => l.toLowerCase().split('-')[0]).filter(Boolean);
  if (seen.length === 0) return true;
  return seen.every((l) => want.has(l));
}

/** URL-shape hints for non-article sitemap sources. */
function sourceUrlHints(url: string): { static: boolean; video: boolean } {
  let path: string;
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    path = url.toLowerCase();
  }
  const video = /(?:^|[/_.=-])(video|videos|youtube|watch|media|mp4)(?:[/_.?=&-]|$)/.test(path);
  const staticPage =
    /(?:^|[/_.=-])(page-sitemap|sitemap-page|pages?|static|categor(?:y|ies)|tags?|authors?|taxonom(?:y|ies))(?:[/_.?=&-]|$)/.test(
      path,
    );
  return { static: staticPage, video };
}

/** Classify a source from its URL and a sample of entries/XML. */
export function classifySitemapSource(
  url: string,
  doc: SitemapDoc | null,
  xml?: string,
): { languages: string[]; content: SitemapContentKind } {
  const hints = sourceUrlHints(url);
  const entries = doc?.entries ?? [];
  const sample = entries.slice(0, SITEMAP_INVENTORY_SAMPLE);
  const languages = new Set<string>();
  for (const e of sample) {
    const l = languageFromUrl(e.url);
    if (l) languages.add(l);
  }
  if (languages.size === 0) {
    const urlLang = languageFromUrl(url);
    if (urlLang) languages.add(urlLang);
  }
  const videoEntries = sample.filter((e) => {
    let p: string;
    try {
      p = new URL(e.url).pathname.toLowerCase();
    } catch {
      p = e.url.toLowerCase();
    }
    return /(?:^|\/)(?:video|videos|watch|media)(?:\/|$)|\.(?:mp4|m3u8)(?:$|\?)/.test(p);
  }).length;
  const hasVideoNamespace = !!xml && /<video(?::|\s|>)/i.test(xml);
  let content: SitemapContentKind = 'unknown';
  if (hints.video || (sample.length > 0 && videoEntries === sample.length) || hasVideoNamespace) {
    content = 'video';
  } else if (hints.static) {
    content = 'static';
  } else if (sample.some((e) => isArticleCandidateUrl(safeUrl(e.url)))) {
    content = 'article';
  } else if (sample.length > 0) {
    content = 'static';
  }
  return { languages: [...languages].sort(), content };
}

function safeUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    return new URL('https://invalid.example/');
  }
}

/** Date-evidence tally for one probed source's classification sample. */
export interface SitemapDateEvidence {
  /** Sampled article-candidate entries whose URL path carries a year-month (or fuller) date. */
  urlDated: number;
}

const NO_DATE_EVIDENCE: SitemapDateEvidence = { urlDated: 0 };

/** Date evidence inside an entry URL path: a year-month (optionally with
 *  day) at a path-segment boundary — `/2026/10/01/`, `/2026/10`,
 *  `/2026-10-01`, `/2026-10` — or a compact `/20261001` (1900–2099).
 *  A bare year is NOT date evidence: an archive-year page is not a dated
 *  article. */
const DATE_WITH_DAY_IN_PATH =
  /(?:^|\/)((?:19|20)\d{2})[/-](0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])(?=[/?#]|$)/g;
const MONTH_ONLY_IN_PATH =
  /(?:^|\/)((?:19|20)\d{2})[/-](0?[1-9]|1[0-2])(?![/-]\d)(?=[/?#]|$)/g;
const COMPACT_DATE_IN_PATH =
  /(?:^|\/)((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=[/?#]|$)/g;

function validUtcPathDate(year: string, month: string, day?: string): boolean {
  const y = Number(year);
  const m = Number(month);
  if (m < 1 || m > 12) return false;
  if (day === undefined) return true;
  const d = Number(day);
  if (d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function pathHasDate(path: string): boolean {
  for (const m of path.matchAll(new RegExp(DATE_WITH_DAY_IN_PATH))) {
    if (validUtcPathDate(m[1], m[2], m[3])) return true;
  }
  for (const m of path.matchAll(new RegExp(MONTH_ONLY_IN_PATH))) {
    if (validUtcPathDate(m[1], m[2])) return true;
  }
  for (const m of path.matchAll(new RegExp(COMPACT_DATE_IN_PATH))) {
    if (validUtcPathDate(m[1], m[2], m[3])) return true;
  }
  return false;
}

function entryHasCredibleArticleDate(e: { url: string }): boolean {
  let parsed: URL;
  try {
    parsed = new URL(e.url);
  } catch {
    return false;
  }
  return isArticleCandidateUrl(parsed) && pathHasDate(parsed.pathname);
}

/** Tally the date evidence in a parsed source's classification sample:
 *  article-candidate entries whose URL path embeds a date. */
export function sitemapDateEvidence(doc: SitemapDoc | null): SitemapDateEvidence {
  const entries = doc?.entries ?? [];
  const sample = entries.slice(0, SITEMAP_INVENTORY_SAMPLE);
  let urlDated = 0;
  for (const e of sample) {
    if (entryHasCredibleArticleDate(e)) urlDated += 1;
  }
  return { urlDated };
}

/**
 * Credible article-date evidence for automatic selection: an article-shaped
 * entry URL itself must carry a date — one such entry in the sample
 * qualifies. `<lastmod>` NEVER qualifies, alone or in aggregate: an update
 * stamp is not a publication date, and qualification must never be inferred
 * from `<lastmod>`. Filename hints and unknown type/language signals are
 * never evidence by themselves.
 */
export function hasCredibleArticleDates(ev: SitemapDateEvidence): boolean {
  return ev.urlDated >= 1;
}

/** A child is current when a reliable lastmod or URL date is recent. Missing
 *  or implausible dates are treated as current (never discarded). */
export function sitemapChildIsCurrent(
  url: string,
  lastmod: string | undefined,
  now: number,
): boolean {
  const fromLastmod = lastmod ? Date.parse(lastmod) : Number.NaN;
  if (Number.isFinite(fromLastmod) && fromLastmod >= 0 && fromLastmod <= now + 86_400_000) {
    return now - fromLastmod <= SITEMAP_CURRENT_WINDOW_MS;
  }
  const m = url.match(/\/(\d{4})[/-](\d{2})(?:[/-](\d{2}))?/);
  if (m) {
    const t = Date.parse(`${m[1]}-${m[2]}-${m[3] ?? '01'}T00:00:00Z`);
    if (Number.isFinite(t)) return now - t <= SITEMAP_CURRENT_WINDOW_MS;
  }
  return true;
}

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
  /** Parsed root document; non-null only when status === 'ok' and the body
   *  was downloaded/parsed (null on a 304 revalidation). */
  doc: SitemapDoc | null;
  /** Why the sitemap could not be used (absent/unavailable only). */
  reason?: string;
  /** True when the server answered 304 Not Modified — use cached entries. */
  notModified?: boolean;
  /** True when a 200 body was byte-identical to the stored content hash. */
  unchanged?: boolean;
  etag?: string;
  lastModified?: string;
  /** Hash of the downloaded XML (skip reparse when unchanged). */
  contentHash?: string;
  /** Raw XML, for add-time language/content classification. */
  xml?: string;
}

export interface SitemapFetchOptions extends SitemapParseOptions {
  /** Stored validators for a conditional request. */
  validators?: { etag?: string; lastModified?: string };
  /** Allow a conditional request when the backend supports it. */
  conditional?: boolean;
  /** Add-time probe cache shared with the inventory pass. */
  cache?: Map<string, SitemapProbeRecord>;
  /** Stored hash of the last downloaded XML; an identical 200 body is not
   *  reparsed (the caller reuses its cached entries). */
  knownContentHash?: string;
}

/** Structured HTTP status attached by the fetch layer, when present. */
function errorStatus(err: unknown): number | null {
  const st = (err as { status?: unknown } | null | undefined)?.status;
  return typeof st === 'number' ? st : null;
}

/** Internal throttle signal: a sitemap source answered HTTP 429. Raised by
 *  the fetch layer (which otherwise never throws), it stops every remaining
 *  probe and — in `discoverFromSitemap` — becomes the persisted per-host
 *  cooldown. It never escapes as a failure: the exported fetch helpers
 *  classify everything else into their results, and the ONE caller that
 *  knows how to back off catches it here. */
class SitemapThrottledError extends Error {
  readonly url: string;
  readonly host: string;
  readonly retryAfterMs?: number;
  constructor(url: string, host: string, retryAfterMs?: number) {
    super(`sitemap throttled (429): ${url}`);
    this.name = 'SitemapThrottledError';
    this.url = url;
    this.host = host;
    this.retryAfterMs = retryAfterMs;
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function throttleSignalFrom(err: unknown, url: string): SitemapThrottledError | null {
  if (errorStatus(err) !== 429) return null;
  return new SitemapThrottledError(
    url,
    hostnameOf(url),
    (err as { retryAfterMs?: number }).retryAfterMs,
  );
}

function sitemapBackoffMs(err: SitemapThrottledError): number {
  return typeof err.retryAfterMs === 'number' && err.retryAfterMs > 0
    ? err.retryAfterMs
    : SITEMAP_BACKOFF_DEFAULT_MS;
}

async function recordSitemapThrottle(
  ctx: ScraperContext,
  err: SitemapThrottledError,
): Promise<{ backoffMs: number; notBefore: number }> {
  const backoffMs = sitemapBackoffMs(err);
  const notBefore = Date.now() + backoffMs;
  if (ctx.sitemapBackoff) await ctx.sitemapBackoff.setNotBefore(err.host, notBefore);
  return { backoffMs, notBefore };
}

/**
 * Fetch ONE sitemap XML URL's text. Firecrawl-selected engines fetch it
 * through the firecrawl scrape backend (the removed `/v2/map` endpoint is
 * NOT the route — the provider returns the sitemap XML wrapped in an HTML
 * shell, which the parser reads from inside); every other engine uses
 * plain HTTP. A target 404/410/429 — reported by firecrawl as
 * `metadata.statusCode` on a successful API call, or carried as structured
 * `status` on an empty-HTML scrape error — surfaces that structured
 * `status`, so classification stays engine-agnostic and never parses the
 * response body. `fetchSitemapAtUrl` maps a structured 429 to the per-host
 * throttle signal; firecrawl transport errors (`/v2/scrape` non-2xx) carry
 * no target status, pass through unchanged, classify `unavailable`, and
 * never persist a target-host cooldown.
 */
async function fetchSitemapXml(
  url: string,
  backends: Backends,
  engine?: string,
): Promise<string> {
  if (engine !== 'firecrawl') return await backends.plain.fetch(url);
  const res = await backends.firecrawl.scrape(url, {});
  const st = Number((res.metadata as { statusCode?: unknown }).statusCode);
  if (st === 404 || st === 410 || st === 429) {
    const err = new Error(`firecrawl scrape ${url} -> ${st}`) as Error & {
      status?: number;
    };
    err.status = st;
    throw err;
  }
  return res.html;
}

/**
 * Fetch and parse the conventional `<origin>/sitemap.xml`. Every failure
 * mode is classified into the result — except HTTP 429, which rethrows the
 * internal throttle signal (see fetchSitemapAtUrl).
 */
export async function fetchSitemap(
  indexUrl: string,
  backends: Backends,
  options?: SitemapParseOptions,
  engine?: string,
): Promise<SitemapFetchResult> {
  const url = sitemapUrlFor(indexUrl);
  if (!url) {
    return { status: 'unavailable', url: String(indexUrl), doc: null, reason: 'invalid index URL' };
  }
  return fetchSitemapAtUrl(url, backends, options, engine);
}

/**
 * Fetch and parse ONE specific sitemap URL. Every failure mode is
 * classified into the result — EXCEPT HTTP 429, which rethrows the internal
 * throttle signal so the discovery caller can persist the per-host backoff.
 */
export async function fetchSitemapAtUrl(
  url: string,
  backends: Backends,
  options?: SitemapFetchOptions,
  engine?: string,
): Promise<SitemapFetchResult> {
  const cache = options?.cache;
  const cached = cache?.get(url);
  if (cached) {
    if (cached.status === 'throttled') {
      throw new SitemapThrottledError(url, hostnameOf(url), cached.retryAfterMs);
    }
    if (cached.status === 'ok') {
      // Reparse the raw XML with the CURRENT options: the cached doc may
      // have been filtered by a different section's `accept` predicate
      // during the add-time dry run.
      const doc = cached.xml
        ? (parseSitemapXmlWith(cached.xml, options ?? {}) ?? cached.doc ?? null)
        : (cached.doc ?? null);
      return {
        status: 'ok',
        url,
        doc,
        ...(cached.xml ? { xml: cached.xml, contentHash: sha1(cached.xml) } : {}),
      };
    }
    return {
      status: cached.status,
      url,
      doc: null,
      ...(cached.reason ? { reason: cached.reason } : {}),
    };
  }

  const remember = (rec: SitemapProbeRecord): void => {
    if (cache) cache.set(url, rec);
  };

  let xml: string;
  let etag: string | undefined;
  let lastModified: string | undefined;
  let contentHash: string | undefined;
  const conditional =
    options?.conditional === true &&
    engine !== 'firecrawl' &&
    typeof backends.plain.fetchConditional === 'function';
  try {
    if (conditional) {
      const res = await backends.plain.fetchConditional!(url, {
        ...(options?.validators?.etag ? { etag: options.validators.etag } : {}),
        ...(options?.validators?.lastModified
          ? { lastModified: options.validators.lastModified }
          : {}),
      });
      etag = res.etag;
      lastModified = res.lastModified;
      if (res.status === 304) {
        return {
          status: 'ok',
          url,
          doc: null,
          notModified: true,
          ...(etag ? { etag } : {}),
          ...(lastModified ? { lastModified } : {}),
        };
      }
      xml = res.body;
    } else {
      xml = await fetchSitemapXml(url, backends, engine);
    }
    contentHash = sha1(xml);
    if (options?.knownContentHash && contentHash === options.knownContentHash) {
      return {
        status: 'ok',
        url,
        doc: null,
        unchanged: true,
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
        contentHash,
      };
    }
  } catch (e) {
    if (e instanceof LocalDispatchCooldownError) throw e;
    const throttle = throttleSignalFrom(e, url);
    if (throttle) {
      remember({
        url,
        status: 'throttled',
        reason: throttle.message,
        ...(throttle.retryAfterMs !== undefined ? { retryAfterMs: throttle.retryAfterMs } : {}),
        fetchedAt: Date.now(),
      });
      throw throttle;
    }
    const msg = String((e as Error)?.message ?? e);
    const st = errorStatus(e);
    if (st === 404 || st === 410) {
      // Genuinely no sitemap — NOT a broken one.
      remember({ url, status: 'absent', reason: `HTTP ${st}`, fetchedAt: Date.now() });
      return { status: 'absent', url, doc: null, reason: `HTTP ${st}` };
    }
    remember({ url, status: 'unavailable', reason: msg, fetchedAt: Date.now() });
    return { status: 'unavailable', url, doc: null, reason: msg };
  }
  const doc = parseSitemapXmlWith(xml, options ?? {});
  if (!doc) {
    const reason = 'response is not a recognizable sitemap (urlset or sitemapindex)';
    remember({ url, status: 'unavailable', xml, reason, fetchedAt: Date.now() });
    return {
      status: 'unavailable',
      url,
      doc: null,
      reason,
      xml,
      ...(contentHash ? { contentHash } : {}),
    };
  }
  remember({ url, status: 'ok', xml, doc, fetchedAt: Date.now() });
  return {
    status: 'ok',
    url,
    doc,
    xml,
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    ...(contentHash ? { contentHash } : {}),
  };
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
    let result: SitemapFetchResult;
    try {
      result = await fetchSitemapAtUrl(
        norm,
        backends,
        {
          accept,
          limit: SITEMAP_MAX_ENTRIES - out.length,
          ...(ctx.sitemapProbeCache ? { cache: ctx.sitemapProbeCache } : {}),
        },
        ctx.engine,
      );
    } catch (e) {
      if (e instanceof SitemapThrottledError || e instanceof LocalDispatchCooldownError) throw e;
      const throttle = throttleSignalFrom(e, norm);
      if (throttle) throw throttle;
      ctx.logger.warn(
        { url: norm, err: String((e as Error)?.message ?? e) },
        'sitemap: child fetch failed — skipping',
      );
      continue;
    }
    const doc = result.doc;
    if (result.status !== 'ok' || !doc) {
      ctx.logger.warn(
        { url: norm, reason: result.reason },
        'sitemap: child is not a recognizable sitemap — skipping',
      );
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
  const result = await fetchSitemapAtUrl(
    url,
    backends,
    { accept, ...(ctx.sitemapProbeCache ? { cache: ctx.sitemapProbeCache } : {}) },
    ctx.engine,
  );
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
  // `<lastmod>` is a prioritization/scheduling hint only — it is NOT a
  // publication date. The article page's own metadata is authoritative.
  return kept.map((e) => ({ url: e.url }));
}

/**
 * One PERSISTED sitemap URL (a robots-advertised hint from
 * `discovery.sitemaps`, or the section's remembered last-good sitemap).
 * The same-origin gate runs BEFORE the fetch — the same protection the
 * sitemap-index children apply — then the full source pipeline runs on the
 * resolved URL.
 */
async function discoverFromPersistedSitemap(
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
    ctx.logger.info({ url: hint }, 'sitemap: persisted sitemap URL is not same-origin — skipping');
    return null;
  }
  return discoverFromSitemapLocation(ctx, backends, section, scope, normalizeUrl(u.href), max);
}

/** The per-section KV key holding the last sitemap that produced accepted
 *  candidates for a section (JSON `{ url, at }`). Per-section on purpose: a
 *  source that fed a different section (e.g. a video-only sitemap for a
 *  video section) is never auto-promoted into this section's discovery. */
const SITEMAP_GOOD_KV = 'sitemap_good';

/** The section's last good sitemap URL (null when none was recorded or the
 *  record is unreadable — promotion is an optimization, never a failure). */
async function rememberedSitemapUrl(
  ctx: ScraperContext,
  section: SectionRef,
): Promise<string | null> {
  try {
    const raw = await ctx.kv.get(`${SITEMAP_GOOD_KV}:${section.section}`);
    if (!raw) return null;
    const rec: unknown = JSON.parse(raw);
    if (rec && typeof rec === 'object' && typeof (rec as { url?: unknown }).url === 'string') {
      const url = (rec as { url: string }).url;
      return url ? url : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Best-effort: remember the sitemap URL that just produced accepted
 *  candidates for THIS section, so the next run probes it first. */
async function rememberGoodSitemap(
  ctx: ScraperContext,
  section: SectionRef,
  url: string,
): Promise<void> {
  try {
    await ctx.kv.set(
      `${SITEMAP_GOOD_KV}:${section.section}`,
      JSON.stringify({ url, at: Date.now() }),
    );
  } catch {
    /* promotion is an optimization — a KV failure must not sink discovery */
  }
}

/** Keep all selected/user-owned inventory rows; bound only unselected auto rows. */
function boundSitemapRecords(records: SitemapSourceRecord[]): SitemapSourceRecord[] {
  const protectedRows = records
    .filter((r) => r.selected || r.selectionSource === 'user')
    .sort((a, b) => Number(b.selected) - Number(a.selected) || b.lastSeenAt - a.lastSeenAt);
  const autoRows = records
    .filter((r) => !r.selected && r.selectionSource !== 'user')
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .slice(0, SITEMAP_MAX_SOURCES);
  return [...protectedRows, ...autoRows];
}

/**
 * In-memory SitemapStore for add-time setup and tests. Selection merging
 * mirrors the DB store: an explicit user choice is sticky; automatic
 * selections may be refreshed by a later classification.
 */
export function createMemorySitemapStore(
  initial: SitemapSourceRecord[] = [],
  mode: 'runtime' | 'setup' = 'setup',
): SitemapStore {
  const sources = new Map<string, SitemapSourceRecord>();
  const scans = new Map<string, SitemapScanRecord>();
  const entries = new Map<string, SitemapEntryRecord[]>();
  for (const r of initial) sources.set(r.url, { ...r });
  const bound = (): void => {
    if (sources.size <= SITEMAP_MAX_SOURCES) return;
    const keep = boundSitemapRecords([...sources.values()]);
    sources.clear();
    for (const r of keep) sources.set(r.url, r);
  };
  return {
    mode,
    async listSources() {
      return [...sources.values()].map((r) => ({ ...r }));
    },
    async upsertSources(records) {
      for (const incoming of records) {
        const prev = sources.get(incoming.url);
        if (!prev) {
          sources.set(incoming.url, { ...incoming });
          continue;
        }
        const userOwned = prev.selectionSource === 'user';
        sources.set(incoming.url, {
          ...incoming,
          selected: userOwned ? prev.selected : incoming.selected,
          selectionSource: userOwned ? prev.selectionSource : incoming.selectionSource,
          firstSeenAt: prev.firstSeenAt,
        });
      }
      bound();
    },
    async getScan(url) {
      const scan = scans.get(url);
      return scan ? { ...scan } : null;
    },
    async setScan(url, scan) {
      scans.set(url, { ...scan });
    },
    async getEntries(url) {
      return (entries.get(url) ?? []).map((e) => ({ ...e }));
    },
    async replaceEntries(url, next) {
      const prev = new Map((entries.get(url) ?? []).map((e) => [e.url, e]));
      entries.set(
        url,
        next.map((e) => {
          const before = prev.get(e.url);
          const lastEmittedAt = e.lastEmittedAt ?? before?.lastEmittedAt;
          return lastEmittedAt ? { ...e, lastEmittedAt } : { ...e };
        }),
      );
    },
    async markEmitted(sourceUrl, urls, at) {
      const norm = (u: string): string => {
        try {
          return normalizeUrl(u);
        } catch {
          return u;
        }
      };
      const wanted = new Set(urls.map(norm));
      const list = entries.get(sourceUrl);
      if (!list) return;
      for (const e of list) if (wanted.has(norm(e.url))) e.lastEmittedAt = at;
    },
  };
}

function parseProbeDoc(probe: SitemapProbeRecord | undefined): SitemapDoc | null {
  if (!probe || probe.status !== 'ok') return null;
  return probe.xml ? parseSitemapXml(probe.xml) : (probe.doc ?? null);
}

function sourceFromProbe(
  url: string,
  origin: SitemapSourceRecord['origin'],
  probe: SitemapProbeRecord | undefined,
  now: number,
  extra: { parentUrl?: string; lastmod?: string } = {},
  parsedDoc?: SitemapDoc | null,
): SitemapSourceRecord {
  const base: SitemapSourceRecord = {
    url,
    origin,
    state: 'unverified',
    kind: 'unknown',
    languages: [],
    content: 'unknown',
    selected: false,
    selectionSource: 'auto',
    entryCount: 0,
    sampleCount: 0,
    lastVerifiedAt: null,
    firstSeenAt: now,
    lastSeenAt: now,
    ...(extra.parentUrl ? { parentUrl: extra.parentUrl } : {}),
    ...(extra.lastmod ? { lastmod: extra.lastmod } : {}),
  };
  const hints = classifySitemapSource(url, null);
  base.languages = hints.languages;
  base.content = hints.content;
  if (!probe) return base;
  if (probe.status === 'throttled') {
    base.state = 'throttled';
    base.note = probe.reason ?? 'HTTP 429';
    return base;
  }
  if (probe.status === 'absent') {
    base.state = 'failed';
    base.note = probe.reason ?? 'not found';
    return base;
  }
  if (probe.status === 'unavailable') {
    base.state = 'failed';
    base.note = probe.reason ?? 'unavailable';
    return base;
  }
  const doc = parsedDoc !== undefined ? parsedDoc : parseProbeDoc(probe);
  if (!doc) {
    base.state = 'failed';
    base.note = 'response is not a recognizable sitemap';
    return base;
  }
  const classified = classifySitemapSource(url, doc, probe.xml);
  base.lastVerifiedAt = probe.fetchedAt;
  base.kind = doc.kind;
  base.languages = classified.languages;
  base.content = classified.content;
  base.entryCount = doc.entries.length;
  base.sampleCount = Math.min(doc.entries.length, SITEMAP_INVENTORY_SAMPLE);
  base.state = doc.entries.length === 0 ? 'empty' : 'verified';
  return base;
}

/** The state/content/language gate for automatic selection. Callers MUST add
 *  the date-evidence gate (`hasCredibleArticleDates`) — a verified article-
 *  shaped source WITHOUT credible article dates is not qualified. */
function autoSelectable(rec: SitemapSourceRecord, preferred: string[]): boolean {
  return (
    rec.state === 'verified' &&
    rec.content === 'article' &&
    languagesSuitable(rec.languages, preferred)
  );
}

function autoEmissionSuppressed(
  rec: SitemapSourceRecord,
  preferred: string[],
  entries: ReadonlyArray<{ url: string }>,
): boolean {
  if (rec.selectionSource !== 'auto' || rec.kind === 'index') return false;
  if (rec.content !== 'article') return true;
  if (!languagesSuitable(rec.languages, preferred)) return true;
  return !entries
    .slice(0, SITEMAP_INVENTORY_SAMPLE)
    .some((e) => entryHasCredibleArticleDate(e));
}

/** Add-time verification sample of an index's children: the FIRST and LAST
 *  `SITEMAP_INVENTORY_MAX_CHILDREN` entries in DOCUMENT order (deduped). A
 *  head-only or newest-`<lastmod>`-first slice hides later shards (e.g.
 *  articles-14.xml) that may carry the recent articles; both ends must be
 *  verified. Indexes with ≤ 2× the cap sample every child. */
function sampleIndexChildren(entries: SitemapEntry[]): SitemapEntry[] {
  if (entries.length <= SITEMAP_INVENTORY_MAX_CHILDREN * 2) return [...entries];
  const out: SitemapEntry[] = [];
  const seen = new Set<string>();
  const push = (e: SitemapEntry): void => {
    if (seen.has(e.url)) return;
    seen.add(e.url);
    out.push(e);
  };
  for (let i = 0; i < SITEMAP_INVENTORY_MAX_CHILDREN; i++) push(entries[i]);
  for (let i = entries.length - SITEMAP_INVENTORY_MAX_CHILDREN; i < entries.length; i++) {
    push(entries[i]);
  }
  return out;
}

function mergeInventoryRecord(
  existing: SitemapSourceRecord | undefined,
  incoming: SitemapSourceRecord,
  autoSelect: boolean,
  preferred: string[],
  probed: boolean,
): SitemapSourceRecord {
  if (existing) {
    if (!probed) {
      const merged: SitemapSourceRecord = {
        ...existing,
        lastSeenAt: Math.max(existing.lastSeenAt, incoming.lastSeenAt),
      };
      if (incoming.parentUrl) {
        merged.parentUrl = incoming.parentUrl;
        if (incoming.lastmod) merged.lastmod = incoming.lastmod;
        else delete merged.lastmod;
      }
      return merged;
    }
    if (incoming.state === 'failed' || incoming.state === 'throttled') {
      const merged: SitemapSourceRecord = {
        ...existing,
        state: incoming.state,
        ...(incoming.note ? { note: incoming.note } : {}),
        lastSeenAt: Math.max(existing.lastSeenAt, incoming.lastSeenAt),
      };
      if (incoming.parentUrl) {
        merged.parentUrl = incoming.parentUrl;
        if (incoming.lastmod) merged.lastmod = incoming.lastmod;
        else delete merged.lastmod;
      }
      return merged;
    }
    // Saved selections are sticky: global language changes affect future
    // recommendations only, never an already saved per-feed selection.
    const merged: SitemapSourceRecord = {
      ...existing,
      ...incoming,
      selected: existing.selected,
      selectionSource: existing.selectionSource,
      firstSeenAt: existing.firstSeenAt,
    };
    delete merged.note;
    if (incoming.parentUrl && !incoming.lastmod) delete merged.lastmod;
    return merged;
  }
  return {
    ...incoming,
    selected: autoSelect && autoSelectable(incoming, preferred),
    selectionSource: 'auto',
  };
}

export interface SitemapInventoryOptions {
  ctx: ScraperContext;
  backends: Backends;
  section: SectionRef;
  config: Record<string, unknown> | undefined;
  store: SitemapStore;
  /** Preferred languages for NEW automatic selections. */
  languages: string[];
  /** New site: auto-select suitable sources. Existing legacy feed: false. */
  autoSelect: boolean;
  now?: number;
}

/**
 * Bounded add-time sitemap inventory. Lists advertised + conventional
 * sources, probes a bounded number of them (roots plus BOTH ends of each
 * index's document order), and records EVERY child of a probed index as an
 * inventory row — unprobed children stay honest unverified candidates. It
 * classifies language/content and persists verification state. It never
 * crawls article pages. After a 429 stops live probing, previously downloaded
 * XML (the probe cache) is still processed without any new fetch, so cached
 * children can be classified and selected while the throttle is still
 * persisted and rethrown. Automatic selection (new rows only, `autoSelect`
 * runs) requires credible article-date evidence: a date in the entry URLs
 * themselves — never `<lastmod>` (alone or in aggregate), a filename hint,
 * an unknown type, or an unknown language. Existing selections are
 * preserved; an index is never re-selected or deselected by a later run.
 */
export async function discoverSitemapInventory(
  opts: SitemapInventoryOptions,
): Promise<SitemapSourceRecord[]> {
  const now = opts.now ?? Date.now();
  const scope = sectionScope(opts.section);
  if (!scope) return [];
  const existing = new Map((await opts.store.listSources()).map((r) => [r.url, r]));
  const candidates = new Map<
    string,
    { origin: SitemapSourceRecord['origin']; parentUrl?: string; lastmod?: string }
  >();
  const add = (
    url: string,
    origin: SitemapSourceRecord['origin'],
    extra: { parentUrl?: string; lastmod?: string } = {},
  ): void => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    if (!/^https?:$/i.test(parsed.protocol) || parsed.origin !== scope.origin) return;
    if (!candidates.has(url)) candidates.set(url, { origin, ...extra });
  };
  for (const url of advertisedSitemapUrls(opts.config).slice(0, SITEMAP_MAX_ADVERTISED)) {
    add(url, 'advertised');
  }
  for (const path of SITEMAP_PROBE_PATHS) add(scope.origin + path, 'conventional');
  for (const rec of existing.values()) add(rec.url, rec.origin, { parentUrl: rec.parentUrl, lastmod: rec.lastmod });
  const good = await rememberedSitemapUrl(opts.ctx, opts.section);
  if (good) add(good, 'last-good');

  const records = new Map<string, SitemapSourceRecord>();
  const queue: Array<
    [
      string,
      { origin: SitemapSourceRecord['origin']; parentUrl?: string; lastmod?: string },
    ]
  > = [...candidates.entries()];
  const queued = new Set(queue.map(([url]) => url));
  const probed = new Set<string>();
  const dateEvidence = new Map<string, SitemapDateEvidence>();
  const childrenByParent = new Map<string, Set<string>>();
  let probes = 0;
  let throttleErr: SitemapThrottledError | null = null;
  let localCooldown: LocalDispatchCooldownError | null = null;
  let cooldownActive = false;
  if (opts.ctx.sitemapBackoff) {
    const notBefore = await opts.ctx.sitemapBackoff.notBefore(hostnameOf(scope.origin));
    cooldownActive = notBefore > Date.now();
  }
  const addEdge = (parentUrl: string, childUrl: string): void => {
    const set = childrenByParent.get(parentUrl) ?? new Set<string>();
    set.add(childUrl);
    childrenByParent.set(parentUrl, set);
  };
  const walkIndex = (url: string, doc: SitemapDoc): void => {
    // EVERY child of a probed index becomes an inventory row; only a bounded
    // sample — BOTH ends of the document order — is probed for verification,
    // so a later shard (e.g. articles-14.xml) is never hidden behind a
    // head-only slice. Unprobed children stay honest unverified candidates
    // (recorded below); reading the index never authorizes its children.
    const sampled = new Set(sampleIndexChildren(doc.entries).map((c) => c.url));
    for (const child of doc.entries) {
      let resolved: URL;
      try {
        resolved = new URL(child.url, url);
      } catch {
        continue;
      }
      if (!/^https?:$/i.test(resolved.protocol) || resolved.origin !== scope.origin) continue;
      const childUrl = normalizeUrl(resolved.href);
      const existingMeta = candidates.get(childUrl);
      if (!existingMeta) {
        const childMeta = {
          origin: 'index' as const,
          parentUrl: url,
          ...(child.lastmod ? { lastmod: child.lastmod } : {}),
        };
        candidates.set(childUrl, childMeta);
      } else if (!existingMeta.parentUrl) {
        existingMeta.parentUrl = url;
        if (child.lastmod) existingMeta.lastmod = child.lastmod;
      }
      addEdge(url, childUrl);
      if (sampled.has(child.url) && !queued.has(childUrl) && !probed.has(childUrl)) {
        const childMeta = candidates.get(childUrl)!;
        queued.add(childUrl);
        queue.push([childUrl, childMeta]);
      }
      const existingRecord = records.get(childUrl);
      if (existingRecord) {
        if (!existingRecord.parentUrl) existingRecord.parentUrl = url;
        if (child.lastmod && !existingRecord.lastmod) existingRecord.lastmod = child.lastmod;
      } else {
        const childIncoming = sourceFromProbe(childUrl, 'index', undefined, now, {
          parentUrl: url,
          ...(child.lastmod ? { lastmod: child.lastmod } : {}),
        });
        records.set(
          childUrl,
          mergeInventoryRecord(
            existing.get(childUrl),
            childIncoming,
            opts.autoSelect,
            opts.languages,
            false,
          ),
        );
      }
    }
  };
  const processUrl = async (
    url: string,
    meta: { origin: SitemapSourceRecord['origin']; parentUrl?: string; lastmod?: string },
    cached: SitemapProbeRecord | undefined,
    allowFetch: boolean,
  ): Promise<boolean> => {
    if (probed.has(url)) return false;
    let probe = cached;
    if (!probe) {
      if (
        !allowFetch ||
        cooldownActive ||
        localCooldown !== null ||
        probes >= SITEMAP_INVENTORY_MAX_PROBES ||
        throttleErr
      ) {
        return false;
      }
      try {
        const res = await fetchSitemapAtUrl(
          url,
          opts.backends,
          { ...(opts.ctx.sitemapProbeCache ? { cache: opts.ctx.sitemapProbeCache } : {}) },
          opts.ctx.engine,
        );
        probe = opts.ctx.sitemapProbeCache?.get(url) ?? {
          url,
          status: res.status,
          ...(res.xml ? { xml: res.xml } : {}),
          ...(res.doc ? { doc: res.doc } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
          fetchedAt: now,
        };
      } catch (e) {
        if (e instanceof LocalDispatchCooldownError) {
          localCooldown = e;
          return false;
        }
        if (e instanceof SitemapThrottledError) {
          throttleErr = e;
          probe = {
            url,
            status: 'throttled',
            reason: e.message,
            ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}),
            fetchedAt: now,
          };
        } else {
          probe = {
            url,
            status: 'unavailable',
            reason: String((e as Error)?.message ?? e),
            fetchedAt: now,
          };
        }
      }
      probes += 1;
    } else if (probe.status === 'throttled') {
      // Cached evidence must not replace the throttle that stopped live probing.
      throttleErr ??= new SitemapThrottledError(
        url,
        hostnameOf(url),
        probe.retryAfterMs,
      );
    }
    probed.add(url);
    const probeDoc = parseProbeDoc(probe);
    const incoming = sourceFromProbe(url, meta.origin, probe, now, meta, probeDoc);
    records.set(
      url,
      mergeInventoryRecord(existing.get(url), incoming, opts.autoSelect, opts.languages, true),
    );
    if (probe?.status === 'ok' && incoming.kind !== 'index') {
      dateEvidence.set(url, sitemapDateEvidence(probeDoc));
    }
    if (incoming.kind === 'index' && probeDoc) walkIndex(url, probeDoc);
    return true;
  };
  let queueCursor = 0;
  const drainQueue = async (allowFetch: boolean): Promise<boolean> => {
    let progressed = false;
    for (; queueCursor < queue.length; queueCursor++) {
      if (allowFetch && throttleErr) break;
      const [url, meta] = queue[queueCursor];
      if (probed.has(url)) continue;
      const cached = opts.ctx.sitemapProbeCache?.get(url);
      if (await processUrl(url, meta, cached, !cached && allowFetch)) progressed = true;
    }
    return progressed;
  };
  await drainQueue(true);
  // Reuse previously downloaded XML even when a 429 stopped live probing.
  // Cached indexes may introduce more candidates; uncached ones remain
  // unverified. Neither this scan nor the queue drain can dispatch a fetch.
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const [url, meta] of [...candidates]) {
      if (probed.has(url)) continue;
      const cached = opts.ctx.sitemapProbeCache?.get(url);
      if (!cached) continue;
      if (await processUrl(url, meta, cached, false)) progressed = true;
    }
    if (await drainQueue(false)) progressed = true;
  }
  for (const [url, meta] of candidates) {
    if (probed.has(url) || records.has(url)) continue;
    const incoming = sourceFromProbe(url, meta.origin, undefined, now, meta);
    records.set(
      url,
      mergeInventoryRecord(existing.get(url), incoming, opts.autoSelect, opts.languages, false),
    );
  }
  for (const rec of records.values()) {
    if (rec.parentUrl) addEdge(rec.parentUrl, rec.url);
  }

  const childrenOf = (url: string): SitemapSourceRecord[] => {
    const out: SitemapSourceRecord[] = [];
    for (const childUrl of childrenByParent.get(url) ?? []) {
      const child = records.get(childUrl);
      if (child) out.push(child);
    }
    return out;
  };
  // Refine indexes to a fixed point so cyclic links converge regardless of
  // record traversal order.
  let refined = true;
  while (refined) {
    refined = false;
    for (const rec of records.values()) {
      if (rec.kind !== 'index') continue;
      const children = childrenOf(rec.url);
      if (children.length === 0) continue;
      const nextContent = children.some((c) => c.content === 'article')
        ? 'article'
        : rec.content;
      const langs = new Set(rec.languages);
      for (const c of children) for (const l of c.languages) langs.add(l);
      const nextLanguages = [...langs].sort();
      const languagesChanged =
        nextLanguages.length !== rec.languages.length ||
        nextLanguages.some((l, i) => l !== rec.languages[i]);
      if (nextContent !== rec.content || languagesChanged) {
        rec.content = nextContent;
        rec.languages = nextLanguages;
        refined = true;
      }
    }
  }

  // Qualification is recursive over urlset leaves: indexes carry no date
  // evidence of their own, and an ancestor qualifies when any descendant leaf
  // is verified, article-classified, credibly dated, and language-suitable.
  const qualified = new Set<string>();
  for (const rec of records.values()) {
    if (
      rec.kind !== 'index' &&
      autoSelectable(rec, opts.languages) &&
      hasCredibleArticleDates(dateEvidence.get(rec.url) ?? NO_DATE_EVIDENCE)
    ) {
      qualified.add(rec.url);
    }
  }
  let propagated = true;
  while (propagated) {
    propagated = false;
    for (const rec of records.values()) {
      if (rec.kind !== 'index' || qualified.has(rec.url)) continue;
      for (const childUrl of childrenByParent.get(rec.url) ?? []) {
        if (qualified.has(childUrl)) {
          qualified.add(rec.url);
          propagated = true;
          break;
        }
      }
    }
  }
  // Recompute automatic selection for NEW rows only (an index may have become
  // suitable after its descendants were classified). Automatic selection
  // demands credible article-date evidence — a date in the entry URLs
  // themselves, never a filename hint, an unknown type, or `<lastmod>` (alone
  // or in aggregate). An index is suitable when at least one descendant leaf
  // carries that evidence — a mixed-language index still reaches its
  // English/German children, while the children themselves are filtered
  // individually at runtime.
  for (const rec of records.values()) {
    if (existing.has(rec.url)) continue;
    rec.selected = opts.autoSelect && qualified.has(rec.url);
    rec.selectionSource = 'auto';
  }
  const bounded = boundSitemapRecords([...records.values()]);
  await opts.store.upsertSources(bounded);
  if (throttleErr) {
    await recordSitemapThrottle(opts.ctx, throttleErr);
    throw throttleErr;
  }
  if (localCooldown) throw localCooldown;
  return bounded;
}

/**
 * Legacy/all-source discovery: used when no runtime SitemapStore is wired
 * (unit tests, add-time setup), where candidates must be found before a
 * selection exists. Runtime scraping never uses this path.
 *
 * Walks the approved sitemap sources IN ORDER — the first source that yields
 * usable candidates wins:
 *
 *  1. the last sitemap that produced accepted candidates for THIS section
 *     (promoted only when still same-origin; the per-section memory means a
 *     video-only sitemap that fed a video section is never auto-promoted
 *     into a written-article section),
 *  2. the robots.txt-advertised sitemap URLs persisted at add time
 *     (`discovery.sitemaps`, capped at `SITEMAP_MAX_ADVERTISED`; robots.txt
 *     itself is never re-fetched at crawl time),
 *  3. the conventional XML locations `/sitemap.xml`, then
 *     `/sitemap_index.xml`, then `/wp-sitemap.xml` (plain HTTP, or via the
 *     firecrawl scrape backend when firecrawl is the selected engine).
 *
 * Returns null only when EVERY source is exhausted without usable candidates
 * (absent/unavailable/zero section URLs/cap overflow), after logging which
 * cases applied — the caller then falls back to its existing listing
 * discovery. An HTTP 429 stops every remaining probe and returns an EMPTY
 * (non-null) list so the caller skips the listing crawl too.
 *
 * `<lastmod>` is a scheduling/prioritization hint only, never a publication
 * date hint.
 */
async function discoverFromAllSources(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  scope: SectionScope,
  max: number,
): Promise<DiscoveredItem[] | null> {
  const hints = advertisedSitemapUrls(ctx.config).slice(0, SITEMAP_MAX_ADVERTISED);
  const good = await rememberedSitemapUrl(ctx, section);
  const sources: Array<{ url: string; persisted: boolean }> = [];
  const push = (url: string, persisted: boolean): void => {
    if (!sources.some((s) => s.url === url)) sources.push({ url, persisted });
  };
  if (good) push(good, true);
  for (const hint of hints) push(hint, true);
  for (const path of SITEMAP_PROBE_PATHS) push(scope.origin + path, false);

  for (const source of sources) {
    const via = source.persisted
      ? await discoverFromPersistedSitemap(ctx, backends, section, scope, source.url, max)
      : await discoverFromSitemapLocation(ctx, backends, section, scope, source.url, max);
    if (via) {
      await rememberGoodSitemap(ctx, section, source.url);
      return via;
    }
  }
  return null;
}

interface CandidateEntry {
  url: string;
  lastmod?: string;
  sourceUrl: string;
  position: number;
  lastEmittedAt?: number;
}

function nextScanAt(
  kind: SitemapSourceRecord['kind'],
  url: string,
  lastmod: string | undefined,
  now: number,
  validatorsAvailable: boolean,
): number {
  let interval: number;
  if (kind === 'index') interval = SITEMAP_INDEX_RECHECK_MS;
  else if (sitemapChildIsCurrent(url, lastmod, now)) interval = SITEMAP_CURRENT_CHILD_RECHECK_MS;
  else interval = SITEMAP_OLD_CHILD_RECHECK_MS;
  // A backend that cannot do conditional requests must not be re-downloaded
  // every run; keep its refresh bounded (and never switch backends silently).
  if (!validatorsAvailable) interval = Math.max(interval, SITEMAP_NO_VALIDATOR_RECHECK_MS);
  return now + interval;
}

interface CollectedSource {
  entries: CandidateEntry[];
  /** The source yielded section-matching article URLs (even if all known). */
  usable: boolean;
}

/**
 * Load one selected source's entries, using cached scan state when it is not
 * due. Indexes recurse into their SELECTED children under the same child
 * budget: reading an index is inventory only — a newly discovered child is
 * recorded as an UNCHECKED candidate and is never fetched or selected by a
 * runtime read; only the saved selection (add-time verification or an
 * explicit operator choice) authorizes a child for article discovery. The
 * saved membership itself is IMMUTABLE at runtime: an unsuitable (non-
 * article/unknown content, no credible article dates, or a language mismatch)
 * saved auto source stays checked but is not emitted. A 304/unchanged 200
 * reuses the cached entries without reparsing.
 */
async function collectSelectedSource(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  scope: SectionScope,
  source: SitemapSourceRecord,
  store: SitemapStore,
  preferred: string[],
  now: number,
  budget: { remaining: number },
  seen: Set<string>,
  skipFetch = false,
): Promise<CollectedSource> {
  if (seen.has(source.url)) return { entries: [], usable: false };
  seen.add(source.url);
  const scan = await store.getScan(source.url);
  const cached = await store.getEntries(source.url);
  const due = !skipFetch && (!scan || scan.nextScanAt <= now);
  let entries = cached;
  let kind = source.kind;
  let emitSuppressed = autoEmissionSuppressed(source, preferred, entries);

  if (due) {
    const supportsConditional =
      ctx.engine !== 'firecrawl' && typeof backends.plain.fetchConditional === 'function';
    const validators =
      scan && (scan.etag || scan.lastModified)
        ? { ...(scan.etag ? { etag: scan.etag } : {}), ...(scan.lastModified ? { lastModified: scan.lastModified } : {}) }
        : undefined;
    let result: SitemapFetchResult;
    try {
      result = await fetchSitemapAtUrl(
        source.url,
        backends,
        {
          conditional: supportsConditional,
          ...(validators ? { validators } : {}),
          ...(scan?.contentHash ? { knownContentHash: scan.contentHash } : {}),
          ...(ctx.sitemapProbeCache ? { cache: ctx.sitemapProbeCache } : {}),
        },
        ctx.engine,
      );
    } catch (e) {
      if (e instanceof SitemapThrottledError) throw e;
      result = {
        status: 'unavailable',
        url: source.url,
        doc: null,
        reason: String((e as Error)?.message ?? e),
      };
    }

    if (result.status === 'ok' && (result.notModified || result.unchanged)) {
      const hasValidators =
        supportsConditional && Boolean(result.etag || result.lastModified || validators);
      await store.setScan(source.url, {
        url: source.url,
        ...(result.etag || scan?.etag ? { etag: result.etag ?? scan?.etag } : {}),
        ...(result.lastModified || scan?.lastModified
          ? { lastModified: result.lastModified ?? scan?.lastModified }
          : {}),
        ...(scan?.contentHash ? { contentHash: scan.contentHash } : {}),
        lastScanAt: now,
        nextScanAt: nextScanAt(kind, source.url, source.lastmod, now, hasValidators),
        lastStatus: 'not-modified',
        entryCount: scan?.entryCount ?? cached.length,
        unchangedCount: (scan?.unchangedCount ?? 0) + 1,
      });
      const nextSource: SitemapSourceRecord = {
        ...source,
        state: cached.length === 0 ? 'empty' : 'verified',
        entryCount: cached.length,
        sampleCount: Math.min(cached.length, SITEMAP_INVENTORY_SAMPLE),
        lastVerifiedAt: now,
        lastSeenAt: now,
      };
      delete nextSource.note;
      await store.upsertSources([nextSource]);
      ctx.logger.info(
        { url: source.url, notModified: !!result.notModified, unchanged: !!result.unchanged },
        'sitemap: unchanged — cached entries reused without reparse',
      );
    } else if (result.status === 'ok' && result.doc) {
      const doc = result.doc;
      kind = doc.kind;
      if (doc.truncated) {
        // Never persist a partial tree as if it were complete: the entry cap
        // overflowed. Keep the previous cache (if any) and retry later.
        ctx.logger.warn(
          { url: source.url, kind, cap: SITEMAP_MAX_ENTRIES },
          'sitemap: selected source exceeds the entry cap — not using a partial set',
        );
        entries = cached;
        await store.setScan(source.url, {
          url: source.url,
          ...(scan?.etag ? { etag: scan.etag } : {}),
          ...(scan?.lastModified ? { lastModified: scan.lastModified } : {}),
          ...(scan?.contentHash ? { contentHash: scan.contentHash } : {}),
          lastScanAt: now,
          nextScanAt: now + SITEMAP_NO_VALIDATOR_RECHECK_MS,
          lastStatus: 'unavailable',
          entryCount: scan?.entryCount ?? cached.length,
          unchangedCount: scan?.unchangedCount ?? 0,
        });
      } else {
        const rawEntries: SitemapEntryRecord[] = doc.entries.map((e, i) => ({
          url: e.url,
          ...(e.lastmod ? { lastmod: e.lastmod } : {}),
          position: i,
        }));
        await store.replaceEntries(source.url, rawEntries);
        entries = await store.getEntries(source.url);
        const hasValidators = Boolean(result.etag || result.lastModified);
        await store.setScan(source.url, {
          url: source.url,
          ...(result.etag ? { etag: result.etag } : {}),
          ...(result.lastModified ? { lastModified: result.lastModified } : {}),
          ...(result.contentHash ? { contentHash: result.contentHash } : {}),
          lastScanAt: now,
          nextScanAt: nextScanAt(kind, source.url, source.lastmod, now, hasValidators),
          lastStatus: 'ok',
          entryCount: doc.entries.length,
          unchangedCount: 0,
        });
        const classified =
          kind === 'urlset'
            ? classifySitemapSource(source.url, doc, result.xml)
            : { languages: source.languages, content: source.content };
        emitSuppressed = autoEmissionSuppressed(
          { ...source, kind, content: classified.content, languages: classified.languages },
          preferred,
          entries,
        );
        if (emitSuppressed) {
          ctx.logger.info(
            { url: source.url, content: classified.content },
            'sitemap: selected source classified unsuitable — kept checked, not emitted',
          );
        }
        const nextSource: SitemapSourceRecord = {
          ...source,
          state: doc.entries.length === 0 ? 'empty' : 'verified',
          kind,
          languages: classified.languages,
          content: classified.content,
          entryCount: doc.entries.length,
          sampleCount: Math.min(doc.entries.length, SITEMAP_INVENTORY_SAMPLE),
          lastVerifiedAt: now,
          lastSeenAt: now,
        };
        delete nextSource.note;
        await store.upsertSources([nextSource]);
      }
    } else {
      // Failed/absent: keep any cached entries (stale-while-error) so unseen
      // URLs are not lost, and retry after a bounded interval.
      await store.setScan(source.url, {
        url: source.url,
        ...(scan?.etag ? { etag: scan.etag } : {}),
        ...(scan?.lastModified ? { lastModified: scan.lastModified } : {}),
        ...(scan?.contentHash ? { contentHash: scan.contentHash } : {}),
        lastScanAt: now,
        nextScanAt: now + SITEMAP_NO_VALIDATOR_RECHECK_MS,
        lastStatus: result.status,
        entryCount: scan?.entryCount ?? cached.length,
        unchangedCount: scan?.unchangedCount ?? 0,
      });
      await store.upsertSources([
        {
          ...source,
          state: 'failed',
          note: result.reason ?? result.status,
          lastSeenAt: now,
        },
      ]);
      ctx.logger.warn(
        { url: source.url, reason: result.reason ?? result.status },
        'sitemap: selected source unusable — trying the next selected source',
      );
    }
  }

  if (kind === 'index') {
    const childEntries = sortByLastmodDesc(entries);
    const existing = new Map((await store.listSources()).map((r) => [r.url, r]));
    const childRecords: SitemapSourceRecord[] = [];
    for (const child of childEntries) {
      let resolved: URL;
      try {
        resolved = new URL(child.url, source.url);
      } catch {
        continue;
      }
      if (!/^https?:$/i.test(resolved.protocol) || resolved.origin !== scope.origin) continue;
      const childUrl = normalizeUrl(resolved.href);
      const prev = existing.get(childUrl);
      if (prev) {
        // A changed index lastmod is a scheduling hint only — but it means
        // the child may have new content, so make it due now. The periodic
        // recheck still applies when the lastmod is unchanged or absent.
        if (child.lastmod !== prev.lastmod) {
          const childScan = await store.getScan(childUrl);
          if (childScan) await store.setScan(childUrl, { ...childScan, nextScanAt: 0 });
        }
        const nextChild: SitemapSourceRecord = { ...prev, lastSeenAt: now };
        if (child.lastmod) nextChild.lastmod = child.lastmod;
        else delete nextChild.lastmod;
        // Reading an index is INVENTORY ONLY: a re-listed child never has
        // its saved selection changed in either direction — only an explicit
        // operator choice (or add-time verification) may select a child.
        childRecords.push(nextChild);
        continue;
      }
      const hints = classifySitemapSource(childUrl, null);
      const rec: SitemapSourceRecord = {
        url: childUrl,
        origin: 'index',
        parentUrl: source.url,
        state: 'unverified',
        kind: 'unknown',
        languages: hints.languages,
        content: hints.content,
        selected: false,
        selectionSource: 'auto',
        entryCount: 0,
        sampleCount: 0,
        lastVerifiedAt: null,
        ...(child.lastmod ? { lastmod: child.lastmod } : {}),
        firstSeenAt: now,
        lastSeenAt: now,
      };
      // A newly discovered child is an UNCHECKED candidate: reading the
      // index for inventory never authorizes it for recurring article
      // discovery, and the saved crawl list is never expanded silently.
      childRecords.push(rec);
    }
    if (childRecords.length) await store.upsertSources(childRecords);

    const plans: Array<{
      child: SitemapSourceRecord;
      due: boolean;
      lastScanAt: number;
      order: number;
    }> = [];
    for (let i = 0; i < childRecords.length; i++) {
      const child = childRecords[i];
      if (!child.selected) continue;
      const childScan = await store.getScan(child.url);
      const due = !childScan || childScan.nextScanAt <= now;
      plans.push({ child, due, lastScanAt: childScan?.lastScanAt ?? 0, order: i });
    }
    const duePlans = plans
      .filter((p) => p.due)
      .sort((a, b) => a.lastScanAt - b.lastScanAt || a.order - b.order);
    const cachedPlans = plans.filter((p) => !p.due);
    const out: CandidateEntry[] = [];
    let usable = false;
    for (const plan of [...duePlans, ...cachedPlans]) {
      let skipFetch = false;
      if (plan.due) {
        if (budget.remaining <= 0) skipFetch = true;
        else budget.remaining -= 1;
      }
      const res = await collectSelectedSource(
        ctx,
        backends,
        section,
        scope,
        plan.child,
        store,
        preferred,
        now,
        budget,
        seen,
        skipFetch,
      );
      if (res.usable) usable = true;
      out.push(...res.entries);
    }
    const fresh = new Map((await store.listSources()).map((r) => [r.url, r]));
    const current = fresh.get(source.url) ?? source;
    const children = childRecords.map((c) => fresh.get(c.url) ?? c);
    const hints = classifySitemapSource(source.url, null);
    const langs = new Set(hints.languages);
    let content = current.content;
    for (const child of children) {
      for (const l of child.languages) langs.add(l);
      if (child.content === 'article') content = 'article';
    }
    const languages = [...langs].sort();
    if (
      content !== current.content ||
      languages.length !== current.languages.length ||
      languages.some((l, i) => l !== current.languages[i])
    ) {
      await store.upsertSources([{ ...current, languages, content }]);
    }
    return { entries: out, usable };
  }

  const sectionEntries: CandidateEntry[] = [];
  for (const e of entries) {
    const matched = matchSectionEntry(e, scope);
    if (!matched) continue;
    sectionEntries.push({
      url: matched.url,
      ...(matched.lastmod ? { lastmod: matched.lastmod } : {}),
      sourceUrl: source.url,
      position: e.position,
      ...(e.lastEmittedAt ? { lastEmittedAt: e.lastEmittedAt } : {}),
    });
  }
  if (emitSuppressed) return { entries: [], usable: false };
  return { entries: sectionEntries, usable: sectionEntries.length > 0 };
}

/**
 * Runtime discovery across SELECTED sources only. The saved membership is
 * immutable here: nothing is ever selected or deselected by a runtime read.
 * Unsuitable saved auto sources stay checked but are not emitted;
 * suitability, verification/status and cooldown/cache behavior are kept
 * separate from membership.
 */
async function discoverFromSelectedSources(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  scope: SectionScope,
  max: number,
  store: SitemapStore,
): Promise<DiscoveredItem[] | null> {
  const now = Date.now();
  const preferred = ctx.sitemapLanguages ?? ['en', 'de'];
  const selected = (await store.listSources())
    .filter((s) => s.selected)
    .sort(
      (a, b) =>
        Number(Boolean(a.parentUrl)) - Number(Boolean(b.parentUrl)) ||
        Number(b.kind === 'index') - Number(a.kind === 'index'),
    );
  if (selected.length === 0) {
    ctx.logger.info(
      { url: section.indexUrl },
      'sitemap: no sitemap sources selected for this feed — using the registered listing page',
    );
    return null;
  }
  const all: CandidateEntry[] = [];
  let usable = false;
  const seen = new Set<string>();
  for (const source of selected) {
    const latest = (await store.listSources()).find((r) => r.url === source.url);
    if (!latest || !latest.selected) continue;
    // Same-origin gate for the selected root too (index children already
    // have it): a tampered/stale inventory row must not become an SSRF or
    // cross-origin fetch target.
    let sourceOrigin: string;
    try {
      const u = new URL(latest.url);
      if (!/^https?:$/i.test(u.protocol)) throw new Error('protocol');
      sourceOrigin = u.origin;
    } catch {
      ctx.logger.warn({ url: latest.url }, 'sitemap: selected source URL is invalid — skipping');
      continue;
    }
    if (sourceOrigin !== scope.origin) {
      ctx.logger.warn(
        { url: latest.url, origin: sourceOrigin, expected: scope.origin },
        'sitemap: selected source is not same-origin — skipping',
      );
      continue;
    }
    const res = await collectSelectedSource(
      ctx,
      backends,
      section,
      scope,
      latest,
      store,
      preferred,
      now,
      { remaining: SITEMAP_MAX_INDEX_CHILDREN },
      seen,
    );
    if (res.usable) usable = true;
    all.push(...res.entries);
  }
  if (!usable) {
    ctx.logger.info(
      { url: section.indexUrl, selected: selected.length },
      'sitemap: no selected source yielded usable article URLs — falling back to the registered listing page',
    );
    return null;
  }

  // Dedupe across selected sources, drop already-stored URLs when the app
  // supplied the known-URL check, then rotate never-emitted entries first so
  // capped/undated URLs are not starved by a stable newest-first prefix.
  const byUrl = new Map<string, CandidateEntry>();
  for (const e of all) if (!byUrl.has(e.url)) byUrl.set(e.url, e);
  const candidates: CandidateEntry[] = [];
  for (const e of byUrl.values()) {
    if (ctx.isExhaustedUrl?.(e.url)) continue;
    if (ctx.isKnownUrl && (await ctx.isKnownUrl(e.url))) continue;
    if (
      ctx.isKnownUrl &&
      e.lastEmittedAt &&
      now - e.lastEmittedAt < SITEMAP_EMIT_RETRY_MS
    ) {
      continue;
    }
    candidates.push(e);
  }
  candidates.sort((a, b) => {
    const aNew = !a.lastEmittedAt;
    const bNew = !b.lastEmittedAt;
    if (aNew !== bNew) return aNew ? -1 : 1;
    if (!aNew && a.lastEmittedAt !== b.lastEmittedAt) {
      return (a.lastEmittedAt ?? 0) - (b.lastEmittedAt ?? 0);
    }
    const am = lastmodMs({ url: a.url, ...(a.lastmod ? { lastmod: a.lastmod } : {}) });
    const bm = lastmodMs({ url: b.url, ...(b.lastmod ? { lastmod: b.lastmod } : {}) });
    const aHas = Number.isFinite(am);
    const bHas = Number.isFinite(bm);
    if (aHas && bHas && am !== bm) return bm - am;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return a.position - b.position;
  });
  const kept = candidates.slice(0, max);
  const bySource = new Map<string, string[]>();
  for (const e of kept) {
    const list = bySource.get(e.sourceUrl) ?? [];
    list.push(e.url);
    bySource.set(e.sourceUrl, list);
  }
  if (store.markEmitted) {
    for (const [sourceUrl, urls] of bySource) await store.markEmitted(sourceUrl, urls, now);
  }
  ctx.logger.info(
    { selected: selected.length, candidates: kept.length, usable },
    'sitemap: discovered candidates from selected sources',
  );
  return kept.map((e) => ({
    url: e.url,
    sitemapPriorEmittedAt: e.lastEmittedAt ?? 0,
  }));
}

/**
 * Sitemap-first discovery for one section.
 *
 * Runtime contexts carry a SitemapStore: only explicitly selected sources
 * are scraped. Reading a selected index is inventory only — newly discovered
 * children are recorded as UNCHECKED candidates and are never crawled or
 * auto-selected until an explicit choice approves them. No selection → the
 * registered listing page is the fallback; an unusable selected source is
 * never replaced by an unselected one. Store-less contexts keep the legacy
 * all-source behavior for compatibility.
 *
 * Returns null when the caller should use its listing crawl; an empty
 * (non-null) list means a 429 cooldown is active and the listing crawl must
 * be skipped too. Throws LocalDispatchCooldownError when an Add-time local
 * dispatch guard refuses a probe; ordinary start-of-discovery cooldowns
 * still return an empty list.
 */
export async function discoverFromSitemap(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
  max: number,
): Promise<DiscoveredItem[] | null> {
  const scope = sectionScope(section);
  if (!scope) return null;

  const backoff = ctx.sitemapBackoff;
  const host = hostnameOf(scope.origin);
  if (backoff) {
    const notBefore = await backoff.notBefore(host);
    if (notBefore > Date.now()) {
      ctx.logger.info(
        { host, until: new Date(notBefore).toISOString() },
        'sitemap: host is in a throttle backoff from an earlier run — skipping sitemap probes and listing fallback',
      );
      return [];
    }
  }

  try {
    const store = ctx.sitemapStore;
    if (store && store.mode === 'runtime') {
      return await discoverFromSelectedSources(ctx, backends, section, scope, max, store);
    }
    return await discoverFromAllSources(ctx, backends, section, scope, max);
  } catch (err) {
    if (err instanceof LocalDispatchCooldownError) throw err;
    if (err instanceof SitemapThrottledError) {
      const { backoffMs, notBefore } = await recordSitemapThrottle(ctx, err);
      ctx.logger.info(
        {
          host: err.host,
          url: err.url,
          retry_after_ms: backoffMs,
          until: new Date(notBefore).toISOString(),
        },
        'sitemap: HTTP 429 — per-host backoff recorded; no further sitemap probes and no listing fallback this run',
      );
      return [];
    }
    ctx.logger.warn(
      { err: String((err as Error)?.message ?? err) },
      'sitemap: discovery error — falling back to listing discovery',
    );
    return null;
  }
}

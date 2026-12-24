import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SITEMAP_MAX_ENTRIES,
  SITEMAP_MAX_INDEX_CHILDREN,
  discoverFromSitemap,
  fetchSitemap,
  parseSitemapXml,
  sitemapUrlFor,
} from '../src/extract/sitemap.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import type { Backends, DiscoveredItem, ScraperContext } from '../src/contract.ts';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const ctx = (config: Record<string, unknown> = {}, discoverMax = 100): ScraperContext => ({
  logger, config, kv: { async get() { return null; }, async set() {}, async del() {} },
  engine: 'plain', discoverMax, follow: true, followDepth: 3, followUntil404: false, waitMs: 0,
});

const section = { section: 'news', indexUrl: 'https://example.test/news' };

const httpError = (url: string, status: number): Error =>
  Object.assign(new Error(`plain fetch ${url} -> ${status}`), { status });

/**
 * Route-table fake backends: every request is recorded; a URL without a
 * route throws the same structured-error shape the plain backend uses for
 * HTTP 404, so an unexpected fetch fails loudly instead of silently passing.
 */
function fakeBackends(routes: Record<string, string | Error>) {
  const requested: string[] = [];
  const backends = {
    plain: {
      async fetch(url: string) {
        requested.push(url);
        const r = Object.prototype.hasOwnProperty.call(routes, url) ? routes[url] : undefined;
        if (r === undefined) throw httpError(url, 404);
        if (r instanceof Error) throw r;
        return r;
      },
    },
    camofox: { async fetch(url: string) { throw new Error(`camofox must not be used: ${url}`); } },
    firecrawl: { async scrape(url: string) { throw new Error(`firecrawl must not be used: ${url}`); } },
  };
  return { backends: backends as unknown as Backends, requested };
}

const urlset = (entries: Array<{ loc: string; lastmod?: string }>): string =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries
    .map(
      (e) =>
        `<url><loc>${e.loc}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ''}</url>`,
    )
    .join('')}</urlset>`;

// ---------------------------------------------------------------------------
// parseSitemapXml
// ---------------------------------------------------------------------------

test('parseSitemapXml reads urlset entries, decodes entities, and keeps lastmod', () => {
  const doc = parseSitemapXml(
    urlset([
      { loc: 'https://example.test/news/a?x=1&amp;y=2', lastmod: '2026-08-05T10:00:00Z' },
      { loc: 'https://example.test/news/b' },
    ]),
  );
  assert.ok(doc);
  assert.equal(doc.kind, 'urlset');
  assert.deepEqual(doc.entries, [
    { url: 'https://example.test/news/a?x=1&y=2', lastmod: '2026-08-05T10:00:00Z' },
    { url: 'https://example.test/news/b' },
  ]);
});

test('parseSitemapXml detects sitemap indexes and tolerates namespace prefixes', () => {
  const index = parseSitemapXml(
    '<sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      '<sm:sitemap><sm:loc>https://example.test/sitemap-news.xml</sm:loc><sm:lastmod>2026-08-06</sm:lastmod></sm:sitemap>' +
      '<sm:sitemap><sm:loc>https://example.test/sitemap-old.xml</sm:loc></sm:sitemap>' +
      '</sm:sitemapindex>',
  );
  assert.ok(index);
  assert.equal(index.kind, 'index');
  assert.deepEqual(index.entries, [
    { url: 'https://example.test/sitemap-news.xml', lastmod: '2026-08-06' },
    { url: 'https://example.test/sitemap-old.xml' },
  ]);
});

test('parseSitemapXml rejects non-sitemap responses and empty input', () => {
  assert.equal(parseSitemapXml(''), null);
  assert.equal(parseSitemapXml('<html><body>soft 404 page</body></html>'), null);
  assert.equal(parseSitemapXml('<?xml version="1.0"?><rss><channel><title>x</title></channel></rss>'), null);
  // A recognizable root but no entries is still a parsed (empty) doc.
  const empty = parseSitemapXml('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>');
  assert.ok(empty);
  assert.equal(empty.kind, 'urlset');
  assert.deepEqual(empty.entries, []);
});

// ---------------------------------------------------------------------------
// fetchSitemap — absent vs broken/unavailable
// ---------------------------------------------------------------------------

test('sitemapUrlFor derives the conventional origin-root location', () => {
  assert.equal(sitemapUrlFor('https://example.test/news'), 'https://example.test/sitemap.xml');
  assert.equal(sitemapUrlFor('https://example.test:8443/a/b/'), 'https://example.test:8443/sitemap.xml');
  assert.equal(sitemapUrlFor('not a url'), null);
});

test('fetchSitemap classifies ok, absent (404/410), and unavailable responses', async () => {
  const ok = await fetchSitemap(section.indexUrl, fakeBackends({ 'https://example.test/sitemap.xml': urlset([{ loc: 'https://example.test/news/a' }]) }).backends);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.doc?.kind, 'urlset');

  for (const status of [404, 410]) {
    const r = await fetchSitemap(
      section.indexUrl,
      fakeBackends({ 'https://example.test/sitemap.xml': httpError('https://example.test/sitemap.xml', status) }).backends,
    );
    assert.equal(r.status, 'absent', `HTTP ${status} must read as absent`);
    assert.equal(r.doc, null);
  }

  // 403 (bot gate) is NOT "absent" — it is unavailable, and the caller falls
  // back to the browser-capable listing crawl.
  const gated = await fetchSitemap(
    section.indexUrl,
    fakeBackends({ 'https://example.test/sitemap.xml': httpError('https://example.test/sitemap.xml', 403) }).backends,
  );
  assert.equal(gated.status, 'unavailable');

  // Soft-404: HTTP 200 with HTML is unparseable → unavailable, not absent.
  const soft404 = await fetchSitemap(section.indexUrl, fakeBackends({ 'https://example.test/sitemap.xml': '<html><body>nope</body></html>' }).backends);
  assert.equal(soft404.status, 'unavailable');

  // Network-style failure without a status → unavailable.
  const net = await fetchSitemap(section.indexUrl, fakeBackends({ 'https://example.test/sitemap.xml': new Error('fetch failed: ECONNREFUSED') }).backends);
  assert.equal(net.status, 'unavailable');

  // Invalid index URL never fetches.
  const bad = await fetchSitemap('garbage', fakeBackends({}).backends);
  assert.equal(bad.status, 'unavailable');
});

// ---------------------------------------------------------------------------
// discoverFromSitemap — filtering, bounds, ordering
// ---------------------------------------------------------------------------

test('discoverFromSitemap applies the shared article filter, dedupes, and excludes the section index', async () => {
  const xml = urlset([
    { loc: 'https://example.test/news/2026/08/05/first-story', lastmod: '2026-08-05' },
    // duplicate (tracking param) — normalizeUrl dedupes it
    { loc: 'https://example.test/news/2026/08/05/first-story?utm_source=news' },
    // non-article path shapes (same filter as anchor discovery)
    { loc: 'https://example.test/category/payments/some-post' },
    { loc: 'https://example.test/tag/markets/article' },
    { loc: 'https://example.test/about' }, // single-segment nav root
    { loc: 'https://example.test/photos/2026/pic.png' }, // binary asset
    // cross-origin
    { loc: 'https://other.test/news/2026/08/05/x' },
    // the section index itself is a listing page
    { loc: 'https://example.test/news' },
    { loc: 'https://example.test/news/' },
  ]);
  const { backends, requested } = fakeBackends({ 'https://example.test/sitemap.xml': xml });
  const items = await discoverFromSitemap(ctx(), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.url),
    ['https://example.test/news/2026/08/05/first-story'],
  );
  assert.equal(items[0].hintDate, undefined);
  assert.deepEqual(requested, ['https://example.test/sitemap.xml']);
});

test('discoverFromSitemap scopes each section to its own path prefix before the cap', async () => {
  const xml = urlset([
    { loc: 'https://example.test/payments/2026/08/01/p1', lastmod: '2026-08-01' },
    { loc: 'https://example.test/crypto/2026/08/05/c1', lastmod: '2026-08-05' },
    { loc: 'https://example.test/payments/2026/08/03/p3', lastmod: '2026-08-03' },
    { loc: 'https://example.test/crypto/2026/08/06/c2', lastmod: '2026-08-06' },
  ]);
  const { backends } = fakeBackends({ 'https://example.test/sitemap.xml': xml });
  const payments = await discoverFromSitemap(
    ctx(),
    backends,
    { section: 'payments', indexUrl: 'https://example.test/payments' },
    1,
  );
  const crypto = await discoverFromSitemap(
    ctx(),
    backends,
    { section: 'crypto', indexUrl: 'https://example.test/crypto' },
    1,
  );
  assert.deepEqual(payments?.map((i) => i.url), ['https://example.test/payments/2026/08/03/p3']);
  assert.deepEqual(crypto?.map((i) => i.url), ['https://example.test/crypto/2026/08/06/c2']);
});

test('discoverFromSitemap keeps future-lastmod URLs but never uses lastmod as a publication hint', async () => {
  const xml = urlset([
    { loc: 'https://example.test/news/2026/08/future', lastmod: '2099-01-01' },
    { loc: 'https://example.test/news/2026/08/past', lastmod: '2026-08-01' },
  ]);
  const { backends } = fakeBackends({ 'https://example.test/sitemap.xml': xml });
  const items = await discoverFromSitemap(ctx(), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.url),
    ['https://example.test/news/2026/08/past', 'https://example.test/news/2026/08/future'],
  );
  assert.equal(items[0].hintDate, undefined);
  assert.equal(items[1].hintDate, undefined);
});

test('discoverFromSitemap falls back when section entries exceed the raw entry cap', async () => {
  const total = SITEMAP_MAX_ENTRIES + 5;
  const entries = Array.from({ length: total }, (_, i) => ({
    loc: `https://example.test/news/2026/08/story-${i}`,
  }));
  const { backends } = fakeBackends({ 'https://example.test/sitemap.xml': urlset(entries) });
  const items = await discoverFromSitemap(ctx(), backends, section, total);
  assert.equal(items, null);
});

test('discoverFromSitemap finds a section after more than the raw cap of other sections', async () => {
  const other = Array.from({ length: SITEMAP_MAX_ENTRIES + 10 }, (_, i) => ({
    loc: `https://example.test/crypto/2026/08/crypto-${i}`,
  }));
  const xml = urlset([
    ...other,
    { loc: 'https://example.test/payments/2026/08/p1' },
    { loc: 'https://example.test/payments/2026/08/p2' },
  ]);
  const { backends } = fakeBackends({ 'https://example.test/sitemap.xml': xml });
  const items = await discoverFromSitemap(
    ctx(),
    backends,
    { section: 'payments', indexUrl: 'https://example.test/payments' },
    10,
  );
  assert.deepEqual(items?.map((i) => i.url), [
    'https://example.test/payments/2026/08/p1',
    'https://example.test/payments/2026/08/p2',
  ]);
});

test('discoverFromSitemap finds a section after the raw cap inside an index child', async () => {
  const index =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>https://example.test/sitemap-all.xml</loc></sitemap>' +
    '</sitemapindex>';
  const other = Array.from({ length: SITEMAP_MAX_ENTRIES + 10 }, (_, i) => ({
    loc: `https://example.test/crypto/2026/08/crypto-${i}`,
  }));
  const xml = urlset([
    ...other,
    { loc: 'https://example.test/payments/2026/08/child-p1' },
  ]);
  const { backends } = fakeBackends({
    'https://example.test/sitemap.xml': index,
    'https://example.test/sitemap-all.xml': xml,
  });
  const items = await discoverFromSitemap(
    ctx(),
    backends,
    { section: 'payments', indexUrl: 'https://example.test/payments' },
    10,
  );
  assert.deepEqual(items?.map((i) => i.url), ['https://example.test/payments/2026/08/child-p1']);
});

test('discoverFromSitemap orders newest-lastmod first and validates lastmod for prioritization only', async () => {
  const xml = urlset([
    { loc: 'https://example.test/news/2026/08/a', lastmod: '2026-08-01' },
    { loc: 'https://example.test/news/2026/08/b' }, // no lastmod — document order after dated ones
    { loc: 'https://example.test/news/2026/08/c', lastmod: '2026-08-03' },
    { loc: 'https://example.test/news/2026/08/d', lastmod: 'not-a-date' }, // implausible → dropped hint
    { loc: 'https://example.test/news/2026/08/e', lastmod: '1900-01-01' }, // out of window → dropped hint
  ]);
  const { backends } = fakeBackends({ 'https://example.test/sitemap.xml': xml });
  const items = await discoverFromSitemap(ctx(), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.url),
    [
      'https://example.test/news/2026/08/c', // newest lastmod
      'https://example.test/news/2026/08/a',
      'https://example.test/news/2026/08/b', // no lastmod, document order
      'https://example.test/news/2026/08/d',
      'https://example.test/news/2026/08/e',
    ],
  );
  assert.equal(items[0].hintDate, undefined);
  assert.equal(items[1].hintDate, undefined);
  assert.equal(items[2].hintDate, undefined);
  assert.equal(items[3].hintDate, undefined);
  assert.equal(items[4].hintDate, undefined);
});

test('discoverFromSitemap caps candidates at the discovery max', async () => {
  const entries = Array.from({ length: 150 }, (_, i) => ({
    loc: `https://example.test/news/2026/08/story-${String(i).padStart(3, '0')}`,
    lastmod: `2026-08-${String(1 + (i % 28)).padStart(2, '0')}`,
  }));
  const { backends } = fakeBackends({ 'https://example.test/sitemap.xml': urlset(entries) });
  const items = await discoverFromSitemap(ctx({}, 10), backends, section, 10);
  assert.ok(items);
  assert.equal(items.length, 10);
  // The cap is applied after newest-lastmod-first prioritization; sitemap
  // lastmod is NOT exposed as a publication hint.
  assert.ok(items.every((i) => i.hintDate === undefined));
  assert.equal(new Set(items.map((i) => i.url)).size, 10);
});

test('discoverFromSitemap fetches sitemap-index children newest-first and skips failed children', async () => {
  const index =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>https://example.test/sitemap-old.xml</loc><lastmod>2026-07-01</lastmod></sitemap>' +
    '<sitemap><loc>https://example.test/sitemap-news.xml</loc><lastmod>2026-08-06</lastmod></sitemap>' +
    '<sitemap><loc>https://example.test/sitemap-gone.xml</loc><lastmod>2026-08-05</lastmod></sitemap>' +
    '</sitemapindex>';
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': index,
    'https://example.test/sitemap-news.xml': urlset([{ loc: 'https://example.test/news/2026/08/06/newest', lastmod: '2026-08-06' }]),
    // sitemap-gone.xml has no route → 404-style throw → skipped, not fatal
    'https://example.test/sitemap-old.xml': urlset([{ loc: 'https://example.test/news/2026/07/01/older' }]),
  });
  const items = await discoverFromSitemap(ctx(), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.url),
    ['https://example.test/news/2026/08/06/newest', 'https://example.test/news/2026/07/01/older'],
  );
  // Root first, then children in lastmod order (newest child before the
  // failed one is still attempted; the failed one is skipped silently).
  assert.deepEqual(requested, [
    'https://example.test/sitemap.xml',
    'https://example.test/sitemap-news.xml',
    'https://example.test/sitemap-gone.xml',
    'https://example.test/sitemap-old.xml',
  ]);
});

test('discoverFromSitemap refuses cross-origin index children before fetching them', async () => {
  const index =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>http://127.0.0.1:8080/internal.xml</loc></sitemap>' +
    '<sitemap><loc>https://evil.test/sitemap.xml</loc></sitemap>' +
    '<sitemap><loc>https://example.test/sitemap-news.xml</loc></sitemap>' +
    '</sitemapindex>';
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': index,
    'http://127.0.0.1:8080/internal.xml': urlset([
      { loc: 'https://example.test/news/2026/08/05/internals' },
    ]),
    'https://evil.test/sitemap.xml': urlset([
      { loc: 'https://example.test/news/2026/08/05/evil' },
    ]),
    'https://example.test/sitemap-news.xml': urlset([
      { loc: 'https://example.test/news/2026/08/05/same-origin' },
    ]),
  });
  const items = await discoverFromSitemap(ctx(), backends, section, 100);
  assert.deepEqual(items?.map((i) => i.url), ['https://example.test/news/2026/08/05/same-origin']);
  assert.deepEqual(requested, [
    'https://example.test/sitemap.xml',
    'https://example.test/sitemap-news.xml',
  ]);
});

test('discoverFromSitemap bounds index children at SITEMAP_MAX_INDEX_CHILDREN', async () => {
  const children = Array.from({ length: SITEMAP_MAX_INDEX_CHILDREN + 5 }, (_, i) => i);
  const index =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    children
      .map(
        (i) =>
          `<sitemap><loc>https://example.test/sitemap-${String(i).padStart(2, '0')}.xml</loc><lastmod>2026-08-${String(28 - i).padStart(2, '0')}</lastmod></sitemap>`,
      )
      .join('') +
    '</sitemapindex>';
  const routes: Record<string, string> = { 'https://example.test/sitemap.xml': index };
  for (const i of children) {
    routes[`https://example.test/sitemap-${String(i).padStart(2, '0')}.xml`] =
      urlset([{ loc: `https://example.test/news/2026/08/story-${i}` }]);
  }
  const { backends, requested } = fakeBackends(routes);
  const items = await discoverFromSitemap(ctx(), backends, section, 1000);
  assert.ok(items);
  // 1 root fetch + exactly the bounded number of child fetches.
  assert.equal(requested.length, 1 + SITEMAP_MAX_INDEX_CHILDREN);
  assert.equal(items.length, SITEMAP_MAX_INDEX_CHILDREN);
});

test('discoverFromSitemap follows a nested index under the same child budget', async () => {
  const index =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>https://example.test/sitemap-mid.xml</loc></sitemap>' +
    '</sitemapindex>';
  const mid =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>https://example.test/sitemap-leaf.xml</loc></sitemap>' +
    '</sitemapindex>';
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': index,
    'https://example.test/sitemap-mid.xml': mid,
    'https://example.test/sitemap-leaf.xml': urlset([{ loc: 'https://example.test/news/2026/08/05/deep', lastmod: '2026-08-05' }]),
  });
  const items = await discoverFromSitemap(ctx(), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/deep']);
  assert.equal(requested.length, 3);
});

// ---------------------------------------------------------------------------
// End-to-end: generic scraper prefers the sitemap, falls back unchanged
// ---------------------------------------------------------------------------

const listingHtml =
  '<html><body><a href="/2026/08/05/listed-article">A listed article headline for the crawl</a></body></html>';

test('generic discovery prefers the sitemap and never fetches the listing page', async () => {
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': urlset([
      { loc: 'https://example.test/news/2026/08/06/sitemap-only', lastmod: '2026-08-06' },
    ]),
    // Deliberately NOT routed: if the crawler touched the listing page the
    // fake would throw and the test would fail.
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(ctx({ extract: { follow: false } }), backends, section);
  assert.deepEqual(items, [
    { url: 'https://example.test/news/2026/08/06/sitemap-only' },
  ]);
  assert.deepEqual(requested, ['https://example.test/sitemap.xml']);
});

test('generic discovery falls back to the listing crawl when the sitemap is absent (404)', async () => {
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': httpError('https://example.test/sitemap.xml', 404),
    // The alternate location is probed too (also absent here) before the
    // listing crawl takes over.
    'https://example.test/news': listingHtml,
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(ctx({ extract: { follow: false } }), backends, section);
  assert.deepEqual(
    items.map((i: DiscoveredItem) => i.url),
    ['https://example.test/2026/08/05/listed-article'],
  );
  assert.deepEqual(requested, [
    'https://example.test/sitemap.xml',
    'https://example.test/sitemap_index.xml',
    'https://example.test/wp-sitemap.xml',
    'https://example.test/news',
  ]);
});

test('generic discovery falls back when the sitemap is broken (soft-404 HTML)', async () => {
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': '<html><head><title>404</title></head><body>not found</body></html>',
    'https://example.test/news': listingHtml,
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(ctx({ extract: { follow: false } }), backends, section);
  assert.deepEqual(
    items.map((i: DiscoveredItem) => i.url),
    ['https://example.test/2026/08/05/listed-article'],
  );
  assert.deepEqual(requested, [
    'https://example.test/sitemap.xml',
    'https://example.test/sitemap_index.xml',
    'https://example.test/wp-sitemap.xml',
    'https://example.test/news',
  ]);
});

test('generic discovery falls back when sitemap article URLs are outside the section prefix', async () => {
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': urlset([
      { loc: 'https://example.test/2026/08/05/sitemap-only' },
    ]),
    'https://example.test/news': listingHtml,
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(ctx({ extract: { follow: false } }), backends, section);
  assert.deepEqual(
    items.map((i: DiscoveredItem) => i.url),
    ['https://example.test/2026/08/05/listed-article'],
  );
  // The parsed-but-section-empty sitemap still lets the alternate location
  // be probed before the listing crawl takes over.
  assert.deepEqual(requested, [
    'https://example.test/sitemap.xml',
    'https://example.test/sitemap_index.xml',
    'https://example.test/wp-sitemap.xml',
    'https://example.test/news',
  ]);
});

test('generic discovery falls back when a parsed sitemap yields no usable article URLs', async () => {
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': urlset([
      { loc: 'https://example.test/' }, // homepage: single segment
      { loc: 'https://example.test/category/payments/x' }, // non-article shape
    ]),
    'https://example.test/news': listingHtml,
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(ctx({ extract: { follow: false } }), backends, section);
  assert.deepEqual(
    items.map((i: DiscoveredItem) => i.url),
    ['https://example.test/2026/08/05/listed-article'],
  );
  assert.deepEqual(requested, [
    'https://example.test/sitemap.xml',
    'https://example.test/sitemap_index.xml',
    'https://example.test/wp-sitemap.xml',
    'https://example.test/news',
  ]);
});

test('generic discovery keeps follow crawling after a sitemap fallback', async () => {
  // Fallback must be the UNCHANGED crawl, follow links included: the index
  // page links a category listing page whose article the crawler must find.
  const indexWithFollow =
    '<html><body><a href="/news/archive">All news archive</a>' +
    '<a href="/2026/08/05/listed-article">A listed article headline for the crawl</a></body></html>';
  const archivePage =
    '<html><body><a href="/2026/07/01/archived-article">An archived article headline from the follow page</a></body></html>';
  const { backends, requested } = fakeBackends({
    'https://example.test/sitemap.xml': httpError('https://example.test/sitemap.xml', 404),
    'https://example.test/news': indexWithFollow,
    'https://example.test/news/archive': archivePage,
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(ctx({ extract: { follow: true, followDepth: 2 } }), backends, section);
  const urls = items.map((i: DiscoveredItem) => i.url).sort();
  assert.deepEqual(urls, [
    'https://example.test/2026/07/01/archived-article',
    'https://example.test/2026/08/05/listed-article',
  ]);
  assert.ok(requested.includes('https://example.test/news/archive'));
});

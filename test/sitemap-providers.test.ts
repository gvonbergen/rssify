import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SITEMAP_MAX_ADVERTISED,
  SITEMAP_PROBE_PATHS,
  advertisedSitemapUrls,
  discoverFromSitemap,
  withAdvertisedSitemaps,
} from '../src/extract/sitemap.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import type { Backends, DiscoveredItem, ScraperContext } from '../src/contract.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const ctx = (
  config: Record<string, unknown> = {},
  engine = 'plain',
  discoverMax = 100,
): ScraperContext => ({
  logger, config, kv: { async get() { return null; }, async set() {}, async del() {} },
  engine, discoverMax, follow: true, followDepth: 3, followUntil404: false, waitMs: 0,
});

const section = { section: 'news', indexUrl: 'https://example.test/news' };

const urlset = (entries: Array<{ loc: string; lastmod?: string }>): string =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries
    .map(
      (e) =>
        `<url><loc>${e.loc}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ''}</url>`,
    )
    .join('')}</urlset>`;

/**
 * Provider-aware fake backends: records every plain fetch and every
 * firecrawl scrape (routed per target URL). A URL without a route throws the
 * same error shape the real backend uses for HTTP 404, so an unexpected
 * fetch fails loudly. `statusCode` on a firecrawl route mimics the provider's
 * `metadata.statusCode` (a target 404/410 arrives on a successful API call).
 */
interface FakeOpts {
  plain?: Record<string, string | Error>;
  firecrawl?: Record<string, { html: string; statusCode?: number } | Error>;
}

const httpError = (kind: 'plain fetch' | 'firecrawl scrape', url: string, status: number): Error =>
  Object.assign(new Error(`${kind} ${url} -> ${status}`), { status });

function fakeBackends(opts: FakeOpts = {}) {
  const plainRequested: string[] = [];
  const scrapeCalls: string[] = [];
  const firecrawl: Backends['firecrawl'] = {
    async scrape(url: string) {
      scrapeCalls.push(url);
      const r = opts.firecrawl?.[url];
      if (r === undefined) throw httpError('firecrawl scrape', url, 404);
      if (r instanceof Error) throw r;
      return {
        html: r.html,
        metadata: r.statusCode === undefined ? {} : { statusCode: r.statusCode },
      };
    },
  };
  const backends: Backends = {
    plain: {
      async fetch(url: string) {
        plainRequested.push(url);
        const r = opts.plain?.[url];
        if (r === undefined) throw httpError('plain fetch', url, 404);
        if (r instanceof Error) throw r;
        return r;
      },
    },
    camofox: { async fetch() { throw new Error('camofox must not be used'); } },
    firecrawl,
  };
  return { backends, plainRequested, scrapeCalls };
}

/** The firecrawl provider's response shape for sitemap XML: the document
 *  wrapped in an HTML shell (observed live: a `webkit-xml-viewer-source-xml`
 *  div around the `<urlset>`/`<sitemapindex>`). */
const fcWrapped = (xml: string): string =>
  `<html xmlns="http://www.w3.org/1999/xhtml"><body><div id="webkit-xml-viewer-source-xml">${xml}</div></body></html>`;

// ---------------------------------------------------------------------------
// Firecrawl-selected engines: sitemap XML via the firecrawl scrape backend
// (the removed /v2/map is NOT the route); plain HTTP for every other engine
// ---------------------------------------------------------------------------

test('firecrawl-selected discovery fetches the sitemap XML through the firecrawl backend', async () => {
  const { backends, plainRequested, scrapeCalls } = fakeBackends({
    firecrawl: {
      'https://example.test/sitemap.xml': {
        html: fcWrapped(
          urlset([{ loc: 'https://example.test/news/2026/08/05/via-xml', lastmod: '2026-08-05' }]),
        ),
      },
    },
  });
  const items = await discoverFromSitemap(ctx({}, 'firecrawl'), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/via-xml']);
  // Default routing: the firecrawl engine fetches the concrete sitemap URL
  // through its scrape backend — plain HTTP is never touched.
  assert.deepEqual(scrapeCalls, ['https://example.test/sitemap.xml']);
  assert.deepEqual(plainRequested, []);
});

test('firecrawl-selected discovery fetches sitemap index children through firecrawl too', async () => {
  const index =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>https://example.test/child.xml</loc><lastmod>2026-08-06</lastmod></sitemap>' +
    '</sitemapindex>';
  const { backends, plainRequested, scrapeCalls } = fakeBackends({
    firecrawl: {
      'https://example.test/sitemap.xml': { html: fcWrapped(index) },
      'https://example.test/child.xml': {
        html: fcWrapped(
          urlset([{ loc: 'https://example.test/news/2026/08/06/from-child', lastmod: '2026-08-06' }]),
        ),
      },
    },
  });
  const items = await discoverFromSitemap(ctx({}, 'firecrawl'), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/06/from-child']);
  assert.equal(items[0].hintDate, '2026-08-06');
  // The index AND its child both ride the firecrawl backend; plain stays out.
  assert.deepEqual(scrapeCalls, [
    'https://example.test/sitemap.xml',
    'https://example.test/child.xml',
  ]);
  assert.deepEqual(plainRequested, []);
});

test('firecrawl-selected discovery classifies unusable and absent responses like the plain path', async () => {
  const blog = { section: 'blog', indexUrl: 'https://firecrawl.dev/blog' };
  const listingHtml =
    '<html><body><a href="/blog/2026/08/05/listed-article">A listed article headline for the crawl</a></body></html>';
  const { backends, plainRequested, scrapeCalls } = fakeBackends({
    firecrawl: {
      // Soft-404 HTML at the first location: unparseable -> unavailable.
      'https://firecrawl.dev/sitemap.xml': { html: '<html><body>nope</body></html>' },
      // The other two locations genuinely absent (provider statusCode).
      'https://firecrawl.dev/sitemap_index.xml': { html: '<h1>404</h1>', statusCode: 404 },
      'https://firecrawl.dev/wp-sitemap.xml': { html: '<h1>404</h1>', statusCode: 404 },
      // The unchanged listing crawl through the same backend.
      'https://firecrawl.dev/blog': { html: listingHtml },
    },
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(
    ctx({ extract: { follow: false } }, 'firecrawl'),
    backends,
    blog,
  );
  assert.deepEqual(
    items.map((i: DiscoveredItem) => i.url),
    ['https://firecrawl.dev/blog/2026/08/05/listed-article'],
  );
  // All three conventional locations probed through firecrawl (no map call,
  // no plain fetch), then the listing crawl.
  assert.deepEqual(scrapeCalls, [
    'https://firecrawl.dev/sitemap.xml',
    'https://firecrawl.dev/sitemap_index.xml',
    'https://firecrawl.dev/wp-sitemap.xml',
    'https://firecrawl.dev/blog',
  ]);
  assert.equal(scrapeCalls.length, SITEMAP_PROBE_PATHS.length + 1);
  assert.deepEqual(plainRequested, []);
});

test('non-firecrawl engines keep the plain-HTTP sitemap path', async () => {
  const { backends, plainRequested, scrapeCalls } = fakeBackends({
    plain: {
      'https://example.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/via-xml', lastmod: '2026-08-05' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctx({}, 'plain'), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/via-xml']);
  assert.deepEqual(plainRequested, ['https://example.test/sitemap.xml']);
  assert.deepEqual(scrapeCalls, []);
});

// ---------------------------------------------------------------------------
// Robots-advertised sitemaps (persisted at add time, consumed at discovery)
// ---------------------------------------------------------------------------

test('advertised sitemaps are consumed before the conventional probes, without any robots.txt fetch', async () => {
  const config = {
    discovery: { sitemaps: ['https://example.test/custom-sitemap.xml'] },
  };
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://example.test/custom-sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/custom-one', lastmod: '2026-08-05' },
      ]),
      // Routed but must NOT be reached: early success stops the chain.
      'https://example.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/conventional' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctx(config), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/custom-one']);
  assert.equal(items[0].hintDate, '2026-08-05');
  // The custom advertised path is the ONLY fetch — no needless conventional
  // probes, and robots.txt itself is never fetched at crawl time.
  assert.deepEqual(plainRequested, ['https://example.test/custom-sitemap.xml']);
  assert.ok(!plainRequested.some((u) => u.includes('robots')));
});

test('an unusable advertised hint falls through to the conventional locations', async () => {
  const config = {
    discovery: { sitemaps: ['https://example.test/custom-sitemap.xml'] },
  };
  const { backends, plainRequested } = fakeBackends({
    // The hinted sitemap is gone (no route → 404-style throw); the
    // conventional location still works.
    plain: {
      'https://example.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/conventional' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctx(config), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/conventional']);
  assert.deepEqual(plainRequested, [
    'https://example.test/custom-sitemap.xml',
    'https://example.test/sitemap.xml',
  ]);
});

test('an advertised hint that is a sitemap index fetches its children', async () => {
  const config = {
    discovery: { sitemaps: ['https://example.test/custom-index.xml'] },
  };
  const index =
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    '<sitemap><loc>https://example.test/custom-child.xml</loc><lastmod>2026-08-06</lastmod></sitemap>' +
    '</sitemapindex>';
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://example.test/custom-index.xml': index,
      'https://example.test/custom-child.xml': urlset([
        { loc: 'https://example.test/news/2026/08/06/from-child', lastmod: '2026-08-06' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctx(config), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/06/from-child']);
  assert.equal(items[0].hintDate, '2026-08-06');
  assert.deepEqual(plainRequested, [
    'https://example.test/custom-index.xml',
    'https://example.test/custom-child.xml',
  ]);
});

test('an off-origin advertised hint is skipped before any fetch', async () => {
  const config = {
    discovery: { sitemaps: ['https://evil.test/sitemap.xml'] },
  };
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://evil.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/evil' },
      ]),
      'https://example.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/same-origin' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctx(config), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/same-origin']);
  // The off-origin hint was refused BEFORE fetching (same protection the
  // index children apply); the conventional source took over.
  assert.deepEqual(plainRequested, ['https://example.test/sitemap.xml']);
});

test('advertised hint consumption is capped at SITEMAP_MAX_ADVERTISED', async () => {
  const hints = Array.from(
    { length: SITEMAP_MAX_ADVERTISED + 5 },
    (_, i) => `https://example.test/hint-${String(i).padStart(2, '0')}.xml`,
  );
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://example.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/conventional' },
      ]),
    },
  });
  const items = await discoverFromSitemap(
    ctx({ discovery: { sitemaps: hints } }),
    backends,
    section,
    100,
  );
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/conventional']);
  // Only the first SITEMAP_MAX_ADVERTISED hints are consumed (all 404 here),
  // then the conventional source succeeds — bounded fetch amplification.
  assert.equal(plainRequested.length, SITEMAP_MAX_ADVERTISED + 1);
  assert.deepEqual(plainRequested.slice(0, SITEMAP_MAX_ADVERTISED), hints.slice(0, SITEMAP_MAX_ADVERTISED));
  assert.equal(plainRequested.at(-1), 'https://example.test/sitemap.xml');
});

test('advertisedSitemapUrls validates defensively and withAdvertisedSitemaps merges without clobbering', () => {
  assert.deepEqual(advertisedSitemapUrls(undefined), []);
  assert.deepEqual(advertisedSitemapUrls({}), []);
  assert.deepEqual(advertisedSitemapUrls({ discovery: 'nope' }), []);
  assert.deepEqual(advertisedSitemapUrls({ discovery: { sitemaps: 'nope' } }), []);
  assert.deepEqual(
    advertisedSitemapUrls({
      discovery: {
        sitemaps: [
          'https://example.test/sitemap.xml',
          'https://example.test/sitemap.xml?utm_source=x', // dedupes
          'not a url', // dropped
          'ftp://example.test/sitemap.xml', // dropped (non-http)
          42, // dropped (non-string)
          '', // dropped
        ],
      },
    }),
    ['https://example.test/sitemap.xml'],
  );
  // Merge preserves existing keys; an empty list is a no-op.
  const base = { extract: { mode: 'anchors' }, discovery: { other: true } };
  const merged = withAdvertisedSitemaps(base, ['https://example.test/a.xml']);
  assert.deepEqual(merged, {
    extract: { mode: 'anchors' },
    discovery: { other: true, sitemaps: ['https://example.test/a.xml'] },
  });
  assert.equal(withAdvertisedSitemaps(base, []), base);
});

// ---------------------------------------------------------------------------
// Conventional locations: alternate index + WordPress core, early success
// ---------------------------------------------------------------------------

test('the alternate /sitemap_index.xml location is used when /sitemap.xml is absent (tradefinanceglobal fixture)', async () => {
  const tfg = {
    section: 'go-to-market',
    indexUrl: 'https://www.tradefinanceglobal.com/go-to-market',
  };
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://www.tradefinanceglobal.com/sitemap_index.xml': fixture(
        'sitemap-index-tradefinanceglobal.xml',
      ),
      'https://www.tradefinanceglobal.com/post-sitemap.xml': fixture(
        'sitemap-urlset-tradefinanceglobal-post.xml',
      ),
      'https://www.tradefinanceglobal.com/page-sitemap.xml': fixture(
        'sitemap-urlset-tradefinanceglobal-page.xml',
      ),
      // /sitemap.xml deliberately absent (404-style throw).
    },
  });
  const items = await discoverFromSitemap(ctx(), backends, tfg, 100);
  assert.ok(items);
  // Section-scoped (e-mandates + /about/ dropped), newest-lastmod first,
  // children merged newest-child-first.
  assert.deepEqual(
    items.map((i) => i.url),
    [
      'https://www.tradefinanceglobal.com/go-to-market/cross-border-payment-rails/',
      'https://www.tradefinanceglobal.com/go-to-market/stablecoin-settlement-briefing/',
      'https://www.tradefinanceglobal.com/go-to-market/liquidity-hub-overview/',
    ],
  );
  assert.equal(items[0].hintDate, '2026-08-21T09:15:00+00:00');
  // sitemap.xml (absent) → sitemap_index.xml → children newest-first; the
  // successful index stops the chain before /wp-sitemap.xml (no needless probe).
  assert.deepEqual(plainRequested, [
    'https://www.tradefinanceglobal.com/sitemap.xml',
    'https://www.tradefinanceglobal.com/sitemap_index.xml',
    'https://www.tradefinanceglobal.com/post-sitemap.xml',
    'https://www.tradefinanceglobal.com/page-sitemap.xml',
  ]);
});

test('the WordPress core /wp-sitemap.xml location is probed after the first two', async () => {
  const wp = { section: 'news', indexUrl: 'https://wpcore.test/news' };
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://wpcore.test/wp-sitemap.xml': urlset([
        { loc: 'https://wpcore.test/news/2026/08/05/wp-core-post', lastmod: '2026-08-05' },
      ]),
      // /sitemap.xml and /sitemap_index.xml deliberately absent.
    },
  });
  const items = await discoverFromSitemap(ctx(), backends, wp, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://wpcore.test/news/2026/08/05/wp-core-post']);
  assert.deepEqual(plainRequested, [
    'https://wpcore.test/sitemap.xml',
    'https://wpcore.test/sitemap_index.xml',
    'https://wpcore.test/wp-sitemap.xml',
  ]);
});

test('an existing site with no saved hints uses the conventional probes unchanged', async () => {
  // No `discovery` config at all: the chain is the three conventional
  // locations only (the pre-feature behavior, extended by the two extra
  // locations).
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://example.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/legacy' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctx({}), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/legacy']);
  assert.deepEqual(plainRequested, ['https://example.test/sitemap.xml']);
});

test('every source exhausted yields null so the caller keeps its listing crawl', async () => {
  const { backends, plainRequested } = fakeBackends({});
  const items = await discoverFromSitemap(
    ctx({ discovery: { sitemaps: ['https://example.test/gone.xml'] } }),
    backends,
    section,
    100,
  );
  assert.equal(items, null);
  assert.deepEqual(plainRequested, [
    'https://example.test/gone.xml',
    'https://example.test/sitemap.xml',
    'https://example.test/sitemap_index.xml',
    'https://example.test/wp-sitemap.xml',
  ]);
});
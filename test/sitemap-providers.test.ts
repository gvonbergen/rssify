import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SITEMAP_MAX_ADVERTISED,
  SITEMAP_MAX_ENTRIES,
  SITEMAP_PROBE_PATHS,
  advertisedSitemapUrls,
  discoverFromSitemap,
  withAdvertisedSitemaps,
} from '../src/extract/sitemap.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import type { Backends, DiscoveredItem, FirecrawlMapOpts, ScraperContext } from '../src/contract.ts';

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
 * Provider-aware fake backends: records every plain fetch, every firecrawl
 * map call (with its options) and every firecrawl scrape. A URL without a
 * plain route throws the same error shape the plain backend uses for HTTP
 * 404, so an unexpected fetch fails loudly. `firecrawlMap: 'absent'` models
 * a backend (e.g. an older self-hosted build) that exposes no map method.
 */
interface FakeOpts {
  plain?: Record<string, string | Error>;
  firecrawlMap?: string[] | Error | 'absent';
  firecrawlScrape?: string;
}

function fakeBackends(opts: FakeOpts = {}) {
  const plainRequested: string[] = [];
  const mapCalls: { url: string; opts?: FirecrawlMapOpts }[] = [];
  const scrapeCalls: string[] = [];
  const firecrawl: Backends['firecrawl'] = {
    async scrape(url: string) {
      scrapeCalls.push(url);
      if (opts.firecrawlScrape === undefined) {
        throw new Error(`firecrawl scrape unexpected: ${url}`);
      }
      return { html: opts.firecrawlScrape, metadata: {} };
    },
  };
  if (opts.firecrawlMap !== 'absent') {
    const mapResult = opts.firecrawlMap; // string[] | Error | undefined
    firecrawl.map = async (url: string, mapOpts?: FirecrawlMapOpts) => {
      mapCalls.push({ url, opts: mapOpts });
      if (mapResult instanceof Error) throw mapResult;
      if (mapResult === undefined) throw new Error(`firecrawl map unexpected: ${url}`);
      return mapResult;
    };
  }
  const backends: Backends = {
    plain: {
      async fetch(url: string) {
        plainRequested.push(url);
        const r = opts.plain?.[url];
        if (r === undefined) throw new Error(`plain fetch ${url} -> 404`);
        if (r instanceof Error) throw r;
        return r;
      },
    },
    camofox: { async fetch() { throw new Error('camofox must not be used'); } },
    firecrawl,
  };
  return { backends, plainRequested, mapCalls, scrapeCalls };
}

/** The firecrawl.dev map fixture's URLs (the backend normalizes links to
 *  strings; the fixture is the raw cloud-API response shape). */
const firecrawlDevLinks = (): string[] => {
  const json = JSON.parse(fixture('firecrawl-map-firecrawl-dev.json')) as {
    links: { url: string }[];
  };
  return json.links.map((l) => l.url);
};

// ---------------------------------------------------------------------------
// Firecrawl sitemap-only map (selected-engine source)
// ---------------------------------------------------------------------------

test('firecrawl-selected discovery uses the sitemap-only map and never touches plain HTTP', async () => {
  const root = { section: 'index', indexUrl: 'https://firecrawl.dev' };
  const { backends, plainRequested, mapCalls } = fakeBackends({
    firecrawlMap: firecrawlDevLinks(),
  });
  const items = await discoverFromSitemap(ctx({}, 'firecrawl'), backends, root, 100);
  assert.ok(items);
  // Article-shaped URLs in map (document) order; /pricing is a single-segment
  // nav root (shared filter) and the utm duplicate dedupes away.
  assert.deepEqual(
    items.map((i) => i.url),
    [
      'https://firecrawl.dev/blog/what-is-firecrawl',
      'https://firecrawl.dev/docs/api-reference',
      'https://firecrawl.dev/blog/scraping-with-ai',
      'https://firecrawl.dev/changelog/map-endpoint',
    ],
  );
  // The map link carries no <lastmod>, so no date hints ride along.
  assert.ok(items.every((i) => i.hintDate === undefined));
  // The dedicated call: sitemap-only mode, entry-cap limit.
  assert.deepEqual(mapCalls, [
    { url: 'https://firecrawl.dev', opts: { sitemap: 'only', limit: SITEMAP_MAX_ENTRIES } },
  ]);
  // Engine isolation in the other direction: the XML sources are untouched.
  assert.deepEqual(plainRequested, []);
});

test('firecrawl map result is section-scoped like every other source', async () => {
  const blog = { section: 'blog', indexUrl: 'https://firecrawl.dev/blog' };
  const { backends } = fakeBackends({ firecrawlMap: firecrawlDevLinks() });
  const items = await discoverFromSitemap(ctx({}, 'firecrawl'), backends, blog, 100);
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.url),
    [
      'https://firecrawl.dev/blog/what-is-firecrawl',
      'https://firecrawl.dev/blog/scraping-with-ai',
    ],
  );
});

test('firecrawl map unavailable falls through all conventional sources, then listing', async () => {
  const blog = { section: 'blog', indexUrl: 'https://firecrawl.dev/blog' };
  const listingHtml =
    '<html><body><a href="/blog/2026/08/05/listed-article">A listed article headline for the crawl</a></body></html>';
  const { backends, plainRequested, mapCalls, scrapeCalls } = fakeBackends({
    firecrawlMap: new Error('firecrawl /v2/map -> 403: forbidden'),
    firecrawlScrape: listingHtml,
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
  // One map attempt, then ALL THREE conventional paths (the map produced no
  // usable links), then the unchanged listing crawl through firecrawl.
  assert.equal(mapCalls.length, 1);
  assert.deepEqual(plainRequested, [
    'https://firecrawl.dev/sitemap.xml',
    'https://firecrawl.dev/sitemap_index.xml',
    'https://firecrawl.dev/wp-sitemap.xml',
  ]);
  assert.ok(scrapeCalls.includes('https://firecrawl.dev/blog'));
});

test('firecrawl map with no links falls back like an unavailable map', async () => {
  const { backends, plainRequested, mapCalls, scrapeCalls } = fakeBackends({
    firecrawlMap: [],
    firecrawlScrape:
      '<html><body><a href="/blog/2026/08/05/listed-article">A listed article headline for the crawl</a></body></html>',
  });
  const scraper = createGenericScraper('test');
  const items = await scraper.discover(
    ctx({ extract: { follow: false } }, 'firecrawl'),
    backends,
    { section: 'blog', indexUrl: 'https://firecrawl.dev/blog' },
  );
  assert.deepEqual(
    items.map((i: DiscoveredItem) => i.url),
    ['https://firecrawl.dev/blog/2026/08/05/listed-article'],
  );
  assert.equal(mapCalls.length, 1);
  assert.equal(plainRequested.length, SITEMAP_PROBE_PATHS.length);
  assert.ok(scrapeCalls.length > 0);
});

test('firecrawl engine without a map backend falls back to the XML sources', async () => {
  const { backends, plainRequested } = fakeBackends({
    firecrawlMap: 'absent',
    plain: {
      'https://example.test/sitemap.xml': urlset([
        { loc: 'https://example.test/news/2026/08/05/via-xml', lastmod: '2026-08-05' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctx({}, 'firecrawl'), backends, section, 100);
  assert.ok(items);
  assert.deepEqual(items.map((i) => i.url), ['https://example.test/news/2026/08/05/via-xml']);
  assert.deepEqual(plainRequested, ['https://example.test/sitemap.xml']);
});

test('non-firecrawl engines never call the firecrawl map', async () => {
  for (const engine of ['plain', 'camofox']) {
    const { backends, mapCalls, plainRequested } = fakeBackends({
      firecrawlMap: firecrawlDevLinks(),
      plain: {
        'https://example.test/sitemap.xml': urlset([
          { loc: 'https://example.test/news/2026/08/05/a' },
        ]),
      },
    });
    const items = await discoverFromSitemap(ctx({}, engine), backends, section, 100);
    assert.ok(items, `engine ${engine} must discover through the XML source`);
    assert.deepEqual(mapCalls, [], `the map must not be called for engine ${engine}`);
    assert.deepEqual(plainRequested, ['https://example.test/sitemap.xml']);
  }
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
  const { backends, plainRequested, mapCalls } = fakeBackends({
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
  assert.deepEqual(mapCalls, []);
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
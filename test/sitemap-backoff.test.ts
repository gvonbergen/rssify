import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  SITEMAP_BACKOFF_DEFAULT_MS,
  discoverFromSitemap,
  fetchSitemapAtUrl,
} from '../src/extract/sitemap.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import {
  kvDel,
  kvGet,
  kvSet,
  sitemapBackoffGet,
  sitemapBackoffSet,
  sitemapBackoffStore,
  type Db,
} from '../src/db.ts';
import { makeTempDir, openTempDb, removeTempDir } from './helpers.ts';
import { FirecrawlBackend } from '../src/backends/firecrawl.ts';
import type {
  Backends,
  DiscoveredItem,
  ScraperContext,
  ScraperKV,
  SectionRef,
} from '../src/contract.ts';

/**
 * Sitemap throttle backoff (HTTP 429) + last-good-sitemap promotion.
 *
 * The Date API is faked (node:test mock timers) so cooldown arithmetic is
 * exact: every case runs at BASE, and a stored `not_before` must equal the
 * expected absolute expiry.
 */
const BASE = 1_700_000_000_000;

const logger = { info() {}, warn() {}, error() {}, debug() {} };

/** The section every case discovers for: origin t.test, prefix /news/. */
const section: SectionRef = { section: 'news', indexUrl: 'https://t.test/news' };

const urlset = (entries: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries
    .map((loc) => `<url><loc>${loc}</loc></url>`)
    .join('')}</urlset>`;

const sitemapIndex = (children: string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${children
    .map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`)
    .join('')}</sitemapindex>`;

/** Error shape the plain backend throws on a target 429, carrying the
 *  Retry-After delay it surfaces (when the server sent one). */
function throttled(url: string, retryAfterMs?: number): Error {
  const e = Object.assign(new Error(`plain fetch ${url} -> 429`), {
    status: 429,
  }) as Error & { status: number; retryAfterMs?: number };
  if (retryAfterMs !== undefined) e.retryAfterMs = retryAfterMs;
  return e;
}

const httpError = (kind: 'plain fetch' | 'firecrawl scrape', url: string, status: number): Error =>
  Object.assign(new Error(`${kind} ${url} -> ${status}`), { status });

interface FakeOpts {
  plain?: Record<string, string | Error>;
  firecrawl?: Record<string, { html: string; statusCode?: number } | Error>;
}

/** Records every plain fetch / firecrawl scrape; unrouted URLs throw the
 *  backend's 404 error shape, so an unexpected fetch fails loudly. */
function fakeBackends(opts: FakeOpts = {}) {
  const plainRequested: string[] = [];
  const scrapeCalls: string[] = [];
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
    firecrawl: {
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
    },
  };
  return { backends, plainRequested, scrapeCalls };
}

function dbKv(db: Db, site: string): ScraperKV {
  return {
    get: async (key) => kvGet(db, site, key),
    set: async (key, value) => {
      kvSet(db, site, key, value);
    },
    del: async (key) => {
      kvDel(db, site, key);
    },
  };
}

/** Context wired exactly like the runtime path: db-backed kv + the
 *  app-wired per-host backoff store. */
function ctxFor(db: Db, engine = 'plain'): ScraperContext {
  return {
    logger,
    config: {},
    kv: dbKv(db, 't'),
    sitemapBackoff: sitemapBackoffStore(db),
    engine,
    discoverMax: 100,
    follow: true,
    followDepth: 3,
    followUntil404: false,
    waitMs: 0,
  };
}

interface RunOpts extends FakeOpts {
  engine?: string;
  /** Absolute `not_before` (epoch ms) to seed for host t.test. */
  seedBackoff?: number;
  /** Remembered last-good sitemap for section 'news'. */
  seedGoodNews?: string;
  /** Remembered last-good sitemap for section 'video'. */
  seedGoodVideo?: string;
}

/** One discovery case on a fresh temp db with the Date API faked to BASE. */
async function runCase(
  opts: RunOpts,
  body: (c: {
    db: Db;
    result: DiscoveredItem[] | null;
    plainRequested: string[];
    scrapeCalls: string[];
  }) => void | Promise<void>,
): Promise<void> {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  if (opts.seedBackoff !== undefined) sitemapBackoffSet(db, 't.test', opts.seedBackoff);
  if (opts.seedGoodNews) {
    kvSet(db, 't', 'sitemap_good:news', JSON.stringify({ url: opts.seedGoodNews, at: BASE - 5000 }));
  }
  if (opts.seedGoodVideo) {
    kvSet(db, 't', 'sitemap_good:video', JSON.stringify({ url: opts.seedGoodVideo, at: BASE - 5000 }));
  }
  const { backends, plainRequested, scrapeCalls } = fakeBackends(opts);
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const result = await discoverFromSitemap(
      ctxFor(db, opts.engine ?? 'plain'),
      backends,
      section,
      100,
    );
    await body({ db, result, plainRequested, scrapeCalls });
  } finally {
    mock.timers.reset();
    db.close();
    await removeTempDir(dir);
  }
}

// ---------------------------------------------------------------------------
// 429 throttle handling
// ---------------------------------------------------------------------------

test('a 429 on a sitemap source stops further probes and persists a per-host cooldown honoring Retry-After', async () => {
  await runCase(
    { plain: { 'https://t.test/sitemap.xml': throttled('https://t.test/sitemap.xml', 120_000) } },
    ({ result, plainRequested, db }) => {
      // Empty NON-null: the caller treats it as a final answer (no listing
      // crawl against a throttled host).
      assert.deepEqual(result, []);
      // Bounded probes: the 429 ended the walk — no index/wp-sitemap probes.
      assert.deepEqual(plainRequested, ['https://t.test/sitemap.xml']);
      // Retry-After honored exactly (fake clock at BASE).
      assert.equal(sitemapBackoffGet(db, 't.test'), BASE + 120_000);
    },
  );
});

test('a 429 without a usable Retry-After falls back to the default cooldown', async () => {
  await runCase(
    { plain: { 'https://t.test/sitemap.xml': throttled('https://t.test/sitemap.xml') } },
    ({ result, db }) => {
      assert.deepEqual(result, []);
      assert.equal(sitemapBackoffGet(db, 't.test'), BASE + SITEMAP_BACKOFF_DEFAULT_MS);
    },
  );
});

test('a 429 with a zero or past Retry-After still persists the default cooldown', async () => {
  await runCase(
    { plain: { 'https://t.test/sitemap.xml': throttled('https://t.test/sitemap.xml', 0) } },
    ({ result, db }) => {
      assert.deepEqual(result, []);
      assert.equal(sitemapBackoffGet(db, 't.test'), BASE + SITEMAP_BACKOFF_DEFAULT_MS);
    },
  );
});

test('an active cooldown skips every sitemap probe and signals no listing fallback', async () => {
  await runCase(
    { seedBackoff: BASE + 3_600_000 },
    ({ result, plainRequested, scrapeCalls }) => {
      assert.deepEqual(result, []);
      // Zero fetches — not even a probe, on either backend.
      assert.deepEqual(plainRequested, []);
      assert.deepEqual(scrapeCalls, []);
    },
  );
});

test('an expired cooldown resumes normal discovery', async () => {
  await runCase(
    {
      seedBackoff: BASE - 1000,
      plain: {
        'https://t.test/sitemap.xml': urlset(['https://t.test/news/a1', 'https://t.test/news/a2']),
      },
    },
    ({ result, plainRequested }) => {
      assert.ok(result && result.length === 2);
      assert.ok(plainRequested.includes('https://t.test/sitemap.xml'));
    },
  );
});

test('a firecrawl metadata 429 routes through the same throttle path', async () => {
  await runCase(
    {
      engine: 'firecrawl',
      firecrawl: {
        'https://t.test/sitemap.xml': { html: '<html>Too Many Requests</html>', statusCode: 429 },
      },
    },
    ({ result, scrapeCalls, db }) => {
      assert.deepEqual(result, []);
      assert.deepEqual(scrapeCalls, ['https://t.test/sitemap.xml']);
      // No Retry-After rides along on metadata → the default cooldown.
      assert.equal(sitemapBackoffGet(db, 't.test'), BASE + SITEMAP_BACKOFF_DEFAULT_MS);
    },
  );
});

test('a firecrawl thrown structured target 429 routes through the throttle path', async () => {
  await runCase(
    {
      engine: 'firecrawl',
      firecrawl: {
        'https://t.test/sitemap.xml': Object.assign(
          new Error('firecrawl returned no HTML for https://t.test/sitemap.xml -> 429'),
          { status: 429 },
        ),
      },
    },
    ({ result, scrapeCalls, db }) => {
      assert.deepEqual(result, []);
      assert.deepEqual(scrapeCalls, ['https://t.test/sitemap.xml']);
      assert.equal(sitemapBackoffGet(db, 't.test'), BASE + SITEMAP_BACKOFF_DEFAULT_MS);
    },
  );
});

test('a firecrawl provider transport 429 is unavailable, not a target-host throttle', async () => {
  const transportError = new Error(
    'firecrawl /v2/scrape -> 429: provider quota exceeded (limit 500, retry 429)',
  );
  const direct = await fetchSitemapAtUrl(
    'https://t.test/sitemap.xml',
    fakeBackends({ firecrawl: { 'https://t.test/sitemap.xml': transportError } }).backends,
    {},
    'firecrawl',
  );
  assert.equal(direct.status, 'unavailable');
  await runCase(
    {
      engine: 'firecrawl',
      firecrawl: {
        'https://t.test/sitemap.xml': transportError,
        'https://t.test/sitemap_index.xml': {
          html: urlset(['https://t.test/news/after-provider-429']),
        },
      },
    },
    ({ result, scrapeCalls, db }) => {
      // The provider-level 429 is unavailable: discovery advances to the next
      // sitemap source instead of treating the target host as throttled.
      assert.deepEqual(result?.map((i) => i.url), ['https://t.test/news/after-provider-429']);
      assert.deepEqual(scrapeCalls, [
        'https://t.test/sitemap.xml',
        'https://t.test/sitemap_index.xml',
      ]);
      assert.equal(sitemapBackoffGet(db, 't.test'), 0);
    },
  );
});

test('a real Firecrawl adapter API 429 is diagnostic-only and discovery advances without a host cooldown', async () => {
  const original = globalThis.fetch;
  const requestedPaths: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    assert.equal(requestUrl, 'https://api.firecrawl.dev/v2/scrape');
    const target = new URL(JSON.parse(String(init?.body)).url);
    requestedPaths.push(target.pathname);
    if (target.pathname === '/sitemap.xml') {
      return new Response('provider quota exceeded', {
        status: 429,
        headers: { 'retry-after': '0' },
      });
    }
    if (target.pathname === '/sitemap_index.xml') {
      return Response.json({
        data: { html: urlset(['https://t.test/news/after-api-429']) },
      });
    }
    throw new Error(`unexpected target ${target.pathname}`);
  }) as typeof fetch;
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const adapter = new FirecrawlBackend({
      mode: 'cloud',
      base_url: 'https://api.firecrawl.dev',
      api_key: 'test-key',
      request_timeout_ms: 5000,
    });
    const backends: Backends = {
      plain: { async fetch() { throw new Error('plain must not be used'); } },
      camofox: { async fetch() { throw new Error('camofox must not be used'); } },
      firecrawl: { scrape: (url, opts) => adapter.scrape(url, opts) },
    };
    const result = await discoverFromSitemap(ctxFor(db, 'firecrawl'), backends, section, 100);
    assert.deepEqual(result?.map((i) => i.url), ['https://t.test/news/after-api-429']);
    assert.equal(sitemapBackoffGet(db, 't.test'), 0);
    assert.deepEqual(requestedPaths, ['/sitemap.xml', '/sitemap.xml', '/sitemap_index.xml']);
  } finally {
    mock.timers.reset();
    db.close();
    await removeTempDir(dir);
    globalThis.fetch = original;
  }
});

test('a plain 429 on an index child stops the walk and suppresses the listing crawl', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  const { backends, plainRequested } = fakeBackends({
    plain: {
      'https://t.test/sitemap.xml': sitemapIndex([
        'https://t.test/child-a.xml',
        'https://t.test/child-b.xml',
      ]),
      'https://t.test/child-a.xml': throttled('https://t.test/child-a.xml', 90_000),
      'https://t.test/child-b.xml': urlset(['https://t.test/news/never-probed']),
      'https://t.test/news': '<html><body>listing</body></html>',
    },
  });
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const scraper = createGenericScraper('t');
    const result = await scraper.discover(ctxFor(db), backends, section);
    assert.deepEqual(result, []);
    assert.deepEqual(plainRequested, [
      'https://t.test/sitemap.xml',
      'https://t.test/child-a.xml',
    ]);
    assert.equal(sitemapBackoffGet(db, 't.test'), BASE + 90_000);
  } finally {
    mock.timers.reset();
    db.close();
    await removeTempDir(dir);
  }
});

test('a firecrawl metadata 429 on an index child stops the walk and persists the cooldown', async () => {
  await runCase(
    {
      engine: 'firecrawl',
      firecrawl: {
        'https://t.test/sitemap.xml': {
          html: sitemapIndex(['https://t.test/child-a.xml', 'https://t.test/child-b.xml']),
        },
        'https://t.test/child-a.xml': { html: '<html>Too Many Requests</html>', statusCode: 429 },
        'https://t.test/child-b.xml': { html: urlset(['https://t.test/news/never-probed']) },
      },
    },
    ({ result, scrapeCalls, db }) => {
      assert.deepEqual(result, []);
      assert.deepEqual(scrapeCalls, [
        'https://t.test/sitemap.xml',
        'https://t.test/child-a.xml',
      ]);
      assert.equal(sitemapBackoffGet(db, 't.test'), BASE + SITEMAP_BACKOFF_DEFAULT_MS);
    },
  );
});

test('a 404 or 410 index child is skipped without stopping the walk', async () => {
  await runCase(
    {
      plain: {
        'https://t.test/sitemap.xml': sitemapIndex([
          'https://t.test/child-a.xml',
          'https://t.test/child-b.xml',
          'https://t.test/child-c.xml',
        ]),
        'https://t.test/child-a.xml': httpError(
          'plain fetch',
          'https://t.test/child-a.xml',
          404,
        ),
        'https://t.test/child-b.xml': httpError(
          'plain fetch',
          'https://t.test/child-b.xml',
          410,
        ),
        'https://t.test/child-c.xml': urlset(['https://t.test/news/from-child-c']),
      },
    },
    ({ result, plainRequested, db }) => {
      assert.deepEqual(result?.map((i) => i.url), ['https://t.test/news/from-child-c']);
      assert.deepEqual(plainRequested, [
        'https://t.test/sitemap.xml',
        'https://t.test/child-a.xml',
        'https://t.test/child-b.xml',
        'https://t.test/child-c.xml',
      ]);
      assert.equal(sitemapBackoffGet(db, 't.test'), 0);
    },
  );
});

test('a firecrawl transport 429 on an index child is skipped without a cooldown or stopping the walk', async () => {
  await runCase(
    {
      engine: 'firecrawl',
      firecrawl: {
        'https://t.test/sitemap.xml': {
          html: sitemapIndex(['https://t.test/child-a.xml', 'https://t.test/child-b.xml']),
        },
        'https://t.test/child-a.xml': new Error(
          'firecrawl /v2/scrape -> 429: provider limit (500, retry 429)',
        ),
        'https://t.test/child-b.xml': { html: urlset(['https://t.test/news/from-child-b']) },
      },
    },
    ({ result, scrapeCalls, db }) => {
      assert.deepEqual(result?.map((i) => i.url), ['https://t.test/news/from-child-b']);
      assert.deepEqual(scrapeCalls, [
        'https://t.test/sitemap.xml',
        'https://t.test/child-a.xml',
        'https://t.test/child-b.xml',
      ]);
      assert.equal(sitemapBackoffGet(db, 't.test'), 0);
    },
  );
});

test('sitemap backoff writes only extend an existing cooldown', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    sitemapBackoffSet(db, 't.test', BASE + 3_600_000);
    sitemapBackoffSet(db, 't.test', BASE + 10_000);
    assert.equal(sitemapBackoffGet(db, 't.test'), BASE + 3_600_000);
    sitemapBackoffSet(db, 't.test', BASE + 7_200_000);
    assert.equal(sitemapBackoffGet(db, 't.test'), BASE + 7_200_000);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('generic discover returns the empty backoff result without crawling the listing', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  sitemapBackoffSet(db, 't.test', BASE + 3_600_000);
  const { backends, plainRequested } = fakeBackends({});
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const scraper = createGenericScraper('t');
    const result = await scraper.discover(ctxFor(db), backends, section);
    assert.deepEqual(result, []);
    // The section index page was never fetched: no listing-crawl fallback
    // against an active cooldown.
    assert.deepEqual(plainRequested, []);
  } finally {
    mock.timers.reset();
    db.close();
    await removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Last-good-sitemap promotion
// ---------------------------------------------------------------------------

test("the section's last good sitemap is promoted first and re-recorded", async () => {
  await runCase(
    {
      seedGoodNews: 'https://t.test/custom-sitemap.xml',
      plain: { 'https://t.test/custom-sitemap.xml': urlset(['https://t.test/news/b1']) },
    },
    ({ result, plainRequested, db }) => {
      assert.ok(result && result.length === 1);
      // The remembered source is probed BEFORE the conventional locations.
      assert.equal(plainRequested[0], 'https://t.test/custom-sitemap.xml');
      // Success re-records the promotion at the run's time (fake clock).
      const rec = JSON.parse(kvGet(db, 't', 'sitemap_good:news') ?? '{}') as {
        url?: string;
        at?: number;
      };
      assert.equal(rec.url, 'https://t.test/custom-sitemap.xml');
      assert.equal(rec.at, BASE);
    },
  );
});

test('a good sitemap recorded for another section is never auto-promoted here', async () => {
  await runCase(
    { seedGoodVideo: 'https://t.test/video-sitemap.xml' },
    ({ result, plainRequested }) => {
      // Exhausted normally: the video section's source was never consulted
      // for the written 'news' section (per-section memory).
      assert.equal(result, null);
      assert.ok(!plainRequested.includes('https://t.test/video-sitemap.xml'));
    },
  );
});

test('a video-only sitemap is never recorded as good for a written section', async () => {
  await runCase(
    {
      plain: {
        'https://t.test/sitemap.xml': urlset(['https://t.test/video/v1', 'https://t.test/video/v2']),
      },
    },
    ({ result, db }) => {
      // Video URLs outside the /news/ section prefix yield no candidates.
      assert.equal(result, null);
      // ...so nothing is recorded: a video-only source can never be
      // auto-promoted into the written-article feed.
      assert.equal(kvGet(db, 't', 'sitemap_good:news'), null);
    },
  );
});
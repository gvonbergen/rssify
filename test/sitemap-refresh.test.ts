import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySitemapConsumer,
  refreshSiteSitemaps,
  validateExplicitSitemapUrls,
} from '../src/sitemap-refresh.ts';
import { advertisedSitemapUrls } from '../src/extract/sitemap.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import { crawlerUserAgent } from '../src/robots.ts';
import { buildBackends } from '../src/backends/index.ts';
import {
  countItems,
  getSection,
  getSite,
  insertItem,
  insertRun,
  insertSection,
  insertSite,
  runsForSite,
  type Db,
} from '../src/db.ts';
import { makeTempDir, openTempDb, removeTempDir } from './helpers.ts';

/**
 * Stub globalThis.fetch (the boundary the robots/add tests use too):
 * records every requested URL and its user-agent header, delegates to
 * `routes` (which may throw a sentinel to prove how far the flow got).
 */
function stubFetch(routes: (url: string) => Response): {
  fetched: string[];
  uaBy: Record<string, string | undefined>;
  restore: () => void;
} {
  const original = globalThis.fetch;
  const fetched: string[] = [];
  const uaBy: Record<string, string | undefined> = {};
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    fetched.push(url);
    const headers = init?.headers;
    uaBy[url] =
      headers instanceof Headers
        ? (headers.get('user-agent') ?? undefined)
        : ((headers as Record<string, string> | undefined)?.['user-agent'] ?? undefined);
    return routes(url);
  }) as typeof fetch;
  return { fetched, uaBy, restore: () => void (globalThis.fetch = original) };
}

/** Seed a synthetic EXISTING generic feed (registered before the add-time
 *  robots capture — no `discovery.sitemaps` in its config). */
function seedExistingFeed(db: Db, site: string, cfg: Record<string, unknown>): void {
  insertSite(db, {
    site,
    url: `https://${site}.test`,
    title: `${site} feed`,
    description: '',
    schedule: '*/5 * * * *',
    config_json: JSON.stringify(cfg),
    module_path: `sites/${site}.ts`,
    private: 0,
    created_at: 1_700_000_000_000,
  });
  insertSection(db, {
    site,
    section: 'news',
    index_url: `https://${site}.test/news`,
    title: 'News',
    description: '',
    created_at: 1_700_000_000_001,
  });
}

// A robots.txt whose Sitemap: block mixes usable directives with the exact
// junk the harvest must drop (non-http scheme, non-absolute URL, comment).
const robotsWithHints = (site: string): string =>
  'User-agent: *\n' +
  'Disallow:\n' +
  `Sitemap: https://${site}.test/sitemap.xml\n` +
  `Sitemap: https://${site}.test/custom-sitemap.xml\n` +
  `Sitemap: ftp://${site}.test/bad.xml\n` +
  'Sitemap: relative-sitemap.xml\n' +
  `# Sitemap: https://${site}.test/commented-out.xml\n`;

const customUrlset = (site: string): string =>
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
  `<url><loc>https://${site}.test/news/2026/08/01/alpha</loc><lastmod>2026-08-01</lastmod></url>` +
  `<url><loc>https://${site}.test/news/2026/08/02/beta</loc><lastmod>2026-08-02</lastmod></url>` +
  `<url><loc>https://${site}.test/news/2026/08/03/gamma</loc><lastmod>2026-08-03</lastmod></url>` +
  '</urlset>';

// ---------------------------------------------------------------------------
// Consumer classification
// ---------------------------------------------------------------------------

test('classifySitemapConsumer distinguishes hint-capable and hint-incapable discovery', () => {
  assert.equal(
    classifySitemapConsumer({ module_path: 'sites/oldfeed.ts', config_json: JSON.stringify({ template: 'generic' }) }).kind,
    'generic',
  );
  // The youtube-channel source is marked by module path OR the template key.
  assert.equal(
    classifySitemapConsumer({ module_path: 'sites/youtube-channel.ts', config_json: '{}' }).kind,
    'youtube-channel',
  );
  assert.equal(
    classifySitemapConsumer({ module_path: 'sites/whatever.ts', config_json: JSON.stringify({ template: 'youtube-channel' }) }).kind,
    'youtube-channel',
  );
  assert.equal(classifySitemapConsumer({ module_path: 'sites/googlenews.ts', config_json: '{}' }).kind, 'googlenews');
  const custom = classifySitemapConsumer({
    module_path: 'sites/handwritten.ts',
    config_json: JSON.stringify({ extract: { mode: 'auto' } }),
  });
  assert.equal(custom.kind, 'custom');
  assert.match(custom.note, /discover\(\)/);
  // Every verdict carries a clear description for the CLI report.
  for (const row of [
    { module_path: 'sites/oldfeed.ts', config_json: JSON.stringify({ template: 'generic' }) },
    { module_path: 'sites/youtube-channel.ts', config_json: '{}' },
    { module_path: 'sites/googlenews.ts', config_json: '{}' },
    { module_path: 'sites/handwritten.ts', config_json: '{}' },
    { module_path: 'sites/broken.ts', config_json: '{malformed' },
  ]) {
    assert.ok(classifySitemapConsumer(row).note.length > 0);
  }
});

test('validateExplicitSitemapUrls normalizes, dedupes, and rejects non-http values', () => {
  assert.deepEqual(validateExplicitSitemapUrls([]), []);
  assert.deepEqual(
    validateExplicitSitemapUrls([
      `https://a.test/s.xml#frag`,
      'https://a.test/s.xml',
      ' https://a.test/s.xml ',
      'https://a.test/other.xml',
    ]),
    ['https://a.test/s.xml', 'https://a.test/other.xml'],
  );
  assert.throws(() => validateExplicitSitemapUrls(['ftp://a.test/s.xml']), /invalid sitemap URL/);
  assert.throws(() => validateExplicitSitemapUrls(['']), /invalid sitemap URL/);
  assert.throws(() => validateExplicitSitemapUrls(['not a url']), /invalid sitemap URL/);
});

// ---------------------------------------------------------------------------
// End to end: one synthetic existing feed
// ---------------------------------------------------------------------------

test('refresh updates an existing generic feed in place and later discovery reuses the hints without a robots fetch', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const site = 'oldfeed';
  const seedCfg = {
    title: 'Old Feed',
    template: 'generic',
    extract: { mode: 'auto', max: 42 },
    discovery: { seeded: true },
    scrape_delay: { lower_sec: 5, upper_sec: 9 },
  };
  seedExistingFeed(db, site, seedCfg);
  // Article + run history that must survive the refresh untouched.
  insertItem(db, {
    site,
    hash: 'h1',
    url: `https://${site}.test/news/2026/08/03/gamma`,
    title: 'Gamma',
    published_at: 1_700_000_000_100,
    first_seen: 1_700_000_000_200,
    content_path: `data/${site}/h1.html`,
    content_hash: 'c1',
    raw_path: null,
  });
  const runId = insertRun(db, site, 1_700_000_000_000);
  const before = getSite(db, site);
  assert.ok(before);

  const robotsUrl = `https://${site}.test/robots.txt`;
  const stub = stubFetch((url) => {
    if (url === robotsUrl) {
      return new Response(robotsWithHints(site), { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let outcome;
  try {
    outcome = await refreshSiteSitemaps(db, config, site);
  } finally {
    stub.restore();
  }

  assert.equal(outcome.status, 'updated');
  assert.equal(outcome.dryRun, false);
  // EXACTLY one robots request — the sitemap XML itself is never fetched.
  assert.deepEqual(stub.fetched, [robotsUrl]);
  assert.equal(stub.uaBy[robotsUrl], crawlerUserAgent(config));
  // Only the valid absolute http(s) directives survive, in document order.
  assert.deepEqual(outcome.sitemaps, [
    `https://${site}.test/sitemap.xml`,
    `https://${site}.test/custom-sitemap.xml`,
  ]);
  assert.deepEqual(outcome.previous, []);

  // Persisted IN PLACE: the hints land under discovery.sitemaps and every
  // unrelated setting is preserved.
  const after = getSite(db, site);
  assert.ok(after);
  const cfgAfter = JSON.parse(after.config_json) as Record<string, unknown>;
  assert.deepEqual(advertisedSitemapUrls(cfgAfter), outcome.sitemaps);
  assert.equal(cfgAfter['template'], 'generic');
  assert.deepEqual(cfgAfter['extract'], seedCfg.extract);
  assert.deepEqual(cfgAfter['scrape_delay'], seedCfg.scrape_delay);
  assert.equal((cfgAfter['discovery'] as Record<string, unknown>)['seeded'], true);
  // Site identity, feed URLs, module, schedule — and item/run history — untouched.
  assert.equal(after.url, before.url);
  assert.equal(after.title, before.title);
  assert.equal(after.module_path, before.module_path);
  assert.equal(after.schedule, before.schedule);
  const sec = getSection(db, site, 'news');
  assert.ok(sec);
  assert.equal(sec.index_url, `https://${site}.test/news`);
  assert.equal(countItems(db, site), 1);
  const runs = runsForSite(db, site);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, runId);

  // LATER (runtime-shaped) discovery: the persisted config drives the hints —
  // robots.txt is NEVER re-fetched at crawl time. The first hint is absent
  // (404), so discovery falls through to the second — both WITHOUT robots.
  const stub2 = stubFetch((url) => {
    if (url === `https://${site}.test/sitemap.xml`) {
      return new Response('', { status: 404 });
    }
    if (url === `https://${site}.test/custom-sitemap.xml`) {
      return new Response(customUrlset(site), { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    const scraper = createGenericScraper(site);
    const items = await scraper.discover(
      {
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        config: JSON.parse(after.config_json) as Record<string, unknown>,
        kv: { async get() { return null; }, async set() {}, async del() {} },
        engine: 'plain',
        discoverMax: 100,
        follow: true,
        followDepth: 3,
        followUntil404: false,
        waitMs: 0,
      },
      buildBackends(config),
      { section: 'news', indexUrl: `https://${site}.test/news` },
    );
    assert.deepEqual(
      items.map((i) => i.url),
      [
        `https://${site}.test/news/2026/08/03/gamma`, // newest lastmod first
        `https://${site}.test/news/2026/08/02/beta`,
        `https://${site}.test/news/2026/08/01/alpha`,
      ],
    );
    assert.deepEqual(stub2.fetched, [
      `https://${site}.test/sitemap.xml`, // first hint: absent (404)
      `https://${site}.test/custom-sitemap.xml`, // second hint: the usable one
    ]);
  } finally {
    stub2.restore();
  }
  db.close();
  await removeTempDir(dir);
});

test('dry-run shows the set that would be saved without mutating the feed', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const site = 'dryfeed';
  seedExistingFeed(db, site, { template: 'generic', extract: { mode: 'auto' } });
  const before = getSite(db, site);
  assert.ok(before);
  const robotsUrl = `https://${site}.test/robots.txt`;
  const stub = stubFetch((url) => {
    if (url === robotsUrl) {
      return new Response(
        `User-agent: *\nSitemap: https://${site}.test/custom-sitemap.xml\n`,
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let outcome;
  try {
    outcome = await refreshSiteSitemaps(db, config, site, { dryRun: true });
  } finally {
    stub.restore();
  }
  assert.equal(outcome.status, 'dry-run');
  assert.equal(outcome.dryRun, true);
  assert.deepEqual(outcome.sitemaps, [`https://${site}.test/custom-sitemap.xml`]);
  assert.equal(outcome.previous.length, 0);
  // Non-mutation: the stored config is byte-identical after the dry run.
  assert.equal(getSite(db, site)?.config_json, before.config_json);
  assert.deepEqual(stub.fetched, [robotsUrl]);
  db.close();
  await removeTempDir(dir);
});

test('explicit sitemap URLs are saved without any robots.txt fetch', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const site = 'explicitfeed';
  seedExistingFeed(db, site, { template: 'generic', extract: { mode: 'auto' } });
  const stub = stubFetch(() => {
    throw new Error('SENTINEL_NO_FETCH_EXPECTED');
  });
  let outcome;
  try {
    outcome = await refreshSiteSitemaps(db, config, site, {
      sitemapUrls: [
        `https://${site}.test/explicit-sitemap.xml`,
        // Same URL after normalization (host case + fragment) — deduped.
        `HTTPS://${site}.test/explicit-sitemap.xml#frag`,
        `https://${site}.test/other.xml`,
      ],
    });
  } finally {
    stub.restore();
  }
  assert.equal(outcome.status, 'updated');
  assert.deepEqual(outcome.sitemaps, [
    `https://${site}.test/explicit-sitemap.xml`,
    `https://${site}.test/other.xml`,
  ]);
  // No robots request AND no sitemap-XML request: the URLs are persisted as-is.
  assert.deepEqual(stub.fetched, []);
  assert.deepEqual(
    advertisedSitemapUrls(JSON.parse(getSite(db, site)?.config_json ?? '{}')),
    outcome.sitemaps,
  );
  db.close();
  await removeTempDir(dir);
});

test('invalid explicit sitemap URLs throw before any fetch or write', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const site = 'badurlfeed';
  seedExistingFeed(db, site, {
    template: 'generic',
    discovery: { sitemaps: [`https://${site}.test/old-sitemap.xml`] },
  });
  const before = getSite(db, site);
  assert.ok(before);
  const stub = stubFetch(() => {
    throw new Error('SENTINEL_NO_FETCH_EXPECTED');
  });
  try {
    await assert.rejects(
      () =>
        refreshSiteSitemaps(db, config, site, {
          sitemapUrls: [`ftp://${site}.test/s.xml`, 'not a url'],
        }),
      /invalid sitemap URL/,
    );
  } finally {
    stub.restore();
  }
  assert.deepEqual(stub.fetched, []);
  assert.equal(getSite(db, site)?.config_json, before.config_json);
  db.close();
  await removeTempDir(dir);
});

// ---------------------------------------------------------------------------
// Unsupported discovery modules
// ---------------------------------------------------------------------------

test('unsupported discovery modules are refused before any fetch or write', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  insertSite(db, {
    site: 'ytchan',
    url: 'https://www.youtube.com/channel/UCtest',
    title: 'YT Channel',
    description: '',
    schedule: '*/5 * * * *',
    config_json: JSON.stringify({
      template: 'youtube-channel',
      youtube: { channelId: 'UCtest', handle: null, name: 'Test' },
    }),
    module_path: 'sites/youtube-channel.ts',
    private: 0,
    created_at: 1_700_000_000_000,
  });
  insertSite(db, {
    site: 'gntopics',
    url: 'https://news.google.com/',
    title: 'Google News',
    description: '',
    schedule: '*/5 * * * *',
    config_json: '{}',
    module_path: 'sites/googlenews.ts',
    private: 0,
    created_at: 1_700_000_000_000,
  });
  const ytBefore = getSite(db, 'ytchan');
  const gnBefore = getSite(db, 'gntopics');
  assert.ok(ytBefore && gnBefore);
  const stub = stubFetch(() => {
    throw new Error('SENTINEL_NO_FETCH_EXPECTED');
  });
  try {
    // The explicit channel source: refused with a clear Atom-feed verdict —
    // even with explicit URLs and --dry-run, nothing is fetched or written.
    const yt = await refreshSiteSitemaps(db, config, 'ytchan');
    assert.equal(yt.status, 'unsupported');
    assert.match(yt.reason ?? '', /Atom feed/);
    const yt2 = await refreshSiteSitemaps(db, config, 'ytchan', {
      sitemapUrls: ['https://www.youtube.com/sitemap.xml'],
      dryRun: true,
    });
    assert.equal(yt2.status, 'unsupported');
    assert.equal(getSite(db, 'ytchan')?.config_json, ytBefore.config_json);

    // The Google News topics feed: same refusal, same guarantee.
    const gn = await refreshSiteSitemaps(db, config, 'gntopics');
    assert.equal(gn.status, 'unsupported');
    assert.match(gn.reason ?? '', /Google Alerts Atom feed/);
    assert.equal(getSite(db, 'gntopics')?.config_json, gnBefore.config_json);

    assert.deepEqual(stub.fetched, []);
  } finally {
    stub.restore();
  }
  db.close();
  await removeTempDir(dir);
});

// ---------------------------------------------------------------------------
// Never erasing valid persisted hints
// ---------------------------------------------------------------------------

test('failed or empty auto-detection never erases valid persisted hints', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const site = 'keepfeed';
  const oldHint = `https://${site}.test/old-sitemap.xml`;
  seedExistingFeed(db, site, {
    template: 'generic',
    extract: { mode: 'auto' },
    discovery: { sitemaps: [oldHint] },
  });
  const before = getSite(db, site);
  assert.ok(before);
  const robotsUrl = `https://${site}.test/robots.txt`;

  // (a) The robots.txt fetch fails (HTTP 500): hints kept, config untouched.
  let stub = stubFetch((url) => {
    if (url === robotsUrl) return new Response('', { status: 500 });
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let outcome;
  try {
    outcome = await refreshSiteSitemaps(db, config, site);
  } finally {
    stub.restore();
  }
  assert.equal(outcome.status, 'fetch-failed');
  assert.deepEqual(outcome.sitemaps, [oldHint]);
  assert.equal(getSite(db, site)?.config_json, before.config_json);

  // (b) No robots.txt (404): hints kept, config untouched.
  stub = stubFetch((url) => {
    if (url === robotsUrl) return new Response('', { status: 404 });
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    outcome = await refreshSiteSitemaps(db, config, site);
  } finally {
    stub.restore();
  }
  assert.equal(outcome.status, 'no-file');
  assert.deepEqual(outcome.sitemaps, [oldHint]);
  assert.equal(getSite(db, site)?.config_json, before.config_json);

  // (c) A readable robots.txt advertising nothing: hints kept, config untouched.
  stub = stubFetch((url) => {
    if (url === robotsUrl) {
      return new Response('User-agent: *\nDisallow:\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    outcome = await refreshSiteSitemaps(db, config, site);
  } finally {
    stub.restore();
  }
  assert.equal(outcome.status, 'nothing-found');
  assert.deepEqual(outcome.sitemaps, [oldHint]);
  assert.equal(getSite(db, site)?.config_json, before.config_json);
  db.close();
  await removeTempDir(dir);
});

test('an identical fresh set leaves the config untouched', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const site = 'samefeed';
  const hint = `https://${site}.test/custom-sitemap.xml`;
  seedExistingFeed(db, site, {
    template: 'generic',
    discovery: { sitemaps: [hint] },
  });
  const before = getSite(db, site);
  assert.ok(before);
  const stub = stubFetch((url) => {
    if (url === `https://${site}.test/robots.txt`) {
      return new Response(`User-agent: *\nSitemap: ${hint}\n`, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let outcome;
  try {
    outcome = await refreshSiteSitemaps(db, config, site);
  } finally {
    stub.restore();
  }
  assert.equal(outcome.status, 'unchanged');
  assert.deepEqual(outcome.sitemaps, [hint]);
  assert.deepEqual(outcome.previous, [hint]);
  assert.equal(getSite(db, site)?.config_json, before.config_json);
  db.close();
  await removeTempDir(dir);
});

// ---------------------------------------------------------------------------
// Custom modules + unknown site
// ---------------------------------------------------------------------------

test('custom discovery modules save the hints with an explicit caveat', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const site = 'handwritten';
  seedExistingFeed(db, site, { extract: { mode: 'auto' } }); // no template marker
  const stub = stubFetch((url) => {
    if (url === `https://${site}.test/robots.txt`) {
      return new Response(
        `User-agent: *\nSitemap: https://${site}.test/custom-sitemap.xml\n`,
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let outcome;
  try {
    outcome = await refreshSiteSitemaps(db, config, site);
  } finally {
    stub.restore();
  }
  assert.equal(outcome.status, 'updated');
  assert.equal(outcome.consumer.kind, 'custom');
  assert.match(outcome.consumer.note, /discovery\.sitemaps/);
  assert.deepEqual(
    advertisedSitemapUrls(JSON.parse(getSite(db, site)?.config_json ?? '{}')),
    [`https://${site}.test/custom-sitemap.xml`],
  );
  db.close();
  await removeTempDir(dir);
});

test('refresh rejects an unknown site', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    await assert.rejects(() => refreshSiteSitemaps(db, config, 'ghost'), /no such site: ghost/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});
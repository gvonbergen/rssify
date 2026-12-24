import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  SITEMAP_NO_VALIDATOR_RECHECK_MS,
  SITEMAP_OLD_CHILD_RECHECK_MS,
  createMemorySitemapStore,
  discoverFromSitemap,
  discoverSitemapInventory,
} from '../src/extract/sitemap.ts';
import type {
  Backends,
  ScraperContext,
  SectionRef,
  SitemapBackoffStore,
  SitemapProbeRecord,
  SitemapSourceRecord,
} from '../src/contract.ts';
import { createGenericScraper } from '../src/extract/generic.ts';

const BASE = 1_700_000_000_000;
const section: SectionRef = { section: 'news', indexUrl: 'https://inc.test/news' };
const logger = { info() {}, warn() {}, error() {}, debug() {} };

const urlset = (entries: Array<{ loc: string; lastmod?: string }>): string =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries
    .map(
      (e) =>
        `<url><loc>${e.loc}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ''}</url>`,
    )
    .join('')}</urlset>`;

const index = (children: Array<{ loc: string; lastmod?: string }>): string =>
  `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${children
    .map(
      (e) =>
        `<sitemap><loc>${e.loc}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ''}</sitemap>`,
    )
    .join('')}</sitemapindex>`;

function source(url: string, over: Partial<SitemapSourceRecord> = {}): SitemapSourceRecord {
  return {
    url,
    origin: 'manual',
    state: 'verified',
    kind: 'urlset',
    languages: ['en'],
    content: 'article',
    selected: true,
    selectionSource: 'user',
    entryCount: 0,
    sampleCount: 0,
    lastVerifiedAt: BASE,
    firstSeenAt: BASE,
    lastSeenAt: BASE,
    ...over,
  };
}

interface FakeOpts {
  xml?: Record<string, string>;
  conditional?: boolean;
  onRequest?: (url: string, headers: Record<string, string>) => void;
}

function fakeBackends(opts: FakeOpts = {}) {
  const requested: string[] = [];
  const conditionalCalls: Array<{ url: string; headers: Record<string, string> }> = [];
  const backends: Backends = {
    plain: {
      async fetch(url: string) {
        requested.push(url);
        const xml = opts.xml?.[url];
        if (xml === undefined) {
          throw Object.assign(new Error(`plain fetch ${url} -> 404`), { status: 404 });
        }
        return xml;
      },
      ...(opts.conditional
        ? {
            async fetchConditional(url: string, init?: { etag?: string; lastModified?: string }) {
              requested.push(url);
              const headers: Record<string, string> = {};
              if (init?.etag) headers['if-none-match'] = init.etag;
              if (init?.lastModified) headers['if-modified-since'] = init.lastModified;
              conditionalCalls.push({ url, headers });
              opts.onRequest?.(url, headers);
              const xml = opts.xml?.[url];
              if (xml === undefined) {
                throw Object.assign(new Error(`plain fetch ${url} -> 404`), { status: 404 });
              }
              if (init?.etag === '"v1"') {
                return { status: 304, body: '', etag: '"v1"' };
              }
              return { status: 200, body: xml, etag: '"v1"', lastModified: 'Wed, 01 Oct 2026 00:00:00 GMT' };
            },
          }
        : {}),
    },
    camofox: { async fetch() { throw new Error('camofox must not be used'); } },
    firecrawl: { async scrape() { throw new Error('firecrawl must not be used'); } },
  };
  return { backends, requested, conditionalCalls };
}

function ctxFor(
  store: ReturnType<typeof createMemorySitemapStore>,
  over: Partial<ScraperContext> = {},
): ScraperContext {
  return {
    logger,
    config: {},
    kv: { async get() { return null; }, async set() {}, async del() {} },
    sitemapStore: store,
    sitemapLanguages: ['en', 'de'],
    engine: 'plain',
    discoverMax: 100,
    follow: true,
    followDepth: 3,
    followUntil404: false,
    waitMs: 0,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Selection is authoritative
// ---------------------------------------------------------------------------

test('runtime scrapes only selected sources and never substitutes an unselected one', async () => {
  const store = createMemorySitemapStore(
    [
      source('https://inc.test/selected.xml'),
      source('https://inc.test/unselected.xml', { selected: false }),
    ],
    'runtime',
  );
  const { backends, requested } = fakeBackends({
    xml: {
      'https://inc.test/selected.xml': urlset([]),
      'https://inc.test/unselected.xml': urlset([
        { loc: 'https://inc.test/news/2026/10/01/from-unselected' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctxFor(store), backends, section, 100);
  assert.equal(items, null); // selected source unusable -> listing fallback
  assert.deepEqual(requested, ['https://inc.test/selected.xml']);
});

test('an existing feed with no saved selection falls back to the listing without probing conventional sitemaps', async () => {
  const store = createMemorySitemapStore([], 'runtime');
  const { backends, requested } = fakeBackends({
    xml: {
      'https://inc.test/sitemap.xml': urlset([
        { loc: 'https://inc.test/news/2026/10/01/unapproved' },
      ]),
    },
  });
  const items = await discoverFromSitemap(ctxFor(store), backends, section, 100);
  assert.equal(items, null);
  assert.deepEqual(requested, []);
});

// ---------------------------------------------------------------------------
// Conditional revalidation + bounded refresh
// ---------------------------------------------------------------------------

test('ETag/304 revalidation reuses cached entries without re-downloading or reparsing', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const xml = urlset([
      { loc: 'https://inc.test/news/2023/11/01/a', lastmod: '2023-11-01' },
      { loc: 'https://inc.test/news/2023/11/02/b', lastmod: '2023-11-02' },
    ]);
    const store = createMemorySitemapStore([source('https://inc.test/sitemap.xml')], 'runtime');
    const first = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml }, conditional: true });
    const a = await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.deepEqual(a?.map((i) => i.url), [
      'https://inc.test/news/2023/11/02/b',
      'https://inc.test/news/2023/11/01/a',
    ]);
    assert.equal(first.conditionalCalls.length, 1);
    assert.equal(first.conditionalCalls[0].headers['if-none-match'], undefined);

    // Advance past the current-child recheck window: the second run sends
    // the stored validator and receives 304.
    mock.timers.setTime(BASE + 7 * 60 * 60 * 1000);
    const second = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml }, conditional: true });
    const b = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.deepEqual(b?.map((i) => i.url), [
      'https://inc.test/news/2023/11/02/b',
      'https://inc.test/news/2023/11/01/a',
    ]);
    assert.equal(second.conditionalCalls.length, 1);
    assert.equal(second.conditionalCalls[0].headers['if-none-match'], '"v1"');
    const scan = await store.getScan('https://inc.test/sitemap.xml');
    assert.equal(scan?.lastStatus, 'not-modified');
    assert.equal(scan?.unchangedCount, 1);
  } finally {
    mock.timers.reset();
  }
});

test('an identical 200 body is not reparsed (content-hash guard)', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const xml = urlset([{ loc: 'https://inc.test/news/2026/10/01/a' }]);
    const store = createMemorySitemapStore([source('https://inc.test/sitemap.xml')], 'runtime');
    const first = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml }, conditional: true });
    await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    mock.timers.setTime(BASE + 7 * 60 * 60 * 1000);
    // No etag this time, same body: the stored content hash short-circuits.
    const second = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml } });
    const items = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.deepEqual(items?.map((i) => i.url), ['https://inc.test/news/2026/10/01/a']);
    const scan = await store.getScan('https://inc.test/sitemap.xml');
    assert.equal(scan?.lastStatus, 'not-modified');
    assert.equal(scan?.unchangedCount, 1);
  } finally {
    mock.timers.reset();
  }
});

test('a backend without conditional support gets bounded refresh and is never silently switched', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const xml = urlset([{ loc: 'https://inc.test/news/2026/10/01/a' }]);
    const store = createMemorySitemapStore([source('https://inc.test/sitemap.xml')], 'runtime');
    const first = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml } });
    await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.equal(first.requested.length, 1);
    const scan = await store.getScan('https://inc.test/sitemap.xml');
    assert.ok(scan);
    assert.ok(scan!.nextScanAt - BASE >= SITEMAP_NO_VALIDATOR_RECHECK_MS);

    // One hour later: not due — cached entries are used, no download.
    mock.timers.setTime(BASE + 60 * 60 * 1000);
    const second = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml } });
    const items = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.deepEqual(items?.map((i) => i.url), ['https://inc.test/news/2026/10/01/a']);
    assert.equal(second.requested.length, 0);
  } finally {
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// Child scheduling
// ---------------------------------------------------------------------------

test('current children are revisited more often than old children; indexes are rechecked regularly', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const currentUrl = 'https://inc.test/sitemap-current.xml';
    const oldUrl = 'https://inc.test/sitemap-old.xml';
    const xmlIndex = index([
      { loc: currentUrl, lastmod: '2026-10-01' },
      { loc: oldUrl, lastmod: '2020-01-01' },
    ]);
    const childXml = (name: string) =>
      urlset([{ loc: `https://inc.test/news/2026/10/01/${name}`, lastmod: '2026-10-01' }]);
    // The children are part of the SAVED selection (verified at add time);
    // a runtime index read never selects them itself.
    const store = createMemorySitemapStore(
      [
        source(indexUrl, { kind: 'index', content: 'unknown' }),
        source(currentUrl, {
          origin: 'index',
          parentUrl: indexUrl,
          selectionSource: 'auto',
        }),
        source(oldUrl, {
          origin: 'index',
          parentUrl: indexUrl,
          selectionSource: 'auto',
        }),
      ],
      'runtime',
    );
    const first = fakeBackends({
      xml: {
        [indexUrl]: xmlIndex,
        [currentUrl]: childXml('current'),
        [oldUrl]: childXml('old'),
      },
    });
    const a = await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.deepEqual(a?.map((i) => i.url).sort(), [
      'https://inc.test/news/2026/10/01/current',
      'https://inc.test/news/2026/10/01/old',
    ]);
    assert.deepEqual(first.requested.sort(), [indexUrl, currentUrl, oldUrl].sort());
    const oldScan = await store.getScan(oldUrl);
    assert.ok(oldScan);
    assert.ok(oldScan!.nextScanAt - BASE >= SITEMAP_OLD_CHILD_RECHECK_MS);

    // 7h later: the index and current child are due; the old child is not.
    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: {
        [indexUrl]: xmlIndex,
        [currentUrl]: childXml('current'),
        [oldUrl]: childXml('old'),
      },
    });
    await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.ok(second.requested.includes(indexUrl));
    assert.ok(second.requested.includes(currentUrl));
    assert.ok(!second.requested.includes(oldUrl));
  } finally {
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// Unseen URL preservation
// ---------------------------------------------------------------------------

test('cached/304 runs still surface capped and undated unseen URLs', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const xml = urlset([
      { loc: 'https://inc.test/news/2026/10/03/dated-a', lastmod: '2026-10-03' },
      { loc: 'https://inc.test/news/2026/10/02/dated-b', lastmod: '2026-10-02' },
      { loc: 'https://inc.test/news/2026/10/01/dated-c', lastmod: '2026-10-01' },
      { loc: 'https://inc.test/news/undated-d' },
      { loc: 'https://inc.test/news/undated-e' },
    ]);
    const store = createMemorySitemapStore([source('https://inc.test/sitemap.xml')], 'runtime');
    const first = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml } });
    const a = await discoverFromSitemap(ctxFor(store), first.backends, section, 2);
    assert.deepEqual(a?.map((i) => i.url), [
      'https://inc.test/news/2026/10/03/dated-a',
      'https://inc.test/news/2026/10/02/dated-b',
    ]);

    // The first two are now stored; the source is not due (no download).
    const known = new Set(a!.map((i) => i.url));
    const second = fakeBackends({ xml: { 'https://inc.test/sitemap.xml': xml } });
    const b = await discoverFromSitemap(
      ctxFor(store, { isKnownUrl: (url) => known.has(url) }),
      second.backends,
      section,
      2,
    );
    assert.deepEqual(b?.map((i) => i.url), [
      'https://inc.test/news/2026/10/01/dated-c',
      'https://inc.test/news/undated-d',
    ]);
    assert.equal(second.requested.length, 0, 'cached entries must be reused without a download');
  } finally {
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// Inventory / language recommendations
// ---------------------------------------------------------------------------

test('inventory preselects English/German article sources and excludes other-language, static and video-only sources', async () => {
  const en = 'https://inc.test/sitemap-en.xml';
  const de = 'https://inc.test/sitemap-de.xml';
  const fr = 'https://inc.test/sitemap-fr.xml';
  const video = 'https://inc.test/video-sitemap.xml';
  const pages = 'https://inc.test/page-sitemap.xml';
  const article = (lang: string) =>
    urlset([{ loc: `https://inc.test/${lang}/news/2026/10/01/story`, lastmod: '2026-10-01' }]);
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({
    xml: {
      [en]: article('en'),
      [de]: article('de'),
      [fr]: article('fr'),
      [video]: urlset([{ loc: 'https://inc.test/video/clip-1' }]),
      [pages]: urlset([{ loc: 'https://inc.test/about/team' }]),
    },
  });
  const ctx = ctxFor(store, { sitemapProbeCache: new Map() });
  const inventory = await discoverSitemapInventory({
    ctx,
    backends,
    section,
    config: { discovery: { sitemaps: [en, de, fr, video, pages] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(en)?.selected, true);
  assert.equal(byUrl.get(de)?.selected, true);
  assert.equal(byUrl.get(fr)?.selected, false);
  assert.equal(byUrl.get(fr)?.languages.includes('fr'), true);
  assert.equal(byUrl.get(video)?.selected, false);
  assert.equal(byUrl.get(video)?.content, 'video');
  assert.equal(byUrl.get(pages)?.selected, false);
  assert.equal(byUrl.get(pages)?.content, 'static');

  // A global language change affects FUTURE recommendations only: the saved
  // German selection is not rewritten.
  const again = await discoverSitemapInventory({
    ctx,
    backends,
    section,
    config: { discovery: { sitemaps: [en, de, fr, video, pages] } },
    store,
    languages: ['en'],
    autoSelect: true,
    now: BASE + 1000,
  });
  assert.equal(again.find((r) => r.url === de)?.selected, true);
});

test('add-time verification samples both index ends and gates selection on credible article dates', async () => {
  const host = 'https://inc.test';
  const indexUrl = `${host}/sitemap.xml`;
  const nodate = `${host}/nodate.xml`;
  const lastmodOnly = `${host}/lastmod-only.xml`;
  const fr = `${host}/fr-sitemap.xml`;
  const empty = `${host}/empty.xml`;
  const mixed = `${host}/mixed.xml`;
  const shard = (n: number): string =>
    `${host}/articles-${String(n).padStart(2, '0')}.xml`;
  // 20 children in DOCUMENT order (no index lastmod): the head sample is
  // articles-01..08, the tail sample articles-13..20; the middle
  // articles-09..12 stay honest unverified candidates.
  const children = Array.from({ length: 20 }, (_, i) => shard(i + 1));
  const datedShard = (n: number): string =>
    urlset([{ loc: `${host}/news/2026/10/14/story-${n}`, lastmod: '2026-10-14' }]);
  const xml: Record<string, string> = {
    [indexUrl]: index(children.map((loc) => ({ loc }))),
    // Verified article-shaped entries WITHOUT any date signal: no URL date,
    // no lastmod — credible article-date evidence is missing.
    [nodate]: urlset([
      { loc: `${host}/news/evergreen-one` },
      { loc: `${host}/news/evergreen-two` },
    ]),
    // Article-shaped entries whose ONLY date signal is a plausible
    // <lastmod>: an update stamp is not a publication date, so this source
    // must stay unchecked even though every entry is "dated".
    [lastmodOnly]: urlset([
      { loc: `${host}/news/evergreen-lm-one`, lastmod: '2026-10-01' },
      { loc: `${host}/news/evergreen-lm-two`, lastmod: '2026-10-01' },
    ]),
    // Dated, but the wrong language.
    [fr]: urlset([{ loc: `${host}/fr/news/2026/10/01/x`, lastmod: '2026-10-01' }]),
    // An empty urlset: nothing to qualify.
    [empty]: urlset([]),
    // Date evidence and article evidence are on DIFFERENT entries: the
    // archive path carries a date but is not an article candidate; the
    // article path has no date. Neither entry qualifies on its own.
    [mixed]: urlset([
      { loc: `${host}/archive/2026/10/01/` },
      { loc: `${host}/news/evergreen-story` },
    ]),
  };
  for (let n = 1; n <= 20; n++) xml[shard(n)] = datedShard(n);
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [indexUrl, nodate, lastmodOnly, fr, empty, mixed] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const byUrl = new Map(inventory.map((r) => [r.url, r]));

  // The index is verified and selected (it carries qualified children).
  assert.equal(byUrl.get(indexUrl)?.state, 'verified');
  assert.equal(byUrl.get(indexUrl)?.kind, 'index');
  assert.equal(byUrl.get(indexUrl)?.selected, true);

  // A LATER-NUMBERED shard (articles-14) is verified and selected: the tail
  // of the document order is sampled, so recent articles hiding in later
  // shards are found — the CoinDesk mismatch.
  assert.equal(byUrl.get(shard(14))?.state, 'verified');
  assert.equal(byUrl.get(shard(14))?.content, 'article');
  assert.equal(byUrl.get(shard(14))?.selected, true);
  // Head sample and the first tail child qualify too.
  assert.equal(byUrl.get(shard(1))?.selected, true);
  assert.equal(byUrl.get(shard(13))?.selected, true);
  assert.equal(byUrl.get(shard(20))?.selected, true);

  // Middle children beyond the sample are recorded as UNVERIFIED, unchecked
  // candidates — never inferred from filenames.
  for (const n of [9, 10, 11, 12]) {
    const row = byUrl.get(shard(n));
    assert.ok(row, `candidate row for ${shard(n)}`);
    assert.equal(row!.state, 'unverified');
    assert.equal(row!.selected, false);
    assert.equal(row!.parentUrl, indexUrl);
  }

  // Article-shaped but UNDATED: verified, content article, but no credible
  // article-date evidence → not selected.
  assert.equal(byUrl.get(nodate)?.state, 'verified');
  assert.equal(byUrl.get(nodate)?.content, 'article');
  assert.equal(byUrl.get(nodate)?.selected, false);

  // DATED-ONLY-BY-LASTMOD: every entry carries a plausible <lastmod>, but
  // no URL date — <lastmod> alone (or in aggregate) never qualifies, so the
  // source stays an unchecked candidate.
  assert.equal(byUrl.get(lastmodOnly)?.state, 'verified');
  assert.equal(byUrl.get(lastmodOnly)?.content, 'article');
  assert.equal(byUrl.get(lastmodOnly)?.selected, false);

  // Wrong language → not selected.
  assert.equal(byUrl.get(fr)?.selected, false);
  assert.equal(byUrl.get(fr)?.languages.includes('fr'), true);

  // Empty → not selected.
  assert.equal(byUrl.get(empty)?.state, 'empty');
  assert.equal(byUrl.get(empty)?.selected, false);

  // Mixed evidence across different entries does not qualify.
  assert.equal(byUrl.get(mixed)?.state, 'verified');
  assert.equal(byUrl.get(mixed)?.content, 'article');
  assert.equal(byUrl.get(mixed)?.selected, false);
});

test('inventory upgrades cached index children including unsampled middle shards', async () => {
  const host = 'https://inc.test';
  const indexUrl = `${host}/sitemap.xml`;
  const shard = (n: number): string =>
    `${host}/articles-${String(n).padStart(2, '0')}.xml`;
  const children = Array.from({ length: 20 }, (_, i) => shard(i + 1));
  const datedShard = (n: number): string =>
    urlset([{ loc: `${host}/news/2026/10/14/story-${n}`, lastmod: '2026-10-14' }]);
  const xml: Record<string, string> = {
    [indexUrl]: index(children.map((loc) => ({ loc }))),
  };
  for (let n = 1; n <= 20; n++) xml[shard(n)] = datedShard(n);
  const cache = new Map<string, SitemapProbeRecord>();
  for (const url of [indexUrl, ...children]) {
    cache.set(url, { url, status: 'ok', xml: xml[url], fetchedAt: BASE });
  }
  for (const url of [`${host}/sitemap_index.xml`, `${host}/wp-sitemap.xml`]) {
    cache.set(url, { url, status: 'absent', reason: 'HTTP 404', fetchedAt: BASE });
  }
  const store = createMemorySitemapStore([], 'setup');
  const { backends, requested } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: cache }),
    backends,
    section,
    config: { discovery: { sitemaps: [indexUrl] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  assert.deepEqual(requested, [], 'cached probes must be reused without refetching');
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(indexUrl)?.selected, true);
  for (const n of [9, 10, 11, 12]) {
    const row = byUrl.get(shard(n));
    assert.equal(row?.state, 'verified', `middle shard ${n}`);
    assert.equal(row?.content, 'article');
    assert.equal(row?.selected, true);
    assert.equal(row?.parentUrl, indexUrl);
  }
});

test('inventory verifies a shared child sampled by a later index despite an earlier placeholder', async () => {
  const host = 'https://inc.test';
  const indexA = `${host}/index-a.xml`;
  const indexB = `${host}/index-b.xml`;
  const shared = `${host}/articles-shared.xml`;
  const other = Array.from({ length: 19 }, (_, i) => `${host}/articles-${i + 1}.xml`);
  const childrenA = [...other.slice(0, 9), shared, ...other.slice(9)];
  const xml: Record<string, string> = {
    [indexA]: index(childrenA.map((loc) => ({ loc }))),
    [indexB]: index([{ loc: shared }]),
    [shared]: urlset([{ loc: `${host}/news/2026/10/14/shared-story` }]),
  };
  for (let i = 0; i < other.length; i++) {
    xml[other[i]] = urlset([
      { loc: `${host}/news/2026/10/${String((i % 28) + 1).padStart(2, '0')}/a-${i}` },
    ]);
  }
  const store = createMemorySitemapStore([], 'setup');
  const { backends, requested } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [indexA, indexB] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  assert.ok(requested.includes(shared), 'sampled shared child must be verified');
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  const row = byUrl.get(shared);
  assert.equal(row?.state, 'verified');
  assert.equal(row?.content, 'article');
  assert.equal(row?.selected, true);
  for (const indexUrl of [indexA, indexB]) {
    assert.equal(byUrl.get(indexUrl)?.content, 'article', indexUrl);
    assert.equal(byUrl.get(indexUrl)?.selected, true, indexUrl);
  }
});

test('inventory selects nested indexes from qualified descendant date evidence', async () => {
  const host = 'https://inc.test';
  const root = `${host}/sitemap.xml`;
  const nested = `${host}/nested-index.xml`;
  const leaf = `${host}/articles.xml`;
  const xml: Record<string, string> = {
    [root]: index([{ loc: nested }]),
    [nested]: index([{ loc: leaf }]),
    [leaf]: urlset([{ loc: `${host}/news/2026/10/14/story` }]),
  };
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [root] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(root)?.kind, 'index');
  assert.equal(byUrl.get(root)?.selected, true);
  assert.equal(byUrl.get(nested)?.kind, 'index');
  assert.equal(byUrl.get(nested)?.selected, true);
  assert.equal(byUrl.get(leaf)?.selected, true);
});

test('nested mixed-language indexes qualify through suitable descendant leaves', async () => {
  const host = 'https://inc.test';
  const root = `${host}/sitemap.xml`;
  const nested = `${host}/nested-index.xml`;
  const enLeaf = `${host}/articles-en.xml`;
  const frLeaf = `${host}/articles-fr.xml`;
  const xml: Record<string, string> = {
    [root]: index([{ loc: nested }]),
    [nested]: index([{ loc: enLeaf }, { loc: frLeaf }]),
    [enLeaf]: urlset([{ loc: `${host}/en/news/2026/10/14/en-story` }]),
    [frLeaf]: urlset([{ loc: `${host}/fr/news/2026/10/14/fr-story` }]),
  };
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [root] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(enLeaf)?.selected, true);
  assert.equal(byUrl.get(frLeaf)?.selected, false);
  assert.equal(byUrl.get(nested)?.selected, true);
  assert.equal(byUrl.get(root)?.selected, true);
});

test('a dated article-shaped child-sitemap URL never qualifies an undated leaf', async () => {
  const host = 'https://inc.test';
  const root = `${host}/sitemap.xml`;
  const nested = `${host}/nested-index.xml`;
  const leaf = `${host}/news/2026/10/14/articles`;
  const xml: Record<string, string> = {
    [root]: index([{ loc: nested }]),
    [nested]: index([{ loc: leaf }]),
    [leaf]: urlset([{ loc: `${host}/news/evergreen-story` }]),
  };
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [root] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(leaf)?.state, 'verified');
  assert.equal(byUrl.get(leaf)?.content, 'article');
  assert.equal(byUrl.get(leaf)?.selected, false);
  assert.equal(byUrl.get(nested)?.selected, false);
  assert.equal(byUrl.get(root)?.selected, false);
});

test('inventory qualifies cyclic indexes to a fixed point', async () => {
  const host = 'https://inc.test';
  const indexA = `${host}/index-a.xml`;
  const indexB = `${host}/index-b.xml`;
  const leaf = `${host}/articles-leaf.xml`;
  const xml: Record<string, string> = {
    [indexA]: index([{ loc: indexB }, { loc: leaf }]),
    [indexB]: index([{ loc: indexA }]),
    [leaf]: urlset([{ loc: `${host}/news/2026/10/14/story` }]),
  };
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [indexA] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(leaf)?.selected, true);
  for (const url of [indexA, indexB]) {
    assert.equal(byUrl.get(url)?.content, 'article', url);
    assert.equal(byUrl.get(url)?.selected, true, url);
  }
});

test('inventory walks a cached nested index discovered only in the cached upgrade pass', async () => {
  const host = 'https://inc.test';
  const root = `${host}/sitemap.xml`;
  const nested = `${host}/nested-index.xml`;
  const leaf = `${host}/articles-leaf.xml`;
  const children = Array.from({ length: 20 }, (_, i) =>
    i === 9 ? nested : `${host}/other-${i + 1}.xml`,
  );
  const xml: Record<string, string> = {
    [root]: index(children.map((loc) => ({ loc }))),
    [nested]: index([{ loc: leaf }]),
    [leaf]: urlset([{ loc: `${host}/news/2026/10/14/story` }]),
  };
  const cache = new Map<string, SitemapProbeRecord>();
  for (const url of [root, nested, leaf]) {
    cache.set(url, { url, status: 'ok', xml: xml[url], fetchedAt: BASE });
  }
  const store = createMemorySitemapStore([], 'setup');
  const { backends, requested } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: cache }),
    backends,
    section,
    config: { discovery: { sitemaps: [root] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  assert.ok(!requested.includes(nested), 'cached nested index must be reused');
  assert.ok(!requested.includes(leaf), 'cached leaf must be reused');
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(leaf)?.state, 'verified');
  assert.equal(byUrl.get(leaf)?.selected, true);
  assert.equal(byUrl.get(nested)?.selected, true);
  assert.equal(byUrl.get(root)?.selected, true);
});

test('inventory rejects impossible calendar dates and accepts leap day', async () => {
  const host = 'https://inc.test';
  const invalidSep = `${host}/invalid-sep.xml`;
  const invalidCompact = `${host}/invalid-compact.xml`;
  const leap = `${host}/leap.xml`;
  const xml: Record<string, string> = {
    [invalidSep]: urlset([
      { loc: `${host}/news/2026/02/31/story` },
      { loc: `${host}/news/2026/02/32/story` },
      { loc: `${host}/news/2026-02-32/story` },
    ]),
    [invalidCompact]: urlset([{ loc: `${host}/news/20260231/story` }]),
    [leap]: urlset([{ loc: `${host}/news/2024/02/29/story` }]),
  };
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({ xml });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [invalidSep, invalidCompact, leap] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const byUrl = new Map(inventory.map((r) => [r.url, r]));
  assert.equal(byUrl.get(invalidSep)?.state, 'verified');
  assert.equal(byUrl.get(invalidSep)?.content, 'article');
  assert.equal(byUrl.get(invalidSep)?.selected, false);
  assert.equal(byUrl.get(invalidCompact)?.state, 'verified');
  assert.equal(byUrl.get(invalidCompact)?.content, 'article');
  assert.equal(byUrl.get(invalidCompact)?.selected, false);
  assert.equal(byUrl.get(leap)?.selected, true);
});

test('legacy auto rows without credible dates or article type stay checked but are not emitted', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const undated = 'https://inc.test/legacy-undated.xml';
    const unknownType = 'https://inc.test/legacy-unknown.xml';
    const invalidDate = 'https://inc.test/legacy-invalid-date.xml';
    const freshUndated = 'https://inc.test/legacy-fresh-undated.xml';
    const store = createMemorySitemapStore(
      [
        source(undated, { selectionSource: 'auto' }),
        source(unknownType, { selectionSource: 'auto', content: 'unknown' }),
        source(invalidDate, { selectionSource: 'auto' }),
        source(freshUndated, {
          selectionSource: 'auto',
          state: 'unverified',
          lastVerifiedAt: null,
        }),
      ],
      'runtime',
    );
    await store.replaceEntries(undated, [
      { url: 'https://inc.test/news/evergreen-story', position: 0 },
    ]);
    await store.setScan(undated, {
      url: undated,
      lastScanAt: BASE,
      nextScanAt: BASE + 24 * 60 * 60 * 1000,
      lastStatus: 'ok',
      entryCount: 1,
      unchangedCount: 0,
    });
    await store.replaceEntries(unknownType, [
      { url: 'https://inc.test/news/2026/10/14/dated-story', position: 0 },
    ]);
    await store.setScan(unknownType, {
      url: unknownType,
      lastScanAt: BASE,
      nextScanAt: BASE + 24 * 60 * 60 * 1000,
      lastStatus: 'ok',
      entryCount: 1,
      unchangedCount: 0,
    });
    await store.replaceEntries(invalidDate, [
      { url: 'https://inc.test/news/2026/02/31/story', position: 0 },
      { url: 'https://inc.test/news/2026/02/32/story', position: 1 },
      { url: 'https://inc.test/news/20260231/story', position: 2 },
    ]);
    await store.setScan(invalidDate, {
      url: invalidDate,
      lastScanAt: BASE,
      nextScanAt: BASE + 24 * 60 * 60 * 1000,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });
    const backends = fakeBackends({
      xml: {
        [freshUndated]: urlset([{ loc: 'https://inc.test/news/evergreen-fresh' }]),
      },
    });
    const items = await discoverFromSitemap(ctxFor(store), backends.backends, section, 100);
    assert.equal(items, null);
    assert.ok(!backends.requested.includes(undated));
    assert.ok(!backends.requested.includes(unknownType));
    assert.ok(!backends.requested.includes(invalidDate));
    assert.ok(backends.requested.includes(freshUndated));
    const rows = new Map((await store.listSources()).map((r) => [r.url, r]));
    for (const url of [undated, unknownType, invalidDate, freshUndated]) {
      assert.equal(rows.get(url)?.selected, true, url);
    }
  } finally {
    mock.timers.reset();
  }
});

test('newly discovered children of a selected index are recorded unchecked and never fetched', async () => {
  const indexUrl = 'https://inc.test/sitemap.xml';
  const en = 'https://inc.test/sitemap-en.xml';
  const de = 'https://inc.test/sitemap-de.xml';
  const fr = 'https://inc.test/sitemap-fr.xml';
  const store = createMemorySitemapStore(
    [source(indexUrl, { kind: 'index', content: 'unknown', languages: [] })],
    'runtime',
  );
  const { backends, requested } = fakeBackends({
    xml: {
      [indexUrl]: index([{ loc: en }, { loc: de }, { loc: fr }]),
      [en]: urlset([{ loc: 'https://inc.test/news/2026/10/01/en-story' }]),
      [de]: urlset([{ loc: 'https://inc.test/news/2026/10/01/de-story' }]),
      [fr]: urlset([{ loc: 'https://inc.test/news/2026/10/01/fr-story' }]),
    },
  });
  const items = await discoverFromSitemap(ctxFor(store), backends, section, 100);
  // Reading the index is INVENTORY ONLY: no usable article URLs were
  // collected, so the listing page stays the fallback.
  assert.equal(items, null);
  assert.deepEqual(requested, [indexUrl]);
  const rows = new Map((await store.listSources()).map((r) => [r.url, r]));
  // Every child is recorded as an UNCHECKED candidate — the saved crawl list
  // is never expanded by a runtime read, whatever the language rules say.
  for (const child of [en, de, fr]) {
    const row = rows.get(child);
    assert.ok(row, `candidate row for ${child}`);
    assert.equal(row!.selected, false);
    assert.equal(row!.selectionSource, 'auto');
    assert.equal(row!.state, 'unverified');
    assert.equal(row!.parentUrl, indexUrl);
  }
  // The candidate rows still carry the honest verification hints (the URL
  // language signal), so Admin can review them.
  assert.deepEqual(rows.get(en)?.languages, ['en']);
  assert.deepEqual(rows.get(de)?.languages, ['de']);
  assert.deepEqual(rows.get(fr)?.languages, ['fr']);
});

test('changing preferred languages does not deselect an already-verified saved child', async () => {
  const indexUrl = 'https://inc.test/sitemap.xml';
  const child = 'https://inc.test/sitemap-child.xml';
  const store = createMemorySitemapStore(
    [
      source(indexUrl, {
        kind: 'index',
        content: 'unknown',
        languages: [],
        selectionSource: 'user',
      }),
      source(child, {
        origin: 'index',
        parentUrl: indexUrl,
        kind: 'urlset',
        content: 'article',
        languages: ['de'],
        state: 'verified',
        lastVerifiedAt: BASE,
        selected: true,
        selectionSource: 'auto',
      }),
    ],
    'runtime',
  );
  const backends = fakeBackends({
    xml: {
      [indexUrl]: index([{ loc: child }]),
      [child]: urlset([{ loc: 'https://inc.test/news/de/2026/10/01/de-story' }]),
    },
  });
  const items = await discoverFromSitemap(
    ctxFor(store, { sitemapLanguages: ['en'] }),
    backends.backends,
    section,
    100,
  );
  assert.equal(items, null);
  const row = (await store.listSources()).find((r) => r.url === child);
  assert.equal(row?.selected, true);
  assert.equal(row?.languages.includes('de'), true);
});

test('language-neutral entry URLs with hreflang alternates are still auto-selected', async () => {
  const sm = 'https://inc.test/sitemap-articles.xml';
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">' +
    '<url><loc>https://inc.test/news/2026/10/01/story-a</loc>' +
    '<xhtml:link rel="alternate" hreflang="en" href="https://inc.test/news/2026/10/01/story-a"/>' +
    '<xhtml:link rel="alternate" hreflang="de" href="https://inc.test/de/news/2026/10/01/story-a"/>' +
    '<xhtml:link rel="alternate" hreflang="fr" href="https://inc.test/fr/news/2026/10/01/story-a"/>' +
    '</url></urlset>';
  const store = createMemorySitemapStore([], 'setup');
  const { backends } = fakeBackends({ xml: { [sm]: xml } });
  const inventory = await discoverSitemapInventory({
    ctx: ctxFor(store, { sitemapProbeCache: new Map() }),
    backends,
    section,
    config: { discovery: { sitemaps: [sm] } },
    store,
    languages: ['en', 'de'],
    autoSelect: true,
    now: BASE,
  });
  const rec = inventory.find((r) => r.url === sm);
  assert.equal(rec?.state, 'verified');
  assert.equal(rec?.content, 'article');
  assert.deepEqual(rec?.languages, []);
  assert.equal(rec?.selected, true);
});

test('a saved auto-selected child first classified as an unsupported language stays selected but is not emitted', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const child = 'https://inc.test/sitemap-articles.xml';
    const childXml = urlset([{ loc: 'https://inc.test/news/fr/2026/10/01/fr-story' }]);
    const store = createMemorySitemapStore(
      [
        source(indexUrl, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selectionSource: 'user',
        }),
        // A saved automatic selection that runtime verifies for the first
        // time (legacy-style row). The first classification contradicts the
        // language rules, so the source is NOT emitted — but the runtime
        // never edits the saved membership: the box stays checked.
        source(child, {
          origin: 'index',
          parentUrl: indexUrl,
          kind: 'urlset',
          content: 'article',
          languages: ['en'],
          state: 'unverified',
          lastVerifiedAt: null,
          selectionSource: 'auto',
        }),
      ],
      'runtime',
    );
    const first = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const items = await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.equal(items, null);
    assert.ok(first.requested.includes(child));
    const rec = (await store.listSources()).find((r) => r.url === child);
    assert.equal(rec?.selected, true);
    assert.equal(rec?.selectionSource, 'auto');
    assert.equal(rec?.languages.includes('fr'), true);

    // The saved membership stays checked, but the unsuitable language keeps
    // suppressing emission on every later run until the operator acts.
    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const secondItems = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.ok(second.requested.includes(indexUrl));
    assert.ok(second.requested.includes(child));
    assert.equal(secondItems, null);
    const later = (await store.listSources()).find((r) => r.url === child);
    assert.equal(later?.selected, true);
    assert.equal(later?.languages.includes('fr'), true);
  } finally {
    mock.timers.reset();
  }
});

test('a saved auto-selected source classified video stays checked and stays un-emitted across cached runs', async () => {
  // The source URL carries a video hint, so runtime classifies it video
  // even though its entries are article-shaped. The old contract stopped
  // emitting such sources; under strict saved membership the box stays
  // checked — suitability governs emission, not membership.
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const sm = 'https://inc.test/video-sitemap.xml';
    const store = createMemorySitemapStore(
      [source(sm, { selectionSource: 'auto', state: 'unverified', lastVerifiedAt: null })],
      'runtime',
    );
    const backends = fakeBackends({
      xml: { [sm]: urlset([{ loc: 'https://inc.test/news/2026/10/01/story' }]) },
    });
    const items = await discoverFromSitemap(ctxFor(store), backends.backends, section, 100);
    assert.equal(items, null);
    const row = (await store.listSources()).find((r) => r.url === sm);
    assert.equal(row?.selected, true);
    assert.equal(row?.selectionSource, 'auto');
    assert.equal(row?.content, 'video');

    // One hour later the saved source is not due: the cached entries must
    // stay suppressed too, not start emitting without an operator action.
    mock.timers.setTime(BASE + 60 * 60 * 1000);
    const cachedRun = fakeBackends({
      xml: { [sm]: urlset([{ loc: 'https://inc.test/news/2026/10/01/story' }]) },
    });
    const delayed = await discoverFromSitemap(ctxFor(store), cachedRun.backends, section, 100);
    assert.equal(delayed, null);
    assert.deepEqual(cachedRun.requested, []);
  } finally {
    mock.timers.reset();
  }
});

test('a saved auto-selected child dropped from its index stays selected and keeps emitting', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const child = 'https://inc.test/sitemap-a.xml';
    const childXml = urlset([{ loc: 'https://inc.test/news/en/2026/10/01/a' }]);
    const store = createMemorySitemapStore(
      [
        source(indexUrl, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selectionSource: 'user',
        }),
        source(child, {
          origin: 'index',
          parentUrl: indexUrl,
          selectionSource: 'auto',
        }),
      ],
      'runtime',
    );
    const first = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const firstItems = await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.deepEqual(firstItems?.map((i) => i.url), ['https://inc.test/news/en/2026/10/01/a']);
    const before = (await store.listSources()).find((r) => r.url === child);
    assert.equal(before?.selected, true);
    assert.equal(before?.selectionSource, 'auto');

    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: index([]), [child]: childXml },
    });
    const secondItems = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.deepEqual(secondItems?.map((i) => i.url), [
      'https://inc.test/news/en/2026/10/01/a',
    ]);
    assert.ok(second.requested.includes(indexUrl));
    assert.ok(second.requested.includes(child));
    // The saved membership is preserved: the dropped child stays checked and
    // its saved selection alone authorizes fetching it directly.
    const after = (await store.listSources()).find((r) => r.url === child);
    assert.equal(after?.selected, true);
  } finally {
    mock.timers.reset();
  }
});

test('an explicit user-selected child survives language classification and index removal', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const child = 'https://inc.test/sitemap-user.xml';
    const childXml = urlset([{ loc: 'https://inc.test/news/fr/2026/10/01/user-story' }]);
    const store = createMemorySitemapStore(
      [
        source(indexUrl, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selectionSource: 'user',
        }),
        source(child, {
          origin: 'index',
          parentUrl: indexUrl,
          kind: 'unknown',
          content: 'unknown',
          languages: [],
          selected: true,
          selectionSource: 'user',
        }),
      ],
      'runtime',
    );
    const first = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const firstItems = await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.ok(firstItems?.some((i) => i.url.includes('/news/fr/2026/10/01/user-story')));
    assert.equal((await store.listSources()).find((r) => r.url === child)?.selected, true);

    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: index([]), [child]: childXml },
    });
    const secondItems = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.ok(secondItems?.some((i) => i.url.includes('/news/fr/2026/10/01/user-story')));
    assert.equal((await store.listSources()).find((r) => r.url === child)?.selected, true);
  } finally {
    mock.timers.reset();
  }
});

test('emitted bookkeeping matches normalized URLs for raw tracking-parameter locations', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const sourceUrl = 'https://inc.test/sitemap.xml';
    const rawFirst = 'https://inc.test/news/2026/10/01/first?utm_source=feed';
    const second = 'https://inc.test/news/2026/10/02/second';
    const xml = urlset([{ loc: rawFirst }, { loc: second }]);
    const store = createMemorySitemapStore([source(sourceUrl)], 'runtime');
    const first = fakeBackends({ xml: { [sourceUrl]: xml } });
    const firstItems = await discoverFromSitemap(
      ctxFor(store, { isKnownUrl: () => false }),
      first.backends,
      section,
      1,
    );
    assert.deepEqual(firstItems?.map((i) => i.url), [
      'https://inc.test/news/2026/10/01/first',
    ]);
    const cached = await store.getEntries(sourceUrl);
    assert.equal(cached.find((e) => e.url === rawFirst)?.lastEmittedAt, BASE);

    mock.timers.setTime(BASE + 60 * 60 * 1000);
    const subsequent = fakeBackends({ xml: { [sourceUrl]: xml } });
    const secondItems = await discoverFromSitemap(
      ctxFor(store, { isKnownUrl: () => false }),
      subsequent.backends,
      section,
      1,
    );
    assert.deepEqual(secondItems?.map((i) => i.url), [
      'https://inc.test/news/2026/10/02/second',
    ]);
    assert.equal(subsequent.requested.length, 0);
  } finally {
    mock.timers.reset();
  }
});

test('removing a child index preserves saved membership and keeps crawling checked sources', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const rootA = 'https://inc.test/index-a.xml';
    const childB = 'https://inc.test/index-b.xml';
    const grandchildC1 = 'https://inc.test/sitemap-c1.xml';
    const grandchildC2 = 'https://inc.test/sitemap-c2.xml';
    const userSibling = 'https://inc.test/sitemap-user.xml';
    const otherIndex = 'https://inc.test/index-d.xml';
    const articleXml = (name: string) =>
      urlset([{ loc: `https://inc.test/news/en/2026/10/01/${name}` }]);
    const store = createMemorySitemapStore(
      [
        source(rootA, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selected: true,
          selectionSource: 'user',
        }),
        source(childB, {
          origin: 'index',
          parentUrl: rootA,
          kind: 'index',
          content: 'unknown',
          languages: [],
          selected: true,
          selectionSource: 'auto',
        }),
        source(grandchildC1, {
          origin: 'index',
          parentUrl: childB,
          selected: true,
          selectionSource: 'auto',
        }),
        source(grandchildC2, {
          origin: 'index',
          parentUrl: childB,
          selected: true,
          selectionSource: 'auto',
        }),
        source(userSibling, {
          origin: 'index',
          parentUrl: childB,
          selected: true,
          selectionSource: 'user',
        }),
        source(otherIndex, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selected: true,
          selectionSource: 'user',
        }),
      ],
      'runtime',
    );
    const xmls: Record<string, string> = {
      [rootA]: index([{ loc: childB }]),
      [childB]: index([{ loc: grandchildC1 }, { loc: grandchildC2 }, { loc: userSibling }]),
      [grandchildC1]: articleXml('c1'),
      [grandchildC2]: articleXml('c2'),
      [userSibling]: articleXml('user'),
      [otherIndex]: index([{ loc: grandchildC2 }]),
    };
    const first = fakeBackends({ xml: xmls });
    const firstItems = await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.ok(firstItems?.some((i) => i.url.endsWith('/c1')));

    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({ xml: { ...xmls, [rootA]: index([]) } });
    const secondItems = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    const rows = new Map((await store.listSources()).map((r) => [r.url, r]));
    // Membership is preserved: the runtime never unchecks anything.
    assert.equal(rows.get(childB)?.selected, true);
    assert.equal(rows.get(grandchildC1)?.selected, true);
    assert.equal(rows.get(userSibling)?.selected, true);
    assert.equal(rows.get(grandchildC2)?.selected, true);
    // Every checked source remains authorized by its saved selection even
    // when its former parent index no longer lists it.
    assert.ok(second.requested.includes(childB));
    assert.ok(second.requested.includes(grandchildC1));
    assert.ok(second.requested.includes(userSibling));
    assert.ok(second.requested.includes(grandchildC2));
    assert.ok(secondItems?.some((i) => i.url.endsWith('/c1')));
    assert.ok(secondItems?.some((i) => i.url.endsWith('/c2')));
    assert.ok(secondItems?.some((i) => i.url.endsWith('/user')));
  } finally {
    mock.timers.reset();
  }
});

test('a cold-cache scrape keeps a child still advertised by a later selected index', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexA = 'https://inc.test/index-a.xml';
    const indexB = 'https://inc.test/index-b.xml';
    const childC = 'https://inc.test/sitemap-c.xml';
    const store = createMemorySitemapStore(
      [
        source(indexA, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selected: true,
          selectionSource: 'user',
        }),
        source(indexB, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selected: true,
          selectionSource: 'user',
        }),
        source(childC, {
          origin: 'index',
          parentUrl: indexA,
          selected: true,
          selectionSource: 'auto',
        }),
      ],
      'runtime',
    );
    const backends = fakeBackends({
      xml: {
        [indexA]: index([]),
        [indexB]: index([{ loc: childC }]),
        [childC]: urlset([{ loc: 'https://inc.test/news/en/2026/10/01/shared-child' }]),
      },
    });
    const items = await discoverFromSitemap(ctxFor(store), backends.backends, section, 100);
    assert.deepEqual(items?.map((i) => i.url), [
      'https://inc.test/news/en/2026/10/01/shared-child',
    ]);
    const row = (await store.listSources()).find((r) => r.url === childC);
    assert.equal(row?.selected, true);
    assert.ok(backends.requested.includes(indexA));
    assert.ok(backends.requested.includes(indexB));
    assert.ok(backends.requested.includes(childC));
  } finally {
    mock.timers.reset();
  }
});

test('a child dropped and re-listed by its index keeps its saved selection throughout — the crawl never edits membership', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const child = 'https://inc.test/sitemap-a.xml';
    const childXml = urlset([{ loc: 'https://inc.test/news/en/2026/10/01/returnee' }]);
    const store = createMemorySitemapStore(
      [
        source(indexUrl, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selectionSource: 'user',
        }),
        source(child, {
          origin: 'index',
          parentUrl: indexUrl,
          selectionSource: 'auto',
        }),
      ],
      'runtime',
    );
    const first = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const firstItems = await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.deepEqual(firstItems?.map((i) => i.url), [
      'https://inc.test/news/en/2026/10/01/returnee',
    ]);
    assert.equal((await store.listSources()).find((r) => r.url === child)?.selected, true);

    // The index drops the child, but the saved membership is never edited:
    // the checked child keeps being fetched and emitted directly.
    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: index([]), [child]: childXml },
    });
    const secondItems = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.deepEqual(secondItems?.map((i) => i.url), [
      'https://inc.test/news/en/2026/10/01/returnee',
    ]);
    assert.ok(second.requested.includes(child));
    assert.equal((await store.listSources()).find((r) => r.url === child)?.selected, true);

    // The index lists the child again: the saved selection still emits it,
    // with no operator action needed because membership was never changed.
    mock.timers.setTime(BASE + 50 * 60 * 60 * 1000);
    const third = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const thirdItems = await discoverFromSitemap(ctxFor(store), third.backends, section, 100);
    assert.deepEqual(thirdItems?.map((i) => i.url), [
      'https://inc.test/news/en/2026/10/01/returnee',
    ]);
    assert.ok(third.requested.includes(child));
    assert.equal((await store.listSources()).find((r) => r.url === child)?.selected, true);
  } finally {
    mock.timers.reset();
  }
});

test('an explicitly user-deselected child stays deselected when its index lists it again', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const child = 'https://inc.test/sitemap-user-off.xml';
    const childXml = urlset([{ loc: 'https://inc.test/news/en/2026/10/01/blocked' }]);
    const store = createMemorySitemapStore(
      [
        source(indexUrl, {
          kind: 'index',
          content: 'unknown',
          languages: [],
          selectionSource: 'user',
        }),
        source(child, {
          origin: 'index',
          parentUrl: indexUrl,
          selected: false,
          selectionSource: 'user',
        }),
      ],
      'runtime',
    );
    const backends = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const items = await discoverFromSitemap(ctxFor(store), backends.backends, section, 100);
    assert.equal(items, null);
    assert.ok(!backends.requested.includes(child));
    const row = (await store.listSources()).find((r) => r.url === child);
    assert.equal(row?.selected, false);
    assert.equal(row?.selectionSource, 'user');
  } finally {
    mock.timers.reset();
  }
});

// ---------------------------------------------------------------------------
// Listing fallback + cooldown
// ---------------------------------------------------------------------------

test('no usable selected source falls back to the exact registered listing URL', async () => {
  const store = createMemorySitemapStore(
    [source('https://inc.test/selected.xml', { state: 'failed' })],
    'runtime',
  );
  const listing = '<html><body><a href="/news/2026/10/01/listed-story">A listed article headline for the fallback crawl</a></body></html>';
  const { backends, requested } = fakeBackends({
    xml: {
      'https://inc.test/selected.xml': '',
      'https://inc.test/news': listing,
    },
  });
  // The selected source returns an empty body -> unusable; the generic
  // scraper must fall back to the registered listing URL only.
  const scraper = createGenericScraper('inc');
  const items = await scraper.discover(
    ctxFor(store, { config: { extract: { follow: false } } }),
    backends,
    section,
  );
  assert.deepEqual(items.map((i) => i.url), ['https://inc.test/news/2026/10/01/listed-story']);
  assert.deepEqual(requested, ['https://inc.test/selected.xml', 'https://inc.test/news']);
});

test('a 429 on a selected source persists the cooldown and skips the listing fallback', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
  const store = createMemorySitemapStore([source('https://inc.test/sitemap.xml')], 'runtime');
  let notBefore = 0;
  const backoff: SitemapBackoffStore = {
    async notBefore() { return 0; },
    async setNotBefore(_host, ms) { notBefore = ms; },
  };
  const throttled = Object.assign(new Error('plain fetch https://inc.test/sitemap.xml -> 429'), {
    status: 429,
    retryAfterMs: 120_000,
  });
  const backends: Backends = {
    plain: { async fetch() { throw throttled; } },
    camofox: { async fetch() { throw new Error('camofox must not be used'); } },
    firecrawl: { async scrape() { throw new Error('firecrawl must not be used'); } },
  };
  const result = await discoverFromSitemap(
    ctxFor(store, { sitemapBackoff: backoff }),
    backends,
    section,
    100,
  );
  assert.deepEqual(result, []);
  assert.equal(notBefore, BASE + 120_000);
  } finally {
    mock.timers.reset();
  }
});

test('a changed index lastmod makes an old child due immediately; new children are recorded unchecked', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const childA = 'https://inc.test/sitemap-a.xml';
    const childB = 'https://inc.test/sitemap-b.xml';
    const oldIndex = index([{ loc: childA, lastmod: '2020-01-01' }]);
    const newIndex = index([
      { loc: childA, lastmod: '2023-11-02' },
      { loc: childB, lastmod: '2023-11-02' },
    ]);
    const childXml = (name: string) =>
      urlset([{ loc: `https://inc.test/news/2023/11/02/${name}`, lastmod: '2023-11-02' }]);
    // childA is part of the saved selection; childB will arrive new.
    const store = createMemorySitemapStore(
      [
        source(indexUrl, { kind: 'index', content: 'unknown', languages: [] }),
        source(childA, {
          origin: 'index',
          parentUrl: indexUrl,
          selectionSource: 'auto',
        }),
      ],
      'runtime',
    );
    const first = fakeBackends({ xml: { [indexUrl]: oldIndex, [childA]: childXml('a') } });
    await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.deepEqual(first.requested.sort(), [indexUrl, childA].sort());

    // 25h later the index is due (bounded no-validator refresh). The changed
    // child lastmod resets the old child's 7-day timer; the new child is
    // discovered and recorded as an UNCHECKED candidate — never fetched or
    // selected by the runtime read.
    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: newIndex, [childA]: childXml('a2'), [childB]: childXml('b') },
    });
    const items = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.deepEqual(second.requested.sort(), [indexUrl, childA].sort());
    assert.deepEqual(items?.map((i) => i.url).sort(), ['https://inc.test/news/2023/11/02/a2']);
    const rowB = (await store.listSources()).find((r) => r.url === childB);
    assert.ok(rowB);
    assert.equal(rowB!.selected, false);
    assert.equal(rowB!.state, 'unverified');
    assert.equal(rowB!.parentUrl, indexUrl);
  } finally {
    mock.timers.reset();
  }
});

test('an old child is still rechecked periodically even when its index lastmod never changes', async () => {
  mock.timers.enable({ apis: ['Date'] });
  mock.timers.setTime(BASE);
  try {
    const indexUrl = 'https://inc.test/sitemap.xml';
    const oldChild = 'https://inc.test/sitemap-old.xml';
    const xmlIndex = index([{ loc: oldChild, lastmod: '2020-01-01' }]);
    const childXml = urlset([{ loc: 'https://inc.test/news/2020/01/01/old-story' }]);
    const store = createMemorySitemapStore(
      [
        source(indexUrl, { kind: 'index', content: 'unknown', languages: [] }),
        source(oldChild, {
          origin: 'index',
          parentUrl: indexUrl,
          selectionSource: 'auto',
        }),
      ],
      'runtime',
    );
    const first = fakeBackends({ xml: { [indexUrl]: xmlIndex, [oldChild]: childXml } });
    await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.deepEqual(first.requested.sort(), [indexUrl, oldChild].sort());

    // Past the old-child interval: the periodic recheck still happens.
    mock.timers.setTime(BASE + 8 * 24 * 60 * 60 * 1000);
    const second = fakeBackends({ xml: { [indexUrl]: xmlIndex, [oldChild]: childXml } });
    await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.ok(second.requested.includes(oldChild));
  } finally {
    mock.timers.reset();
  }
});

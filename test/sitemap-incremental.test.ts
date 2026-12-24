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
    const store = createMemorySitemapStore(
      [source(indexUrl, { kind: 'index', content: 'unknown' })],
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

test('new children of a selected index follow the language rules; unselected children are not fetched', async () => {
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
  assert.deepEqual(items?.map((i) => i.url).sort(), [
    'https://inc.test/news/2026/10/01/de-story',
    'https://inc.test/news/2026/10/01/en-story',
  ]);
  assert.ok(requested.includes(en));
  assert.ok(requested.includes(de));
  assert.ok(!requested.includes(fr), 'an unselected child must not be fetched');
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
  assert.deepEqual(items?.map((i) => i.url), [
    'https://inc.test/news/de/2026/10/01/de-story',
  ]);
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

test('an auto-selected child classified as an unsupported language is deselected and not refetched', async () => {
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
    assert.equal(rec?.selected, false);
    assert.equal(rec?.languages.includes('fr'), true);

    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.ok(second.requested.includes(indexUrl));
    assert.ok(!second.requested.includes(child));
  } finally {
    mock.timers.reset();
  }
});

test('an auto-selected child dropped from its index is deselected and not refetched', async () => {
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
    assert.equal(secondItems, null);
    assert.deepEqual(second.requested, [indexUrl]);
    const after = (await store.listSources()).find((r) => r.url === child);
    assert.equal(after?.selected, false);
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

test('removing a child index deselects auto descendants without touching user or shared selections', async () => {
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
    assert.equal(rows.get(childB)?.selected, false);
    assert.equal(rows.get(grandchildC1)?.selected, false);
    assert.equal(rows.get(userSibling)?.selected, true);
    assert.equal(rows.get(grandchildC2)?.selected, true);
    assert.ok(!second.requested.includes(grandchildC1));
    assert.ok(second.requested.includes(userSibling));
    assert.ok(second.requested.includes(grandchildC2));
    assert.ok(!secondItems?.some((i) => i.url.endsWith('/c1')));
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

test('an auto-selected child removed by topology is re-selected when its index lists it again', async () => {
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

    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: index([]), [child]: childXml },
    });
    await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.equal((await store.listSources()).find((r) => r.url === child)?.selected, false);

    mock.timers.setTime(BASE + 50 * 60 * 60 * 1000);
    const third = fakeBackends({
      xml: { [indexUrl]: index([{ loc: child }]), [child]: childXml },
    });
    const thirdItems = await discoverFromSitemap(ctxFor(store), third.backends, section, 100);
    assert.deepEqual(thirdItems?.map((i) => i.url), [
      'https://inc.test/news/en/2026/10/01/returnee',
    ]);
    assert.equal((await store.listSources()).find((r) => r.url === child)?.selected, true);
    assert.ok(third.requested.includes(child));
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

test('a changed index lastmod makes an old child due immediately; new children are discovered', async () => {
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
    const store = createMemorySitemapStore(
      [source(indexUrl, { kind: 'index', content: 'unknown', languages: [] })],
      'runtime',
    );
    const first = fakeBackends({ xml: { [indexUrl]: oldIndex, [childA]: childXml('a') } });
    await discoverFromSitemap(ctxFor(store), first.backends, section, 100);
    assert.deepEqual(first.requested.sort(), [indexUrl, childA].sort());

    // 25h later the index is due (bounded no-validator refresh). The changed
    // child lastmod resets the old child's 7-day timer; the new child is
    // discovered and auto-selected by the language rules.
    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const second = fakeBackends({
      xml: { [indexUrl]: newIndex, [childA]: childXml('a2'), [childB]: childXml('b') },
    });
    const items = await discoverFromSitemap(ctxFor(store), second.backends, section, 100);
    assert.deepEqual(second.requested.sort(), [indexUrl, childA, childB].sort());
    assert.deepEqual(items?.map((i) => i.url).sort(), [
      'https://inc.test/news/2023/11/02/a2',
      'https://inc.test/news/2023/11/02/b',
    ]);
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
      [source(indexUrl, { kind: 'index', content: 'unknown', languages: [] })],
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

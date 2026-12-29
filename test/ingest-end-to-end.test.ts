import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FirecrawlBackend } from '../src/backends/firecrawl.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import { persistArticle } from '../src/scraper.ts';
import { recentItems } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import type { Backends, ScraperContext } from '../src/contract.ts';
import type { Logger } from '../src/logger.ts';
import { makeTempDir, openTempDb, removeTempDir, seedSite } from './helpers.ts';

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

const FIXTURES = join(import.meta.dirname, 'fixtures', 'ingest-e2e');
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

type Route = string | { html: string; metadata: Record<string, unknown> };

const ctx = (engine: string): ScraperContext => ({
  logger: noopLogger,
  config: { extract: { follow: false } },
  kv: { async get() { return null; }, async set() {}, async del() {} },
  engine,
  discoverMax: 10,
  follow: false,
  followDepth: 0,
  followUntil404: false,
  waitMs: 0,
});

const section = { section: 'news', indexUrl: 'https://example.test/news' };

const plainNotFound = (url: string): Error =>
  Object.assign(new Error(`plain fetch ${url} -> 404`), { status: 404 });

function fakeBackends(routes: Record<string, Route>, engine: string, articleBackend?: FirecrawlBackend) {
  const requested: string[] = [];
  const backends = {
    plain: {
      async fetch(url: string) {
        requested.push(`plain:${url}`);
        if (engine !== 'plain') throw new Error(`plain must not be used: ${url}`);
        if (!Object.prototype.hasOwnProperty.call(routes, url)) throw plainNotFound(url);
        const route = routes[url];
        return typeof route === 'string' ? route : route.html;
      },
    },
    camofox: {
      async fetch(url: string) {
        requested.push(`camofox:${url}`);
        throw new Error(`camofox must not be used: ${url}`);
      },
    },
    firecrawl: {
      async scrape(url: string, opts?: Parameters<FirecrawlBackend['scrape']>[1]) {
        requested.push(`firecrawl:${url}`);
        if (opts?.rawHtml && articleBackend) return articleBackend.scrape(url, opts);
        if (engine !== 'firecrawl') throw new Error(`firecrawl must not be used: ${url}`);
        if (!Object.prototype.hasOwnProperty.call(routes, url)) {
          return { html: '', metadata: { statusCode: 404 } };
        }
        const route = routes[url];
        return typeof route === 'string' ? { html: route, metadata: {} } : route;
      },
    },
  } as unknown as Backends;
  return { backends, requested };
}

/** Run discovery -> parse -> persistence -> public HTTP app against local fixtures. */
async function withPipeline(
  engine: 'plain' | 'firecrawl',
  routes: Record<string, Route>,
  run: (result: {
    discovered: Awaited<ReturnType<ReturnType<typeof createGenericScraper>['discover']>>;
    articles: Awaited<ReturnType<ReturnType<typeof createGenericScraper>['parse']>>[];
    inserted: Awaited<ReturnType<typeof persistArticle>>[];
    items: ReturnType<typeof recentItems>;
    app: ReturnType<typeof createApp>;
    requested: string[];
  }) => Promise<void>,
  articleBackend?: FirecrawlBackend,
): Promise<void> {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const scraper = createGenericScraper('example');
    const { backends, requested } = fakeBackends(routes, engine, articleBackend);
    const discovered = await scraper.discover(ctx(engine), backends, section);
    const articles = [];
    const inserted = [];
    for (const cand of discovered) {
      const article = await scraper.parse(ctx(engine), backends, cand);
      articles.push(article);
      inserted.push(
        await persistArticle(db, config, 'example', 'news', cand, article, backends, noopLogger),
      );
    }
    const items = recentItems(db, 'example', null, 100);
    const app = createApp(db, config);
    await run({ discovered, articles, inserted, items, app, requested });
  } finally {
    db.close();
    await removeTempDir(dir);
  }
}

const xmlDate = (iso: string): string => new Date(Date.parse(iso)).toUTCString();

test('sitemap-index discovery carries metadata title, date, body, lead image, and canonical link into RSS and article views', async () => {
  const headline = 'Port automation tariffs reshape North Sea shipping schedules';
  const publishedIso = '2026-11-18T13:45:00Z';
  const canonical = 'https://example.test/news/2026/11/18/ports-automation-tariff';
  const leadImage = 'https://cdn.example.test/images/ports-automation.jpg';
  const routes: Record<string, Route> = {
    'https://example.test/sitemap.xml': fixture('sitemap-index.xml'),
    'https://example.test/sitemap-articles.xml': fixture('sitemap-articles.xml'),
    'https://example.test/news/2026/11/18/ports-automation-tariff?from=sitemap': fixture('article-jsonld.html'),
  };

  await withPipeline('plain', routes, async ({ discovered, articles, inserted, items, app }) => {
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].hintTitle, undefined);
    assert.equal(discovered[0].hintDate, undefined);
    assert.equal(articles[0].title, '');
    assert.equal(inserted[0].inserted, 1);

    assert.equal(items.length, 1);
    const row = items[0];
    assert.equal(row.title, headline);
    assert.equal(row.url, canonical);
    assert.equal(row.published_at, Date.parse(publishedIso));

    const storedContent = readFileSync(row.content_path, 'utf8');
    assert.match(storedContent, /Unique body marker for the sitemap article/);
    assert.match(storedContent, new RegExp(`<img src="${leadImage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));

    const feedResponse = await app.request('http://internal.test/example');
    assert.equal(feedResponse.status, 200);
    const feedXml = await feedResponse.text();
    assert.match(feedXml, new RegExp(`<title>${headline}</title>`));
    assert.match(feedXml, new RegExp(`<link>${canonical}</link>`));
    assert.match(feedXml, new RegExp(`<pubDate>${xmlDate(publishedIso)}</pubDate>`));
    assert.match(feedXml, /<description><!\[CDATA\[[^\]]*Unique body marker for the sitemap article/);
    assert.match(feedXml, new RegExp(`<content:encoded><!\\[CDATA\\[[\\s\\S]*<img src="${leadImage}">`));
    assert.doesNotMatch(feedXml, /Untitled/);

    const itemResponse = await app.request(`http://internal.test/example/item/${row.hash}`);
    assert.equal(itemResponse.status, 200);
    const itemHtml = await itemResponse.text();
    assert.match(itemHtml, new RegExp(`<h1>${headline}</h1>`));
    assert.match(itemHtml, new RegExp(`<title>${headline} — cleaned</title>`));
    assert.match(itemHtml, new RegExp(`href="${canonical}"`));
    assert.match(itemHtml, /Unique body marker for the sitemap article/);
    assert.match(itemHtml, new RegExp(`<img src="${leadImage}">`));
    assert.doesNotMatch(itemHtml, /Untitled/);

    const indexHtml = await (await app.request('http://internal.test/')).text();
    assert.match(
      indexHtml,
      new RegExp(`<a class="title" href="/example/item/${row.hash}">${headline}</a>`),
    );
    assert.match(
      indexHtml,
      new RegExp(`<a class="original" href="${canonical}" target="_blank" rel="noopener">original</a>`),
    );
  });
});

test('listing discovery resolves a missing anchor headline from page metadata but keeps a real anchor headline', async () => {
  const emptyAnchorUrl = 'https://example.test/news/2026/11/17/empty-anchor';
  const hintedUrl = 'https://example.test/news/2026/11/16/listing-hint';
  const metadataTitle = 'Harbour fee review opens comment period for carriers';
  const anchorTitle = 'Listing anchor headline for tariff talks';
  const routes: Record<string, Route> = {
    'https://example.test/news': fixture('listing.html'),
    [emptyAnchorUrl]: fixture('article-og-title.html'),
    [hintedUrl]: fixture('article-hint-page.html'),
  };

  await withPipeline('plain', routes, async ({ discovered, articles, inserted, items, app }) => {
    assert.equal(discovered.length, 2);
    const candidates = new Map(discovered.map((d) => [d.url, d]));
    assert.ok(!candidates.get(emptyAnchorUrl)?.hintTitle);
    assert.equal(candidates.get(hintedUrl)?.hintTitle, anchorTitle);

    const parsed = new Map(discovered.map((d, i) => [d.url, articles[i]]));
    assert.equal(parsed.get(emptyAnchorUrl)?.title, '');
    assert.equal(parsed.get(hintedUrl)?.title, anchorTitle);
    assert.deepEqual(inserted.map((r) => r.inserted), [1, 1]);

    const byUrl = new Map(items.map((it) => [it.url, it]));
    assert.equal(byUrl.get(emptyAnchorUrl)?.title, metadataTitle);
    assert.equal(byUrl.get(hintedUrl)?.title, anchorTitle);

    const feedXml = await (await app.request('http://internal.test/example')).text();
    assert.match(feedXml, new RegExp(`<title>${metadataTitle}</title>`));
    assert.match(feedXml, new RegExp(`<title>${anchorTitle}</title>`));
    assert.doesNotMatch(feedXml, /Untitled/);

    const emptyRow = byUrl.get(emptyAnchorUrl)!;
    const hintedRow = byUrl.get(hintedUrl)!;
    const emptyItemHtml = await (await app.request(`http://internal.test/example/item/${emptyRow.hash}`)).text();
    assert.match(emptyItemHtml, new RegExp(`<h1>${metadataTitle}</h1>`));
    assert.match(emptyItemHtml, new RegExp(`href="${emptyAnchorUrl}"`));
    const hintedItemHtml = await (await app.request(`http://internal.test/example/item/${hintedRow.hash}`)).text();
    assert.match(hintedItemHtml, new RegExp(`<h1>${anchorTitle}</h1>`));
    assert.match(hintedItemHtml, new RegExp(`href="${hintedUrl}"`));
  });
});

test('genuinely missing page metadata still stores and serves the Untitled fallback', async () => {
  const url = 'https://example.test/news/2026/11/15/missing-title';
  const publishedIso = '2026-11-15T16:30:00Z';
  const routes: Record<string, Route> = {
    'https://example.test/sitemap.xml': fixture('sitemap-missing-title.xml'),
    [url]: fixture('article-missing-title.html'),
  };

  await withPipeline('plain', routes, async ({ discovered, articles, inserted, items, app }) => {
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].hintTitle, undefined);
    assert.equal(articles[0].title, '');
    assert.equal(inserted[0].inserted, 1);

    const row = items[0];
    assert.equal(row.title, 'Untitled');
    assert.equal(row.url, url);
    assert.equal(row.published_at, Date.parse(publishedIso));

    const feedXml = await (await app.request('http://internal.test/example')).text();
    assert.match(feedXml, /<title>Untitled<\/title>/);
    assert.match(feedXml, new RegExp(`<link>${url}</link>`));

    const itemHtml = await (await app.request(`http://internal.test/example/item/${row.hash}`)).text();
    assert.match(itemHtml, /<h1>Untitled<\/h1>/);
    assert.match(itemHtml, /deliberately untitled fixture page/);
  });
});

test('Firecrawl requests raw article HTML and extracts the same result as plain', async (t) => {
  const url = 'https://example.test/news/2026/11/14/firecrawl-basics';
  const headline = 'Rail operators publish coordinated winter freight timetable';
  const publishedIso = '2026-11-14T08:00:00Z';
  const leadImage = 'https://cdn.example.test/images/winter-freight.jpg';
  const rawHtml = fixture('firecrawl-article.html');
  const routes = {
    'https://example.test/sitemap.xml': fixture('sitemap-firecrawl.xml'),
    [url]: rawHtml,
  };
  const backend = new FirecrawlBackend({
    mode: 'cloud', base_url: 'https://firecrawl.test', api_key: 'test-key', request_timeout_ms: 5000,
  });
  const request = t.mock.method(globalThis, 'fetch', async (endpoint: string, init: RequestInit) => {
    assert.equal(endpoint, 'https://firecrawl.test/v2/scrape');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), { url, formats: ['rawHtml'], onlyMainContent: false });
    return Response.json({ data: {
      rawHtml,
      html: '<p>Provider main-content output</p>',
      metadata: { title: 'Provider SEO title', datePublished: '2026-11-12T08:00:00Z' },
    } });
  });

  let plainContent: string | undefined;
  await withPipeline('plain', routes, async ({ items }) => {
    assert.equal(items.length, 1);
    plainContent = readFileSync(items[0].content_path, 'utf8');
  });
  await withPipeline('firecrawl', routes, async ({ discovered, articles, inserted, items, app }) => {
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].hintTitle, undefined);
    assert.equal(articles[0].title, '');
    assert.equal(inserted[0].inserted, 1);

    const row = items[0];
    assert.equal(row.title, headline);
    assert.equal(row.url, url);
    assert.equal(row.published_at, Date.parse(publishedIso));

    const storedContent = readFileSync(row.content_path, 'utf8');
    assert.equal(storedContent, plainContent);
    assert.doesNotMatch(storedContent, /Maximum Storage Duration|Provider main-content output/);
    assert.match(storedContent, /Unique body marker for the firecrawl article/);
    assert.match(storedContent, new RegExp(`<img src="${leadImage}">`));

    const feedXml = await (await app.request('http://internal.test/example')).text();
    assert.match(feedXml, new RegExp(`<title>${headline}</title>`));
    assert.match(feedXml, new RegExp(`<link>${url}</link>`));
    assert.match(feedXml, new RegExp(`<pubDate>${xmlDate(publishedIso)}</pubDate>`));
    assert.match(feedXml, /<description><!\[CDATA\[[^\]]*Unique body marker for the firecrawl article/);
    assert.match(feedXml, new RegExp(`<content:encoded><!\\[CDATA\\[[\\s\\S]*<img src="${leadImage}">`));
    assert.doesNotMatch(feedXml, /Untitled/);

    const itemHtml = await (await app.request(`http://internal.test/example/item/${row.hash}`)).text();
    assert.match(itemHtml, new RegExp(`<h1>${headline}</h1>`));
    assert.match(itemHtml, new RegExp(`href="${url}"`));
    assert.match(itemHtml, /Unique body marker for the firecrawl article/);
    assert.match(itemHtml, new RegExp(`<img src="${leadImage}">`));
    assert.doesNotMatch(itemHtml, /Untitled/);
  }, backend);
  assert.equal(request.mock.callCount(), 1);
});

test('Firecrawl raw target failure rejects the target error page instead of publishing it', async (t) => {
  const url = 'https://example.test/news/2026/11/14/firecrawl-basics';
  const routes = {
    'https://example.test/sitemap.xml': fixture('sitemap-firecrawl.xml'),
  };
  const backend = new FirecrawlBackend({
    mode: 'cloud', base_url: 'https://firecrawl.test', api_key: 'test-key', request_timeout_ms: 5000,
  });
  const targetErrorPage = '<!doctype html><html><head><title>Page not found</title></head><body>' +
    '<article><h1>Page not found</h1><p>' + 'The page you requested could not be found. '.repeat(12) +
    '</p></article></body></html>';
  const request = t.mock.method(globalThis, 'fetch', async (endpoint: string) => {
    assert.equal(endpoint, 'https://firecrawl.test/v2/scrape');
    return Response.json({ data: {
      rawHtml: targetErrorPage,
      metadata: { statusCode: 404, title: 'Provider SEO title' },
    } });
  });

  await assert.rejects(
    withPipeline('firecrawl', routes, async () => {}, backend),
    (err: unknown) => {
      const e = err as Error & { status?: number };
      assert.equal(e.status, 404);
      assert.match(e.message, new RegExp(`firecrawl target returned 404 for ${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      return true;
    },
  );
  assert.equal(request.mock.callCount(), 1);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGenericScraper } from '../src/extract/generic.ts';
import { persistArticle } from '../src/scraper.ts';
import { recentItems } from '../src/db.ts';
import type { Backends, ScraperContext } from '../src/contract.ts';
import type { Logger } from '../src/logger.ts';
import { makeTempDir, openTempDb, removeTempDir, seedSite } from './helpers.ts';

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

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

const urlset = (loc: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
  `<url><loc>${loc}</loc><lastmod>2026-11-21</lastmod></url></urlset>`;

const longBody = '<article><p>' + 'Real article body sentence. '.repeat(20) + '</p></article>';

const plainError = (url: string, status: number): Error =>
  Object.assign(new Error(`plain fetch ${url} -> ${status}`), { status });

test('sitemap-discovered item stores the page og:title from Firecrawl raw HTML', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const articleUrl = 'https://example.test/news/2026/11/21/prediction-market-regulation-kalshi-cftc.html';
  const headline = 'State and federal battle over prediction markets regulation heats up after midterms';
  const backends = {
    plain: { async fetch(url: string) { throw new Error(`plain must not be used: ${url}`); } },
    camofox: { async fetch(url: string) { throw new Error(`camofox must not be used: ${url}`); } },
    firecrawl: {
      async scrape(url: string) {
        if (url === 'https://example.test/sitemap.xml') {
          return { html: urlset(articleUrl), metadata: {} };
        }
        if (url === articleUrl) {
          return {
            html: `<!doctype html><html><head><meta property="og:title" content="${headline}"></head><body>${longBody}</body></html>`,
            metadata: { title: 'Provider SEO title' },
          };
        }
        return { html: '', metadata: { statusCode: 404 } };
      },
    },
  } as unknown as Backends;
  try {
    seedSite(db);
    const scraper = createGenericScraper('example');
    const discovered = await scraper.discover(ctx('firecrawl'), backends, section);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].url, articleUrl);
    assert.equal(discovered[0].hintTitle, undefined);

    const article = await scraper.parse(ctx('firecrawl'), backends, discovered[0]);
    assert.equal(article.title, '');

    const res = await persistArticle(
      db, config, 'example', 'news', discovered[0], article, backends, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const stored = recentItems(db, 'example', null, 10);
    assert.equal(stored[0].title, headline);
  } finally {
    await removeTempDir(dir);
  }
});

test('sitemap-discovered item stores the page og:title on the plain path', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const articleUrl = 'https://example.test/news/2026/11/21/kalshi-cftc-ruling';
  const headline = 'Kalshi loses in Maryland court ruling';
  const rawPage =
    `<!doctype html><html><head><meta property="og:title" content="${headline}">` +
    `<title>${headline}</title></head><body>${longBody}</body></html>`;
  const backends = {
    plain: {
      async fetch(url: string) {
        if (url === 'https://example.test/sitemap.xml') return urlset(articleUrl);
        if (url === articleUrl) return rawPage;
        throw plainError(url, 404);
      },
    },
    camofox: { async fetch(url: string) { throw new Error(`camofox must not be used: ${url}`); } },
    firecrawl: { async scrape(url: string) { throw new Error(`firecrawl must not be used: ${url}`); } },
  } as unknown as Backends;
  try {
    seedSite(db);
    const scraper = createGenericScraper('example');
    const discovered = await scraper.discover(ctx('plain'), backends, section);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].hintTitle, undefined);

    const article = await scraper.parse(ctx('plain'), backends, discovered[0]);
    assert.equal(article.title, '');

    const res = await persistArticle(
      db, config, 'example', 'news', discovered[0], article, backends, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const stored = recentItems(db, 'example', null, 10);
    assert.equal(stored[0].title, headline);
  } finally {
    await removeTempDir(dir);
  }
});

test('listing-discovered item keeps its anchor title hint (known-good behavior)', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const articleUrl = 'https://example.test/news/2026/08/05/good-story';
  const hint = 'Good listing headline';
  const rawPage =
    `<!doctype html><html><head><meta property="og:title" content="Different page title">` +
    `</head><body>${longBody}</body></html>`;
  const backends = {
    plain: {
      async fetch(url: string) {
        if (url === 'https://example.test/news') {
          return `<a href="/news/2026/08/05/good-story">${hint}</a>`;
        }
        if (url === articleUrl) return rawPage;
        throw plainError(url, 404);
      },
    },
    camofox: { async fetch(url: string) { throw new Error(`camofox must not be used: ${url}`); } },
    firecrawl: { async scrape(url: string) { throw new Error(`firecrawl must not be used: ${url}`); } },
  } as unknown as Backends;
  try {
    seedSite(db);
    const scraper = createGenericScraper('example');
    const discovered = await scraper.discover(ctx('plain'), backends, section);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].hintTitle, hint);

    const article = await scraper.parse(ctx('plain'), backends, discovered[0]);
    assert.equal(article.title, hint);

    const res = await persistArticle(
      db, config, 'example', 'news', discovered[0], article, backends, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const stored = recentItems(db, 'example', null, 10);
    assert.equal(stored[0].title, hint);
  } finally {
    await removeTempDir(dir);
  }
});

test('genuinely missing titles still store the Untitled fallback', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const articleUrl = 'https://example.test/news/2026/11/21/no-title-anywhere';
  const backends = {
    plain: { async fetch(url: string) { throw new Error(`plain must not be used: ${url}`); } },
    camofox: { async fetch(url: string) { throw new Error(`camofox must not be used: ${url}`); } },
    firecrawl: {
      async scrape(url: string) {
        if (url === 'https://example.test/sitemap.xml') return { html: urlset(articleUrl), metadata: {} };
        if (url === articleUrl) return { html: longBody, metadata: {} };
        return { html: '', metadata: { statusCode: 404 } };
      },
    },
  } as unknown as Backends;
  try {
    seedSite(db);
    const scraper = createGenericScraper('example');
    const discovered = await scraper.discover(ctx('firecrawl'), backends, section);
    assert.equal(discovered.length, 1);
    const article = await scraper.parse(ctx('firecrawl'), backends, discovered[0]);
    assert.equal(article.title, '');

    const res = await persistArticle(
      db, config, 'example', 'news', discovered[0], article, backends, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const stored = recentItems(db, 'example', null, 10);
    assert.equal(stored[0].title, 'Untitled');
  } finally {
    await removeTempDir(dir);
  }
});

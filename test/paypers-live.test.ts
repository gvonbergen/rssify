import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { load } from 'cheerio';
import { PlainBackend } from '../src/backends/plain.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import { persistArticle } from '../src/scraper.ts';
import { recentItems } from '../src/db.ts';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import type { Backends, ScraperContext } from '../src/contract.ts';
import type { Logger } from '../src/logger.ts';
import { makeTempDir, openTempDb, removeTempDir, seedSite } from './helpers.ts';

const source = 'https://thepaypers.com/regulations/news/brazils-senate-approves-new-legal-framework-for-payment-system';
const reference = 'https://rssify.v7n.ch/thepaypers/item/7e51f59c4f96e8e0a0f90dfaea4dfc4cee7dc7fc';
const headline = "Brazil's Senate approves new legal framework for payment system";
const site = 'thepaypers';
const live = { skip: process.env.RSSIFY_TEST_LIVE !== '1' };

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

const ctx = (): ScraperContext => ({
  logger: noopLogger,
  config: { extract: { follow: false } },
  kv: { async get() { return null; }, async set() {}, async del() {} },
  engine: 'firecrawl',
  discoverMax: 10,
  follow: false,
  followDepth: 0,
  followUntil404: false,
  waitMs: 0,
});

async function fetchLive(): Promise<{ raw: string; stored: string }> {
  const plain = new PlainBackend({ ...DEFAULT_CONFIG.backends.plain, request_timeout_ms: 15000 });
  const [raw, stored] = await Promise.all([plain.fetch(source), plain.fetch(reference)]);
  return { raw, stored };
}

async function ingestRendered(raw: string): Promise<string> {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db, site);
    let usedRawHtml = false;
    const backends = {
      plain: { async fetch() { throw new Error('plain must not be used'); } },
      camofox: { async fetch() { throw new Error('camofox must not be used'); } },
      firecrawl: {
        async scrape(url: string, opts?: { rawHtml?: boolean }) {
          assert.equal(url, source);
          assert.equal(opts?.rawHtml, true, 'ingest must request raw HTML from Firecrawl');
          usedRawHtml = true;
          return { html: raw, metadata: {} };
        },
      },
    } as unknown as Backends;
    const scraper = createGenericScraper(site);
    const cand = { url: source };
    const article = await scraper.parse(ctx(), backends, cand);
    const res = await persistArticle(db, config, site, 'news', cand, article, backends, noopLogger);
    assert.equal(res.inserted, 1);
    assert.equal(usedRawHtml, true);
    const row = recentItems(db, site, null, 10)[0];
    const app = createApp(db, config);
    const response = await app.request(`http://internal.test/${site}/item/${row.hash}`);
    assert.equal(response.status, 200);
    return await response.text();
  } finally {
    db.close();
    await removeTempDir(dir);
  }
}

// Frozen from the stored reference on 2026-12-29. Hash normalized editorial
// blocks in order, not wrappers, so neither full article text nor a live
// reference edit can silently redefine the expectation.
function assertEditorialBody(html: string, selector: string, label: string): void {
  const $ = load(html);
  const article = $(selector);
  assert.equal(article.length, 1, `${label}: article root`);
  assert.equal(article.find('p').length, 5, `${label}: paragraph count`);
  assert.deepEqual(article.find('h2,h3').map((_, e) => $(e).text().trim()).get(),
    ['Rules for settlement and collateral', 'From regulation to law'], `${label}: headings`);
  assert.deepEqual(article.find('a').map((_, e) => $(e).attr('href')).get(),
    ['https://www25.senado.leg.br/web/atividade/materias/-/materia/166290'], `${label}: editorial links`);
  assert.deepEqual(article.find('img').map((_, e) => $(e).attr('src')).get(),
    ['https://assets.thepaypers.com/news%20team/534%20article%20brazil%20no%20logo%20regulation.jpg'], `${label}: images`);
  assert.doesNotMatch(article.text(), /Maximum Storage Duration|Cookiebot|Related (articles|news)/i, `${label}: clutter`);
  const blocks = article.find('h2,h3,p').map((_, e) =>
    `${e.tagName}:${$(e).text().replace(/\s+/g, ' ').trim()}`).get();
  assert.equal(createHash('sha256').update(JSON.stringify(blocks)).digest('hex'),
    'cea0b3ae43b486e01d438b2b2099e90be80e3e08c7ed701fa1c1a51a400e57d3', `${label}: normalized editorial text`);
}

interface DomNode {
  type?: string;
  data?: string;
  tagName?: string;
  children?: DomNode[];
}

type EditorialToken = string | { link: string; text: string } | { image: string };
interface EditorialBlock {
  tag: string;
  content: EditorialToken[];
}

function inlineContent($: ReturnType<typeof load>, element: DomNode): EditorialToken[] {
  const parts: Array<string | { link: string; text: string } | { image: string }> = [];
  const pushText = (value: string) => {
    if (!value) return;
    const last = parts.at(-1);
    if (typeof last === 'string') parts[parts.length - 1] = last + value;
    else parts.push(value);
  };
  const walk = (node: DomNode) => {
    if (node.type === 'text') {
      pushText(node.data ?? '');
      return;
    }
    const tag = (node.tagName ?? '').toLowerCase();
    if (!tag || tag === 'script' || tag === 'style') return;
    const $el = $(node as never);
    if (tag === 'a') {
      parts.push({ link: $el.attr('href') ?? '', text: $el.text().replace(/\s+/g, ' ').trim() });
      return;
    }
    if (tag === 'img') {
      parts.push({ image: $el.attr('src') ?? '' });
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of element.children ?? []) walk(child);
  return parts
    .map((part) => typeof part === 'string' ? part.replace(/\s+/g, ' ').trim() : part)
    .filter((part) => typeof part !== 'string' || part.length > 0);
}

function visibleArticleText(html: string, selector: string, label: string): string {
  const $ = load(html);
  const article = $(selector);
  assert.equal(article.length, 1, `${label}: article root`);
  article.find('script,style').remove();
  article
    .find('p,div,section,article,main,header,footer,aside,figure,figcaption,blockquote,ul,ol,li,h1,h2,h3,h4,h5,h6,table,tr,td,th')
    .each((_, el) => {
      $(el).prepend(' ');
      $(el).append(' ');
    });
  return article.text().replace(/\s+/g, ' ').trim();
}

function editorialBlocks(html: string, selector: string, label: string): EditorialBlock[] {
  const $ = load(html);
  const article = $(selector);
  assert.equal(article.length, 1, `${label}: article root`);
  const blocks: EditorialBlock[] = [];
  article.find('h2,h3,p,img,a').each((_, node) => {
    const el = node as unknown as DomNode;
    const tag = (el.tagName ?? '').toLowerCase();
    const $el = $(node);
    if (tag === 'img' || tag === 'a') {
      if ($el.closest('h2,h3,p').length > 0) return;
      if (tag === 'img') blocks.push({ tag: 'img', content: [{ image: $el.attr('src') ?? '' }] });
      else blocks.push({ tag: 'a', content: [{ link: $el.attr('href') ?? '', text: $el.text().replace(/\s+/g, ' ').trim() }] });
      return;
    }
    blocks.push({ tag, content: inlineContent($, el) });
  });
  return blocks;
}

test('live Paypers ingest matches fetched RSSify editorial content and frozen drift baseline', live, async () => {
  const { raw, stored } = await fetchLive();
  const rendered = await ingestRendered(raw);
  assert.equal(load(rendered)('h1').first().text().trim(), headline, 'ingested article: headline');
  assert.equal(load(stored)('h1').first().text().trim(), headline, 'stored reference: headline');
  assert.deepEqual(
    editorialBlocks(rendered, 'article', 'parity: ingested article'),
    editorialBlocks(stored, 'article', 'parity: stored reference'),
    'parity: ordered editorial blocks with links and images in place',
  );
  assert.equal(
    visibleArticleText(rendered, 'article', 'parity: ingested article'),
    visibleArticleText(stored, 'article', 'parity: stored reference'),
    'parity: entire visible article text matches',
  );
  assertEditorialBody(rendered, 'article', 'frozen drift: ingested article');
  assertEditorialBody(stored, 'article', 'frozen drift: stored reference');
});

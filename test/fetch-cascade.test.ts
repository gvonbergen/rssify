import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { cleanHtml, extractMetadata } from '../src/clean.ts';
import { join } from 'node:path';
import { writeFile, rm } from 'node:fs/promises';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import {
  filterConfiguredEngines,
  primaryEngine,
  resolveArticleEngines,
  resolveEnginePriority,
  validateEnginePriority,
  type EngineName,
} from '../src/engines.ts';
import { persistArticle, runSiteScrape } from '../src/scraper.ts';
import { articleCooldownStore, insertSection, runsForSite, sitemapBackoffGet, sitemapStore, upsertSitemapSources } from '../src/db.ts';
import type { Backends } from '../src/contract.ts';
import type { Logger } from '../src/logger.ts';
import { makeTempDir, openTempDb, removeTempDir, sectionRow, seedSite } from './helpers.ts';

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;

const FIXTURES = join(import.meta.dirname, 'fixtures');
const datadomeFixture = () => readFileSync(join(FIXTURES, 'rc-datadome.html'), 'utf8');

const goodBody = (url: string, title = 'Good title'): string =>
  `<html><head><title>${title}</title></head><body><article><p>${'Real article body sentence. '.repeat(12)}</p></article></body></html>`;

const backendsMock = {
  plain: { async fetch() { throw new Error('not used'); } },
  camofox: { async fetch() { throw new Error('not used'); } },
  firecrawl: { async scrape() { throw new Error('not used'); } },
} as unknown as Backends;

// ---------------------------------------------------------------------------
// Engine priority resolution
// ---------------------------------------------------------------------------

test('validateEnginePriority keeps known engines in order, drops unknown and duplicates', () => {
  assert.deepEqual(validateEnginePriority(['camofox', 'plain', 'bogus', 'camofox', 'firecrawl']), ['camofox', 'plain', 'firecrawl']);
  assert.equal(validateEnginePriority([]), null);
  assert.equal(validateEnginePriority('plain'), null);
  assert.equal(validateEnginePriority(['bogus']), null);
  assert.equal(validateEnginePriority(undefined), null);
  assert.equal(validateEnginePriority([42]), null);
});

test('resolveEnginePriority: default config is plain-first with configured fallbacks', () => {
  assert.deepEqual(resolveEnginePriority(DEFAULT_CONFIG, {}), ['plain', 'camofox', 'firecrawl']);
  assert.equal(primaryEngine(DEFAULT_CONFIG), 'plain');
});

test('resolveEnginePriority: per-site extract.enginePriority wins over the global list', () => {
  const siteCfg = { extract: { enginePriority: ['camofox', 'plain', 'bogus', 'camofox'] } };
  assert.deepEqual(resolveEnginePriority(DEFAULT_CONFIG, siteCfg), ['camofox', 'plain']);
});

test('resolveEnginePriority: empty per-site override inherits; non-array override is rejected', () => {
  assert.deepEqual(resolveEnginePriority(DEFAULT_CONFIG, { extract: { enginePriority: [] } }), ['plain', 'camofox', 'firecrawl']);
  assert.deepEqual(resolveEnginePriority(DEFAULT_CONFIG, { extract: { enginePriority: 'plain' } }), []);
  const scalar = resolveArticleEngines(DEFAULT_CONFIG, { extract: { enginePriority: 'synthetic-site-scalar' } });
  assert.deepEqual(scalar.engines, []);
  assert.match(scalar.error ?? '', /extract\.enginePriority/);
  assert.doesNotMatch(scalar.error ?? '', /synthetic-site-scalar/);
});

test('resolveArticleEngines: nonempty invalid explicit priorities fail without echoing values', () => {
  const secret = 'synthetic-secret-token';
  const cfg = structuredClone(DEFAULT_CONFIG) as AppConfig;
  cfg.defaults.engine = 'plain';
  cfg.defaults.engine_priority = [secret as EngineName];
  const global = resolveArticleEngines(cfg, {});
  assert.deepEqual(global.engines, []);
  assert.match(global.error ?? '', /defaults\.engine_priority/);
  assert.doesNotMatch(global.error ?? '', new RegExp(secret));
  assert.deepEqual(resolveEnginePriority(cfg, {}), []);

  const perSite = resolveArticleEngines(DEFAULT_CONFIG, { extract: { enginePriority: ['bogus'] } });
  assert.deepEqual(perSite.engines, []);
  assert.match(perSite.error ?? '', /extract\.enginePriority/);
  assert.doesNotMatch(perSite.error ?? '', /bogus/);

  const nested = resolveArticleEngines(DEFAULT_CONFIG, {
    extract: { enginePriority: [['firecrawl']] },
  });
  assert.deepEqual(nested.engines, []);
  assert.match(nested.error ?? '', /extract\.enginePriority/);

  const globalScalar = structuredClone(DEFAULT_CONFIG) as AppConfig;
  globalScalar.defaults.engine = 'plain';
  globalScalar.defaults.engine_priority = 'synthetic-global-scalar' as unknown as EngineName[];
  const scalar = resolveArticleEngines(globalScalar, {});
  assert.deepEqual(scalar.engines, []);
  assert.match(scalar.error ?? '', /defaults\.engine_priority/);
  assert.doesNotMatch(scalar.error ?? '', /synthetic-global-scalar/);

  const badSingle = structuredClone(DEFAULT_CONFIG) as AppConfig;
  badSingle.defaults.engine_priority = [];
  badSingle.defaults.engine = 'synthetic-single-secret' as EngineName;
  const single = resolveArticleEngines(badSingle, {});
  assert.deepEqual(single.engines, []);
  assert.match(single.error ?? '', /defaults\.engine/);
  assert.doesNotMatch(single.error ?? '', /synthetic-single-secret/);

  const emptyList = structuredClone(DEFAULT_CONFIG) as AppConfig;
  emptyList.defaults.engine_priority = [];
  emptyList.defaults.engine = 'plain';
  const fallback = resolveArticleEngines(emptyList, {});
  assert.deepEqual(fallback.engines, ['plain']);
  assert.equal(fallback.error, null);
});

test('resolveEnginePriority: no priority list configured → exact legacy single-engine behavior', () => {
  const cfg = structuredClone(DEFAULT_CONFIG) as AppConfig;
  cfg.defaults.engine_priority = [];
  cfg.defaults.engine = 'firecrawl';
  assert.deepEqual(resolveEnginePriority(cfg, {}), ['firecrawl']);
  assert.equal(primaryEngine(cfg), 'firecrawl');
});

test('filterConfiguredEngines: firecrawl is skipped without an API key, kept with one', () => {
  const cfg = structuredClone(DEFAULT_CONFIG) as AppConfig;
  assert.deepEqual(filterConfiguredEngines(['plain', 'camofox', 'firecrawl'], cfg), ['plain']);
  assert.deepEqual(filterConfiguredEngines(['camofox'], cfg), []);
  assert.deepEqual(filterConfiguredEngines(['camofox', 'firecrawl'], cfg), []);
  cfg.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  assert.deepEqual(filterConfiguredEngines(['camofox', 'firecrawl'], cfg), ['firecrawl']);
  cfg.backends.firecrawl.base_url = 'https://api.firecrawl.dev';
  cfg.backends.camofox.base_url = 'http://browser.test:9377';
  assert.deepEqual(filterConfiguredEngines(['plain', 'camofox', 'firecrawl'], cfg), ['plain', 'camofox']);
  cfg.backends.firecrawl.api_key = 'test-key';
  assert.deepEqual(filterConfiguredEngines(['plain', 'camofox', 'firecrawl'], cfg), ['plain', 'camofox', 'firecrawl']);
  cfg.backends.firecrawl.base_url = '';
  assert.deepEqual(filterConfiguredEngines(['plain', 'firecrawl'], cfg), ['plain']);
  cfg.backends.firecrawl.base_url = 'ftp://firecrawl.test';
  assert.deepEqual(filterConfiguredEngines(['firecrawl'], cfg), []);
  cfg.backends.firecrawl.base_url = ' https://api.firecrawl.dev ';
  assert.deepEqual(filterConfiguredEngines(['plain', 'firecrawl'], cfg), ['plain', 'firecrawl']);
  assert.deepEqual(filterConfiguredEngines([], cfg), []);
});

test('filterConfiguredEngines: an explicit priority with no eligible backend yields no engine', () => {
  const cfg = structuredClone(DEFAULT_CONFIG) as AppConfig;
  assert.deepEqual(filterConfiguredEngines(['firecrawl'], cfg), []);
  cfg.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  assert.deepEqual(filterConfiguredEngines(['firecrawl'], cfg), ['firecrawl']);
});

// ---------------------------------------------------------------------------
// persistArticle: quality-triggered cascade (fetch cascade part 2)
// ---------------------------------------------------------------------------

test('persistArticle advances through engines on a near-empty extraction and stores the first good body', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const refetched: string[] = [];
    const cand = { url: 'https://www.example.test/news/a1' };
    const cascade = {
      engines: ['plain', 'camofox', 'firecrawl'],
      startIndex: 0,
      refetch: async (engine: string) => {
        refetched.push(engine);
        if (engine === 'camofox') throw new Error('camofox down');
        return { url: cand.url, title: 'Better title', html: goodBody(cand.url) };
      },
    };
    const res = await persistArticle(
      db, config, 'example', 'news', cand,
      { url: cand.url, title: '', html: '<p>stub</p>' },
      backendsMock, noopLogger, cascade, 0,
    );
    // Failed refetch advances to the next engine; firecrawl's cleaned body wins.
    assert.deepEqual(refetched, ['camofox', 'firecrawl']);
    assert.equal(res.inserted, 1);
    assert.equal(res.bodyGood, true);
    const stored = (await import('../src/db.ts')).recentItems(db, 'example', null, 10);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].title, 'Better title');
  } finally {
    await removeTempDir(dir);
  }
});

const bridgeUrl = 'https://www.example.test/news/bridge';
const bridgeTitle = 'Council approves bridge repairs';
const incompleteBridge = readFileSync(join(FIXTURES, 'primary-story.html'), 'utf8');
const bridgeBody = 'Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.\n\nThe council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.';
const completeBridge = incompleteBridge.replace('<p>Details to follow.</p>', `<p>${bridgeBody.replace('\n\n', '</p><p>')}</p>`);

test('cleanHtml scopes a multi-story page to the identified lead, including nested siblings', () => {
  assert.equal(cleanHtml(incompleteBridge, bridgeUrl), null);
  const nested = completeBridge.replace('</article>\n  </main>\n  <article', '<article')
    .replace('</body>', '</article></main></body>');
  for (const html of [completeBridge, nested]) {
    const cleaned = cleanHtml(html, bridgeUrl);
    assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
    assert.doesNotMatch(cleaned?.content ?? '', /Orchard crews|pear harvest/);
  }
});

test('cleanHtml treats repeated lead headings in one article as one story', () => {
  const duplicateHeading = '<h1>Council approves bridge repairs</h1><h1>Council approves bridge repairs</h1>';
  const repeatedIncomplete = incompleteBridge.replace('<h1>Council approves bridge repairs</h1>', duplicateHeading);
  const repeatedComplete = completeBridge.replace('<h1>Council approves bridge repairs</h1>', duplicateHeading);
  assert.equal(cleanHtml(repeatedIncomplete, bridgeUrl), null);
  const cleaned = cleanHtml(repeatedComplete, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews|pear harvest/);
});

test('cleanHtml scopes a lead confirmed by the expected heading when page metadata has a suffix', () => {
  const withSuffix = completeBridge
    .replace('<title>Council approves bridge repairs</title>', '<title>Council approves bridge repairs | Example News</title>')
    .replace('<meta property="og:title" content="Council approves bridge repairs">', '<meta property="og:title" content="Council approves bridge repairs | Example News">')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '');
  const incomplete = withSuffix.replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, '<p>Details to follow.</p>');
  const expectedStory = { title: bridgeTitle };
  assert.equal(cleanHtml(incomplete, bridgeUrl, { expectedStory }), null);
  const cleaned = cleanHtml(withSuffix, bridgeUrl, { expectedStory });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews|pear harvest/);
});

test('cleanHtml scopes a URL-only page using its exact document title over a branded OG title', () => {
  const branded = completeBridge
    .replace('<meta property="og:title" content="Council approves bridge repairs">', '<meta property="og:title" content="Council approves bridge repairs | Example News">')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '');
  const incomplete = branded.replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, '<p>Details to follow.</p>');
  assert.equal(cleanHtml(incomplete, bridgeUrl), null);
  const cleaned = cleanHtml(branded, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews|pear harvest/);
});

test('cleanHtml accepts a canonical alias with an edited listing label', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
  </head><body><article><h1>${bridgeTitle}</h1>
    <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
    <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
  </article></body></html>`;
  const cleaned = cleanHtml(html, 'https://www.example.test/amp/bridge', {
    expectedStory: { title: 'Bridge vote' },
  });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml removes a nested sibling container even with an empty leading heading', () => {
  const nested = completeBridge
    .replace('</article>\n  </main>\n  <article', '<article')
    .replace('<h2>Orchard begins pear harvest</h2>', '<h2></h2><h2>Orchard begins pear harvest</h2>')
    .replace('</body>', '</article></main></body>');
  const incomplete = nested.replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, '<p>Details to follow.</p>');
  assert.equal(cleanHtml(incomplete, bridgeUrl), null);
  const cleaned = cleanHtml(nested, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('scoped metadata ignores sibling times and conflicting social fields', () => {
  const siblingDateAndSocial = completeBridge
    .replace('</head>', '<meta property="article:published_time" content="2026-08-01T01:00:00Z"><meta property="article:author" content="Orchard desk"><meta property="og:image" content="https://cdn.example.test/orchard.jpg"></head>')
    .replace('<meta property="og:title" content="Council approves bridge repairs">', '<meta property="og:title" content="Orchard begins pear harvest">')
    .replace('<p>The farm cooperative plans to sell the first shipment at Saturday\'s market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>', '<time datetime="2026-08-03">August 3, 2026</time><p>The farm cooperative plans to sell the first shipment at Saturday\'s market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>');
  const meta = extractMetadata(siblingDateAndSocial, bridgeUrl);
  assert.notEqual(meta.title, 'Orchard begins pear harvest');
  assert.equal(meta.publishedAt, undefined);
  assert.equal(meta.author, undefined);
  assert.equal(meta.image, undefined);
});

test('cleanHtml resolves a promoted sibling H1 with sibling OG metadata to the bridge lead', () => {
  const promoted = completeBridge
    .replace('<h2>Orchard begins pear harvest</h2>', '<h1>Orchard begins pear harvest</h1>')
    .replace('<meta property="og:title" content="Council approves bridge repairs">', '<meta property="og:title" content="Orchard begins pear harvest">');
  const incomplete = promoted.replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, '<p>Details to follow.</p>');
  assert.equal(cleanHtml(incomplete, bridgeUrl), null);
  const cleaned = cleanHtml(promoted, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml rejects an external lead H1 that cannot bind to an article in its region', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body>
    <main><h1>${bridgeTitle}</h1><div><p>Details to follow.</p></div></main>
    <article><h1>Orchard begins pear harvest</h1>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article>
    <article><h2>Market opens at noon</h2>
      <p>The Saturday market will open at noon with produce stalls and a new covered seating area for visitors.</p>
    </article>
  </body></html>`;
  assert.equal(cleanHtml(html, bridgeUrl), null);
});

test('cleanHtml rejects conflicting exact lead claims instead of falling back to unscoped extraction', () => {
  const conflicted = completeBridge.replace(
    '<script type="application/ld+json">{"@type":"NewsArticle","headline":"Council approves bridge repairs","url":"/news/bridge"}</script>',
    '<script type="application/ld+json">{"@type":"NewsArticle","headline":"Orchard begins pear harvest","url":"/news/bridge"}</script>',
  ).replace('<h2>Orchard begins pear harvest</h2>', '<h1>Orchard begins pear harvest</h1>');
  assert.equal(cleanHtml(conflicted, bridgeUrl), null);
});

test('cleanHtml scopes a bridge lead whose H1 sits just outside its article in main', () => {
  const html = (body: string) => `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body>
    <main><h1>${bridgeTitle}</h1><article><p>${body}</p></article></main>
    <article><h2>Orchard begins pear harvest</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article>
  </body></html>`;
  assert.equal(cleanHtml(html('Details to follow.'), bridgeUrl), null);
  const cleaned = cleanHtml(html(bridgeBody.replace('\n\n', '</p><p>')), bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml rejects a sibling OG or canonical identity from binding its structured body', () => {
  const siblingOg = incompleteBridge
    .replace('<link rel="canonical" href="/news/bridge">', '<link rel="canonical" href="/news/orchard">')
    .replace('<meta property="og:title" content="Council approves bridge repairs">',
      '<meta property="og:title" content="Orchard begins pear harvest"><meta property="og:url" content="/news/orchard">')
    .replace('</head>',
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: bridgeTitle,
        url: '/news/orchard',
        articleBody: bridgeBody,
      })}</script></head>`);
  assert.equal(cleanHtml(siblingOg, bridgeUrl), null);
  const meta = extractMetadata(siblingOg, bridgeUrl);
  assert.notEqual(meta.title, 'Orchard begins pear harvest');
  assert.equal(meta.canonical, undefined);
  assert.equal(meta.ogUrl, undefined);
});

test('scoped metadata excludes a sibling suffix title and outside-card dates', async () => {
  const siblingTitle = 'Council approves bridge repairs after legal challenge';
  const page = completeBridge
    .replace('<h2>Orchard begins pear harvest</h2>', `<h2>${siblingTitle}</h2>`)
    .replace('<meta property="og:title" content="Council approves bridge repairs">',
      `<meta property="og:title" content="${siblingTitle}"><meta property="og:url" content="/news/orchard">`)
    .replace('</main>', '</main><aside class="related-card"><time datetime="2026-09-09">September 9, 2026</time></aside>');
  const meta = extractMetadata(page, bridgeUrl);
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.publishedAt, undefined);
  assert.equal(meta.author, undefined);
  assert.equal(meta.image, undefined);

  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridgeUrl, hintTitle: siblingTitle },
      { url: bridgeUrl, title: siblingTitle, html: page },
      backendsMock, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    assert.equal(row.published_at, null);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml accepts a single story whose article starts with a section heading', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
  </head><body>
    <header><h1>${bridgeTitle}</h1></header>
    <article><h2>Work starts this spring</h2>
      <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
      <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
    </article>
  </body></html>`;
  const cleaned = cleanHtml(html, bridgeUrl, { expectedStory: { title: bridgeTitle } });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml preserves scoped briefs and photo captions on multi-story pages', () => {
  const brief = incompleteBridge.replace('Details to follow.', bridgeBody.split('\n')[0]);
  const photo = incompleteBridge.replace('<p>Details to follow.</p>', '<img src="/bridge.jpg"><p>The bridge at dawn.</p>');
  const cleanedBrief = cleanHtml(brief, bridgeUrl);
  const cleanedPhoto = cleanHtml(photo, bridgeUrl);
  assert.match(cleanedBrief?.text ?? '', /Engineers found corrosion/);
  assert.match(cleanedPhoto?.text ?? '', /The bridge at dawn/);
  assert.match(cleanedPhoto?.content ?? '', /src="https:\/\/www\.example\.test\/bridge\.jpg"/);
  assert.doesNotMatch(`${cleanedBrief?.content}${cleanedPhoto?.content}`, /Orchard crews/);
});

test('cleanHtml only recovers JSON-LD bodies associated with the identified lead', () => {
  const addBody = (headline: string, url: string) => incompleteBridge.replace('</head>',
    `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline, url, articleBody: bridgeBody })}</script></head>`);
  assert.equal(cleanHtml(addBody('Orchard begins pear harvest', '/news/orchard'), bridgeUrl), null);
  assert.equal(cleanHtml(addBody(bridgeTitle, '/news/orchard'), bridgeUrl), null);
  const unbound = incompleteBridge.replace('</head>',
    `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: bridgeTitle, articleBody: bridgeBody })}</script></head>`);
  assert.equal(cleanHtml(unbound, bridgeUrl), null);
  const matching = incompleteBridge.replace('"url":"/news/bridge"', `"url":"/news/bridge","articleBody":${JSON.stringify(bridgeBody)}`);
  assert.match(cleanHtml(matching, bridgeUrl)?.text ?? '', /Engineers found corrosion/);
  const withBodylessDuplicate = matching.replace('</head>',
    `<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: bridgeTitle, url: '/news/bridge' })}</script></head>`);
  assert.match(cleanHtml(withBodylessDuplicate, bridgeUrl)?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml rejects a structured body with conflicting article URLs', () => {
  const conflicted = incompleteBridge
    .replace('</head>', '<meta property="og:url" content="/news/orchard"></head>')
    .replace('</head>',
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: bridgeTitle,
        url: '/news/orchard',
        mainEntityOfPage: { '@id': '/news/bridge' },
        articleBody: bridgeBody,
      })}</script></head>`);
  assert.equal(cleanHtml(conflicted, bridgeUrl), null);
});

test('cleanHtml preserves the document base for scoped lead extraction', () => {
  const withBase = completeBridge
    .replace('<head>', '<head><base href="https://cdn.example.test/features/">')
    .replace('<h1>Council approves bridge repairs</h1>',
      '<h1>Council approves bridge repairs</h1><img src="bridge.jpg"><p><a href="related.html">related coverage</a></p>');
  const cleaned = cleanHtml(withBase, bridgeUrl);
  assert.match(cleaned?.content ?? '', /src="https:\/\/cdn\.example\.test\/features\/bridge\.jpg"/);
  assert.match(cleaned?.content ?? '', /href="https:\/\/cdn\.example\.test\/features\/related\.html"/);
});

test('cleanHtml does not treat an illustrated subscription wall as a photo caption', () => {
  const wall = incompleteBridge.replace('<p>Details to follow.</p>',
    '<img src="/promo.jpg"><p>Subscribe to continue reading.</p>');
  assert.equal(cleanHtml(wall, bridgeUrl), null);
});

test('metadata and body bind to the same identified lead on a multi-story snapshot', async () => {
  const orchardNode = {
    '@type': 'NewsArticle',
    headline: 'Orchard begins pear harvest',
    url: '/news/orchard',
    datePublished: '2026-08-01T01:00:00Z',
    author: { name: 'Orchard desk' },
    image: 'https://cdn.example.test/orchard.jpg',
  };
  const bridgeNode = {
    '@type': 'NewsArticle',
    headline: bridgeTitle,
    url: '/news/bridge',
    datePublished: '2026-08-02T02:00:00Z',
    author: { name: 'Bridge desk' },
    image: 'https://cdn.example.test/bridge.jpg',
  };
  const reverse = completeBridge.replace(
    '<script type="application/ld+json">{"@type":"NewsArticle","headline":"Council approves bridge repairs","url":"/news/bridge"}</script>',
    `<script type="application/ld+json">${JSON.stringify(orchardNode)}</script><script type="application/ld+json">${JSON.stringify(bridgeNode)}</script>`,
  );
  const meta = extractMetadata(reverse, bridgeUrl);
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.author, 'Bridge desk');
  assert.equal(meta.publishedAt, '2026-08-02T02:00:00Z');
  assert.equal(meta.image, 'https://cdn.example.test/bridge.jpg');

  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridgeUrl },
      { url: bridgeUrl, title: '', html: reverse },
      backendsMock, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    assert.match(readFileSync(row.content_path, 'utf8'), /Engineers found corrosion/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('scoped metadata rejects unbound non-article JSON-LD nodes', async () => {
  const webpageOnly = completeBridge.replace(
    /<script type="application\/ld\+json">[\s\S]*?<\/script>/,
    `<script type="application/ld+json">${JSON.stringify({
      '@type': 'WebPage',
      name: 'Orchard begins pear harvest | Example News',
      datePublished: '2026-08-01T01:00:00Z',
      author: { name: 'Orchard desk' },
      image: 'https://cdn.example.test/orchard.jpg',
    })}</script>`,
  );
  const meta = extractMetadata(webpageOnly, bridgeUrl);
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.publishedAt, undefined);
  assert.equal(meta.author, undefined);
  assert.equal(meta.image, undefined);
});

test('scoped metadata preserves independent OG fields when Twitter describes a sibling', () => {
  const mixedSocial = completeBridge.replace('</head>',
    '<meta property="article:published_time" content="2026-08-02T02:00:00Z">' +
    '<meta property="article:author" content="Bridge desk">' +
    '<meta property="og:image" content="https://cdn.example.test/bridge.jpg">' +
    '<meta name="twitter:title" content="Orchard begins pear harvest"></head>');
  const meta = extractMetadata(mixedSocial, bridgeUrl);
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.publishedAt, '2026-08-02T02:00:00Z');
  assert.equal(meta.author, 'Bridge desk');
  assert.equal(meta.image, 'https://cdn.example.test/bridge.jpg');
});

test('metadata ignores JSON-LD belonging to an unrelated sibling story', async () => {
  const orchardNode = {
    '@type': 'NewsArticle',
    headline: 'Orchard begins pear harvest',
    url: '/news/orchard',
    datePublished: '2026-08-01T01:00:00Z',
    author: { name: 'Orchard desk' },
    image: 'https://cdn.example.test/orchard.jpg',
  };
  const siblingMetadata = completeBridge.replace(
    '<script type="application/ld+json">{"@type":"NewsArticle","headline":"Council approves bridge repairs","url":"/news/bridge"}</script>',
    `<script type="application/ld+json">${JSON.stringify(orchardNode)}</script>`,
  );
  const meta = extractMetadata(siblingMetadata, bridgeUrl);
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.author, undefined);
  assert.equal(meta.publishedAt, undefined);
  assert.equal(meta.image, undefined);

  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridgeUrl },
      { url: bridgeUrl, title: '', html: siblingMetadata },
      backendsMock, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    assert.doesNotMatch(row.title, /Orchard/);
    assert.equal(row.published_at, null);
    assert.match(readFileSync(row.content_path, 'utf8'), /Engineers found corrosion/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

const orchardOnly = `<!doctype html><html><head><title>Orchard begins pear harvest</title>
<link rel="canonical" href="/news/orchard"><meta property="og:title" content="Orchard begins pear harvest">
<script type="application/ld+json">{"@type":"NewsArticle","headline":"Orchard begins pear harvest","url":"/news/orchard"}</script>
</head><body><article><h1>Orchard begins pear harvest</h1>
<p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
<p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
<p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
</article></body></html>`;

for (const scenario of ['single engine', 'exhausted', 'failed refetch', 'recovered', 'sibling only'] as const) {
  test(`persistArticle rejects a sibling body: ${scenario}`, async () => {
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    try {
      seedSite(db);
      const cand = { url: bridgeUrl };
      const article = { ...cand, title: bridgeTitle, html: incompleteBridge };
      const calls: string[] = [];
      const cascade = scenario === 'single engine' ? undefined : {
        engines: ['plain', 'camofox'],
        startIndex: 0,
        refetch: async (engine: string) => {
          calls.push(engine);
          if (scenario === 'failed refetch') throw new Error('offline fixture');
          return { ...article, html: scenario === 'recovered' ? completeBridge : scenario === 'sibling only' ? orchardOnly : incompleteBridge };
        },
      };
      const before = readdirSync(dir, { recursive: true }).sort();
      const persist = persistArticle(db, config, 'example', 'news', cand, article, backendsMock, noopLogger, cascade, 0);
      const { recentItems } = await import('../src/db.ts');
      if (scenario === 'recovered') {
        assert.equal((await persist).inserted, 1);
        const [row] = recentItems(db, 'example', null, 10);
        assert.equal(row.title, bridgeTitle);
        const body = readFileSync(row.content_path, 'utf8');
        assert.match(body, /Engineers found corrosion/);
        assert.doesNotMatch(body, /Orchard crews/);
      } else {
        await assert.rejects(persist, /could not extract article content/);
        assert.equal(recentItems(db, 'example', null, 10).length, 0);
        assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before);
      }
      assert.deepEqual(calls, cascade ? ['camofox'] : []);
    } finally {
      db.close();
      await removeTempDir(dir);
    }
  });
}

test('persistArticle advances past a sibling-only retry to a later valid lead attempt', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cand = { url: bridgeUrl };
    const calls: string[] = [];
    const cascade = {
      engines: ['plain', 'camofox', 'firecrawl'],
      startIndex: 0,
      refetch: async (engine: string) => {
        calls.push(engine);
        return { url: bridgeUrl, title: bridgeTitle, html: engine === 'camofox' ? orchardOnly : completeBridge };
      },
    };
    const res = await persistArticle(
      db, config, 'example', 'news', cand,
      { ...cand, title: bridgeTitle, html: incompleteBridge },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    assert.deepEqual(calls, ['camofox', 'firecrawl']);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    const body = readFileSync(row.content_path, 'utf8');
    assert.match(body, /Engineers found corrosion/);
    assert.doesNotMatch(body, /Orchard crews/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('persistArticle retains proven lead evidence across URL-only cascade retries', async () => {
  const bridgeHeadOrchardBody = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
  </head><body><article><h1>Orchard begins pear harvest</h1>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article></body></html>`;
  for (const recovered of [false, true]) {
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    try {
      seedSite(db);
      const cand = { url: bridgeUrl };
      const calls: string[] = [];
      const cascade = {
        engines: recovered ? ['plain', 'camofox', 'firecrawl'] : ['plain', 'camofox'],
        startIndex: 0,
        refetch: async (engine: string) => {
          calls.push(engine);
          if (engine === 'camofox') {
            return { url: bridgeUrl, title: '', html: bridgeHeadOrchardBody };
          }
          return { url: bridgeUrl, title: '', html: completeBridge };
        },
      };
      const persist = persistArticle(
        db, config, 'example', 'news', cand,
        { url: bridgeUrl, title: '', html: incompleteBridge },
        backendsMock, noopLogger, cascade, 0,
      );
      const { recentItems } = await import('../src/db.ts');
      if (recovered) {
        const res = await persist;
        assert.equal(res.inserted, 1);
        const [row] = recentItems(db, 'example', null, 10);
        assert.equal(row.title, bridgeTitle);
        const body = readFileSync(row.content_path, 'utf8');
        assert.match(body, /Engineers found corrosion/);
        assert.doesNotMatch(body, /Orchard crews/);
      } else {
        await assert.rejects(persist, /could not extract article content/);
        assert.equal(recentItems(db, 'example', null, 10).length, 0);
      }
      assert.deepEqual(calls, recovered ? ['camofox', 'firecrawl'] : ['camofox']);
    } finally {
      db.close();
      await removeTempDir(dir);
    }
  }
});

test('persistArticle rejects a known sibling retry even when its title contains the lead title', async () => {
  const siblingTitle = 'Council approves bridge repairs after legal challenge';
  const firstPage = incompleteBridge.replace('<h2>Orchard begins pear harvest</h2>', `<h2>${siblingTitle}</h2>`);
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge"><meta property="og:title" content="${bridgeTitle}">
  </head><body><article><h1>${siblingTitle}</h1>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article></body></html>`;
  for (const kicker of [false, true]) {
    const page = kicker ? retryPage.replace('<h1>', '<h1>Kicker</h1><h1>') : retryPage;
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    try {
      seedSite(db);
      const cand = { url: bridgeUrl };
      const cascade = {
        engines: ['plain', 'camofox'],
        startIndex: 0,
        refetch: async () => ({ url: bridgeUrl, title: '', html: page }),
      };
      await assert.rejects(
        persistArticle(
          db, config, 'example', 'news', cand,
          { url: bridgeUrl, title: '', html: firstPage },
          backendsMock, noopLogger, cascade, 0,
        ),
        /could not extract article content/,
      );
      const { recentItems } = await import('../src/db.ts');
      assert.equal(recentItems(db, 'example', null, 10).length, 0);
    } finally {
      db.close();
      await removeTempDir(dir);
    }
  }
});

test('persistArticle rejects a known sibling retry whose headline sits outside its article', async () => {
  const firstPage = incompleteBridge;
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge"><meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body><main><h1>Orchard begins pear harvest</h1>
    <article><p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article></main></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const candidate = { url: bridgeUrl };
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
    };
    await assert.rejects(
      persistArticle(
        db, config, 'example', 'news', candidate,
        { url: bridgeUrl, title: '', html: firstPage },
        backendsMock, noopLogger, cascade, 0,
      ),
      /could not extract article content/,
    );
    const { recentItems } = await import('../src/db.ts');
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('persistArticle accepts a complete bridge retry with a Background section after sibling evidence', async () => {
  const firstPage = incompleteBridge.replace('<h2>Orchard begins pear harvest</h2>',
    '<h2>Orchard begins pear harvest</h2><h2>Background</h2>');
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge"><meta property="og:title" content="${bridgeTitle}">
  </head><body><article><h1>${bridgeTitle}</h1><h2>Background</h2>
    <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
    <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
  </article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const candidate = { url: bridgeUrl };
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: bridgeTitle, html: retryPage }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', candidate,
      { url: bridgeUrl, title: bridgeTitle, html: firstPage },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.match(readFileSync(row.content_path, 'utf8'), /Engineers found corrosion/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('scoped metadata survives prior nested-sibling evidence on a valid recovery', async () => {
  const nested = completeBridge
    .replace('</article>\n  </main>\n  <article', '<article')
    .replace('</body>', '</article></main></body>')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/,
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: bridgeTitle,
        url: '/news/bridge',
        datePublished: '2026-08-02T02:00:00Z',
        author: { name: 'Bridge desk' },
      })}</script>`);
  const meta = extractMetadata(nested, bridgeUrl, {
    expectedStory: { title: bridgeTitle, siblings: ['orchard begins pear harvest'] },
  });
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.publishedAt, '2026-08-02T02:00:00Z');
  assert.equal(meta.author, 'Bridge desk');
});

test('persistArticle does not veto a genuine bridge retry after an ambiguous conflict page', async () => {
  const conflicted = completeBridge
    .replace(
      '<title>Council approves bridge repairs</title>',
      '<title>Orchard begins pear harvest</title>',
    )
    .replace(
      '<script type="application/ld+json">{"@type":"NewsArticle","headline":"Council approves bridge repairs","url":"/news/bridge"}</script>',
      '<script type="application/ld+json">{"@type":"NewsArticle","headline":"Orchard begins pear harvest","url":"/news/bridge"}</script>',
    )
    .replace('<h2>Orchard begins pear harvest</h2>', '<h1>Orchard begins pear harvest</h1>');
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const candidate = { url: bridgeUrl, hintTitle: bridgeTitle };
    const calls: string[] = [];
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async (engine: string) => {
        calls.push(engine);
        return { url: bridgeUrl, title: bridgeTitle, html: completeBridge };
      },
    };
    const res = await persistArticle(
      db, config, 'example', 'news', candidate,
      { url: bridgeUrl, title: bridgeTitle, html: conflicted },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    assert.deepEqual(calls, ['camofox']);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    const body = readFileSync(row.content_path, 'utf8');
    assert.match(body, /Engineers found corrosion/);
    assert.doesNotMatch(body, /Orchard crews/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml prefers requested-URL Bridge binding over branded canonical Orchard alias', async () => {
  const build = (body: string) => completeBridge
    .replace('<title>Council approves bridge repairs</title>', '<title>Council approves bridge repairs | Example News</title>')
    .replace('<link rel="canonical" href="/news/bridge">', '<link rel="canonical" href="/news/orchard">')
    .replace('<meta property="og:title" content="Council approves bridge repairs">', '<meta property="og:title" content="Orchard begins pear harvest">')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/,
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: bridgeTitle,
        url: '/news/bridge',
        datePublished: '2026-08-02T02:00:00Z',
      })}</script><script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: 'Orchard begins pear harvest',
        url: '/news/orchard',
        articleBody: bridgeBody,
      })}</script>`)
    .replace('<p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p><p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>',
      `<p>${body}</p>`);
  const incomplete = build('Details to follow.');
  const complete = build(bridgeBody.replace('\n\n', '</p><p>'));
  const expectedStory = { title: `${bridgeTitle} | Example News` };
  assert.equal(cleanHtml(incomplete, bridgeUrl, { expectedStory }), null);
  const cleaned = cleanHtml(complete, bridgeUrl, { expectedStory });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
  const meta = extractMetadata(complete, bridgeUrl, { expectedStory });
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.canonical, undefined);
  assert.equal(meta.ogUrl, undefined);
});

test('cleanHtml matches any owned heading in the lead article, not only the first', () => {
  const html = (body: string) => completeBridge
    .replace('<h1>Council approves bridge repairs</h1>',
      '<h1>Local news</h1><h2>Council approves bridge repairs</h2>')
    .replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, `<p>${body}</p>`);
  assert.equal(cleanHtml(html('Details to follow.'), bridgeUrl), null);
  const cleaned = cleanHtml(html(bridgeBody.replace('\n\n', '</p><p>')), bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml keeps a single story with external lead H1 inside main', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
  </head><body><main>
    <header><h1>${bridgeTitle}</h1></header>
    <article><h2>Work starts this spring</h2>
      <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
      <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
    </article>
  </main></body></html>`;
  const cleaned = cleanHtml(html, bridgeUrl, { expectedStory: { title: bridgeTitle } });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml scopes a bridge lead whose highlight heading is an H2', () => {
  const html = (body: string) => `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body>
    <article><h2>${bridgeTitle}</h2><p>${body}</p></article>
    <article><h2>Orchard begins pear harvest</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article>
  </body></html>`;
  assert.equal(cleanHtml(html('Details to follow.'), bridgeUrl), null);
  const cleaned = cleanHtml(html(bridgeBody.replace('\n\n', '</p><p>')), bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml rejects an external bridge H1 with a single separately headed orchard article', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body>
    <main><h1>${bridgeTitle}</h1><div><p>Details to follow.</p></div></main>
    <article><h2>Orchard begins pear harvest</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article>
  </body></html>`;
  assert.equal(cleanHtml(html, bridgeUrl), null);
});

test('cleanHtml ignores a duplicate unowned copy of the resolved lead heading', () => {
  const duplicated = completeBridge.replace('<body>',
    `<body><header><h1>${bridgeTitle}</h1></header>`);
  const cleaned = cleanHtml(duplicated, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml rejects a stale sibling listing hint paired with sibling canonical identity', () => {
  const stale = incompleteBridge
    .replace('<meta property="og:title" content="Council approves bridge repairs">',
      '<meta property="og:title" content="Orchard begins pear harvest"><meta property="og:url" content="/news/orchard">')
    .replace('<link rel="canonical" href="/news/bridge">', '<link rel="canonical" href="/news/orchard">')
    .replace('</head>',
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: bridgeTitle,
        url: '/news/orchard',
        articleBody: bridgeBody,
      })}</script></head>`);
  assert.equal(cleanHtml(stale, bridgeUrl, {
    expectedStory: { title: 'Orchard begins pear harvest' },
  }), null);
  const complete = stale.replace('<p>Details to follow.</p>',
    `<p>${bridgeBody.replace('\n\n', '</p><p>')}</p>`);
  const recovered = cleanHtml(complete, bridgeUrl, {
    expectedStory: { title: 'Orchard begins pear harvest' },
  });
  assert.match(recovered?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(recovered?.text ?? '', /Orchard crews/);
});

test('cleanHtml does not let Twitter nominate a competing lead', () => {
  const twitter = completeBridge
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${bridgeTitle} | Example News</title>`)
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '')
    .replace('</head>', `<meta name="twitter:title" content="Orchard begins pear harvest"></head>`)
    .replace('<h2>Orchard begins pear harvest</h2>', '<h1>Orchard begins pear harvest</h1>');
  const cleaned = cleanHtml(twitter, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('persistArticle rejects a known sibling retry declared only in head metadata', async () => {
  const retryPage = `<!doctype html><html><head><title>Orchard begins pear harvest</title>
    <link rel="canonical" href="/news/orchard">
    <meta property="og:title" content="Orchard begins pear harvest">
  </head><body><article>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const candidate = { url: bridgeUrl };
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
    };
    await assert.rejects(
      persistArticle(
        db, config, 'example', 'news', candidate,
        { url: bridgeUrl, title: '', html: incompleteBridge },
        backendsMock, noopLogger, cascade, 0,
      ),
      /could not extract article content/,
    );
    const { recentItems } = await import('../src/db.ts');
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('persistArticle rejects a known sibling retry supplied only through JSON-LD', async () => {
  for (const withHeadline of [true, false]) {
    const node: Record<string, unknown> = {
      '@type': 'NewsArticle',
      url: '/news/orchard',
      articleBody: orchardOnly.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
    };
    if (withHeadline) node['headline'] = 'Orchard begins pear harvest';
    const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
      <link rel="canonical" href="/news/bridge">
      <meta property="og:title" content="${bridgeTitle}">
      <script type="application/ld+json">${JSON.stringify(node)}</script>
    </head><body><p>Details to follow.</p></body></html>`;
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    try {
      seedSite(db);
      const candidate = { url: bridgeUrl };
      const cascade = {
        engines: ['plain', 'camofox'],
        startIndex: 0,
        refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
      };
      await assert.rejects(
        persistArticle(
          db, config, 'example', 'news', candidate,
          { url: bridgeUrl, title: '', html: incompleteBridge },
          backendsMock, noopLogger, cascade, 0,
        ),
        /could not extract article content/,
      );
      const { recentItems } = await import('../src/db.ts');
      assert.equal(recentItems(db, 'example', null, 10).length, 0);
    } finally {
      db.close();
      await removeTempDir(dir);
    }
  }
});

test('persistArticle keeps resolved bridge metadata despite a sibling Twitter title', async () => {
  const branded = (body: string) => completeBridge
    .replace('<title>Council approves bridge repairs</title>', '<title>Council approves bridge repairs | Example News</title>')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/,
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: bridgeTitle,
        url: '/news/bridge',
        datePublished: '2026-08-02T02:00:00Z',
        image: 'https://cdn.example.test/bridge.jpg',
      })}</script>`)
    .replace('</head>', '<meta name="twitter:title" content="Orchard begins pear harvest"></head>')
    .replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, `<p>${body}</p>`);
  const first = branded('Details to follow.');
  const complete = branded(bridgeBody.replace('\n\n', '</p><p>'));
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const candidate = { url: bridgeUrl };
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: complete }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', candidate,
      { url: bridgeUrl, title: '', html: first },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    assert.equal(row.published_at, Date.parse('2026-08-02T02:00:00Z'));
    const body = readFileSync(row.content_path, 'utf8');
    assert.match(body, /Engineers found corrosion/);
    assert.match(body, /https:\/\/cdn\.example\.test\/bridge\.jpg/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('persistArticle accepts a complete lead beside incidental sibling JSON-LD and aside content', async () => {
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: 'Orchard begins pear harvest',
      url: '/news/orchard',
      articleBody: bridgeBody,
    })}</script>
  </head><body><article><h1>${bridgeTitle}</h1>
    <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
    <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
  </article><aside><h2>Orchard begins pear harvest</h2><p>Related card.</p></aside></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const candidate = { url: bridgeUrl };
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', candidate,
      { url: bridgeUrl, title: '', html: incompleteBridge },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    const body = readFileSync(row.content_path, 'utf8');
    assert.match(body, /Engineers found corrosion/);
    assert.doesNotMatch(body, /Orchard crews/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml rejects a Bridge H1 claiming a differently headed sole-region article in a multi-story page', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body>
    <main><h1>${bridgeTitle}</h1><div><p>Details to follow.</p></div>
      <article><h2>Orchard begins pear harvest</h2>
        <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
        <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
        <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
      </article>
    </main>
    <article><h2>Market opens at noon</h2>
      <p>The Saturday market will open at noon with produce stalls and a new covered seating area for visitors.</p>
    </article>
  </body></html>`;
  assert.equal(cleanHtml(html, bridgeUrl), null);
});

test('cleanHtml resolves local-news H1 / Bridge H2 lead before classifying sibling OG', () => {
  const html = completeBridge
    .replace('<h1>Council approves bridge repairs</h1>', '<h1>Local news</h1><h2>Council approves bridge repairs</h2>')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/,
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'NewsArticle',
        headline: bridgeTitle,
        url: '/news/bridge',
      })}</script>`)
    .replace('<link rel="canonical" href="/news/bridge">', '<link rel="canonical" href="/news/orchard">')
    .replace('<meta property="og:title" content="Council approves bridge repairs">',
      '<meta property="og:title" content="Orchard begins pear harvest"><meta property="og:url" content="/news/orchard">');
  const cleaned = cleanHtml(html, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
  const meta = extractMetadata(html, bridgeUrl);
  assert.notEqual(meta.title, 'Orchard begins pear harvest');
  assert.equal(meta.canonical, undefined);
});

test('cleanHtml uses only the first effective OG title for lead nomination', () => {
  const duplicateOg = completeBridge.replace(
    '<meta property="og:title" content="Council approves bridge repairs">',
    '<meta property="og:title" content="Council approves bridge repairs"><meta property="og:title" content="Orchard begins pear harvest">',
  );
  const cleaned = cleanHtml(duplicateOg, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('persistArticle rejects a split header/body known-sibling retry masked by a section heading', async () => {
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge"><meta property="og:title" content="${bridgeTitle}">
  </head><body><header><h1>Orchard begins pear harvest</h1></header>
    <main><article><h2>Harvest schedule</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article></main></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
    };
    await assert.rejects(
      persistArticle(
        db, config, 'example', 'news', { url: bridgeUrl },
        { url: bridgeUrl, title: '', html: incompleteBridge },
        backendsMock, noopLogger, cascade, 0,
      ),
      /could not extract article content/,
    );
    const { recentItems } = await import('../src/db.ts');
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('persistArticle ignores known-sibling social metadata on a single-story retry', async () => {
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <meta name="twitter:title" content="Orchard begins pear harvest">
    <meta name="twitter:creator" content="Orchard Desk">
    <meta name="twitter:image" content="https://cdn.example.test/orchard.jpg">
  </head><body><article><h1>${bridgeTitle}</h1>
    <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
    <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
  </article></body></html>`;
  const meta = extractMetadata(retryPage, bridgeUrl, {
    expectedStory: { title: bridgeTitle, siblings: ['orchard begins pear harvest'] },
  });
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.author, undefined);
  assert.equal(meta.image, undefined);
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: bridgeTitle, html: retryPage }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridgeUrl, hintTitle: bridgeTitle },
      { url: bridgeUrl, title: bridgeTitle, html: incompleteBridge },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    const body = readFileSync(row.content_path, 'utf8');
    assert.match(body, /Engineers found corrosion/);
    assert.doesNotMatch(body, /orchard\.jpg|Orchard crews/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml treats section role=article as a story container sibling', () => {
  const semantic = completeBridge.replace(
    /<article class="article-content">\n    <h2>Orchard begins pear harvest<\/h2>([\s\S]*?)<\/article>/,
    '<section role="article">\n    <h2>Orchard begins pear harvest</h2>$1</section>',
  );
  const incomplete = semantic.replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, '<p>Details to follow.</p>');
  assert.equal(cleanHtml(incomplete, bridgeUrl), null);
  const cleaned = cleanHtml(semantic, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml keeps a complete external-header lead with an unrelated sibling article', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
  </head><body><main>
    <header><h1>${bridgeTitle}</h1></header>
    <article><h2>Work starts this spring</h2>
      <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
      <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
    </article>
  </main>
  <article><h2>Orchard begins pear harvest</h2>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article>
  </body></html>`;
  const cleaned = cleanHtml(html, bridgeUrl, { expectedStory: { title: bridgeTitle } });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml rejects an external body header with a stub main and orchard outside main', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
  </head><body>
    <header><h1>${bridgeTitle}</h1></header>
    <main><div><p>Details to follow.</p></div></main>
    <article><h2>Orchard begins pear harvest</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article>
  </body></html>`;
  assert.equal(cleanHtml(html, bridgeUrl), null);
});

test('persistArticle rejects a known sibling retry even after a kicker heading', async () => {
  const firstPage = incompleteBridge.replace('<h2>Orchard begins pear harvest</h2>',
    '<h1>Local news</h1><h2>Orchard begins pear harvest</h2>');
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge"><meta property="og:title" content="${bridgeTitle}">
  </head><body><article><h1>Orchard begins pear harvest</h1>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
    };
    await assert.rejects(
      persistArticle(
        db, config, 'example', 'news', { url: bridgeUrl },
        { url: bridgeUrl, title: '', html: firstPage },
        backendsMock, noopLogger, cascade, 0,
      ),
      /could not extract article content/,
    );
    const { recentItems } = await import('../src/db.ts');
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml accepts canonical-bound Bridge JSON-LD recovery on an amp retry', () => {
  const page = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: bridgeTitle,
      url: '/news/bridge',
      articleBody: bridgeBody,
    })}</script>
  </head><body><article><p>Details to follow.</p></article></body></html>`;
  const cleaned = cleanHtml(page, 'https://www.example.test/amp/bridge', {
    expectedStory: { title: bridgeTitle, siblings: ['orchard begins pear harvest'] },
  });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('single-story retry metadata drops a conflicting sibling JSON-LD node by URL binding', () => {
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: 'Orchard begins pear harvest | Example News',
      url: '/news/orchard',
      datePublished: '2026-08-01T01:00:00Z',
      author: { name: 'Orchard desk' },
      image: 'https://cdn.example.test/orchard.jpg',
    })}</script>
  </head><body><article><h1>${bridgeTitle}</h1>
    <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
    <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
  </article></body></html>`;
  const meta = extractMetadata(retryPage, bridgeUrl, {
    expectedStory: { title: bridgeTitle, siblings: ['orchard begins pear harvest'] },
  });
  assert.equal(meta.title, bridgeTitle);
  assert.equal(meta.publishedAt, undefined);
  assert.equal(meta.author, undefined);
  assert.equal(meta.image, undefined);
  const cleaned = cleanHtml(retryPage, bridgeUrl, {
    expectedStory: { title: bridgeTitle, siblings: ['orchard begins pear harvest'] },
  });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml rejects a header lead across a stub before a separately headed sibling', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body>
    <main><header><h1>${bridgeTitle}</h1></header><div><p>Details to follow.</p></div>
      <article><h2>Orchard begins pear harvest</h2>
        <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
        <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
        <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
      </article>
    </main>
    <article><h2>Market opens at noon</h2>
      <p>The Saturday market will open at noon with produce stalls and a new covered seating area for visitors.</p>
    </article>
  </body></html>`;
  assert.equal(cleanHtml(html, bridgeUrl), null);
});

test('persistArticle rejects a retry with a kicker above the retained sibling headline', async () => {
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge"><meta property="og:title" content="${bridgeTitle}">
  </head><body><article><h1>Local news</h1><h2>Orchard begins pear harvest</h2>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
    };
    await assert.rejects(
      persistArticle(
        db, config, 'example', 'news', { url: bridgeUrl },
        { url: bridgeUrl, title: '', html: incompleteBridge },
        backendsMock, noopLogger, cascade, 0,
      ),
      /could not extract article content/,
    );
    const { recentItems } = await import('../src/db.ts');
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml rejects a retained sibling canonical alias carrying orchard prose', () => {
  const html = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/orchard">
    <meta property="og:title" content="Orchard begins pear harvest">
    <meta property="og:url" content="/news/orchard">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: 'Orchard begins pear harvest | Example News',
      url: '/news/orchard',
      articleBody: bridgeBody,
    })}</script>
  </head><body><article><h1>${bridgeTitle}</h1><p>Details to follow.</p></article></body></html>`;
  assert.equal(cleanHtml(html, bridgeUrl, {
    expectedStory: { title: bridgeTitle, siblings: ['orchard begins pear harvest'] },
  }), null);
});

test('persistArticle rejects a stored-title Bridge candidate whose page corroborates Orchard', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    await assert.rejects(
      persistArticle(
        db, config, 'example', 'news', { url: bridgeUrl, hintTitle: bridgeTitle },
        { url: bridgeUrl, title: bridgeTitle, html: orchardOnly },
        backendsMock, noopLogger,
      ),
      /could not extract article content/,
    );
    const { recentItems } = await import('../src/db.ts');
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('ordinary JSON-LD recovery still uses the body behind a short illustrated stub', () => {
  const html = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: bridgeTitle,
      articleBody: bridgeBody,
    })}</script>
  </head><body><div><img src="/logo.jpg"><p>Details to follow.</p></div></body></html>`;
  const cleaned = cleanHtml(html, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml rejects a shared-main header lead across a stub without an outside sibling', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body><main>
    <header><h1>${bridgeTitle}</h1></header><div><p>Details to follow.</p></div>
    <article><h2>Orchard begins pear harvest</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
    </article>
  </main></body></html>`;
  assert.equal(cleanHtml(html, bridgeUrl), null);
});

test('cleanHtml keeps a complete header lead with a byline before a section-headed article', () => {
  const html = `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
  </head><body><main>
    <header><h1>${bridgeTitle}</h1></header>
    <p class="byline">By Alex Reporter</p>
    <article><h2>Work starts this spring</h2>
      <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
      <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
    </article>
  </main>
  <article><h2>Orchard begins pear harvest</h2>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article>
  </body></html>`;
  const cleaned = cleanHtml(html, bridgeUrl, { expectedStory: { title: bridgeTitle } });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('persistArticle rejects unheaded Orchard body declared by head metadata after sibling evidence', async () => {
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/orchard">
    <meta property="og:title" content="Orchard begins pear harvest">
    <meta property="og:url" content="/news/orchard">
  </head><body><article>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: '', html: retryPage }),
    };
    await assert.rejects(
      persistArticle(
        db, config, 'example', 'news', { url: bridgeUrl },
        { url: bridgeUrl, title: '', html: incompleteBridge },
        backendsMock, noopLogger, cascade, 0,
      ),
      /could not extract article content/,
    );
    const { recentItems } = await import('../src/db.ts');
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('persistArticle accepts a complete bridge retry sharing a kicker with the recorded sibling', async () => {
  const firstPage = incompleteBridge.replace('<h2>Orchard begins pear harvest</h2>',
    '<h1>Local news</h1><h2>Orchard begins pear harvest</h2>');
  const retryPage = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge"><meta property="og:title" content="${bridgeTitle}">
  </head><body><article><h1>Local news</h1><h2>${bridgeTitle}</h2>
    <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
    <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
  </article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridgeUrl, title: bridgeTitle, html: retryPage }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridgeUrl, hintTitle: bridgeTitle },
      { url: bridgeUrl, title: bridgeTitle, html: firstPage },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.match(readFileSync(row.content_path, 'utf8'), /Engineers found corrosion/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml accepts a short URL alias explicitly bound by its structured article', async () => {
  const html = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge-repairs">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: bridgeTitle,
      url: '/r/912',
    })}</script>
  </head><body><article><h1>${bridgeTitle}</h1>
    <p>Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.</p>
    <p>The council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.</p>
  </article></body></html>`;
  const cleaned = cleanHtml(html, 'https://www.example.test/r/912', {
    expectedStory: { title: 'Bridge vote' },
  });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml rejects a query-distinct sibling story corroborated by structured metadata', () => {
  const html = `<!doctype html><html><head><title>Orchard begins pear harvest</title>
    <link rel="canonical" href="/article?id=2">
    <meta property="og:title" content="Orchard begins pear harvest">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: 'Orchard begins pear harvest',
      url: '/article?id=2',
    })}</script>
  </head><body><article><h1>Orchard begins pear harvest</h1>
    <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
    <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
  </article></body></html>`;
  assert.equal(cleanHtml(html, 'https://www.example.test/article?id=1', {
    expectedStory: { title: bridgeTitle },
  }), null);
});

test('retry with retained sibling evidence still recovers a bound JSON-LD bridge body', () => {
  const html = `<!doctype html><html><head><title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: bridgeTitle,
      url: '/news/bridge',
      articleBody: bridgeBody,
    })}</script>
  </head><body><div><img src="/logo.jpg"><p>Details to follow.</p></div></body></html>`;
  const cleaned = cleanHtml(html, bridgeUrl, {
    expectedStory: { title: bridgeTitle, siblings: ['orchard begins pear harvest'] },
  });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
});

test('cleanHtml scopes a bridge lead away from a plain headed sibling section', () => {
  const section = completeBridge.replace(
    /<article class="article-content">\n    <h2>Orchard begins pear harvest<\/h2>([\s\S]*?)<\/article>/,
    '<section class="article-content">\n    <h2>Orchard begins pear harvest</h2>$1</section>',
  );
  const incomplete = section.replace(/<p>Engineers found corrosion[\s\S]*?<\/p><p>The council budgeted[\s\S]*?<\/p>/, '<p>Details to follow.</p>');
  assert.equal(cleanHtml(incomplete, bridgeUrl), null);
  const cleaned = cleanHtml(section, bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('cleanHtml and persistArticle keep a complete corroborated bridge lead despite a stale sibling listing label', async () => {
  const staleHint = 'Orchard begins pear harvest';
  const cleaned = cleanHtml(completeBridge, bridgeUrl, { expectedStory: { title: staleHint } });
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridgeUrl, hintTitle: staleHint },
      { url: bridgeUrl, title: staleHint, html: completeBridge },
      backendsMock, noopLogger,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.title, bridgeTitle);
    const body = readFileSync(row.content_path, 'utf8');
    assert.match(body, /Engineers found corrosion/);
    assert.doesNotMatch(body, /Orchard crews/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('persistArticle derives the winning date from scoped metadata, not a stale sibling derived date', async () => {
  const bridgeDate = '2026-08-02T02:00:00Z';
  const staleDate = '2026-08-01T01:00:00Z';
  const retryHtml = completeBridge
    .replace('<h1>Council approves bridge repairs</h1>',
      `<h1>Council approves bridge repairs</h1><time datetime="${bridgeDate}">August 2, 2026</time>`)
    .replace('<meta property="og:title" content="Council approves bridge repairs">',
      '<meta property="og:title" content="Orchard begins pear harvest"><meta property="article:published_time" content="2026-08-01T01:00:00Z">');
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({
        url: bridgeUrl,
        title: bridgeTitle,
        html: retryHtml,
        publishedAt: staleDate,
        publishedAtDerived: true,
      }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridgeUrl },
      { url: bridgeUrl, title: '', html: incompleteBridge },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const { recentItems } = await import('../src/db.ts');
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row.published_at, Date.parse(bridgeDate));
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('cleanHtml scopes nested bridge lead without deleting an independently headed orchard ancestor', () => {
  const build = (body: string) => `<!doctype html><html><head>
    <title>${bridgeTitle}</title>
    <link rel="canonical" href="/news/bridge">
    <meta property="og:title" content="${bridgeTitle}">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${bridgeTitle}","url":"/news/bridge"}</script>
  </head><body>
    <main><article class="article-content">
      <h2>Orchard begins pear harvest</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <article class="article-content"><h1>${bridgeTitle}</h1><p>${body}</p></article>
    </article></main>
  </body></html>`;
  assert.equal(cleanHtml(build('Details to follow.'), bridgeUrl), null);
  const cleaned = cleanHtml(build(bridgeBody.replace('\n\n', '</p><p>')), bridgeUrl);
  assert.match(cleaned?.text ?? '', /Engineers found corrosion/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('extractMetadata keeps listing-page social metadata when story guard sees a conflict', () => {
  const listing = `<!doctype html><html><head>
    <meta property="og:title" content="Metro News">
  </head><body>
    <header><h1>Metro News</h1></header>
    <main>
      <article><h2>First card headline</h2><p>First card summary with enough words for a card.</p></article>
      <article><h2>Second card headline</h2><p>Second card summary with enough words for a card.</p></article>
    </main>
  </body></html>`;
  const meta = extractMetadata(listing, 'https://www.example.test/');
  assert.equal(meta.title, 'Metro News');
});

test('persistArticle never cascades for a picture item (caption + image is legitimate content)', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const refetched: string[] = [];
    const cand = { url: 'https://www.example.test/news/a2' };
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async (engine: string) => {
        refetched.push(engine);
        return { url: cand.url, title: 'x', html: goodBody(cand.url) };
      },
    };
    const caption = '<img src="a.jpg"><p>short caption</p><p>Image</p><p>Credit REUTERS</p>';
    const res = await persistArticle(
      db, config, 'example', 'news', cand,
      { url: cand.url, title: '', html: caption },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.deepEqual(refetched, []); // no fallback-engine spend on a photo card
    assert.equal(res.inserted, 1);
    assert.equal(res.pictureItem, true);
  } finally {
    await removeTempDir(dir);
  }
});

test('persistArticle stores the last attempt when every engine yields a near-empty body', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const refetched: string[] = [];
    const cand = { url: 'https://www.example.test/news/a3' };
    const cascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async (engine: string) => {
        refetched.push(engine);
        return { url: cand.url, title: 'still stub', html: '<p>stub too</p>' };
      },
    };
    const res = await persistArticle(
      db, config, 'example', 'news', cand,
      { url: cand.url, title: '', html: '<p>stub</p>' },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.deepEqual(refetched, ['camofox']);
    assert.equal(res.inserted, 1);
    assert.equal(res.bodyGood, false); // stored, flagged weak — not lost
  } finally {
    await removeTempDir(dir);
  }
});

test('persistArticle advances to the next engine when cleaning fails (bot-gated page under cascade)', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const refetched: string[] = [];
    const cand = { url: 'https://www.example.test/news/a4' };
    const cascade = {
      engines: ['plain', 'firecrawl'],
      startIndex: 0,
      refetch: async (engine: string) => {
        refetched.push(engine);
        return {
          url: cand.url,
          title: 'Cleaned',
          html: goodBody(cand.url),
          cleaned: true,
          metadata: {},
        };
      },
    };
    const res = await persistArticle(
      db, config, 'example', 'news', cand,
      { url: cand.url, title: 'Reuters item', html: datadomeFixture() },
      backendsMock, noopLogger, cascade, 0,
    );
    assert.deepEqual(refetched, ['firecrawl']);
    assert.equal(res.inserted, 1);
    assert.equal(res.bodyGood, true);
  } finally {
    await removeTempDir(dir);
  }
});

test('persistArticle does not use the legacy Firecrawl fallback for a whitespace-only API key', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.backends.firecrawl.api_key = '   ';
  try {
    seedSite(db);
    let scrapeCalls = 0;
    const backends = {
      firecrawl: { async scrape() { scrapeCalls += 1; return { html: goodBody('https://www.example.test/news/a6'), metadata: {} }; } },
    } as unknown as Backends;
    const cand = { url: 'https://www.example.test/news/a6' };
    await assert.rejects(
      persistArticle(db, config, 'example', 'news', cand, { url: cand.url, title: 'Reuters item', html: datadomeFixture() }, backends, noopLogger),
      /readability could not extract article content/,
    );
    assert.equal(scrapeCalls, 0);
  } finally {
    await removeTempDir(dir);
  }
});

test('persistArticle without a cascade keeps exact legacy behavior (no refetch, weak body stored)', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cand = { url: 'https://www.example.test/news/a5' };
    const res = await persistArticle(
      db, config, 'example', 'news', cand,
      { url: cand.url, title: '', html: '<p>stub</p>' },
      backendsMock, noopLogger,
    );
    assert.equal(res.inserted, 1);
    assert.equal(res.bodyGood, false);
  } finally {
    await removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// End-to-end: runSiteScrape drives the cascade through a real scraper module
// ---------------------------------------------------------------------------

const FAKE_MODULE = 'sites/fm-cascade-fake.ts';
const FAKE_SOURCE = `import type {
  Article,
  Backends,
  DiscoveredItem,
  ScraperContext,
  SectionRef,
} from '../src/contract.ts';

export const site = 'cascadetest';
export const attempts: string[] = [];

export async function discover(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
): Promise<DiscoveredItem[]> {
  attempts.push('discover:' + ctx.engine);
  return [{ url: 'https://cascadetest.test/news/a1', hintTitle: 'A1' }];
}

export async function parse(
  ctx: ScraperContext,
  backends: Backends,
  item: DiscoveredItem,
): Promise<Article> {
  attempts.push('parse:' + ctx.engine);
  if (ctx.engine === 'plain') {
    // First parse returns a near-empty body → cascade must advance;
    // a second plain parse would only happen if the cascade looped back.
    if (attempts.filter((a) => a === 'parse:plain').length >= 2) {
      throw new Error('plain fetch https://cascadetest.test/news/a1 -> 403');
    }
    return { url: item.url, title: item.hintTitle || 'Untitled', html: '<p>stub</p>' };
  }
  return {
    url: item.url,
    title: 'Good title',
    html: '<html><head><title>Good title</title></head><body><article><p>' +
      'Real article body sentence. '.repeat(12) +
      '</p></article></body></html>',
  };
}

export default { site, discover, parse };
`;

test('runSiteScrape: plain-first cascade refetches a near-empty article through camofox', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.backends.camofox.base_url = 'http://browser.test:9377';
  // No firecrawl API key → cascade is [plain, camofox] end to end.
  await writeFile(FAKE_MODULE, FAKE_SOURCE, 'utf8');
  try {
    seedSite(db);
    // Point the site at the fake module (helpers' module_path is googlenews).
    db.prepare("UPDATE sites SET module_path='sites/fm-cascade-fake.ts' WHERE site='example'").run();

    const res = await runSiteScrape(db, config, 'example');
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 1);
    // Discovery stays on the legacy defaults.engine ('firecrawl' in the
    // default config — the article-page priority list does not steer it);
    // parse advanced plain → camofox (firecrawl filtered out, no API key).
    const fake = (await import(`../${FAKE_MODULE}`)) as { attempts: string[] };
    assert.deepEqual((fake as { attempts: string[] }).attempts, [
      'discover:firecrawl',
      'parse:plain', // near-empty body
      'parse:camofox', // cascade advance → good body
    ]);
    const stored = (await import('../src/db.ts')).recentItems(db, 'example', null, 10);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].title, 'Good title');
  } finally {
    await rm(FAKE_MODULE, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: legacy 403 Firecrawl fallback fetches raw HTML and cleans it locally', async (t) => {
  const MODULE = 'sites/fm-firecrawl-403-fake.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const articleUrl = 'https://legacy403.test/news/a1';
  const source = `import type { Article, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';

export const site = 'legacy403';
export async function discover(ctx: ScraperContext, backends: unknown, section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${articleUrl}', hintDate: '2026-12-29' }];
}
export async function parse(ctx: ScraperContext, backends: unknown, item: DiscoveredItem): Promise<Article> {
  throw new Error('plain fetch ' + item.url + ' -> 403');
}
export default { site, discover, parse };
`;
  await writeFile(MODULE, source, 'utf8');
  try {
    seedSite(db);
    db.prepare("UPDATE sites SET module_path='sites/fm-firecrawl-403-fake.ts' WHERE site='example'").run();
    const cfg = structuredClone(config);
    cfg.defaults.engine_priority = [];
    cfg.defaults.engine = 'plain';
    cfg.backends.firecrawl.api_key = 'test-key';
    const rawPage = `<!doctype html><html><head><title>Raw fallback headline</title>` +
      `<meta property="og:title" content="Raw fallback headline">` +
      `<meta property="article:published_time" content="2027-01-15T09:00:00Z"></head>` +
      `<body><header>Provider nav clutter</header><article><h1>Raw fallback headline</h1><p>${'Real article body sentence. '.repeat(25)}</p></article></body></html>`;
    const bodies: Record<string, unknown>[] = [];
    t.mock.method(globalThis, 'fetch', async (endpoint: string, init: RequestInit) => {
      assert.equal(endpoint, 'https://api.firecrawl.dev/v2/scrape');
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ data: {
        rawHtml: rawPage,
        html: '<p>provider cleaned output</p>',
        metadata: { title: 'Provider SEO title' },
      } });
    });

    const res = await runSiteScrape(db, cfg, 'example');
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 1);
    assert.deepEqual(bodies, [{ url: articleUrl, formats: ['rawHtml'], onlyMainContent: false }]);
    const stored = (await import('../src/db.ts')).recentItems(db, 'example', null, 10);
    assert.equal(stored[0].title, 'Raw fallback headline');
    assert.equal(stored[0].published_at, Date.parse('2026-12-29'));
    const content = readFileSync(stored[0].content_path, 'utf8');
    assert.match(content, /Real article body sentence/);
    assert.doesNotMatch(content, /Provider nav clutter|provider cleaned output/);
  } finally {
    await rm(MODULE, { force: true });
    await removeTempDir(dir);
  }
});

for (const configured of [false, true]) {
  test(`runSiteScrape: persistent article 429 defers without advancing to Camofox ${configured ? 'configured' : 'absent'}`, async (t) => {
    const path = `sites/fm-cascade-fake-429-${configured}.ts`;
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    if (configured) config.backends.camofox.base_url = 'http://browser.test:9377';
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      calls.push(url);
      if (url === 'https://cascadetest.test/news/a1') {
        return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    try {
      await writeFile(path, FAKE_SOURCE.replace(
        "return { url: item.url, title: item.hintTitle || 'Untitled', html: '<p>stub</p>' };",
        "return { url: item.url, title: item.hintTitle || 'Untitled', html: await backends.plain.fetch(item.url) };",
      ), 'utf8');
      seedSite(db);
      db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
      const result = await runSiteScrape(db, config, 'example');
      const fake = (await import(`../${path}`)) as { attempts: string[] };
      assert.deepEqual(calls, Array(2).fill('https://cascadetest.test/news/a1'));
      assert.deepEqual(fake.attempts, ['discover:firecrawl', 'parse:plain']);
      assert.equal(result?.status, 'ok');
      assert.equal(result?.newItems, 0);
      assert.equal(sitemapBackoffGet(db, 'cascadetest.test'), 0);
    } finally {
      await rm(path, { force: true });
      await removeTempDir(dir);
    }
  });
}

test('runSiteScrape: long Retry-After defers the article without camofox fallback', async (t) => {
  const path = 'sites/fm-cascade-fake-429-long.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.backends.camofox.base_url = 'http://browser.test:9377';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === 'https://cascadetest.test/news/a1') {
      return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    await writeFile(path, FAKE_SOURCE.replace(
      "return { url: item.url, title: item.hintTitle || 'Untitled', html: '<p>stub</p>' };",
      "return { url: item.url, title: item.hintTitle || 'Untitled', html: await backends.plain.fetch(item.url) };",
    ), 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    const fake = (await import(`../${path}`)) as { attempts: string[] };
    assert.deepEqual(calls, ['https://cascadetest.test/news/a1']);
    assert.deepEqual(fake.attempts, ['discover:firecrawl', 'parse:plain']);
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 0);
    assert.ok((await articleCooldownStore(db).notBefore('cascadetest.test')) > Date.now());
    assert.equal(sitemapBackoffGet(db, 'cascadetest.test'), 0);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: quality cascade propagates a plain 429 deferral without firecrawl fallback', async (t) => {
  const path = 'sites/fm-cascade-fake-quality-429.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine_priority: ['camofox', 'plain', 'firecrawl'] });
  config.backends.camofox.base_url = 'http://browser.test:9377';
  config.backends.firecrawl.api_key = 'test-key';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === 'https://cascadetest.test/news/a1') {
      return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'cascadetest';
export const attempts: string[] = [];
export async function discover(ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  attempts.push('discover:' + ctx.engine);
  return [{ url: 'https://cascadetest.test/news/a1', hintTitle: 'A1' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  attempts.push('parse:' + ctx.engine);
  if (ctx.engine === 'camofox') return { url: item.url, title: 'Camofox stub', html: '<p>stub</p>' };
  if (ctx.engine === 'plain') return { url: item.url, title: 'Plain', html: await backends.plain.fetch(item.url) };
  return { url: item.url, title: 'Firecrawl', html: '<html><head><title>Firecrawl</title></head><body><article><p>Real article body sentence. Real article body sentence.</p></article></body></html>', cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    const fake = (await import(`../${path}`)) as { attempts: string[] };
    assert.deepEqual(calls, ['https://cascadetest.test/news/a1']);
    assert.deepEqual(fake.attempts, ['discover:firecrawl', 'parse:camofox', 'parse:plain']);
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 0);
    assert.ok((await articleCooldownStore(db).notBefore('cascadetest.test')) > Date.now());
    assert.equal(sitemapBackoffGet(db, 'cascadetest.test'), 0);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: overlapping sections skip a deferred sitemap article until the host cooldown expires', async (t) => {
  const BASE = 1_700_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-deferred-emission.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const sourceUrl = 'https://example.test/sitemap.xml';
  const articleUrls = [
    'https://example.test/news/markets/retry-me-one',
    'https://example.test/news/markets/retry-me-two',
  ];
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  const articleFetches = new Map<string, number>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (articleUrls.includes(url)) {
      const count = (articleFetches.get(url) ?? 0) + 1;
      articleFetches.set(url, count);
      if (count === 1) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Retried', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    insertSection(db, {
      ...sectionRow('example', 'markets'),
      index_url: 'https://example.test/news/markets',
      created_at: BASE + 2,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: articleUrls.length,
        sampleCount: articleUrls.length,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(
      sourceUrl,
      articleUrls.map((url, position) => ({ url, position })),
    );
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + 2 * DAY_MS,
      lastStatus: 'ok',
      entryCount: articleUrls.length,
      unchangedCount: 0,
    });
    const first = await runSiteScrape(db, config, 'example');
    assert.equal(first?.status, 'ok');
    assert.equal(first?.newItems, 0);
    assert.deepEqual(articleUrls.map((u) => articleFetches.get(u)), [1, 1]);
    assert.deepEqual((await store.getEntries(sourceUrl)).map((e) => e.lastEmittedAt), [BASE - DAY_MS, BASE - DAY_MS]);
    assert.equal(await articleCooldownStore(db).notBefore('example.test'), BASE + 60_000);

    t.mock.timers.setTime(BASE + 1_000);
    const second = await runSiteScrape(db, config, 'example');
    assert.equal(second?.status, 'ok');
    assert.equal(second?.newItems, 0);
    assert.deepEqual(articleUrls.map((u) => articleFetches.get(u)), [1, 1]);

    t.mock.timers.setTime(BASE + 180_000);
    const third = await runSiteScrape(db, config, 'example');
    assert.equal(third?.status, 'ok');
    assert.equal(third?.newItems, 2);
    assert.deepEqual(articleUrls.map((u) => articleFetches.get(u)), [2, 2]);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: a pre-dispatch cooldown block preserves rotation and deferred articles recover after cooldown', async (t) => {
  const BASE = 1_700_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-deferred-blocked.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.scrape_concurrency = 1;
  const sourceUrl = 'https://example.test/sitemap.xml';
  const newestUrl = 'https://example.test/news/2026/11/20/newest';
  const olderUrl = 'https://example.test/news/2026/11/19/older';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  const articleFetches = new Map<string, number>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === newestUrl || url === olderUrl) {
      const count = (articleFetches.get(url) ?? 0) + 1;
      articleFetches.set(url, count);
      if (url === newestUrl && count === 1) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Retried', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 2,
        sampleCount: 2,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(sourceUrl, [
      { url: newestUrl, position: 0 },
      { url: olderUrl, position: 1 },
    ]);
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + 10_000_000,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });

    const first = await runSiteScrape(db, config, 'example');
    assert.equal(first?.newItems, 0);
    assert.equal(articleFetches.get(newestUrl), 1);
    assert.equal(articleFetches.get(olderUrl), undefined);
    const markers = new Map((await store.getEntries(sourceUrl)).map((e) => [e.url, e.lastEmittedAt]));
    assert.equal(markers.get(newestUrl), BASE - DAY_MS);
    assert.equal(markers.get(olderUrl), 0);

    t.mock.timers.setTime(BASE + 180_000);
    const second = await runSiteScrape(db, config, 'example');
    assert.equal(second?.newItems, 2);
    assert.equal(articleFetches.get(newestUrl), 2);
    assert.equal(articleFetches.get(olderUrl), 1);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: releasing an exhausted sitemap URL waits until all sections finish', async (t) => {
  const BASE = 1_700_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-deferred-release.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.discover_max = 1;
  const sourceUrl = 'https://example.test/sitemap.xml';
  const exhaustedUrl = 'https://example.test/news/markets/a-exhausted';
  const expiringUrl = 'https://example.test/news/markets/b-expiring';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  let aFetches = 0;
  let bFetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === exhaustedUrl) {
      aFetches++;
      if (aFetches === 2) t.mock.timers.setTime(BASE + 2_000);
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    if (url === expiringUrl) {
      bFetches++;
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Retried', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    insertSection(db, {
      ...sectionRow('example', 'markets'),
      index_url: 'https://example.test/news/markets',
      created_at: BASE + 2,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 2,
        sampleCount: 2,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(sourceUrl, [
      { url: exhaustedUrl, position: 0 },
      { url: expiringUrl, position: 1, lastEmittedAt: BASE - DAY_MS + 1_000 },
    ]);
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + 2 * DAY_MS,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });

    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 1);
    assert.equal(aFetches, 2);
    assert.equal(bFetches, 1);
    const markers = new Map((await store.getEntries(sourceUrl)).map((e) => [e.url, e.lastEmittedAt]));
    assert.equal(markers.get(exhaustedUrl), BASE - DAY_MS);
    assert.equal(markers.get(expiringUrl), BASE + 2_000);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: a pre-dispatch cooldown block does not mark a listing article exhausted', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-blocked-listing.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.scrape_concurrency = 1;
  const blockedUrl = 'https://example.test/news/markets/blocked-article';
  const throttledUrl = 'https://example.test/news/markets/throttled-article';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  let aFetches = 0;
  let bFetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === throttledUrl) {
      aFetches++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    }
    if (url === blockedUrl) {
      bFetches++;
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(_ctx: ScraperContext, _backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  if (section.section === 'markets') (globalThis as any).__rssifyAdvanceAfterCooldown?.();
  return [{ url: '${throttledUrl}', hintTitle: 'A' }, { url: '${blockedUrl}', hintTitle: 'B' }];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Listed', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  const hook = globalThis as typeof globalThis & { __rssifyAdvanceAfterCooldown?: () => void };
  hook.__rssifyAdvanceAfterCooldown = () => t.mock.timers.setTime(BASE + 61_000);
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    insertSection(db, {
      ...sectionRow('example', 'markets'),
      index_url: 'https://example.test/news/markets',
      created_at: BASE + 2,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 1);
    assert.equal(aFetches, 1);
    assert.equal(bFetches, 1);
  } finally {
    delete hook.__rssifyAdvanceAfterCooldown;
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: overlapping listing sections suppress an exhausted article within the same run', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-deferred-listing.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const articleUrl = 'https://example.test/news/markets/listed-article';
  const articleUrlAlt = 'https://example.test/news/markets/listed-article/';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  let throttled = true;
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === articleUrl || url === articleUrlAlt) {
      fetches++;
      if (throttled) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(_ctx: ScraperContext, _backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const url = section.section === 'markets' ? '${articleUrlAlt}' : '${articleUrl}';
  return [{ url, hintTitle: 'Listed' }];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Listed', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    insertSection(db, {
      ...sectionRow('example', 'markets'),
      index_url: 'https://example.test/news/markets',
      created_at: BASE + 2,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const first = await runSiteScrape(db, config, 'example');
    assert.equal(first?.status, 'ok');
    assert.equal(first?.newItems, 0);
    assert.equal(fetches, 2);

    throttled = false;
    t.mock.timers.setTime(BASE + 1_000);
    const second = await runSiteScrape(db, config, 'example');
    assert.equal(second?.status, 'ok');
    assert.equal(second?.newItems, 1);
    assert.equal(fetches, 3);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: a listing-exhausted URL does not consume a later sitemap section cap', async (t) => {
  const BASE = 1_700_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-listing-starves-sitemap.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { discover_max: 1, follow: false, engine: 'plain' });
  const sourceUrl = 'https://example.test/news-sitemap.xml';
  const aUrl = 'https://example.test/news/2026/11/20/a-story';
  const bUrl = 'https://example.test/news/2026/11/19/b-story';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  let aFetches = 0;
  let bFetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://example.test/latest') {
      return new Response(
        `<html><body>
<a href="${aUrl}">Alpha Story Headline About Payments Today</a>
<a href="${bUrl}">Beta Story Headline About Markets Today</a>
</body></html>`,
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (url === aUrl) {
      aFetches++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    if (url === bUrl) {
      bFetches++;
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { createGenericScraper } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
const generic = createGenericScraper('example');
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  return generic.discover(ctx, backends, section);
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Listed', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    insertSection(db, {
      ...sectionRow('example', 'latest'),
      index_url: 'https://example.test/latest',
      created_at: BASE - 10,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 2,
        sampleCount: 2,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(sourceUrl, [
      { url: aUrl, position: 0 },
      { url: bUrl, position: 1 },
    ]);
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + DAY_MS,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });

    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 1);
    assert.equal(aFetches, 2);
    assert.equal(bFetches, 1);
    const markers = new Map((await store.getEntries(sourceUrl)).map((e) => [e.url, e.lastEmittedAt]));
    assert.equal(markers.get(aUrl), undefined);
    assert.equal(markers.get(bUrl), BASE);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: distinct query strings are not collapsed by the trailing-slash guard', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-query-identity.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const throttledUrl = 'https://example.test/news/markets/story?edition=us/';
  const healthyUrl = 'https://example.test/news/markets/story?edition=us';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  let throttledFetches = 0;
  let healthyFetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === throttledUrl) {
      throttledFetches++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    if (url === healthyUrl) {
      healthyFetches++;
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(_ctx: ScraperContext, _backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const url = section.section === 'markets' ? '${healthyUrl}' : '${throttledUrl}';
  return [{ url, hintTitle: 'Listed' }];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Listed', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    insertSection(db, {
      ...sectionRow('example', 'markets'),
      index_url: 'https://example.test/news/markets',
      created_at: BASE + 2,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 1);
    assert.equal(throttledFetches, 2);
    assert.equal(healthyFetches, 1);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: the trailing-slash guard matches path slashes with a query preserved', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-query-path-slash.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const slashedUrl = 'https://example.test/news/markets/story/?edition=us';
  const plainUrl = 'https://example.test/news/markets/story?edition=us';
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === slashedUrl || url === plainUrl) {
      fetches++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(_ctx: ScraperContext, _backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const url = section.section === 'markets' ? '${plainUrl}' : '${slashedUrl}';
  return [{ url, hintTitle: 'Listed' }];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Listed', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    insertSection(db, {
      ...sectionRow('example', 'markets'),
      index_url: 'https://example.test/news/markets',
      created_at: BASE + 2,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 0);
    assert.equal(fetches, 2);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: a queued trailing-slash twin rechecks the exhaustion guard before dispatch', async (t) => {
  const BASE = 1_700_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-queued-twin.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.scrape_concurrency = 1;
  const sourceUrl = 'https://example.test/sitemap.xml';
  const articleUrl = 'https://example.test/news/2026/11/20/story';
  const twinUrl = 'https://example.test/news/2026/11/20/story/';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === articleUrl || url === twinUrl) {
      fetches++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Story', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 2,
        sampleCount: 2,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(sourceUrl, [
      { url: articleUrl, position: 0 },
      { url: twinUrl, position: 1 },
    ]);
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + 2 * DAY_MS,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });

    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 0);
    assert.equal(fetches, 2);
    const run = runsForSite(db, 'example', 1)[0];
    assert.equal(run.attempts, 1);
    const markers = new Map((await store.getEntries(sourceUrl)).map((e) => [e.url, e.lastEmittedAt]));
    assert.equal(markers.get(articleUrl), BASE - DAY_MS);
    assert.equal(markers.get(twinUrl), 0);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: a paced trailing-slash twin is skipped at dispatch after its twin exhausts', async (t) => {
  const BASE = 1_700_000_000_000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  let randomCalls = 0;
  t.mock.method(Math, 'random', () => {
    randomCalls++;
    return randomCalls === 2 ? 0.999999 : 0;
  });
  const path = 'sites/fm-cascade-fake-paced-twin.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, {
    scrape_concurrency: 2,
    scrape_delay: { lower_sec: 2, upper_sec: 5 },
  });
  const sourceUrl = 'https://example.test/sitemap.xml';
  const articleUrl = 'https://example.test/news/2026/11/20/story';
  const twinUrl = 'https://example.test/news/2026/11/20/story/';
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === articleUrl || url === twinUrl) {
      requests.push(url);
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Story', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 2,
        sampleCount: 2,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(sourceUrl, [
      { url: articleUrl, position: 0 },
      { url: twinUrl, position: 1 },
    ]);
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + 2 * DAY_MS,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });

    const run = runSiteScrape(db, config, 'example');
    await flush();
    t.mock.timers.tick(2_000);
    await flush();
    t.mock.timers.tick(2_000);
    await flush();
    t.mock.timers.tick(1_000);
    await flush();
    const result = await run;
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 0);
    assert.deepEqual(requests, [articleUrl, articleUrl]);
    const markers = new Map((await store.getEntries(sourceUrl)).map((e) => [e.url, e.lastEmittedAt]));
    assert.equal(markers.get(articleUrl), BASE - DAY_MS);
    assert.equal(markers.get(twinUrl), 0);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: a Google Alerts topic excludes an exhausted article before its cap', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { discover_max: 1, engine: 'plain' });
  const aUrl = 'https://example.test/news/a-story';
  const bUrl = 'https://example.test/news/b-story';
  const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<entry><title>A Story Headline</title><link href="${aUrl}"/><published>2026-11-20T00:00:00Z</published></entry>
<entry><title>B Story Headline</title><link href="${bUrl}"/><published>2026-11-19T00:00:00Z</published></entry>
</feed>`;
  const articleHtml =
    `<html><head><title>B Story</title></head><body><article><p>${'Real article body sentence. '.repeat(12)}</p></article></body></html>`;
  let aFetches = 0;
  let bFetches = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === 'https://example.test/latest' || url === 'https://example.test/markets') {
      return new Response(atom, { status: 200, headers: { 'content-type': 'application/atom+xml' } });
    }
    if (url === aUrl) {
      aFetches++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '0' } });
    }
    if (url === bUrl) {
      bFetches++;
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    seedSite(db, 'example', 'latest');
    insertSection(db, {
      ...sectionRow('example', 'markets'),
      created_at: BASE + 2,
    });
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run('sites/googlenews.ts', 'example');
    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 1);
    assert.equal(aFetches, 2);
    assert.equal(bFetches, 1);
  } finally {
    await removeTempDir(dir);
  }
});

test('runSiteScrape: a deferred article does not starve an untried older article under cap one', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-deferred-cap1.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.discover_max = 1;
  const sourceUrl = 'https://example.test/sitemap.xml';
  const newestUrl = 'https://example.test/news/2026/11/20/newest';
  const olderUrl = 'https://example.test/news/2026/11/19/older';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  const articleFetches = new Map<string, number>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === newestUrl || url === olderUrl) {
      const count = (articleFetches.get(url) ?? 0) + 1;
      articleFetches.set(url, count);
      if (url === newestUrl) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Retried', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 2,
        sampleCount: 2,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(sourceUrl, [
      { url: newestUrl, position: 0 },
      { url: olderUrl, position: 1 },
    ]);
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + 10_000_000,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });

    const first = await runSiteScrape(db, config, 'example');
    assert.equal(first?.newItems, 0);
    assert.equal(articleFetches.get(newestUrl), 1);
    assert.equal(articleFetches.get(olderUrl), undefined);

    t.mock.timers.setTime(BASE + 1_000);
    const second = await runSiteScrape(db, config, 'example');
    assert.equal(second?.newItems, 0);
    assert.equal(articleFetches.get(newestUrl), 1);
    assert.equal(articleFetches.get(olderUrl), undefined);

    t.mock.timers.setTime(BASE + 180_000);
    const third = await runSiteScrape(db, config, 'example');
    assert.equal(third?.newItems, 1);
    assert.equal(articleFetches.get(newestUrl), 1);
    assert.equal(articleFetches.get(olderUrl), 1);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: cap one picks a never-emitted article over a deferred article after expiry', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-deferred-cap1-direct.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.discover_max = 1;
  const sourceUrl = 'https://example.test/sitemap.xml';
  const newestUrl = 'https://example.test/news/2026/11/20/newest';
  const olderUrl = 'https://example.test/news/2026/11/19/older';
  const articleHtml =
    '<article><p>' +
    'Real article body sentence. '.repeat(12) +
    '</p></article>';
  const articleFetches = new Map<string, number>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === newestUrl || url === olderUrl) {
      const count = (articleFetches.get(url) ?? 0) + 1;
      articleFetches.set(url, count);
      if (url === newestUrl) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Retried', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    upsertSitemapSources(db, 'example', [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 2,
        sampleCount: 2,
        lastVerifiedAt: BASE,
        firstSeenAt: BASE,
        lastSeenAt: BASE,
      },
    ]);
    const store = sitemapStore(db, 'example');
    await store.replaceEntries(sourceUrl, [
      { url: newestUrl, position: 0 },
      { url: olderUrl, position: 1 },
    ]);
    await store.setScan(sourceUrl, {
      url: sourceUrl,
      lastScanAt: BASE,
      nextScanAt: BASE + 10_000_000,
      lastStatus: 'ok',
      entryCount: 2,
      unchangedCount: 0,
    });

    const first = await runSiteScrape(db, config, 'example');
    assert.equal(first?.newItems, 0);
    assert.equal(articleFetches.get(newestUrl), 1);
    assert.equal(articleFetches.get(olderUrl), undefined);

    t.mock.timers.setTime(BASE + 180_000);
    const second = await runSiteScrape(db, config, 'example');
    assert.equal(second?.newItems, 1);
    assert.equal(articleFetches.get(newestUrl), 1);
    assert.equal(articleFetches.get(olderUrl), 1);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: youtube-channel bypasses cooldown and inherited empty publisher engines', async (t) => {
  const BASE = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(BASE);
  const path = 'sites/fm-cascade-fake-youtube-cooldown.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine_priority: ['camofox'] });
  const watchUrl = 'https://youtube.test/watch?v=cooldown';
  await articleCooldownStore(db).setNotBefore('youtube.test', BASE + 60_000);
  const fetches: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    fetches.push(url);
    return new Response(
      '<article><p>' + 'Real article body sentence. '.repeat(12) + '</p></article>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'youtube-test';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${watchUrl}', hintTitle: 'Watch' }];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: 'Watch', html: await backends.plain.fetch(item.url), cleaned: true };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=?, config_json=? WHERE site=?').run(
      path,
      JSON.stringify({ template: 'youtube-channel' }),
      'example',
    );
    const result = await runSiteScrape(db, config, 'example');
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 1);
    assert.deepEqual(fetches, [watchUrl]);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: keyless explicit firecrawl endpoint works after unconfigured camofox is skipped', async (t) => {
  const path = 'sites/fm-cascade-fake-selfhosted-firecrawl.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine_priority: ['camofox', 'firecrawl'] });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  const requests: { url: string; auth: string | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({ url, auth: headers.get('authorization') });
    return Response.json({
      data: {
        html: '<article><p>' + 'Real article body sentence. '.repeat(12) + '</p></article>',
        metadata: {},
      },
    });
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export const attempts: string[] = [];
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: 'https://example.test/news/selfhosted', hintTitle: 'SelfHosted' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  attempts.push(ctx.engine);
  if (ctx.engine !== 'firecrawl') throw new Error('unexpected engine ' + ctx.engine);
  const r = await backends.firecrawl.scrape(item.url, {});
  return { url: item.url, title: 'SelfHosted', html: r.html, cleaned: true, metadata: r.metadata };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    const fake = (await import(`../${path}`)) as { attempts: string[] };
    assert.equal(result?.status, 'ok');
    assert.equal(result?.newItems, 1);
    assert.deepEqual(fake.attempts, ['firecrawl']);
    assert.deepEqual(requests, [{ url: 'http://firecrawl.test:3002/v2/scrape', auth: null }]);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: legacy 403 Firecrawl retry skips a whitespace-only API key', async (t) => {
  const path = `sites/fm-cascade-fake-blank-key-${randomUUID()}.ts`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  config.backends.firecrawl.api_key = '   ';
  const articleUrl = 'https://example.test/news/blank-key';
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requested.push(url);
    if (url === articleUrl) return new Response('', { status: 403 });
    throw new Error('unexpected outbound request');
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export const attempts: string[] = [];
export async function discover(ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  attempts.push('discover:' + ctx.engine);
  return [{ url: '${articleUrl}', hintTitle: 'Blank' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  attempts.push('parse:' + ctx.engine);
  return { url: item.url, title: 'Blank', html: await backends.plain.fetch(item.url) };
}
export default { site, discover, parse };
`;
  let created = false;
  try {
    await writeFile(path, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    const fake = (await import(`../${path}`)) as { attempts: string[] };
    assert.equal(result?.status, 'partial');
    assert.match(result?.error ?? '', /parse https:\/\/example\.test\/news\/blank-key: .*-> 403/);
    assert.deepEqual(fake.attempts, ['discover:plain', 'parse:plain']);
    assert.deepEqual(requested, [articleUrl]);
  } finally {
    if (created) await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: invalid explicit priorities fail before dispatch without leaking values', async (t) => {
  const secret = 'synthetic-engine-secret-123';
  const cases = [
    {
      label: 'expanded secret in defaults.engine_priority',
      setup: (config: AppConfig) => {
        config.defaults.engine = 'plain';
        config.defaults.engine_priority = [secret as EngineName];
      },
      siteConfig: '{}',
      setting: /defaults\.engine_priority/,
      leaked: new RegExp(secret),
    },
    {
      label: 'malformed nested per-feed priority',
      setup: (config: AppConfig) => {
        config.defaults.engine = 'plain';
        config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
      },
      siteConfig: JSON.stringify({ extract: { enginePriority: [['firecrawl']] } }),
      setting: /extract\.enginePriority/,
      leaked: null,
    },
    {
      label: 'scalar defaults.engine_priority',
      setup: (config: AppConfig) => {
        config.defaults.engine = 'plain';
        config.defaults.engine_priority = 'synthetic-global-scalar-secret' as unknown as EngineName[];
      },
      siteConfig: '{}',
      setting: /defaults\.engine_priority/,
      leaked: /synthetic-global-scalar-secret/,
    },
    {
      label: 'scalar saved per-feed priority',
      setup: (config: AppConfig) => {
        config.defaults.engine = 'plain';
      },
      siteConfig: JSON.stringify({ extract: { enginePriority: 'synthetic-site-scalar-secret' } }),
      setting: /extract\.enginePriority/,
      leaked: /synthetic-site-scalar-secret/,
    },
  ];
  for (const entry of cases) {
    await t.test(entry.label, async () => {
      const dir = await makeTempDir();
      const { db, config } = openTempDb(dir);
      entry.setup(config);
      const requested: string[] = [];
      t.mock.method(globalThis, 'fetch', async (url: string) => {
        requested.push(url);
        throw new Error('unexpected outbound request');
      });
      try {
        seedSite(db);
        db.prepare('UPDATE sites SET config_json=? WHERE site=?').run(entry.siteConfig, 'example');
        const result = await runSiteScrape(db, config, 'example');
        assert.equal(result?.status, 'error');
        assert.match(result?.error ?? '', entry.setting);
        if (entry.leaked) assert.doesNotMatch(result?.error ?? '', entry.leaked);
        assert.deepEqual(requested, []);
      } finally {
        await removeTempDir(dir);
      }
    });
  }
});

test('runSiteScrape: persisted Firecrawl-only feed override fails before any outbound request', async (t) => {
  const path = `sites/fm-cascade-fake-firecrawl-override-${randomUUID()}.ts`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.engine = 'plain';
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requested.push(url);
    throw new Error('unexpected outbound request');
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export const attempts: string[] = [];
export async function discover(ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  attempts.push('discover:' + ctx.engine);
  return [{ url: 'https://example.test/news/firecrawl-only', hintTitle: 'Never' }];
}
export async function parse(_ctx: ScraperContext, _backends: Backends, item: DiscoveredItem): Promise<Article> {
  attempts.push('parse');
  return { url: item.url, title: 'Never', html: '<p>stub</p>' };
}
export default { site, discover, parse };
`;
  let created = false;
  try {
    await writeFile(path, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=?, config_json=? WHERE site=?').run(
      path,
      JSON.stringify({ extract: { enginePriority: ['firecrawl'] } }),
      'example',
    );
    const result = await runSiteScrape(db, config, 'example');
    const fake = (await import(`../${path}`)) as { attempts: string[] };
    assert.equal(result?.status, 'error');
    assert.match(result?.error ?? '', /No configured article engine/);
    assert.match(result?.error ?? '', /configured/i);
    assert.deepEqual(fake.attempts, []);
    assert.deepEqual(requested, []);
  } finally {
    if (created) await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: no configured article engine fails before discovery consumes emissions', async (t) => {
  const path = 'sites/fm-cascade-fake-empty-engines.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.defaults.engine_priority = ['camofox', 'firecrawl'];
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected outbound request');
  });
  const source = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = 'example';
export const attempts: string[] = [];
export async function discover(ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  attempts.push('discover:' + ctx.engine);
  return [{ url: 'https://example.test/news/never-emitted', hintTitle: 'Never' }];
}
export async function parse(_ctx: ScraperContext, _backends: Backends, item: DiscoveredItem): Promise<Article> {
  attempts.push('parse');
  return { url: item.url, title: 'Never', html: '<p>stub</p>' };
}
export default { site, discover, parse };
`;
  try {
    await writeFile(path, source, 'utf8');
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(path, 'example');
    const result = await runSiteScrape(db, config, 'example');
    const fake = (await import(`../${path}`)) as { attempts: string[] };
    assert.equal(result?.status, 'error');
    assert.match(result?.error ?? '', /No configured article engine/);
    assert.deepEqual(fake.attempts, []);
  } finally {
    await rm(path, { force: true });
    await removeTempDir(dir);
  }
});

test('runSiteScrape: discovery follows legacy defaults.engine, not the plain priority head', async () => {
  const LEGACY_MODULE = 'sites/fm-cascade-fake-legacy.ts';
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'camofox' });
  config.backends.camofox.base_url = 'http://browser.test:9377';
  await writeFile(LEGACY_MODULE, FAKE_SOURCE, 'utf8');
  try {
    seedSite(db);
    db.prepare("UPDATE sites SET module_path='sites/fm-cascade-fake-legacy.ts' WHERE site='example'").run();

    const res = await runSiteScrape(db, config, 'example');
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 1);
    const fake = (await import(`../${LEGACY_MODULE}`)) as { attempts: string[] };
    // Legacy engine 'camofox' steers discovery even though the priority head
    // for article pages is still 'plain'; the article cascade is unchanged.
    assert.deepEqual((fake as { attempts: string[] }).attempts, [
      'discover:camofox',
      'parse:plain', // near-empty body
      'parse:camofox', // cascade advance → good body
    ]);
  } finally {
    await rm(LEGACY_MODULE, { force: true });
    await removeTempDir(dir);
  }
});

/**
 * The saved sitemap selection is the ONE durable membership: `add`, the
 * runtime scrape and the Admin inventory must all agree on it.
 *
 * CoinDesk-shaped scenario: the root index lists twelve dated article shards
 * plus three undated non-article children (series, shows, stocks). Add-time
 * verification saves exactly the qualified shards; a scrape traverses ONLY
 * the saved set — a newly advertised child is recorded as an unchecked
 * candidate (never crawled, never auto-selected), an explicit operator
 * selection is honored, and an explicit operator deselection stays.
 */

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { add } from '../src/add.ts';
import { applySiteSettings, siteSettingsFromRow } from '../src/admin/siteSettings.ts';
import { createApp } from '../src/server.ts';
import {
  getSite,
  insertSection,
  insertSite,
  listSitemapSources,
  openDb,
  sitemapStore,
  upsertSitemapSources,
} from '../src/db.ts';
import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import type { Backends, SectionRef, ScraperContext, SitemapSourceRecord } from '../src/contract.ts';
import { ROOT } from '../src/logger.ts';
import { makeTempDir, openTempDb, removeTempDir, siteRow, testConfig } from './helpers.ts';

const BASE = Date.now();

function stubFetch(routes: (url: string) => Response): { fetched: string[]; restore: () => void } {
  const original = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    fetched.push(url);
    return routes(url);
  }) as typeof fetch;
  return { fetched, restore: () => void (globalThis.fetch = original) };
}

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

test('add, scrape and Admin agree on one durable sitemap membership', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const host = 'https://auth.test';
  const indexUrl = `${host}/sitemap.xml`;
  const shard = (n: number): string => `${host}/articles-${n}.xml`;
  const series = `${host}/series.xml`;
  const shows = `${host}/shows.xml`;
  const stocks = `${host}/stocks.xml`;
  const nonArticles = [series, shows, stocks];
  const shards = Array.from({ length: 12 }, (_, i) => shard(i + 1));
  const lateShard = shard(13);
  const articlePage = (slug: string): string =>
    `<html><head><title>${slug}</title></head><body><article><p>${slug} body text long enough for the add-time validation parse to succeed.</p></article></body></html>`;

  // The index grows a newly advertised child mid-test (the site adds
  // articles-13.xml after the feed was registered).
  let indexChildren: string[] = [...shards, ...nonArticles];
  const stub = stubFetch((url) => {
    if (url === `${host}/robots.txt`) {
      return new Response(`User-agent: *\nDisallow:\nSitemap: ${indexUrl}\n`, { status: 200 });
    }
    if (url === `${host}/news`) {
      return new Response(
        '<html><head><title>News</title></head><body><p>Latest</p></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (url === indexUrl) {
      return new Response(index(indexChildren.map((loc) => ({ loc }))), { status: 200 });
    }
    if (shards.includes(url) || url === lateShard) {
      const n = url === lateShard ? 13 : Number(url.match(/articles-(\d+)\.xml$/)?.[1] ?? 0);
      return new Response(
        urlset([
          {
            loc: `${host}/news/2026/10/14/story-${String(n).padStart(2, '0')}`,
            lastmod: '2026-10-14',
          },
        ]),
        { status: 200 },
      );
    }
    // Non-article children: article-SHAPED entries, but no date signal at
    // all — no credible article-date evidence.
    if (url === series) {
      return new Response(urlset([{ loc: `${host}/series/bitcoin-explained` }]), { status: 200 });
    }
    if (url === shows) {
      return new Response(urlset([{ loc: `${host}/shows/market-call` }]), { status: 200 });
    }
    if (url === stocks) {
      return new Response(urlset([{ loc: `${host}/stocks/earnings-recap` }]), { status: 200 });
    }
    if (url.startsWith(`${host}/news/2026/10/14/`)) {
      return new Response(articlePage('Story'), { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === `${host}/sitemap_index.xml` || url === `${host}/wp-sitemap.xml`) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });

  let siteId = '';
  try {
    // ---- ADD: bounded verification saves exactly the qualified shards ----
    mock.timers.enable({ apis: ['Date'] });
    mock.timers.setTime(BASE);
    const result = await add(db, config, `${host}/news`, 'AuthTest');
    siteId = result.site;
    const saved = listSitemapSources(db, siteId);
    const savedSelected = saved.filter((s) => s.selected).map((s) => s.url).sort();
    assert.deepEqual(savedSelected, [indexUrl, ...shards].sort());
    const byUrl = new Map(saved.map((s) => [s.url, s]));
    for (const url of nonArticles) {
      // Verified (probe evidence) but undated → never auto-selected.
      assert.equal(byUrl.get(url)?.state, 'verified', url);
      assert.equal(byUrl.get(url)?.selected, false, url);
    }

    // ---- ADMIN: the per-feed inventory shows the SAME membership ----
    const row = getSite(db, siteId);
    assert.ok(row);
    const adminView = siteSettingsFromRow(row, config, db);
    const adminSelected = adminView.sitemapSources.filter((s) => s.selected).map((s) => s.url).sort();
    assert.deepEqual(adminSelected, savedSelected);
    assert.deepEqual(
      adminView.sitemapSources.map((s) => s.url).sort(),
      saved.map((s) => s.url).sort(),
    );

    // ---- RUNTIME: the scrape traverses only the saved selection ----
    stub.fetched.length = 0;
    const section: SectionRef = { section: 'news', indexUrl: `${host}/news` };
    const runtimeBackends: Backends = {
      plain: {
        async fetch(url: string) {
          return (await globalThis.fetch(url)).text();
        },
      },
      camofox: { async fetch() { throw new Error('camofox must not be used'); } },
      firecrawl: { async scrape() { throw new Error('firecrawl must not be used'); } },
    };
    const ctx: ScraperContext = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      config: {},
      kv: { async get() { return null; }, async set() {}, async del() {} },
      sitemapStore: sitemapStore(db, siteId),
      sitemapLanguages: ['en', 'de'],
      engine: 'plain',
      discoverMax: 100,
      follow: true,
      followDepth: 3,
      followUntil404: false,
      waitMs: 0,
    };
    const runOne = await discoverFromSitemap(ctx, runtimeBackends, section, 100);
    assert.ok(runOne);
    const runOneUrls = runOne.map((i) => i.url).sort();
    assert.deepEqual(
      runOneUrls,
      shards.map((_, i) => `${host}/news/2026/10/14/story-${String(i + 1).padStart(2, '0')}`).sort(),
    );
    // Only the saved set was traversed: the index for inventory + the twelve
    // selected shards; never the unselected non-article children.
    assert.ok(stub.fetched.includes(indexUrl));
    for (const url of shards) assert.ok(stub.fetched.includes(url), url);
    for (const url of nonArticles) {
      assert.ok(!stub.fetched.includes(url), `unselected source must not be fetched: ${url}`);
    }

    // ---- A NEWLY ADVERTISED child: recorded unchecked, never crawled ----
    indexChildren = [...indexChildren, lateShard];
    stub.fetched.length = 0;
    mock.timers.setTime(BASE + 25 * 60 * 60 * 1000);
    const runTwo = await discoverFromSitemap(ctx, runtimeBackends, section, 100);
    assert.ok(runTwo);
    assert.ok(!stub.fetched.includes(lateShard), 'a new candidate is never crawled automatically');
    const runTwoUrls = runTwo.map((i) => i.url).sort();
    assert.ok(!runTwoUrls.some((u) => u.includes('story-13')));
    const afterTwo = new Map(listSitemapSources(db, siteId).map((s) => [s.url, s]));
    const lateRow = afterTwo.get(lateShard);
    assert.ok(lateRow, 'the new candidate is recorded in the durable inventory');
    assert.equal(lateRow!.selected, false);
    assert.equal(lateRow!.selectionSource, 'auto');
    // The saved crawl list was NOT expanded and the deselected non-articles
    // were NOT touched.
    assert.deepEqual(
      listSitemapSources(db, siteId).filter((s) => s.selected).map((s) => s.url).sort(),
      savedSelected,
    );

    // ---- OPERATOR SELECTION: an explicit save is honored by the scrape ----
    const applied = applySiteSettings(
      db,
      siteId,
      { sitemapSelectionChanges: [{ url: lateShard, selected: true }] },
      config,
    );
    assert.ok(applied.changed.includes('sitemapSelected'));
    mock.timers.setTime(BASE + 50 * 60 * 60 * 1000);
    stub.fetched.length = 0;
    const runThree = await discoverFromSitemap(ctx, runtimeBackends, section, 100);
    assert.ok(runThree);
    assert.ok(stub.fetched.includes(lateShard), 'the explicitly selected child is crawled');
    assert.ok(runThree.map((i) => i.url).some((u) => u.includes('story-13')));

    // ---- OPERATOR DESELECTION: stays deselected across runs ----
    applySiteSettings(
      db,
      siteId,
      { sitemapSelectionChanges: [{ url: shards[11], selected: false }] },
      config,
    );
    mock.timers.setTime(BASE + 75 * 60 * 60 * 1000);
    stub.fetched.length = 0;
    const runFour = await discoverFromSitemap(ctx, runtimeBackends, section, 100);
    assert.ok(runFour);
    assert.ok(!stub.fetched.includes(shards[11]), 'a deselected source is never fetched');
    assert.ok(!runFour.map((i) => i.url).some((u) => u.includes('story-12')));
    const deselected = listSitemapSources(db, siteId).find((s) => s.url === shards[11]);
    assert.equal(deselected?.selected, false);
    assert.equal(deselected?.selectionSource, 'user');
    // The operator's explicit choices survive; the auto candidates do not
    // re-expand the list.
    const finalSelected = listSitemapSources(db, siteId).filter((s) => s.selected).map((s) => s.url).sort();
    assert.deepEqual(finalSelected, [indexUrl, ...shards.slice(0, 11), lateShard].sort());
  } finally {
    mock.timers.reset();
    stub.restore();
    if (siteId) {
      rmSync(join(ROOT, 'sites', `${siteId}.ts`), { force: true });
      rmSync(join(ROOT, 'sites', `${siteId}.config.json`), { force: true });
    }
    db.close();
    await removeTempDir(dir);
  }
});
test('an explicit Admin refresh records new candidates unchecked and never changes saved selections', async () => {
  const dir = await makeTempDir();
  const config = testConfig(dir, { engine: 'plain' });
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db = openDb(config);
  const host = 'https://refresh.test';
  const indexUrl = `${host}/sitemap.xml`;
  const oldShard = `${host}/articles-1.xml`;
  const newShard = `${host}/articles-2.xml`;
  const now = Date.now();
  insertSite(db, {
    ...siteRow('refresh'),
    url: `${host}/news`,
    config_json: JSON.stringify({
      template: 'generic',
      discovery: { sitemaps: [indexUrl] },
    }),
  });
  insertSection(db, {
    site: 'refresh',
    section: 'news',
    index_url: `${host}/news`,
    title: 'News',
    description: '',
    created_at: now,
  });
  // The saved selection: the index (automatic) and one user-picked shard.
  upsertSitemapSources(db, 'refresh', [
    {
      url: indexUrl,
      origin: 'advertised',
      state: 'verified',
      kind: 'index',
      languages: [],
      content: 'article',
      selected: true,
      selectionSource: 'auto',
      entryCount: 2,
      sampleCount: 0,
      lastVerifiedAt: now,
      firstSeenAt: now,
      lastSeenAt: now,
    },
    {
      url: oldShard,
      origin: 'index',
      parentUrl: indexUrl,
      state: 'verified',
      kind: 'urlset',
      languages: ['en'],
      content: 'article',
      selected: true,
      selectionSource: 'user',
      entryCount: 1,
      sampleCount: 1,
      lastVerifiedAt: now,
      firstSeenAt: now,
      lastSeenAt: now,
    },
  ]);
  const app = createApp(db, config, { admin: { paths } });
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === indexUrl) {
      return new Response(index([{ loc: oldShard }, { loc: newShard }]), { status: 200 });
    }
    if (url === oldShard || url === newShard) {
      return new Response(
        urlset([{ loc: `${host}/news/2026/10/14/story`, lastmod: '2026-10-14' }]),
        { status: 200 },
      );
    }
    if (url === `${host}/sitemap_index.xml` || url === `${host}/wp-sitemap.xml`) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  }) as typeof fetch;
  try {
    const login = await app.request('http://internal.test/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'adminpw' }),
    });
    assert.equal(login.status, 302);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const res = await app.request('http://internal.test/admin/sites/refresh/sitemaps/discover', {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; sources: SitemapSourceRecord[] };
    assert.equal(body.ok, true);
    const byUrl = new Map(body.sources.map((s) => [s.url, s]));
    // The newly advertised child is a VERIFIED but UNCHECKED candidate — the
    // refresh never approves a source on the operator's behalf.
    assert.equal(byUrl.get(newShard)?.state, 'verified');
    assert.equal(byUrl.get(newShard)?.selected, false);
    assert.equal(byUrl.get(newShard)?.selectionSource, 'auto');
    // Saved selections are untouched: the user-picked shard and the index
    // keep their checked state.
    assert.equal(byUrl.get(oldShard)?.selected, true);
    assert.equal(byUrl.get(oldShard)?.selectionSource, 'user');
    assert.equal(byUrl.get(indexUrl)?.selected, true);
    // The durable inventory matches the response.
    const stored = new Map(listSitemapSources(db, 'refresh').map((s) => [s.url, s]));
    assert.equal(stored.get(newShard)?.selected, false);
    assert.equal(stored.get(oldShard)?.selected, true);
  } finally {
    globalThis.fetch = original;
    db.close();
    await removeTempDir(dir);
  }
});

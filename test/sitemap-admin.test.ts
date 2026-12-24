import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import {
  getSite,
  insertSite,
  listSitemapSources,
  openDb,
  parseSiteConfig,
  sitemapStore,
  updateSiteConfig,
  upsertSitemapSources,
  type Db,
} from '../src/db.ts';
import { applyGlobalSettings, readGlobalSettings } from '../src/admin/globalSettings.ts';
import { applySiteSettings, readSiteSettings } from '../src/admin/siteSettings.ts';
import type { Backends, ScraperContext, SitemapSourceRecord } from '../src/contract.ts';
import { createMemorySitemapStore, discoverSitemapInventory } from '../src/extract/sitemap.ts';
import { makeTempDir, openTempDb, removeTempDir, siteRow } from './helpers.ts';

function src(url: string, over: Partial<SitemapSourceRecord> = {}): SitemapSourceRecord {
  return {
    url,
    origin: 'advertised',
    state: 'verified',
    kind: 'urlset',
    languages: ['en'],
    content: 'article',
    selected: false,
    selectionSource: 'auto',
    entryCount: 3,
    sampleCount: 3,
    lastVerifiedAt: 1_700_000_000_000,
    firstSeenAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
    ...over,
  };
}

async function isolatedConfig() {
  const dir = await makeTempDir();
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  const config = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  await writeFile(configPath, YAML.stringify(config), 'utf8');
  await writeFile(envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  return { dir, paths: { configPath, envPath }, config };
}

test('global sitemap languages default to en/de and are writable', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    assert.deepEqual(readGlobalSettings(paths).sitemapLanguages, ['en', 'de']);
    applyGlobalSettings({ sitemapLanguages: ['en', 'de', 'fr'] }, paths);
    assert.deepEqual(readGlobalSettings(paths).sitemapLanguages, ['en', 'de', 'fr']);
    assert.throws(
      () => applyGlobalSettings({ sitemapLanguages: ['english'] }, paths),
      /sitemapLanguages/,
    );
  } finally {
    await removeTempDir(dir);
  }
});

test('per-feed sitemap selection is explicit, persisted, and clearable', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    insertSite(db, {
      ...siteRow('generic'),
      config_json: JSON.stringify({
        template: 'generic',
        discovery: { sitemaps: ['https://generic.test/custom.xml'] },
      }),
      module_path: 'sites/generic.ts',
    });
    upsertSitemapSources(db, 'generic', [
      src('https://generic.test/custom.xml', { selected: true, selectionSource: 'user' }),
      src('https://generic.test/other.xml', { selected: false }),
    ]);
    const view = readSiteSettings(db, 'generic', config);
    const byUrl = new Map(view.sitemapSources.map((s) => [s.url, s]));
    assert.equal(byUrl.get('https://generic.test/custom.xml')?.selected, true);
    assert.equal(byUrl.get('https://generic.test/other.xml')?.selected, false);
    // Advertised + conventional sources are all visible, including ones not
    // yet stored (unverified/unselected).
    assert.ok(byUrl.has('https://generic.test/sitemap.xml'));

    applySiteSettings(db, 'generic', { sitemapSelected: ['https://generic.test/other.xml'] }, config);
    let stored = listSitemapSources(db, 'generic');
    assert.deepEqual(
      stored.filter((s) => s.selected).map((s) => s.url),
      ['https://generic.test/other.xml'],
    );
    assert.equal(stored.find((s) => s.url === 'https://generic.test/other.xml')?.selectionSource, 'user');

    // Unknown URLs are rejected before any other mutation.
    assert.throws(
      () =>
        applySiteSettings(
          db,
          'generic',
          { title: 'should not stick', sitemapSelected: ['https://generic.test/nope.xml'] },
          config,
        ),
      /sitemapSelected/,
    );
    assert.equal(getSite(db, 'generic')?.title, 'generic feed');

    applySiteSettings(db, 'generic', { sitemapSelected: null }, config);
    stored = listSitemapSources(db, 'generic');
    assert.equal(stored.some((s) => s.selected), false);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('admin renders sitemap sources with verification state and saved selection', async () => {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db: Db = openDb(config);
  try {
    insertSite(db, {
      ...siteRow('heise'),
      config_json: JSON.stringify({ template: 'generic' }),
      module_path: 'sites/heise.ts',
    });
    upsertSitemapSources(db, 'heise', [
      src('https://heise.test/sitemap-en.xml', { selected: true, selectionSource: 'user' }),
      src('https://heise.test/sitemap-fr.xml', { languages: ['fr'], selected: false }),
    ]);
    const app = createApp(db, config, { admin: { paths } });
    const login = await app.request('http://internal.test/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'adminpw' }),
    });
    assert.equal(login.status, 302);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const res = await app.request('http://internal.test/admin/sites/heise?tab=config', {
      headers: { cookie },
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /data-sitemap-sources/);
    assert.match(html, /name="sitemapSelected"/);
    assert.match(html, /sitemap-en\.xml/);
    assert.match(html, /sitemap-fr\.xml/);
    assert.match(html, /verified/);
    // The saved selection is rendered as a checked checkbox.
    const enTag = html.match(/<input[^>]*value="https:\/\/heise\.test\/sitemap-en\.xml"[^>]*>/)?.[0];
    assert.ok(enTag && /checked/.test(enTag));
    const frTag = html.match(/<input[^>]*value="https:\/\/heise\.test\/sitemap-fr\.xml"[^>]*>/)?.[0];
    assert.ok(frTag && !/checked/.test(frTag));

    const settings = await app.request('http://internal.test/admin/settings', { headers: { cookie } });
    assert.equal(settings.status, 200);
    assert.match(await settings.text(), /name="sitemapLanguages"/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('explicit user deselection survives the sitemap inventory bound and is not auto-reselected', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    insertSite(db, { ...siteRow('bounded'), config_json: '{}', module_path: 'sites/bounded.ts' });
    const userUrl = 'https://bounded.test/sitemap-user.xml';
    const now = Date.now();
    const records = [
      src(userUrl, {
        selected: false,
        selectionSource: 'user',
        lastSeenAt: now - 100_000,
        firstSeenAt: now - 100_000,
      }),
      ...Array.from({ length: 120 }, (_, i) =>
        src(`https://bounded.test/auto-${i}.xml`, {
          selected: false,
          selectionSource: 'auto',
          lastSeenAt: now + i,
          firstSeenAt: now + i,
        }),
      ),
    ];
    upsertSitemapSources(db, 'bounded', records);
    let stored = listSitemapSources(db, 'bounded');
    assert.equal(stored.find((r) => r.url === userUrl)?.selected, false);
    assert.equal(stored.find((r) => r.url === userUrl)?.selectionSource, 'user');

    const store = sitemapStore(db, 'bounded', 'setup');
    const backends: Backends = {
      plain: {
        async fetch(url) {
          if (url !== userUrl) throw new Error(`unexpected fetch ${url}`);
          return (
            '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
            '<url><loc>https://bounded.test/news/en/2026/10/01/story</loc></url></urlset>'
          );
        },
      },
      camofox: { async fetch() { throw new Error('camofox must not be used'); } },
      firecrawl: { async scrape() { throw new Error('firecrawl must not be used'); } },
    };
    const ctx: ScraperContext = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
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
    };
    const inventory = await discoverSitemapInventory({
      ctx,
      backends,
      section: { section: 'news', indexUrl: 'https://bounded.test/news' },
      config: { discovery: { sitemaps: [userUrl] } },
      store,
      languages: ['en', 'de'],
      autoSelect: true,
      now,
    });
    const rec = inventory.find((r) => r.url === userUrl);
    assert.equal(rec?.selected, false);
    assert.equal(rec?.selectionSource, 'user');
    stored = listSitemapSources(db, 'bounded');
    assert.equal(stored.find((r) => r.url === userUrl)?.selected, false);
    assert.equal(stored.find((r) => r.url === userUrl)?.selectionSource, 'user');
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('more than 100 selected sitemap sources survive one upsert', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    insertSite(db, { ...siteRow('many'), config_json: '{}', module_path: 'sites/many.ts' });
    const records = Array.from({ length: 105 }, (_, i) =>
      src(`https://many.test/sitemap-${i}.xml`, {
        selected: true,
        selectionSource: 'auto',
      }),
    );
    const store = sitemapStore(db, 'many', 'runtime');
    await store.upsertSources(records);
    assert.equal((await store.listSources()).filter((r) => r.selected).length, 105);
    const mem = createMemorySitemapStore([]);
    await mem.upsertSources(records);
    assert.equal((await mem.listSources()).filter((r) => r.selected).length, 105);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('SQLite sitemap store applies a >100-row deselection transition completely', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    insertSite(db, { ...siteRow('transition'), config_json: '{}', module_path: 'sites/transition.ts' });
    const store = sitemapStore(db, 'transition', 'runtime');
    const records = Array.from({ length: 105 }, (_, i) =>
      src(`https://transition.test/sitemap-${i}.xml`, {
        selected: true,
        selectionSource: 'auto',
      }),
    );
    await store.upsertSources(records);
    assert.equal((await store.listSources()).filter((r) => r.selected).length, 105);
    const current = await store.listSources();
    await store.upsertSources(current.map((r) => ({ ...r, selected: false })));
    assert.equal((await store.listSources()).filter((r) => r.selected).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('unchanged sitemapSelected on a title save preserves provenance and concurrent rows', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    insertSite(db, { ...siteRow('generic'), config_json: JSON.stringify({ template: 'generic' }), module_path: 'sites/generic.ts' });
    const selectedUrl = 'https://generic.test/sitemap-a.xml';
    const otherUrl = 'https://generic.test/sitemap-b.xml';
    const concurrentUrl = 'https://generic.test/sitemap-concurrent.xml';
    upsertSitemapSources(db, 'generic', [
      src(selectedUrl, { selected: true, selectionSource: 'auto' }),
      src(otherUrl, { selected: false, selectionSource: 'auto' }),
    ]);
    upsertSitemapSources(db, 'generic', [
      src(concurrentUrl, { selected: false, selectionSource: 'auto' }),
    ]);
    const config = structuredClone(DEFAULT_CONFIG);
    applySiteSettings(db, 'generic', { title: 'Renamed', sitemapSelected: [selectedUrl] }, config);
    const stored = new Map(listSitemapSources(db, 'generic').map((r) => [r.url, r]));
    assert.equal(stored.get(selectedUrl)?.selectionSource, 'auto');
    assert.equal(stored.get(selectedUrl)?.selected, true);
    assert.equal(stored.get(otherUrl)?.selectionSource, 'auto');
    const concurrent = stored.get(concurrentUrl);
    assert.ok(concurrent);
    assert.equal(concurrent?.selectionSource, 'auto');
    assert.equal(concurrent?.selected, false);
    assert.equal(getSite(db, 'generic')?.title, 'Renamed');
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('stale form sitemap selection changes mark only changed rows user-owned', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    insertSite(db, { ...siteRow('generic'), config_json: JSON.stringify({ template: 'generic' }), module_path: 'sites/generic.ts' });
    const a = 'https://generic.test/sitemap-a.xml';
    const b = 'https://generic.test/sitemap-b.xml';
    const c = 'https://generic.test/sitemap-c.xml';
    const d = 'https://generic.test/sitemap-d.xml';
    upsertSitemapSources(db, 'generic', [
      src(a, { selected: true, selectionSource: 'auto' }),
      src(b, { selected: false, selectionSource: 'auto' }),
      src(c, { selected: false, selectionSource: 'auto' }),
      src(d, { selected: true, selectionSource: 'auto' }),
    ]);
    const config = structuredClone(DEFAULT_CONFIG);
    applySiteSettings(db, 'generic', { sitemapSelected: [b, d] }, config);
    const stored = new Map(listSitemapSources(db, 'generic').map((r) => [r.url, r]));
    assert.equal(stored.get(a)?.selected, false);
    assert.equal(stored.get(a)?.selectionSource, 'user');
    assert.equal(stored.get(b)?.selected, true);
    assert.equal(stored.get(b)?.selectionSource, 'user');
    assert.equal(stored.get(c)?.selected, false);
    assert.equal(stored.get(c)?.selectionSource, 'auto');
    assert.equal(stored.get(d)?.selected, true);
    assert.equal(stored.get(d)?.selectionSource, 'auto');
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('an explicitly Admin-deselected sitemap row is not silently re-selected', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    insertSite(db, { ...siteRow('generic'), config_json: JSON.stringify({ template: 'generic' }), module_path: 'sites/generic.ts' });
    const url = 'https://generic.test/sitemap-a.xml';
    upsertSitemapSources(db, 'generic', [
      src(url, { selected: true, selectionSource: 'auto' }),
    ]);
    const config = structuredClone(DEFAULT_CONFIG);
    applySiteSettings(db, 'generic', { sitemapSelected: [] }, config);
    let row = listSitemapSources(db, 'generic').find((r) => r.url === url);
    assert.equal(row?.selected, false);
    assert.equal(row?.selectionSource, 'user');
    applySiteSettings(db, 'generic', { title: 'Unrelated' }, config);
    row = listSitemapSources(db, 'generic').find((r) => r.url === url);
    assert.equal(row?.selected, false);
    assert.equal(row?.selectionSource, 'user');
    applySiteSettings(db, 'generic', { title: 'Still unrelated', sitemapSelected: [] }, config);
    row = listSitemapSources(db, 'generic').find((r) => r.url === url);
    assert.equal(row?.selected, false);
    assert.equal(row?.selectionSource, 'user');
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('stale form sitemap selection delta preserves concurrently auto-selected rows', async () => {
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  try {
    insertSite(db, { ...siteRow('generic'), config_json: JSON.stringify({ template: 'generic' }), module_path: 'sites/generic.ts' });
    const a = 'https://generic.test/sitemap-a.xml';
    const concurrent = 'https://generic.test/sitemap-concurrent.xml';
    upsertSitemapSources(db, 'generic', [
      src(a, { selected: true, selectionSource: 'auto' }),
      src(concurrent, { selected: true, selectionSource: 'auto' }),
    ]);
    const config = structuredClone(DEFAULT_CONFIG);
    applySiteSettings(db, 'generic', {
      sitemapSelectionChanges: [{ url: a, selected: false }],
    }, config);
    const stored = new Map(listSitemapSources(db, 'generic').map((r) => [r.url, r]));
    assert.equal(stored.get(a)?.selected, false);
    assert.equal(stored.get(a)?.selectionSource, 'user');
    assert.equal(stored.get(concurrent)?.selected, true);
    assert.equal(stored.get(concurrent)?.selectionSource, 'auto');
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('an explicitly empty sitemap language list is rejected without mutating settings', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    applyGlobalSettings({ sitemapLanguages: ['en'] }, paths);
    assert.throws(
      () => applyGlobalSettings({ sitemapLanguages: [] }, paths),
      /at least one language/,
    );
    assert.deepEqual(readGlobalSettings(paths).sitemapLanguages, ['en']);
  } finally {
    await removeTempDir(dir);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../src/add.ts';
import { getSite, listSitemapSources } from '../src/db.ts';
import { ROOT } from '../src/logger.ts';
import { makeTempDir, openTempDb, removeTempDir } from './helpers.ts';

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

test('add inventories all advertised sources and preselects suitable English/German article sitemaps', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const host = 'https://addinv.test';
  const en = `${host}/sitemap-en.xml`;
  const de = `${host}/sitemap-de.xml`;
  const fr = `${host}/sitemap-fr.xml`;
  const video = `${host}/video-sitemap.xml`;
  const pages = `${host}/page-sitemap.xml`;
  const article = (name: string) =>
    `<html><head><title>${name}</title></head><body><article><p>${name} body text for the add-time validation parse.</p></article></body></html>`;
  const enEntries = ['en-a', 'en-b', 'en-c'].map((n) => ({
    loc: `${host}/news/2026/10/01/${n}`,
    lastmod: '2026-10-01',
  }));
  const stub = stubFetch((url) => {
    if (url === `${host}/robots.txt`) {
      return new Response(
        `User-agent: *\nDisallow:\nSitemap: ${en}\nSitemap: ${de}\nSitemap: ${fr}\nSitemap: ${video}\nSitemap: ${pages}\n`,
        { status: 200 },
      );
    }
    if (url === `${host}/news`) {
      return new Response(
        '<html><head><title>News</title></head><body><p>Latest</p></body></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (url === en) return new Response(urlset(enEntries), { status: 200 });
    if (url === de) {
      return new Response(
        urlset([{ loc: `${host}/news/2026/10/01/de-a`, lastmod: '2026-10-01' }]),
        { status: 200 },
      );
    }
    if (url === fr) {
      return new Response(
        urlset([{ loc: `${host}/news/2026/10/01/fr-a`, lastmod: '2026-10-01' }]),
        { status: 200 },
      );
    }
    if (url === video) {
      return new Response(urlset([{ loc: `${host}/video/clip-1` }]), { status: 200 });
    }
    if (url === pages) {
      return new Response(urlset([{ loc: `${host}/about/team` }]), { status: 200 });
    }
    if (url.startsWith(`${host}/news/2026/10/01/`)) {
      return new Response(article('Story'), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (
      url === `${host}/sitemap.xml` ||
      url === `${host}/sitemap_index.xml` ||
      url === `${host}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let siteId = '';
  try {
    const result = await add(db, config, `${host}/news`, 'Inventory');
    siteId = result.site;
    const selected = (result.sitemapSources ?? []).filter((s) => s.selected).map((s) => s.url);
    assert.deepEqual(selected.sort(), [de, en].sort());
    const byUrl = new Map((result.sitemapSources ?? []).map((s) => [s.url, s]));
    assert.equal(byUrl.get(fr)?.selected, false);
    assert.equal(byUrl.get(video)?.selected, false);
    assert.equal(byUrl.get(pages)?.selected, false);
    assert.equal(byUrl.get(en)?.state, 'verified');
    assert.equal(byUrl.get(de)?.state, 'verified');
    // Persisted per-feed selections are the runtime source of truth.
    const stored = listSitemapSources(db, siteId);
    assert.deepEqual(
      stored.filter((s) => s.selected).map((s) => s.url).sort(),
      [de, en].sort(),
    );
    const row = getSite(db, siteId);
    assert.ok(row);
    const cfg = JSON.parse(row.config_json) as { discovery?: { sitemaps?: string[] } };
    assert.deepEqual(cfg.discovery?.sitemaps, [en, de, fr, video, pages]);
  } finally {
    stub.restore();
    if (siteId) {
      rmSync(join(ROOT, 'sites', `${siteId}.ts`), { force: true });
      rmSync(join(ROOT, 'sites', `${siteId}.config.json`), { force: true });
    }
    db.close();
    await removeTempDir(dir);
  }
});

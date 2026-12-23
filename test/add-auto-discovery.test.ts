import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../src/logger.ts';
import { getSite, listSections } from '../src/db.ts';
import { makeTempDir, openTempDb, removeTempDir } from './helpers.ts';

/**
 * Regression guard for the removed Pi escalation: when auto-discovery finds
 * no candidates, `rssify add` must fail with an actionable error — never
 * launch a subprocess, never partially register a site — and the error must
 * distinguish "no sitemap.xml at all" from "sitemap present but it yielded
 * no usable candidates".
 *
 * The subprocess spy is installed on the CJS builtin BEFORE src/add.ts is
 * imported, so any `child_process.spawn` from the add path is recorded (and
 * fails the test) instead of executing.
 */
const nodeRequire = createRequire(import.meta.url);
const cp = nodeRequire('node:child_process') as typeof import('node:child_process');
const spawned: string[] = [];
cp.spawn = ((command: unknown) => {
  spawned.push(String(command));
  throw new Error(`SPY_SUBPROCESS_ATTEMPT ${String(command)}`);
}) as typeof cp.spawn;

const { add } = await import('../src/add.ts');

/** Stub globalThis.fetch (the boundary the robots-add tests use too):
 *  records every requested URL and delegates to `routes`. */
function stubFetch(routes: (url: string) => Response): {
  fetched: string[];
  restore: () => void;
} {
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

const HOMEPAGE_NO_ARTICLES =
  '<html><head><title>Empty Listing</title></head><body><p>Welcome to our site.</p></body></html>';

test('add fails actionably when discovery finds no candidates and no sitemap.xml — no subprocess, no partial registration', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const stub = stubFetch((url) => {
    if (url === 'https://nocands.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://nocands.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://nocands.test/sitemap.xml') return new Response('', { status: 404 });
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://nocands.test/news', 'No Candidates'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(msg, /auto-discovery could not register https:\/\/nocands\.test\/news/);
        // The sitemap distinction: no sitemap.xml at the origin at all.
        assert.match(msg, /the site publishes no \/sitemap\.xml/);
        assert.match(msg, /Nothing was registered/);
        // Actionable: the error tells the operator what to try.
        assert.match(msg, /Retry with a section URL that lists articles directly/);
        return true;
      },
    );
    // No subprocess was launched (the spy records + throws on any spawn).
    assert.deepEqual(spawned, []);
    // No partial registration: no DB rows, no generated module/sidecar files.
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    assert.deepEqual(db.prepare('SELECT section FROM sections').all(), []);
    assert.deepEqual(readdirSync(join(ROOT, 'sites')).filter((f) => f.startsWith('nocands')), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add distinguishes a present sitemap that yielded no usable candidates', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  // Every sitemap entry fails the article-shape filter: single-segment nav
  // root, non-article path shape, binary asset.
  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://emptymap.test/about</loc></url>
  <url><loc>https://emptymap.test/category/tech</loc></url>
  <url><loc>https://emptymap.test/images/logo.png</loc></url>
</urlset>`;
  const stub = stubFetch((url) => {
    if (url === 'https://emptymap.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://emptymap.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://emptymap.test/sitemap.xml') {
      return new Response(sitemapXml, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://emptymap.test/news', 'Empty Sitemap'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(msg, /auto-discovery could not register https:\/\/emptymap\.test\/news/);
        // The OTHER sitemap distinction: present, but no usable candidates.
        assert.match(msg, /\/sitemap\.xml exists but yielded no usable article URLs/);
        assert.match(msg, /Nothing was registered/);
        return true;
      },
    );
    assert.deepEqual(spawned, []);
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    assert.deepEqual(db.prepare('SELECT section FROM sections').all(), []);
    assert.deepEqual(readdirSync(join(ROOT, 'sites')).filter((f) => f.startsWith('emptymap')), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add reports sitemap candidates when the dry run fails after sitemap discovery', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://twocands.test/news/2026-08-12/alpha-story</loc></url>
  <url><loc>https://twocands.test/news/2026-08-13/beta-story</loc></url>
</urlset>`;
  const articleHtml =
    '<html><head><title>Alpha Story</title></head><body><article><p>Full article body text for the dry-run validation parse.</p></article></body></html>';
  const stub = stubFetch((url) => {
    if (url === 'https://twocands.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://twocands.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://twocands.test/sitemap.xml') {
      return new Response(sitemapXml, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (
      url === 'https://twocands.test/news/2026-08-12/alpha-story' ||
      url === 'https://twocands.test/news/2026-08-13/beta-story'
    ) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://twocands.test/news', 'Two Candidates'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(msg, /auto-discovery could not register https:\/\/twocands\.test\/news/);
        assert.match(msg, /\/sitemap\.xml yielded article candidates; the failure came after sitemap discovery/);
        assert.match(msg, /found only 2 candidate\(s\)/);
        assert.doesNotMatch(msg, /no verdict/);
        return true;
      },
    );
    assert.deepEqual(spawned, []);
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    assert.deepEqual(readdirSync(join(ROOT, 'sites')).filter((f) => f.startsWith('twocands')), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('generic add still registers a site end-to-end when discovery finds candidates', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const homepage = `<html><head><title>Ok Site News</title></head><body>
<a href="/news/2026-08-12/alpha-story">A substantial headline about payment technology</a>
<a href="/news/2026-08-13/beta-story">Another substantial headline about markets today</a>
<a href="/news/2026-08-14/gamma-story">Third substantial headline about banking news</a>
</body></html>`;
  const articleHtml =
    '<html><head><title>Alpha Story</title></head><body><article><p>Full article body text for the dry-run validation parse.</p></article></body></html>';
  const stub = stubFetch((url) => {
    if (url === 'https://oksite.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://oksite.test/news') {
      return new Response(homepage, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === 'https://oksite.test/sitemap.xml') return new Response('', { status: 404 });
    if (
      url === 'https://oksite.test/news/2026-08-12/alpha-story' ||
      url === 'https://oksite.test/news/2026-08-13/beta-story' ||
      url === 'https://oksite.test/news/2026-08-14/gamma-story'
    ) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let resultSite = '';
  try {
    const result = await add(db, config, 'https://oksite.test/news', 'Ok Site');
    resultSite = result.site;
    assert.match(result.site, /^oksite/);
    assert.equal(result.newDomain, true);
    assert.equal(result.section, 'news');
    const site = getSite(db, result.site);
    assert.ok(site);
    assert.equal(site!.module_path, `sites/${result.site}.ts`);
    assert.ok(listSections(db, result.site).some((s) => s.section === 'news'));
    assert.ok(result.log.some((l) => l.includes('Registered site')));
    assert.deepEqual(spawned, []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    // Remove the generated module/sidecar of this run (they live in the real
    // ROOT/sites, which is git-ignored but must not leak between tests).
    if (resultSite) {
      rmSync(join(ROOT, `sites/${resultSite}.ts`), { force: true });
      rmSync(join(ROOT, `sites/${resultSite}.config.json`), { force: true });
    }
  }
});

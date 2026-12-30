import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readdirSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { ROOT } from '../src/logger.ts';
import { getSite, insertSection, insertSite, listSections, listSitemapSources, openDb, sitemapBackoffGet, sitemapBackoffSet, updateSiteConfig, updateSitemapSourceSelections, upsertSitemapSources } from '../src/db.ts';
import { runSiteScrape } from '../src/scraper.ts';
import { getAddJob, startAdd } from '../src/admin/addJobs.ts';
import { makeTempDir, openTempDb, removeTempDir, sectionRow, siteRow } from './helpers.ts';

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
 *  records every requested URL (and the firecrawl POST body's target url)
 *  and delegates to `routes`. */
function stubFetch(routes: (url: string, target?: string) => Response | Promise<Response>): {
  fetched: string[];
  restore: () => void;
} {
  const original = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    fetched.push(url);
    let target: string | undefined;
    if (typeof init?.body === 'string') {
      try {
        const parsed = JSON.parse(init.body) as { url?: unknown };
        if (typeof parsed.url === 'string') target = parsed.url;
      } catch {
        // not a JSON body — no target to route on
      }
    }
    return await routes(url, target);
  }) as typeof fetch;
  return { fetched, restore: () => void (globalThis.fetch = original) };
}

async function runOneDelayPerFetch<T>(
  start: () => Promise<T>,
  fetched: string[],
  delayMs: number,
): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { due: now + Number(ms ?? 0), fn: () => fn(...args) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    timers.delete(Number(id));
  }) as typeof clearTimeout;

  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const waitFor = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 10000 && !condition(); i++) await flush();
    assert.ok(condition(), 'timed out waiting for the next pacing timer');
  };
  const earliestTimer = (): [number, { due: number; fn: () => void }] | undefined => {
    let earliest: [number, { due: number; fn: () => void }] | undefined;
    for (const entry of timers) {
      if (!earliest || entry[1].due < earliest[1].due) earliest = entry;
    }
    return earliest;
  };

  let settled = false;
  let result!: T;
  let failure: unknown;
  const promise = start();
  promise.then(
    (value) => { result = value; settled = true; },
    (error) => { failure = error; settled = true; },
  );
  try {
    let completed = 0;
    await waitFor(() => timers.size > 0 || settled);
    assert.equal(settled, false, 'add completed before its first pacing delay');
    assert.equal(fetched.length, 0, 'first request dispatched before its pacing delay');
    let dispatches = 0;
    while (!settled) {
      await waitFor(() => timers.size > 0 || settled);
      assert.equal(fetched.length, completed, 'request dispatched between pacing boundaries');
      if (settled) break;
      const timer = earliestTimer();
      assert.ok(timer, 'expected a pending pacing timer');
      const [id, entry] = timer;
      assert.equal(entry.due - now, delayMs, `expected a ${delayMs}ms pacing delay`);
      now = entry.due - 1;
      assert.equal(fetched.length, completed, `request dispatched before ${delayMs}ms pacing delay`);
      now = entry.due;
      timers.delete(id);
      entry.fn();
      await flush();
      completed++;
      assert.equal(
        fetched.length,
        completed,
        `expected exactly one request at the ${delayMs}ms pacing boundary`,
      );
      dispatches++;
      assert.ok(dispatches < 100, 'pacing loop did not converge');
    }
    assert.equal(fetched.length, completed, 'request dispatched without pacing');
    if (failure) throw failure;
    return result;
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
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
    if (
      url === 'https://nocands.test/sitemap.xml' ||
      url === 'https://nocands.test/sitemap_index.xml' ||
      url === 'https://nocands.test/wp-sitemap.xml'
    ) {
      return new Response('', { status: 404 });
    }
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
    if (
      url === 'https://emptymap.test/sitemap_index.xml' ||
      url === 'https://emptymap.test/wp-sitemap.xml'
    ) {
      return new Response('', { status: 404 });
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

test('add attributes an unusable /sitemap.xml when later conventional probes are absent', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const stub = stubFetch((url) => {
    if (url === 'https://mixed.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://mixed.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://mixed.test/sitemap.xml') return new Response('boom', { status: 500 });
    if (
      url === 'https://mixed.test/sitemap_index.xml' ||
      url === 'https://mixed.test/wp-sitemap.xml'
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://mixed.test/news', 'Mixed'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(msg, /https:\/\/mixed\.test\/sitemap\.xml exists but could not be used for discovery/);
        assert.doesNotMatch(msg, /the site publishes no \/sitemap\.xml/);
        return true;
      },
    );
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add attributes an empty /sitemap_index.xml when /sitemap.xml is absent', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://indexempty.test/about</loc></url>
  <url><loc>https://indexempty.test/category/tech</loc></url>
</urlset>`;
  const stub = stubFetch((url) => {
    if (url === 'https://indexempty.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://indexempty.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://indexempty.test/sitemap.xml') return new Response('', { status: 404 });
    if (url === 'https://indexempty.test/sitemap_index.xml') {
      return new Response(indexXml, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (url === 'https://indexempty.test/wp-sitemap.xml') return new Response('', { status: 404 });
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://indexempty.test/news', 'Index Empty'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(
          msg,
          /https:\/\/indexempty\.test\/sitemap_index\.xml exists but yielded no usable article URLs for this section/,
        );
        assert.doesNotMatch(msg, /\/sitemap\.xml exists/);
        assert.doesNotMatch(msg, /the site publishes no \/sitemap\.xml/);
        return true;
      },
    );
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add attributes an empty advertised sitemap to its advertised URL', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const customXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://advhint.test/category/tech</loc></url>
</urlset>`;
  const stub = stubFetch((url) => {
    if (url === 'https://advhint.test/robots.txt') {
      return new Response(
        'User-agent: *\nDisallow:\nSitemap: https://advhint.test/custom-sitemap.xml\n',
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    }
    if (url === 'https://advhint.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://advhint.test/custom-sitemap.xml') {
      return new Response(customXml, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (
      url === 'https://advhint.test/sitemap.xml' ||
      url === 'https://advhint.test/sitemap_index.xml' ||
      url === 'https://advhint.test/wp-sitemap.xml'
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://advhint.test/news', 'Adv Hint'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(
          msg,
          /https:\/\/advhint\.test\/custom-sitemap\.xml exists but yielded no usable article URLs for this section/,
        );
        assert.doesNotMatch(msg, /the site publishes no \/sitemap\.xml/);
        return true;
      },
    );
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add reports sitemap throttling and blocks preflight until the host cooldown expires', async (t) => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const stub = stubFetch((url) => {
    if (url === 'https://other.test/robots.txt') {
      return new Response('User-agent: *\nDisallow: /news', { status: 200 });
    }
    if (url === 'https://throttled.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://throttled.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url === 'https://throttled.test/sitemap.xml') {
      return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '60' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://throttled.test/news', 'Throttled'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(msg, /https:\/\/throttled\.test\/sitemap\.xml answered HTTP 429/);
        assert.doesNotMatch(msg, /no verdict/);
        return true;
      },
    );
    const until = sitemapBackoffGet(db, 'throttled.test');
    assert.ok(until > Date.now());
    const retryAt = new Date(until).toISOString();
    const requestsBeforeRetry = stub.fetched.length;
    const url = 'https://throttled.test/news';
    assert.deepEqual(startAdd(db, config, url, 'Throttled', true), { status: 'started' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const job = getAddJob(url);
    assert.equal(job?.state, 'failed');
    assert.ok(job.error?.includes(`retry at or after ${retryAt}`));
    assert.ok(job.log.some((line) => line.includes(`retryAt=${retryAt}`)));
    assert.deepEqual(stub.fetched.slice(requestsBeforeRetry), []);

    await assert.rejects(add(db, config, 'https://other.test/news', 'Other'), /robots\.txt/);
    assert.deepEqual(stub.fetched.slice(requestsBeforeRetry), ['https://other.test/robots.txt']);

    t.mock.timers.enable({ apis: ['Date'], now: until });
    await assert.rejects(add(db, config, url, 'Throttled'), /answered HTTP 429/);
    assert.equal(stub.fetched[requestsBeforeRetry + 1], 'https://throttled.test/robots.txt');
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add classifies an off-origin persisted sitemap verdict', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const stub = stubFetch((url) => {
    if (url === 'https://offsitemap.test/robots.txt') {
      return new Response(
        'User-agent: *\nDisallow:\nSitemap: https://evil.test/offsite.xml\n',
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    }
    if (url === 'https://offsitemap.test/news') {
      return new Response(HOMEPAGE_NO_ARTICLES, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (
      url === 'https://offsitemap.test/sitemap.xml' ||
      url === 'https://offsitemap.test/sitemap_index.xml' ||
      url === 'https://offsitemap.test/wp-sitemap.xml'
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://offsitemap.test/news', 'Offsite'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        assert.match(
          msg,
          /the persisted sitemap https:\/\/evil\.test\/offsite\.xml was skipped because it is not same-origin/,
        );
        assert.doesNotMatch(msg, /no verdict/);
        return true;
      },
    );
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('YAML null engine priority and Firecrawl base URL fail before any outbound request', async () => {
  const cases = [
    {
      label: 'null engine priority',
      yaml: 'defaults:\n  engine: plain\n  engine_priority: null\n',
      checkConfig: (config: ReturnType<typeof loadConfig>) => {
        assert.equal(config.defaults.engine_priority as unknown, null);
      },
      setting: /defaults\.engine_priority/,
    },
    {
      label: 'null Firecrawl base URL with a key',
      yaml: 'backends:\n  firecrawl:\n    api_key: test-key\n    base_url: null\ndefaults:\n  engine: firecrawl\n  engine_priority:\n    - firecrawl\n',
      checkConfig: (config: ReturnType<typeof loadConfig>) => {
        assert.equal(config.backends.firecrawl.base_url as unknown, null);
      },
      setting: /No configured article engine/,
    },
    {
      label: 'null engine with empty priority list',
      yaml: 'defaults:\n  engine: null\n  engine_priority: []\n',
      checkConfig: (config: ReturnType<typeof loadConfig>) => {
        assert.equal(config.defaults.engine as unknown, null);
      },
      setting: /defaults\.engine/,
    },
  ];
  for (const entry of cases) {
    const host = `yaml-null-${randomUUID().slice(0, 8)}.test`;
    const dir = await makeTempDir();
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(
      configPath,
      `${entry.yaml}storage:\n  db_path: ${JSON.stringify(join(dir, 'state.sqlite'))}\n  data_dir: ${JSON.stringify(join(dir, 'data'))}\n`,
      'utf8',
    );
    const config = loadConfig({ configPath, envPath });
    entry.checkConfig(config);
    const db = openDb(config);
    const stub = stubFetch(() => {
      throw new Error('unexpected outbound request');
    });
    try {
      await assert.rejects(
        add(db, config, `https://${host}/news`, 'YAML Null'),
        (e: unknown) => {
          assert.match(String((e as Error).message), entry.setting);
          return true;
        },
      );
      assert.deepEqual(stub.fetched, []);
      assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    } finally {
      stub.restore();
      db.close();
      await removeTempDir(dir);
    }
  }
});

test('add skips excluded candidates before plain fetch or provider fallback', async () => {
  const host = `excluded-add-${randomUUID().slice(0, 8)}.test`;
  const origin = `https://${host}`;
  const excludedUrl = `${origin}/news/2026-08-12/excluded-story?token=secret`;
  const articleLinks = ['alpha', 'beta'].map((slug) => `${origin}/news/2026-08-12/${slug}-story`);
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain', 'firecrawl'] });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  config.defaults.skip_url_patterns = [`${host}/news/2026-08-12/excluded-*`];
  const homepage = `<html><head><title>Excluded Add</title></head><body>
<a href="${excludedUrl}">A substantial headline about payment technology</a>
${articleLinks.map((u) => `<a href="${u}">A substantial headline about markets today</a>`).join('')}
</body></html>`;
  const articleHtml = '<html><head><title>Alpha Story</title></head><body><article><p>Full article body text for the dry-run validation parse.</p></article></body></html>';
  const plainArticleFetches: string[] = [];
  const firecrawlTargets: string[] = [];
  const stub = stubFetch((url, target) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === origin || url === `${origin}/` || url === `${origin}/news`) {
      return new Response(homepage, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      firecrawlTargets.push(String(target));
      return Response.json({ data: { rawHtml: articleHtml, metadata: {} } });
    }
    if (articleLinks.includes(url)) {
      plainArticleFetches.push(url);
      return new Response('', { status: 403 });
    }
    if (url === excludedUrl) {
      plainArticleFetches.push(url);
      return new Response('', { status: 403 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let site = '';
  try {
    const result = await add(db, config, `${origin}/news`, 'Excluded Add');
    site = result.site;
    assert.match(result.site, /^excluded-add-/);
    assert.ok(!plainArticleFetches.includes(excludedUrl));
    assert.ok(!firecrawlTargets.includes(excludedUrl));
    assert.ok(!stub.fetched.includes(excludedUrl));
    assert.deepEqual(firecrawlTargets, [articleLinks[0]]);
    assert.ok(result.log.every((line) => !line.includes(excludedUrl)));
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (site) {
      rmSync(join(ROOT, `sites/${site}.ts`), { force: true });
      rmSync(join(ROOT, `sites/${site}.config.json`), { force: true });
    }
  }
});

test('section add keeps saved article policy and ignores conflicting sidecar policy', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `section-policy-${id}.test`;
  const origin = `https://${host}`;
  const blockedHost = `blocked-${id}.test`;
  const excludedSkipUrl = `${origin}/news/excluded-story?token=secret`;
  const excludedBlacklistUrl = `https://${blockedHost}/news/blocked`;
  const allowedUrl = `${origin}/news/allowed-story`;
  const articleHtml = `<html><head><title>Allowed Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const ident = `fm-section-policy-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const sidecarPath = `sites/${ident}.config.json`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, {
    engine: 'plain',
    engine_priority: ['plain'],
    url_blacklist: [blockedHost],
    skip_url_patterns: [`${host}/news/excluded-*`],
  });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [
    { url: '${excludedSkipUrl}', hintTitle: 'Excluded skip' },
    { url: '${excludedBlacklistUrl}', hintTitle: 'Excluded blacklist' },
    { url: '${allowedUrl}', hintTitle: 'Allowed' },
  ];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const plainFetches: string[] = [];
  const firecrawlTargets: string[] = [];
  const stub = stubFetch((url, target) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml` ||
      url === `${origin}/extra` ||
      url === `${origin}/news`
    ) {
      return new Response('', { status: 404 });
    }
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      firecrawlTargets.push(String(target));
      return Response.json({ data: { html: articleHtml, metadata: {} } });
    }
    if (
      url === excludedSkipUrl ||
      url === excludedBlacklistUrl ||
      url === allowedUrl
    ) {
      plainFetches.push(url);
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let createdModule = false;
  let createdSidecar = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    createdModule = true;
    await writeFile(
      sidecarPath,
      JSON.stringify({
        title: 'Saved feed',
        template: 'generic',
        extract: { mode: 'auto', enginePriority: ['firecrawl'], urlBlacklist: [], skipUrlPatterns: [] },
      }),
      { encoding: 'utf8', flag: 'wx' },
    );
    createdSidecar = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    const result = await add(db, config, `${origin}/extra`, undefined);
    assert.equal(result.section, 'extra');
    assert.ok(!plainFetches.includes(excludedSkipUrl));
    assert.ok(!plainFetches.includes(excludedBlacklistUrl));
    assert.ok(!stub.fetched.includes(excludedSkipUrl));
    assert.ok(!stub.fetched.includes(excludedBlacklistUrl));
    assert.deepEqual(firecrawlTargets, []);
    assert.ok(plainFetches.includes(allowedUrl));
    const saved = getSite(db, ident)!;
    const savedCfg = JSON.parse(saved.config_json) as { extract?: Record<string, unknown> };
    const savedExtract = savedCfg.extract ?? {};
    assert.equal('enginePriority' in savedExtract, false);
    assert.equal('urlBlacklist' in savedExtract, false);
    assert.equal('url_blacklist' in savedExtract, false);
    assert.equal('skipUrlPatterns' in savedExtract, false);
    assert.equal('skip_url_patterns' in savedExtract, false);

    plainFetches.length = 0;
    stub.fetched.length = 0;
    const scrape = await runSiteScrape(db, config, ident);
    assert.ok((scrape?.newItems ?? 0) >= 1);
    assert.ok(!plainFetches.includes(excludedSkipUrl));
    assert.ok(!plainFetches.includes(excludedBlacklistUrl));
    assert.ok(!stub.fetched.includes(excludedSkipUrl));
    assert.ok(!stub.fetched.includes(excludedBlacklistUrl));
    assert.deepEqual(firecrawlTargets, []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (createdModule) rmSync(join(ROOT, modulePath), { force: true });
    if (createdSidecar) rmSync(join(ROOT, sidecarPath), { force: true });
  }
});

test('add rejects invalid explicit article priorities without leaking values or dispatching', async () => {
  const secret = 'synthetic-add-secret-456';
  const cases = [
    {
      label: 'expanded secret in defaults.engine_priority',
      setup: (config: ReturnType<typeof openTempDb>['config']) => {
        config.defaults.engine = 'plain';
        config.defaults.engine_priority = [secret as never];
      },
      setting: /defaults\.engine_priority/,
      leaked: new RegExp(secret),
    },
    {
      label: 'malformed nested priority with a configured backend',
      setup: (config: ReturnType<typeof openTempDb>['config']) => {
        config.defaults.engine = 'plain';
        config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
        config.defaults.engine_priority = [['firecrawl']] as never;
      },
      setting: /defaults\.engine_priority/,
      leaked: null,
    },
    {
      label: 'scalar defaults.engine_priority',
      setup: (config: ReturnType<typeof openTempDb>['config']) => {
        config.defaults.engine = 'plain';
        config.defaults.engine_priority = `${secret}-scalar` as never;
      },
      setting: /defaults\.engine_priority/,
      leaked: new RegExp(`${secret}-scalar`),
    },
  ];
  for (const entry of cases) {
    const host = `invalid-priority-${randomUUID().slice(0, 8)}.test`;
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    entry.setup(config);
    const stub = stubFetch(() => {
      throw new Error('unexpected outbound request');
    });
    try {
      await assert.rejects(
        add(db, config, `https://${host}/news`, 'Invalid Priority'),
        (e: unknown) => {
          const msg = String((e as Error).message);
          assert.match(msg, /No configured article engine/);
          assert.match(msg, entry.setting);
          if (entry.leaked) assert.doesNotMatch(msg, entry.leaked);
          return true;
        },
      );
      assert.deepEqual(stub.fetched, []);
      assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    } finally {
      stub.restore();
      db.close();
      await removeTempDir(dir);
    }
  }
});

test('add stops article engine fallback when a publisher 429 defers the candidate', async () => {
  for (const retryAfter of ['1', '0']) {
    const host = `defer-add-${retryAfter}-${randomUUID().slice(0, 8)}.test`;
    const origin = `https://${host}`;
    const articleUrl = `${origin}/news/2026-08-12/alpha-story`;
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain', 'firecrawl'] });
    config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
    config.backends.firecrawl.api_key = '';
    config.defaults.skip_url_patterns = [`${host}/news/2026-08-12/excluded-*`];
    const excludedLinks = ['alpha', 'beta'].map(
      (slug) => `${origin}/news/2026-08-12/excluded-${slug}`,
    );
    const homepage = `<html><head><title>Deferred Add</title></head><body>
<a href="${articleUrl}">A substantial headline about payment technology</a>
${excludedLinks.map((u) => `<a href="${u}">An excluded headline about markets today</a>`).join('')}
</body></html>`;
    const articleHtml = '<html><head><title>Alpha Story</title></head><body><article><p>Full article body text for the dry-run validation parse.</p></article></body></html>';
    const plainArticleRequests: string[] = [];
    const firecrawlTargets: string[] = [];
    const stub = stubFetch((url, target) => {
      if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
      if (url === origin || url === `${origin}/` || url === `${origin}/news`) {
        return new Response(homepage, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (
        url === `${origin}/sitemap.xml` ||
        url === `${origin}/sitemap_index.xml` ||
        url === `${origin}/wp-sitemap.xml`
      ) {
        return new Response('', { status: 404 });
      }
      if (url === articleUrl) {
        plainArticleRequests.push(url);
        return new Response('', { status: 429, headers: { 'retry-after': retryAfter } });
      }
      if (url === 'http://firecrawl.test:3002/v2/scrape') {
        firecrawlTargets.push(String(target));
        return Response.json({ data: { html: articleHtml, metadata: {} } });
      }
      throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
    });
    try {
      await assert.rejects(
        add(db, config, `${origin}/news`, 'Deferred Add'),
        /parse failed for the first candidates/,
      );
      assert.equal(plainArticleRequests.length, 2, retryAfter);
      assert.deepEqual(firecrawlTargets, []);
      assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    } finally {
      stub.restore();
      db.close();
      await removeTempDir(dir);
    }
  }
});

test('section add stops on conflicting article policy edits in flight', async () => {
  const cases: Array<{
    label: string;
    initialExtract: Record<string, unknown>;
    editedExtract: Record<string, unknown>;
    setupConfig: (config: ReturnType<typeof openTempDb>['config']) => void;
    candidate: (origin: string) => string;
  }> = [
    {
      label: 'engine priority reset during add',
      initialExtract: { mode: 'auto', enginePriority: ['firecrawl'] },
      editedExtract: { mode: 'auto' },
      setupConfig: (config: ReturnType<typeof openTempDb>['config']) => {
        config.defaults.engine = 'plain';
        config.defaults.engine_priority = ['plain'];
        config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
        config.backends.firecrawl.api_key = '';
      },
      candidate: (origin: string) => `${origin}/news/2026-08-12/alpha-story`,
    },
    {
      label: 'URL block added during add',
      initialExtract: { mode: 'auto' },
      editedExtract: { mode: 'auto', skipUrlPatterns: [] },
      setupConfig: (config: ReturnType<typeof openTempDb>['config']) => {
        config.defaults.engine = 'plain';
        config.defaults.engine_priority = ['plain'];
      },
      candidate: (origin: string) => `${origin}/news/2026-08-12/excluded-story?token=secret`,
    },
  ];
  for (const entry of cases) {
    const id = randomUUID().slice(0, 8);
    const host = `in-flight-policy-${id}.test`;
    const origin = `https://${host}`;
    const candidateUrl = entry.candidate(origin);
    if (entry.label === 'URL block added during add') {
      entry.editedExtract.skipUrlPatterns = [`${host}/news/2026-08-12/excluded-*`];
    }
    const ident = `fm-inflight-policy-${id}`;
    const modulePath = `sites/${ident}.ts`;
    const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    entry.setupConfig(config);
    const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
    let releaseRobots!: () => void;
    const robotsGate = new Promise<void>((resolve) => { releaseRobots = resolve; });
    let markRobotsStarted!: () => void;
    const robotsStarted = new Promise<void>((resolve) => { markRobotsStarted = resolve; });
    const articleFetches: string[] = [];
    const firecrawlTargets: string[] = [];
    const stub = stubFetch(async (url, target) => {
      if (url === `${origin}/robots.txt`) {
        markRobotsStarted();
        await robotsGate;
        return new Response('', { status: 404 });
      }
      if (url === 'http://firecrawl.test:3002/v2/scrape') {
        firecrawlTargets.push(String(target));
        return Response.json({ data: { html: articleHtml, metadata: {} } });
      }
      if (url === candidateUrl) {
        articleFetches.push(url);
        return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (
        url === `${origin}/sitemap.xml` ||
        url === `${origin}/sitemap_index.xml` ||
        url === `${origin}/wp-sitemap.xml`
      ) {
        return new Response('', { status: 404 });
      }
      throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
    });
    let created = false;
    try {
      await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
      created = true;
      insertSite(db, {
        ...siteRow(ident),
        url: origin,
        config_json: JSON.stringify({ template: 'generic', extract: entry.initialExtract }),
        module_path: modulePath,
      });
      insertSection(db, sectionRow(ident, 'news'));
      const pending = add(db, config, `${origin}/extra`);
      await robotsStarted;
      updateSiteConfig(db, ident, JSON.stringify({ template: 'generic', extract: entry.editedExtract }));
      releaseRobots();
      await assert.rejects(pending, /article policy for site .* changed while adding the section/);
      assert.deepEqual(articleFetches, []);
      assert.deepEqual(firecrawlTargets, []);
      const saved = JSON.parse(getSite(db, ident)!.config_json) as { extract: Record<string, unknown> };
      assert.deepEqual(saved.extract, entry.editedExtract);
      assert.deepEqual(listSections(db, ident).map((s) => s.section), ['news']);
    } finally {
      releaseRobots();
      stub.restore();
      db.close();
      await removeTempDir(dir);
      if (created) rmSync(join(ROOT, modulePath), { force: true });
    }
  }
});

test('section add preserves concurrent non-policy settings at commit', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `inflight-settings-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-inflight-settings-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  let releaseRobots!: () => void;
  const robotsGate = new Promise<void>((resolve) => { releaseRobots = resolve; });
  let markRobotsStarted!: () => void;
  const robotsStarted = new Promise<void>((resolve) => { markRobotsStarted = resolve; });
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) {
      markRobotsStarted();
      await robotsGate;
      return new Response('', { status: 404 });
    }
    if (url === candidateUrl) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    const pending = add(db, config, `${origin}/extra`);
    await robotsStarted;
    const edited = {
      template: 'generic',
      extract: { mode: 'auto' },
      scrape_delay: { lower_sec: 7, upper_sec: 9 },
      wait_ms: 250,
    };
    updateSiteConfig(db, ident, JSON.stringify(edited));
    releaseRobots();
    await pending;
    const saved = JSON.parse(getSite(db, ident)!.config_json) as {
      template: string;
      extract: Record<string, unknown>;
      scrape_delay: { lower_sec: number; upper_sec: number };
      wait_ms: number;
    };
    assert.equal(saved.template, 'generic');
    assert.deepEqual(saved.extract, { mode: 'auto' });
    assert.deepEqual(saved.scrape_delay, { lower_sec: 7, upper_sec: 9 });
    assert.equal(saved.wait_ms, 250);
    assert.deepEqual(listSections(db, ident).map((s) => s.section), ['news', 'extra']);
  } finally {
    releaseRobots();
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add preserves concurrent sitemap selections and rows at commit', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `inflight-sitemaps-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-inflight-sitemaps-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const oldSitemapUrl = `${origin}/old-sitemap.xml`;
  const concurrentUrl = `${origin}/concurrent-sitemap.xml`;
  let updated = false;
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === candidateUrl) {
      if (!updated) {
        updated = true;
        updateSitemapSourceSelections(db, ident, [
          { url: oldSitemapUrl, selected: false, selectionSource: 'user' },
        ]);
        upsertSitemapSources(db, ident, [
          {
            url: concurrentUrl,
            origin: 'advertised',
            state: 'verified',
            kind: 'urlset',
            languages: ['en'],
            content: 'article',
            selected: true,
            selectionSource: 'user',
            entryCount: 1,
            sampleCount: 1,
            lastVerifiedAt: 1,
            firstSeenAt: 1,
            lastSeenAt: 1,
          },
        ]);
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml` ||
      url === oldSitemapUrl ||
      url === concurrentUrl
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    upsertSitemapSources(db, ident, [
      {
        url: oldSitemapUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 1,
        sampleCount: 1,
        lastVerifiedAt: 1,
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
    ]);
    const result = await add(db, config, `${origin}/extra`);
    assert.equal(result.sitemapSources?.find((s) => s.url === oldSitemapUrl)?.selected, false);
    assert.equal(result.sitemapSources?.find((s) => s.url === concurrentUrl)?.selected, true);
    const saved = new Map(listSitemapSources(db, ident).map((s) => [s.url, s]));
    assert.equal(saved.get(oldSitemapUrl)?.selected, false);
    assert.equal(saved.get(concurrentUrl)?.selected, true);
    assert.equal(saved.get(concurrentUrl)?.selectionSource, 'user');
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add applies the live sitemap selection to newly qualified sources', async () => {
  for (const entry of [
    { label: 'unchecked during add', initialSelected: true, liveSelected: false, expectedNewSelected: false },
    { label: 'checked during add', initialSelected: false, liveSelected: true, expectedNewSelected: true },
  ]) {
    const id = randomUUID().slice(0, 8);
    const host = `live-selection-${id}.test`;
    const origin = `https://${host}`;
    const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
    const oldSitemapUrl = `${origin}/old-sitemap.xml`;
    const newSitemapUrl = `${origin}/sitemap.xml`;
    const ident = `fm-live-selection-${id}`;
    const modulePath = `sites/${ident}.ts`;
    const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
    const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
    const sitemapXml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/news/2026-08-12/beta-story</loc><lastmod>2026-08-12</lastmod></url></urlset>`;
    let updated = false;
    const stub = stubFetch(async (url) => {
      if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
      if (url === `${origin}/extra`) return new Response('');
      if (url === candidateUrl) {
        if (!updated) {
          updated = true;
          updateSitemapSourceSelections(db, ident, [
            { url: oldSitemapUrl, selected: entry.liveSelected, selectionSource: 'user' },
          ]);
        }
        return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (url === newSitemapUrl) {
        return new Response(sitemapXml, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (
        url === `${origin}/sitemap_index.xml` ||
        url === `${origin}/wp-sitemap.xml` ||
        url === oldSitemapUrl
      ) {
        return new Response('', { status: 404 });
      }
      throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
    });
    let created = false;
    try {
      await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
      created = true;
      insertSite(db, {
        ...siteRow(ident),
        url: origin,
        config_json: JSON.stringify({
          template: 'generic', extract: { mode: 'auto' },
          scrape_delay: { lower_sec: 0.002, upper_sec: 0.002 },
        }),
        module_path: modulePath,
      });
      insertSection(db, sectionRow(ident, 'news'));
      upsertSitemapSources(db, ident, [
        {
          url: oldSitemapUrl,
          origin: 'advertised',
          state: 'verified',
          kind: 'urlset',
          languages: ['en'],
          content: 'article',
          selected: entry.initialSelected,
          selectionSource: 'user',
          entryCount: 1,
          sampleCount: 1,
          lastVerifiedAt: 1,
          firstSeenAt: 1,
          lastSeenAt: 1,
        },
      ]);
      const until = Date.now() + 60_000;
      sitemapBackoffSet(db, host, until);
      await assert.rejects(add(db, config, `${origin}/extra`), /sitemap cooldown/);
      assert.deepEqual(stub.fetched, []);
      db.prepare('DELETE FROM sitemap_backoff WHERE host=?').run(host);

      const result = await runOneDelayPerFetch(() => add(db, config, `${origin}/extra`), stub.fetched, 2);
      assert.equal(result.newDomain, false);
      assert.equal(result.section, 'extra');
      assert.deepEqual(stub.fetched.slice(0, 3), [`${origin}/robots.txt`, `${origin}/extra`, candidateUrl]);
      const pacing = result.log.filter((line) => line.includes('rate-limit: sleeping before request'));
      assert.equal(pacing.length, stub.fetched.length);
      assert.ok(pacing.every((line) => line.includes('delayMs=2 ')));
      assert.equal(
        result.sitemapSources?.find((s) => s.url === newSitemapUrl)?.selected,
        entry.expectedNewSelected,
        entry.label,
      );
      const saved = new Map(listSitemapSources(db, ident).map((s) => [s.url, s]));
      assert.equal(saved.get(newSitemapUrl)?.selected, entry.expectedNewSelected, entry.label);
      const expectedSelectedCount = (entry.liveSelected ? 1 : 0) + (entry.expectedNewSelected ? 1 : 0);
      assert.equal(
        result.log.some((line) => /sitemap sources: .* \d+ selected/.test(line) &&
          line.includes(`${expectedSelectedCount} selected`)),
        true,
        entry.label,
      );
    } finally {
      stub.restore();
      db.close();
      await removeTempDir(dir);
      if (created) rmSync(join(ROOT, modulePath), { force: true });
    }
  }
});

test('section add keeps newer live sitemap observations and drops superseded optional fields', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `live-metadata-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const liveUrl = `${origin}/live-sitemap.xml`;
  const recoveredUrl = `${origin}/recovered-sitemap.xml`;
  const ident = `fm-live-metadata-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const urlset = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/news/2026-08-12/beta-story</loc></url></urlset>`;
  const future = Date.now() + 60_000;
  let liveUpdated = false;
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === candidateUrl) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === liveUrl) {
      if (!liveUpdated) {
        liveUpdated = true;
        upsertSitemapSources(db, ident, [
          {
            url: liveUrl,
            origin: 'advertised',
            state: 'verified',
            kind: 'urlset',
            languages: ['en'],
            content: 'article',
            selected: true,
            selectionSource: 'user',
            entryCount: 5,
            sampleCount: 5,
            lastVerifiedAt: future,
            firstSeenAt: 1,
            lastSeenAt: future,
          },
        ]);
      }
      return new Response('', { status: 500 });
    }
    if (url === recoveredUrl) {
      return new Response(urlset, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    upsertSitemapSources(db, ident, [
      {
        url: liveUrl,
        origin: 'advertised',
        state: 'failed',
        kind: 'unknown',
        languages: ['en'],
        content: 'unknown',
        selected: true,
        selectionSource: 'user',
        entryCount: 0,
        sampleCount: 0,
        lastVerifiedAt: 1,
        note: 'snapshot note',
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
      {
        url: recoveredUrl,
        origin: 'advertised',
        state: 'failed',
        kind: 'unknown',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 0,
        sampleCount: 0,
        lastVerifiedAt: 1,
        note: 'legacy note',
        lastmod: '2020-01-01',
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
    ]);
    const result = await add(db, config, `${origin}/extra`);
    const saved = new Map(listSitemapSources(db, ident).map((s) => [s.url, s]));
    const live = saved.get(liveUrl);
    assert.equal(live?.state, 'verified');
    assert.equal(live?.entryCount, 5);
    assert.equal(live?.lastVerifiedAt, future);
    assert.equal(live?.note, undefined);
    assert.equal(saved.get(recoveredUrl)?.note, undefined);
    assert.equal(result.sitemapSources?.find((s) => s.url === liveUrl)?.state, 'verified');
    assert.equal(result.sitemapSources?.find((s) => s.url === liveUrl)?.lastVerifiedAt, future);
    assert.equal(result.sitemapSources?.find((s) => s.url === recoveredUrl)?.note, undefined);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add does not let a cached dry-run probe overwrite a newer live sitemap observation', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `cached-probe-${id}.test`;
  const origin = `https://${host}`;
  const sourceUrl = `${origin}/extra-sitemap.xml`;
  const candidateUrl = `${origin}/extra/2026-08-12/alpha-story`;
  const ident = `fm-cached-probe-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { discoverFromSitemap } from '../src/extract/sitemap.ts';
import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(ctx: ScraperContext, backends: Backends, section: SectionRef): Promise<DiscoveredItem[]> {
  const items = await discoverFromSitemap(ctx, backends, section, ctx.discoverMax);
  return items ?? [];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const urlset = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${candidateUrl}</loc><lastmod>2026-08-12</lastmod></url></urlset>`;
  let liveSeenAt = 0;
  let updated = false;
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === sourceUrl) {
      return new Response(urlset, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (url === candidateUrl) {
      if (!updated) {
        updated = true;
        liveSeenAt = Date.now() + 1_000;
        upsertSitemapSources(db, ident, [
          {
            url: sourceUrl,
            origin: 'advertised',
            state: 'verified',
            kind: 'urlset',
            languages: ['en'],
            content: 'article',
            selected: true,
            selectionSource: 'user',
            entryCount: 7,
            sampleCount: 7,
            lastVerifiedAt: liveSeenAt,
            firstSeenAt: 1,
            lastSeenAt: liveSeenAt,
          },
        ]);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === `${origin}/sitemap.xml` || url === `${origin}/sitemap_index.xml` || url === `${origin}/wp-sitemap.xml`) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({
        template: 'generic',
        extract: { mode: 'auto' },
        discovery: { sitemaps: [sourceUrl] },
      }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    upsertSitemapSources(db, ident, [
      {
        url: sourceUrl,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 1,
        sampleCount: 1,
        lastVerifiedAt: 1,
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
    ]);
    const result = await add(db, config, `${origin}/extra`);
    const saved = listSitemapSources(db, ident).find((r) => r.url === sourceUrl);
    assert.equal(saved?.entryCount, 7);
    assert.equal(saved?.lastVerifiedAt, liveSeenAt);
    assert.equal(result.sitemapSources?.find((r) => r.url === sourceUrl)?.entryCount, 7);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add partial throttled inventory keeps accepted observation without superseded optional fields', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `partial-inventory-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const recoveredUrl = `${origin}/recovered-sitemap.xml`;
  const throttledUrl = `${origin}/throttled-sitemap.xml`;
  const ident = `fm-partial-inventory-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const urlset = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/news/2026-08-12/beta-story</loc></url></urlset>`;
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === candidateUrl) return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    if (url === recoveredUrl) return new Response(urlset, { status: 200, headers: { 'content-type': 'application/xml' } });
    if (url === throttledUrl) return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
    if (url === `${origin}/sitemap.xml` || url === `${origin}/sitemap_index.xml` || url === `${origin}/wp-sitemap.xml`) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({
        template: 'generic',
        extract: { mode: 'auto' },
        discovery: { sitemaps: [recoveredUrl, throttledUrl] },
      }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    upsertSitemapSources(db, ident, [
      {
        url: recoveredUrl,
        origin: 'advertised',
        state: 'failed',
        kind: 'unknown',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 0,
        sampleCount: 0,
        lastVerifiedAt: 1,
        note: 'legacy failure note',
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
    ]);
    const result = await add(db, config, `${origin}/extra`);
    const saved = listSitemapSources(db, ident).find((r) => r.url === recoveredUrl);
    assert.equal(saved?.state, 'verified');
    assert.equal(saved?.note, undefined);
    assert.equal(result.sitemapSources?.find((r) => r.url === recoveredUrl)?.state, 'verified');
    assert.equal(result.sitemapSources?.find((r) => r.url === recoveredUrl)?.note, undefined);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add reports the stored sitemap inventory after the storage cap', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `stored-cap-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-stored-cap-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const urlset = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/news/2026-08-12/beta-story</loc></url></urlset>`;
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === candidateUrl) return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    if (url === `${origin}/sitemap.xml`) return new Response(urlset, { status: 200, headers: { 'content-type': 'application/xml' } });
    return new Response('', { status: 404 });
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    upsertSitemapSources(
      db,
      ident,
      Array.from({ length: 100 }, (_, i) => ({
        url: `${origin}/old-${i}-sitemap.xml`,
        origin: 'advertised' as const,
        state: 'failed' as const,
        kind: 'unknown' as const,
        languages: ['en'],
        content: 'unknown' as const,
        selected: false,
        selectionSource: 'auto' as const,
        entryCount: 0,
        sampleCount: 0,
        lastVerifiedAt: 1,
        firstSeenAt: 1,
        lastSeenAt: 1,
      })),
    );
    const result = await add(db, config, `${origin}/extra`);
    const stored = listSitemapSources(db, ident);
    assert.equal(stored.length, 100);
    assert.equal(result.sitemapSources?.length, 100);
    assert.equal(result.log.some((line) => /sitemap sources: 100 discovered/.test(line)), true);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add keeps live index hints while accepting newer verification over listing-only updates', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `index-sighting-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const childAUrl = `${origin}/index-child-a.xml`;
  const childBUrl = `${origin}/index-child-b.xml`;
  const oldIndexUrl = `${origin}/old-index.xml`;
  const newIndexUrl = `${origin}/new-index.xml`;
  const ident = `fm-index-sighting-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const urlset = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/news/2026-08-12/beta-story</loc></url></urlset>`;
  let liveSeenAt = 0;
  let updated = false;
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === candidateUrl) {
      if (!updated) {
        updated = true;
        liveSeenAt = Date.now() + 1_000;
        upsertSitemapSources(db, ident, [
          {
            url: childAUrl,
            origin: 'index',
            parentUrl: newIndexUrl,
            state: 'failed',
            kind: 'unknown',
            languages: ['en'],
            content: 'article',
            selected: true,
            selectionSource: 'user',
            entryCount: 0,
            sampleCount: 0,
            lastVerifiedAt: null,
            note: 'old failure note',
            lastmod: '2026-08-13',
            firstSeenAt: 1,
            lastSeenAt: liveSeenAt,
          },
          {
            url: childBUrl,
            origin: 'index',
            parentUrl: newIndexUrl,
            state: 'unverified',
            kind: 'unknown',
            languages: ['en'],
            content: 'unknown',
            selected: false,
            selectionSource: 'auto',
            entryCount: 0,
            sampleCount: 0,
            lastVerifiedAt: null,
            lastmod: '2026-08-14',
            firstSeenAt: liveSeenAt,
            lastSeenAt: liveSeenAt,
          },
        ]);
      }
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === childAUrl || url === childBUrl) {
      return new Response(urlset, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (url === `${origin}/sitemap.xml` || url === `${origin}/sitemap_index.xml` || url === `${origin}/wp-sitemap.xml`) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({
        template: 'generic',
        extract: { mode: 'auto' },
        discovery: { sitemaps: [childAUrl, childBUrl] },
      }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    upsertSitemapSources(db, ident, [
      {
        url: childAUrl,
        origin: 'index',
        parentUrl: oldIndexUrl,
        state: 'failed',
        kind: 'unknown',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 0,
        sampleCount: 0,
        lastVerifiedAt: null,
        note: 'old failure note',
        lastmod: '2026-08-01',
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
    ]);
    await add(db, config, `${origin}/extra`);
    const saved = new Map(listSitemapSources(db, ident).map((s) => [s.url, s]));
    const childA = saved.get(childAUrl);
    assert.equal(childA?.state, 'verified');
    assert.equal(childA?.entryCount, 1);
    assert.equal(childA?.note, undefined);
    assert.equal(childA?.parentUrl, newIndexUrl);
    assert.equal(childA?.lastmod, '2026-08-13');
    assert.equal(childA?.lastSeenAt, liveSeenAt);
    const childB = saved.get(childBUrl);
    assert.equal(childB?.state, 'verified');
    assert.equal(childB?.entryCount, 1);
    assert.equal(childB?.parentUrl, newIndexUrl);
    assert.equal(childB?.lastmod, '2026-08-14');
    assert.equal(childB?.lastSeenAt, liveSeenAt);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add stops before fallback when article policy changes during plain fetch', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `inflight-fallback-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-inflight-fallback-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  let releasePlain!: () => void;
  const plainGate = new Promise<void>((resolve) => { releasePlain = resolve; });
  let markPlainStarted!: () => void;
  const plainStarted = new Promise<void>((resolve) => { markPlainStarted = resolve; });
  let plainStartedFlag = false;
  const plainFetches: string[] = [];
  const firecrawlTargets: string[] = [];
  const stub = stubFetch(async (url, target) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      firecrawlTargets.push(String(target));
      return Response.json({ data: { html: articleHtml, metadata: {} } });
    }
    if (url === candidateUrl) {
      plainFetches.push(url);
      if (!plainStartedFlag) {
        plainStartedFlag = true;
        markPlainStarted();
        await plainGate;
      }
      return new Response('', { status: 403 });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml` ||
      url === `${origin}/extra`
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({
        template: 'generic',
        extract: { mode: 'auto', enginePriority: ['plain', 'firecrawl'] },
      }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    const pending = add(db, config, `${origin}/extra`);
    await plainStarted;
    const edited = { template: 'generic', extract: { mode: 'auto', enginePriority: ['plain'] } };
    updateSiteConfig(db, ident, JSON.stringify(edited));
    releasePlain();
    await assert.rejects(pending, /article policy for site .* changed while adding the section/);
    assert.deepEqual(plainFetches, [candidateUrl]);
    assert.deepEqual(firecrawlTargets, []);
    const saved = JSON.parse(getSite(db, ident)!.config_json) as { extract: Record<string, unknown> };
    assert.deepEqual(saved.extract, edited.extract);
    assert.deepEqual(listSections(db, ident).map((s) => s.section), ['news']);
  } finally {
    releasePlain();
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('section add stops before write-back when article policy changes after sampling', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `inflight-writeback-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-inflight-writeback-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  let releaseInventory!: () => void;
  const inventoryGate = new Promise<void>((resolve) => { releaseInventory = resolve; });
  let markInventoryStarted!: () => void;
  const inventoryStarted = new Promise<void>((resolve) => { markInventoryStarted = resolve; });
  let pausedInventory = false;
  const stub = stubFetch(async (url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === candidateUrl) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (!pausedInventory) {
      pausedInventory = true;
      markInventoryStarted();
      await inventoryGate;
    }
    return new Response('', { status: 404 });
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    const pending = add(db, config, `${origin}/extra`);
    await inventoryStarted;
    const edited = {
      template: 'generic',
      extract: { mode: 'auto', skipUrlPatterns: [`${host}/news/excluded-*`] },
    };
    updateSiteConfig(db, ident, JSON.stringify(edited));
    releaseInventory();
    await assert.rejects(pending, /article policy for site .* changed while adding the section/);
    const saved = JSON.parse(getSite(db, ident)!.config_json) as { extract: Record<string, unknown> };
    assert.deepEqual(saved.extract, edited.extract);
    assert.deepEqual(listSections(db, ident).map((s) => s.section), ['news']);
  } finally {
    releaseInventory();
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('new feed rejects too few discovered candidates before provider sampling', async () => {
  const host = `too-few-${randomUUID().slice(0, 8)}.test`;
  const origin = `https://${host}`;
  const articleLinks = ['alpha', 'beta'].map((slug) => `${origin}/news/2026-08-12/${slug}-story`);
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain', 'firecrawl'] });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  const homepage = `<html><head><title>Too Few</title></head><body>${articleLinks
    .map((u) => `<a href="${u}">A substantial headline about payment technology</a>`)
    .join('')}</body></html>`;
  const articleHtml = '<html><head><title>Alpha Story</title></head><body><article><p>Full article body text for the dry-run validation parse.</p></article></body></html>';
  const articleFetches: string[] = [];
  const firecrawlTargets: string[] = [];
  const stub = stubFetch((url, target) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === origin || url === `${origin}/` || url === `${origin}/news`) {
      return new Response(homepage, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      firecrawlTargets.push(String(target));
      return Response.json({ data: { html: articleHtml, metadata: {} } });
    }
    if (articleLinks.includes(url)) {
      articleFetches.push(url);
      return new Response('', { status: 403 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, `${origin}/news`, 'Too Few'),
      /found only 2 candidate\(s\)/,
    );
    assert.deepEqual(articleFetches, []);
    assert.deepEqual(firecrawlTargets, []);
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('section add rolls back section, config, and sitemap inventory on late SQLite failure', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `atomic-rollback-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-atomic-rollback-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['plain'] });
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const newSitemapUrl = `${origin}/new-sitemap.xml`;
  const newSitemapXml = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${candidateUrl}</loc><lastmod>2026-08-12</lastmod></url></urlset>`;
  const stub = stubFetch((url) => {
    if (url === `${origin}/robots.txt`) {
      return new Response(`User-agent: *\nAllow: /\nSitemap: ${newSitemapUrl}\n`, {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    }
    if (url === newSitemapUrl) {
      return new Response(newSitemapXml, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (url === candidateUrl) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return new Response('', { status: 404 });
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    const initialConfig = JSON.stringify({ template: 'generic', extract: { mode: 'auto' } });
    insertSite(db, { ...siteRow(ident), url: origin, config_json: initialConfig, module_path: modulePath });
    insertSection(db, sectionRow(ident, 'news'));
    upsertSitemapSources(db, ident, [
      {
        url: `${origin}/sitemap.xml`,
        origin: 'advertised',
        state: 'verified',
        kind: 'urlset',
        languages: ['en'],
        content: 'article',
        selected: true,
        selectionSource: 'user',
        entryCount: 1,
        sampleCount: 1,
        lastVerifiedAt: 1,
        firstSeenAt: 1,
        lastSeenAt: 1,
      },
    ]);
    db.exec(`CREATE TRIGGER fail_sitemap_write BEFORE INSERT ON sitemap_sources BEGIN SELECT RAISE(ABORT, 'synthetic sitemap write failure'); END;`);
    const beforeSources = db.prepare('SELECT * FROM sitemap_sources WHERE site=? ORDER BY url').all(ident);
    await assert.rejects(
      add(db, config, `${origin}/extra`),
      /synthetic sitemap write failure/,
    );
    assert.deepEqual(listSections(db, ident).map((s) => s.section), ['news']);
    assert.equal(getSite(db, ident)!.config_json, initialConfig);
    assert.deepEqual(db.prepare('SELECT * FROM sitemap_sources WHERE site=? ORDER BY url').all(ident), beforeSources);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('add validates articles through the resolved article priority while discovery stays on its own engine', async () => {
  const host = `article-engine-${randomUUID().slice(0, 8)}.test`;
  const origin = `https://${host}`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: ['firecrawl'] });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  const articleLinks = ['alpha', 'beta', 'gamma'].map((slug) => `${origin}/news/2026-08-12/${slug}-story`);
  const homepage = `<html><head><title>Article Engine News</title></head><body>${articleLinks
    .map((u) => `<a href="${u}">A substantial headline about payment technology</a>`)
    .join('')}</body></html>`;
  const articleHtml = '<html><head><title>Alpha Story</title></head><body><article><p>Full article body text for the dry-run validation parse.</p></article></body></html>';
  const plainArticleFetches: string[] = [];
  const firecrawlTargets: string[] = [];
  const stub = stubFetch((url, target) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === origin || url === `${origin}/` || url === `${origin}/news`) {
      return new Response(homepage, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      if (target && articleLinks.includes(target)) {
        firecrawlTargets.push(target);
        return Response.json({ data: { rawHtml: articleHtml, metadata: {} } });
      }
      throw new Error(`SENTINEL_UNEXPECTED_TARGET ${target}`);
    }
    if (articleLinks.includes(url)) {
      plainArticleFetches.push(url);
      return new Response('', { status: 403 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let site = '';
  try {
    const result = await add(db, config, `${origin}/news`, 'Article Engine');
    site = result.site;
    assert.match(result.site, /^article-engine-/);
    assert.deepEqual(plainArticleFetches, []);
    assert.deepEqual(firecrawlTargets, [articleLinks[0]]);
    assert.ok(getSite(db, result.site));
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (site) {
      rmSync(join(ROOT, `sites/${site}.ts`), { force: true });
      rmSync(join(ROOT, `sites/${site}.config.json`), { force: true });
    }
  }
});

test('add with a firecrawl-selected engine routes sitemap XML through scrape, never /v2/map', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'firecrawl' });
  const stub = stubFetch((url, target) => {
    if (url === 'https://fc.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://api.firecrawl.dev/v2/scrape') {
      // The firecrawl engine fetches BOTH the listing page and the concrete
      // sitemap XML URLs through /v2/scrape (routed by the body's target).
      if (target === 'https://fc.test/news') {
        return new Response(
          JSON.stringify({ data: { html: HOMEPAGE_NO_ARTICLES, metadata: {} } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (
        target === 'https://fc.test/sitemap.xml' ||
        target === 'https://fc.test/sitemap_index.xml' ||
        target === 'https://fc.test/wp-sitemap.xml'
      ) {
        // Genuinely absent sitemaps: the provider reports the target 404 as
        // metadata.statusCode on a successful API call.
        return new Response(
          JSON.stringify({
            data: { html: '<h1>404 Not Found</h1>', metadata: { statusCode: 404 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`SENTINEL_UNEXPECTED_TARGET ${target}`);
    }
    // No plain sitemap fetches (firecrawl is the engine), and no /v2/map:
    // the sentinel throw below fails the test if either ever happens.
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://fc.test/news', 'FC'),
      (e: unknown) => {
        const msg = String((e as Error).message);
        // The sitemap verdict comes from the firecrawl-routed conventional
        // probes only (all absent).
        assert.match(msg, /the site publishes no \/sitemap\.xml/);
        assert.doesNotMatch(msg, /firecrawl map/);
        return true;
      },
    );
    // Belt-and-braces: no /v2/map request was made at any point.
    assert.ok(
      !stub.fetched.some((u) => u.includes('/v2/map')),
      `no /v2/map fetch expected, got: ${stub.fetched.join(', ')}`,
    );
    // The concrete sitemap URLs WERE fetched — through /v2/scrape.
    assert.ok(stub.fetched.filter((u) => u === 'https://api.firecrawl.dev/v2/scrape').length >= 3);
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Add-time pacing (the shared rate-limit wrapper is the only pacer)
// ---------------------------------------------------------------------------

const PACED_INDEX_HTML =
  '<html><head><title>Latest</title></head><body><p>Latest news</p>' +
  '<a href="/news/2026-08-01/alpha">Alpha headline for the listing page</a>' +
  '<a href="/news/2026-08-02/beta">Beta headline for the listing page</a>' +
  '<a href="/news/2026-08-03/gamma">Gamma headline for the listing page</a>' +
  '</body></html>';

const pacedArticleHtml = (name: string) =>
  `<html><head><title>${name}</title></head><body><article><p>${name} body text for the parse validation run.</p></article></body></html>`;

function pacedStub(host: string, { indexed = false, onFetch }: { indexed?: boolean; onFetch?: () => void } = {}) {
  const origin = `https://${host}`;
  const children = ['alpha', 'beta', 'gamma'];
  return stubFetch((url) => {
    onFetch?.();
    if (url === `${origin}/robots.txt`) {
      return new Response(`User-agent: *\nDisallow:\n${indexed ? `Sitemap: ${origin}/advertised.xml\n` : ''}`);
    }
    if (indexed && url === `${origin}/advertised.xml`) {
      return new Response(`<sitemapindex>${children.map((name) =>
        `<sitemap><loc>${origin}/${name}.xml</loc></sitemap>`).join('')}</sitemapindex>`, {
        headers: { 'content-type': 'application/xml' },
      });
    }
    const child = children.find((name) => url === `${origin}/${name}.xml`);
    if (indexed && child) {
      const day = children.indexOf(child) + 1;
      return new Response(`<urlset><url><loc>${origin}/news/2026-08-0${day}/${child}</loc><lastmod>2026-08-0${day}</lastmod></url></urlset>`, {
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (url === `https://${host}/news`) {
      return new Response(PACED_INDEX_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `https://${host}/sitemap.xml` ||
      url === `https://${host}/sitemap_index.xml` ||
      url === `https://${host}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    const articleMatch = url.match(new RegExp(`^https://${host}/news/2026-08-0[1-3]/([a-z]+)$`));
    if (articleMatch) {
      return new Response(pacedArticleHtml(articleMatch[1]), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
}

test('plain Add sleeps once per dispatch from robots through sitemap inventory', async () => {
  const dir = await makeTempDir();
  // A 1 ms band keeps the test fast while still exercising the wrapper:
  // delayBandMs rounds 0.001 s up to a 1 ms sleep per request.
  const { db, config } = openTempDb(dir, {
    engine: 'plain',
    scrape_delay: { lower_sec: 0.001, upper_sec: 0.001 },
  });
  const sleeps: string[] = [];
  const sleepCountsAtDispatch: number[] = [];
  const stub = pacedStub('pacedadd.test', {
    indexed: true,
    onFetch: () => sleepCountsAtDispatch.push(sleeps.length),
  });
  let siteId = '';
  try {
    const result = await runOneDelayPerFetch(
      () => add(db, config, 'https://pacedadd.test/news', 'Paced', {
        onLog: (line) => {
          if (line.includes('rate-limit: sleeping before request')) sleeps.push(line);
        },
      }),
      stub.fetched,
      1,
    );
    siteId = result.site;
    assert.deepEqual(stub.fetched.slice(0, 7), [
      'https://pacedadd.test/robots.txt',
      'https://pacedadd.test/news', // robots redirect probe
      'https://pacedadd.test/news', // Mode A snapshot
      'https://pacedadd.test/advertised.xml',
      'https://pacedadd.test/alpha.xml',
      'https://pacedadd.test/beta.xml',
      'https://pacedadd.test/gamma.xml',
    ]);
    for (const name of ['alpha', 'beta', 'gamma']) {
      const url = `https://pacedadd.test/${name}.xml`;
      assert.equal(stub.fetched.filter((fetched) => fetched === url).length, 1, url);
      assert.equal(result.sitemapSources?.find((source) => source.url === url)?.selected, true, url);
    }
    assert.deepEqual(sleepCountsAtDispatch, stub.fetched.map((_, i) => i + 1));
    assert.equal(sleeps.length, stub.fetched.length);
    assert.ok(stub.fetched.includes('https://pacedadd.test/wp-sitemap.xml'));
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

test('plain Add rechecks sitemap cooldown after the preflight pacing wait', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, {
    engine: 'plain',
    scrape_delay: { lower_sec: 0.001, upper_sec: 0.001 },
  });
  const host = 'cooldown-during-wait.test';
  const origin = `https://${host}`;
  const stub = stubFetch((url) => {
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { due: now + Number(ms ?? 0), fn: () => fn(...args) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    timers.delete(Number(id));
  }) as typeof clearTimeout;
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  let failure: unknown;
  try {
    const promise = add(db, config, `${origin}/news`, 'Cooldown').catch((e: unknown) => {
      failure = e;
    });
    for (let i = 0; i < 10000 && timers.size === 0 && failure === undefined; i++) await flush();
    assert.ok(timers.size > 0, 'expected a pending preflight pacing timer');
    sitemapBackoffSet(db, host, Date.now() + 60_000);
    const entry = [...timers.values()].sort((a, b) => a.due - b.due)[0];
    now = entry.due;
    timers.clear();
    entry.fn();
    await promise;
    assert.match(String((failure as Error)?.message ?? ''), /sitemap cooldown/);
    assert.deepEqual(stub.fetched, []);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('plain Add snapshot pacing omits the submitted URL', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, {
    engine: 'plain',
    scrape_delay: { lower_sec: 0.001, upper_sec: 0.001 },
  });
  const host = 'redacted-add.test';
  const origin = `https://${host}`;
  const submittedUrl = `${origin}/news?token=secret-token`;
  const stub = stubFetch((url) => {
    if (url === `${origin}/robots.txt`) return new Response('User-agent: *\nDisallow:\n');
    if (url === submittedUrl || url === `${origin}/news`) {
      return new Response(PACED_INDEX_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    const articleMatch = url.match(new RegExp(`^https://${host}/news/2026-08-0[1-3]/([a-z]+)$`));
    if (articleMatch) {
      return new Response(pacedArticleHtml(articleMatch[1]), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let siteId = '';
  try {
    const result = await runOneDelayPerFetch(
      () => add(db, config, submittedUrl, 'Redacted'),
      stub.fetched,
      1,
    );
    siteId = result.site;
    assert.ok(stub.fetched.includes(submittedUrl));
    assert.ok(result.log.some((line) => line.includes('rate-limit: sleeping before request')));
    assert.ok(!result.log.some((line) => line.includes('rate-limit') && line.includes('secret-token')));
    assert.ok(result.log.some((line) => line.includes('[private feed URL]')));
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

test('non-plain Add does not apply the plain sitemap cooldown guard', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `firecrawl-cooldown-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-firecrawl-cooldown-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'firecrawl' });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(_ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const stub = stubFetch((url) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === `${origin}/extra`) return new Response('', { status: 404 });
    if (url === candidateUrl) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      return Response.json({ data: { html: '', metadata: { statusCode: 404 } } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let created = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    sitemapBackoffSet(db, host, Date.now() + 60_000);
    const result = await add(db, config, `${origin}/extra`);
    assert.equal(result.section, 'extra');
    assert.ok(stub.fetched.includes(candidateUrl));
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('plain Add stops sampling on a cooldown refusal without provider fallback', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `sample-cooldown-${id}.test`;
  const origin = `https://${host}`;
  const candidateUrl = `${origin}/news/2026-08-12/alpha-story`;
  const ident = `fm-sample-cooldown-${id}`;
  const modulePath = `sites/${ident}.ts`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, {
    engine: 'plain',
    engine_priority: ['plain', 'firecrawl'],
    scrape_delay: { lower_sec: 0.001, upper_sec: 0.001 },
  });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  const source = `import { fetchHtml } from '../src/extract/generic.ts';
import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
export const site = '${ident}';
export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return [{ url: '${candidateUrl}', hintTitle: 'Story' }];
}
export async function parse(ctx: ScraperContext, backends: Backends, item: DiscoveredItem): Promise<Article> {
  return { url: item.url, title: item.hintTitle || '', html: await fetchHtml(backends, ctx.engine ?? 'plain', item.url) };
}
export default { site, discover, parse };
`;
  const firecrawlTargets: string[] = [];
  const stub = stubFetch((url, target) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === `${origin}/extra`) return new Response('', { status: 404 });
    if (url === candidateUrl) {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      firecrawlTargets.push(String(target));
      return Response.json({ data: { html: articleHtml, metadata: {} } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { due: now + Number(ms ?? 0), fn: () => fn(...args) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    timers.delete(Number(id));
  }) as typeof clearTimeout;
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const waitFor = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 10000 && !condition(); i++) await flush();
    assert.ok(condition(), 'timed out waiting for the next pacing timer');
  };
  const fireEarliest = async (): Promise<void> => {
    let earliest: [number, { due: number; fn: () => void }] | undefined;
    for (const entry of timers) {
      if (!earliest || entry[1].due < earliest[1].due) earliest = entry;
    }
    assert.ok(earliest, 'expected a pending pacing timer');
    const [id, entry] = earliest;
    now = entry.due;
    timers.delete(id);
    entry.fn();
    await flush();
  };
  let created = false;
  let failure: unknown;
  let settled = false;
  try {
    await writeFile(modulePath, source, { encoding: 'utf8', flag: 'wx' });
    created = true;
    insertSite(db, {
      ...siteRow(ident),
      url: origin,
      config_json: JSON.stringify({ template: 'generic', extract: { mode: 'auto' } }),
      module_path: modulePath,
    });
    insertSection(db, sectionRow(ident, 'news'));
    const promise = add(db, config, `${origin}/extra`).then(
      () => { settled = true; },
      (e: unknown) => { failure = e; settled = true; },
    );
    for (let i = 0; i < 2; i++) {
      await waitFor(() => timers.size > 0 || settled);
      assert.equal(settled, false);
      await fireEarliest();
    }
    await waitFor(() => timers.size > 0 || settled);
    assert.equal(settled, false);
    sitemapBackoffSet(db, host, Date.now() + 60_000);
    await fireEarliest();
    for (let i = 0; i < 100 && !settled; i++) {
      if (timers.size > 0) assert.fail('unexpected pacing timer after cooldown refusal');
      await flush();
    }
    assert.ok(settled, 'Add did not settle after cooldown refusal');
    await promise;
    assert.match(String((failure as unknown as Error)?.message ?? ''), /sitemap cooldown/);
    assert.ok(!stub.fetched.includes(candidateUrl));
    assert.deepEqual(firecrawlTargets, []);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    stub.restore();
    db.close();
    await removeTempDir(dir);
    if (created) rmSync(join(ROOT, modulePath), { force: true });
  }
});

test('plain Add propagates a cooldown refusal from generic pagination without sampling', async () => {
  const id = randomUUID().slice(0, 8);
  const host = `pagination-cooldown-${id}.test`;
  const origin = `https://${host}`;
  const ident = `pagination-cooldown-${id}`;
  const listingUrl = `${origin}/news`;
  const followUrl = `${origin}/news/page/2`;
  const articles = ['alpha', 'beta', 'gamma'].map((name) => `${origin}/news/2026-08-0${['alpha', 'beta', 'gamma'].indexOf(name) + 1}/${name}`);
  const listingHtml = `<html><head><title>Listings</title></head><body>
${articles.map((url, i) => `<a href="${url}">A substantial headline about payment technology ${i}</a>`).join('\n')}
<a href="/news/page/2">Next page</a>
</body></html>`;
  const articleHtml = `<html><head><title>Story</title><meta property="article:published_time" content="2026-08-12T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, {
    engine: 'plain',
    engine_priority: ['plain', 'firecrawl'],
    scrape_delay: { lower_sec: 0.001, upper_sec: 0.001 },
  });
  config.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
  config.backends.firecrawl.api_key = '';
  let listingFetches = 0;
  let followFetches = 0;
  const articleRequests: string[] = [];
  const firecrawlTargets: string[] = [];
  const stub = stubFetch((url, target) => {
    if (url === `${origin}/robots.txt`) return new Response('', { status: 404 });
    if (url === listingUrl) {
      listingFetches++;
      if (listingFetches === 3) sitemapBackoffSet(db, host, Date.now() + 60_000);
      return new Response(listingHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === followUrl) {
      followFetches++;
      return new Response(listingHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === 'http://firecrawl.test:3002/v2/scrape') {
      firecrawlTargets.push(String(target));
      return Response.json({ data: { html: articleHtml, metadata: {} } });
    }
    if (articles.includes(url)) {
      articleRequests.push(url);
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `${origin}/sitemap.xml` ||
      url === `${origin}/sitemap_index.xml` ||
      url === `${origin}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timerId = nextId++;
    timers.set(timerId, { due: now + Number(ms ?? 0), fn: () => fn(...args) });
    return timerId as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((timerId: unknown) => {
    timers.delete(Number(timerId));
  }) as typeof clearTimeout;
  const flush = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const waitFor = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 10000 && !condition(); i++) await flush();
    assert.ok(condition(), 'timed out waiting for the next pacing timer');
  };
  const fireEarliest = async (): Promise<void> => {
    let earliest: [number, { due: number; fn: () => void }] | undefined;
    for (const entry of timers) {
      if (!earliest || entry[1].due < earliest[1].due) earliest = entry;
    }
    assert.ok(earliest, 'expected a pending pacing timer');
    const [timerId, entry] = earliest;
    now = entry.due;
    timers.delete(timerId);
    entry.fn();
    await flush();
  };
  let failure: unknown;
  let settled = false;
  try {
    const promise = add(db, config, listingUrl, 'Pagination Cooldown').then(
      () => { settled = true; },
      (e: unknown) => { failure = e; settled = true; },
    );
    let steps = 0;
    while (!settled) {
      await waitFor(() => timers.size > 0 || settled);
      if (settled) break;
      await fireEarliest();
      steps++;
      assert.ok(steps < 100, 'pacing loop did not converge');
    }
    await promise;
    assert.match(String((failure as unknown as Error)?.message ?? ''), /sitemap cooldown/);
    assert.equal(followFetches, 0);
    assert.deepEqual(articleRequests, []);
    assert.deepEqual(firecrawlTargets, []);
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    assert.equal(readdirSync(join(ROOT, 'sites')).some((f) => f.startsWith(ident)), false);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('plain Add selects cached eligible children after an inventory 429 without further requests', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', discover_max: 3 });
  const host = 'cached-inventory.test';
  const origin = `https://${host}`;
  const index = `${origin}/advertised.xml`;
  const throttled = `${origin}/sitemap.xml`;
  const uncached = `${origin}/uncached.xml`;
  const maps = Array.from({ length: 4 }, (_, i) => `${origin}/articles-${i + 1}.xml`);
  const articles = maps.map((_, i) => `${origin}/news/2026-08-01/headline-${i + 1}`);
  // Discovery's 20-child budget leaves the final child uncached; inventory
  // would sample it because it is at the end of the index.
  const unavailable = Array.from({ length: 16 }, (_, i) => `${origin}/missing-${i + 1}.xml`);
  const xml = (body: string) => new Response(body, { headers: { 'content-type': 'application/xml' } });
  let throttleAt = 0;
  const stub = stubFetch((url) => {
    if (url === `${origin}/robots.txt`) return new Response(`User-agent: *\nDisallow:\nSitemap: ${index}\n`);
    if (url === `${origin}/news`) return new Response(PACED_INDEX_HTML, { headers: { 'content-type': 'text/html' } });
    if (url === index) {
      const children = [...maps, ...unavailable, uncached];
      return xml(`<sitemapindex>${children.map((child) => `<sitemap><loc>${child}</loc></sitemap>`).join('')}</sitemapindex>`);
    }
    const i = maps.indexOf(url);
    if (i !== -1) return xml(`<urlset><url><loc>${articles[i]}</loc></url></urlset>`);
    if (unavailable.includes(url)) return new Response('', { status: 404 });
    if (articles.includes(url)) return new Response(pacedArticleHtml('Headline'), { headers: { 'content-type': 'text/html' } });
    if (url === throttled) {
      throttleAt = Date.now();
      return new Response('', { status: 429, headers: { 'Retry-After': '7' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let siteId = '';
  let inventoryState: string | undefined;
  try {
    const result = await add(db, config, `${origin}/news`, 'Cached Inventory', {
      onEvent: (event) => {
        if (event.stage === 'sitemap-inventory') inventoryState = event.sitemapInventory;
      },
    });
    siteId = result.site;
    assert.ok(getSite(db, siteId));
    assert.equal(inventoryState, 'throttled');
    assert.ok(result.log.some((line) => line.startsWith('sitemap inventory warning:') && line.includes(throttled)));
    assert.equal(stub.fetched.at(-1), throttled);
    assert.ok(throttleAt > 0 && sitemapBackoffGet(db, host) >= throttleAt + 7000);
    assert.ok(sitemapBackoffGet(db, host) <= Date.now() + 7000);
    for (const url of [index, ...maps, throttled]) {
      assert.equal(stub.fetched.filter((fetched) => fetched === url).length, 1, url);
    }
    assert.ok(!stub.fetched.includes(uncached));
    const records = listSitemapSources(db, siteId);
    assert.deepEqual(records.filter((row) => row.selected).map((row) => row.url).sort(), [index, ...maps].sort());
    for (const url of maps) {
      const row = records.find((record) => record.url === url);
      assert.equal(row?.state, 'verified', url);
      assert.equal(row?.parentUrl, index, url);
    }
    assert.equal(records.find((row) => row.url === uncached)?.state, 'unverified');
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

test('a zero delay band leaves add-time discovery unpaced', async () => {
  const dir = await makeTempDir();
  // testConfig defaults `scrape_delay` to zero: the wrapper is a no-op and
  // no pacing lines appear anywhere in the add log.
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const stub = pacedStub('unpacedadd.test');
  let siteId = '';
  try {
    const result = await add(db, config, 'https://unpacedadd.test/news', 'Unpaced');
    siteId = result.site;
    assert.ok(
      !result.log.some((l) => l.includes('rate-limit')),
      `expected no rate-limit lines; log: ${result.log.join('\n')}`,
    );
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

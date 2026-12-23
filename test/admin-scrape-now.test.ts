/**
 * "Scrape now" launch route — POST /admin/sites/:site/scrape.
 *
 * Pins the authorization (same requireAdmin gate as every other mutation),
 * the unknown-site 404, the launch/duplicate behavior against the scrape
 * service's own in-flight set (a second launch while a run is in flight is
 * reported "already-running" and starts nothing), the POST-only contract,
 * and the manual-run semantics: a launch always scrapes — there is no
 * due-time or schedule gate to honor (parity with `rssify scrape`).
 *
 * The scrape itself runs through a fake module written into git-ignored
 * sites/ at test time (the fetch-cascade pattern). Its discover() parks on
 * a gate the test controls, so "in flight" is deterministic instead of
 * timing-dependent; the test imports the same module instance the scraper
 * loads (same file URL) to set the gate and count discover calls.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import {
  insertSection,
  insertSite,
  openDb,
  runsForSite,
  updateSiteLastScrape,
  type Db,
} from '../src/db.ts';
import { makeTempDir, removeTempDir, sectionRow, siteRow } from './helpers.ts';

const FAKE_MODULE = 'sites/fm-admin-scrape-fake.ts';
const FAKE_SOURCE = `import type {
  Article,
  Backends,
  DiscoveredItem,
  ScraperContext,
  SectionRef,
} from '../src/contract.ts';

export const state = { discoverCalls: 0 };

let gate: Promise<void> | null = null;

/** Test control: park discover() on a promise until the test releases it. */
export function setGate(p: Promise<void> | null): void {
  gate = p;
}

export async function discover(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
): Promise<DiscoveredItem[]> {
  state.discoverCalls += 1;
  if (gate) await gate;
  return [];
}

export async function parse(
  ctx: ScraperContext,
  backends: Backends,
  item: DiscoveredItem,
): Promise<Article> {
  return { url: item.url, title: item.hintTitle || 'Untitled', html: '<p>stub</p>' };
}

export default { site: 'fmadminscrape', discover, parse };
`;

// Written once for the whole file: the ESM registry caches the module by
// URL, so every test (and the scraper's loadScraper) shares ONE instance —
// reset its state at the start of each test instead.
await writeFile(FAKE_MODULE, FAKE_SOURCE, 'utf8');
const fake = (await import(`../${FAKE_MODULE}`)) as unknown as {
  state: { discoverCalls: number };
  setGate(p: Promise<void> | null): void;
};

after(async () => {
  fake.setGate(null);
  await rm(FAKE_MODULE, { force: true });
});

interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  config: AppConfig;
  db: Db;
  app: ReturnType<typeof createApp>;
}

async function scrapeFixture(): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db = openDb(config);
  insertSite(db, siteRow('heise'));
  insertSection(db, sectionRow('heise', 'news'));
  // Point the site at the fake module (helpers' module_path is googlenews).
  db.prepare("UPDATE sites SET module_path='sites/fm-admin-scrape-fake.ts' WHERE site='heise'").run();
  const app = createApp(db, config, { admin: { paths } });
  return { dir, paths, config, db, app };
}

const BASE = 'http://internal.test';

async function login(app: Fixture['app']): Promise<string> {
  const res = await app.request(`${BASE}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'adminpw' }),
  });
  assert.equal(res.status, 302);
  return (res.headers.get('set-cookie') ?? '').split(';')[0];
}

/** Fresh fake-module state for one test. */
function resetFake(): void {
  fake.setGate(null);
  fake.state.discoverCalls = 0;
}

async function waitForDiscoverCalls(
  expected: number,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (fake.state.discoverCalls < expected) {
    if (Date.now() > deadline) {
      throw new Error(`expected ${expected} discover call(s), saw ${fake.state.discoverCalls}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function waitForRunFinished(
  db: Db,
  site: string,
  timeoutMs = 10_000,
): Promise<{ finished_at: number | null; status: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = runsForSite(db, site, 1)[0];
    if (run && run.finished_at !== null) return run;
    if (Date.now() > deadline) throw new Error('scrape run did not finish in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('unauthenticated scrape launch: 401 JSON for POST, 302 for GET', async () => {
  const fx = await scrapeFixture();
  try {
    const post = await fx.app.request(`${BASE}/admin/sites/heise/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(post.status, 401);
    assert.deepEqual(await post.json(), { error: 'authentication required' });

    const get = await fx.app.request(`${BASE}/admin/sites/heise/scrape`);
    assert.equal(get.status, 302);
    assert.equal(get.headers.get('location'), '/admin/login');

    // Nothing was launched unauthenticated.
    assert.equal(fake.state.discoverCalls, 0);
    assert.equal(runsForSite(fx.db, 'heise', 5).length, 0);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('scrape route is POST-only (GET is not an action)', async () => {
  const fx = await scrapeFixture();
  try {
    const cookie = await login(fx.app);
    const get = await fx.app.request(`${BASE}/admin/sites/heise/scrape`, { headers: { cookie } });
    assert.notEqual(get.status, 200);
    assert.equal(fake.state.discoverCalls, 0);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('unknown site: 404 JSON, nothing launched', async () => {
  const fx = await scrapeFixture();
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/sites/ghost/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'no such site: ghost' });
    assert.equal(fake.state.discoverCalls, 0);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('launch: 200 {started}, a run row exists immediately, the run completes in the background', async () => {
  const fx = await scrapeFixture();
  try {
    resetFake();
    let release!: () => void;
    fake.setGate(new Promise<void>((r) => (release = r)));
    const cookie = await login(fx.app);

    const res = await fx.app.request(`${BASE}/admin/sites/heise/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });

    // The run row is inserted synchronously with the launch — the Activity
    // tab shows it (unfinished) before the scrape finishes.
    const running = runsForSite(fx.db, 'heise', 5);
    assert.equal(running.length, 1);
    assert.equal(running[0].finished_at, null);
    await waitForDiscoverCalls(1);
    assert.equal(fake.state.discoverCalls, 1);

    release();
    const done = await waitForRunFinished(fx.db, 'heise');
    assert.equal(done.status, 'ok');
    // Still exactly one run: the launch started one scrape, not two.
    assert.equal(runsForSite(fx.db, 'heise', 5).length, 1);
    assert.equal(fake.state.discoverCalls, 1);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('duplicate launch while a run is in flight: already-running, nothing second', async () => {
  const fx = await scrapeFixture();
  try {
    resetFake();
    let release!: () => void;
    fake.setGate(new Promise<void>((r) => (release = r)));
    const cookie = await login(fx.app);

    const first = await fx.app.request(`${BASE}/admin/sites/heise/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, status: 'started' });

    // Second launch while the first run is parked in discover(): reported,
    // never started.
    const second = await fx.app.request(`${BASE}/admin/sites/heise/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { ok: true, status: 'already-running' });

    assert.equal(runsForSite(fx.db, 'heise', 5).length, 1);
    await waitForDiscoverCalls(1);
    assert.equal(fake.state.discoverCalls, 1);

    release();
    const done = await waitForRunFinished(fx.db, 'heise');
    assert.equal(done.status, 'ok');
    assert.equal(fake.state.discoverCalls, 1);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('manual parity: a launch always scrapes — schedule and last-scrape time do not gate it', async () => {
  const fx = await scrapeFixture();
  try {
    resetFake();
    // A far-future schedule and a scrape that "just finished" would gate any
    // due-time check; a manual run (CLI or admin) must still start.
    fx.db.prepare("UPDATE sites SET schedule='0 0 1 1 *' WHERE site='heise'").run();
    updateSiteLastScrape(fx.db, 'heise', Date.now(), 'ok', null);

    let release!: () => void;
    fake.setGate(new Promise<void>((r) => (release = r)));
    const cookie = await login(fx.app);

    const res = await fx.app.request(`${BASE}/admin/sites/heise/scrape`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });
    await waitForDiscoverCalls(1);
    assert.equal(fake.state.discoverCalls, 1);

    release();
    await waitForRunFinished(fx.db, 'heise');
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('scrape launch rejects non-JSON form and text bodies with 400, launching nothing', async () => {
  const fx = await scrapeFixture();
  try {
    resetFake();
    const cookie = await login(fx.app);
    for (const contentType of ['application/x-www-form-urlencoded', 'text/plain']) {
      const res = await fx.app.request(`${BASE}/admin/sites/heise/scrape`, {
        method: 'POST',
        headers: { 'Content-Type': contentType, cookie },
        body: 'site=heise',
      });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'Invalid request body: expected JSON object' });
    }
    assert.equal(fake.state.discoverCalls, 0);
    assert.equal(runsForSite(fx.db, 'heise', 5).length, 0);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('markup: dashboard rows and the Activity tab carry the scrape-now control', async () => {
  const fx = await scrapeFixture();
  try {
    // A second feed proves the per-row accessible names stay disambiguated.
    insertSite(fx.db, siteRow('other'));
    const cookie = await login(fx.app);

    const dash = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    assert.equal(dash.status, 200);
    const dashHtml = await dash.text();
    assert.match(dashHtml, /data-scrape-now/);
    assert.match(dashHtml, /aria-label="Scrape now: heise"/);
    assert.match(dashHtml, /aria-label="Scrape now: other"/);
    assert.match(dashHtml, /data-scrape-url="\/admin\/sites\/heise\/scrape"/);
    assert.match(dashHtml, /data-scrape-site="heise"/);

    const activity = await fx.app.request(`${BASE}/admin/sites/heise?tab=activity`, {
      headers: { cookie },
    });
    assert.equal(activity.status, 200);
    const activityHtml = await activity.text();
    assert.match(activityHtml, /data-scrape-now/);
    assert.match(activityHtml, /data-scrape-url="\/admin\/sites\/heise\/scrape"/);
    // The old read-only note is gone: re-scraping is no longer CLI-only.
    assert.doesNotMatch(activityHtml, /re-scraping is CLI-only/);
    // The Activity tab still renders its run history (existing display).
    assert.match(activityHtml, /Recent scrape runs/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});
/**
 * Admin "Add feed" registration routes — POST /admin/add + GET /admin/add/status.
 *
 * Pins the authorization (the same requireAdmin gate as every other
 * mutation), the POST-only contract, the input-shape 400s, the background
 * launch of the SHARED add() service (src/add.ts — the `rssify add` code
 * path, no forked discovery), the duplicate-submission guard (a second
 * launch of the same URL while its job runs is reported already-running
 * and starts nothing), and the honest outcome reporting: the robots.txt
 * gate refuses a denied URL unless the explicit force override is passed,
 * and the job's failure/success state carries the add's own report.
 *
 * Every fetch is a synthetic local fixture through a stubbed global fetch
 * (the add-auto-discovery pattern) — no live registration, no network.
 * The in-flight window is deterministic: the stub parks the robots.txt
 * fetch on a gate the test controls.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, loadConfig, type AppConfig } from '../src/config.ts';
import { runSiteScrape } from '../src/scraper.ts';
import { ROOT } from '../src/logger.ts';
import { getSite, insertSection, insertSite, listSections, openDb, type Db } from '../src/db.ts';
import { makeTempDir, removeTempDir, sectionRow, siteRow } from './helpers.ts';

/** Stub globalThis.fetch (the boundary the add-auto-discovery tests use):
 *  records every requested URL and delegates to `routes`. A route may
 *  return a Response or a promise of one (the gate parks on a promise). */
function stubFetch(routes: (url: string, init?: RequestInit) => Response | Promise<Response>): {
  fetched: string[];
  restore: () => void;
} {
  const original = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    fetched.push(url);
    return routes(url, init);
  }) as typeof fetch;
  return { fetched, restore: () => void (globalThis.fetch = original) };
}

const ARTICLE_HTML =
  '<html><head><title>Alpha Story</title></head><body><article><p>Full article body text for the dry-run validation parse.</p></article></body></html>';

/** A synthetic site that the generic auto-discovery can register end to end
 *  (the add-auto-discovery oksite fixture): three article-shaped links on
 *  the index, no robots.txt (404 → no-file → proceed), no sitemaps. */
function siteRoutes(host: string, opts: { robots?: string } = {}) {
  const homepage = `<html><head><title>Ok Site News</title></head><body>
<a href="/news/2026-08-12/alpha-story">A substantial headline about payment technology</a>
<a href="/news/2026-08-13/beta-story">Another substantial headline about markets today</a>
<a href="/news/2026-08-14/gamma-story">Third substantial headline about banking news</a>
</body></html>`;
  return async (url: string): Promise<Response> => {
    if (url === `https://${host}/robots.txt`) {
      if (opts.robots !== undefined) {
        return new Response(opts.robots, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response('', { status: 404 });
    }
    if (url === `https://${host}/news`) {
      return new Response(homepage, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === `https://${host}/sitemap.xml` ||
      url === `https://${host}/sitemap_index.xml` ||
      url === `https://${host}/wp-sitemap.xml`
    ) {
      return new Response('', { status: 404 });
    }
    if (
      url === `https://${host}/news/2026-08-12/alpha-story` ||
      url === `https://${host}/news/2026-08-13/beta-story` ||
      url === `https://${host}/news/2026-08-14/gamma-story`
    ) {
      return new Response(ARTICLE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  };
}

interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  config: AppConfig;
  db: Db;
  app: ReturnType<typeof createApp>;
}

async function addFixture(yaml?: string): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  config.storage.data_dir = join(dir, 'content');
  // The synthetic fixtures are served through stubbed plain fetches (the
  // add-auto-discovery pattern): no browser/firecrawl backend in the loop.
  config.defaults.engine = 'plain';
  // Tests never wait on the production delay band (testConfig defaults it to
  // zero): add-time pacing adds a multi-second sleep per probe otherwise.
  config.defaults.scrape_delay = { lower_sec: 0, upper_sec: 0 };
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, yaml ?? YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db = openDb(config);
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

interface JobView {
  url: string;
  state: 'running' | 'done' | 'failed';
  log: string[];
  result: { site: string; section: string; newDomain: boolean } | null;
  error: string | null;
}

async function jobStatus(
  app: Fixture['app'],
  cookie: string,
  url: string,
): Promise<{ status: number; job?: JobView; error?: string }> {
  const res = await app.request(`${BASE}/admin/add/status?url=${encodeURIComponent(url)}`, {
    headers: { cookie },
  });
  const data = (await res.json()) as { ok?: boolean; job?: JobView; error?: string };
  return { status: res.status, job: data.job, error: data.error };
}

/** Poll the status endpoint until the job reaches a terminal state. */
async function waitForTerminalJob(
  app: Fixture['app'],
  cookie: string,
  url: string,
  timeoutMs = 20_000,
): Promise<JobView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { status, job } = await jobStatus(app, cookie, url);
    assert.equal(status, 200);
    assert.ok(job, 'status endpoint returned no job');
    if (job.state !== 'running') return job;
    if (Date.now() > deadline) throw new Error(`the add of ${url} did not finish in time`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Remove the module/sidecar files the add generated (they live in the real
 *  git-ignored ROOT/sites and must not leak between tests). */
function removeGeneratedSite(site: string | undefined): void {
  if (!site) return;
  rmSync(join(ROOT, `sites/${site}.ts`), { force: true });
  rmSync(join(ROOT, `sites/${site}.config.json`), { force: true });
}

after(() => {
  // Belt-and-braces: no generated file from this suite survives the run.
  for (const host of ['oksite', 'gated', 'denied', 'forced', 'overlap']) {
    for (const suffix of ['', '-2', '-3']) {
      rmSync(join(ROOT, `sites/${host}${suffix}.ts`), { force: true });
      rmSync(join(ROOT, `sites/${host}${suffix}.config.json`), { force: true });
    }
  }
});

test('unauthenticated add launch: 401 JSON for POST, 302 for the status GET; nothing launches', async () => {
  const fx = await addFixture();
  const stub = stubFetch(siteRoutes('oksite.test'));
  try {
    const post = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://oksite.test/news', name: 'Ok Site' }),
    });
    assert.equal(post.status, 401);
    assert.deepEqual(await post.json(), { error: 'authentication required' });

    const status = await fx.app.request(`${BASE}/admin/add/status?url=https%3A%2F%2Foksite.test%2Fnews`);
    assert.equal(status.status, 302);
    assert.equal(status.headers.get('location'), '/admin/login');

    // Nothing was launched unauthenticated: no fetch, no rows.
    assert.deepEqual(stub.fetched, []);
    assert.deepEqual(fx.db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('the add route is POST-only (GET is not an action) and the status GET 404s for an unknown URL', async () => {
  const fx = await addFixture();
  const stub = stubFetch(siteRoutes('oksite.test'));
  try {
    const cookie = await login(fx.app);
    const get = await fx.app.request(`${BASE}/admin/add`, { headers: { cookie } });
    assert.notEqual(get.status, 200);

    const unknown = await jobStatus(fx.app, cookie, 'https://never.test/news');
    assert.equal(unknown.status, 404);
    assert.match(String(unknown.error), /no add job/);

    assert.deepEqual(stub.fetched, []);
    assert.deepEqual(fx.db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('input shape: non-JSON, missing url and non-http(s) URLs are 400 field errors; nothing launches', async () => {
  const fx = await addFixture();
  const stub = stubFetch(siteRoutes('oksite.test'));
  try {
    const cookie = await login(fx.app);

    const form = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
      body: 'url=https%3A%2F%2Foksite.test%2Fnews',
    });
    assert.equal(form.status, 400);

    const missing = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ name: 'No URL' }),
    });
    assert.equal(missing.status, 400);
    const missingBody = (await missing.json()) as { error?: string; fields?: Record<string, string> };
    assert.ok(missingBody.fields?.['url'], 'the url field must carry the error');

    const badScheme = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url: 'ftp://oksite.test/news', name: 'Bad Scheme' }),
    });
    assert.equal(badScheme.status, 400);
    const badBody = (await badScheme.json()) as { fields?: Record<string, string> };
    assert.match(String(badBody.fields?.['url']), /http\(s\)/);

    // No launch happened for any rejected body.
    assert.deepEqual(stub.fetched, []);
    assert.deepEqual(fx.db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('launch: the shared add() service runs in the background; the job reports the registered feed', async () => {
  const fx = await addFixture();
  const stub = stubFetch(siteRoutes('oksite.test'));
  let site: string | undefined;
  try {
    const cookie = await login(fx.app);
    const url = 'https://oksite.test/news';
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url, name: 'Ok Site' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });

    const job = await waitForTerminalJob(fx.app, cookie, url);
    site = job.result?.site;
    assert.equal(job.state, 'done');
    assert.equal(job.error, null);
    assert.ok(job.result);
    assert.match(job.result.site, /^oksite/);
    assert.equal(job.result.section, 'news');
    assert.equal(job.result.newDomain, true);

    // The job's progress log is the add service's own log (honest reporting).
    assert.ok(job.log.some((l) => l.includes('robots:')), 'the robots.txt verdict must be reported');
    assert.ok(job.log.some((l) => l.includes('Registered site')));

    // The registration really happened — same rows `rssify add` commits.
    assert.ok(getSite(fx.db, job.result.site));
    assert.ok(listSections(fx.db, job.result.site).some((s) => s.section === 'news'));
  } finally {
    stub.restore();
    removeGeneratedSite(site);
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('server-only YAML: Admin add and runtime scrape never dispatch to optional providers', async (t) => {
  // Skip pacing without adding any defaults or backend settings to the YAML.
  const delay = DEFAULT_CONFIG.defaults.scrape_delay;
  DEFAULT_CONFIG.defaults.scrape_delay = { lower_sec: 0, upper_sec: 0 };
  t.after(() => { DEFAULT_CONFIG.defaults.scrape_delay = delay; });
  const origin = `https://server-only-${randomUUID().slice(0, 8)}.test`;
  const date = new Date().toISOString().slice(0, 10);
  const articles = ['alpha', 'beta', 'gamma'].map((slug) => `${origin}/news/${date}/${slug}-story`);
  const sitemap = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${articles.map(
    (u) => `<url><loc>${u}</loc><lastmod>${date}</lastmod></url>`,
  ).join('')}</urlset>`;

  for (const status of [200, 403, 429]) {
    await t.test(`publisher article HTTP ${status}`, async () => {
      const fx = await addFixture('server:\n  host: 0.0.0.0\n  port: 3000\n');
      const firecrawlTargets: string[] = [];
      const stub = stubFetch((request, init) => {
        const firecrawl = request === 'https://api.firecrawl.dev/v2/scrape';
        const target = firecrawl ? (JSON.parse(String(init?.body)).url as string) : request;
        if (firecrawl) firecrawlTargets.push(target);
        let html: string;
        if (target === `${origin}/robots.txt`) return new Response(`User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`);
        if (target === origin || target === `${origin}/`) html = '<html><head><title>Market News</title></head><body>Latest market news</body></html>';
        else if (target === `${origin}/sitemap.xml`) html = sitemap;
        else if (articles.includes(target)) {
          // On the preview base discovery can succeed through Firecrawl, but
          // the keyless article requests hit its credit limit.
          if (firecrawl) return new Response('Free-tier credits exhausted', { status: 429, headers: { 'retry-after': '0' } });
          if (status !== 200) return new Response('', { status, headers: { 'retry-after': '3600' } });
          html = `<html lang="en"><head><title>Market Technology Story</title><meta property="article:published_time" content="${date}T00:00:00Z"></head><body><article><p>${'A substantial report about payment technology and markets today. '.repeat(12)}</p></article></body></html>`;
        } else return new Response('', { status: 404 });
        return firecrawl ? Response.json({ data: { html } }) : new Response(html);
      });
      let site: string | undefined;
      try {
        const cookie = await login(fx.app);
        const res = await fx.app.request(`${BASE}/admin/add`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ url: origin, name: 'Server Only' }),
        });
        assert.equal(res.status, 200);
        const job = await waitForTerminalJob(fx.app, cookie, origin);
        site = job.result?.site;
        const assertNoProviders = () => assert.deepEqual(stub.fetched.filter((u) => new URL(u).origin !== origin), [],
          `unexpected provider calls, Firecrawl targets: ${firecrawlTargets.join(', ')}; job: ${job.error}`);
        assertNoProviders();
        assert.ok(stub.fetched.includes(origin) || stub.fetched.includes(`${origin}/`));
        assert.ok(stub.fetched.includes(`${origin}/sitemap.xml`));
        assert.ok(stub.fetched.some((u) => articles.includes(u)));
        assert.equal(job.state, status === 200 ? 'done' : 'failed', job.error ?? 'unexpected job state');
        if (status === 200) {
          assert.ok(site);
          const config = loadConfig(fx.paths);
          config.storage = fx.config.storage;
          stub.fetched.length = 0;
          const result = await runSiteScrape(fx.db, config, site);
          assert.equal(result?.newItems, articles.length);
          assert.ok(stub.fetched.some((u) => articles.includes(u)));
          assertNoProviders();
        } else {
          assert.deepEqual(fx.db.prepare('SELECT site FROM sites').all(), []);
          assert.deepEqual(fx.db.prepare('SELECT section FROM sections').all(), []);
        }
      } finally {
        stub.restore();
        const generated = fx.db.prepare('SELECT site FROM sites').all() as { site: string }[];
        for (const row of generated) removeGeneratedSite(row.site);
        removeGeneratedSite(site);
        fx.db.close();
        await removeTempDir(fx.dir);
      }
    });
  }
});

test('add rejects an exhausted article engine priority before any outbound request', async () => {
  const origin = `https://no-engine-${randomUUID().slice(0, 8)}.test`;
  const fx = await addFixture('defaults:\n  engine_priority:\n    - firecrawl\n');
  const stub = stubFetch(() => {
    throw new Error('unexpected outbound request');
  });
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url: origin, name: 'No Engine' }),
    });
    assert.equal(res.status, 200);
    const job = await waitForTerminalJob(fx.app, cookie, origin);
    assert.equal(job.state, 'failed');
    assert.match(String(job.error), /No configured article engine/);
    assert.deepEqual(stub.fetched, []);
    assert.deepEqual(fx.db.prepare('SELECT site FROM sites').all(), []);
    assert.deepEqual(fx.db.prepare('SELECT section FROM sections').all(), []);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('add to an existing feed rejects its saved Firecrawl-only priority before any outbound request', async () => {
  const origin = `https://saved-override-${randomUUID().slice(0, 8)}.test`;
  const fx = await addFixture('server:\n  host: 0.0.0.0\n  port: 3000\n');
  const stub = stubFetch(() => {
    throw new Error('unexpected outbound request');
  });
  try {
    insertSite(fx.db, {
      ...siteRow('existingfeed'),
      url: origin,
      config_json: JSON.stringify({ extract: { enginePriority: ['firecrawl'] } }),
    });
    insertSection(fx.db, sectionRow('existingfeed', 'news'));
    const cookie = await login(fx.app);
    const url = `${origin}/extra`;
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url }),
    });
    assert.equal(res.status, 200);
    const job = await waitForTerminalJob(fx.app, cookie, url);
    assert.equal(job.state, 'failed');
    assert.match(String(job.error), /No configured article engine/);
    assert.deepEqual(stub.fetched, []);
    assert.deepEqual(listSections(fx.db, 'existingfeed').map((s) => s.section), ['news']);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('duplicate submission while the job runs: already-running, the add executes exactly once', async () => {
  const fx = await addFixture();
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => (releaseGate = r));
  const routes = siteRoutes('gated.test');
  let robotsFetches = 0;
  // Park the FIRST robots.txt fetch on the gate: the job is then
  // deterministically "running" when the second submission arrives.
  const stub = stubFetch(async (url: string) => {
    if (url === 'https://gated.test/robots.txt' && robotsFetches === 0) {
      robotsFetches += 1;
      await gate;
    }
    return routes(url);
  });
  let site: string | undefined;
  try {
    const cookie = await login(fx.app);
    const url = 'https://gated.test/news';
    const first = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url, name: 'Gated Site' }),
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, status: 'started' });

    // Second submission of the SAME URL while the job runs: reported, never
    // started (the job registry is the duplicate guard).
    const second = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url, name: 'Gated Site' }),
    });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { ok: true, status: 'already-running', url });

    releaseGate();
    const job = await waitForTerminalJob(fx.app, cookie, url);
    site = job.result?.site;
    assert.equal(job.state, 'done');
    assert.match(job.result?.site ?? '', /^gated/);
    // The add ran exactly once: one robots.txt fetch, one site row.
    assert.equal(robotsFetches, 1);
    assert.equal(stub.fetched.filter((u) => u === 'https://gated.test/robots.txt').length, 1);
    assert.equal(fx.db.prepare('SELECT site FROM sites').all().length, 1);
  } finally {
    stub.restore();
    removeGeneratedSite(site);
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('overlapping different URLs/aliases while an add runs: already-running, nothing else commits; retry works after completion', async () => {
  const fx = await addFixture();
  let releaseGate!: () => void;
  const gate = new Promise<void>((r) => (releaseGate = r));
  const routes = siteRoutes('overlap.test');
  const homepage = `<html><head><title>Overlap News</title></head><body>
<a href="/news/2026-08-12/alpha-story">A substantial headline about payment technology</a>
<a href="/news/2026-08-13/beta-story">Another substantial headline about markets today</a>
<a href="/news/2026-08-14/gamma-story">Third substantial headline about banking news</a>
</body></html>`;
  let robotsFetches = 0;
  const stub = stubFetch(async (url: string) => {
    if (url === 'https://overlap.test/robots.txt' && robotsFetches === 0) {
      robotsFetches += 1;
      await gate;
    }
    if (url === 'https://overlap.test/extra') {
      return new Response(homepage, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return routes(url);
  });
  let site: string | undefined;
  try {
    const cookie = await login(fx.app);
    const firstUrl = 'https://overlap.test/news';
    const first = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url: firstUrl, name: 'Overlap Site' }),
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, status: 'started' });

    // Different path on the same origin and a trailing-slash alias are both
    // busy answers naming the active job; neither starts or queues an add.
    for (const url of ['https://overlap.test/sports', 'https://overlap.test/news/']) {
      const busy = await fx.app.request(`${BASE}/admin/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ url, name: 'Overlap Site' }),
      });
      assert.equal(busy.status, 200);
      assert.deepEqual(await busy.json(), { ok: true, status: 'already-running', url: firstUrl });
    }
    assert.equal(stub.fetched.filter((u) => u.includes('/sports')).length, 0);
    assert.equal(fx.db.prepare('SELECT site FROM sites').all().length, 0);

    releaseGate();
    const job = await waitForTerminalJob(fx.app, cookie, firstUrl);
    site = job.result?.site;
    assert.equal(job.state, 'done');
    assert.equal(job.result?.section, 'news');
    assert.equal(job.result?.newDomain, true);
    assert.equal(fx.db.prepare('SELECT site FROM sites').all().length, 1);
    assert.deepEqual(listSections(fx.db, site!).map((s) => s.section), ['news']);

    // After completion a new submission starts normally and attaches a section.
    const retryUrl = 'https://overlap.test/extra';
    const retry = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url: retryUrl }),
    });
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { ok: true, status: 'started' });
    const retryJob = await waitForTerminalJob(fx.app, cookie, retryUrl);
    assert.equal(retryJob.state, 'done');
    assert.equal(retryJob.result?.site, site);
    assert.equal(retryJob.result?.section, 'extra');
    assert.equal(retryJob.result?.newDomain, false);
    assert.equal(fx.db.prepare('SELECT site FROM sites').all().length, 1);
    assert.deepEqual(listSections(fx.db, site!).map((s) => s.section).sort(), ['extra', 'news']);
  } finally {
    stub.restore();
    removeGeneratedSite(site);
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('robots.txt denial refuses the add unless the explicit override is checked; the failure is reported honestly', async () => {
  const fx = await addFixture();
  const deny = 'User-agent: *\nDisallow: /\n';
  const stub = stubFetch(siteRoutes('denied.test', { robots: deny }));
  try {
    const cookie = await login(fx.app);
    const url = 'https://denied.test/news';
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url, name: 'Denied Site' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });

    const job = await waitForTerminalJob(fx.app, cookie, url);
    assert.equal(job.state, 'failed');
    assert.match(String(job.error), /refusing to add https:\/\/denied\.test\/news/);
    assert.match(String(job.error), /robots\.txt/);
    assert.match(String(job.error), /disallows crawling this path/);
    // The gate ran before any side effect: no rows, no fetch of the index.
    assert.deepEqual(fx.db.prepare('SELECT site FROM sites').all(), []);
    assert.equal(stub.fetched.filter((u) => u === 'https://denied.test/news').length, 0);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('the explicit override proceeds past a robots.txt denial (add-time only) and the warning is reported', async () => {
  const fx = await addFixture();
  const deny = 'User-agent: *\nDisallow: /\n';
  const stub = stubFetch(siteRoutes('forced.test', { robots: deny }));
  let site: string | undefined;
  try {
    const cookie = await login(fx.app);
    const url = 'https://forced.test/news';
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url, name: 'Forced Site', force: true }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });

    const job = await waitForTerminalJob(fx.app, cookie, url);
    site = job.result?.site;
    assert.equal(job.state, 'done');
    assert.match(job.result?.site ?? '', /^forced/);
    // The override is logged as a warning in the job's progress — honest.
    assert.ok(job.log.some((l) => l.includes('robots: WARNING') && l.includes('disallows crawling')));
    assert.ok(getSite(fx.db, job.result!.site));
  } finally {
    stub.restore();
    removeGeneratedSite(site);
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('markup: the dashboard carries the registration form with the explicit override control', async () => {
  const fx = await addFixture();
  try {
    const cookie = await login(fx.app);
    const dash = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    assert.equal(dash.status, 200);
    const html = await dash.text();
    const formTags = html.match(/<form[^>]*>/g) ?? [];
    const addFormTag = formTags.find((t) => t.includes('data-add-feed'));
    assert.ok(addFormTag, 'the dashboard must carry the add-feed form');
    assert.match(String(addFormTag), /action="\/admin\/add"/);
    assert.match(html, /<input[^>]*id="add-url"[^>]*name="url"[^>]*required/);
    assert.match(html, /<input[^>]*id="add-name"[^>]*name="name"/);
    assert.match(html, /<input[^>]*id="add-force"[^>]*name="force"[^>]*type="checkbox"/);
    assert.match(html, /<button[^>]*data-add-submit[^>]*>Add feed<\/button>/);
    // The override is opt-in: the checkbox carries no `checked` attribute.
    assert.doesNotMatch(html, /id="add-force"[^>]*checked/);
    // The override semantics are stated in the form itself.
    assert.match(html, /robots\.txt/);
    assert.match(html, /add-time only/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

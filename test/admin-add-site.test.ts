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
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, loadConfig, type AppConfig } from '../src/config.ts';
import { add } from '../src/add.ts';
import { runSiteScrape } from '../src/scraper.ts';
import { logger, ROOT } from '../src/logger.ts';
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

async function addFixture(yaml?: string, engine: AppConfig['defaults']['engine'] = 'plain'): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  config.storage.data_dir = join(dir, 'content');
  // The synthetic fixtures are served through stubbed plain fetches (the
  // add-auto-discovery pattern): no browser/firecrawl backend in the loop.
  config.defaults.engine = engine;
  if (engine === 'firecrawl') {
    config.defaults.engine_priority = ['firecrawl'];
    config.backends.firecrawl.api_key = 'fixture-key';
  }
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
const ALERT_URL = 'https://www.google.com/alerts/feeds/synthetic-account/synthetic-private-token';

async function postAdd(fx: Fixture, cookie: string, body: Record<string, unknown>) {
  return fx.app.request(`${BASE}/admin/add`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('Google Alerts registers like gnews add and keeps the source URL private', async (t) => {
  const fx = await addFixture();
  const cli = await addFixture();
  const cron = '*/7 * * * *';
  assert.notEqual(cron, DEFAULT_CONFIG.defaults.schedule);
  for (const fixture of [fx, cli]) {
    fixture.config.defaults.schedule = cron;
    await writeFile(fixture.paths.configPath, YAML.stringify(fixture.config), 'utf8');
  }
  const previousLevel = logger.level;
  logger.level = 'info';
  t.after(() => { logger.level = previousLevel; });
  const logOutput: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (...args: Parameters<typeof write>) => {
    logOutput.push(String(args[0]));
    return write(...args);
  });
  const stub = stubFetch((url) => {
    assert.equal(url, ALERT_URL, 'only the scheduled scraper may fetch the private feed');
    return new Response('', { status: 404 });
  });
  try {
    const cookie = await login(fx.app);
    const { stdout } = await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'add', 'Private Topic', ALERT_URL], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: cli.paths.configPath, RSSIFY_ENV_PATH: cli.paths.envPath, RSSIFY_TEST: '1' },
    });
    assert.ok(!stdout.includes(ALERT_URL));
    const res = await postAdd(fx, cookie, { type: 'google-alerts', url: ALERT_URL, name: ' Private Topic ' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'registered', result: { site: 'googlenews', section: 'private-topic' } });
    const site = getSite(fx.db, 'googlenews')!;
    assert.equal(site.title, 'Google Alerts');
    assert.equal(site.url, 'https://www.google.com/alerts');
    assert.equal(site.module_path, 'sites/googlenews.ts');
    assert.equal(site.schedule, cron);
    const sections = listSections(fx.db, 'googlenews');
    assert.equal(sections.length, 1);
    assert.deepEqual(
      { section: sections[0].section, title: sections[0].title, index_url: sections[0].index_url },
      { section: 'private-topic', title: 'Private Topic', index_url: ALERT_URL },
    );
    const omitCreatedAt = <T extends { created_at: number }>({ created_at: _ignored, ...fields }: T) => fields;
    assert.deepEqual(omitCreatedAt(site), omitCreatedAt(getSite(cli.db, 'googlenews')!));
    assert.deepEqual(sections.map(omitCreatedAt), listSections(cli.db, 'googlenews').map(omitCreatedAt));
    const pasted = await postAdd(fx, cookie, { url: ALERT_URL, name: 'Pasted Topic', force: true });
    assert.equal(pasted.status, 400);
    const pastedText = await pasted.text();
    assert.match(pastedText, /Google Alerts/);
    assert.ok(!pastedText.includes(ALERT_URL));
    assert.equal(listSections(fx.db, 'googlenews').length, 1, 'Website submission must not auto-register an Alerts topic');
    assert.deepEqual(stub.fetched, [], 'registration does not fetch the feed, robots.txt, or sitemaps');
    assert.equal((await jobStatus(fx.app, cookie, ALERT_URL)).status, 404);
    const duplicate = await postAdd(fx, cookie, { type: 'google-alerts', url: ALERT_URL, name: 'Private Topic!' });
    assert.equal(duplicate.status, 400);
    assert.match(await duplicate.text(), /already registered/i);
    assert.deepEqual(
      listSections(fx.db, 'googlenews').map((sec) => ({ section: sec.section, title: sec.title, index_url: sec.index_url })),
      [{ section: 'private-topic', title: 'Private Topic', index_url: ALERT_URL }],
      'a duplicate slug must not replace the stored topic',
    );
    fx.db.prepare('UPDATE sites SET last_error = ? WHERE site = ?').run(
      `discover failed: ${ALERT_URL}`,
      'googlenews',
    );
    for (const path of ['/', '/googlenews', '/googlenews/private-topic.xml', '/googlenews/status', '/feed/googlenews/articles']) {
      const response = await fx.app.request(BASE + path);
      assert.equal(response.status, 200, path);
      assert.doesNotMatch(await response.text(), /synthetic-account|synthetic-private-token/, path);
    }
    fx.config.defaults.scrape_delay = { lower_sec: 0.001, upper_sec: 0.001 };
    const scrape = await runSiteScrape(fx.db, fx.config, 'googlenews', 'private-topic');
    assert.ok(scrape);
    assert.match(scrape.error ?? '', /could not read the private Google Alerts feed/i);
    assert.ok(!scrape.error?.includes(ALERT_URL));
    assert.deepEqual(stub.fetched, [ALERT_URL]);
    const allLogs = logOutput.join('');
    assert.ok(!allLogs.includes(ALERT_URL));
    assert.ok(!allLogs.includes('synthetic-account'));
    assert.ok(!allLogs.includes('synthetic-private-token'));
    for (const path of ['/', '/googlenews', '/googlenews/private-topic.xml', '/googlenews/status', '/feed/googlenews/articles']) {
      const response = await fx.app.request(BASE + path);
      assert.equal(response.status, 200, path);
      const text = await response.text();
      assert.doesNotMatch(text, /synthetic-account|synthetic-private-token/, path);
      if (path !== '/googlenews/status') assert.match(text, /Google Alerts/, path);
    }
    const root = await fx.app.request(BASE + '/');
    assert.match(await root.text(), /href="\/googlenews\/private-topic\.xml"/);
    const admin = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    assert.equal(admin.status, 200);
    assert.match(await admin.text(), /Google Alerts/);
  } finally {
    stub.restore();
    fx.db.close();
    cli.db.close();
    await removeTempDir(fx.dir);
    await removeTempDir(cli.dir);
  }
});

test('shared generic add rejects private Alerts feed URLs but not the public Alerts landing page', async () => {
  const fx = await addFixture();
  const stub = stubFetch((url) => {
    if (url === 'https://www.google.com/robots.txt') return new Response('', { status: 404 });
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    const privateErr = await add(fx.db, fx.config, ALERT_URL, 'Private Add', { force: true }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(privateErr instanceof Error);
    assert.match(privateErr.message, /rssify gnews add/);
    assert.ok(!privateErr.message.includes(ALERT_URL));
    assert.ok(!privateErr.message.includes('synthetic-account'));
    assert.ok(!privateErr.message.includes('synthetic-private-token'));
    assert.equal(stub.fetched.length, 0);
    assert.equal((fx.db.prepare('SELECT COUNT(*) AS n FROM sites').get() as { n: number }).n, 0);

    const landingErr = await add(fx.db, fx.config, 'https://www.google.com/alerts', 'Public Alerts', { force: true }).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(landingErr instanceof Error);
    assert.doesNotMatch(landingErr.message, /rssify gnews add/);
    assert.ok(stub.fetched.includes('https://www.google.com/robots.txt'));
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('explicit YouTube registration shares the existing channel flow for handle and channel-ID pages', async () => {
  const fx = await addFixture();
  const handle = 'https://www.youtube.com/@test-channel';
  const ids = ['UCaaaaaaaaaaaaaaaaaaaaaa', 'UCbbbbbbbbbbbbbbbbbbbbbb'];
  const channelUrl = (id: string) => `https://www.youtube.com/channel/${id}`;
  const feedUrl = (id: string) => `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
  const atom = (id: string) => `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>Test channel ${id}</title><author><name>Channel author</name></author><entry><yt:videoId>faketest000</yt:videoId><title>Test video</title><published>2023-08-01T00:00:00Z</published><link href="https://www.youtube.com/watch?v=faketest000"/></entry></feed>`;
  const stub = stubFetch((url) => {
    if (url === handle) return new Response(`<link rel="canonical" href="${channelUrl(ids[0])}">`);
    for (const id of ids) {
      if (url === feedUrl(id)) return new Response(atom(id));
    }
    if (url.startsWith('https://www.youtube.com/watch?')) return new Response('<html>Test</html>');
    throw new Error(`Unexpected fetch: ${url}`);
  });
  try {
    const cookie = await login(fx.app);
    for (const [index, url] of [handle, channelUrl(ids[1])].entries()) {
      const fetchedBefore = stub.fetched.length;
      const res = await postAdd(fx, cookie, { type: 'youtube', url, name: `Channel ${index}` });
      assert.equal(res.status, 200);
      const job = await waitForTerminalJob(fx.app, cookie, url);
      assert.equal(job.state, 'done', job.error ?? '');
      const site = getSite(fx.db, job.result!.site);
      assert.equal(site?.module_path, 'sites/youtube-channel.ts');
      assert.equal(site?.url, channelUrl(ids[index]));
      assert.equal(site?.title, `Channel ${index}`);
      const sections = listSections(fx.db, site!.site);
      assert.equal(sections.length, 1);
      assert.equal(sections[0].section, 'videos');
      assert.equal(sections[0].index_url, feedUrl(ids[index]));
      const newAtomFetches = stub.fetched
        .slice(fetchedBefore)
        .filter((requested) => requested.includes('/feeds/videos.xml?channel_id='));
      assert.ok(newAtomFetches.length >= 1);
      assert.ok(newAtomFetches.every((requested) => requested === feedUrl(ids[index])));
    }
    assert.equal(stub.fetched.filter((url) => url === handle).length, 1);
    assert.ok(!stub.fetched.some((url) => /robots\.txt|sitemap/.test(url)));
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('unsupported feed inputs produce guidance without fetching or echoing the URL', async () => {
  const fx = await addFixture();
  const stub = stubFetch(() => { throw new Error('No fetch expected'); });
  try {
    const cookie = await login(fx.app);
    for (const [type, url, name, hint] of [
      ['website', 'https://news.google.com/rss/search?q=topic', 'Alerts', /RSS feed delivery/],
      ['website', 'https://www.google.com/alerts', 'Alerts', /RSS feed delivery/],
      ['website', ALERT_URL, 'Alerts', /Google Alerts/],
      ['website', 'https://www.google.com./alerts/feeds/synthetic-account/synthetic-private-token', 'Alerts', /Google Alerts/],
      ['website', 'https://www.google.com/%61lerts/feeds/synthetic-account/synthetic-private-token', 'Alerts', /Google Alerts/],
      ['website', 'https://www.google.com/%61lerts/feeds/synthetic-account/synthetic-private-%', 'Alerts', /Google Alerts/],
      ['website', 'https://www.google.com/alerts%2Ffeeds/synthetic-account/synthetic-private-token', 'Alerts', /Google Alerts/],
      ['website', 'https://www.google.com/%61lerts%2Ffeeds/synthetic-account/synthetic-private-%', 'Alerts', /Google Alerts/],
      ['website', 'https://www.google.com//alerts/feeds/synthetic-account/synthetic-private-token', 'Alerts', /Google Alerts/],
      ['website', 'https://www.google.com/%2Falerts/feeds/synthetic-account/synthetic-private-token', 'Alerts', /Google Alerts/],
      ['google-alerts', 'https://example.test/feed.xml', 'Alerts', /RSS feed delivery/],
      ['google-alerts', 'http://www.google.com/alerts/feeds/synthetic-account/synthetic-private-token', 'Alerts', /HTTPS/],
      ['google-alerts', 'https://google.com/alerts/feeds/synthetic-account/synthetic-private-token', 'Alerts', /HTTPS/],
      ['google-alerts', `${ALERT_URL}?x=1`, 'Alerts', /RSS feed delivery/],
      ['google-alerts', `${ALERT_URL}?`, 'Alerts', /RSS feed delivery/],
      ['google-alerts', `${ALERT_URL}#frag`, 'Alerts', /RSS feed delivery/],
      ['google-alerts', `${ALERT_URL}#`, 'Alerts', /RSS feed delivery/],
      ['google-alerts', `${ALERT_URL}/`, 'Alerts', /RSS feed delivery/],
      ['google-alerts', 'https://www.google.com:443/alerts/feeds/synthetic-account/synthetic-private-token', 'Alerts', /RSS feed delivery/],
      ['google-alerts', ALERT_URL, '', /topic name/i],
      ['youtube', 'https://www.youtube.com/watch?v=faketest000', 'Videos', /channel page/],
      ['youtube', 'https://www.youtube.com/playlist?list=fake', 'Videos', /channel page/],
      ['youtube', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCfake', 'Videos', /channel page/],
      ['youtube', 'https://www.youtube.com/@test-channel/live', 'Videos', /channel page/],
      ['youtube', `https://www.youtube.com/channel/${'UC' + 'a'.repeat(22)}extra`, 'Videos', /channel page/],
      ['youtube', 'https://www.youtube.com/@test-channel', '', /feed name/],
    ] as const) {
      const res = await postAdd(fx, cookie, { type, url, name });
      assert.equal(res.status, 400);
      const text = await res.text();
      assert.match(text, hint);
      if (url !== 'https://www.google.com/alerts') assert.ok(!text.includes(url));
    }
    assert.deepEqual(stub.fetched, []);
    assert.equal((fx.db.prepare('SELECT COUNT(*) AS n FROM sites').get() as { n: number }).n, 0);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('authenticated dashboard renders the Add a feed guidance for all three feed types', async () => {
  const fx = await addFixture();
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /value="website"[^>]*checked/);
    assert.match(html, /value="youtube"/);
    assert.match(html, /value="google-alerts"/);
    assert.match(html, /https:\/\/www\.youtube\.com\/@handle/);
    assert.match(html, /https:\/\/www\.youtube\.com\/channel\/UC/);
    assert.match(html, /Individual videos, playlists and raw Atom URLs are not channel inputs/);
    assert.match(html, /choose RSS feed under Deliver to/i);
    assert.match(html, /https:\/\/www\.google\.com\/alerts\/feeds/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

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
    assert.match(String(unknown.error), /no add job/i);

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

function captureAddLogs(t: TestContext) {
  const records: Array<Record<string, unknown>> = [];
  const output: string[] = [];
  const previousLevel = logger.level;
  logger.level = 'info';
  t.after(() => { logger.level = previousLevel; });
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (...args: Parameters<typeof write>) => {
    const text = String(args[0]);
    output.push(text);
    if (!text.startsWith('{')) return write(...args);
    const record = JSON.parse(text);
    if (record.operation !== 'admin-add') return write(...args);
    records.push(record);
    return true;
  });
  return { records, output };
}

function assertAddLogSequence(records: Array<Record<string, unknown>>, terminal: string) {
  assert.equal(records[0]?.event, 'started');
  assert.equal(records.at(-1)?.event, terminal);
  assert.equal(typeof records[0]?.jobId, 'string');
  assert.ok(records.every((record) => record.jobId === records[0].jobId));
}

test('launch: the shared add() service runs in the background; the job reports the registered feed', async (t) => {
  const { records, output } = captureAddLogs(t);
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
    assertAddLogSequence(records, 'succeeded');
    assert.ok(records.some((r) => r.event === 'progress' && r.stage === 'robots'));
    assert.doesNotMatch(output.join(''), /oksite\.test|Ok Site/);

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

test('Admin add logs a successful publisher 429 retry with bounded fields', async (t) => {
  const { records, output } = captureAddLogs(t);
  const fx = await addFixture();
  const baseRoutes = siteRoutes('publisher-retry.test');
  const origin = 'https://publisher-retry.test';
  const articleUrl = `${origin}/news/2026-08-12/alpha-story`;
  let attempts = 0;
  const stub = stubFetch(async (url) => {
    if (url === articleUrl && ++attempts === 1) {
      return new Response('secret publisher response body', {
        status: 429,
        headers: { 'Retry-After': '1' },
      });
    }
    return baseRoutes(url);
  });
  let site: string | undefined;
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url: `${origin}/news`, name: 'Retry Site' }),
    });
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });
    const job = await waitForTerminalJob(fx.app, cookie, `${origin}/news`);
    site = job.result?.site;
    assert.equal(job.state, 'done');
    assert.equal(attempts, 2);
    const retries = records.filter((r) => r.event === 'progress' && r.stage === 'provider-retry');
    assert.equal(retries.length, 1);
    assert.equal(retries[0]?.provider, 'plain');
    assert.equal(retries[0]?.status, 429);
    assert.equal(retries[0]?.apiStatus, undefined);
    assert.equal(retries[0]?.waitSeconds, 1);
    assert.match(String(retries[0]?.msg), /Publisher rate limited the request \(HTTP 429\); cooldown planned for 1s/);
    assert.doesNotMatch(output.join(''), /publisher-retry\.test|secret publisher response body|Retry Site/);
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

for (const final of [
  { outcome: 'http', apiStatus: 429, status: undefined, retryReason: undefined, message: /firecrawl API returned HTTP 429 \(rate limited\)/ },
  { outcome: 'empty-metadata', apiStatus: undefined, status: 403, retryReason: 'firecrawl returned no HTML', message: /Publisher returned HTTP 403 \(access denied\)/ },
  { outcome: 'empty-metadata', apiStatus: undefined, status: 200, retryReason: 'firecrawl returned no HTML', message: /firecrawl returned no HTML \(Publisher returned HTTP 200\)/ },
  { outcome: 'empty', apiStatus: undefined, status: undefined, retryReason: 'firecrawl returned no HTML', message: /firecrawl returned no HTML/ },
  { outcome: 'network', apiStatus: undefined, status: undefined, retryReason: 'request failed', message: /request failed$/ },
  { outcome: 'invalid-json', apiStatus: undefined, status: undefined, retryReason: 'firecrawl response could not be decoded', message: /firecrawl response could not be decoded/ },
  { outcome: 'body-read-failure', apiStatus: undefined, status: undefined, retryReason: 'response body could not be read', message: /response body could not be read/ },
  { outcome: 'body-timeout', apiStatus: undefined, status: undefined, retryReason: 'request timed out', message: /request timed out/ },
  { outcome: 'http-body-timeout', apiStatus: 503, status: undefined, retryReason: 'request timed out', message: /request timed out \(firecrawl API returned HTTP 503 \(service unavailable or failing\)\)/ },
]) {
  test(`listing fetch logs a retry and the terminal outcome ${final.message.source}`, async (t) => {
    const { records, output } = captureAddLogs(t);
    const fx = await addFixture(undefined, 'firecrawl');
    const origin = `https://retry-${final.outcome}-${final.apiStatus ?? final.status ?? 'none'}.test`;
    const url = `${origin}/private-index?token=query-secret#private-fragment`;
    const body = 'provider-secret https://signup.test/private';
    const waitSeconds = final.apiStatus === 429 ? 1 : 0;
    let attempts = 0;
    const stub = stubFetch((requestUrl, init) => {
      if (requestUrl === `${origin}/robots.txt`) return new Response('', { status: 404 });
      assert.equal(requestUrl, 'https://api.firecrawl.dev/v2/scrape');
      assert.equal(JSON.parse(String(init?.body)).url, url);
      if (++attempts === 1) {
        return new Response(body, { status: 429, headers: { 'Retry-After': String(waitSeconds) } });
      }
      if (final.outcome === 'http') return new Response(body, { status: final.apiStatus });
      if (final.outcome === 'network') throw new TypeError(`fetch failed ${url} ${body}`);
      if (final.outcome === 'invalid-json') {
        return new Response(`<html>${body}</html>`, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (final.outcome === 'body-read-failure') {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          async json(): Promise<never> { throw new TypeError(`terminated provider-secret ${url}`); },
        } as unknown as Response;
      }
      if (final.outcome === 'body-timeout') {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          async json(): Promise<never> { throw new DOMException(`provider-secret ${url}`, 'TimeoutError'); },
        } as unknown as Response;
      }
      if (final.outcome === 'http-body-timeout') {
        return {
          status: 503,
          ok: false,
          headers: new Headers(),
          async text(): Promise<never> { throw new DOMException(`provider-secret ${url}`, 'TimeoutError'); },
        } as unknown as Response;
      }
      return final.status !== undefined
        ? Response.json({ data: { html: '', metadata: { statusCode: final.status } } })
        : Response.json({ data: { html: '' } });
    });
    try {
      const cookie = await login(fx.app);
      const res = await fx.app.request(`${BASE}/admin/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ url, name: 'Sensitive feed name' }),
      });
      assert.deepEqual(await res.json(), { ok: true, status: 'started' });
      const job = await waitForTerminalJob(fx.app, cookie, url);
      assert.equal(job.state, 'failed');
      assert.equal(attempts, 2);
      assertAddLogSequence(records, 'failed');
      assert.match(String(records.find((r) => r.stage === 'robots')?.msg), /robots\.txt/);
      assert.match(String(records.find((r) => r.stage === 'index-fetch')?.msg), /Fetching the publisher listing page/);
      const retries = records.filter((r) => r.stage === 'provider-retry');
      assert.equal(retries.length, 1);
      assert.equal(retries[0]?.waitSeconds, waitSeconds);
      assert.match(String(retries[0]?.msg), new RegExp(`firecrawl API.*429.*retrying in ${waitSeconds}s`));
      const retryFailures = records.filter((r) => r.stage === 'provider-retry-failed');
      assert.equal(retryFailures.length, 1);
      assert.equal(retryFailures[0]?.event, 'progress');
      assert.equal(retryFailures[0]?.provider, 'firecrawl');
      assert.equal(retryFailures[0]?.apiStatus, final.apiStatus);
      assert.equal(retryFailures[0]?.status, final.status);
      assert.equal(retryFailures[0]?.reason, final.retryReason);
      assert.match(String(retryFailures[0]?.msg), /^firecrawl request failed after retry/);
      if (final.retryReason !== undefined) {
        assert.ok(String(retryFailures[0]?.msg).startsWith(`firecrawl request failed after retry: ${final.retryReason}`));
      }
      assert.match(String(retryFailures[0]?.msg), final.message);
      const terminal = records.at(-1);
      assert.equal(terminal?.stage, 'index-fetch');
      assert.equal(terminal?.provider, 'firecrawl');
      assert.equal(terminal?.apiStatus, final.apiStatus);
      assert.equal(terminal?.status, final.status);
      assert.match(String(terminal?.msg), /failed during listing page fetch/);
      assert.match(String(terminal?.msg), final.message);
      assert.match(String(terminal?.reason), final.message);
      assert.doesNotMatch(output.join(''), /retry-[a-z0-9-]+\.test|private-index|query-secret|private-fragment|Sensitive feed name|provider-secret|signup\.test|dashboard|Admin add progress/);
    } finally {
      stub.restore();
      fx.db.close();
      await removeTempDir(fx.dir);
    }
  });
}

test('sitemap discovery followed by Firecrawl candidate failures is visible in Admin and redacted on stdout', async (t) => {
  const { records, output } = captureAddLogs(t);
  const fx = await addFixture(undefined, 'firecrawl');
  const origin = 'https://add-log-failure.test';
  const url = `${origin}/news/private-path?token=query-secret#private-fragment`;
  const providerBody = 'Keyless free-tier limit; credential=provider-secret; sign up at https://signup.test/private';
  const sitemap = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/news/private-path/2026-08-12/private-story</loc></url><url><loc>${origin}/news/private-path/2026-08-13/private-target-story</loc></url><url><loc>${origin}/news/private-path/2026-08-14/private-second-story</loc></url></urlset>`;
  let privateStoryAttempts = 0;
  const stub = stubFetch((requestUrl, init) => {
    if (requestUrl === `${origin}/robots.txt`) return new Response('', { status: 404 });
    assert.equal(requestUrl, 'https://api.firecrawl.dev/v2/scrape');
    const target = new URL(JSON.parse(String(init?.body)).url);
    if (target.pathname === '/sitemap.xml') return Response.json({ data: { html: sitemap } });
    if (target.pathname === '/news/private-path') return Response.json({ data: { html: '<html><title>News</title></html>' } });
    if (target.pathname.endsWith('/private-story')) {
      privateStoryAttempts++;
      if (privateStoryAttempts === 1) {
        return new Response(providerBody, { status: 429, headers: { 'Retry-After': '0' } });
      }
      return new Response(providerBody, { status: 503 });
    }
    if (target.pathname.endsWith('/private-target-story')) {
      return Response.json({ data: { html: '', metadata: { statusCode: 429 } } });
    }
    assert.match(target.pathname, /private-second-story$/);
    throw new DOMException(`provider-secret ${url}`, 'TimeoutError');
  });
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url, name: 'Sensitive feed name' }),
    });
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });
    const job = await waitForTerminalJob(fx.app, cookie, url);
    assert.equal(job.state, 'failed');
    assert.equal(job.result, null);
    assert.ok(job.log.some((l) => l.includes('sitemap: discovered candidates')));
    assert.ok(job.log.some((l) => l.includes('Keyless free-tier')));
    assert.ok(job.log.some((l) => l.includes('provider-secret')));
    assert.match(String(job.error), /parse failed for the first candidates/);
    assert.match(String(job.error), /TimeoutError/);
    assert.doesNotMatch(String(job.error), /Keyless free-tier/);
    assert.ok(job.error?.includes(url));

    assertAddLogSequence(records, 'failed');
    assert.ok(records.some((r) => r.event === 'progress' && r.stage === 'sitemap-candidates'));
    const providerRetries = records.filter(
      (r) => r.event === 'progress' && r.stage === 'provider-retry',
    );
    assert.deepEqual(
      providerRetries.map((r) => [r.provider, r.apiStatus, r.status, r.waitSeconds]),
      [
        ['firecrawl', 429, undefined, 0],
        ['firecrawl', undefined, 429, 5],
      ],
    );
    const candidateFailures = records.filter(
      (r) => r.event === 'progress' && r.stage === 'candidate-parse-failed',
    );
    assert.deepEqual(
      candidateFailures.map((r) => [r.provider, r.apiStatus, r.status, r.reason]),
      [
        ['firecrawl', 503, undefined, undefined],
        ['firecrawl', undefined, 429, undefined],
        ['firecrawl', undefined, undefined, 'request timed out'],
      ],
    );
    const terminal = records.at(-1);
    assert.equal(terminal?.event, 'failed');
    assert.equal(terminal?.level, 50);
    assert.equal(terminal?.stage, 'dry-run-parse');
    assert.equal(terminal?.provider, undefined);
    assert.equal(terminal?.apiStatus, undefined);
    assert.equal(terminal?.status, undefined);
    assert.deepEqual(terminal?.lastSample, { provider: 'firecrawl', reason: 'request timed out' });
    assert.match(String(terminal?.reason), /^could not parse the sampled articles \(last sample: request timed out\)$/);
    assert.match(String(terminal?.msg), /dry-run article parsing: could not parse the sampled articles \(last sample: request timed out\)/i);
    assert.doesNotMatch(output.join(''), /add-log-failure\.test|private-path|query-secret|private-fragment|private-story|private-target-story|private-second-story|Sensitive feed name|provider-secret|signup\.test|Keyless free-tier/);
  } finally {
    stub.restore();
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('a failed optional sitemap probe retry is logged with bounded diagnostics', async (t) => {
  const { records, output } = captureAddLogs(t);
  const fx = await addFixture(undefined, 'firecrawl');
  const origin = 'https://sitemap-retry-failure.test';
  const url = `${origin}/news/private-path`;
  let sitemapAttempts = 0;
  const stub = stubFetch((requestUrl, init) => {
    if (requestUrl === `${origin}/robots.txt`) return new Response('', { status: 404 });
    assert.equal(requestUrl, 'https://api.firecrawl.dev/v2/scrape');
    const target = new URL(JSON.parse(String(init?.body)).url);
    if (target.pathname === '/news/private-path') {
      return Response.json({ data: { html: '<html><title>News</title></html>' } });
    }
    if (target.pathname === '/sitemap.xml') {
      sitemapAttempts++;
      if (sitemapAttempts === 1) {
        return new Response('provider-secret https://signup.test/private', {
          status: 429,
          headers: { 'Retry-After': '0' },
        });
      }
      return Response.json({ data: { html: '', metadata: { statusCode: 429.5 } } });
    }
    if (target.pathname === '/sitemap_index.xml' || target.pathname === '/wp-sitemap.xml') {
      return Response.json({ data: { html: '', metadata: { statusCode: 404 } } });
    }
    throw new Error(`unexpected fetch ${requestUrl}`);
  });
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ url, name: 'Sitemap Retry' }),
    });
    assert.deepEqual(await res.json(), { ok: true, status: 'started' });
    const job = await waitForTerminalJob(fx.app, cookie, url);
    assert.equal(job.state, 'failed');
    assertAddLogSequence(records, 'failed');
    const retryFailure = records.find((r) => r.event === 'progress' && r.stage === 'provider-retry-failed');
    assert.ok(retryFailure);
    assert.equal(retryFailure?.provider, 'firecrawl');
    assert.equal(retryFailure?.apiStatus, undefined);
    assert.equal(retryFailure?.status, undefined);
    assert.equal(retryFailure?.reason, 'firecrawl returned no HTML');
    assert.match(String(retryFailure?.msg), /firecrawl request failed after retry: firecrawl returned no HTML/);
    const terminal = records.at(-1);
    assert.equal(terminal?.event, 'failed');
    assert.equal(terminal?.stage, 'dry-run-discover');
    assert.equal(terminal?.provider, undefined);
    assert.equal(terminal?.apiStatus, undefined);
    assert.match(String(terminal?.msg), /no candidate articles found/);
    assert.doesNotMatch(output.join(''), /sitemap-retry-failure\.test|private-path|provider-secret|signup\.test/);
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

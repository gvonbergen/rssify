import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import { getSite, insertSite, openDb, parseSiteConfig } from '../src/db.ts';
import { makeTempDir, removeTempDir, siteRow } from './helpers.ts';

interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  config: AppConfig;
  db: ReturnType<typeof openDb>;
  app: ReturnType<typeof createApp>;
}

async function adminFixture(envExtra = 'ADMIN_PASSWORD=adminpw\n'): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, envExtra, 'utf8');
  const db = openDb(config);
  insertSite(db, siteRow('heise'));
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
  const cookie = res.headers.get('set-cookie') ?? '';
  assert.match(cookie, /rssify_admin=[a-f0-9]{64}/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\/admin/);
  return cookie.split(';')[0];
}

test('public routes stay byte-for-byte behavior when admin is mounted', async () => {
  const fx = await adminFixture();
  try {
    const root = await fx.app.request(`${BASE}/`);
    assert.equal(root.status, 200);
    assert.match(await root.text(), /RSSify — 1 feeds/);

    const health = await fx.app.request(`${BASE}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { status: string; time: number };
    assert.equal(healthBody.status, 'ok');
    assert.equal(typeof healthBody.time, 'number');

    const feed = await fx.app.request(`${BASE}/heise`);
    assert.equal(feed.status, 200);
    assert.match(feed.headers.get('content-type') ?? '', /application\/rss\+xml/);

    const status = await fx.app.request(`${BASE}/heise/status`);
    assert.equal(status.status, 200);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('unauthenticated admin access: 302 for pages, 401 JSON for mutations', async () => {
  const fx = await adminFixture();
  try {
    const dash = await fx.app.request(`${BASE}/admin/`);
    assert.equal(dash.status, 302);
    assert.equal(dash.headers.get('location'), '/admin/login');

    const settings = await fx.app.request(`${BASE}/admin/settings`);
    assert.equal(settings.status, 302);

    const mutate = await fx.app.request(`${BASE}/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { websiteItemLimit: 5 } }),
    });
    assert.equal(mutate.status, 401);
    assert.deepEqual(await mutate.json(), { error: 'authentication required' });
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('login page: password-only form with autofill hints, no email field', async () => {
  const fx = await adminFixture();
  try {
    const page = await fx.app.request(`${BASE}/admin/login`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /autocomplete="current-password"/);
    assert.match(html, /type="password"/);
    assert.doesNotMatch(html, /type="email"/);
    assert.doesNotMatch(html, /username/i);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('login: wrong password rejected; right password issues a session cookie', async () => {
  const fx = await adminFixture();
  try {
    const bad = await fx.app.request(`${BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'nope' }),
    });
    assert.equal(bad.status, 401);
    assert.match(await bad.text(), /Incorrect password/);

    const cookie = await login(fx.app);
    const dash = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    assert.equal(dash.status, 200);
    assert.match(await dash.text(), /heise/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('no password configured: login page hints, login always 401', async () => {
  const fx = await adminFixture('');
  try {
    const page = await fx.app.request(`${BASE}/admin/login`);
    assert.match(await page.text(), /No admin password configured/);
    const res = await fx.app.request(`${BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'anything' }),
    });
    assert.equal(res.status, 401);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('authenticated pages render: dashboard, settings, site tabs', async () => {
  const fx = await adminFixture();
  const cookie = await login(fx.app);
  try {
    const dash = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    assert.equal(dash.status, 200);
    assert.match(await dash.text(), /Feeds/);

    const settings = await fx.app.request(`${BASE}/admin/settings`, { headers: { cookie } });
    assert.equal(settings.status, 200);
    const settingsHtml = await settings.text();
    assert.match(settingsHtml, /Global settings/);
    assert.match(settingsHtml, /value="0 \*\/6 \* \* \*"/); // default schedule rendered
    assert.match(settingsHtml, /applies after server restart/);

    const site = await fx.app.request(`${BASE}/admin/sites/heise`, { headers: { cookie } });
    assert.equal(site.status, 200);
    assert.match(await site.text(), /Controls/);

    const activity = await fx.app.request(`${BASE}/admin/sites/heise?tab=activity`, { headers: { cookie } });
    assert.equal(activity.status, 200);
    assert.match(await activity.text(), /Recent scrape runs/);

    const unknown = await fx.app.request(`${BASE}/admin/sites/ghost`, { headers: { cookie } });
    assert.equal(unknown.status, 404);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('POST /admin/settings writes typed values to config.yaml (lists as lists)', async () => {
  const fx = await adminFixture();
  const cookie = await login(fx.app);
  try {
    const res = await fx.app.request(`${BASE}/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        patch: { websiteItemLimit: 25, enginePriority: ['camofox', 'plain'], urlBlacklist: ['example.org/ads'] },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; changed: string[] };
    assert.equal(body.ok, true);
    assert.ok(body.changed.includes('defaults.website_item_limit'));
    assert.ok(body.changed.includes('defaults.engine_priority'));
    assert.ok(body.changed.includes('defaults.url_blacklist'));

    const disk = YAML.parse(await readFile(fx.paths.configPath, 'utf8')) as Record<string, unknown>;
    const defaults = (disk['defaults'] as Record<string, unknown>) as Record<string, unknown>;
    assert.equal(defaults['website_item_limit'], 25);
    assert.deepEqual(defaults['engine_priority'], ['camofox', 'plain']);
    assert.deepEqual(defaults['url_blacklist'], ['example.org/ads']);

    // Fresh read (next request) reflects the change — the read view is live.
    const page = await fx.app.request(`${BASE}/admin/settings`, { headers: { cookie } });
    assert.match(await page.text(), /value="25"/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('POST /admin/settings: invalid patch → 400 with per-field errors, nothing written', async () => {
  const fx = await adminFixture();
  const cookie = await login(fx.app);
  try {
    const before = await readFile(fx.paths.configPath, 'utf8');
    const res = await fx.app.request(`${BASE}/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ patch: { schedule: 'bad cron', websiteItemLimit: 0 } }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; fields: Record<string, string> };
    assert.equal(body.error, 'Invalid settings');
    assert.ok(body.fields['schedule']);
    assert.ok(body.fields['websiteItemLimit']);
    assert.equal(await readFile(fx.paths.configPath, 'utf8'), before);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('global settings form: every field name is a flat patch key (no dotted names)', async () => {
  const fx = await adminFixture();
  const cookie = await login(fx.app);
  try {
    const res = await fx.app.request(`${BASE}/admin/settings`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();

    // The form must address exactly the flat GlobalSettingsPatch keys. The
    // oracle is the explicit patch contract (including the flattened
    // backend names), not the view object the page renders.
    const allowed = new Set([
      'schedule', 'scheduleJitterSeconds', 'websiteItemLimit', 'feedItemLimit',
      'keepContentForever', 'engine', 'enginePriority', 'scrapeConcurrency',
      'scrapeDelayLowerSec', 'scrapeDelayUpperSec', 'discoverMax', 'sitemapLanguages', 'follow',
      'followDepth', 'followUntil404', 'waitMs', 'ignoreImages', 'storeRaw',
      'urlBlacklist', 'skipUrlPatterns', 'boilerplateMarkers', 'publicUrl',
      'camofoxBaseUrl', 'camofoxUserId', 'camofoxRequestTimeoutMs',
      'camofoxAccessKey', 'firecrawlMode', 'firecrawlBaseUrl',
      'firecrawlRequestTimeoutMs', 'firecrawlApiKey',
      'plainUserAgent', 'plainRequestTimeoutMs', 'llmPriority', 'llmLanguage',
      'llmRequestTimeoutMs',
    ]);
    // LLM endpoint DEFINITIONS are the one sanctioned nested shape:
    // llmEndpoints.<index>.<field> (the server normalizes the numeric-keyed
    // object the pinned admin.js produces back to an array).
    const llmEndpoint = /^llmEndpoints\.\d+\.(baseUrl|model|apiKey|requestTimeoutMs)$/;

    // Only form controls: drop <meta> tags and data-name= attributes. The
    // password-change form (its own contract: flat credentials to
    // /admin/password, pinned in admin-password.test.ts) is stripped so this
    // test keeps pinning the settings form alone.
    const markup = html
      .replace(/<meta[^>]*>/g, '')
      .replace(/<form[^>]*data-admin-password[\s\S]*?<\/form>/g, '');
    const names = [...markup.matchAll(/(?<!data-)name="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(names.length > 10, 'expected a full settings form');
    const bad = names.filter((n) =>
      n.includes('.') ? !llmEndpoint.test(n) : !allowed.has(n),
    );
    assert.deepEqual(bad, [], `form names not addressable by GlobalSettingsPatch: ${bad.join(', ')}`);

    // The original bug: dotted scrapeDelay names were silently dropped on save.
    assert.ok(names.includes('scrapeDelayLowerSec'));
    assert.ok(names.includes('scrapeDelayUpperSec'));
    assert.doesNotMatch(html, /name="scrapeDelay\./);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('LLM reorder: priority order changes, endpoint definitions untouched', async () => {
  const fx = await adminFixture();
  try {
    // Configure two endpoints (as a real config.yaml would).
    const disk = YAML.parse(await readFile(fx.paths.configPath, 'utf8')) as Record<string, unknown>;
    (disk['backends'] as Record<string, unknown>)['llm'] = [
      { name: 'vllm', base_url: 'http://127.0.0.1:8000/v1', model: 'local-model' },
      { name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model: 'gpt-4o-mini', api_key: '${OPENROUTER_API_KEY}' },
    ];
    await writeFile(fx.paths.configPath, YAML.stringify(disk), 'utf8');
    await writeFile(fx.paths.envPath, 'ADMIN_PASSWORD=adminpw\nOPENROUTER_API_KEY=sk-or-123\n', 'utf8');
    const cookie = await login(fx.app);

    const ok = await fx.app.request(`${BASE}/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ patch: { llmPriority: ['openrouter', 'vllm'] } }),
    });
    assert.equal(ok.status, 200);
    const after = YAML.parse(await readFile(fx.paths.configPath, 'utf8')) as Record<string, unknown>;
    const defaults = (after['defaults'] as Record<string, unknown>) as Record<string, unknown>;
    assert.deepEqual((defaults['llm'] as Record<string, unknown>)['priority'], ['openrouter', 'vllm']);
    // backends.llm definitions unchanged (order and content).
    const llm = (after['backends'] as Record<string, unknown>)['llm'] as Record<string, unknown>[];
    assert.equal(llm[0]['name'], 'vllm');
    assert.equal(llm[1]['name'], 'openrouter');

    // Unknown endpoint name is rejected.
    const bad = await fx.app.request(`${BASE}/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ patch: { llmPriority: ['ghost'] } }),
    });
    assert.equal(bad.status, 400);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('POST /admin/sites/:site: settings patch + rename, persisted in SQLite', async () => {
  const fx = await adminFixture();
  const cookie = await login(fx.app);
  try {
    const res = await fx.app.request(`${BASE}/admin/sites/heise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({
        patch: { title: 'Heise News', discoverMax: 42, scrapeDelay: { lowerSec: 3, upperSec: 9 }, follow: 'until404' },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; changed: string[] };
    assert.equal(body.ok, true);
    assert.ok(body.changed.includes('discoverMax'));

    const row = getSite(fx.db, 'heise')!;
    assert.equal(row.title, 'Heise News');
    const stored = parseSiteConfig(row);
    assert.deepEqual(stored.scrape_delay, { lower_sec: 3, upper_sec: 9 });
    const ext = stored.extract as Record<string, unknown>;
    assert.equal(ext['max'], 42);
    assert.equal(ext['follow'], true);
    assert.equal(ext['followUntil404'], true);

    // Reset back to inheritance.
    const reset = await fx.app.request(`${BASE}/admin/sites/heise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ patch: { discoverMax: null } }),
    });
    assert.equal(reset.status, 200);
    const ext2 = parseSiteConfig(getSite(fx.db, 'heise')!).extract as Record<string, unknown>;
    assert.ok(!('max' in ext2));

    // Empty rename is rejected (CLI parity).
    const badName = await fx.app.request(`${BASE}/admin/sites/heise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ patch: { title: '   ' } }),
    });
    assert.equal(badName.status, 400);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('POST /admin/logout clears the session (and is POST, not GET)', async () => {
  const fx = await adminFixture();
  const cookie = await login(fx.app);
  try {
    const getLogout = await fx.app.request(`${BASE}/admin/logout`, { headers: { cookie } });
    // GET on a mutating endpoint is not an action — it authenticates and
    // 401/404s as any other non-registered GET; the route is POST-only.
    assert.notEqual(getLogout.status, 200);

    const out = await fx.app.request(`${BASE}/admin/logout`, {
      method: 'POST',
      headers: { cookie },
    });
    assert.equal(out.status, 302);
    assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);

    const after = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    assert.equal(after.status, 302);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('admin asset route: ships the real asset, missing 404s, traversal rejected', async () => {
  const fx = await adminFixture();
  try {
    // The route serves the repo's own public/admin/ assets (src/server.ts
    // reads ROOT/public/admin), and admin.css is shipped there — so the
    // stylesheet is present and must answer 200 with its real content.
    const here = dirname(fileURLToPath(import.meta.url));
    const css = await readFile(join(here, '..', 'public', 'admin', 'admin.css'), 'utf8');
    const marker = css.match(/^\.[a-z][\w-]*[^\n{]*\{/m)?.[0];
    assert.ok(marker, 'expected a class selector in the shipped stylesheet');

    const asset = await fx.app.request(`${BASE}/public/admin/admin.css`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type') ?? '', /text\/css/);
    const body = await asset.text();
    assert.ok(body.includes(marker), `served body must be the shipped stylesheet (marker ${marker} missing)`);

    // A genuinely missing asset still answers a clean 404.
    const missing = await fx.app.request(`${BASE}/public/admin/admin-nonexistent.css`);
    assert.equal(missing.status, 404);

    // Traversal stays rejected at both depths.
    const traversal = await fx.app.request(`${BASE}/public/admin/..%2fpackage.json`);
    assert.equal(traversal.status, 404);
    const deepTraversal = await fx.app.request(`${BASE}/public/admin/..%2f..%2fpackage.json`);
    assert.equal(deepTraversal.status, 404);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('feeds overview summarizes the last run (N out of M) without per-URL detail', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const { updateSiteLastScrape, insertRun, finishRun } = await import('../src/db.ts');
    const now = Date.now();
    updateSiteLastScrape(fx.db, 'heise', now, 'partial', 'parse https://example.com/a: boom');
    const runId = insertRun(fx.db, 'heise', now - 1000);
    finishRun(fx.db, runId, now, 'partial', {
      discovered: 5,
      newItems: 4,
      attempts: 5,
      succeeded: 4,
      error: 'fetch https://example.com/b: timeout',
    });

    const res = await fx.app.request(`${BASE}/admin/`, { headers: { cookie } });
    const html = await res.text();
    assert.match(html, /partial/);
    assert.match(html, /4 out of 5 successfully retrieved or parsed/);
    // Individual article URLs / per-candidate parse errors stay off the overview.
    for (const detail of ['https://example.com/a', 'https://example.com/b', 'boom', 'timeout'])
      assert.ok(!html.includes(detail), `overview must not show '${detail}'`);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('site view: tab order is Activity, Controls, Extraction config', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/sites/heise`, { headers: { cookie } });
    const html = await res.text();
    const activity = html.indexOf('tab=activity');
    const controls = html.indexOf('tab=controls');
    const config = html.indexOf('tab=config');
    assert.ok(activity !== -1 && controls !== -1 && config !== -1, 'all three tabs present');
    assert.ok(activity < controls, 'Activity precedes Controls');
    assert.ok(controls < config, 'Controls precedes Extraction config');
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, loadConfig, type AppConfig } from '../src/config.ts';
import { getSite, insertSite, openDb, parseSiteConfig } from '../src/db.ts';
import { readSiteSettings } from '../src/admin/siteSettings.ts';
import { makeTempDir, removeTempDir, siteRow } from './helpers.ts';

/**
 * Inherit/reset contract for per-feed LIST settings (firstmate 008 + 009):
 *  - inherited list editors stay ENABLED (no disabled), no reset button;
 *  - an explicit per-feed list override — INCLUDING an explicit [] — gets a
 *    data-reset-field button reusing the null action;
 *  - Reset POSTs {patch:{field:null}} and returns the field to inheritance;
 *  - every list editor carries an immutable data-initial (JSON as rendered)
 *    so the client can omit untouched lists from a save patch;
 *  - replacement lists (urlBlacklist/skipUrlPatterns/boilerplateMarkers) in
 *    the INHERITED state render the ACTUAL inherited effective list (the
 *    global baseline) as editor content + data-initial — never an empty
 *    placeholder; clearing it intentionally is persisted as an explicit [];
 *    Reset brings the inherited effective values back. (The omit-on-unchanged
 *    half of this is client-side, verified during browser integration.)
 */
interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  db: ReturnType<typeof openDb>;
  app: ReturnType<typeof createApp>;
  cookie: string;
}

const BASE = 'http://internal.test';

async function fixture(): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db = openDb(config);
  // Explicit list overrides: urlBlacklist is an explicit [] (a REAL
  // override — it disables the global list), skipUrlPatterns non-empty;
  // boilerplateMarkers stays inherited.
  insertSite(db, {
    ...siteRow('heise'),
    config_json: JSON.stringify({ extract: { urlBlacklist: [], skipUrlPatterns: ['/ads/'] } }),
  });
  // Fully inherited feed: its urlBlacklist editor must show the ACTUAL
  // inherited baseline (global url_blacklist: youtube.com, youtu.be).
  insertSite(db, siteRow('heise2'));
  const app = createApp(db, config, { admin: { paths } });
  const login = await app.request(`${BASE}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'adminpw' }),
  });
  assert.equal(login.status, 302);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  return { dir, paths, db, app, cookie };
}

async function configPage(fx: Fixture): Promise<string> {
  const res = await fx.app.request(`${BASE}/admin/sites/heise?tab=config`, { headers: { cookie: fx.cookie } });
  assert.equal(res.status, 200);
  return res.text();
}

/** data-initial is entity-escaped in the attribute; decode back to JSON. */
function initialOf(html: string, field: string): unknown {
  const m = html.match(new RegExp(`data-field="${field}" data-initial='([^']*)'`));
  assert.ok(m, `data-initial for ${field} missing`);
  const json = m[1]!
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return JSON.parse(json);
}

test('inherited list editor: enabled, inherit badge, no reset; data-initial = inherited value', async () => {
  const fx = await fixture();
  try {
    const html = await configPage(fx);

    // boilerplateMarkers: inherited → badge, editor enabled, NO reset button.
    assert.match(html, /Boilerplate markers \(per-feed\) <span class="inherit-badge">inherited<\/span>/);
    assert.doesNotMatch(html, /data-reset-field="boilerplateMarkers"/);
    // No list editor anywhere on the page is disabled.
    assert.doesNotMatch(html, /class="chip-input"[^>]*disabled/);
    assert.doesNotMatch(html, /class="chip-add"[^>]*disabled/);

    // data-initial is the immutable server-rendered value. Inherited state
    // renders the ACTUAL inherited effective list (009), not .value (which
    // is [] for replacement lists) — and it is non-empty here because the
    // global boilerplate_markers default is non-empty.
    const view = readSiteSettings(fx.db, 'heise', loadConfig(fx.paths));
    assert.deepEqual(initialOf(html, 'boilerplateMarkers'), view.boilerplateMarkers.effective);
    assert.ok((view.boilerplateMarkers.effective as string[]).length > 0);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('explicit list override (incl. explicit []): reset button present, editor still enabled', async () => {
  const fx = await fixture();
  try {
    const html = await configPage(fx);

    // Explicit [] is a real override → reset button, and data-initial [].
    assert.match(html, /data-reset-field="urlBlacklist"/);
    assert.deepEqual(initialOf(html, 'urlBlacklist'), []);

    // Non-empty override → reset button + its value as initial.
    assert.match(html, /data-reset-field="skipUrlPatterns"/);
    assert.deepEqual(initialOf(html, 'skipUrlPatterns'), ['/ads/']);

    // …and both editors stay enabled.
    assert.doesNotMatch(html, /class="chip-input"[^>]*disabled/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('Reset (null) returns an override to inheritance — route + markup', async () => {
  const fx = await fixture();
  try {
    const res = await fx.app.request(`${BASE}/admin/sites/heise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: fx.cookie },
      body: JSON.stringify({ patch: { urlBlacklist: null } }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; changed: string[] };
    assert.equal(body.ok, true);
    assert.ok(body.changed.includes('urlBlacklist'));

    // Override gone → inherited again (view + rendered markup agree).
    const view = readSiteSettings(fx.db, 'heise', loadConfig(fx.paths));
    assert.equal(view.urlBlacklist.source, 'default');
    const html = await configPage(fx);
    assert.doesNotMatch(html, /data-reset-field="urlBlacklist"/);
    assert.match(html, /URL blacklist \(per-feed\) <span class="inherit-badge">inherited<\/span>/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('inherited replacement list renders the actual global baseline as editor + data-initial', async () => {
  const fx = await fixture();
  try {
    const res = await fx.app.request(`${BASE}/admin/sites/heise2?tab=config`, { headers: { cookie: fx.cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();

    // The inherited urlBlacklist editor shows the global baseline (not []).
    assert.match(html, /data-field="urlBlacklist"/);
    const view = readSiteSettings(fx.db, 'heise2', loadConfig(fx.paths));
    assert.equal(view.urlBlacklist.source, 'default');
    assert.deepEqual(view.urlBlacklist.effective, ['youtube.com', 'youtu.be']);
    assert.deepEqual(initialOf(html, 'urlBlacklist'), ['youtube.com', 'youtu.be']);
    // Chips are visible, editor enabled, inherited badge, no reset.
    assert.match(html, /<li class="chip">youtube.com</);
    assert.doesNotMatch(html, /class="chip-input"[^>]*disabled/);
    assert.match(html, /URL blacklist \(per-feed\) <span class="inherit-badge">inherited<\/span>/);
    assert.doesNotMatch(html, /data-reset-field="urlBlacklist"/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('intentional clear of an inherited list persists as an explicit [] override', async () => {
  const fx = await fixture();
  try {
    // The client sends [] because the edited list now differs from
    // data-initial (the global baseline) — the server must store it.
    const res = await fx.app.request(`${BASE}/admin/sites/heise2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: fx.cookie },
      body: JSON.stringify({ patch: { urlBlacklist: [] } }),
    });
    assert.equal(res.status, 200);
    const view = readSiteSettings(fx.db, 'heise2', loadConfig(fx.paths));
    assert.equal(view.urlBlacklist.source, 'site');
    assert.deepEqual(view.urlBlacklist.value, []);
    // Markup: explicit state → reset button, editor now shows [] (the
    // stored value, not the inherited baseline).
    const html = await (async () => {
      const r = await fx.app.request(`${BASE}/admin/sites/heise2?tab=config`, { headers: { cookie: fx.cookie } });
      return r.text();
    })();
    assert.match(html, /data-reset-field="urlBlacklist"/);
    assert.deepEqual(initialOf(html, 'urlBlacklist'), []);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('Reset returns an inherited replacement list to the inherited effective values', async () => {
  const fx = await fixture();
  try {
    // Create an override, then Reset it.
    const set = await fx.app.request(`${BASE}/admin/sites/heise2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: fx.cookie },
      body: JSON.stringify({ patch: { urlBlacklist: ['example.org'] } }),
    });
    assert.equal(set.status, 200);
    const reset = await fx.app.request(`${BASE}/admin/sites/heise2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: fx.cookie },
      body: JSON.stringify({ patch: { urlBlacklist: null } }),
    });
    assert.equal(reset.status, 200);
    const view = readSiteSettings(fx.db, 'heise2', loadConfig(fx.paths));
    assert.equal(view.urlBlacklist.source, 'default');
    const res = await fx.app.request(`${BASE}/admin/sites/heise2?tab=config`, { headers: { cookie: fx.cookie } });
    const html = await res.text();
    // Back to inheritance: effective (global) baseline rendered again,
    // inherited badge, no reset.
    assert.deepEqual(initialOf(html, 'urlBlacklist'), view.urlBlacklist.effective);
    assert.deepEqual(view.urlBlacklist.effective, ['youtube.com', 'youtu.be']);
    assert.doesNotMatch(html, /data-reset-field="urlBlacklist"/);
    assert.match(html, /URL blacklist \(per-feed\) <span class="inherit-badge">inherited<\/span>/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('saving an explicit [] keeps it an override (empty list is not "inherit")', async () => {
  const fx = await fixture();
  try {
    const res = await fx.app.request(`${BASE}/admin/sites/heise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: fx.cookie },
      body: JSON.stringify({ patch: { urlBlacklist: [] } }),
    });
    assert.equal(res.status, 200);
    const view = readSiteSettings(fx.db, 'heise', loadConfig(fx.paths));
    assert.equal(view.urlBlacklist.source, 'site');
    assert.deepEqual(view.urlBlacklist.value, []);
    // The stored key is exactly the CLI key, still present (a real override).
    const ext = parseSiteConfig(getSite(fx.db, 'heise')!).extract as Record<string, unknown>;
    assert.deepEqual(ext['urlBlacklist'], []);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

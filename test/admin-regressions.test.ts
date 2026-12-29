import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { load } from 'cheerio';
import YAML from 'yaml';
import { add } from '../src/add.ts';
import { createApp } from '../src/server.ts';
import { applyGlobalSettings, readGlobalSettings, type GlobalSettings } from '../src/admin/globalSettings.ts';
import { applySiteSettings, readSiteSettings } from '../src/admin/siteSettings.ts';
import { reprofileSite } from '../src/extract/profile.ts';
import { logTail } from '../src/admin/views.ts';
import { DEFAULT_CONFIG, loadConfig, type AppConfig } from '../src/config.ts';
import { getSite, insertSection, insertSite, openDb, parseSiteConfig, updateSiteConfig, updateSiteSchedule } from '../src/db.ts';
import { logger } from '../src/logger.ts';
import { makeTempDir, removeTempDir, sectionRow, siteRow } from './helpers.ts';

const BASE = 'http://internal.test';

interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  config: AppConfig;
  db: ReturnType<typeof openDb>;
}

async function withFixture(
  fn: (fx: Fixture) => Promise<void>,
  tweak: (config: AppConfig) => void = () => {},
): Promise<void> {
  const dir = await makeTempDir();
  const config = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  tweak(config);
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db = openDb(config);
  try {
    await fn({ dir, paths, config: loadConfig(paths), db });
  } finally {
    db.close();
    await removeTempDir(dir);
  }
}

function appFor(fx: Fixture): ReturnType<typeof createApp> {
  return createApp(fx.db, fx.config, { admin: { paths: fx.paths } });
}

async function signIn(app: ReturnType<typeof createApp>, headers: Record<string, string> = {}) {
  const res = await app.request(`${BASE}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: 'password=adminpw',
  });
  assert.equal(res.status, 302);
  const setCookie = res.headers.get('set-cookie') ?? '';
  return { setCookie, cookie: setCookie.split(';')[0]! };
}

async function page(app: ReturnType<typeof createApp>, cookie: string, path: string) {
  const res = await app.request(`${BASE}${path}`, { headers: { cookie } });
  assert.equal(res.status, 200);
  return load(await res.text());
}

function post(app: ReturnType<typeof createApp>, cookie: string, path: string, body: string, type = 'application/json') {
  return app.request(`${BASE}${path}`, { method: 'POST', headers: { cookie, 'Content-Type': type }, body });
}

function listInitial($: ReturnType<typeof load>, field: string): unknown {
  return JSON.parse($(`[data-field="${field}"]`).attr('data-initial')!);
}

const ENDPOINTS = [
  { name: 'local', base_url: 'http://127.0.0.1:8000/v1', model: 'm' },
  { name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model: 'm2' },
];

test('paywall-only set and reset persist', () =>
  withFixture(async ({ db, config }) => {
    insertSite(db, siteRow('heise'));
    applySiteSettings(db, 'heise', { paywallMarkers: ['subscribe'] }, config);
    assert.deepEqual(parseSiteConfig(getSite(db, 'heise')!).extract, { paywall_markers: ['subscribe'] });
    applySiteSettings(db, 'heise', { paywallMarkers: null }, config);
    assert.deepEqual(parseSiteConfig(getSite(db, 'heise')!).extract, {});
  }));

test('list entries are persisted trimmed on both writers', () =>
  withFixture(async ({ db, config, paths }) => {
    insertSite(db, siteRow('heise'));
    applySiteSettings(db, 'heise', { paywallMarkers: [' subscribe '], urlBlacklist: [' ads.test '] }, config);
    const ext = parseSiteConfig(getSite(db, 'heise')!).extract as Record<string, unknown>;
    assert.deepEqual(ext.paywall_markers, ['subscribe']);
    assert.deepEqual(ext.urlBlacklist, ['ads.test']);
    applyGlobalSettings({ boilerplateMarkers: [' [Anzeige] '] }, paths);
    assert.deepEqual(readGlobalSettings(paths).boilerplateMarkers, ['[Anzeige]']);
  }));

test('stored per-feed storeRaw stays visible when the global gate is off', () =>
  withFixture(
    async (fx) => {
      insertSite(fx.db, siteRow('heise'));
      updateSiteConfig(fx.db, 'heise', JSON.stringify({ extract: { storeRaw: true } }));
      const app = appFor(fx);
      const { cookie } = await signIn(app);
      const $ = await page(app, cookie, '/admin/sites/heise');
      assert.ok($('input[name="storeRaw"]').is('[checked]'));
      assert.match($('label[for="s-raw"]').text(), /disabled globally right now/);
    },
    (c) => {
      c.defaults.store_raw = false;
    },
  ));

test('every rendered per-feed reset button returns its override to inheritance', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('heise'));
    applySiteSettings(fx.db, 'heise', { scrapeDelay: { lowerSec: 1, upperSec: 2 }, follow: 2 }, fx.config);
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    const $ = await page(app, cookie, '/admin/sites/heise');
    const fields = new Set($('[data-reset-field]').map((_i, el) => $(el).attr('data-reset-field')!).get());
    assert.deepEqual([...fields].sort(), ['follow', 'scrapeDelay']);
    for (const field of fields) {
      const res = await post(app, cookie, '/admin/sites/heise', JSON.stringify({ patch: { [field]: null } }));
      assert.equal(res.status, 200);
    }
    const view = readSiteSettings(fx.db, 'heise', fx.config);
    assert.equal(view.scrapeDelay.source, 'default');
    assert.equal(view.follow.source, 'default');
    assert.equal(view.followDepth.source, 'default');
  }));

test('follow radio shows off for a disabled feed even when the global default is until-404', () =>
  withFixture(
    async (fx) => {
      insertSite(fx.db, siteRow('heise'));
      applySiteSettings(fx.db, 'heise', { follow: 'off' }, fx.config);
      const app = appFor(fx);
      const { cookie } = await signIn(app);
      const $ = await page(app, cookie, '/admin/sites/heise');
      assert.equal($('input[name="follow"][checked]').attr('value'), 'off');
    },
    (c) => {
      c.defaults.follow_until_404 = true;
    },
  ));

test('a marker with an apostrophe round-trips through the list editor attributes', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('heise'));
    const markers = ["today's top stories' onfocus='x"];
    applySiteSettings(fx.db, 'heise', { boilerplateMarkers: markers }, fx.config);
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    const $ = await page(app, cookie, '/admin/sites/heise?tab=config');
    assert.deepEqual(listInitial($, 'boilerplateMarkers'), markers);
    assert.deepEqual(JSON.parse($('input[name="boilerplateMarkers"]').attr('value')!), markers);
    assert.equal($('[onfocus]').length, 0);
  }));

test('untouched feed: ad, paywall and LLM lists are inherited; LLM rows are the configured endpoints', () =>
  withFixture(
    async (fx) => {
      insertSite(fx.db, siteRow('heise'));
      const view = readSiteSettings(fx.db, 'heise', fx.config);
      assert.equal(view.adMarkers.source, 'default');
      assert.equal(view.paywallMarkers.source, 'default');
      assert.equal(view.llmPriority.source, 'default');
      const app = appFor(fx);
      const { cookie } = await signIn(app);
      const $ = await page(app, cookie, '/admin/sites/heise?tab=config');
      assert.equal($('[data-reset-field]').length, 0);
      assert.deepEqual(listInitial($, 'llmPriority'), ['local', 'openrouter']);
      const res = await post(app, cookie, '/admin/sites/heise', JSON.stringify({ patch: { llmPriority: ['openrouter', 'local'] } }));
      assert.equal(res.status, 200);
    },
    (c) => {
      c.backends.llm = ENDPOINTS;
    },
  ));

function fullGlobalPatch(v: GlobalSettings, llmPriority?: unknown) {
  const { camofox, firecrawl, plain, llmEndpoints: _e, llmOrder: _o, ...flat } = v;
  return {
    ...flat,
    llmPriority: llmPriority ?? flat.llmPriority,
    camofoxBaseUrl: camofox.baseUrl,
    camofoxUserId: camofox.userId,
    camofoxRequestTimeoutMs: camofox.requestTimeoutMs,
    firecrawlMode: firecrawl.mode,
    firecrawlBaseUrl: firecrawl.baseUrl,
    firecrawlRequestTimeoutMs: firecrawl.requestTimeoutMs,
    plainUserAgent: plain.userAgent,
    plainRequestTimeoutMs: plain.requestTimeoutMs,
  };
}

for (const [label, priority, rows] of [
  ['stale default priority', ['vllm', 'openrouter'], ['local', 'openrouter']],
  ['subset priority', ['openrouter'], ['openrouter', 'local']],
] as const) {
  test(`untouched global save keeps \${VAR} references and writes nothing (${label})`, () =>
    withFixture(
      async (fx) => {
        await writeFile(fx.paths.envPath, 'ADMIN_PASSWORD=adminpw\nCAM=http://cam.test\nWHO=me\n', 'utf8');
        const before = await readFile(fx.paths.configPath, 'utf8');
        const app = appFor(fx);
        const { cookie } = await signIn(app);
        const $ = await page(app, cookie, '/admin/settings');
        assert.deepEqual(listInitial($, 'llmPriority'), rows);
        const patch = fullGlobalPatch(readGlobalSettings(fx.paths), listInitial($, 'llmPriority'));
        const res = await post(app, cookie, '/admin/settings', JSON.stringify({ patch }));
        assert.deepEqual(await res.json(), { ok: true, changed: [] });
        assert.equal(await readFile(fx.paths.configPath, 'utf8'), before);

        const changed = applyGlobalSettings({ ...patch, scrapeDelayUpperSec: 11 } as never, fx.paths).changed;
        assert.deepEqual(changed, ['defaults.scrape_delay.upper_sec']);
        const disk = YAML.parse(await readFile(fx.paths.configPath, 'utf8'));
        assert.equal(disk.backends.camofox.base_url, '${CAM}');
        assert.deepEqual(disk.defaults.boilerplate_markers, ['${WHO}']);
      },
      (c) => {
        c.backends.llm = ENDPOINTS;
        c.defaults.llm.priority = [...priority];
        c.backends.camofox.base_url = '${CAM}';
        c.backends.camofox.user_id = '${WHO}';
        c.backends.plain.user_agent = '${WHO}';
        c.server.public_url = '${CAM}';
        c.defaults.boilerplate_markers = ['${WHO}'];
      },
    ));
}

test('a single scrape-delay bound is validated against the stored other bound', () =>
  withFixture(async ({ paths }) => {
    assert.throws(() => applyGlobalSettings({ scrapeDelayLowerSec: 10 }, paths), /scrapeDelayLowerSec: lower bound/);
    assert.throws(() => applyGlobalSettings({ scrapeDelayUpperSec: 1 }, paths), /scrapeDelayUpperSec: lower bound/);
    assert.equal(readGlobalSettings(paths).scrapeDelayLowerSec, 2);
    assert.equal(readGlobalSettings(paths).scrapeDelayUpperSec, 5);
  }));

test('resetting a legacy snake_case list override removes it', () =>
  withFixture(async ({ db, config }) => {
    insertSite(db, siteRow('heise'));
    updateSiteConfig(db, 'heise', JSON.stringify({
      extract: { boilerplate_markers: ['a'], url_blacklist: ['b.test'], skip_url_patterns: ['c.test/x'] },
    }));
    applySiteSettings(db, 'heise', { boilerplateMarkers: null, urlBlacklist: null, skipUrlPatterns: null }, config);
    const view = readSiteSettings(db, 'heise', config);
    assert.equal(view.boilerplateMarkers.source, 'default');
    assert.equal(view.urlBlacklist.source, 'default');
    assert.equal(view.skipUrlPatterns.source, 'default');
  }));

test('save routes answer 400 for bodies that are not a JSON {patch} object', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('heise'));
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    for (const path of ['/admin/settings', '/admin/sites/heise']) {
      for (const [body, type] of [
        ['waitMs=5', 'application/x-www-form-urlencoded'],
        ['{"patch":{"websiteItemLimit":25}}', 'text/plain'],
        ['{"patch":', 'application/json'],
        ['[1]', 'application/json'],
        ['{"patch":5}', 'application/json'],
      ] as const) {
        assert.equal((await post(app, cookie, path, body, type)).status, 400, `${path} ${body}`);
      }
    }
  }));

test('per-feed effective values follow runtime precedence, not the raw override', () =>
  withFixture(
    async ({ db, config }) => {
      insertSite(db, siteRow('heise'));
      updateSiteConfig(db, 'heise', JSON.stringify({
        extract: { storeRaw: true, enginePriority: [] },
      }));
      const view = readSiteSettings(db, 'heise', config);
      // The global store_raw switch gates raw storage before the per-site key.
      assert.equal(view.storeRaw.source, 'site');
      assert.equal(view.storeRaw.effective, false);
      // A per-feed [] is absent at runtime, and a global [] falls back to
      // the single `defaults.engine` setting.
      assert.deepEqual(view.enginePriority.effective, ['camofox']);
      assert.deepEqual(view.enginePriority.value, ['camofox']);
      assert.equal(view.enginePriority.source, 'default');
    },
    (c) => {
      c.defaults.store_raw = false;
      c.defaults.engine_priority = [];
      c.defaults.engine = 'camofox';
    },
  ));

test('LLM reorder writes the submitted order of configured endpoints', () =>
  withFixture(
    async ({ paths }) => {
      const result = applyGlobalSettings({ llmPriority: ['openrouter', 'local'] }, paths);
      assert.deepEqual(result.changed, ['defaults.llm.priority']);
      assert.deepEqual(readGlobalSettings(paths).llmPriority, ['openrouter', 'local']);
    },
    (c) => {
      c.backends.llm = ENDPOINTS;
      c.defaults.llm.priority = ['local'];
    },
  ));

test('per-feed LLM reorder writes the submitted configured order', () =>
  withFixture(
    async ({ db, config }) => {
      insertSite(db, siteRow('heise'));
      applySiteSettings(db, 'heise', { llmPriority: ['openrouter', 'local'] }, config);
      const stored = parseSiteConfig(getSite(db, 'heise')!).llm as { priority: string[] };
      assert.deepEqual(stored.priority, ['openrouter', 'local']);
    },
    (c) => {
      c.backends.llm = ENDPOINTS;
      c.defaults.llm.priority = ['local'];
    },
  ));

test('empty global engine priority shows the single-engine fallback', () =>
  withFixture(
    async (fx) => {
      const app = appFor(fx);
      const { cookie } = await signIn(app);
      const res = await app.request(`${BASE}/admin/settings`, { headers: { cookie } });
      assert.equal(res.status, 200);
      const $ = load(await res.text());
      assert.match($('body').text(), /falls back to the single-engine setting 'camofox'/);
    },
    (c) => {
      c.defaults.engine_priority = [];
      c.defaults.engine = 'camofox';
    },
  ));

test('settings page keeps invalid stored engine priority until explicitly repaired', async () => {
  for (const raw of ['null', 'synthetic-priority-secret']) {
    await withFixture(async (fx) => {
      await writeFile(
        fx.paths.configPath,
        `defaults:\n  engine_priority: ${raw}\n`,
        'utf8',
      );
      const app = appFor(fx);
      const { cookie } = await signIn(app);
      const res = await app.request(`${BASE}/admin/settings`, { headers: { cookie } });
      assert.equal(res.status, 200);
      const html = await res.text();
      const $ = load(html);
      assert.deepEqual(listInitial($, 'enginePriority'), []);
      assert.match($('body').text(), /Stored engine priority is invalid/);
      if (raw !== 'null') assert.doesNotMatch(html, new RegExp(raw));

      const view = readGlobalSettings(fx.paths);
      assert.equal(view.enginePriorityInvalid, true);
      assert.equal($('.chip-list[data-field="enginePriority"]').attr('data-preserve-untouched'), '');
      const patch = fullGlobalPatch(view);
      delete (patch as Record<string, unknown>).llmPriority;
      delete (patch as Record<string, unknown>).enginePriority;
      patch.feedItemLimit = 11;
      const saved = await post(app, cookie, '/admin/settings', JSON.stringify({ patch }));
      assert.equal(saved.status, 200);
      const preserved = YAML.parse(await readFile(fx.paths.configPath, 'utf8')) as {
        defaults: { engine_priority: unknown; feed_item_limit: number };
      };
      assert.equal(preserved.defaults.engine_priority, raw === 'null' ? null : raw);
      assert.equal(preserved.defaults.feed_item_limit, 11);

      const repair = await post(
        app,
        cookie,
        '/admin/settings',
        JSON.stringify({ patch: { enginePriority: ['plain'] } }),
      );
      assert.equal(repair.status, 200);
      const repaired = YAML.parse(await readFile(fx.paths.configPath, 'utf8')) as {
        defaults: { engine_priority: string[] };
      };
      assert.deepEqual(repaired.defaults.engine_priority, ['plain']);
      const repairedView = readGlobalSettings(fx.paths);
      assert.equal(repairedView.enginePriorityInvalid, false);
      assert.deepEqual(repairedView.enginePriority, ['plain']);

      const staleSave = await post(
        app,
        cookie,
        '/admin/settings',
        JSON.stringify({ patch: { feedItemLimit: 12 } }),
      );
      assert.equal(staleSave.status, 200);
      const afterStale = YAML.parse(await readFile(fx.paths.configPath, 'utf8')) as {
        defaults: { engine_priority: string[] };
      };
      assert.deepEqual(afterStale.defaults.engine_priority, ['plain']);

      const clear = await post(
        app,
        cookie,
        '/admin/settings',
        JSON.stringify({ patch: { enginePriority: [] } }),
      );
      assert.equal(clear.status, 200);
      const cleared = YAML.parse(await readFile(fx.paths.configPath, 'utf8')) as {
        defaults: { engine_priority: string[] };
      };
      assert.deepEqual(cleared.defaults.engine_priority, []);
    });
  }
});

test('settings page shows an invalid fallback engine placeholder without echoing it', () =>
  withFixture(async (fx) => {
    await writeFile(
      fx.paths.configPath,
      `defaults:\n  engine: synthetic-fallback-secret\n  engine_priority: []\n`,
      'utf8',
    );
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    const res = await app.request(`${BASE}/admin/settings`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    const $ = load(html);
    assert.doesNotMatch(html, /synthetic-fallback-secret/);
    assert.equal($('select[name="engine"] option:selected').attr('value'), '');
    assert.match($('select[name="engine"] option:selected').text(), /Stored value is invalid/);
    assert.doesNotMatch($('body').text(), /falls back to the single-engine setting/);
  }));

test('per-feed invalid stored engine priority is distinct from inheritance and resettable', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('heise'));
    updateSiteConfig(fx.db, 'heise', JSON.stringify({ extract: { enginePriority: ['bogus'] } }));
    const view = readSiteSettings(fx.db, 'heise', fx.config);
    assert.equal(view.enginePriorityInvalid, true);
    assert.equal(view.enginePriority.source, 'site');
    assert.deepEqual(view.enginePriority.value, []);
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    const $ = await page(app, cookie, '/admin/sites/heise');
    assert.match($('body').text(), /Stored per-feed priority is invalid/);
    assert.equal($('button[data-reset-field="enginePriority"]').length, 1);
    assert.doesNotMatch($('body').text(), /bogus/);
    const reset = await post(
      app,
      cookie,
      '/admin/sites/heise',
      JSON.stringify({ patch: { enginePriority: null } }),
    );
    assert.equal(reset.status, 200);
    const after = readSiteSettings(fx.db, 'heise', fx.config);
    assert.equal(after.enginePriorityInvalid, false);
    assert.equal(after.enginePriority.source, 'default');
  }));

test('controls save writes only the changed scalar and leaves inheritance intact', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('heise'));
    updateSiteSchedule(fx.db, 'heise', '');
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    const s = fx.config.defaults;
    const res = await post(
      app,
      cookie,
      '/admin/sites/heise',
      JSON.stringify({
        patch: {
          schedule: s.schedule,
          scrapeDelay: { lowerSec: s.scrape_delay.lower_sec, upperSec: s.scrape_delay.upper_sec },
          discoverMax: s.discover_max,
          follow: 'on',
          ignoreImages: s.ignore_images,
          waitMs: 500,
          storeRaw: s.store_raw,
          llmLanguage: s.llm.language,
        },
      }),
    );
    assert.equal(res.status, 200);
    const row = getSite(fx.db, 'heise')!;
    assert.equal(row.schedule, '');
    const cfg = parseSiteConfig(row);
    assert.deepEqual(cfg.extract, { waitMs: 500 });
    assert.ok(!('scrape_delay' in cfg));
    assert.ok(!('ignore_images' in cfg));
    assert.ok(!('llm' in cfg));

    const view = readSiteSettings(fx.db, 'heise', fx.config);
    assert.equal(view.waitMs.source, 'site');
    for (const setting of [view.scrapeDelay, view.discoverMax, view.follow, view.ignoreImages, view.storeRaw]) {
      assert.equal(setting.source, 'default');
    }

    // A blank inherited discovery limit is an omission, not a 400 or a pin.
    const blank = await post(app, cookie, '/admin/sites/heise', JSON.stringify({ patch: { discoverMax: '' } }));
    assert.equal(blank.status, 200);
    assert.ok(!('max' in (parseSiteConfig(getSite(fx.db, 'heise')!).extract as Record<string, unknown>)));

    // data-initial is exclusive to list editors (pinned admin.js contract —
    // its form init throws on a non-list [data-initial]); scalar/checkbox/
    // radio controls must NOT carry it. Per-feed forms filter client-side
    // against rendered values, global forms send everything, and the server
    // skips values equal to the current setting (the rule asserted above).
    const $ = await page(app, cookie, '/admin/sites/heise');
    assert.equal($('input[name="schedule"]').attr('data-initial'), undefined);
    assert.equal($('input[name="discoverMax"]').attr('data-initial'), undefined);
    assert.equal($('input[name="storeRaw"]').attr('data-initial'), undefined);
    assert.equal($('.radio-group').attr('data-initial'), undefined);
  }));


test('the rendered follow-depth control saves through the server', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('heise'));
    updateSiteSchedule(fx.db, 'heise', '');
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    const ext = () => parseSiteConfig(getSite(fx.db, 'heise')!).extract as Record<string, unknown>;

    const selected = await post(
      app,
      cookie,
      '/admin/sites/heise',
      JSON.stringify({ patch: { follow: 'depth', followDepth: 4 } }),
    );
    assert.equal(selected.status, 200);
    assert.equal(ext().follow, true);
    assert.equal(ext().followDepth, 4);
    assert.ok(!('followUntil404' in ext()));

    const changed = await post(app, cookie, '/admin/sites/heise', JSON.stringify({ patch: { followDepth: 5 } }));
    assert.equal(changed.status, 200);
    const body = (await changed.json()) as { ok: boolean; changed: string[] };
    assert.ok(body.changed.includes('follow'));
    assert.equal(ext().followDepth, 5);
  }));

test('reprofile preserves admin-saved extract overrides', async () => {
  const dir = await makeTempDir();
  const config = structuredClone(DEFAULT_CONFIG);
  config.defaults.engine = 'plain';
  config.storage.db_path = join(dir, 'state.sqlite');
  const db = openDb(config);
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<html><body><a href="/2024/05/01/article-one">One</a></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    insertSite(db, siteRow('heise'));
    insertSection(db, { ...sectionRow('heise'), index_url: `http://127.0.0.1:${port}/index` });
    updateSiteConfig(db, 'heise', JSON.stringify({
      template: 'generic',
      extract: {
        mode: 'embedded-json',
        paywall_markers: ['subscribe'],
        urlBlacklist: ['ads.test'],
        enginePriority: ['camofox'],
        waitMs: 250,
        storeRaw: true,
      },
    }));
    const mode = await reprofileSite(db, config, 'heise', { info() {}, warn() {} });
    assert.ok(mode && mode !== 'skipped');
    const extract = parseSiteConfig(getSite(db, 'heise')!).extract as Record<string, unknown>;
    assert.equal(extract.mode, mode);
    assert.deepEqual(extract.paywall_markers, ['subscribe']);
    assert.deepEqual(extract.urlBlacklist, ['ads.test']);
    assert.deepEqual(extract.enginePriority, ['camofox']);
    assert.equal(extract.waitMs, 250);
    assert.equal(extract.storeRaw, true);
  } finally {
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeTempDir(dir);
  }
});

test('a rejected patch does not rename the feed', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('heise'));
    const app = appFor(fx);
    const { cookie } = await signIn(app);
    const res = await post(app, cookie, '/admin/sites/heise', JSON.stringify({ patch: { title: 'New', discoverMax: 0 } }));
    assert.equal(res.status, 400);
    const rss = await (await app.request(`${BASE}/heise`)).text();
    assert.equal(load(rss, { xml: true })('channel > title').text(), 'heise feed');
  }));

test('active use renews the session cookie; logout clears it and ends the session', () =>
  withFixture(async (fx) => {
    mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    try {
      const app = appFor(fx);
      const { cookie } = await signIn(app);
      for (const path of ['/admin/', '/admin/settings']) {
        mock.timers.tick(11 * 60 * 60 * 1000);
        const res = await app.request(`${BASE}${path}`, { headers: { cookie } });
        assert.equal(res.status, 200);
        const renewed = res.headers.get('set-cookie') ?? '';
        assert.ok(renewed.startsWith(`${cookie};`));
        assert.match(renewed, /Max-Age=43200/);
      }
      const out = await app.request(`${BASE}/admin/logout`, { method: 'POST', headers: { cookie } });
      assert.match(out.headers.get('set-cookie') ?? '', /^rssify_admin=;.*Max-Age=0/);
      assert.doesNotMatch(out.headers.get('set-cookie') ?? '', /Max-Age=43200/);
      assert.equal((await app.request(`${BASE}/admin/settings`, { headers: { cookie } })).status, 302);
    } finally {
      mock.timers.reset();
    }
  }));

test('Secure cookie follows an https public_url, never X-Forwarded-Proto', async () => {
  await withFixture(async (fx) => {
    const { setCookie } = await signIn(appFor(fx), { 'X-Forwarded-Proto': 'https' });
    assert.doesNotMatch(setCookie, /Secure/);
  });
  await withFixture(
    async (fx) => {
      assert.match((await signIn(appFor(fx))).setCookie, /; Secure/);
    },
    (c) => {
      c.server.public_url = 'https://rss.example.test';
    },
  );
});

for (const [label, seed, publicPath] of [
  ['a feed named admin', (db: Fixture['db']) => insertSite(db, siteRow('admin')), '/admin'],
  [
    'section admin of feed public',
    (db: Fixture['db']) => {
      insertSite(db, siteRow('public'));
      insertSection(db, sectionRow('public', 'admin'));
    },
    '/public/admin',
  ],
] as const) {
  test(`existing ${label} keeps its URLs; the dashboard is disabled with a diagnostic`, () =>
    withFixture(async (fx) => {
      seed(fx.db);
      const warn = mock.method(logger, 'warn', () => {});
      try {
        const app = appFor(fx);
        assert.match(String(warn.mock.calls[0]?.arguments[0]), /admin dashboard disabled/);
        const rss = await app.request(`${BASE}${publicPath}`);
        assert.equal(rss.status, 200);
        assert.match(rss.headers.get('content-type') ?? '', /application\/rss\+xml/);
        assert.equal((await app.request(`${BASE}/admin/login`)).status, 404);
      } finally {
        warn.mock.restore();
      }
    }));
}

test('a feed named public alone leaves the dashboard enabled', () =>
  withFixture(async (fx) => {
    insertSite(fx.db, siteRow('public'));
    const app = appFor(fx);
    assert.equal((await app.request(`${BASE}/admin/login`)).status, 200);
    assert.equal((await app.request(`${BASE}/public`)).status, 200);
  }));

test('admin cannot be newly allocated from a URL path', () =>
  withFixture(async ({ db, config }) => {
    insertSite(db, { ...siteRow('heise'), url: 'https://heise.test' });
    // `add` runs its add-time robots.txt check before anything else — stub
    // the fetch boundary so the test stays hermetic (no external network).
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
    try {
      await assert.rejects(add(db, config, 'https://heise.test/admin'), /reserved/);
      await assert.rejects(add(db, config, 'https://public.test/admin', 'Public'), /reserved/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }));

test('log tail: exact feed only, bounded to the end of the file', () =>
  withFixture(async ({ dir }) => {
    const file = join(dir, 'rssify.log');
    const line = (site: string, msg: string) => JSON.stringify({ site, msg });
    await writeFile(
      file,
      [
        line('heise', 'ancient'),
        ...Array.from({ length: 6000 }, () => line('other', 'x'.repeat(80))),
        line('heise-online', 'neighbour'),
        'heise unattributed text',
        JSON.stringify({ msg: 'mentions heise' }),
        line('heise', 'recent'),
        '',
      ].join('\n'),
      'utf8',
    );
    assert.equal(logTail('heise', 10, file), line('heise', 'recent'));
  }));

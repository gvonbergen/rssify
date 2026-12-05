import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import * as cheerio from 'cheerio';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import { getSite, insertSite, openDb, parseSiteConfig, updateSiteConfig, type Db } from '../src/db.ts';
import { makeTempDir, removeTempDir, siteRow } from './helpers.ts';

/**
 * Markup contract for the pinned UI asset (public/admin/admin.js, asset
 * lane): admin.js iterates EVERY [data-initial] element inside a
 * form and expects a list editor (chip-list / reorder-list) containing a
 * hidden JSON input — anything else makes `input` null and the form init
 * throws (observed: `Cannot read properties of null (reading 'disabled')`
 * aborted every admin form, degrading saves to native form POSTs).
 *
 * Contract pinned here: data-initial appears ONLY on .chip-list and
 * .reorder-list editors; scalar/checkbox/radio/followDepth controls never
 * carry it. (Unchanged-scalar omission is enforced server-side in
 * applySiteSettings / applyGlobalSettings, not via client attributes.)
 */

interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  db: Db;
  app: ReturnType<typeof createApp>;
}

async function fixture(): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db = openDb(config);
  // One site with explicit list overrides (chip editors rendered), one
  // fully inherited (editors rendered with the inherited baseline).
  insertSite(db, siteRow('heise'));
  const heiseRow = getSite(db, 'heise');
  assert.ok(heiseRow);
  const heiseCfg = parseSiteConfig(heiseRow);
  const merged: Record<string, unknown> = {
    ...heiseCfg,
    extract: {
      ...(heiseCfg.extract as Record<string, unknown> | undefined),
      urlBlacklist: ['example.com'],
      skipUrlPatterns: ['/ads/'],
    },
  };
  updateSiteConfig(db, 'heise', JSON.stringify(merged));
  insertSite(db, siteRow('heise2'));
  const app = createApp(db, config, { admin: { paths } });
  return { dir, paths, db, app };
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

function assertInitialsOnlyOnListEditors(html: string, label: string): void {
  const $ = cheerio.load(html);
  const all = $('form[data-admin-form] [data-initial]');
  assert.ok(all.length >= 1, `${label}: at least one list editor must carry data-initial`);
  const offenders = all
    .filter((_, el) => !$(el).hasClass('chip-list') && !$(el).hasClass('reorder-list'))
    .map((_, el) => `${$(el).get(0)?.tagName ?? 'unknown'} name=${$(el).attr('name') ?? ''} class=${$(el).attr('class') ?? ''}`)
    .get();
  assert.deepEqual(
    offenders,
    [],
    `${label}: data-initial found on non-list editor(s): ${offenders.join(' | ')}`,
  );
}

test('data-initial is exclusive to chip/reorder list editors on admin pages', async () => {
  const fx = await fixture();
  try {
    const cookie = await login(fx.app);

    // site pages render one tab at a time: lists live in ?tab=config,
    // the follow radiogroup + followDepth input live in ?tab=follow
    const site = await fx.app.request(`${BASE}/admin/sites/heise?tab=config`, {
      headers: { cookie },
    });
    assert.equal(site.status, 200);
    const siteHtml = await site.text();
    assertInitialsOnlyOnListEditors(siteHtml, 'site config (explicit overrides)');
    // the explicit list overrides must still be the rendered initial
    const $s = cheerio.load(siteHtml);
    assert.equal(
      $s('.chip-list[data-field=urlBlacklist][data-initial]').length,
      1,
      'explicit urlBlacklist chip editor must carry its data-initial',
    );

    const siteFollow = await fx.app.request(`${BASE}/admin/sites/heise?tab=follow`, {
      headers: { cookie },
    });
    assert.equal(siteFollow.status, 200);
    const siteFollowHtml = await siteFollow.text();
    assertInitialsOnlyOnListEditors(siteFollowHtml, 'site follow (radiogroup)');

    const inherited = await fx.app.request(`${BASE}/admin/sites/heise2?tab=config`, {
      headers: { cookie },
    });
    assert.equal(inherited.status, 200);
    assertInitialsOnlyOnListEditors(await inherited.text(), 'site config (inherited)');

    const global = await fx.app.request(`${BASE}/admin/settings`, {
      headers: { cookie },
    });
    assert.equal(global.status, 200);
    const globalHtml = await global.text();
    assertInitialsOnlyOnListEditors(globalHtml, 'global settings');

    // explicit scalar/checkbox/radio/followDepth exclusions
    for (const [label, html] of [
      ['site config', siteHtml],
      ['site follow', siteFollowHtml],
      ['global', globalHtml],
    ] as const) {
      const $ = cheerio.load(html);
      assert.equal($(`input[data-initial]`).length, 0, `${label}: no scalar input may carry data-initial`);
      assert.equal($(`input[type="checkbox"][data-initial]`).length, 0, `${label}: no checkbox may carry data-initial`);
      assert.equal($(`div[role="radiogroup"][data-initial]`).length, 0, `${label}: no radiogroup may carry data-initial`);
      assert.equal($(`input[name="followDepth"][data-initial]`).length, 0, `${label}: followDepth must not carry data-initial`);
    }
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

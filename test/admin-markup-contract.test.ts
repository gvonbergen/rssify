import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import * as cheerio from 'cheerio';
import { JSDOM } from 'jsdom';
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
 * Contract pinned here: data-initial appears ONLY on list editors
 * (.chip-list, .reorder-list, and [data-sitemap-sources]);
 * scalar/checkbox/radio/followDepth controls never carry it. (Per-feed forms filter client-side against data-initial and the
 * rendered values, global settings send every field, and the server skips
 * values equal to the current setting, so unchanged scalars never become
 * overrides — see applySiteSettings / applyGlobalSettings.)
 *
 * Second contract: clicking a field heading must never activate a reset
 * button (it would POST {field:null} and silently delete the override).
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
      paywall_markers: ['subscribe'],
      enginePriority: ['plain'],
      follow: true,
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
    .filter(
      (_, el) =>
        !$(el).hasClass('chip-list') &&
        !$(el).hasClass('reorder-list') &&
        !$(el).is('[data-sitemap-sources]'),
    )
    .map((_, el) => `${$(el).get(0)?.tagName ?? 'unknown'} name=${$(el).attr('name') ?? ''} class=${$(el).attr('class') ?? ''}`)
    .get();
  assert.deepEqual(
    offenders,
    [],
    `${label}: data-initial found on non-list editor(s): ${offenders.join(' | ')}`,
  );
  // the pinned asset's real requirement: every [data-initial] holds the hidden JSON input
  all.each((_, el) => {
    assert.equal(
      $(el).find('input[type="hidden"][name]').length,
      1,
      `${label}: [data-initial] editor ${$(el).attr('data-field') ?? ''} must contain input[type=hidden][name]`,
    );
  });
}

test('data-initial is exclusive to chip/reorder list editors on admin pages', async () => {
  const fx = await fixture();
  try {
    const cookie = await login(fx.app);

    // site pages render one tab at a time: lists live in ?tab=config,
    // the follow radiogroup + followDepth input live in ?tab=controls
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

    const siteControls = await fx.app.request(`${BASE}/admin/sites/heise?tab=controls`, {
      headers: { cookie },
    });
    assert.equal(siteControls.status, 200);
    assertInitialsOnlyOnListEditors(await siteControls.text(), 'site controls (radiogroup, scalars)');

    const inherited = await fx.app.request(`${BASE}/admin/sites/heise2?tab=config`, {
      headers: { cookie },
    });
    assert.equal(inherited.status, 200);
    assertInitialsOnlyOnListEditors(await inherited.text(), 'site config (inherited)');

    const global = await fx.app.request(`${BASE}/admin/settings`, {
      headers: { cookie },
    });
    assert.equal(global.status, 200);
    assertInitialsOnlyOnListEditors(await global.text(), 'global settings');
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('inherited sections are marked is-inherited; explicit overrides are not', async () => {
  const fx = await fixture();
  try {
    const cookie = await login(fx.app);

    // Fully inherited site: its scalar fields are greyed.
    const inherited = await fx.app.request(`${BASE}/admin/sites/heise2?tab=controls`, { headers: { cookie } });
    assert.equal(inherited.status, 200);
    const $i = cheerio.load(await inherited.text());
    assert.ok(
      $i('.admin-field.is-inherited').length > 0,
      'inherited site: at least one field must carry is-inherited',
    );
    assert.ok(
      $i('.admin-field:has(input[name="waitMs"])').hasClass('is-inherited'),
      'inherited page-wait field must be greyed',
    );

    // Explicit-override site: the overridden list editor is NOT greyed,
    // while an inherited list editor on the same page IS.
    const explicit = await fx.app.request(`${BASE}/admin/sites/heise?tab=config`, { headers: { cookie } });
    assert.equal(explicit.status, 200);
    const $e = cheerio.load(await explicit.text());
    assert.equal(
      $e('.chip-list[data-field="urlBlacklist"]').closest('.admin-field').hasClass('is-inherited'),
      false,
      'an explicit override must not be greyed',
    );
    // boilerplateMarkers is NOT overridden for 'heise' → its editor is greyed.
    assert.equal(
      $e('.chip-list[data-field="boilerplateMarkers"]').closest('.admin-field').hasClass('is-inherited'),
      true,
      'an inherited list editor must be greyed',
    );
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('clicking a field heading never activates a reset button', async () => {
  const fx = await fixture();
  try {
    const cookie = await login(fx.app);
    for (const tab of ['config', 'controls']) {
      const res = await fx.app.request(`${BASE}/admin/sites/heise?tab=${tab}`, { headers: { cookie } });
      assert.equal(res.status, 200);
      const dom = new JSDOM(await res.text());
      const doc = dom.window.document;
      const resets = [...doc.querySelectorAll<HTMLButtonElement>('button[data-reset-field]')];
      assert.ok(resets.length >= 2, `${tab}: seeded overrides must render reset buttons`);
      let resetClicks = 0;
      for (const b of resets) b.addEventListener('click', () => resetClicks++);

      const labels = [...doc.querySelectorAll<HTMLLabelElement>('.admin-field > label')];
      assert.ok(labels.length > 0);
      for (const l of labels) l.click();
      assert.equal(resetClicks, 0, `${tab}: clicking a heading label forwarded a click to a reset button`);

      resets[0].click();
      assert.equal(resetClicks, 1, `${tab}: a direct click on the reset button must still reach it`);
    }
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

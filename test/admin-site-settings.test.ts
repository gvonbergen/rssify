import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applySiteSettings,
  readSiteSettings,
  siteSettingsFromRow,
  validateSitePatch,
} from '../src/admin/siteSettings.ts';
import { getSite, insertSite, openDb, parseSiteConfig, updateSiteConfig, updateSiteSchedule } from '../src/db.ts';
import { makeTempDir, openTempDb, removeTempDir, siteRow, testConfig } from './helpers.ts';

async function withDb(
  fn: (ctx: { db: ReturnType<typeof openDb>; config: import('../src/config.ts').AppConfig }) => Promise<void>,
  overrides: Partial<import('../src/config.ts').AppConfig['defaults']> = {},
): Promise<void> {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, overrides);
  try {
    await fn({ db, config });
  } finally {
    db.close();
    await removeTempDir(dir);
  }
}

test('readSiteSettings reports inheritance: empty config inherits every global default', () =>
  withDb(async ({ db, config }) => {
    insertSite(db, siteRow('plainfeed'));
    updateSiteSchedule(db, 'plainfeed', '');
    const view = readSiteSettings(db, 'plainfeed', config);
    assert.equal(view.title, 'plainfeed feed');
    assert.equal(view.schedule.source, 'site');
    assert.equal(view.schedule.value, '');
    assert.equal(view.schedule.effective, config.defaults.schedule);
    assert.equal(view.discoverMax.source, 'default');
    assert.equal(view.discoverMax.effective, config.defaults.discover_max);
    assert.equal(view.follow.source, 'default');
    assert.equal(view.follow.effective, config.defaults.follow);
    assert.equal(view.ignoreImages.source, 'default');
    // No per-site blacklist → effective is the GLOBAL list (replacement semantics).
    assert.deepEqual(view.urlBlacklist.effective, config.defaults.url_blacklist);
    assert.equal(view.urlBlacklist.source, 'default');
    assert.deepEqual(view.boilerplateMarkers.effective, config.defaults.boilerplate_markers);
    // Runtime never tries an endpoint that is not configured, even when the
    // shipped priority list names it.
    assert.deepEqual(view.llmPriority.effective, []);
    assert.deepEqual(view.llmPriority.effective, view.llmOrder.tried);
    assert.deepEqual(view.scrapeDelay.effective, {
      lowerSec: config.defaults.scrape_delay.lower_sec,
      upperSec: config.defaults.scrape_delay.upper_sec,
    });
  }));

test('applySiteSettings writes CLI-shaped overrides and they persist across reads', () =>
  withDb(async ({ db, config }) => {
    insertSite(db, siteRow('bbc.example'));
    const result = applySiteSettings(
      db,
      'bbc.example',
      {
        schedule: '*/30 * * * *',
        scrapeDelay: { lowerSec: 3, upperSec: 9 },
        discoverMax: 42,
        follow: 'until404',
        ignoreImages: true,
        enginePriority: ['camofox', 'plain'],
        waitMs: 500,
        storeRaw: false,
        adMarkers: ['ad-slot'],
        paywallMarkers: ['paywall-gate', 'metered'],
        boilerplateMarkers: ['subscribe to our'],
        urlBlacklist: ['bbc.example/ads/*'],
        skipUrlPatterns: ['bbc.example/quotes/*'],
        llmPriority: [],
        llmLanguage: 'de',
      },
      config,
    );
    assert.equal(result.changed.length, 15);

    // Persisted config_json uses the EXACT keys the CLI commands write.
    const row = getSite(db, 'bbc.example')!;
    const stored = parseSiteConfig(row);
    assert.deepEqual(stored.scrape_delay, { lower_sec: 3, upper_sec: 9 });
    assert.deepEqual(stored.extract, {
      max: 42,
      follow: true,
      followUntil404: true,
      enginePriority: ['camofox', 'plain'],
      waitMs: 500,
      storeRaw: false,
      ad_markers: ['ad-slot'],
      paywall_markers: ['paywall-gate', 'metered'],
      boilerplateMarkers: ['subscribe to our'],
      urlBlacklist: ['bbc.example/ads/*'],
      skipUrlPatterns: ['bbc.example/quotes/*'],
    });
    assert.deepEqual(stored.llm, { priority: [], language: 'de' });
    assert.equal(row.schedule, '*/30 * * * *');

    // A fresh read shows the overrides as site-sourced; replacement lists
    // are NOT merged with globals.
    const view = readSiteSettings(db, 'bbc.example', config);
    assert.equal(view.schedule.source, 'site');
    assert.equal(view.schedule.effective, '*/30 * * * *');
    assert.equal(view.scrapeDelay.source, 'site');
    assert.deepEqual(view.scrapeDelay.effective, { lowerSec: 3, upperSec: 9 });
    assert.equal(view.discoverMax.source, 'site');
    assert.equal(view.follow.source, 'site');
    assert.equal(view.followUntil404.source, 'site');
    assert.equal(view.ignoreImages.effective, true);
    assert.deepEqual(view.enginePriority.value, ['camofox', 'plain']);
    assert.deepEqual(view.urlBlacklist.effective, ['bbc.example/ads/*']);
    assert.equal(view.llmPriority.source, 'site');
    assert.deepEqual(view.llmPriority.effective, []); // explicit reset, not inherited
    assert.equal(view.llmLanguage.source, 'site');
  }));

test('null in a patch resets a setting to the global default (inherit)', () =>
  withDb(async ({ db, config }) => {
    insertSite(db, siteRow('reset.example'));
    applySiteSettings(db, 'reset.example', { discoverMax: 5, urlBlacklist: ['reset.example'] }, config);
    const afterSet = readSiteSettings(db, 'reset.example', config);
    assert.equal(afterSet.discoverMax.source, 'site');
    assert.deepEqual(afterSet.urlBlacklist.effective, ['reset.example']);

    applySiteSettings(db, 'reset.example', { discoverMax: null, urlBlacklist: null }, config);
    const afterReset = readSiteSettings(db, 'reset.example', config);
    assert.equal(afterReset.discoverMax.source, 'default');
    assert.equal(afterReset.discoverMax.effective, config.defaults.discover_max);
    // Blacklist reset restores the GLOBAL list (not an empty list).
    assert.equal(afterReset.urlBlacklist.source, 'default');
    assert.deepEqual(afterReset.urlBlacklist.effective, config.defaults.url_blacklist);
    const ext = parseSiteConfig(getSite(db, 'reset.example')!).extract as Record<string, unknown>;
    assert.ok(!('max' in ext));
    assert.ok(!('urlBlacklist' in ext));
  }));

test('follow actions mirror the CLI: sibling keys stay consistent', () =>
  withDb(async ({ db, config }) => {
    insertSite(db, siteRow('follow.example'));
    const ext = () => parseSiteConfig(getSite(db, 'follow.example')!).extract as Record<string, unknown>;

    // CLI: rssify follow 2
    applySiteSettings(db, 'follow.example', { follow: 2 }, config);
    assert.equal(ext().follow, true);
    assert.equal(ext().followDepth, 2);
    assert.ok(!('followUntil404' in ext()));

    // CLI: rssify follow until404 (clears the depth)
    applySiteSettings(db, 'follow.example', { follow: 'until404' }, config);
    assert.equal(ext().follow, true);
    assert.equal(ext().followUntil404, true);
    assert.ok(!('followDepth' in ext()));

    // CLI: rssify follow 3, then rssify follow on (keeps depth, clears until404)
    applySiteSettings(db, 'follow.example', { follow: 3 }, config);
    applySiteSettings(db, 'follow.example', { follow: 'on' }, config);
    assert.equal(ext().follow, true);
    assert.equal(ext().followDepth, 3);
    assert.ok(!('followUntil404' in ext()));

    // CLI: rssify follow off
    applySiteSettings(db, 'follow.example', { follow: 'off' }, config);
    assert.equal(ext().follow, false);
    assert.equal(ext().followDepth, 3); // depth survives, inert while off

    // CLI: rssify follow none (clears all three)
    applySiteSettings(db, 'follow.example', { follow: null }, config);
    assert.ok(!('follow' in ext()));
    assert.ok(!('followDepth' in ext()));
    assert.ok(!('followUntil404' in ext()));
  }));

test('applySiteSettings preserves unrelated config_json keys (module-owned data)', () =>
  withDb(async ({ db, config }) => {
    insertSite(db, siteRow('chan'));
    // The youtube-channel module owns template/youtube in config_json.
    const stored = parseSiteConfig(getSite(db, 'chan')!);
    stored.template = 'youtube-channel';
    stored.youtube = { channelId: 'UC0000000000000000000000' };
    updateSiteConfig(db, 'chan', JSON.stringify(stored));

    applySiteSettings(db, 'chan', { llmPriority: [], llmLanguage: 'de' }, config);

    const after = parseSiteConfig(getSite(db, 'chan')!);
    assert.equal(after.template, 'youtube-channel');
    assert.deepEqual(after.youtube, { channelId: 'UC0000000000000000000000' });
    assert.deepEqual(after.llm, { priority: [], language: 'de' });
  }));

test('validateSitePatch mirrors CLI checks and the global endpoint names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rssify-validate-'));
  const config = testConfig(dir);
  assert.deepEqual(validateSitePatch({ schedule: '60 * * * *' }, config).map((e) => e.field), ['schedule']);
  assert.deepEqual(validateSitePatch({ discoverMax: 0 }, config).map((e) => e.field), ['discoverMax']);
  assert.deepEqual(validateSitePatch({ discoverMax: 4.5 }, config).map((e) => e.field), ['discoverMax']);
  assert.deepEqual(validateSitePatch({ follow: 9 }, config).map((e) => e.field), ['follow']);
  assert.deepEqual(validateSitePatch({ follow: 'bogus' as never }, config).map((e) => e.field), ['follow']);
  assert.deepEqual(
    validateSitePatch({ scrapeDelay: { lowerSec: 5, upperSec: 1 } }, config).map((e) => e.field),
    ['scrapeDelay'],
  );
  assert.deepEqual(validateSitePatch({ scrapeDelay: { lowerSec: -1, upperSec: 1 } }, config).map((e) => e.field), [
    'scrapeDelay',
  ]);
  const jsonErr = validateSitePatch({ boilerplateMarkers: ['["ads", "sponsored"]'] }, config);
  assert.equal(jsonErr.length, 1);
  assert.match(jsonErr[0].message, /looks like a pasted JSON array/);
  assert.deepEqual(validateSitePatch({ urlBlacklist: ['a b'] }, config).map((e) => e.field), ['urlBlacklist']);
  assert.deepEqual(validateSitePatch({ enginePriority: ['plain', 'curl' as never] }, config).map((e) => e.field), [
    'enginePriority',
  ]);
  // llmPriority names must match configured endpoints.
  const withLlm = structuredClone(config);
  withLlm.backends.llm = [{ name: 'vllm', base_url: 'http://127.0.0.1:8000/v1', model: 'm' }];
  assert.deepEqual(validateSitePatch({ llmPriority: ['vllm'] }, withLlm), []);
  assert.deepEqual(validateSitePatch({ llmPriority: ['nope'] }, withLlm).map((e) => e.field), ['llmPriority']);
  assert.deepEqual(validateSitePatch({}, withLlm), []);
  void dir;
});


test('all-or-nothing: an invalid site patch writes nothing', () =>
  withDb(async ({ db, config }) => {
    insertSite(db, siteRow('atomic.example'));
    updateSiteSchedule(db, 'atomic.example', '');
    assert.throws(
      () => applySiteSettings(db, 'atomic.example', { discoverMax: 10, schedule: 'not-a-cron' }, config),
      (e: Error) => /schedule: invalid cron/.test(e.message),
    );
    const row = getSite(db, 'atomic.example')!;
    assert.equal(parseSiteConfig(row).extract, undefined);
    assert.equal(row.schedule, '');
    // Unknown site is a clean error, not a crash.
    assert.throws(() => applySiteSettings(db, 'ghost', { discoverMax: 5 }, config), /no such site/);
  }));

test('an empty per-site list explicitly replaces (and disables) the global list', () =>
  withDb(async ({ db, config }) => {
    insertSite(db, siteRow('noblack.example'));
    applySiteSettings(db, 'noblack.example', { urlBlacklist: [] }, config);
    const view = readSiteSettings(db, 'noblack.example', config);
    assert.equal(view.urlBlacklist.source, 'site');
    assert.deepEqual(view.urlBlacklist.value, []);
    assert.deepEqual(view.urlBlacklist.effective, []); // global list replaced, not merged
  }));

test('siteSettingsFromRow feeds the read view directly from a row (no extra query)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rssify-fromrow-'));
  const config = testConfig(dir);
  const row = siteRow('rowfeed');
  row.schedule = '*/15 * * * *';
  row.title = 'Row Feed';
  row.config_json = JSON.stringify({ extract: { max: 7 } });
  const view = siteSettingsFromRow(row, config);
  assert.equal(view.title, 'Row Feed');
  assert.equal(view.schedule.value, '*/15 * * * *');
  assert.equal(view.discoverMax.value, 7);
  assert.equal(view.discoverMax.source, 'site');
  void dir;
});

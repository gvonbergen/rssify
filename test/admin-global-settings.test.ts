import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { applyGlobalSettings, readGlobalSettings, validateGlobalPatch, type GlobalSettingsPatch } from '../src/admin/globalSettings.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import { makeTempDir, removeTempDir } from './helpers.ts';

async function isolatedConfig(): Promise<{
  dir: string;
  paths: { configPath: string; envPath: string };
  config: AppConfig;
}> {
  const dir = await makeTempDir();
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  const config = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  (config.backends.camofox as unknown as Record<string, unknown>)['access_key'] = '${CAMOFOX_ACCESS_KEY}';
  await writeFile(configPath, YAML.stringify(config), 'utf8');
  await writeFile(envPath, 'CAMOFOX_ACCESS_KEY=camo-secret\n', 'utf8');
  return { dir, paths: { configPath, envPath }, config };
}

test('readGlobalSettings exposes the full non-secret surface and set/not-set secret flags', async () => {
  const { dir, paths, config } = await isolatedConfig();
  try {
    const view = readGlobalSettings(paths);
    assert.equal(view.schedule, config.defaults.schedule);
    assert.equal(view.websiteItemLimit, config.defaults.website_item_limit);
    assert.equal(view.feedItemLimit, config.defaults.feed_item_limit);
    assert.equal(view.keepContentForever, true);
    assert.equal(view.engine, 'firecrawl');
    assert.deepEqual(view.enginePriority, ['plain', 'camofox', 'firecrawl']);
    assert.deepEqual(view.scrapeDelayLowerSec, 2);
    assert.deepEqual(view.scrapeDelayUpperSec, 5);
    assert.deepEqual(view.follow, true);
    assert.deepEqual(view.followDepth, 3);
    assert.equal(view.followUntil404, false);
    assert.equal(view.waitMs, 0);
    assert.equal(view.ignoreImages, false);
    assert.equal(view.storeRaw, true);
    assert.deepEqual(view.urlBlacklist, ['youtube.com', 'youtu.be']);
    assert.equal(view.publicUrl, '');
    assert.equal(view.camofox.accessKeySet, true); // from .env
    assert.equal(view.camofox.baseUrl, 'http://192.168.2.95:9377');
    assert.equal(view.firecrawl.apiKeySet, false);
    assert.equal(view.llmLanguage, 'auto');
    assert.deepEqual(view.llmEndpoints, []);
  } finally {
    void removeTempDir(dir);
  }
});

test('applyGlobalSettings writes scalars, lists, and nested values to config.yaml verbatim', async () => {
  const { dir, paths, config } = await isolatedConfig();
  try {
    const patch: GlobalSettingsPatch = {
      schedule: '0 */3 * * *',
      websiteItemLimit: 25,
      feedItemLimit: 40,
      keepContentForever: false,
      engine: 'camofox',
      enginePriority: ['camofox', 'plain'],
      scrapeDelayLowerSec: 7,
      scrapeDelayUpperSec: 9,
      discoverMax: 250,
      follow: false,
      followDepth: 5,
      followUntil404: true,
      waitMs: 1500,
      ignoreImages: true,
      storeRaw: false,
      urlBlacklist: ['youtube.com', 'example.org/ads'],
      skipUrlPatterns: ['example.org/quote/*'],
      boilerplateMarkers: ['advt', 'download our app'],
      publicUrl: 'https://rss.example.ch',
      camofoxBaseUrl: 'http://127.0.0.1:9377',
      firecrawlMode: 'selfhosted',
      llmLanguage: 'de',
    };
    const result = applyGlobalSettings(patch, paths);
    assert.ok(result.changed.length >= 20);

    const view = readGlobalSettings(paths);
    assert.equal(view.schedule, '0 */3 * * *');
    assert.equal(view.websiteItemLimit, 25);
    assert.equal(view.feedItemLimit, 40);
    assert.equal(view.keepContentForever, false);
    assert.equal(view.engine, 'camofox');
    assert.deepEqual(view.enginePriority, ['camofox', 'plain']);
    assert.equal(view.scrapeDelayLowerSec, 7);
    assert.equal(view.scrapeDelayUpperSec, 9);
    assert.equal(view.discoverMax, 250);
    assert.equal(view.follow, false);
    assert.equal(view.followDepth, 5);
    assert.equal(view.followUntil404, true);
    assert.equal(view.waitMs, 1500);
    assert.equal(view.ignoreImages, true);
    assert.equal(view.storeRaw, false);
    assert.deepEqual(view.urlBlacklist, ['youtube.com', 'example.org/ads']);
    assert.deepEqual(view.skipUrlPatterns, ['example.org/quote/*']);
    assert.deepEqual(view.boilerplateMarkers, ['advt', 'download our app']);
    assert.equal(view.publicUrl, 'https://rss.example.ch');
    assert.equal(view.camofox.baseUrl, 'http://127.0.0.1:9377');
    assert.equal(view.firecrawl.mode, 'selfhosted');
    assert.equal(view.llmLanguage, 'de');

    // YAML on disk must hold real lists/numbers (not stringified scalars).
    const disk = YAML.parse(await readFile(paths.configPath, 'utf8')) as Record<string, unknown>;
    const defaults = (disk.defaults as Record<string, unknown>) as Record<string, unknown>;
    assert.deepEqual(defaults['engine_priority'], ['camofox', 'plain']);
    assert.deepEqual(defaults['url_blacklist'], ['youtube.com', 'example.org/ads']);
    assert.equal(defaults['follow_depth'], 5);
    const scrapeDelay = defaults['scrape_delay'] as Record<string, unknown>;
    assert.deepEqual(scrapeDelay, { lower_sec: 7, upper_sec: 9 });
    // Unrelated keys survive a partial save.
    assert.equal(view.scheduleJitterSeconds, config.defaults.schedule_jitter_seconds);
  } finally {
    await removeTempDir(dir);
  }
});

test('applyGlobalSettings is all-or-nothing: an invalid patch writes nothing', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const before = await readFile(paths.configPath, 'utf8');
    assert.throws(
      () =>
        applyGlobalSettings(
          { websiteItemLimit: 10, schedule: 'not a cron', urlBlacklist: ['a b'] },
          paths,
        ),
      (e: Error) =>
        /schedule: invalid cron/.test(e.message) && /urlBlacklist/.test(e.message),
    );
    assert.equal(await readFile(paths.configPath, 'utf8'), before);
  } finally {
    await removeTempDir(dir);
  }
});

test('validateGlobalPatch enforces type, range, and endpoint-name rules', async () => {
  const { dir, paths, config } = await isolatedConfig();
  try {
    assert.deepEqual(validateGlobalPatch({ schedule: 'bad cron!' }, config), [
      { field: 'schedule', message: 'invalid cron expression: bad cron!' },
    ]);
    assert.deepEqual(validateGlobalPatch({ followDepth: 9 }, config).map((e) => e.field), ['followDepth']);
    assert.deepEqual(validateGlobalPatch({ websiteItemLimit: 0 }, config).map((e) => e.field), ['websiteItemLimit']);
    assert.deepEqual(validateGlobalPatch({ feedItemLimit: -1 }, config).map((e) => e.field), ['feedItemLimit']);
    assert.deepEqual(validateGlobalPatch({ scrapeDelayLowerSec: 9, scrapeDelayUpperSec: 1 }, config).map((e) => e.field), [
      'scrapeDelayLowerSec',
    ]);
    assert.deepEqual(validateGlobalPatch({ engine: 'curl' as never }, config).map((e) => e.field), ['engine']);
    assert.deepEqual(validateGlobalPatch({ enginePriority: ['plain', 'plain'] }, config).map((e) => e.field), [
      'enginePriority',
    ]);
    // Marker text that merely looks like a bracketed label is valid.
    assert.deepEqual(validateGlobalPatch({ urlBlacklist: ['[advertisement]'] }, config), []);
    assert.deepEqual(validateGlobalPatch({ boilerplateMarkers: ['[Anzeige]'] }, config), []);
    assert.deepEqual(validateGlobalPatch({ publicUrl: 'ftp://nope' }, config).map((e) => e.field), ['publicUrl']);
    assert.deepEqual(validateGlobalPatch({ llmPriority: [] }, config), []);
    // llmPriority names must match configured endpoints.
    const withLlm = structuredClone(config);
    withLlm.backends.llm = [
      { name: 'vllm', base_url: 'http://127.0.0.1:8000/v1', model: 'm' },
      { name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model: 'm2' },
    ];
    assert.deepEqual(validateGlobalPatch({ llmPriority: ['vllm', 'openrouter'] }, withLlm), []);
    assert.deepEqual(validateGlobalPatch({ llmPriority: ['ghost'] }, withLlm).map((e) => e.field), ['llmPriority']);
    assert.deepEqual(validateGlobalPatch({}, config), []);
  } finally {
    void removeTempDir(dir);
  }
});

test('llmPriority reorders existing endpoints without touching their definitions', async () => {
  const { dir, paths, config } = await isolatedConfig();
  try {
    // Seed two endpoints (as a real config.yaml would).
    const disk: Record<string, unknown> = YAML.parse(YAML.stringify(config));
    (disk.backends as Record<string, unknown>)['llm'] = [
      { name: 'vllm', base_url: 'http://127.0.0.1:8000/v1', model: 'local-model' },
      { name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model: 'gpt-4o-mini', api_key: '${OPENROUTER_API_KEY}' },
    ];
    await writeFile(paths.configPath, YAML.stringify(disk), 'utf8');
    await writeFile(paths.envPath, 'OPENROUTER_API_KEY=sk-or-123\n', 'utf8');

    const before = readGlobalSettings(paths);
    assert.deepEqual(
      before.llmEndpoints.map((e) => e.name),
      ['vllm', 'openrouter'],
    );
    assert.deepEqual(before.llmEndpoints.map((e) => e.hasKey), [false, true]);

    const result = applyGlobalSettings({ llmPriority: ['openrouter', 'vllm'] }, paths);
    assert.deepEqual(result.changed, ['defaults.llm.priority']);
    const after = readGlobalSettings(paths);
    assert.deepEqual(after.llmPriority, ['openrouter', 'vllm']);
    // Endpoint definitions are untouched by a priority save.
    assert.deepEqual(after.llmEndpoints, before.llmEndpoints);
    const diskAfter = YAML.parse(await readFile(paths.configPath, 'utf8')) as Record<string, unknown>;
    const llm = (diskAfter.backends as Record<string, unknown>)['llm'] as Record<string, unknown>[];
    assert.equal(llm[0].name, 'vllm');
    assert.equal(llm[0].model, 'local-model');
    assert.equal(llm[1].name, 'openrouter');
  } finally {
    await removeTempDir(dir);
  }
});

test('secret values are never written by the admin writer and are never exposed', async () => {
  const { dir, paths, config } = await isolatedConfig();
  try {
    // Non-secret writes work as usual.
    applyGlobalSettings({ camofoxBaseUrl: 'http://127.0.0.1:9377' } as GlobalSettingsPatch, paths);
    const view = readGlobalSettings(paths);
    assert.equal(view.camofox.baseUrl, 'http://127.0.0.1:9377');
    // ...but the secret value is only a set/not-set flag, never the value.
    const json = JSON.stringify(view);
    assert.doesNotMatch(json, /camo-secret/);
    assert.equal(view.camofox.accessKeySet, true);
    // configWriteValue refuses secret paths directly (defense in depth for
    // the list-aware writer).
    const { configWriteValue } = await import('../src/config.ts');
    assert.throws(() => configWriteValue('backends.camofox.access_key', 'nope', paths), /secrets belong in \.env/);
    assert.throws(() => configWriteValue('backends.firecrawl.api_key', 'nope', paths), /secrets belong in \.env/);
    assert.throws(() => configWriteValue('backends.llm.0.api_key', 'nope', paths), /secrets belong in \.env/);
    void config;
  } finally {
    await removeTempDir(dir);
  }
});

test('empty publicUrl clears the override; empty lists are valid', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    applyGlobalSettings({ publicUrl: 'https://rss.example.ch', urlBlacklist: ['youtube.com'] }, paths);
    applyGlobalSettings({ publicUrl: '', urlBlacklist: [] }, paths);
    const view = readGlobalSettings(paths);
    assert.equal(view.publicUrl, '');
    assert.deepEqual(view.urlBlacklist, []);
  } finally {
    await removeTempDir(dir);
  }
});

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
    assert.equal(view.camofox.baseUrl, '');
    assert.equal(view.firecrawl.apiKeySet, false);
    assert.equal(view.llmLanguage, 'auto');
    assert.deepEqual(view.llmEndpoints, []);
  } finally {
    void removeTempDir(dir);
  }
});

test('clearing the configured Camofox URL disables it without removing the key', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    applyGlobalSettings({ camofoxBaseUrl: 'http://browser.test:9377' }, paths);
    applyGlobalSettings({ camofoxBaseUrl: '' }, paths);
    const view = readGlobalSettings(paths);
    assert.equal(view.camofox.baseUrl, '');
    assert.equal(view.camofox.accessKeySet, true);
  } finally {
    await removeTempDir(dir);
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
    assert.deepEqual(validateGlobalPatch({ enginePriority: ['plain', 'bogus' as never] }, config).map((e) => e.field), [
      'enginePriority',
    ]);
    assert.deepEqual(
      validateGlobalPatch({ firecrawlBaseUrl: 'https://firecrawl.example/proxy?route=api' }, config).map((e) => e.field),
      ['firecrawlBaseUrl'],
    );
    assert.deepEqual(
      validateGlobalPatch({ firecrawlBaseUrl: 'https://firecrawl.example/proxy#fragment' }, config).map((e) => e.field),
      ['firecrawlBaseUrl'],
    );
    assert.deepEqual(
      validateGlobalPatch({ firecrawlBaseUrl: 'https://user:pass@firecrawl.example' }, config).map((e) => e.field),
      ['firecrawlBaseUrl'],
    );
    assert.deepEqual(validateGlobalPatch({ firecrawlBaseUrl: 'http://localhost:3002/proxy' }, config), []);
    const firecrawlBefore = await readFile(paths.configPath, 'utf8');
    assert.throws(
      () => applyGlobalSettings({ firecrawlBaseUrl: 'https://firecrawl.example/proxy?route=api' }, paths),
      /firecrawlBaseUrl/,
    );
    assert.equal(await readFile(paths.configPath, 'utf8'), firecrawlBefore);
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

test('non-string Firecrawl api_key does not break Admin settings and respects .env indicator', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const disk = YAML.parse(await readFile(paths.configPath, 'utf8')) as {
      backends: { firecrawl: Record<string, unknown> };
    };
    disk.backends.firecrawl.api_key = 123456;
    disk.backends.firecrawl.base_url = 'http://firecrawl.test:3002';
    await writeFile(paths.configPath, YAML.stringify(disk), 'utf8');
    assert.equal(readGlobalSettings(paths).firecrawl.apiKeySet, false);
    await writeFile(paths.envPath, 'CAMOFOX_ACCESS_KEY=camo-secret\nFIRECRAWL_API_KEY=env-key\n', 'utf8');
    assert.equal(readGlobalSettings(paths).firecrawl.apiKeySet, true);
  } finally {
    await removeTempDir(dir);
  }
});

test('readGlobalSettings hides an invalid stored fallback engine and marks it invalid', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const disk = YAML.parse(await readFile(paths.configPath, 'utf8')) as {
      defaults: Record<string, unknown>;
    };
    disk.defaults.engine = 'synthetic-engine-secret';
    await writeFile(paths.configPath, YAML.stringify(disk), 'utf8');
    const view = readGlobalSettings(paths);
    assert.equal(view.engineInvalid, true);
    assert.equal(view.engine, '');
    assert.doesNotMatch(JSON.stringify(view), /synthetic-engine-secret/);
  } finally {
    await removeTempDir(dir);
  }
});

test('unrelated save preserves an invalid stored Firecrawl base URL when omitted', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const disk = YAML.parse(await readFile(paths.configPath, 'utf8')) as {
      backends: { firecrawl: Record<string, unknown> };
      defaults: Record<string, unknown>;
    };
    disk.backends.firecrawl.base_url = null;
    await writeFile(paths.configPath, YAML.stringify(disk), 'utf8');
    const view = readGlobalSettings(paths);
    assert.equal(view.firecrawl.baseUrl as unknown, null);
    const changed = applyGlobalSettings({ feedItemLimit: 12 }, paths).changed;
    assert.deepEqual(changed, ['defaults.feed_item_limit']);
    const after = YAML.parse(await readFile(paths.configPath, 'utf8')) as {
      backends: { firecrawl: { base_url: unknown } };
      defaults: { feed_item_limit: number };
    };
    assert.equal(after.backends.firecrawl.base_url, null);
    assert.equal(after.defaults.feed_item_limit, 12);
    assert.throws(
      () => applyGlobalSettings({ firecrawlBaseUrl: '' }, paths),
      /firecrawlBaseUrl/,
    );
  } finally {
    await removeTempDir(dir);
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

test('camofox base URL admin validation reuses the dispatch URL rule', async () => {
  const { dir, config, paths } = await isolatedConfig();
  try {
    assert.deepEqual(validateGlobalPatch({ camofoxBaseUrl: 'https://browser.example/proxy' }, config), []);
    for (const bad of [
      'https://browser.example/proxy?route=api',
      'https://browser.example/proxy#fragment',
      'https://user:pass@browser.example',
    ]) {
      const errors = validateGlobalPatch({ camofoxBaseUrl: bad }, config);
      assert.equal(errors.some((e) => e.field === 'camofoxBaseUrl'), true, bad);
      assert.throws(() => applyGlobalSettings({ camofoxBaseUrl: bad }, paths), /camofoxBaseUrl/);
    }
    assert.equal(readGlobalSettings(paths).camofox.baseUrl, '');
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

test('backend secret keys: a saved key also writes the ${VAR} reference into config.yaml so runtime resolves it', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const { loadConfig } = await import('../src/config.ts');
    const cfg = structuredClone(loadConfig(paths));
    (cfg.backends.camofox as unknown as Record<string, unknown>)['access_key'] = '';
    cfg.backends.firecrawl.api_key = '';
    await writeFile(paths.configPath, YAML.stringify(cfg), 'utf8');
    await writeFile(paths.envPath, '', 'utf8');
    const rawBackends = async () =>
      (YAML.parse(await readFile(paths.configPath, 'utf8')) as { backends: { camofox: Record<string, unknown>; firecrawl: Record<string, unknown> } }).backends;
    assert.equal(readGlobalSettings(paths).camofox.accessKeySet, false);
    assert.equal(readGlobalSettings(paths).firecrawl.apiKeySet, false);

    applyGlobalSettings({ camofoxAccessKey: '', firecrawlApiKey: '' }, paths);
    assert.equal((await rawBackends()).camofox.access_key, '');
    assert.equal(await readFile(paths.envPath, 'utf8'), '');

    applyGlobalSettings({ camofoxAccessKey: 'camo-typed', firecrawlApiKey: 'fc-typed' }, paths);
    const raw = await rawBackends();
    assert.equal(raw.camofox.access_key, '${CAMOFOX_ACCESS_KEY}');
    assert.equal(raw.firecrawl.api_key, '${FIRECRAWL_API_KEY}');
    const env = await readFile(paths.envPath, 'utf8');
    assert.match(env, /^CAMOFOX_ACCESS_KEY=camo-typed$/m);
    assert.match(env, /^FIRECRAWL_API_KEY=fc-typed$/m);
    const resolved = loadConfig(paths);
    assert.equal((resolved.backends.camofox as unknown as Record<string, unknown>)['access_key'], 'camo-typed');
    assert.equal(resolved.backends.firecrawl.api_key, 'fc-typed');
    const view = readGlobalSettings(paths);
    assert.equal(view.camofox.accessKeySet, true);
    assert.equal(view.firecrawl.apiKeySet, true);
    assert.doesNotMatch(await readFile(paths.configPath, 'utf8'), /camo-typed|fc-typed/);

    // Replacing again keeps the reference; a blank save changes neither file.
    const before = [await readFile(paths.configPath, 'utf8'), await readFile(paths.envPath, 'utf8')];
    applyGlobalSettings({ camofoxAccessKey: '', firecrawlApiKey: '' }, paths);
    assert.deepEqual([await readFile(paths.configPath, 'utf8'), await readFile(paths.envPath, 'utf8')], before);
    applyGlobalSettings({ camofoxAccessKey: 'camo-2' }, paths);
    assert.equal((await rawBackends()).camofox.access_key, '${CAMOFOX_ACCESS_KEY}');
    assert.match(await readFile(paths.envPath, 'utf8'), /^CAMOFOX_ACCESS_KEY=camo-2$/m);
  } finally {
    await removeTempDir(dir);
  }
});

test('llm endpoint api key target: existing ${VAR} reference is reused, absent one derives LLM_<NAME>_API_KEY, unsafe reference rejected', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const { loadConfig } = await import('../src/config.ts');
    const seed = async (entries: Array<Record<string, unknown>>) => {
      const cfg = structuredClone(loadConfig(paths));
      cfg.backends.llm = entries.map((e) => ({ base_url: 'http://127.0.0.1:8000/v1', model: 'm', ...e })) as never;
      await writeFile(paths.configPath, YAML.stringify(cfg), 'utf8');
      await writeFile(paths.envPath, 'OPENROUTER_API_KEY=old-key\n', 'utf8');
    };
    const rawLlm = async () => (YAML.parse(await readFile(paths.configPath, 'utf8')) as { backends: { llm: Array<Record<string, unknown>> } }).backends.llm;

    await seed([{ name: 'openrouter', api_key: '${OPENROUTER_API_KEY}' }, { name: 'vllm' }]);
    applyGlobalSettings({ llmEndpoints: { '0': { apiKey: 'new-or' }, '1': { apiKey: 'new-vllm' } } } as GlobalSettingsPatch, paths);
    const raw = await rawLlm();
    assert.equal(raw[0].api_key, '${OPENROUTER_API_KEY}');
    assert.equal(raw[1].api_key, '${LLM_VLLM_API_KEY}');
    const env = await readFile(paths.envPath, 'utf8');
    assert.match(env, /^OPENROUTER_API_KEY=new-or$/m);
    assert.match(env, /^LLM_VLLM_API_KEY=new-vllm$/m);
    assert.doesNotMatch(env, /LLM_OPENROUTER_API_KEY|old-key/);

    await seed([{ name: 'openrouter', api_key: '${bad name}' }]);
    assert.throws(
      () => applyGlobalSettings({ llmEndpoints: { '0': { apiKey: 'x' } } } as GlobalSettingsPatch, paths),
      /not a plain UPPER_CASE \.env variable name/,
    );
    assert.equal(await readFile(paths.envPath, 'utf8'), 'OPENROUTER_API_KEY=old-key\n');
  } finally {
    await removeTempDir(dir);
  }
});

test('llm endpoint merge: untouched endpoint keeps ${VAR} references in base_url/model/timeout', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const { loadConfig } = await import('../src/config.ts');
    const cfg = structuredClone(loadConfig(paths));
    cfg.backends.llm = [
      { name: 'vllm', base_url: 'http://127.0.0.1:8000/v1', model: 'm0' },
      { name: 'remote', base_url: '${LLM_BASE}', model: '${LLM_MODEL}', request_timeout_ms: 5000 },
    ] as never;
    await writeFile(paths.configPath, YAML.stringify(cfg), 'utf8');
    const envText = 'CAMOFOX_ACCESS_KEY=camo-secret\nLLM_BASE=https://llm.example/v1\nLLM_MODEL=big-model\n';
    await writeFile(paths.envPath, envText, 'utf8');
    const view = readGlobalSettings(paths).llmEndpoints;
    assert.equal(view[1].baseUrl, 'https://llm.example/v1');
    // The global form sends EVERY field (expanded values for the untouched endpoint).
    const res = applyGlobalSettings(
      {
        llmEndpoints: view.map((e, i) => ({
          baseUrl: e.baseUrl,
          model: i === 0 ? 'm0-edited' : e.model,
          requestTimeoutMs: e.requestTimeoutMs ?? undefined,
        })),
      } as GlobalSettingsPatch,
      paths,
    );
    assert.deepEqual(res.changed, ['backends.llm']);
    const raw = (YAML.parse(await readFile(paths.configPath, 'utf8')) as { backends: { llm: Array<Record<string, unknown>> } }).backends.llm;
    assert.equal(raw[0].model, 'm0-edited');
    assert.equal(raw[1].base_url, '${LLM_BASE}');
    assert.equal(raw[1].model, '${LLM_MODEL}');
    assert.equal(raw[1].request_timeout_ms, 5000);
    assert.equal(await readFile(paths.envPath, 'utf8'), envText);
  } finally {
    await removeTempDir(dir);
  }
});

test('llm endpoint api keys: colliding .env variable names are rejected, distinct names get distinct variables', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const { loadConfig } = await import('../src/config.ts');
    const seed = async (names: string[]) => {
      const cfg = structuredClone(loadConfig(paths));
      cfg.backends.llm = names.map((name) => ({ name, base_url: 'http://127.0.0.1:8000/v1', model: 'm' })) as never;
      await writeFile(paths.configPath, YAML.stringify(cfg), 'utf8');
      await writeFile(paths.envPath, 'LLM_MY_LLM_API_KEY=existing\n', 'utf8');
    };
    await seed(['my-llm', 'my_llm']);
    assert.throws(
      () => applyGlobalSettings({ llmEndpoints: { '0': { apiKey: 'new-key' } } } as GlobalSettingsPatch, paths),
      /collides with 'my_llm'/,
    );
    assert.equal(await readFile(paths.envPath, 'utf8'), 'LLM_MY_LLM_API_KEY=existing\n');
    // Other fields of a colliding endpoint remain editable (no key submitted).
    applyGlobalSettings({ llmEndpoints: { '0': { model: 'm2' } } } as GlobalSettingsPatch, paths);

    await seed(['vllm', 'openrouter']);
    const res = applyGlobalSettings({ llmEndpoints: { '0': { apiKey: 'k-vllm' }, '1': { apiKey: 'k-or' } } } as GlobalSettingsPatch, paths);
    assert.deepEqual(res.changed, ['backends.llm', 'backends.llm.0.api_key', 'backends.llm.1.api_key']);
    const env = await readFile(paths.envPath, 'utf8');
    assert.match(env, /^LLM_VLLM_API_KEY=k-vllm$/m);
    assert.match(env, /^LLM_OPENROUTER_API_KEY=k-or$/m);
  } finally {
    await removeTempDir(dir);
  }
});

test('scheduleJitterSeconds shows the built-in 1800s default when the setting is unset', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    // The user-visible contract: a configured value shows as configured; an
    // unset (null on disk) value shows the scheduler's built-in 1800 default.
    applyGlobalSettings({ scheduleJitterSeconds: 300 }, paths);
    assert.equal(readGlobalSettings(paths).scheduleJitterSeconds, 300);
    const { configWriteValue } = await import('../src/config.ts');
    configWriteValue('defaults.schedule_jitter_seconds', null, paths);
    assert.equal(readGlobalSettings(paths).scheduleJitterSeconds, 1800);
  } finally {
    await removeTempDir(dir);
  }
});

test('backend secret keys: non-empty replaces via .env, blank keeps, values never exposed', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const envOf = () => readFile(paths.envPath, 'utf8');
    // Replace the camofox key: goes to .env (the existing secret path),
    // config.yaml keeps its ${VAR} reference, the view never shows the value.
    const res = applyGlobalSettings({ camofoxAccessKey: 'new-camo-key' } as GlobalSettingsPatch, paths);
    assert.deepEqual(res.changed, ['backends.camofox.access_key']);
    assert.match(await envOf(), /CAMOFOX_ACCESS_KEY=new-camo-key/);
    const yaml = YAML.parse(await readFile(paths.configPath, 'utf8'));
    assert.equal((yaml.backends.camofox as Record<string, string>).access_key, '${CAMOFOX_ACCESS_KEY}');
    const view = readGlobalSettings(paths);
    assert.equal(view.camofox.accessKeySet, true);
    assert.doesNotMatch(JSON.stringify(view), /new-camo-key/);
    // Blank keeps the current value.
    const keep = applyGlobalSettings({ camofoxAccessKey: '' } as GlobalSettingsPatch, paths);
    assert.deepEqual(keep.changed, []);
    assert.match(await envOf(), /CAMOFOX_ACCESS_KEY=new-camo-key/);
    // Firecrawl: was unset (.env had no entry) — a non-empty value creates it.
    const fc = applyGlobalSettings({ firecrawlApiKey: 'fc-key-123' } as GlobalSettingsPatch, paths);
    assert.deepEqual(fc.changed, ['backends.firecrawl.api_key']);
    assert.match(await envOf(), /FIRECRAWL_API_KEY=fc-key-123/);
    assert.equal(readGlobalSettings(paths).firecrawl.apiKeySet, true);
    assert.doesNotMatch(JSON.stringify(readGlobalSettings(paths)), /fc-key-123/);
  } finally {
    await removeTempDir(dir);
  }
});

test('llm endpoint definitions: editable, raw merge, key to .env, sparse index, no-op, all-or-nothing', async () => {
  const { dir, paths } = await isolatedConfig();
  try {
    const { loadConfig } = await import('../src/config.ts');
    const seeded = structuredClone(loadConfig(paths));
    seeded.backends.llm = [
      { name: 'vllm', base_url: 'http://127.0.0.1:8000/v1', model: 'qwen2.5-14b-instruct' },
      { name: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.5', api_key: '${SOME_VAR}', request_timeout_ms: 120000 },
    ] as never;
    await writeFile(paths.configPath, YAML.stringify(seeded), 'utf8');
    await writeFile(paths.envPath, 'CAMOFOX_ACCESS_KEY=camo-secret\nSOME_VAR=sk-from-env\n', 'utf8');
    const rawLlm = async () => (YAML.parse(await readFile(paths.configPath, 'utf8')) as { backends: { llm: Array<Record<string, unknown>> } }).backends.llm;

    // Raw merge: editing ONLY endpoint 0 (sparse object — index 1 unsent)
    // keeps endpoint 1's ${SOME_VAR} reference verbatim (no plaintext leak).
    const first = applyGlobalSettings({ llmEndpoints: { '0': { baseUrl: 'http://10.0.0.9:8000/v1' } } } as GlobalSettingsPatch, paths);
    assert.deepEqual(first.changed, ['backends.llm']);
    let raw = await rawLlm();
    assert.equal(raw[0].base_url, 'http://10.0.0.9:8000/v1');
    assert.equal(raw[0].model, 'qwen2.5-14b-instruct');
    assert.equal(raw[1].api_key, '${SOME_VAR}');
    assert.doesNotMatch(await readFile(paths.configPath, 'utf8'), /sk-from-env/);

    // Sparse index targets that endpoint, not the first one.
    applyGlobalSettings({ llmEndpoints: { '1': { model: 'openai/gpt-5.2' } } } as GlobalSettingsPatch, paths);
    raw = await rawLlm();
    assert.equal(raw[1].model, 'openai/gpt-5.2');
    assert.equal(raw[0].model, 'qwen2.5-14b-instruct');

    // A typed key goes to .env; config.yaml keeps only the reference.
    const keyed = applyGlobalSettings(
      { llmEndpoints: { '1': { apiKey: 'new-or-key', requestTimeoutMs: 90000 } } } as GlobalSettingsPatch,
      paths,
    );
    assert.deepEqual(keyed.changed, ['backends.llm', 'backends.llm.1.api_key']);
    raw = await rawLlm();
    assert.equal(raw[1].api_key, '${SOME_VAR}');
    assert.equal(raw[1].request_timeout_ms, 90000);
    const envAfter = await readFile(paths.envPath, 'utf8');
    assert.match(envAfter, /^SOME_VAR=new-or-key$/m);
    assert.doesNotMatch(envAfter, /LLM_OPENROUTER_API_KEY/);
    assert.doesNotMatch(await readFile(paths.configPath, 'utf8'), /new-or-key/);
    assert.doesNotMatch(JSON.stringify(readGlobalSettings(paths)), /new-or-key/);
    assert.equal(readGlobalSettings(paths).llmEndpoints[1].hasKey, true);

    // No-op: resubmitting the current camelCase values (no apiKey) writes nothing.
    const cur = loadConfig(paths).backends.llm!;
    const noop = applyGlobalSettings(
      {
        llmEndpoints: cur.map((e) => ({ baseUrl: e.base_url, model: e.model, requestTimeoutMs: e.request_timeout_ms })),
      } as GlobalSettingsPatch,
      paths,
    );
    assert.deepEqual(noop.changed, []);

    // All-or-nothing: one invalid entry (empty model) blocks the whole save.
    assert.throws(
      () => applyGlobalSettings({ llmEndpoints: { '0': { baseUrl: 'http://1.2.3.4/v1' }, '1': { model: '' } } } as GlobalSettingsPatch, paths),
      /model/,
    );
    assert.equal((await rawLlm())[0].base_url, 'http://10.0.0.9:8000/v1');
    // Index beyond the configured count / too many entries: config.yaml edit.
    for (const bad of [{ '2': {} }, [{}, {}, {}]]) {
      assert.throws(() => applyGlobalSettings({ llmEndpoints: bad } as never, paths), /removing endpoints is a config\.yaml edit/);
    }
    // Control characters in secrets are rejected (no .env line injection).
    for (const patch of [
      { camofoxAccessKey: 'x\nADMIN_PASSWORD=foo' },
      { firecrawlApiKey: 'a\rb' },
      { llmEndpoints: { '0': { apiKey: 'k\nX=1' } } },
    ]) {
      assert.throws(() => applyGlobalSettings(patch as GlobalSettingsPatch, paths), /control characters/);
    }
    assert.doesNotMatch(await readFile(paths.envPath, 'utf8'), /ADMIN_PASSWORD/);
  } finally {
    await removeTempDir(dir);
  }
});

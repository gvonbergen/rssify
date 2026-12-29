import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { camofoxBaseUrl, camofoxConfigured, configGet, configSet, DEFAULT_CONFIG, ensureConfig, firecrawlConfigured, firecrawlEndpoint, loadConfig, loadEnvFile } from '../src/config.ts';
import { resolveArticleEngines } from '../src/engines.ts';
import { makeTempDir, removeTempDir } from './helpers.ts';

test('loadEnvFile parses comments, whitespace, quoted values, and malformed lines', async () => {
  const dir = await makeTempDir();
  try {
    const path = join(dir, '.env');
    await writeFile(path, '# comment\n A = "hello world"\nB=\'quoted\'\nNO_EQUALS\nEMPTY=\n', 'utf8');
    assert.deepEqual(loadEnvFile(path), { A: 'hello world', B: 'quoted', EMPTY: '' });
    assert.deepEqual(loadEnvFile(join(dir, 'missing')), {});
  } finally {
    await removeTempDir(dir);
  }
});

test('loadConfig deep-merges isolated YAML and expands only supplied environment values', async () => {
  const dir = await makeTempDir();
  try {
    const configPath = join(dir, 'nested', 'config.yaml');
    const envPath = join(dir, 'nested', '.env');
    await mkdir(join(dir, 'nested'), { recursive: true });
    await writeFile(configPath, 'server:\n  port: 4321\n  domain: ${TEST_DOMAIN}\ndefaults:\n  follow: false\n  wait_ms: 5\n', 'utf8');
    await writeFile(envPath, 'TEST_DOMAIN=feeds.example.test\n', 'utf8');
    const config = loadConfig({ configPath, envPath });
    assert.equal(config.server.port, 4321);
    assert.equal(config.server.host, DEFAULT_CONFIG.server.host);
    assert.equal(config.server.domain, 'feeds.example.test');
    assert.equal(config.defaults.follow, false);
    assert.equal(config.defaults.feed_item_limit, DEFAULT_CONFIG.defaults.feed_item_limit);
    assert.equal(config.defaults.wait_ms, 5);
    assert.equal(config.storage.db_path, DEFAULT_CONFIG.storage.db_path);
    assert.equal(configGet('server.domain', { configPath, envPath }), 'feeds.example.test');
    assert.equal(configGet('does.not.exist', { configPath, envPath }), undefined);
  } finally {
    await removeTempDir(dir);
  }
});

test('configSet routes known secrets to an isolated env file and coerces ordinary values', async () => {
  const dir = await makeTempDir();
  try {
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, 'server:\n  host: 0.0.0.0\n', 'utf8');
    await writeFile(envPath, 'EXISTING=value\n', 'utf8');

    assert.equal(configSet('backends.firecrawl.api_key', 'secret-value', { configPath, envPath }), 'FIRECRAWL_API_KEY');
    const env = await readFile(envPath, 'utf8');
    assert.match(env, /EXISTING=value/);
    assert.match(env, /FIRECRAWL_API_KEY=secret-value/);
    assert.doesNotMatch(await readFile(configPath, 'utf8'), /secret-value/);

    assert.equal(configSet('server.port', '8080', { configPath, envPath }), null);
    assert.equal(configSet('defaults.follow', 'false', { configPath, envPath }), null);
    const config = loadConfig({ configPath, envPath });
    assert.equal(config.server.port, 8080);
    assert.equal(config.defaults.follow, false);
    assert.throws(() => configSet('custom.api_key', 'must-not-be-written', { configPath, envPath }), /No known secret env var/);
  } finally {
    await removeTempDir(dir);
  }
});

test('loadConfig surfaces malformed YAML instead of silently using unsafe defaults', async () => {
  const dir = await makeTempDir();
  try {
    const configPath = join(dir, 'config.yaml');
    await writeFile(configPath, 'server: [unclosed\n', 'utf8');
    assert.throws(() => loadConfig({ configPath, envPath: join(dir, '.env') }));
  } finally {
    await removeTempDir(dir);
  }
});

test('an omitted engine matches fresh config unless Firecrawl is configured; explicit choices win', async () => {
  const dir = await makeTempDir();
  try {
    const paths = {
      configPath: join(dir, 'fresh', 'config.yaml'),
      envPath: join(dir, 'fresh', '.env'),
    };
    ensureConfig(paths);
    assert.equal(loadConfig(paths).defaults.engine, 'plain');

    const existing = { configPath: join(dir, 'existing.yaml'), envPath: join(dir, '.env') };
    for (const [yaml, engine] of [
      ['server:\n  host: 0.0.0.0\n  port: 3000\n', 'plain'],
      ['backends:\n  firecrawl:\n    api_key: test-key\n', 'firecrawl'],
      ['backends:\n  firecrawl:\n    base_url: http://localhost:3002\n', 'firecrawl'],
      ['backends:\n  firecrawl:\n    api_key: test-key\n    base_url: ""\n', 'plain'],
      ['defaults:\n  engine: firecrawl\n', 'firecrawl'],
      ['defaults:\n  engine: camofox\n', 'camofox'],
      ['defaults:\n  engine: plain\nbackends:\n  firecrawl:\n    api_key: test-key\n', 'plain'],
    ]) {
      await writeFile(existing.configPath, yaml, 'utf8');
      assert.equal(loadConfig(existing).defaults.engine, engine, yaml);
    }
  } finally {
    await removeTempDir(dir);
  }
});

test('loadConfig preserves explicit null engine priority and Firecrawl base URL', async () => {
  const dir = await makeTempDir();
  try {
    const configPath = join(dir, 'config.yaml');
    await writeFile(
      configPath,
      'backends:\n  firecrawl:\n    api_key: test-key\n    base_url: null\ndefaults:\n  engine: plain\n  engine_priority: null\n',
      'utf8',
    );
    const config = loadConfig({ configPath, envPath: join(dir, '.env') });
    assert.equal(config.defaults.engine_priority as unknown, null);
    assert.equal(config.backends.firecrawl.base_url as unknown, null);
  } finally {
    await removeTempDir(dir);
  }
});

test('loadConfig preserves explicit null engine for selected-fallback validation', async () => {
  const dir = await makeTempDir();
  try {
    const configPath = join(dir, 'config.yaml');
    await writeFile(configPath, 'defaults:\n  engine: null\n  engine_priority: []\n', 'utf8');
    const config = loadConfig({ configPath, envPath: join(dir, '.env') });
    assert.equal(config.defaults.engine as unknown, null);
    const resolved = resolveArticleEngines(config, {});
    assert.deepEqual(resolved.engines, []);
    assert.match(resolved.error ?? '', /defaults\.engine/);
  } finally {
    await removeTempDir(dir);
  }
});

test('firecrawl endpoint construction rejects unusable URLs and preserves path prefixes', () => {
  const fc = structuredClone(DEFAULT_CONFIG.backends.firecrawl);
  fc.api_key = 'test-key';
  fc.base_url = 'https://firecrawl.example/proxy';
  assert.equal(firecrawlConfigured(fc), true);
  assert.equal(firecrawlEndpoint(fc), 'https://firecrawl.example/proxy/v2/scrape');

  fc.base_url = 'https://firecrawl.example/proxy/?route=api';
  assert.equal(firecrawlConfigured(fc), false);
  assert.equal(firecrawlEndpoint(fc), null);

  fc.base_url = 'https://firecrawl.example/proxy#fragment';
  assert.equal(firecrawlConfigured(fc), false);
  assert.equal(firecrawlEndpoint(fc), null);

  fc.base_url = 'https://user:pass@firecrawl.example';
  assert.equal(firecrawlConfigured(fc), false);
  assert.equal(firecrawlEndpoint(fc), null);

  fc.api_key = '';
  fc.base_url = 'http://localhost:3002/prefix';
  assert.equal(firecrawlConfigured(fc), true);
  assert.equal(firecrawlEndpoint(fc), 'http://localhost:3002/prefix/v2/scrape');
  fc.base_url = 'https://api.firecrawl.dev';
  assert.equal(firecrawlConfigured(fc), false);
});

test('camofox base URL rule preserves path prefixes and rejects unusable forms', () => {
  const camo = structuredClone(DEFAULT_CONFIG.backends.camofox);
  camo.base_url = 'https://browser.example/proxy/';
  assert.equal(camofoxBaseUrl(camo.base_url), 'https://browser.example/proxy');
  assert.equal(camofoxConfigured(camo), true);

  for (const bad of [
    'https://browser.example/proxy?route=api',
    'https://browser.example/proxy#fragment',
    'https://user:pass@browser.example',
    '',
    'ftp://browser.example',
  ]) {
    camo.base_url = bad;
    assert.equal(camofoxBaseUrl(bad), null, bad);
    assert.equal(camofoxConfigured(camo), false, bad);
  }
});

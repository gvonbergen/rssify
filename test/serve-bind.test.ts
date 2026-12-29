import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadConfig, resolveServeBind } from '../src/config.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rssify-bind-'));
  const keys = ['RSSIFY_HOST', 'RSSIFY_PORT', 'RSSIFY_ENV_PATH'] as const;
  const saved = keys.map(key => process.env[key]);
  t.after(() => {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.RSSIFY_HOST;
  delete process.env.RSSIFY_PORT;
  const envPath = join(dir, 'custom.env');
  process.env.RSSIFY_ENV_PATH = envPath;
  return { envPath, configPath: join(dir, 'config.yaml') };
}

test('serve bind resolves each setting independently across all sources', t => {
  const { envPath, configPath } = fixture(t);
  assert.deepEqual(resolveServeBind(loadConfig({ configPath }).server, {}), { host: '127.0.0.1', port: 3000 });

  writeFileSync(configPath, 'server:\n  host: localhost\n  port: 4000\n');
  const { server } = loadConfig({ configPath });
  assert.deepEqual(resolveServeBind(server, {}), { host: 'localhost', port: 4000 });

  writeFileSync(envPath, 'RSSIFY_HOST=0.0.0.0\n');
  assert.deepEqual(resolveServeBind(server, {}), { host: '0.0.0.0', port: 4000 });
  writeFileSync(envPath, 'RSSIFY_HOST=0.0.0.0\nRSSIFY_PORT=5000\n');
  process.env.RSSIFY_HOST = '127.0.0.2';
  assert.deepEqual(resolveServeBind(server, {}), { host: '127.0.0.2', port: 5000 });
  process.env.RSSIFY_PORT = '6000';
  assert.deepEqual(resolveServeBind(server, { host: '::1' }), { host: '::1', port: 6000 });
  assert.deepEqual(resolveServeBind(server, { port: '65535' }), { host: '127.0.0.2', port: 65535 });
  assert.deepEqual(server, { host: 'localhost', port: 4000 });
});

test('serve bind rejects invalid selected values without falling back', t => {
  const { envPath, configPath } = fixture(t);
  const { server } = loadConfig({ configPath });
  writeFileSync(envPath, 'RSSIFY_PORT=\n');
  assert.throws(() => resolveServeBind(server, {}), /\.env RSSIFY_PORT.*1 to 65535/);
  process.env.RSSIFY_HOST = ' ';
  process.env.RSSIFY_PORT = '1';
  assert.throws(() => resolveServeBind(server, {}), /process environment RSSIFY_HOST.*hostname or IP/);
  for (const host of ['', 'http://localhost', 'localhost:3000']) {
    assert.throws(() => resolveServeBind(server, { host }), /--host.*hostname or IP/);
  }
  for (const port of ['', '0', '65536', '-1', '1.5', '1e3', 'bad']) {
    assert.throws(() => resolveServeBind(server, { host: 'localhost', port }), /--port.*1 to 65535/);
  }
  assert.deepEqual(resolveServeBind(server, { host: 'localhost' }), { host: 'localhost', port: 1 });
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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

test('serve bind preserves legacy flag and config semantics', t => {
  const { configPath } = fixture(t);
  writeFileSync(configPath, 'server:\n  host: ""\n  port: 0\n');
  const { server } = loadConfig({ configPath });
  assert.deepEqual(resolveServeBind(server, {}), { host: '', port: 0 });
  assert.deepEqual(resolveServeBind(server, { host: '', port: '0' }), { host: '', port: 0 });
});

test('serve bind rejects invalid environment overrides without falling back', t => {
  const { envPath, configPath } = fixture(t);
  const { server } = loadConfig({ configPath });
  writeFileSync(envPath, 'RSSIFY_PORT=\n');
  assert.throws(() => resolveServeBind(server, {}), /\.env RSSIFY_PORT.*1 to 65535/);
  writeFileSync(envPath, 'RSSIFY_PORT=0\n');
  assert.throws(() => resolveServeBind(server, {}), /\.env RSSIFY_PORT.*1 to 65535/);
  writeFileSync(envPath, 'RSSIFY_HOST=\n');
  assert.throws(() => resolveServeBind(server, {}), /\.env RSSIFY_HOST.*hostname or IP/);
  process.env.RSSIFY_HOST = ' ';
  process.env.RSSIFY_PORT = '1';
  assert.throws(() => resolveServeBind(server, {}), /process environment RSSIFY_HOST.*hostname or IP/);
  for (const host of ['', 'http://localhost', 'localhost:3000']) {
    process.env.RSSIFY_HOST = host;
    assert.throws(() => resolveServeBind(server, {}), /process environment RSSIFY_HOST.*hostname or IP/);
  }
  process.env.RSSIFY_HOST = 'localhost';
  for (const port of ['', '0', '65536', '-1', '1.5', '1e3', 'bad']) {
    process.env.RSSIFY_PORT = port;
    assert.throws(() => resolveServeBind(server, {}), /process environment RSSIFY_PORT.*1 to 65535/);
  }
  process.env.RSSIFY_PORT = '1';
  assert.deepEqual(resolveServeBind(server, {}), { host: 'localhost', port: 1 });
});

function freePorts(count: number): Promise<number[]> {
  return Promise.all(
    Array.from({ length: count }, () => new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error('test server has no port'));
          return;
        }
        const { port } = address;
        server.close(err => err ? reject(err) : resolve(port));
      });
    })),
  );
}

test('serve CLI binds to process environment host and port over conflicting config.yaml', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rssify-bind-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [yamlPort, envPort] = await freePorts(2);
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  writeFileSync(
    configPath,
    `server:\n  host: 192.0.2.1\n  port: ${yamlPort}\nstorage:\n  data_dir: ${JSON.stringify(join(dir, 'data'))}\n  db_path: ${JSON.stringify(join(dir, 'state.sqlite'))}\n`,
  );
  writeFileSync(envPath, '');

  const child = spawn(process.execPath, ['src/cli.ts', 'serve'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      RSSIFY_TEST: '1',
      LOG_LEVEL: 'info',
      RSSIFY_CONFIG_PATH: configPath,
      RSSIFY_ENV_PATH: envPath,
      RSSIFY_HOST: '127.0.0.1',
      RSSIFY_PORT: String(envPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let serving = false;
  let lineBuffer = '';
  const consume = (d: Buffer) => {
    const text = d.toString();
    output += text;
    lineBuffer += text;
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop() ?? '';
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as { msg?: string; host?: string; port?: number };
        if (entry.msg?.includes('rssify serving') && entry.host === '127.0.0.1' && entry.port === envPort) {
          serving = true;
        }
      } catch {
        // Not a structured log line.
      }
    }
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('close', resolve));
    }
  });

  const deadline = Date.now() + 15_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    if (serving) {
      try {
        const res = await fetch(`http://127.0.0.1:${envPort}/health`);
        if (res.ok && (await res.json() as { status?: string }).status === 'ok') {
          healthy = true;
          break;
        }
      } catch {
        // Server not answering yet.
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(healthy, true, `expected /health on port ${envPort}; output:\n${output}`);
});

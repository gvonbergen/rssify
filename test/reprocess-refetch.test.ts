import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { insertItem, insertSection, insertSite } from '../src/db.ts';
import { itemRow, makeTempDir, openTempDb, removeTempDir, sectionRow, siteRow } from './helpers.ts';

function runCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

test('reprocess --refetch isolates a Firecrawl target 404 and updates later rows without backfilling raw', async () => {
  const dir = await makeTempDir();
  const missingUrl = 'https://example.test/news/missing';
  const validUrl = 'https://example.test/news/valid';
  const missingContent = join(dir, 'missing.html');
  const validContent = join(dir, 'valid.html');
  await writeFile(missingContent, '<p>Old missing body</p>', 'utf8');
  await writeFile(validContent, '<p>Old valid body</p>', 'utf8');
  const bodies: Record<string, unknown>[] = [];
  const goodRawPage = '<!doctype html><html><head><title>Recovered valid headline</title></head><body>' +
    `<article><p>${'Recovered article body sentence. '.repeat(25)}</p></article></body></html>`;
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString()));
    req.on('end', () => {
      const payload = JSON.parse(text) as Record<string, unknown>;
      bodies.push(payload);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (payload['url'] === missingUrl) {
        res.end(JSON.stringify({
          data: {
            rawHtml: '<!doctype html><html><body><h1>Not found</h1></body></html>',
            metadata: { statusCode: 404 },
          },
        }));
      } else {
        res.end(JSON.stringify({
          data: { rawHtml: goodRawPage, metadata: { statusCode: 200 } },
        }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server has no port');
  try {
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(
      configPath,
      YAML.stringify({
        storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
        defaults: {
          engine: 'firecrawl',
          store_raw: false,
          scrape_delay: { lower_sec: 0, upper_sec: 0 },
        },
        backends: {
          firecrawl: {
            mode: 'cloud',
            base_url: `http://127.0.0.1:${address.port}`,
            api_key: 'test-key',
            request_timeout_ms: 5000,
          },
        },
      }),
      'utf8',
    );
    await writeFile(envPath, '', 'utf8');
    const { db } = openTempDb(dir);
    insertSite(db, siteRow('example'));
    insertSection(db, sectionRow('example', 'news'));
    const missingItem = itemRow('example', 'missing-hash', missingContent);
    missingItem.url = missingUrl;
    insertItem(db, missingItem);
    const validItem = itemRow('example', 'valid-hash', validContent);
    validItem.url = validUrl;
    insertItem(db, validItem);
    db.close();

    const res = await runCli(['src/cli.ts', 'reprocess', 'example', '--refetch'], {
      RSSIFY_CONFIG_PATH: configPath,
      RSSIFY_ENV_PATH: envPath,
      RSSIFY_TEST: '1',
    });
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.deepEqual(bodies, [
      { url: missingUrl, formats: ['rawHtml'], onlyMainContent: false },
      { url: validUrl, formats: ['rawHtml'], onlyMainContent: false },
    ]);
    assert.match(res.stdout, /FAIL .*missing/);
    assert.match(res.stdout, /updated \[content\] https:\/\/example\.test\/news\/valid/);
    assert.match(res.stdout, /done: changed=1 same=0 missing\/failed=1/);
    assert.match(await readFile(validContent, 'utf8'), /Recovered article body sentence/);
    assert.equal(await readFile(missingContent, 'utf8'), '<p>Old missing body</p>');

    const reopened = openTempDb(dir);
    try {
      const rows = reopened.db.prepare('SELECT url, raw_path FROM items WHERE site=? ORDER BY rowid').all('example') as Array<{ url: string; raw_path: string | null }>;
      assert.deepEqual(rows, [
        { url: missingUrl, raw_path: null },
        { url: validUrl, raw_path: null },
      ]);
    } finally {
      reopened.db.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await removeTempDir(dir);
  }
});

test('reprocess --refetch keeps provider failures nonzero', async () => {
  const cases = [
    { statusCode: 401, body: '{"error":"provider rejected request"}', requests: 1, expected: /firecrawl \/v2\/scrape -> 401/ },
    { statusCode: 429, body: '{"error":"provider rejected request"}', requests: 2, expected: /firecrawl \/v2\/scrape -> 429/ },
    {
      statusCode: 200,
      body: JSON.stringify({ data: { html: '<p>legacy html</p>', metadata: { statusCode: 200 } } }),
      requests: 1,
      expected: /firecrawl returned no HTML/,
    },
    {
      statusCode: 200,
      body: JSON.stringify({ data: { html: '<p>legacy html</p>', rawHtml: '\n  \t', metadata: { statusCode: 200 } } }),
      requests: 1,
      expected: /firecrawl returned no HTML/,
    },
  ];
  for (const testCase of cases) {
    const dir = await makeTempDir();
    const contentPath = join(dir, 'auth.html');
    await writeFile(contentPath, '<p>Old auth body</p>', 'utf8');
    let requests = 0;
    const server = createServer((req, res) => {
      requests++;
      req.resume();
      req.on('end', () => {
        res.writeHead(testCase.statusCode, {
          'content-type': 'application/json',
          'retry-after': '0',
        });
        res.end(testCase.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no port');
    try {
      const configPath = join(dir, 'config.yaml');
      const envPath = join(dir, '.env');
      await writeFile(
        configPath,
        YAML.stringify({
          storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
          defaults: {
            engine: 'firecrawl',
            store_raw: false,
            scrape_delay: { lower_sec: 0, upper_sec: 0 },
          },
          backends: {
            firecrawl: {
              mode: 'cloud',
              base_url: `http://127.0.0.1:${address.port}`,
              api_key: 'expired-key',
              request_timeout_ms: 5000,
            },
          },
        }),
        'utf8',
      );
      await writeFile(envPath, '', 'utf8');
      const { db } = openTempDb(dir);
      insertSite(db, siteRow('example'));
      insertSection(db, sectionRow('example', 'news'));
      const item = itemRow('example', 'auth-hash', contentPath);
      item.url = 'https://example.test/news/auth';
      insertItem(db, item);
      db.close();

      const res = await runCli(['src/cli.ts', 'reprocess', 'example', '--refetch'], {
        RSSIFY_CONFIG_PATH: configPath,
        RSSIFY_ENV_PATH: envPath,
        RSSIFY_TEST: '1',
      });
      assert.notEqual(res.status, 0, `${res.stderr} ${res.stdout}`);
      assert.match(res.stderr, /fatal:/);
      assert.match(res.stderr, testCase.expected);
      assert.doesNotMatch(res.stdout, /done:/);
      assert.equal(await readFile(contentPath, 'utf8'), '<p>Old auth body</p>');
      assert.equal(requests, testCase.requests);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      await removeTempDir(dir);
    }
  }
});

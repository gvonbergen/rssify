import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, readdir, writeFile } from 'node:fs/promises';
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

test('reprocess preserves stored content when the raw page only has a sibling body', async () => {
  const dir = await makeTempDir();
  try {
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    const rawPath = join(dir, 'bridge.raw.html');
    const contentPath = join(dir, 'bridge.html');
    const oldBody = '<p>Previously saved lead body</p>';
    await writeFile(envPath, '');
    await writeFile(rawPath, await readFile(join(import.meta.dirname, 'fixtures', 'primary-story.html')));
    await writeFile(contentPath, oldBody);
    const { db, config } = openTempDb(dir);
    await writeFile(configPath, YAML.stringify(config));
    insertSite(db, siteRow('example'));
    insertSection(db, sectionRow('example', 'news'));
    const item = itemRow('example', 'bridge', contentPath);
    item.url = 'https://example.test/news/bridge';
    item.raw_path = rawPath;
    insertItem(db, item);
    db.close();

    const res = await runCli(['src/cli.ts', 'reprocess', 'example'], {
      RSSIFY_CONFIG_PATH: configPath,
      RSSIFY_ENV_PATH: envPath,
      RSSIFY_TEST: '1',
    });
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.equal(await readFile(contentPath, 'utf8'), oldBody);
    const reopened = openTempDb(dir);
    try {
      const stored = reopened.db.prepare('SELECT content_hash FROM items WHERE hash=?').get('bridge');
      assert.ok(stored && typeof stored === 'object', 'expected item row');
      assert.deepEqual({ ...stored }, { content_hash: item.content_hash });
    } finally {
      reopened.db.close();
    }
  } finally {
    await removeTempDir(dir);
  }
});

test('reprocess --refetch keeps stored content when the refetched page has only a sibling body', async () => {
  const dir = await makeTempDir();
  const rawPage = await readFile(join(import.meta.dirname, 'fixtures', 'primary-story.html'), 'utf8');
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(rawPage);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server has no port');
  try {
    const url = `http://127.0.0.1:${address.port}/news/bridge`;
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    const contentPath = join(dir, 'bridge.html');
    const oldBody = '<p>Previously saved bridge body</p>';
    await writeFile(envPath, '');
    await writeFile(contentPath, oldBody);
    await writeFile(configPath, YAML.stringify({
      storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
      defaults: { engine: 'plain', engine_priority: [], store_raw: false, scrape_delay: { lower_sec: 0, upper_sec: 0 } },
    }));
    const { db } = openTempDb(dir);
    insertSite(db, siteRow('example'));
    insertSection(db, sectionRow('example', 'news'));
    const item = itemRow('example', 'bridge', contentPath);
    item.url = url;
    item.title = 'Council approves bridge repairs';
    insertItem(db, item);
    db.close();

    const res = await runCli(['src/cli.ts', 'reprocess', 'example', '--refetch'], {
      RSSIFY_CONFIG_PATH: configPath,
      RSSIFY_ENV_PATH: envPath,
      RSSIFY_TEST: '1',
    });
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.deepEqual(requests, ['/news/bridge']);
    assert.equal(await readFile(contentPath, 'utf8'), oldBody);
    const reopened = openTempDb(dir);
    try {
      const stored = reopened.db.prepare('SELECT title, content_hash FROM items WHERE site=? AND hash=?').get('example', 'bridge');
      assert.deepEqual({ ...(stored as object) }, { title: 'Council approves bridge repairs', content_hash: item.content_hash });
    } finally {
      reopened.db.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await removeTempDir(dir);
  }
});

test('reprocess preserves stored bridge content when saved raw only contains Orchard', async () => {
  const dir = await makeTempDir();
  try {
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    const rawPath = join(dir, 'bridge.raw.html');
    const contentPath = join(dir, 'bridge.html');
    const oldBody = '<p>Previously saved lead body</p>';
    const orchardOnly = `<!doctype html><html><head><title>Orchard begins pear harvest</title>
      <link rel="canonical" href="/news/orchard"><meta property="og:title" content="Orchard begins pear harvest">
      <script type="application/ld+json">{"@type":"NewsArticle","headline":"Orchard begins pear harvest","url":"/news/orchard"}</script>
      </head><body><article><h1>Orchard begins pear harvest</h1>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
      <p>The farm cooperative plans to sell the first shipment at Saturday's market, where visitors can taste three varieties and talk to the growers about pruning and storage.</p>
      </article></body></html>`;
    await writeFile(envPath, '');
    await writeFile(rawPath, orchardOnly);
    await writeFile(contentPath, oldBody);
    const { db, config } = openTempDb(dir);
    await writeFile(configPath, YAML.stringify(config));
    insertSite(db, siteRow('example'));
    insertSection(db, sectionRow('example', 'news'));
    const item = itemRow('example', 'bridge', contentPath);
    item.url = 'https://example.test/news/bridge';
    item.title = 'Council approves bridge repairs';
    item.raw_path = rawPath;
    insertItem(db, item);
    db.close();

    const res = await runCli(['src/cli.ts', 'reprocess', 'example'], {
      RSSIFY_CONFIG_PATH: configPath,
      RSSIFY_ENV_PATH: envPath,
      RSSIFY_TEST: '1',
    });
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.equal(await readFile(contentPath, 'utf8'), oldBody);
    const reopened = openTempDb(dir);
    try {
      const stored = reopened.db.prepare('SELECT title, content_hash FROM items WHERE site=? AND hash=?').get('example', 'bridge');
      assert.deepEqual({ ...(stored as object) }, { title: 'Council approves bridge repairs', content_hash: item.content_hash });
    } finally {
      reopened.db.close();
    }
  } finally {
    await removeTempDir(dir);
  }
});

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
            metadata: { statusCode: 404, url: payload['url'] },
          },
        }));
      } else {
        res.end(JSON.stringify({
          data: { rawHtml: goodRawPage, metadata: { statusCode: 200, url: payload['url'] } },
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

for (const engine of ['plain', 'firecrawl'] as const) {
  test(`reprocess --refetch keeps the existing ${engine} raw capture in sync`, async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    const contentPath = join(dir, 'article.html');
    const rawPath = join(dir, 'existing-capture.raw.html');
    const dateA = '2025-01-01T10:00:00Z';
    const dateB = '2025-01-02T10:00:00Z';
    const page = (version: string, date: string) =>
      `<!doctype html><html><head><title>Test headline</title>` +
      `<meta property="article:published_time" content="${date}"></head><body>` +
      `<article><p>${`Article version ${version} includes a substantive paragraph. `.repeat(20)}</p></article></body></html>`;
    const rawA = page('A', dateA);
    const rawB = page('B', dateB);
    let response = { status: 404, raw: rawB };
    let requests = 0;
    let articleUrl = '';
    const server = createServer((req, res) => {
      requests++;
      req.resume();
      req.on('end', () => {
        if (engine === 'firecrawl') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            data: {
              rawHtml: response.raw,
              metadata: { statusCode: response.status, url: articleUrl },
            },
          }));
        } else {
          res.writeHead(response.status, { 'content-type': 'text/html' });
          res.end(response.raw);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test server has no port');
      const baseUrl = `http://127.0.0.1:${address.port}`;
      articleUrl = `${baseUrl}/news/article`;
      await writeFile(configPath, YAML.stringify({
        storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
        defaults: { engine, store_raw: false, scrape_delay: { lower_sec: 0, upper_sec: 0 } },
        backends: { firecrawl: { mode: 'cloud', base_url: baseUrl, api_key: 'test-key' } },
      }));
      await writeFile(envPath, '');
      await writeFile(rawPath, rawA);
      const { db } = openTempDb(dir);
      try {
        insertSite(db, siteRow('example'));
        insertSection(db, sectionRow('example', 'news'));
        const item = itemRow('example', 'article-hash', contentPath);
        item.url = articleUrl;
        item.raw_path = rawPath;
        item.published_at = Date.parse(dateA);
        item.first_seen = Date.parse('2025-01-03T00:00:00Z');
        insertItem(db, item);
      } finally {
        db.close();
      }
      const reprocess = (...args: string[]) => runCli(['src/cli.ts', 'reprocess', 'example', ...args], {
        RSSIFY_CONFIG_PATH: configPath,
        RSSIFY_ENV_PATH: envPath,
        RSSIFY_TEST: '1',
      });
      const checkStored = async (raw: string, date: string, version: string) => {
        assert.equal(await readFile(rawPath, 'utf8'), raw);
        assert.match(await readFile(contentPath, 'utf8'), new RegExp(`Article version ${version} includes`));
        const reopened = openTempDb(dir);
        try {
          const row = reopened.db.prepare('SELECT raw_path, published_at FROM items').get() as
            { raw_path: string | null; published_at: number | null } | undefined;
          assert.equal(row?.raw_path, rawPath);
          assert.equal(row?.published_at, Date.parse(date));
        } finally {
          reopened.db.close();
        }
      };
      const runLocal = async () => {
        const before = requests;
        const res = await reprocess();
        assert.equal(res.status, 0, res.stderr);
        assert.equal(requests, before, 'local reprocess must not make an HTTP request');
        return res.stdout;
      };
      await runLocal();
      await checkStored(rawA, dateA, 'A');

      const failed = await reprocess('--refetch');
      assert.match(failed.stdout + failed.stderr, /404/);
      assert.match(await runLocal(), /changed=0 same=1 missing\/failed=0/);
      await checkStored(rawA, dateA, 'A');

      response = {
        status: 200,
        raw: `<!doctype html><html><head><meta property="article:published_time" content="${dateB}"></head><body></body></html>`,
      };
      const rejected = await reprocess('--refetch');
      assert.equal(rejected.status, 0, rejected.stderr);
      assert.match(rejected.stdout, /changed=0 same=0 missing\/failed=1/);
      await checkStored(rawA, dateA, 'A');

      response = { status: 200, raw: rawB };
      const updated = await reprocess('--refetch');
      assert.equal(updated.status, 0, updated.stderr);
      assert.match(updated.stdout, /changed=1 same=0 missing\/failed=0/);
      assert.match(await runLocal(), /changed=0 same=1 missing\/failed=0/);
      await checkStored(rawB, dateB, 'B');

      const contentBefore = await readFile(contentPath, 'utf8');
      const rawWithComment = rawB.replace('</html>', '<!-- raw-only refresh --></html>');
      response = { status: 200, raw: rawWithComment };
      const rawOnly = await reprocess('--refetch');
      assert.equal(rawOnly.status, 0, rawOnly.stderr);
      assert.match(rawOnly.stdout, /updated \[raw\] /);
      assert.match(rawOnly.stdout, /changed=1 same=0 missing\/failed=0/);
      assert.equal(await readFile(rawPath, 'utf8'), rawWithComment);
      assert.equal(await readFile(contentPath, 'utf8'), contentBefore);
      await checkStored(rawWithComment, dateB, 'B');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      await removeTempDir(dir);
    }
  });
}


test('reprocess --refetch restores existing captures when the item update is rejected', async () => {
  const dir = await makeTempDir();
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  const contentPath = join(dir, 'article.html');
  const rawPath = join(dir, 'article.raw.html');
  const dateA = '2025-01-01T10:00:00Z';
  const dateB = '2025-01-02T10:00:00Z';
  const oldContent = '<article><p>Old stored body</p></article>';
  const page = (version: string, date: string) =>
    `<!doctype html><html><head><title>Test headline</title>` +
    `<meta property="article:published_time" content="${date}"></head><body>` +
    `<article><p>${`Article version ${version} includes a substantive paragraph. `.repeat(20)}</p></article></body></html>`;
  const rawA = page('A', dateA);
  const rawB = page('B', dateB);
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(rawB);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no port');
    await writeFile(configPath, YAML.stringify({
      storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
      defaults: { engine: 'plain', store_raw: false, scrape_delay: { lower_sec: 0, upper_sec: 0 } },
    }));
    await writeFile(envPath, '');
    await writeFile(contentPath, oldContent);
    await writeFile(rawPath, rawA);
    const { db } = openTempDb(dir);
    try {
      insertSite(db, siteRow('example'));
      insertSection(db, sectionRow('example', 'news'));
      const item = itemRow('example', 'article-hash', contentPath);
      item.url = `http://127.0.0.1:${address.port}/news/article`;
      item.title = 'Test headline';
      item.published_at = Date.parse(dateA);
      item.first_seen = Date.parse('2025-01-03T00:00:00Z');
      item.content_hash = 'old-content-hash';
      item.raw_path = rawPath;
      insertItem(db, item);
      db.exec("CREATE TRIGGER reject_item_update BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'distinctive_update_trigger_rejection'); END");
    } finally {
      db.close();
    }
    const res = await runCli(['src/cli.ts', 'reprocess', 'example', '--refetch'], {
      RSSIFY_CONFIG_PATH: configPath,
      RSSIFY_ENV_PATH: envPath,
      RSSIFY_TEST: '1',
    });
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.match(res.stdout + res.stderr, /distinctive_update_trigger_rejection/);
    assert.match(res.stdout, /done: changed=0 same=0 missing\/failed=1/);
    assert.equal(await readFile(rawPath, 'utf8'), rawA);
    assert.equal(await readFile(contentPath, 'utf8'), oldContent);
    const reopened = openTempDb(dir);
    try {
      const row = reopened.db.prepare('SELECT title, published_at, content_hash, raw_path FROM items').get() as {
        title: string;
        published_at: number | null;
        content_hash: string | null;
        raw_path: string | null;
      };
      assert.deepEqual(row, {
        title: 'Test headline',
        published_at: Date.parse(dateA),
        content_hash: 'old-content-hash',
        raw_path: rawPath,
      });
    } finally {
      reopened.db.close();
    }
    const leftovers = await readdir(dir);
    for (const name of leftovers) {
      assert.doesNotMatch(name, /\.(?:tmp|bak)$/);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await removeTempDir(dir);
  }
});


function hasAclTools(): boolean {
  try {
    execFileSync('getfacl', ['--version'], { stdio: 'ignore' });
    execFileSync('setfacl', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test(
  'reprocess --refetch refuses an existing capture with an extended ACL',
  { skip: !hasAclTools() },
  async () => {
    const dir = await makeTempDir();
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    const contentPath = join(dir, 'article.html');
    const rawPath = join(dir, 'article.raw.html');
    const oldContent = '<article><p>Old stored body</p></article>';
    const rawA = '<!doctype html><html><head><title>Test headline</title></head><body>' +
      `<article><p>${'Article version A includes a substantive paragraph. '.repeat(20)}</p></article></body></html>`;
    const rawB = '<!doctype html><html><head><title>Test headline</title></head><body>' +
      `<article><p>${'Article version B includes a substantive paragraph. '.repeat(20)}</p></article></body></html>`;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(rawB);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test server has no port');
      await writeFile(configPath, YAML.stringify({
        storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
        defaults: { engine: 'plain', store_raw: false, scrape_delay: { lower_sec: 0, upper_sec: 0 } },
      }));
      await writeFile(envPath, '');
      await writeFile(contentPath, oldContent);
      await writeFile(rawPath, rawA);
      execFileSync('setfacl', ['-m', 'u:1:r--', rawPath]);
      const { db } = openTempDb(dir);
      try {
        insertSite(db, siteRow('example'));
        insertSection(db, sectionRow('example', 'news'));
        const item = itemRow('example', 'article-hash', contentPath);
        item.url = `http://127.0.0.1:${address.port}/news/article`;
        item.title = 'Test headline';
        item.first_seen = Date.parse('2025-01-03T00:00:00Z');
        item.content_hash = 'old-content-hash';
        item.raw_path = rawPath;
        insertItem(db, item);
      } finally {
        db.close();
      }
      const res = await runCli(['src/cli.ts', 'reprocess', 'example', '--refetch'], {
        RSSIFY_CONFIG_PATH: configPath,
        RSSIFY_ENV_PATH: envPath,
        RSSIFY_TEST: '1',
      });
      assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
      assert.match(res.stdout, /extended ACL/);
      assert.match(res.stdout, /done: changed=0 same=0 missing\/failed=1/);
      assert.equal(await readFile(rawPath, 'utf8'), rawA);
      assert.equal(await readFile(contentPath, 'utf8'), oldContent);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      await removeTempDir(dir);
    }
  },
);

test('reprocess --refetch rejects an existing capture whose raw canonical conflicts despite scoped display metadata', async () => {
  const dir = await makeTempDir();
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  const contentPath = join(dir, 'bridge.html');
  const rawPath = join(dir, 'bridge.raw.html');
  const oldRaw = '<!doctype html><html><head><title>Old bridge capture</title></head><body><article><p>Old saved capture.</p></article></body></html>';
  const oldContent = '<p>Old stored bridge body.</p>';
  const bridgeBody = 'Engineers found corrosion under the eastern deck during the spring inspection. The repairs will replace damaged supports while leaving one lane open for local traffic.\n\nThe council budgeted for a temporary pedestrian crossing and has asked the contractor to finish work before the start of the school term.';
  const fetchedPage = `<!doctype html><html><head><title>Council approves bridge repairs</title>
    <link rel="canonical" href="/news/orchard">
    <meta property="og:title" content="Council approves bridge repairs">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"Council approves bridge repairs","url":"/bridge"}</script>
  </head><body>
    <article><h1>Council approves bridge repairs</h1><p>${bridgeBody.replace('\n\n', '</p><p>')}</p></article>
    <article><h2>Orchard begins pear harvest</h2>
      <p>Orchard crews began the pear harvest on Monday, taking advantage of cooler mornings to fill the first bins before the midday sun warmed the western slope.</p>
      <p>Growers said the late spring rains left the fruit smaller than expected, but a dry August helped preserve its flavor and made the picking schedule more predictable.</p>
    </article>
  </body></html>`;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(fetchedPage);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server has no port');
  try {
    const url = `http://127.0.0.1:${address.port}/bridge`;
    await writeFile(configPath, YAML.stringify({
      storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
      defaults: { engine: 'plain', engine_priority: [], store_raw: false, scrape_delay: { lower_sec: 0, upper_sec: 0 } },
    }));
    await writeFile(envPath, '');
    await writeFile(rawPath, oldRaw);
    await writeFile(contentPath, oldContent);
    const { db } = openTempDb(dir);
    insertSite(db, siteRow('example'));
    insertSection(db, sectionRow('example', 'news'));
    const item = itemRow('example', 'bridge', contentPath);
    item.url = url;
    item.title = 'Council approves bridge repairs';
    item.raw_path = rawPath;
    insertItem(db, item);
    db.close();

    const res = await runCli(['src/cli.ts', 'reprocess', 'example', '--refetch'], {
      RSSIFY_CONFIG_PATH: configPath,
      RSSIFY_ENV_PATH: envPath,
      RSSIFY_TEST: '1',
    });
    assert.equal(res.status, 0, `${res.stderr} ${res.stdout}`);
    assert.match(res.stdout, /changed=0 same=0 missing\/failed=1/);
    assert.equal(await readFile(rawPath, 'utf8'), oldRaw);
    assert.equal(await readFile(contentPath, 'utf8'), oldContent);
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

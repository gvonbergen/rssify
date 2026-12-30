import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { addItemSection, deleteItem, getItem, insertItem, insertSection, insertSite, recentItems, runsForSite } from '../src/db.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import { makeContext, persistArticle, runSiteScrape } from '../src/scraper.ts';
import type { Backends } from '../src/contract.ts';
import { siteLogger } from '../src/logger.ts';
import { createApp } from '../src/server.ts';
import { sha1 } from '../src/util.ts';
import { itemRow, makeTempDir, openTempDb, removeTempDir, sectionRow, seedSite, siteRow } from './helpers.ts';

const atomDate = '2026-12-29T10:00:00Z';
const scrapeTime = '2026-12-29T12:00:00Z';
const pageDate = '2026-12-20T10:00:00Z';
const page = `<html><head><title>Publisher headline</title><meta property="article:published_time" content="${pageDate}"></head>
<body><article><p>${'Recovered article body sentence. '.repeat(25)}</p></article></body></html>`;

for (const mode of ['success', '403', 'blocked', 'generic'] as const) {
  test(mode === 'generic' ? 'reprocess can replace an ordinary listing hint with the refetched page date'
    : `Google Alerts preserves its Atom date through ${mode} acquisition and reprocess`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    t.mock.timers.setTime(Date.parse(scrapeTime));
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
    let refetches = 0;
    const server = createServer((_req, res) => {
      refetches++;
      res.end(page.replaceAll('Recovered article', 'Refetched article'));
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const url = `http://127.0.0.1:${address.port}/article`;
      const api = 'https://firecrawl.example.test';
      config.backends.firecrawl = { ...config.backends.firecrawl, mode: 'cloud', base_url: api, api_key: 'test-key' };
      seedSite(db, 'example', 'latest');
      let plainRequests = 0;
      let retryRequests = 0;
      t.mock.method(globalThis, 'fetch', async (input: string) => {
        if (input === 'https://example.test/latest') {
          return new Response(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${url}"/><published>${atomDate}</published></entry></feed>`);
        }
        if (input === url) {
          plainRequests++;
          if (mode === '403') return new Response(null, { status: 403 });
          // No page date: the generic parser initially uses the exact Atom hint.
          if (mode === 'blocked') return new Response(`<html><body><script src="/cdn-cgi/challenge-platform/test.js">${' '.repeat(200)}</script></body></html>`);
          return new Response(page);
        }
        if (input === `${api}/v2/scrape`) {
          retryRequests++;
          return Response.json({ data: { rawHtml: page, metadata: { statusCode: 200 } } });
        }
        throw new Error(`unexpected fetch: ${input}`);
      });
      if (mode === 'generic') {
        const ctx = makeContext(db, 'example', config, 'latest', 'plain');
        const backends = { plain: { async fetch() { return page.replace(pageDate, ''); } } } as unknown as Backends;
        const candidate = { url, hintDate: atomDate };
        const article = await createGenericScraper('example').parse(ctx, backends, candidate);
        assert.equal(article.publishedAtDerived, true);
        const result = await persistArticle(db, config, 'example', 'latest', candidate, article, backends, siteLogger('example'));
        assert.equal(result.inserted, 1);
      } else {
        const result = await runSiteScrape(db, config, 'example');
        assert.equal(result?.newItems, 1);
        assert.equal(plainRequests, 1);
        assert.equal(retryRequests, mode === 'success' ? 0 : 1);
      }
      const current = () => recentItems(db, 'example', null, 10)[0];
      const assertDate = async (expected: string) => {
        assert.equal(current().published_at, Date.parse(expected));
        const rss = await (await createApp(db, config).request('http://internal.test/example')).text();
        const pubDates = [...rss.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)].map((m) => Date.parse(m[1]));
        assert.deepEqual(pubDates, [Date.parse(expected)], rss);
      };
      assert.equal(current().first_seen, Date.parse(scrapeTime));
      assert.match(await readFile(current().content_path, 'utf8'), /Recovered article body sentence/);
      assert.ok(current().raw_path);
      await assertDate(atomDate);

      const configPath = join(dir, 'config.yaml');
      const envPath = join(dir, '.env');
      await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
      await writeFile(envPath, '');
      const reprocess = async (...args: string[]) => promisify(execFile)(process.execPath, ['src/cli.ts', 'reprocess', 'example', ...args], {
        env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
      });
      await writeFile(current().content_path, '<p>Stale article content</p>');
      // Reprocess only writes when the content hash changes, so simulate a
      // prior cleaning pass as well as its stored file.
      db.prepare('UPDATE items SET content_hash=NULL WHERE site=?').run('example');
      await reprocess();
      await assertDate(atomDate);
      assert.match(await readFile(current().content_path, 'utf8'), /Recovered article body sentence/);
      await reprocess('--refetch');
      await assertDate(mode === 'generic' ? pageDate : atomDate);
      assert.equal(refetches, 1);
      assert.match(await readFile(current().content_path, 'utf8'), /Refetched article body sentence/);
    } finally {
      server.close();
      db.close();
      await removeTempDir(dir);
    }
  });
}

test('gnews repair-dates updates a matching legacy row without granting provenance', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const articlePath = join(dir, 'article.html');
  let feedUrl = '';
  let articleUrl = '';
  const server = createServer((req, res) => {
    if (req.url === '/feed') {
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${articleUrl}"/><published>${atomDate}</published></entry></feed>`);
      return;
    }
    res.end(page);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    feedUrl = `${base}/feed`;
    articleUrl = `${base}/article`;
    await writeFile(articlePath, '<p>Stale article content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts'), index_url: feedUrl });
    insertItem(db, {
      ...itemRow('googlenews', 'legacy', articlePath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: Date.parse(atomDate),
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
      content_hash: null,
    });
    addItemSection(db, 'googlenews', 'alerts', 'legacy');

    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    const cli = async (...args: string[]) => promisify(execFile)(process.execPath, ['src/cli.ts', ...args], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
    });
    await cli('gnews', 'repair-dates');
    assert.equal(getItem(db, 'googlenews', 'legacy')?.published_at, Date.parse(atomDate));
    assert.equal(getItem(db, 'googlenews', 'legacy')?.published_at_explicit, 0);

    await cli('reprocess', 'googlenews', '--refetch');
    const row = getItem(db, 'googlenews', 'legacy');
    assert.equal(row?.published_at, Date.parse(pageDate));
    assert.equal(row?.published_at_explicit, 0);
    assert.match(await readFile(articlePath, 'utf8'), /Recovered article body sentence/);
  } finally {
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

test('future Atom override falls back to the publisher date and healing clears provenance', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(Date.parse(scrapeTime));
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const futureAtom = '2027-01-02T10:00:00Z';
  const url = 'https://example.test/future';
  try {
    seedSite(db, 'example', 'latest');
    const backends = { plain: { async fetch() { return page; } } } as unknown as Backends;
    const candidate = { url, hintDate: futureAtom, publishedAtOverride: futureAtom };
    const article = {
      url,
      title: 'Future alert',
      html: page,
      publishedAt: pageDate,
      publishedAtDerived: true,
    };
    const result = await persistArticle(db, config, 'example', 'latest', candidate, article, backends, siteLogger('example'));
    assert.equal(result.inserted, 1);
    const stored = recentItems(db, 'example', null, 10)[0];
    assert.equal(stored.published_at, Date.parse(pageDate));
    assert.equal(stored.published_at_explicit, 0);

    db.prepare('UPDATE items SET published_at=?, published_at_explicit=1 WHERE site=? AND hash=?')
      .run(Date.parse(futureAtom), 'example', stored.hash);
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    await promisify(execFile)(process.execPath, ['src/cli.ts', 'reprocess', 'example'], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
    });
    const healed = getItem(db, 'example', stored.hash);
    assert.equal(healed?.published_at, Date.parse(scrapeTime));
    assert.equal(healed?.published_at_explicit, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('title-only repair matches never grant or overwrite Atom provenance', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const articlePath = join(dir, 'title.html');
  const verifiedPath = join(dir, 'verified.html');
  let feedUrl = '';
  const server = createServer((_req, res) => {
    res.end(`<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><title>Unverified title match</title><link href="https://example.test/new-unverified"/><published>${atomDate}</published></entry>
      <entry><title>Verified title match</title><link href="https://example.test/new-verified"/><published>2026-12-28T10:00:00Z</published></entry>
    </feed>`);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    feedUrl = `http://127.0.0.1:${address.port}/feed`;
    await writeFile(articlePath, '<p>Unverified content</p>');
    await writeFile(verifiedPath, '<p>Verified content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts'), index_url: feedUrl });
    insertItem(db, {
      ...itemRow('googlenews', 'unverified', articlePath),
      url: 'https://example.test/old-unverified',
      title: 'Unverified title match',
      published_at: Date.parse(pageDate),
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
    });
    addItemSection(db, 'googlenews', 'alerts', 'unverified');
    const verifiedDate = Date.parse('2026-12-29T10:00:00Z');
    insertItem(db, {
      ...itemRow('googlenews', 'verified', verifiedPath),
      url: 'https://example.test/old-verified',
      title: 'Verified title match',
      published_at: verifiedDate,
      published_at_explicit: 1,
      first_seen: Date.parse(scrapeTime),
    });
    addItemSection(db, 'googlenews', 'alerts', 'verified');

    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
    });
    const unverified = getItem(db, 'googlenews', 'unverified');
    assert.equal(unverified?.published_at, Date.parse(atomDate));
    assert.equal(unverified?.published_at_explicit, 0);
    const verified = getItem(db, 'googlenews', 'verified');
    assert.equal(verified?.published_at, verifiedDate);
    assert.equal(verified?.published_at_explicit, 1);
  } finally {
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

test('reprocess keeps a verified ingest committed while a refetch is pending', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(Date.parse(scrapeTime));
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const articlePath = join(dir, 'article.html');
  const initialDate = '2026-12-25T10:00:00Z';
  let articleRequests = 0;
  let articleRequested!: () => void;
  const requested = new Promise<void>((resolve) => { articleRequested = resolve; });
  let releaseArticle!: () => void;
  const release = new Promise<void>((resolve) => { releaseArticle = resolve; });
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      releaseArticle();
    }
  };
  let reprocess: Promise<unknown> | undefined;
  let articleUrl = '';
  let feedUrl = '';
  const server = createServer(async (req, res) => {
    if (req.url === '/feed') {
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${articleUrl}"/><published>${atomDate}</published></entry></feed>`);
      return;
    }
    articleRequests++;
    if (articleRequests === 1) {
      articleRequested();
      await release;
    }
    res.end(page);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    articleUrl = `${base}/article`;
    feedUrl = `${base}/feed`;
    const articleHash = sha1(articleUrl);
    await writeFile(articlePath, '<p>Stale article content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts'), index_url: feedUrl });
    insertItem(db, {
      ...itemRow('googlenews', articleHash, articlePath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: Date.parse(initialDate),
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
      content_hash: null,
    });
    addItemSection(db, 'googlenews', 'alerts', articleHash);
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    const env = { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' };
    const run = promisify(execFile)(process.execPath, ['src/cli.ts', 'reprocess', 'googlenews', '--refetch'], { env });
    reprocess = run;
    const exited = run.then(
      () => ({ kind: 'exited' as const, error: undefined as unknown }),
      (error: unknown) => ({ kind: 'exited' as const, error }),
    );
    const first = await Promise.race([
      requested.then(() => ({ kind: 'requested' as const })),
      exited,
    ]);
    if (first.kind === 'exited') {
      if (first.error) throw first.error;
      assert.fail('reprocess exited before requesting the article');
    }
    deleteItem(db, 'googlenews', articleHash);
    const ingest = await runSiteScrape(db, config, 'googlenews');
    assert.equal(ingest?.newItems, 1);
    const ingested = getItem(db, 'googlenews', articleHash);
    assert.equal(ingested?.published_at, Date.parse(atomDate));
    assert.equal(ingested?.published_at_explicit, 1);
    releaseOnce();
    const completed = await run;
    assert.match(completed.stdout, /FAIL stale item/);
    assert.match(completed.stdout, /done: changed=\d+ same=\d+ missing\/failed=1/);
    const row = getItem(db, 'googlenews', articleHash);
    assert.equal(row?.published_at, Date.parse(atomDate));
    assert.equal(row?.published_at_explicit, 1);
    assert.match(await readFile(row!.content_path, 'utf8'), /Recovered article body sentence/);
  } finally {
    releaseOnce();
    if (reprocess) await reprocess.catch(() => {});
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

test('reprocess keeps an unverified replacement date when a refetch is pending', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const originalPath = join(dir, 'original.html');
  const replacementPath = join(dir, 'replacement.html');
  let articleRequested!: () => void;
  const requested = new Promise<void>((resolve) => { articleRequested = resolve; });
  let releaseArticle!: () => void;
  const release = new Promise<void>((resolve) => { releaseArticle = resolve; });
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      releaseArticle();
    }
  };
  let reprocess: Promise<unknown> | undefined;
  let articleUrl = '';
  const server = createServer(async (_req, res) => {
    articleRequested();
    await release;
    res.end(page);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    articleUrl = `${base}/article`;
    const articleHash = sha1(articleUrl);
    await writeFile(originalPath, '<p>Original content</p>');
    await writeFile(replacementPath, '<p>Replacement content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertItem(db, {
      ...itemRow('googlenews', articleHash, originalPath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: Date.parse(pageDate),
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
      content_hash: null,
    });
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    const env = { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' };
    const run = promisify(execFile)(process.execPath, ['src/cli.ts', 'reprocess', 'googlenews', '--refetch'], { env });
    reprocess = run;
    const exited = run.then(
      () => ({ kind: 'exited' as const, error: undefined as unknown }),
      (error: unknown) => ({ kind: 'exited' as const, error }),
    );
    const first = await Promise.race([
      requested.then(() => ({ kind: 'requested' as const })),
      exited,
    ]);
    if (first.kind === 'exited') {
      if (first.error) throw first.error;
      assert.fail('reprocess exited before requesting the article');
    }
    deleteItem(db, 'googlenews', articleHash);
    const replacementDate = Date.parse('2026-12-22T10:00:00Z');
    insertItem(db, {
      ...itemRow('googlenews', articleHash, replacementPath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: replacementDate,
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
      content_hash: null,
    });
    releaseOnce();
    const completed = await run;
    assert.match(completed.stdout, /FAIL stale item/);
    assert.match(completed.stdout, /done: changed=\d+ same=\d+ missing\/failed=1/);
    const row = getItem(db, 'googlenews', articleHash);
    assert.equal(row?.published_at, replacementDate);
    assert.equal(row?.published_at_explicit, 0);
  } finally {
    releaseOnce();
    if (reprocess) await reprocess.catch(() => {});
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

const futureAtomDate = '2027-01-02T10:00:00Z';
const articleBody = `<p>${'Recovered article body sentence. '.repeat(25)}</p>`;
const pageWithPublisherDate = (date?: string) =>
  `<html><head><title>Publisher headline</title>${date ? `<meta property="article:published_time" content="${date}">` : ''}</head>
<body><article>${articleBody}</article></body></html>`;
const rejectedAtomCases = [
  { label: 'no publisher date', html: pageWithPublisherDate(), expected: scrapeTime },
  { label: 'Jan 1 publisher date', html: pageWithPublisherDate('2027-01-01T10:00:00Z'), expected: scrapeTime },
  { label: 'Jan 4 publisher date', html: pageWithPublisherDate('2027-01-04T10:00:00Z'), expected: scrapeTime },
  { label: 'eligible publisher date', html: pageWithPublisherDate(pageDate), expected: pageDate },
];

for (const mode of ['success', '403', 'blocked'] as const) {
  for (const testCase of rejectedAtomCases) {
    test(`rejected future Atom date uses Alerts fallback through ${mode} (${testCase.label})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'] });
      t.mock.timers.setTime(Date.parse(scrapeTime));
      const dir = await makeTempDir();
      const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
      const url = 'https://example.test/future-article';
      const api = 'https://firecrawl.example.test';
      config.backends.firecrawl = { ...config.backends.firecrawl, mode: 'cloud', base_url: api, api_key: 'test-key' };
      try {
        seedSite(db, 'example', 'latest');
        t.mock.method(globalThis, 'fetch', async (input: string) => {
          if (input === 'https://example.test/latest') {
            return new Response(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${url}"/><published>${futureAtomDate}</published></entry></feed>`);
          }
          if (input === url) {
            if (mode === '403') return new Response(null, { status: 403 });
            if (mode === 'blocked') return new Response(`<html><body><script src="/cdn-cgi/challenge-platform/test.js">${' '.repeat(200)}</script></body></html>`);
            return new Response(testCase.html);
          }
          if (input === `${api}/v2/scrape`) {
            return Response.json({ data: { rawHtml: testCase.html, metadata: { statusCode: 200 } } });
          }
          throw new Error(`unexpected fetch: ${input}`);
        });
        const result = await runSiteScrape(db, config, 'example');
        assert.equal(result?.newItems, 1);
        const stored = recentItems(db, 'example', null, 10)[0];
        assert.equal(stored.published_at, Date.parse(testCase.expected));
        assert.equal(stored.published_at_explicit, 0);
        const run = runsForSite(db, 'example', 1)[0];
        const quality = JSON.parse(String(run.quality_json)) as { parsed: number; dateGood: number };
        assert.equal(quality.parsed, 1);
        assert.equal(quality.dateGood, testCase.expected === scrapeTime ? 0 : 1);
      } finally {
        db.close();
        await removeTempDir(dir);
      }
    });
  }
}

test('exact-URL repair keeps an already eligible verified date across topics', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const articlePath = join(dir, 'article.html');
  const articleUrl = 'https://example.test/shared-article';
  const verifiedDate = Date.parse('2026-12-29T10:00:00Z');
  const replacementDate = '2026-12-30T10:00:00Z';
  const server = createServer((_req, res) => {
    res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${articleUrl}"/><published>${replacementDate}</published></entry></feed>`);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    await writeFile(articlePath, '<p>Verified content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-a'), index_url: `${base}/feed-a` });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-b'), index_url: `${base}/feed-b` });
    insertItem(db, {
      ...itemRow('googlenews', 'shared', articlePath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: verifiedDate,
      published_at_explicit: 1,
      first_seen: Date.parse(scrapeTime),
    });
    addItemSection(db, 'googlenews', 'alerts-a', 'shared');
    addItemSection(db, 'googlenews', 'alerts-b', 'shared');

    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
    });
    const row = getItem(db, 'googlenews', 'shared');
    assert.equal(row?.published_at, verifiedDate);
    assert.equal(row?.published_at_explicit, 1);
  } finally {
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

const exactConflictEntries = [
  { href: 'https://example.test/conflicting-article', published: '2026-12-30T10:00:00Z' },
  { href: 'https://example.test/conflicting-article', published: '2026-12-28T10:00:00Z' },
];

for (const orderedEntries of [exactConflictEntries, [...exactConflictEntries].reverse()]) {
  test(`conflicting eligible exact Atom dates in one topic leave a legacy row unverified (${orderedEntries[0].published} first)`, async () => {
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
    const articlePath = join(dir, 'article.html');
    const articleUrl = 'https://example.test/conflicting-article';
    const initialDate = Date.parse('2026-12-27T10:00:00Z');
    const server = createServer((_req, res) => {
      const entries = orderedEntries
        .map((entry) => `<entry><title>Alert headline</title><link href="${entry.href}"/><published>${entry.published}</published></entry>`)
        .join('');
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`);
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      await writeFile(articlePath, '<p>Legacy content</p>');
      insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
      insertSection(db, { ...sectionRow('googlenews', 'alerts'), index_url: `${base}/feed`, created_at: 1_700_000_000_001 });
      insertItem(db, {
        ...itemRow('googlenews', 'legacy-conflict', articlePath),
        url: articleUrl,
        title: 'Alert headline',
        published_at: initialDate,
        published_at_explicit: 0,
        first_seen: Date.parse(scrapeTime),
      });
      addItemSection(db, 'googlenews', 'alerts', 'legacy-conflict');
      const configPath = join(dir, 'config.yaml');
      const envPath = join(dir, '.env');
      await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
      await writeFile(envPath, '');
      await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], {
        env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
      });
      const row = getItem(db, 'googlenews', 'legacy-conflict');
      assert.equal(row?.published_at, initialDate);
      assert.equal(row?.published_at_explicit, 0);
    } finally {
      server.close();
      db.close();
      await removeTempDir(dir);
    }
  });
}

const mixedConflictEntries = [
  { href: 'https://example.test/mixed-article', published: '2026-12-30T10:00:00Z' },
  { href: 'https://example.test/mixed-variant', published: '2026-12-28T10:00:00Z' },
];

for (const orderedEntries of [mixedConflictEntries, [...mixedConflictEntries].reverse()]) {
  test(`mixed exact and title-only conflicts in one topic leave a legacy row unverified (${orderedEntries[0].published} first)`, async () => {
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
    const articlePath = join(dir, 'article.html');
    const articleUrl = 'https://example.test/mixed-article';
    const initialDate = Date.parse('2026-12-27T10:00:00Z');
    const server = createServer((_req, res) => {
      const entries = orderedEntries
        .map((entry) => `<entry><title>Daily Market Update</title><link href="${entry.href}"/><published>${entry.published}</published></entry>`)
        .join('');
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`);
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      await writeFile(articlePath, '<p>Mixed legacy content</p>');
      insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
      insertSection(db, { ...sectionRow('googlenews', 'alerts'), index_url: `${base}/feed`, created_at: 1_700_000_000_001 });
      insertItem(db, {
        ...itemRow('googlenews', 'legacy-mixed', articlePath),
        url: articleUrl,
        title: 'Daily Market Update',
        published_at: initialDate,
        published_at_explicit: 0,
        first_seen: Date.parse(scrapeTime),
      });
      addItemSection(db, 'googlenews', 'alerts', 'legacy-mixed');
      const configPath = join(dir, 'config.yaml');
      const envPath = join(dir, '.env');
      await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
      await writeFile(envPath, '');
      await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], {
        env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
      });
      const row = getItem(db, 'googlenews', 'legacy-mixed');
      assert.equal(row?.published_at, initialDate);
      assert.equal(row?.published_at_explicit, 0);
    } finally {
      server.close();
      db.close();
      await removeTempDir(dir);
    }
  });
}

test('repair leaves a unique title match untouched when a duplicate title appears during another topic fetch', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const row1Path = join(dir, 'row1.html');
  const row2Path = join(dir, 'row2.html');
  await writeFile(row1Path, '<p>Legacy content</p>');
  await writeFile(row2Path, '<p>Duplicate title content</p>');
  const title = 'Daily Market Update';
  const legacyUrl = 'https://example.test/legacy';
  const variantUrl = 'https://example.test/variant';
  const initialDate = Date.parse('2026-12-27T10:00:00Z');
  const feedDate = '2026-12-28T10:00:00Z';
  let feedBRequested!: () => void;
  const requested = new Promise<void>((resolve) => { feedBRequested = resolve; });
  let releaseFeedB!: () => void;
  const release = new Promise<void>((resolve) => { releaseFeedB = resolve; });
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      releaseFeedB();
    }
  };
  let repair: Promise<unknown> | undefined;
  const server = createServer(async (req, res) => {
    if (req.url === '/feed-a') {
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>${title}</title><link href="${variantUrl}"/><published>${feedDate}</published></entry></feed>`);
      return;
    }
    if (req.url === '/feed-b') {
      feedBRequested();
      await release;
      res.end('<feed xmlns="http://www.w3.org/2005/Atom"></feed>');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-a'), index_url: `${base}/feed-a`, created_at: 1_700_000_000_001 });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-b'), index_url: `${base}/feed-b`, created_at: 1_700_000_000_002 });
    insertItem(db, {
      ...itemRow('googlenews', 'legacy', row1Path),
      url: legacyUrl,
      title,
      published_at: initialDate,
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
      content_hash: null,
    });
    addItemSection(db, 'googlenews', 'alerts-a', 'legacy');
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    const env = { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' };
    const run = (repair = promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], { env }));
    const exited = run.then(
      () => ({ kind: 'exited' as const, error: undefined as unknown }),
      (error: unknown) => ({ kind: 'exited' as const, error }),
    );
    const first = await Promise.race([
      requested.then(() => ({ kind: 'requested' as const })),
      exited,
    ]);
    if (first.kind === 'exited') {
      if (first.error) throw first.error;
      assert.fail('repair exited before requesting the second feed');
    }
    insertItem(db, {
      ...itemRow('googlenews', 'duplicate-title', row2Path),
      url: 'https://example.test/other',
      title,
      published_at: initialDate,
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
      content_hash: null,
    });
    addItemSection(db, 'googlenews', 'alerts-b', 'duplicate-title');
    releaseOnce();
    await run;
    const row = getItem(db, 'googlenews', 'legacy');
    assert.equal(row?.published_at, initialDate);
    assert.equal(row?.published_at_explicit, 0);
  } finally {
    releaseOnce();
    if (repair) await repair.catch(() => {});
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

const incompleteEvidenceCases = [
  {
    label: 'non-Atom topic response',
    secondFeed: '<html><body>Sign in to continue</body></html>',
    expectedDate: Date.parse('2026-12-28T10:00:00Z'),
    expectedExplicit: 0,
    expectedSkipped: 1,
  },
  {
    label: 'HTTP 503 topic response',
    secondFeed: 'Service unavailable',
    secondStatus: 503,
    expectedDate: Date.parse('2026-12-28T10:00:00Z'),
    expectedExplicit: 0,
    expectedSkipped: 1,
  },
  {
    label: 'truncated Atom topic response',
    secondFeed: '<feed xmlns="http://www.w3.org/2005/Atom">',
    expectedDate: Date.parse('2026-12-28T10:00:00Z'),
    expectedExplicit: 0,
    expectedSkipped: 1,
  },
  {
    label: 'truncated Atom topic response after child',
    secondFeed: '<feed xmlns="http://www.w3.org/2005/Atom"><entry><link href="https://example.test/article"/>',
    expectedDate: Date.parse('2026-12-28T10:00:00Z'),
    expectedExplicit: 0,
    expectedSkipped: 1,
  },
  {
    label: 'valid empty Atom feed',
    secondFeed: '<feed xmlns="http://www.w3.org/2005/Atom"></feed>',
    expectedDate: Date.parse('2026-12-28T10:00:00Z'),
    expectedExplicit: 0,
    expectedSkipped: 0,
  },
  {
    label: 'self-closing empty Atom feed',
    secondFeed: '<feed xmlns="http://www.w3.org/2005/Atom"/>',
    expectedDate: Date.parse('2026-12-28T10:00:00Z'),
    expectedExplicit: 0,
    expectedSkipped: 0,
  },
  {
    label: 'empty Atom feed followed by comment',
    secondFeed: '<feed xmlns="http://www.w3.org/2005/Atom"></feed><!-- cached -->',
    expectedDate: Date.parse('2026-12-28T10:00:00Z'),
    expectedExplicit: 0,
    expectedSkipped: 0,
  },
];

for (const testCase of incompleteEvidenceCases) {
  test(`repair keeps complete topic evidence alongside ${testCase.label}`, async () => {
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
    const articlePath = join(dir, 'article.html');
    const articleUrl = 'https://example.test/evidence-article';
    const initialDate = Date.parse('2026-12-27T10:00:00Z');
    const feedDate = '2026-12-28T10:00:00Z';
    const server = createServer((req, res) => {
      if (req.url === '/feed-a') {
        res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${articleUrl}"/><published>${feedDate}</published></entry></feed>`);
        return;
      }
      res.statusCode = 'secondStatus' in testCase ? (testCase.secondStatus ?? 200) : 200;
      res.end(testCase.secondFeed);
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      await writeFile(articlePath, '<p>Evidence content</p>');
      insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
      insertSection(db, { ...sectionRow('googlenews', 'alerts-a'), index_url: `${base}/feed-a`, created_at: 1_700_000_000_001 });
      insertSection(db, { ...sectionRow('googlenews', 'alerts-b'), index_url: `${base}/feed-b`, created_at: 1_700_000_000_002 });
      insertItem(db, {
        ...itemRow('googlenews', 'evidence', articlePath),
        url: articleUrl,
        title: 'Alert headline',
        published_at: initialDate,
        published_at_explicit: 0,
        first_seen: Date.parse(scrapeTime),
      });
      addItemSection(db, 'googlenews', 'alerts-a', 'evidence');

      const configPath = join(dir, 'config.yaml');
      const envPath = join(dir, '.env');
      await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
      await writeFile(envPath, '');
      const output = await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], {
        env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
      });
      const skippedMatch = /(\d+) skipped topics/.exec(output.stdout);
      assert.ok(skippedMatch, output.stdout);
      assert.equal(Number(skippedMatch[1]), testCase.expectedSkipped);
      const row = getItem(db, 'googlenews', 'evidence');
      assert.equal(row?.published_at, testCase.expectedDate);
      assert.equal(row?.published_at_explicit, testCase.expectedExplicit);
    } finally {
      server.close();
      db.close();
      await removeTempDir(dir);
    }
  });
}

test('repair keeps independent topic evidence when an unrelated topic is added during collection', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const articlePath = join(dir, 'article.html');
  const articleUrl = 'https://example.test/topic-set-article';
  const initialDate = Date.parse('2026-12-27T10:00:00Z');
  const feedDate = '2026-12-28T10:00:00Z';
  let feedBRequested!: () => void;
  const requested = new Promise<void>((resolve) => { feedBRequested = resolve; });
  let releaseFeedB!: () => void;
  const release = new Promise<void>((resolve) => { releaseFeedB = resolve; });
  let released = false;
  const releaseOnce = () => {
    if (!released) {
      released = true;
      releaseFeedB();
    }
  };
  let repair: Promise<unknown> | undefined;
  const server = createServer(async (req, res) => {
    if (req.url === '/feed-a') {
      res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${articleUrl}"/><published>${feedDate}</published></entry></feed>`);
      return;
    }
    if (req.url === '/feed-b') {
      feedBRequested();
      await release;
      res.end('<feed xmlns="http://www.w3.org/2005/Atom"></feed>');
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    await writeFile(articlePath, '<p>Topic set content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-a'), index_url: `${base}/feed-a`, created_at: 1_700_000_000_001 });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-b'), index_url: `${base}/feed-b`, created_at: 1_700_000_000_002 });
    insertItem(db, {
      ...itemRow('googlenews', 'topic-set', articlePath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: initialDate,
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
    });
    addItemSection(db, 'googlenews', 'alerts-a', 'topic-set');
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    const env = { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' };
    const run = (repair = promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], { env }));
    const exited = run.then(
      () => ({ kind: 'exited' as const, error: undefined as unknown }),
      (error: unknown) => ({ kind: 'exited' as const, error }),
    );
    const first = await Promise.race([
      requested.then(() => ({ kind: 'requested' as const })),
      exited,
    ]);
    if (first.kind === 'exited') {
      if (first.error) throw first.error;
      assert.fail('repair exited before requesting the second feed');
    }
    insertSection(db, {
      ...sectionRow('googlenews', 'alerts-c'),
      index_url: `${base}/feed-c`,
      created_at: 1_700_000_000_003,
    });
    releaseOnce();
    await run;
    const row = getItem(db, 'googlenews', 'topic-set');
    assert.equal(row?.published_at, Date.parse(feedDate));
    assert.equal(row?.published_at_explicit, 0);
  } finally {
    releaseOnce();
    if (repair) await repair.catch(() => {});
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

test('repair does not verify a legacy date from a topic the item is not associated with', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const articlePath = join(dir, 'article.html');
  const articleUrl = 'https://example.test/different-topic-article';
  const initialDate = Date.parse('2026-12-27T10:00:00Z');
  const feedDate = '2026-12-30T10:00:00Z';
  const server = createServer((req, res) => {
    if (req.url === '/feed-a') {
      res.end('<feed xmlns="http://www.w3.org/2005/Atom"></feed>');
      return;
    }
    res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${articleUrl}"/><published>${feedDate}</published></entry></feed>`);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    await writeFile(articlePath, '<p>Different topic content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-a'), index_url: `${base}/feed-a`, created_at: 1_700_000_000_001 });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-b'), index_url: `${base}/feed-b`, created_at: 1_700_000_000_002 });
    insertItem(db, {
      ...itemRow('googlenews', 'different-topic', articlePath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: initialDate,
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
    });
    addItemSection(db, 'googlenews', 'alerts-a', 'different-topic');
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
    });
    const row = getItem(db, 'googlenews', 'different-topic');
    assert.equal(row?.published_at, initialDate);
    assert.equal(row?.published_at_explicit, 0);
  } finally {
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

test('repair skips a legacy row associated with multiple topic sections', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const articlePath = join(dir, 'article.html');
  const articleUrl = 'https://example.test/multi-topic-article';
  const initialDate = Date.parse('2026-12-27T10:00:00Z');
  const feedDate = '2026-12-30T10:00:00Z';
  const server = createServer((req, res) => {
    if (req.url === '/feed-a') {
      res.end('<feed xmlns="http://www.w3.org/2005/Atom"></feed>');
      return;
    }
    res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${articleUrl}"/><published>${feedDate}</published></entry></feed>`);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    await writeFile(articlePath, '<p>Multi topic content</p>');
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-a'), index_url: `${base}/feed-a`, created_at: 1_700_000_000_001 });
    insertSection(db, { ...sectionRow('googlenews', 'alerts-b'), index_url: `${base}/feed-b`, created_at: 1_700_000_000_002 });
    insertItem(db, {
      ...itemRow('googlenews', 'multi-topic', articlePath),
      url: articleUrl,
      title: 'Alert headline',
      published_at: initialDate,
      published_at_explicit: 0,
      first_seen: Date.parse(scrapeTime),
    });
    addItemSection(db, 'googlenews', 'alerts-a', 'multi-topic');
    addItemSection(db, 'googlenews', 'alerts-b', 'multi-topic');
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
    });
    const row = getItem(db, 'googlenews', 'multi-topic');
    assert.equal(row?.published_at, initialDate);
    assert.equal(row?.published_at_explicit, 0);
  } finally {
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

for (const explicit of [false, true] as const) {
  test(`real Alerts recovery handles an equal injected hint ${explicit ? 'with provenance' : 'as an ordinary hint'}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    t.mock.timers.setTime(Date.parse(scrapeTime));
    const modulePath = `sites/fm-alerts-equal-hint-${explicit ? 'explicit' : 'generic'}.ts`;
    const moduleSource = `import googlenews from './googlenews.ts';

const keepOverride = ${explicit ? 'true' : 'false'};
export const observed = {};

export default {
  site: googlenews.site,
  async discover(ctx, backends, section) {
    const items = await googlenews.discover(ctx, backends, section);
    return items.map((item) => {
      const injected = { ...item, hintDate: item.publishedAtOverride };
      return keepOverride ? injected : { ...injected, publishedAtOverride: undefined };
    });
  },
  async parse(ctx, backends, item) {
    const article = await googlenews.parse(ctx, backends, item);
    observed.initialDate = article.publishedAt;
    observed.initialDerived = article.publishedAtDerived;
    return article;
  },
};
`;
    await rm(modulePath, { force: true });
    await writeFile(modulePath, moduleSource, 'utf8');
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
    let refetches = 0;
    const server = createServer((_req, res) => {
      refetches++;
      res.end(page.replaceAll('Recovered article', 'Refetched article'));
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const url = `http://127.0.0.1:${address.port}/article`;
      const api = 'https://firecrawl.example.test';
      config.backends.firecrawl = { ...config.backends.firecrawl, mode: 'cloud', base_url: api, api_key: 'test-key' };
      seedSite(db, 'example', 'latest');
      db.prepare('UPDATE sites SET module_path=? WHERE site=?').run(modulePath, 'example');
      let articleFetches = 0;
      t.mock.method(globalThis, 'fetch', async (input: string) => {
        if (input === 'https://example.test/latest') {
          return new Response(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Alert headline</title><link href="${url}"/><published>${atomDate}</published></entry></feed>`);
        }
        if (input === url) {
          articleFetches++;
          return new Response(`<html><body><script src="/cdn-cgi/challenge-platform/test.js">${' '.repeat(200)}</script></body></html>`);
        }
        if (input === `${api}/v2/scrape`) {
          return Response.json({ data: { rawHtml: page, metadata: { statusCode: 200 } } });
        }
        throw new Error(`unexpected fetch: ${input}`);
      });
      const result = await runSiteScrape(db, config, 'example');
      assert.equal(result?.newItems, 1);
      assert.equal(articleFetches, 1);
      const fake = (await import(`../${modulePath}`)) as {
        observed: { initialDate?: string; initialDerived?: boolean };
      };
      assert.equal(fake.observed.initialDate, atomDate);
      assert.equal(fake.observed.initialDerived, true);
      const current = () => recentItems(db, 'example', null, 10)[0];
      const expected = explicit ? atomDate : pageDate;
      assert.equal(current().published_at, Date.parse(expected));
      assert.equal(current().published_at_explicit, explicit ? 1 : 0);

      const configPath = join(dir, 'config.yaml');
      const envPath = join(dir, '.env');
      await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
      await writeFile(envPath, '');
      await promisify(execFile)(process.execPath, ['src/cli.ts', 'reprocess', 'example', '--refetch'], {
        env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
      });
      assert.equal(current().published_at, Date.parse(expected));
      assert.equal(current().published_at_explicit, explicit ? 1 : 0);
      const rss = await (await createApp(db, config).request('http://internal.test/example')).text();
      const pubDates = [...rss.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)].map((match) => Date.parse(match[1]));
      assert.deepEqual(pubDates, [Date.parse(expected)], rss);
      assert.equal(refetches, 1);
    } finally {
      await rm(modulePath, { force: true });
      server.close();
      db.close();
      await removeTempDir(dir);
    }
  });
}

test('repair exits nonzero for a sole failed topic and zero for a sole valid empty feed', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  let feedStatus = 503;
  let feedBody = 'Service unavailable';
  const server = createServer((_req, res) => {
    res.statusCode = feedStatus;
    res.end(feedBody);
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    insertSite(db, { ...siteRow('googlenews'), module_path: 'sites/googlenews.ts' });
    insertSection(db, { ...sectionRow('googlenews', 'alerts'), index_url: `${base}/feed` });
    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    const env = { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' };
    const cases = [
      { status: 503, body: 'Service unavailable', expectedExit: 1, expectedSkipped: 1 },
      { status: 200, body: '<feed xmlns="http://www.w3.org/2005/Atom"></feed>', expectedExit: 0, expectedSkipped: 0 },
    ];
    for (const testCase of cases) {
      feedStatus = testCase.status;
      feedBody = testCase.body;
      if (testCase.expectedExit === 0) {
        const output = await promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], { env });
        assert.match(output.stdout, new RegExp(`${testCase.expectedSkipped} skipped topics`));
      } else {
        await assert.rejects(
          promisify(execFile)(process.execPath, ['src/cli.ts', 'gnews', 'repair-dates'], { env }),
          (error: unknown) => {
            const err = error as { code?: number; stdout?: string };
            assert.equal(err.code, testCase.expectedExit);
            assert.match(String(err.stdout), new RegExp(`${testCase.expectedSkipped} skipped topics`));
            return true;
          },
        );
      }
    }
  } finally {
    server.close();
    db.close();
    await removeTempDir(dir);
  }
});

test('generic future page dates are clamped to first_seen at ingest', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(Date.parse(scrapeTime));
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain', engine_priority: [], store_raw: true });
  const futurePage = '2027-01-02T10:00:00Z';
  const url = 'https://example.test/generic-future';
  try {
    seedSite(db, 'example', 'latest');
    const backends = { plain: { async fetch() { return page; } } } as unknown as Backends;
    const candidate = { url };
    const article = {
      url,
      title: 'Generic future',
      html: page.replaceAll(pageDate, futurePage),
      publishedAt: futurePage,
      publishedAtDerived: true,
    };
    const result = await persistArticle(db, config, 'example', 'latest', candidate, article, backends, siteLogger('example'));
    assert.equal(result.inserted, 1);
    const stored = recentItems(db, 'example', null, 10)[0];
    assert.equal(stored.published_at, Date.parse(scrapeTime));
    assert.equal(stored.published_at_explicit, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

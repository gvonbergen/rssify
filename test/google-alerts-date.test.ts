import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { getItem, insertItem, insertSection, insertSite, recentItems } from '../src/db.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import { makeContext, persistArticle, runSiteScrape } from '../src/scraper.ts';
import type { Backends } from '../src/contract.ts';
import { siteLogger } from '../src/logger.ts';
import { createApp } from '../src/server.ts';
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


test('gnews repair-dates records verified Atom provenance on a matching legacy row', async () => {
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

    const configPath = join(dir, 'config.yaml');
    const envPath = join(dir, '.env');
    await writeFile(configPath, YAML.stringify({ storage: config.storage, defaults: config.defaults }));
    await writeFile(envPath, '');
    const cli = async (...args: string[]) => promisify(execFile)(process.execPath, ['src/cli.ts', ...args], {
      env: { ...process.env, RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath, RSSIFY_TEST: '1' },
    });
    await cli('gnews', 'repair-dates');
    assert.equal(getItem(db, 'googlenews', 'legacy')?.published_at_explicit, 1);

    await cli('reprocess', 'googlenews', '--refetch');
    const row = getItem(db, 'googlenews', 'legacy');
    assert.equal(row?.published_at, Date.parse(atomDate));
    assert.equal(row?.published_at_explicit, 1);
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

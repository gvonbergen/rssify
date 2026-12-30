import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import type { AppConfig } from '../src/config.ts';
import { insertItem, type ItemRow } from '../src/db.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import { makeContext, persistArticle } from '../src/scraper.ts';
import type { Backends } from '../src/contract.ts';
import type { Logger } from '../src/logger.ts';
import { rfc822 } from '../src/util.ts';
import { itemRow, makeTempDir, openTempDb, removeTempDir, seedSite } from '../test/helpers.ts';

interface RssItem {
  hash: string;
  title: string;
  link: string;
  pubDate: number; // epoch ms from <pubDate>
}
function parseRss(xml: string): RssItem[] {
  const items: RssItem[] = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const guid = /<guid isPermaLink="false">([^<]+)<\/guid>/.exec(m[1])?.[1] ?? '';
    const pubDate = /<pubDate>([^<]+)<\/pubDate>/.exec(m[1])?.[1] ?? '';
    const title = /<title>([\s\S]*?)<\/title>/.exec(m[1])?.[1] ?? '';
    const link = /<link>([^<]+)<\/link>/.exec(m[1])?.[1] ?? '';
    items.push({ hash: guid, title, link, pubDate: Date.parse(pubDate) });
  }
  return items;
}

interface HtmlRow {
  hash: string;
  date: string; // verbatim <span class="date"> text
}
/** Extract the article rows of an HTML overview (main index or feed page).
 *  The hash comes from any \/example\/item\/<hash> link in the row: a
 *  sidecar-backed row carries it in the title href, and every row carries
 *  the cleaned link, so rows whose title points at an external URL are
 *  still identified. */
function parseHtmlOverview(html: string): HtmlRow[] {
  const rows: HtmlRow[] = [];
  const re = /<li class="item">([\s\S]*?)<\/li>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const row = m[1];
    const date = /<span class="date">([^<]*)<\/span>/.exec(row)?.[1];
    const hash = row.match(/\/example\/item\/([^/"' >]+)/)?.[1];
    if (hash && date !== undefined) rows.push({ hash, date });
  }
  return rows;
}

/** Display date used by the HTML overview (server fmt; npm test pins TZ=UTC). */
const overviewDate = (epochMs: number): string =>
  new Date(epochMs).toLocaleString('en-GB', { timeZoneName: 'short' });

test('a normal article (no sidecar) shows the same date on feed and both overviews', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const normal = itemRow('example', 'plain', join(dir, 'plain.html'));
    normal.published_at = 1_750_000_000_000;
    normal.first_seen = 1_750_000_000_001;
    insertItem(db, normal);

    const app = createApp(db, config);
    const rss = parseRss(await (await app.request('http://internal.test/example')).text());
    const root = parseHtmlOverview(await (await app.request('http://internal.test/')).text());
    const page = parseHtmlOverview(
      await (await app.request('http://internal.test/feed/example/articles')).text(),
    );

    assert.equal(rss.length, 1);
    // Same instant everywhere: feed <pubDate> parses to the DB date, and both
    // overview surfaces display the identical date string derived from it.
    assert.equal(rss[0].pubDate, normal.published_at);
    assert.equal(rss[0].pubDate, Date.parse(rfc822(normal.published_at!)));
    assert.equal(root[0].date, overviewDate(normal.published_at!));
    assert.equal(page[0].date, overviewDate(normal.published_at!));
    // The two overview surfaces display byte-identical dates.
    assert.equal(root[0].date, page[0].date);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('undated items (published_at NULL) sink to the bottom on feed and overviews', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);

    const dated = itemRow('example', 'dated', join(dir, 'dated.html'));
    dated.published_at = 1_700_000_000_000;
    insertItem(db, dated);

    // Undated item whose first_seen is far fresher than every published_at
    // (would rank FIRST if ordering fell back to first_seen).
    const undated = itemRow('example', 'undated', join(dir, 'undated.html'));
    undated.published_at = null;
    undated.first_seen = 9_000_000_000_000;
    insertItem(db, undated);

    const app = createApp(db, config);
    const rss = parseRss(await (await app.request('http://internal.test/example')).text());
    const root = parseHtmlOverview(await (await app.request('http://internal.test/')).text());
    const page = parseHtmlOverview(
      await (await app.request('http://internal.test/feed/example/articles')).text(),
    );

    // Every surface keeps the undated item at the BOTTOM.
    assert.deepEqual(rss.map((i) => i.hash), ['dated', 'undated']);
    assert.deepEqual(root.map((i) => i.hash), ['dated', 'undated']);
    assert.deepEqual(page.map((i) => i.hash), ['dated', 'undated']);
    // Its feed date falls back to first_seen.
    assert.equal(rss.find((i) => i.hash === 'undated')!.pubDate, undated.first_seen);
    // The overview derives the same instant from first_seen.
    assert.equal(root.find((i) => i.hash === 'undated')!.date, overviewDate(undated.first_seen));
    assert.equal(page.find((i) => i.hash === 'undated')!.date, overviewDate(undated.first_seen));
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

async function runCli(
  args: string[],
  env: Record<string, string>,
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

async function writeCliConfig(dir: string): Promise<Record<string, string>> {
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  await writeFile(
    configPath,
    YAML.stringify({
      storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
      defaults: { scrape_delay: { lower_sec: 0, upper_sec: 0 } },
    }),
    'utf8',
  );
  await writeFile(envPath, '', 'utf8');
  return { RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath };
}

test('article save bounds dates from every engine and local reprocess preserves them', async (t) => {
  const firstSeen = Date.parse('2026-12-29T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: firstSeen });
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { store_raw: true });
  try {
    seedSite(db);
    const cliEnv = await writeCliConfig(dir);
    const laterClock = join(dir, 'later-clock.mjs');
    await writeFile(laterClock, `Date.now = () => ${Date.parse('2027-02-01T12:00:00Z')};`);
    const cases = [
      { title: 'Sidebar only', engines: ['plain'], expected: firstSeen },
      { title: 'Valid hint', engines: ['camofox'], hintDate: '2026-12-29T11:00:00Z', expected: firstSeen - 3_600_000 },
      { title: 'Historical', engines: ['firecrawl'], date: '2021-03-10T09:30:00Z', expected: Date.parse('2021-03-10T09:30:00Z') },
      { title: 'Boundary UTC', engines: ['plain', 'camofox'], date: '2026-12-30T12:00:00Z', expected: firstSeen + 86_400_000 },
      { title: 'Boundary offset', engines: ['plain', 'camofox', 'firecrawl'], date: '2026-12-30T07:00:00-05:00', expected: firstSeen + 86_400_000 },
      { title: 'Beyond boundary', engines: ['plain', 'camofox', 'firecrawl'], date: '2026-12-30T17:30:00.001+05:30', expected: firstSeen },
      { title: 'Winner equals first_seen', engines: ['plain'], explicit: new Date(firstSeen).toISOString(), date: '2026-12-29T09:00:00Z', expected: firstSeen },
      { title: 'Hint beats future page date', engines: ['plain'], hintDate: '2026-12-20T10:00:00Z', date: '2026-12-28T10:00:00Z', expected: Date.parse('2026-12-20T10:00:00Z') },
      { title: 'Ineligible module date', engines: ['plain'], explicit: '2027-01-20T10:00:00Z', date: '2026-12-29T09:00:00Z', expected: firstSeen - 10_800_000 },
      { title: 'Undated no metadata', engines: ['plain'], expected: null, noSidebar: true },
      { title: 'Malformed metadata date', engines: ['plain'], date: 'not-a-date', expected: null, noSidebar: true },
      { title: 'Second explicit candidate', engines: ['plain'], date: '2027-01-15T10:00:00Z', ogDate: '2026-12-28T10:00:00Z', expected: Date.parse('2026-12-28T10:00:00Z') },
      { title: 'Related JSON-LD ignored', engines: ['plain'], jsonLd: [JSON.stringify({ '@type': 'NewsArticle', datePublished: '2027-01-15T10:00:00Z' }), JSON.stringify({ '@type': 'NewsArticle', url: 'https://example.test/other-story', datePublished: '2026-12-28T10:00:00Z' })], expected: firstSeen },
      { title: 'Unrelated primary JSON-LD ignored', engines: ['plain'], date: '2027-01-15T10:00:00Z', ogDate: '2026-12-28T10:00:00Z', jsonLd: [JSON.stringify({ '@type': 'NewsArticle', url: '/other-story', datePublished: '2026-12-20T10:00:00Z' })], expected: Date.parse('2026-12-28T10:00:00Z') },
      { title: 'Canonical alias JSON-LD kept', engines: ['plain'], date: '2027-01-15T10:00:00Z', ogDate: '2026-12-28T10:00:00Z', canonical: 'https://example.test/news/full-story', jsonLd: [JSON.stringify({ '@type': 'NewsArticle', url: 'https://example.test/news/full-story', datePublished: '2026-12-27T10:00:00Z' })], expected: Date.parse('2026-12-27T10:00:00Z') },
      { title: 'Trailing slash twin JSON-LD kept', engines: ['plain'], date: '2027-01-15T10:00:00Z', ogDate: '2026-12-28T10:00:00Z', canonical: 'https://example.test/news/full-story?id=43', jsonLd: [JSON.stringify({ '@type': 'NewsArticle', url: 'https://example.test/news/full-story/?id=43', datePublished: '2026-12-27T10:00:00Z' })], expected: Date.parse('2026-12-27T10:00:00Z') },
      { title: 'VideoObject ordinary inference kept', engines: ['plain'], noSidebar: true, jsonLd: [JSON.stringify({ '@type': 'VideoObject', url: 'https://example.test/video/1', datePublished: '2026-12-28T10:00:00Z' })], expected: Date.parse('2026-12-28T10:00:00Z') },
    ];
    const scraper = createGenericScraper('example');
    const log = { info() {}, warn() {} } as unknown as Logger;
    for (const [i, { title, engines, date, hintDate, explicit, noSidebar, ogDate, jsonLd, canonical }] of cases.entries()) {
      const cand = { url: `https://example.test/news/story-${i}`, hintTitle: title, hintDate };
      const raw = '<html><head>' + (canonical ? `<link rel="canonical" href="${canonical}">` : '') +
        (date ? `<meta property="article:published_time" content="${date}">` : '') +
        (ogDate ? `<meta property="og:article:published_time" content="${ogDate}">` : '') +
        (jsonLd ?? []).map((script) => `<script type="application/ld+json">${script}</script>`).join('') +
        '</head><body><article><p>' + 'The newsroom interviewed residents about the new footbridge. '.repeat(12) +
        '</p></article>' + (noSidebar ? '' : '<aside class="sidebar">Community event: January 15, 2027</aside>') + '</body></html>';
      const fetched: string[] = [];
      const fetch = async (engine: string) => {
        fetched.push(engine);
        return engine === engines.at(-1) ? raw : '<p>stub</p>';
      };
      const backends = {
        plain: { fetch: () => fetch('plain') },
        camofox: { fetch: () => fetch('camofox') },
        firecrawl: { scrape: async () => ({ html: await fetch('firecrawl'), metadata: {} }) },
      } as unknown as Backends;
      const parse = async (engine: string) => {
        const article = await scraper.parse(makeContext(db, 'example', config, 'news', engine), backends, cand);
        return explicit ? { ...article, publishedAt: explicit, publishedAtDerived: false } : article;
      };
      const res = await persistArticle(db, config, 'example', 'news', cand, await parse(engines[0]), backends, log,
        { engines, startIndex: 0, refetch: parse }, 0);
      assert.equal(res.inserted, 1);
      assert.deepEqual(fetched, engines);
    }
    const rows = () => db.prepare('SELECT * FROM items').all() as ItemRow[];
    const checkDatesAndFeed = async () => {
      const stored = new Map(rows().map((r) => [r.url, [r.published_at, r.first_seen]]));
      for (const [i, { expected, canonical }] of cases.entries()) {
        assert.deepEqual(
          stored.get(canonical ?? `https://example.test/news/story-${i}`),
          [expected, firstSeen],
        );
      }
      const rss = parseRss(
        await (await createApp(db, config, { feedLimit: 0 }).request('http://internal.test/example')).text(),
      );
      const undatedTitles = new Set(cases.filter(({ expected }) => expected === null).map(({ title }) => title));
      const firstUndated = rss.findIndex(({ title }) => undatedTitles.has(title));
      if (firstUndated >= 0) {
        assert.ok(rss.slice(firstUndated).every(({ title }) => undatedTitles.has(title)));
      }
      const positions = new Map(rss.map(({ title }, i) => [title, i]));
      const datedCases = cases.filter(({ expected }) => expected !== null);
      const distinctDates = [...new Set(datedCases.map(({ expected }) => expected as number))].sort((a, b) => b - a);
      for (let i = 0; i + 1 < distinctDates.length; i++) {
        const newer = datedCases
          .filter(({ expected }) => expected === distinctDates[i])
          .map(({ title }) => positions.get(title)!);
        const older = datedCases
          .filter(({ expected }) => expected === distinctDates[i + 1])
          .map(({ title }) => positions.get(title)!);
        assert.ok(Math.max(...newer) < Math.min(...older));
      }
      assert.deepEqual(new Map(rss.map(({ title, pubDate }) => [title, pubDate])),
        new Map(cases.map(({ title, expected }) => [title, expected ?? firstSeen])));
    };
    assert.doesNotMatch(await readFile(rows()[0].content_path, 'utf8'), /January 15, 2027/);
    await checkDatesAndFeed();
    const run = await runCli(['--import', laterClock, 'src/cli.ts', 'reprocess', 'example'], cliEnv);
    assert.equal(run.status, 0, `${run.stderr} ${run.stdout}`);
    await checkDatesAndFeed();
    const rerun = await runCli(['--import', laterClock, 'src/cli.ts', 'reprocess', 'example'], cliEnv);
    assert.equal(rerun.status, 0, `${rerun.stderr} ${rerun.stdout}`);
    await checkDatesAndFeed();
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('reprocess --refetch applies an eligible publisher date discovered later', async () => {
  const { createServer } = await import('node:http');
  const firstSeen = Date.parse('2026-12-29T12:00:00Z');
  const refetchedDate = Date.parse('2026-12-28T10:00:00Z');
  const dir = await makeTempDir();
  const { db } = openTempDb(dir);
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const path = req.url ?? '';
    const published = new Date(refetchedDate).toISOString();
    const body =
      '<body><article><p>' + 'The newsroom interviewed residents about the new footbridge. '.repeat(12) +
      '</p></article>' +
      (path.includes('in-text') || path.includes('valid-store')
        ? '<aside>Registration opens on December 30, 2026</aside>'
        : '') +
      (path.includes('body-og')
        ? `<div class="related-story"><meta property="article:published_time" content="${published}"></div>`
        : '') +
      '</body></html>';
    let head = `<html><head><meta property="article:published_time" content="${published}"></head>`;
    if (path.includes('in-text') || path.includes('valid-store')) {
      head = '<html><head></head>';
    } else if (path.includes('competing-polluted')) {
      head =
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@type': 'NewsArticle',
          datePublished: '2027-01-15T10:00:00Z',
        })}</script>` +
        `<meta property="og:article:published_time" content="${published}"></head>`;
    } else if (path.includes('competing-null')) {
      head =
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@type': 'NewsArticle',
          dateModified: '2026-12-29T10:00:00Z',
        })}</script>` +
        `<meta property="article:published_time" content="${published}"></head>`;
    } else if (path.includes('unrelated-jsonld')) {
      head =
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@type': 'VideoObject',
          datePublished: published,
        })}</script></head>`;
    } else if (path.includes('repeated-tags')) {
      head =
        `<html><head><meta property="article:published_time" content="2027-01-15T10:00:00Z">` +
        `<meta property="article:published_time" content="0">` +
        `<meta property="article:published_time" content="${published}"></head>`;
    } else if (path.includes('body-og')) {
      head =
        `<html><head><meta property="article:published_time" content="2027-01-15T10:00:00Z"></head>`;
    } else if (path.includes('mismatched-first')) {
      head =
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@type': 'NewsArticle',
          url: '/other-story',
          datePublished: '2026-12-20T10:00:00Z',
        })}</script>` +
        `<meta property="article:published_time" content="2027-01-15T10:00:00Z">` +
        `<meta property="article:published_time" content="${published}"></head>`;
    } else if (path.includes('canonical-alias')) {
      head =
        `<html><head><link rel="canonical" href="/news/full-story">` +
        `<script type="application/ld+json">${JSON.stringify({
          '@type': 'NewsArticle',
          url: '/news/full-story',
          datePublished: published,
        })}</script>` +
        `<meta property="article:published_time" content="2027-01-15T10:00:00Z"></head>`;
    } else if (path.includes('numeric-jsonld')) {
      head =
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@type': 'NewsArticle',
          datePublished: 2026,
        })}</script>` +
        `<meta property="article:published_time" content="${published}"></head>`;
    }
    res.end(head + body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    seedSite(db);
    const cliEnv = await writeCliConfig(dir);
    const item = itemRow('example', 'hint-only', join(dir, 'hint-only.html'));
    item.url = `http://127.0.0.1:${port}/hint-only`;
    item.published_at = Date.parse('2026-12-20T10:00:00Z');
    item.first_seen = firstSeen;
    item.raw_path = null;
    insertItem(db, item);
    const polluted = itemRow('example', 'polluted-date', join(dir, 'polluted-date.html'));
    polluted.url = `http://127.0.0.1:${port}/polluted-date`;
    polluted.published_at = Date.parse('2027-01-15T10:00:00Z');
    polluted.first_seen = firstSeen;
    polluted.raw_path = null;
    insertItem(db, polluted);
    const pollutedInText = itemRow('example', 'polluted-in-text', join(dir, 'polluted-in-text.html'));
    pollutedInText.url = `http://127.0.0.1:${port}/in-text-only`;
    pollutedInText.published_at = Date.parse('2027-01-15T10:00:00Z');
    pollutedInText.first_seen = firstSeen;
    pollutedInText.raw_path = null;
    insertItem(db, pollutedInText);
    const validStore = itemRow('example', 'valid-store', join(dir, 'valid-store.html'));
    validStore.url = `http://127.0.0.1:${port}/valid-store`;
    validStore.published_at = Date.parse('2026-12-20T10:00:00Z');
    validStore.first_seen = firstSeen;
    validStore.raw_path = null;
    insertItem(db, validStore);
    const competingPolluted = itemRow('example', 'competing-polluted', join(dir, 'competing-polluted.html'));
    competingPolluted.url = `http://127.0.0.1:${port}/competing-polluted`;
    competingPolluted.published_at = Date.parse('2027-01-15T10:00:00Z');
    competingPolluted.first_seen = firstSeen;
    competingPolluted.raw_path = null;
    insertItem(db, competingPolluted);
    const competingNull = itemRow('example', 'competing-null', join(dir, 'competing-null.html'));
    competingNull.url = `http://127.0.0.1:${port}/competing-null`;
    competingNull.published_at = null;
    competingNull.first_seen = firstSeen;
    competingNull.raw_path = null;
    insertItem(db, competingNull);
    const unrelatedJsonld = itemRow('example', 'unrelated-jsonld', join(dir, 'unrelated-jsonld.html'));
    unrelatedJsonld.url = `http://127.0.0.1:${port}/unrelated-jsonld`;
    unrelatedJsonld.published_at = Date.parse('2026-12-20T10:00:00Z');
    unrelatedJsonld.first_seen = firstSeen;
    unrelatedJsonld.raw_path = null;
    insertItem(db, unrelatedJsonld);
    const repeatedTags = itemRow('example', 'repeated-tags', join(dir, 'repeated-tags.html'));
    repeatedTags.url = `http://127.0.0.1:${port}/repeated-tags`;
    repeatedTags.published_at = Date.parse('2027-01-15T10:00:00Z');
    repeatedTags.first_seen = firstSeen;
    repeatedTags.raw_path = null;
    insertItem(db, repeatedTags);
    const numericJsonld = itemRow('example', 'numeric-jsonld', join(dir, 'numeric-jsonld.html'));
    numericJsonld.url = `http://127.0.0.1:${port}/numeric-jsonld`;
    numericJsonld.published_at = null;
    numericJsonld.first_seen = firstSeen;
    numericJsonld.raw_path = null;
    insertItem(db, numericJsonld);
    const bodyOg = itemRow('example', 'body-og', join(dir, 'body-og.html'));
    bodyOg.url = `http://127.0.0.1:${port}/body-og`;
    bodyOg.published_at = Date.parse('2027-01-15T10:00:00Z');
    bodyOg.first_seen = firstSeen;
    bodyOg.raw_path = null;
    insertItem(db, bodyOg);
    const mismatchedFirst = itemRow('example', 'mismatched-first', join(dir, 'mismatched-first.html'));
    mismatchedFirst.url = `http://127.0.0.1:${port}/mismatched-first`;
    mismatchedFirst.published_at = Date.parse('2027-01-15T10:00:00Z');
    mismatchedFirst.first_seen = firstSeen;
    mismatchedFirst.raw_path = null;
    insertItem(db, mismatchedFirst);
    const canonicalAlias = itemRow('example', 'canonical-alias', join(dir, 'canonical-alias.html'));
    canonicalAlias.url = `http://127.0.0.1:${port}/canonical-alias`;
    canonicalAlias.published_at = Date.parse('2027-01-15T10:00:00Z');
    canonicalAlias.first_seen = firstSeen;
    canonicalAlias.raw_path = null;
    insertItem(db, canonicalAlias);
    db.close();

    const expectedDates = new Map([
      ['hint-only', refetchedDate],
      ['polluted-date', refetchedDate],
      ['polluted-in-text', firstSeen],
      ['valid-store', Date.parse('2026-12-20T10:00:00Z')],
      ['competing-polluted', refetchedDate],
      ['competing-null', refetchedDate],
      ['unrelated-jsonld', Date.parse('2026-12-20T10:00:00Z')],
      ['repeated-tags', refetchedDate],
      ['numeric-jsonld', refetchedDate],
      ['body-og', firstSeen],
      ['mismatched-first', refetchedDate],
      ['canonical-alias', refetchedDate],
    ]);
    const assertStored = () => {
      const reopened = openTempDb(dir);
      try {
        const placeholders = expectedDates.size;
        const rows = reopened.db
          .prepare(`SELECT hash, published_at, first_seen FROM items WHERE site=? AND hash IN (${Array(placeholders).fill('?').join(',')})`)
          .all('example', ...expectedDates.keys()) as { hash: string; published_at: number | null; first_seen: number }[];
        assert.equal(rows.length, expectedDates.size);
        for (const row of rows) {
          assert.equal(row.published_at, expectedDates.get(row.hash));
          assert.equal(row.first_seen, firstSeen);
        }
      } finally {
        reopened.db.close();
      }
    };

    const firstRun = await runCli(['src/cli.ts', 'reprocess', '--refetch', 'example'], cliEnv);
    assert.equal(firstRun.status, 0, `${firstRun.stderr} ${firstRun.stdout}`);
    assertStored();
    const secondRun = await runCli(['src/cli.ts', 'reprocess', '--refetch', 'example'], cliEnv);
    assert.equal(secondRun.status, 0, `${secondRun.stderr} ${secondRun.stdout}`);
    assertStored();
  } finally {
    server.close();
    await removeTempDir(dir);
  }
});

test('reprocess never writes a future in-text page date into published_at', async () => {
  // Production reproduction (googlenews): the raw page carries NO structured
  // publish metadata, so extractMetadata's visible-text fallback grabs the
  // first "Month D, YYYY" string in the body — here a FUTURE in-text date
  // (a law's effective date / an event registration date). The old unguarded
  // reprocess write let Date.parse() of that string replace published_at,
  // bubbling the item to the top of feed and overview.
  const dir = await makeTempDir();
  try {
    // No AI extraction is configured anymore (subsystem removed); this
    // isolates the meta.publishedAt (page metadata) write path.
    const cliEnv = await writeCliConfig(dir);
    const { db } = openTempDb(dir);
    const siteDir = join(dir, 'data', 'example');
    await mkdir(siteDir, { recursive: true });
    seedSite(db);

    const FUTURE_IN_TEXT = 'February 4, 2027'; // the FSC press-release date
    const discoveredAt = Date.parse('2026-09-04T10:00:00Z'); // sane discovery date

    // Item whose raw page mentions only a FUTURE in-text date.
    const futureRawPath = join(siteDir, 'future-in-text.raw.html');
    await writeFile(
      futureRawPath,
      '<html><body><article><h1>Press release</h1>' +
        `<p>The act takes effect on ${FUTURE_IN_TEXT}.</p></article></body></html>`,
      'utf8',
    );
    const futureItem = itemRow('example', 'future-in-text', join(dir, 'future-in-text.html'));
    futureItem.published_at = discoveredAt - 3600_000;
    futureItem.first_seen = discoveredAt;
    futureItem.raw_path = futureRawPath;
    insertItem(db, futureItem);

    // Control: a page date slightly BEFORE discovery stays writable — the
    // guard must not freeze legitimate metadata improvements.
    const pastRawPath = join(siteDir, 'past-in-text.raw.html');
    await writeFile(
      pastRawPath,
      '<html><body><article><h1>Press release</h1>' +
        '<p>Published on September 3, 2026 by the newsroom.</p></article></body></html>',
      'utf8',
    );
    const pastItem = itemRow('example', 'past-in-text', join(dir, 'past-in-text.html'));
    pastItem.published_at = null; // no date yet; reprocess should supply it
    pastItem.first_seen = discoveredAt;
    pastItem.raw_path = pastRawPath;
    insertItem(db, pastItem);
    db.close();

    const run = await runCli(['src/cli.ts', 'reprocess', 'example'], cliEnv);
    assert.equal(run.status, 0, `${run.stderr} ${run.stdout}`);

    const reopened = openTempDb(dir);
    try {
      const rows = reopened.db
        .prepare('SELECT hash, published_at FROM items WHERE site=? AND hash IN (?,?)')
        .all('example', 'future-in-text', 'past-in-text') as { hash: string; published_at: number | null }[];
      const future = rows.find((r) => r.hash === 'future-in-text')!;
      const past = rows.find((r) => r.hash === 'past-in-text')!;
      // The future in-text date never reached published_at.
      assert.equal(future.published_at, discoveredAt - 3600_000);
      assert.notEqual(future.published_at, Date.parse(FUTURE_IN_TEXT));
      // A plausible past page date still lands (guard is narrow).
      assert.equal(past.published_at, Date.parse('September 3, 2026'));
    } finally {
      reopened.db.close();
    }
  } finally {
    await removeTempDir(dir);
  }
});

test('reprocess heals an already-polluted future published_at back to first_seen and preserves RSS-derived dates', async () => {
  // Production state at deploy time (googlenews, PR #8 aftermath): the
  // affected items already carry a FUTURE published_at — the pre-fix reprocess
  // wrote an in-text page date (e.g. 'February 4, 2027') over the stored
  // value. For such a row the guard alone computes Date.parse(meta) === the
  // stored value and skips the UPDATE, so nothing would ever correct it; the
  // heal branch must reset it to first_seen. A near-first_seen date (what the
  // Google Alerts Atom <published> hint stores) is NOT pollution and must stay.
  const dir = await makeTempDir();
  try {
    const cliEnv = await writeCliConfig(dir);
    const { db } = openTempDb(dir);
    const siteDir = join(dir, 'data', 'example');
    await mkdir(siteDir, { recursive: true });
    seedSite(db);

    const futureInText = 'February 4, 2027';
    const discoveredAt = Date.parse('2026-09-04T10:00:00Z');

    // The real polluted state: published_at is already IN THE FUTURE, and the
    // raw page's only date is another future in-text date.
    const pollutedRawPath = join(siteDir, 'polluted.raw.html');
    await writeFile(
      pollutedRawPath,
      '<html><body><article><h1>Press release</h1>' +
        `<p>The act takes effect on ${futureInText}.</p></article></body></html>`,
      'utf8',
    );
    const pollutedItem = itemRow('example', 'polluted', join(dir, 'polluted.html'));
    pollutedItem.published_at = Date.parse(futureInText);
    pollutedItem.first_seen = discoveredAt;
    pollutedItem.raw_path = pollutedRawPath;
    insertItem(db, pollutedItem);

    // Control: stored published_at is the sane Google Alerts RSS date (just
    // before discovery); the heal must leave it alone even though the raw page
    // again mentions only a future in-text date.
    const rssRawPath = join(siteDir, 'rss-date.raw.html');
    await writeFile(
      rssRawPath,
      '<html><body><article><h1>News</h1>' +
        `<p>An event is planned for ${futureInText}.</p></article></body></html>`,
      'utf8',
    );
    const rssItem = itemRow('example', 'rss-date', join(dir, 'rss-date.html'));
    rssItem.published_at = discoveredAt - 3600_000;
    rssItem.first_seen = discoveredAt;
    rssItem.raw_path = rssRawPath;
    insertItem(db, rssItem);
    db.close();

    const run = await runCli(['src/cli.ts', 'reprocess', 'example'], cliEnv);
    assert.equal(run.status, 0, `${run.stderr} ${run.stdout}`);

    const reopened = openTempDb(dir);
    try {
      const rows = reopened.db
        .prepare('SELECT hash, published_at, first_seen FROM items WHERE site=? AND hash IN (?,?)')
        .all('example', 'polluted', 'rss-date') as {
        hash: string;
        published_at: number | null;
        first_seen: number;
      }[];
      const polluted = rows.find((r) => r.hash === 'polluted')!;
      const rssDate = rows.find((r) => r.hash === 'rss-date')!;
      // The polluted future date is reset to first_seen.
      assert.equal(polluted.published_at, polluted.first_seen);
      assert.notEqual(polluted.published_at, Date.parse(futureInText));
      // The RSS/feed-derived date is preserved.
      assert.equal(rssDate.published_at, discoveredAt - 3600_000);
    } finally {
      reopened.db.close();
    }
  } finally {
    await removeTempDir(dir);
  }
});

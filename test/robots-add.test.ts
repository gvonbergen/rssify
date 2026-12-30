import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../src/add.ts';
import { ROOT } from '../src/logger.ts';
import { DEFAULT_PLAIN_USER_AGENT } from '../src/backends/plain.ts';
import { buildBackends } from '../src/backends/index.ts';
import { createGenericScraper } from '../src/extract/generic.ts';
import { advertisedSitemapUrls } from '../src/extract/sitemap.ts';
import { getSection, getSite, updateSiteConfig } from '../src/db.ts';
import {
  checkAddRobots,
  decideRobots,
  enforceAddRobots,
  parseRobotsTxt,
  parseSitemapDirectives,
  patternMatchesPath,
  type RobotsCheckResult,
} from '../src/robots.ts';
import { makeTempDir, openTempDb, removeTempDir } from './helpers.ts';

const ROBOTS = join(import.meta.dirname, 'fixtures', 'robots');
const fixture = (name: string): string => readFileSync(join(ROBOTS, name), 'utf8');

/**
 * Stub globalThis.fetch (the boundary the youtube-channel tests use too):
 * records every requested URL and its user-agent header, delegates to
 * `routes` (which may throw a sentinel to prove how far the flow got).
 */
function stubFetch(routes: (url: string) => Response): {
  fetched: string[];
  uaBy: Record<string, string | undefined>;
  restore: () => void;
} {
  const original = globalThis.fetch;
  const fetched: string[] = [];
  const uaBy: Record<string, string | undefined> = {};
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    fetched.push(url);
    const headers = init?.headers;
    uaBy[url] =
      headers instanceof Headers
        ? (headers.get('user-agent') ?? undefined)
        : ((headers as Record<string, string> | undefined)?.['user-agent'] ?? undefined);
    return routes(url);
  }) as typeof fetch;
  return { fetched, uaBy, restore: () => void (globalThis.fetch = original) };
}

// ---------------------------------------------------------------------------
// Parsing + rule evaluation (fixture-based, pure)
// ---------------------------------------------------------------------------

test('parseRobotsTxt reads rule groups and ignores comments, unknown fields, and orphan rules', () => {
  const groups = parseRobotsTxt(fixture('deny-paths.txt'));
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].agents, ['*']);
  assert.deepEqual(groups[0].rules, [
    { kind: 'disallow', path: '/private/' },
    { kind: 'allow', path: '/private/public/' },
    { kind: 'disallow', path: '/search$' },
    { kind: 'disallow', path: '/wild*' },
  ]);
  // Crawl-delay / Sitemap are ignored for the allow/deny decision.
  const open = parseRobotsTxt(fixture('allow-most.txt'));
  assert.deepEqual(open[0].rules, [{ kind: 'disallow', path: '/admin/' }]);
  // Consecutive user-agent lines after rules start a new group.
  const targeted = parseRobotsTxt(fixture('targeted-crawler.txt'));
  assert.deepEqual(targeted.map((g) => g.agents), [['bad-crawler'], ['*']]);
  // A rule line before any user-agent belongs to no group; an empty
  // Disallow value normalizes to an allow-all rule (RFC 9309 §2.2.2).
  const orphan = parseRobotsTxt('Disallow: /\nUser-agent: *\nDisallow:\n');
  assert.equal(orphan.length, 1);
  assert.deepEqual(orphan[0].rules, [{ kind: 'allow', path: '' }]);
});

test('decideRobots refuses every path under Disallow: /', () => {
  const groups = parseRobotsTxt(fixture('deny-all.txt'));
  const decision = decideRobots(groups, DEFAULT_PLAIN_USER_AGENT, '/news/2026/story');
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.rule, { kind: 'disallow', path: '/' });
});

test('decideRobots honors the most specific matching rule, $ anchors, and wildcards', () => {
  const groups = parseRobotsTxt(fixture('deny-paths.txt'));
  const decide = (pathname: string) => decideRobots(groups, DEFAULT_PLAIN_USER_AGENT, pathname);
  assert.equal(decide('/private/secret').allowed, false);
  // The longer Allow pattern overrides the broader Disallow (specificity).
  assert.equal(decide('/private/public/page').allowed, true);
  // No rule matches at all → allowed.
  assert.equal(decide('/public').allowed, true);
  // Trailing $ anchors the match to the exact path.
  assert.equal(decide('/search').allowed, false);
  assert.equal(decide('/search/page').allowed, true);
  // * is a wildcard for any run of characters.
  assert.equal(decide('/wildcard/x').allowed, false);
  assert.equal(decide('/nowild').allowed, true);
});

test('decideRobots applies only rule groups whose user agent matches the crawler', () => {
  const groups = parseRobotsTxt(fixture('targeted-crawler.txt'));
  const banned = decideRobots(groups, 'bad-crawler/2.0', '/anything');
  assert.equal(banned.allowed, false);
  assert.deepEqual(banned.rule, { kind: 'disallow', path: '/' });
  // User-agent matching is case-insensitive.
  assert.equal(decideRobots(groups, 'BAD-CRAWLER/9', '/x').allowed, false);
  // The built-in browser UA does not match "bad-crawler" → the targeted
  // ban does not apply to it.
  assert.equal(decideRobots(groups, DEFAULT_PLAIN_USER_AGENT, '/anything').allowed, true);
  // …but the wildcard group's rules still apply to every crawler.
  assert.equal(decideRobots(groups, DEFAULT_PLAIN_USER_AGENT, '/admin/private').allowed, false);
});

test('an exact specificity tie between Allow and Disallow resolves to allow', () => {
  const groups = parseRobotsTxt('User-agent: *\nDisallow: /x\nAllow: /x\n');
  const decision = decideRobots(groups, DEFAULT_PLAIN_USER_AGENT, '/x');
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.rule, { kind: 'allow', path: '/x' });
});

test('patternMatchesPath escapes regex metacharacters and anchors trailing $', () => {
  assert.equal(patternMatchesPath('', '/anything'), true); // empty = match-all
  assert.equal(patternMatchesPath('/a.b', '/a.b'), true);
  assert.equal(patternMatchesPath('/a.b', '/axb'), false); // "." is literal
  assert.equal(patternMatchesPath('/a$', '/a'), true);
  assert.equal(patternMatchesPath('/a$', '/ab'), false);
  assert.equal(patternMatchesPath('/x/*', '/x/y/z'), true);
  assert.equal(patternMatchesPath('/x/*', '/x'), false); // needs the slash
});

// ---------------------------------------------------------------------------
// checkAddRobots: request shape + status distinction (fixture content)
// ---------------------------------------------------------------------------

test('checkAddRobots requests <origin>/robots.txt with the crawler UA and decides from the file', async () => {
  const denyText = fixture('deny-all.txt');
  let requestedUrl = '';
  let requestedUa = '';
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requestedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    requestedUa = ((init?.headers as Record<string, string> | undefined)?.['user-agent']) ?? '';
    return new Response(denyText, { status: 200, headers: { 'content-type': 'text/plain' } });
  }) as typeof fetch;
  const result = await checkAddRobots({
    url: 'https://blocked.test/news/story',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(requestedUrl, 'https://blocked.test/robots.txt');
  assert.equal(requestedUa, 'rssify-crawler/1.0');
  assert.equal(result.status, 'denied');
  if (result.status === 'denied') {
    assert.equal(result.robotsUrl, 'https://blocked.test/robots.txt');
    assert.deepEqual(result.rule, { kind: 'disallow', path: '/' });
  }
});

test('checkAddRobots allows when the file exists and no applicable rule disallows', async () => {
  const allowText = fixture('allow-most.txt');
  const allowed = await checkAddRobots({
    url: 'https://open.test/news',
    userAgent: DEFAULT_PLAIN_USER_AGENT,
    fetchImpl: (async () => new Response(allowText, { status: 200 })) as typeof fetch,
  });
  assert.equal(allowed.status, 'allowed');
  // The same request shape against the targeted file: the configured UA
  // "bad-crawler/2.0" matches the targeted ban and is denied.
  const targetedText = fixture('targeted-crawler.txt');
  const denied = await checkAddRobots({
    url: 'https://open.test/news',
    userAgent: 'bad-crawler/2.0',
    fetchImpl: (async () => new Response(targetedText, { status: 200 })) as typeof fetch,
  });
  assert.equal(denied.status, 'denied');
});

test('checkAddRobots distinguishes no-file (404/410) from unavailable (errors)', async () => {
  const noFile = await checkAddRobots({
    url: 'https://a.test/x',
    userAgent: 'ua',
    fetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch,
  });
  assert.equal(noFile.status, 'no-file');
  const gone = await checkAddRobots({
    url: 'https://b.test/x',
    userAgent: 'ua',
    fetchImpl: (async () => new Response('', { status: 410 })) as typeof fetch,
  });
  assert.equal(gone.status, 'no-file');
  const serverError = await checkAddRobots({
    url: 'https://c.test/x',
    userAgent: 'ua',
    fetchImpl: (async () => new Response('oops', { status: 500 })) as typeof fetch,
  });
  assert.equal(serverError.status, 'unavailable');
  const network = await checkAddRobots({
    url: 'https://d.test/x',
    userAgent: 'ua',
    fetchImpl: (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch,
  });
  assert.equal(network.status, 'unavailable');
  if (network.status === 'unavailable') assert.match(network.reason, /ECONNREFUSED/);
  // Non-http(s) URLs are never fetched; the check reports them unavailable.
  const ftp = await checkAddRobots({ url: 'ftp://example.test/pub', userAgent: 'ua' });
  assert.equal(ftp.status, 'unavailable');
});

test('parseRobotsTxt strips a leading UTF-8 BOM so a BOM-prefixed Disallow applies', () => {
  const groups = parseRobotsTxt('\uFEFFUser-agent: *\nDisallow: /\n');
  const decision = decideRobots(groups, DEFAULT_PLAIN_USER_AGENT, '/news');
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.rule, { kind: 'disallow', path: '/' });
});

test('patternMatchesPath matches prefixes, wildcards, and $ anchors without backtracking', () => {
  // Unanchored pattern is a prefix match even after a wildcard.
  assert.equal(patternMatchesPath('/a*b', '/a/b/c'), true);
  assert.equal(patternMatchesPath('/a*b$', '/a/b/c'), false);
  assert.equal(patternMatchesPath('/a*b$', '/axxb'), true);
  // Many wildcards against a long non-matching run must finish quickly.
  const started = Date.now();
  assert.equal(patternMatchesPath('/a*a*a*a*a*a*a*a*a*a*a*a*a*a*b', '/'.padEnd(2, 'a') + 'a'.repeat(20_000)), false);
  assert.ok(Date.now() - started < 1000);
});

test('checkAddRobots matches the query string per RFC 9309 path+query', async () => {
  const robotsText = 'User-agent: *\nDisallow: /*?q=\n';
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === 'https://query.test/robots.txt') return new Response(robotsText, { status: 200 });
    return new Response('', { status: 200 });
  }) as typeof fetch;
  const denied = await checkAddRobots({
    url: 'https://query.test/search?q=x',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(denied.status, 'denied');
  if (denied.status === 'denied') assert.deepEqual(denied.rule, { kind: 'disallow', path: '/*?q=' });
  const allowed = await checkAddRobots({
    url: 'https://query.test/search',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(allowed.status, 'allowed');
});

test('checkAddRobots follows redirects and evaluates robots.txt at each origin target', async () => {
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === 'http://apex.test/start') {
      return new Response('', { status: 301, headers: { location: 'https://www.apex.test/final' } });
    }
    if (url === 'http://apex.test/robots.txt') return new Response('', { status: 404 });
    if (url === 'https://www.apex.test/robots.txt') {
      return new Response('User-agent: *\nDisallow: /final\n', { status: 200 });
    }
    return new Response('', { status: 200 });
  }) as typeof fetch;
  const denied = await checkAddRobots({
    url: 'http://apex.test/start',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(denied.status, 'denied');
  if (denied.status === 'denied') {
    assert.equal(denied.robotsUrl, 'https://www.apex.test/robots.txt');
    assert.deepEqual(denied.rule, { kind: 'disallow', path: '/final' });
  }
});

test('checkAddRobots checks a redirected path on the same origin too', async () => {
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === 'https://same.test/robots.txt') {
      return new Response('User-agent: *\nDisallow: /private/\n', { status: 200 });
    }
    if (url === 'https://same.test/go') {
      return new Response('', { status: 302, headers: { location: '/private/page' } });
    }
    return new Response('', { status: 200 });
  }) as typeof fetch;
  const denied = await checkAddRobots({
    url: 'https://same.test/go',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(denied.status, 'denied');
});

test('checkAddRobots runs the dispatch guard in the same turn as each preflight fetch', async () => {
  const released = new Set<string>();
  const guardCalls = new Map<string, number>();
  const fetchCalls = new Map<string, number>();
  const fetched: string[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const priorFetches = fetchCalls.get(url) ?? 0;
    assert.equal(
      guardCalls.get(url) ?? 0,
      priorFetches + 1,
      `expected a synchronous dispatch guard before preflight fetch: ${url}`,
    );
    assert.equal(released.has(url), false, `microtask ran before preflight fetch: ${url}`);
    fetchCalls.set(url, priorFetches + 1);
    fetched.push(url);
    if (url === 'https://same-turn.test/robots.txt') {
      return new Response('User-agent: *\nDisallow:\n', { status: 200 });
    }
    if (url === 'https://same-turn.test/news') return new Response('', { status: 200 });
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  }) as typeof fetch;
  const result = await checkAddRobots({
    url: 'https://same-turn.test/news',
    userAgent: 'rssify-crawler/1.0',
    beforeRequest: async () => {},
    beforeDispatch: (url) => {
      guardCalls.set(url, (guardCalls.get(url) ?? 0) + 1);
      queueMicrotask(() => released.add(url));
    },
    fetchImpl,
  });
  assert.equal(result.status, 'allowed');
  assert.deepEqual(fetched, ['https://same-turn.test/robots.txt', 'https://same-turn.test/news']);
});

// ---------------------------------------------------------------------------
// enforceAddRobots: the refusal/override policy
// ---------------------------------------------------------------------------

test('enforceAddRobots refuses a denial unless --force, and logs each status distinctly', () => {
  const denied: RobotsCheckResult = {
    status: 'denied',
    robotsUrl: 'https://blocked.test/robots.txt',
    rule: { kind: 'disallow', path: '/private/' },
  };
  const refusing: string[] = [];
  assert.throws(
    () => enforceAddRobots(denied, { url: 'https://blocked.test/news', log: refusing }),
    /refusing to add https:\/\/blocked\.test\/news/,
  );
  assert.equal(refusing.length, 0); // the refusal throws before any log line
  // --force override: proceeds with a warning, nothing thrown.
  const forced: string[] = [];
  enforceAddRobots(denied, { url: 'https://blocked.test/news', force: true, log: forced });
  assert.ok(forced.some((l) => /WARNING/.test(l) && /--force/.test(l)));
  // no-file vs unavailable vs allowed: each proceeds with its own line.
  const noFile: string[] = [];
  enforceAddRobots(
    { status: 'no-file', robotsUrl: 'https://a.test/robots.txt' },
    { url: 'https://a.test/x', log: noFile },
  );
  assert.ok(noFile.some((l) => /no robots\.txt/.test(l)));
  const unavailable: string[] = [];
  enforceAddRobots(
    { status: 'unavailable', robotsUrl: 'https://b.test/robots.txt', reason: 'HTTP 500' },
    { url: 'https://b.test/x', log: unavailable },
  );
  assert.ok(unavailable.some((l) => /WARNING/.test(l) && /HTTP 500/.test(l)));
  const allowed: string[] = [];
  enforceAddRobots(
    { status: 'allowed', robotsUrl: 'https://c.test/robots.txt', rule: null },
    { url: 'https://c.test/x', log: allowed },
  );
  assert.ok(allowed.some((l) => /allows crawling/.test(l)));
});

// ---------------------------------------------------------------------------
// add() integration: the gate runs before discovery/registration
// ---------------------------------------------------------------------------

test('add refuses a robots-denied site before discovery, with no partial registration', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const denyText = fixture('deny-all.txt');
  const stub = stubFetch((url) => {
    if (url === 'https://blocked.test/robots.txt') {
      return new Response(denyText, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://blocked.test/news', 'Blocked'),
      /refusing to add https:\/\/blocked\.test\/news/,
    );
    // The ONLY request made was the robots.txt check — no index fetch, no
    // discovery, no snapshot.
    assert.deepEqual(stub.fetched, ['https://blocked.test/robots.txt']);
    // The check went out with the actual crawler user agent.
    assert.equal(stub.uaBy['https://blocked.test/robots.txt'], DEFAULT_PLAIN_USER_AGENT);
    // No partial registration: no DB rows, no module file for the site.
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
    assert.deepEqual(db.prepare('SELECT section FROM sections').all(), []);
    assert.deepEqual(
      readdirSync(join(ROOT, 'sites')).filter((f) => f.startsWith('blocked')),
      [],
    );
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add --force overrides a robots denial and proceeds into discovery', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const denyText = fixture('deny-all.txt');
  const stub = stubFetch((url) => {
    if (url === 'https://forced.test/robots.txt') {
      return new Response(denyText, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    // Past the gate, the index fetch happens — the sentinel proves that
    // discovery started despite the denial.
    throw new Error(`SENTINEL_INDEX_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://forced.test/news', 'Forced', { force: true }),
      /SENTINEL_INDEX_FETCH https:\/\/forced\.test\/news/,
    );
    assert.deepEqual(stub.fetched, ['https://forced.test/robots.txt', 'https://forced.test/news']);
    // The override did not register anything either (the sentinel aborts).
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add evaluates the configured crawler user agent against targeted robots rules', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  config.backends.plain.user_agent = 'bad-crawler/2.0';
  const targetedText = fixture('targeted-crawler.txt');
  const stub = stubFetch((url) => {
    if (url === 'https://targeted.test/robots.txt') {
      return new Response(targetedText, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  try {
    await assert.rejects(
      add(db, config, 'https://targeted.test/news', 'Targeted'),
      /refusing to add https:\/\/targeted\.test\/news/,
    );
    assert.deepEqual(stub.fetched, ['https://targeted.test/robots.txt']);
    // The robots check went out with the CONFIGURED crawler UA, not the
    // built-in default.
    assert.equal(stub.uaBy['https://targeted.test/robots.txt'], 'bad-crawler/2.0');
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add proceeds when robots.txt explicitly allows the URL', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const allowText = fixture('allow-most.txt');
  const stub = stubFetch((url) => {
    if (url === 'https://open.test/robots.txt') {
      return new Response(allowText, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    throw new Error(`SENTINEL_INDEX_FETCH ${url}`);
  });
  try {
    await assert.rejects(add(db, config, 'https://open.test/news', 'Open'), /SENTINEL_INDEX_FETCH/);
    assert.deepEqual(stub.fetched, ['https://open.test/robots.txt', 'https://open.test/news', 'https://open.test/news']);
    assert.deepEqual(db.prepare('SELECT site FROM sites').all(), []);
  } finally {
    stub.restore();
    db.close();
    await removeTempDir(dir);
  }
});

test('add proceeds when robots.txt is missing (404) or unreachable (500)', async () => {
  // No robots file: no restrictions declared → proceed into discovery.
  const dirA = await makeTempDir();
  const { db: dbA, config: configA } = openTempDb(dirA, { engine: 'plain' });
  const stubA = stubFetch((url) => {
    if (url === 'https://nofile.test/robots.txt') return new Response('', { status: 404 });
    throw new Error(`SENTINEL_INDEX_FETCH ${url}`);
  });
  try {
    await assert.rejects(add(dbA, configA, 'https://nofile.test/news', 'No File'), /SENTINEL_INDEX_FETCH/);
    assert.deepEqual(stubA.fetched, ['https://nofile.test/robots.txt', 'https://nofile.test/news', 'https://nofile.test/news']);
  } finally {
    stubA.restore();
    dbA.close();
    await removeTempDir(dirA);
  }
  // Unreachable robots file: restrictions UNKNOWN → proceed with a warning.
  const dirB = await makeTempDir();
  const { db: dbB, config: configB } = openTempDb(dirB, { engine: 'plain' });
  const stubB = stubFetch((url) => {
    if (url === 'https://down.test/robots.txt') return new Response('oops', { status: 500 });
    throw new Error(`SENTINEL_INDEX_FETCH ${url}`);
  });
  try {
    await assert.rejects(add(dbB, configB, 'https://down.test/news', 'Down'), /SENTINEL_INDEX_FETCH/);
    assert.deepEqual(stubB.fetched, ['https://down.test/robots.txt', 'https://down.test/news', 'https://down.test/news']);
  } finally {
    stubB.restore();
    dbB.close();
    await removeTempDir(dirB);
  }
});
// ---------------------------------------------------------------------------
// Sitemap: directives — add-time capture, persistence, crawl-time consumption
// ---------------------------------------------------------------------------

test('parseSitemapDirectives extracts valid Sitemap URLs and drops everything else', () => {
  const text = [
    'User-agent: *',
    'Disallow: /admin/',
    '# Sitemap: https://commented.test/nope.txt', // comment-stripped → ignored
    'Sitemap: https://a.test/sitemap.xml',
    'sitemap:https://b.test/other.xml', // case-insensitive field, no space
    'Sitemap: https://c.test/sitemap,global.xml', // literal comma in URL preserved
    'Sitemap: https://d.test/x.xml', // separate directive line
    'Sitemap: https://d.test/y.xml', // separate directive line
    'Sitemap: https://e.test/x.xml https://e.test/y.xml', // two URLs on one line → dropped
    'Sitemap: ftp://f.test/sitemap.xml', // non-http scheme dropped
    'Sitemap: not-a-url', // unparseable dropped
    'Sitemap: https://a.test/sitemap.xml', // duplicate dropped
    'Sitemap: https://a.test/sitemap.xml?utm_source=x', // normalizes to the duplicate → dropped
    'Crawl-delay: 10',
  ].join('\n');
  assert.deepEqual(parseSitemapDirectives(text), [
    'https://a.test/sitemap.xml',
    'https://b.test/other.xml',
    'https://c.test/sitemap,global.xml',
    'https://d.test/x.xml',
    'https://d.test/y.xml',
  ]);
  // The allow-most fixture advertises exactly its one sitemap.
  assert.deepEqual(parseSitemapDirectives(fixture('allow-most.txt')), [
    'https://allow-most.test/sitemap.xml',
  ]);
});

test('checkAddRobots aggregates Sitemap directives across the redirect chain', async () => {
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === 'https://origin-a.test/robots.txt') {
      return new Response('User-agent: *\nDisallow:\nSitemap: https://origin-a.test/sitemap.xml\n', {
        status: 200,
      });
    }
    if (url === 'https://origin-a.test/news') {
      return new Response('', { status: 301, headers: { location: 'https://origin-b.test/news' } });
    }
    if (url === 'https://origin-b.test/robots.txt') {
      return new Response('User-agent: *\nSitemap: https://origin-b.test/sitemap-index.xml\n', {
        status: 200,
      });
    }
    if (url === 'https://origin-b.test/news') {
      return new Response('', { status: 200 });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  }) as typeof fetch;
  const result = await checkAddRobots({
    url: 'https://origin-a.test/news',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(result.status, 'allowed');
  // Both origins' directives, in fetch order, deduped.
  assert.deepEqual(result.sitemaps, [
    'https://origin-a.test/sitemap.xml',
    'https://origin-b.test/sitemap-index.xml',
  ]);
});

test('a denied check still carries the sitemaps it saw (--force proceeds with them)', async () => {
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === 'https://denied.test/robots.txt') {
      return new Response('User-agent: *\nDisallow: /\nSitemap: https://denied.test/sitemap.xml\n', {
        status: 200,
      });
    }
    return new Response('', { status: 200 });
  }) as typeof fetch;
  const result = await checkAddRobots({
    url: 'https://denied.test/news',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(result.status, 'denied');
  assert.deepEqual(result.sitemaps, ['https://denied.test/sitemap.xml']);
});

test('checkAddRobots returns no sitemaps when no robots.txt was readable', async () => {
  const fetchImpl = (async () => new Response('', { status: 404 })) as typeof fetch;
  const result = await checkAddRobots({
    url: 'https://nofile.test/news',
    userAgent: 'rssify-crawler/1.0',
    fetchImpl,
  });
  assert.equal(result.status, 'no-file');
  assert.deepEqual(result.sitemaps, []);
});

const hintsUrlset =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
  '<url><loc>https://hints.test/news/2026/08/01/alpha</loc><lastmod>2026-08-01</lastmod></url>' +
  '<url><loc>https://hints.test/news/2026/08/02/beta</loc><lastmod>2026-08-02</lastmod></url>' +
  '<url><loc>https://hints.test/news/2026/08/03/gamma</loc><lastmod>2026-08-03</lastmod></url>' +
  '</urlset>';

test('add captures advertised sitemaps, persists them, and later discovery runs without a robots fetch', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const robotsText =
    'User-agent: *\nDisallow:\nSitemap: https://hints.test/custom-sitemap.xml\n';
  const indexHtml =
    '<html><head><title>Hints</title></head><body><p>Latest news</p>' +
    '<a href="/news/2026/08/03/gamma">Gamma headline for the listing page</a>' +
    '</body></html>';
  const articleHtml =
    '<html><head><title>Gamma</title></head><body><article><p>Gamma body text for the parse validation run.</p></article></body></html>';
  const stub = stubFetch((url) => {
    if (url === 'https://hints.test/robots.txt') {
      return new Response(robotsText, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url === 'https://hints.test/news') {
      // Serves BOTH the gate's redirect probe and the add snapshot.
      return new Response(indexHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === 'https://hints.test/custom-sitemap.xml') {
      return new Response(hintsUrlset, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (url === 'https://hints.test/news/2026/08/03/gamma') {
      return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let siteId = '';
  try {
    const result = await add(db, config, 'https://hints.test/news', 'Hints');
    siteId = result.site;
    // The add-time log records the captured directives.
    assert.ok(
      result.log.some((l) => /advertised sitemap URL\(s\) captured/.test(l) && /custom-sitemap\.xml/.test(l)),
    );
    // Registration-time discovery went through the advertised sitemap
    // (early success — no conventional probes during the dry run, no second
    // robots fetch). The bounded inventory pass afterwards probes the
    // conventional candidates to record their verification state.
    assert.deepEqual(stub.fetched, [
      'https://hints.test/robots.txt', // add-time gate
      'https://hints.test/news', // the gate's redirect probe
      'https://hints.test/news', // the add snapshot
      'https://hints.test/custom-sitemap.xml', // dry-run discovery via the hint
      'https://hints.test/news/2026/08/03/gamma', // dry-run parse validation
      'https://hints.test/sitemap.xml', // inventory verification
      'https://hints.test/sitemap_index.xml',
      'https://hints.test/wp-sitemap.xml',
    ]);
    // The site is registered with the hints persisted in config_json.
    const row = getSite(db, siteId);
    assert.ok(row);
    assert.deepEqual(advertisedSitemapUrls(JSON.parse(row.config_json)), [
      'https://hints.test/custom-sitemap.xml',
    ]);
    stub.restore(); // hand the global fetch back before the second recorder

    // LATER (runtime-shaped) discovery: the persisted config drives the
    // hint — robots.txt is NEVER re-fetched at crawl time.
    const sec = getSection(db, siteId, 'news');
    assert.ok(sec);
    const stub2 = stubFetch((url) => {
      if (url === 'https://hints.test/custom-sitemap.xml') {
        return new Response(hintsUrlset, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
    });
    try {
      const scraper = createGenericScraper(siteId);
      const items = await scraper.discover(
        {
          logger: { info() {}, warn() {}, error() {}, debug() {} },
          config: JSON.parse(row.config_json) as Record<string, unknown>,
          kv: { async get() { return null; }, async set() {}, async del() {} },
          engine: 'plain',
          discoverMax: 100,
          follow: true,
          followDepth: 3,
          followUntil404: false,
          waitMs: 0,
        },
        buildBackends(config),
        { section: sec.section, indexUrl: sec.index_url },
      );
      assert.deepEqual(
        items.map((i) => i.url),
        [
          'https://hints.test/news/2026/08/03/gamma', // newest lastmod first
          'https://hints.test/news/2026/08/02/beta',
          'https://hints.test/news/2026/08/01/alpha',
        ],
      );
      assert.deepEqual(stub2.fetched, ['https://hints.test/custom-sitemap.xml']);
    } finally {
      stub2.restore();
    }
  } finally {
    stub.restore();
    // Clean up the module + sidecar files add() wrote into the (git-ignored)
    // sites/ tree.
    if (siteId) {
      rmSync(join(ROOT, 'sites', `${siteId}.ts`), { force: true });
      rmSync(join(ROOT, 'sites', `${siteId}.config.json`), { force: true });
    }
    db.close();
    await removeTempDir(dir);
  }
});

test('Mode B add uses persisted advertised sitemaps when the current robots fetch has none', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  let includeHint = true;
  const siteUrl = 'https://modeb.test';
  const customSitemap =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    `<url><loc>${siteUrl}/news/2026/08/01/alpha</loc></url>` +
    `<url><loc>${siteUrl}/news/2026/08/02/beta</loc></url>` +
    `<url><loc>${siteUrl}/news/2026/08/03/gamma</loc></url>` +
    `<url><loc>${siteUrl}/news2/2026/08/04/delta</loc></url>` +
    `<url><loc>${siteUrl}/news2/2026/08/05/epsilon</loc></url>` +
    `<url><loc>${siteUrl}/news2/2026/08/06/zeta</loc></url>` +
    '</urlset>';
  const indexHtml =
    '<html><head><title>Section</title></head><body><p>Latest news</p></body></html>';
  const articleHtml = (name: string) =>
    `<html><head><title>${name}</title></head><body><article><p>${name} body text for the parse validation run.</p></article></body></html>`;
  const stub = stubFetch((url) => {
    if (url === `${siteUrl}/robots.txt`) {
      const robots = includeHint
        ? 'User-agent: *\nDisallow:\nSitemap: https://modeb.test/custom-sitemap.xml\n'
        : 'User-agent: *\nDisallow:\n';
      return new Response(robots, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url === `${siteUrl}/news` || url === `${siteUrl}/news2`) {
      return new Response(indexHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === `${siteUrl}/custom-sitemap.xml`) {
      return new Response(customSitemap, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    const articleMatch = url.match(/^https:\/\/modeb\.test\/news2?\/2026\/08\/0[1-6]\/([a-z]+)$/);
    if (articleMatch) {
      return new Response(articleHtml(articleMatch[1]), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let siteId = '';
  try {
    const first = await add(db, config, `${siteUrl}/news`, 'Mode B');
    siteId = first.site;
    const persistedAfterFirst = getSite(db, siteId);
    assert.ok(persistedAfterFirst);
    assert.deepEqual(advertisedSitemapUrls(JSON.parse(persistedAfterFirst.config_json)), [
      `${siteUrl}/custom-sitemap.xml`,
    ]);

    includeHint = false;
    stub.fetched.length = 0;
    const second = await add(db, config, `${siteUrl}/news2`);
    assert.equal(second.newDomain, false);
    assert.equal(second.section, 'news2');
    assert.equal(stub.fetched[0], `${siteUrl}/robots.txt`);
    assert.ok(stub.fetched.includes(`${siteUrl}/custom-sitemap.xml`));
    // The dry run used the persisted advertised source (candidates=1 for
    // this section); the conventional probes are the bounded inventory
    // pass, not a substitution of an unselected runtime source.
    assert.ok(
      second.log.some((line) => line.includes('custom-sitemap.xml') && line.includes('candidates=3')),
    );
    assert.ok(
      stub.fetched.some((url) => url.startsWith(`${siteUrl}/news2/2026/08/`)),
    );

    const persistedAfterSecond = getSite(db, siteId);
    assert.ok(persistedAfterSecond);
    assert.deepEqual(advertisedSitemapUrls(JSON.parse(persistedAfterSecond.config_json)), [
      `${siteUrl}/custom-sitemap.xml`,
    ]);
  } finally {
    stub.restore();
    if (siteId) {
      rmSync(join(ROOT, 'sites', `${siteId}.ts`), { force: true });
      rmSync(join(ROOT, 'sites', `${siteId}.config.json`), { force: true });
    }
    db.close();
    await removeTempDir(dir);
  }
});

test('Mode B add validates and persists the merged config with persisted extract settings winning', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const siteUrl = 'https://modebextract.test';
  const customSitemap =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    `<url><loc>${siteUrl}/news/2026/08/01/alpha</loc></url>` +
    `<url><loc>${siteUrl}/news/2026/08/02/beta</loc></url>` +
    `<url><loc>${siteUrl}/news/2026/08/03/gamma</loc></url>` +
    `<url><loc>${siteUrl}/news2/2026/08/04/delta</loc></url>` +
    `<url><loc>${siteUrl}/news2/2026/08/05/epsilon</loc></url>` +
    `<url><loc>${siteUrl}/news2/2026/08/06/zeta</loc></url>` +
    '</urlset>';
  const indexHtml =
    '<html><head><title>Section</title></head><body><p>Latest news</p></body></html>';
  const articleHtml = (name: string) =>
    `<html><head><title>${name}</title></head><body><article><p>${name} body text for the parse validation run.</p></article></body></html>`;
  let includeHint = true;
  const stub = stubFetch((url) => {
    if (url === `${siteUrl}/robots.txt`) {
      const robots = includeHint
        ? `User-agent: *\nDisallow:\nSitemap: ${siteUrl}/custom-sitemap.xml\n`
        : 'User-agent: *\nDisallow:\n';
      return new Response(robots, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url === `${siteUrl}/news` || url === `${siteUrl}/news2`) {
      return new Response(indexHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url === `${siteUrl}/custom-sitemap.xml`) {
      return new Response(customSitemap, {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      });
    }
    const articleMatch = url.match(/^https:\/\/modebextract\.test\/news2?\/2026\/08\/0[1-6]\/([a-z]+)$/);
    if (articleMatch) {
      return new Response(articleHtml(articleMatch[1]), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let siteId = '';
  try {
    const first = await add(db, config, `${siteUrl}/news`, 'Mode B Extract');
    siteId = first.site;
    const site = getSite(db, siteId);
    assert.ok(site);
    const stored = JSON.parse(site.config_json) as Record<string, unknown>;
    const storedExtract = stored.extract as Record<string, unknown>;
    updateSiteConfig(
      db,
      siteId,
      JSON.stringify({
        ...stored,
        extract: { ...storedExtract, max: 1, follow: false, followDepth: 0 },
      }),
    );
    const sidecarPath = join(ROOT, 'sites', `${siteId}.config.json`);
    const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as Record<string, unknown>;
    sidecar.extract = { ...(sidecar.extract as Record<string, unknown>), stale: true };
    writeFileSync(sidecarPath, JSON.stringify(sidecar), 'utf8');

    includeHint = false;
    stub.fetched.length = 0;
    const second = await add(db, config, `${siteUrl}/news2`);
    assert.ok(
      second.log.some((line) => line.includes('custom-sitemap.xml') && line.includes('candidates=1')),
    );

    const after = getSite(db, siteId);
    assert.ok(after);
    const persisted = JSON.parse(after.config_json) as Record<string, unknown>;
    const persistedExtract = persisted.extract as Record<string, unknown>;
    assert.equal(persistedExtract.max, 1);
    assert.equal(persistedExtract.follow, false);
    assert.equal(persistedExtract.followDepth, 0);
    assert.equal(persistedExtract.stale, true);
    assert.deepEqual(advertisedSitemapUrls(persisted), [`${siteUrl}/custom-sitemap.xml`]);
  } finally {
    stub.restore();
    if (siteId) {
      rmSync(join(ROOT, 'sites', `${siteId}.ts`), { force: true });
      rmSync(join(ROOT, 'sites', `${siteId}.config.json`), { force: true });
    }
    db.close();
    await removeTempDir(dir);
  }
});

test('add with no Sitemap directives registers the site without advertised-hint config', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir, { engine: 'plain' });
  const indexHtml =
    '<html><head><title>Plain</title></head><body><p>Latest news</p>' +
    '<a href="/news/2026/08/01/alpha">Alpha headline for the listing page</a>' +
    '<a href="/news/2026/08/02/beta">Beta headline for the listing page</a>' +
    '<a href="/news/2026/08/03/gamma">Gamma headline for the listing page</a>' +
    '</body></html>';
  const articleHtml = (name: string) =>
    `<html><head><title>${name}</title></head><body><article><p>${name} body text for the parse validation run.</p></article></body></html>`;
  const stub = stubFetch((url) => {
    if (url === 'https://plainhints.test/robots.txt') {
      return new Response('User-agent: *\nDisallow:\n', { status: 200 });
    }
    if (url === 'https://plainhints.test/news') {
      // Serves the gate's redirect probe, the add snapshot, and listing discovery.
      return new Response(indexHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (
      url === 'https://plainhints.test/sitemap.xml' ||
      url === 'https://plainhints.test/sitemap_index.xml' ||
      url === 'https://plainhints.test/wp-sitemap.xml'
    ) {
      return new Response('', { status: 404 });
    }
    const articleMatch = url.match(/^https:\/\/plainhints\.test\/news\/2026\/08\/0[1-3]\/([a-z]+)$/);
    if (articleMatch) {
      return new Response(articleHtml(articleMatch[1]), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`SENTINEL_UNEXPECTED_FETCH ${url}`);
  });
  let siteId = '';
  try {
    const result = await add(db, config, 'https://plainhints.test/news', 'Plain');
    siteId = result.site;
    // The robots gate runs first, before any discovery fetch.
    assert.deepEqual(stub.fetched.slice(0, 3), [
      'https://plainhints.test/robots.txt',
      'https://plainhints.test/news',
      'https://plainhints.test/news',
    ]);
    assert.deepEqual(stub.fetched.slice(3, 6), [
      'https://plainhints.test/sitemap.xml',
      'https://plainhints.test/sitemap_index.xml',
      'https://plainhints.test/wp-sitemap.xml',
    ]);
    const row = getSite(db, siteId);
    assert.ok(row);
    const stored = JSON.parse(row.config_json) as Record<string, unknown>;
    const discovery = stored['discovery'];
    assert.ok(
      !discovery ||
        typeof discovery !== 'object' ||
        Array.isArray(discovery) ||
        !Object.prototype.hasOwnProperty.call(discovery, 'sitemaps'),
    );
    assert.deepEqual(advertisedSitemapUrls(stored), []);
  } finally {
    stub.restore();
    if (siteId) {
      rmSync(join(ROOT, 'sites', `${siteId}.ts`), { force: true });
      rmSync(join(ROOT, 'sites', `${siteId}.config.json`), { force: true });
    }
    db.close();
    await removeTempDir(dir);
  }
});

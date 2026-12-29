import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ArticleDeferredError,
  createArticleWaitBudget,
  withArticleCooldown,
  withArticleRetry,
} from '../src/backends/article-retry.ts';
import { buildBackends } from '../src/backends/index.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import type { Backends, SitemapBackoffStore } from '../src/contract.ts';
import { withRateLimit } from '../src/scraper.ts';
import type { Logger } from '../src/logger.ts';

const BASE = 1_700_000_000_000;
const articleUrl = 'https://publisher.test/news/article';
const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger;
type SyncCooldownStore = SitemapBackoffStore & { notBeforeSync(host: string): number };

function createMemoryCooldownStore(): SyncCooldownStore {
  const deadlines = new Map<string, number>();
  return {
    async notBefore(host) {
      return deadlines.get(host) ?? 0;
    },
    notBeforeSync(host) {
      return deadlines.get(host) ?? 0;
    },
    async setNotBefore(host, notBeforeMs) {
      deadlines.set(host, Math.max(deadlines.get(host) ?? 0, notBeforeMs));
    },
  };
}


for (const scenario of [
  { name: '429 then success', statuses: [429, 200], header: '2', delay: 2_000, final: 200 },
  { name: 'persistent 429', statuses: [429, 429], delay: 5_000, final: 429 },
  { name: 'Retry-After exceeds wait budget', statuses: [429], header: '60', final: 429 },
  { name: 'non-429 error', statuses: [503], final: 503 },
]) {
  test(scenario.name, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    t.mock.timers.setTime(BASE);
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      assert.equal(url, articleUrl);
      const status = scenario.statuses[calls++];
      assert.ok(status, 'unexpected extra request');
      return new Response('article html', {
        status,
        headers: scenario.header ? { 'Retry-After': scenario.header } : {},
      });
    });
    const backends = withArticleRetry(buildBackends(DEFAULT_CONFIG), {
      cooldown: createMemoryCooldownStore(),
      url: articleUrl,
      budget: createArticleWaitBudget(),
    });
    const request = backends.plain.fetch(articleUrl);
    const checked = scenario.final === 200
      ? request.then((html) => assert.equal(html, 'article html'))
      : scenario.final === 429
        ? assert.rejects(
            request,
            (err: unknown) =>
              err instanceof ArticleDeferredError && err.reason === 'throttle',
          )
        : assert.rejects(request, { status: scenario.final });

    if (scenario.delay !== undefined) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(scenario.delay - 1);
      assert.equal(calls, 1);
      t.mock.timers.tick(1);
    }
    await checked;
    assert.equal(calls, scenario.statuses.length);
  });
}

type DispatchOpts = {
  dispatchGate?: <T>(start: () => Promise<T>) => Promise<T>;
};

function fakeBackends(overrides: {
  plain?: (url: string, opts?: DispatchOpts) => Promise<string>;
  camofox?: (url: string, opts?: DispatchOpts) => Promise<string>;
  firecrawl?: (
    url: string,
    opts?: DispatchOpts,
  ) => Promise<{ html: string; metadata?: Record<string, unknown> }>;
}): Backends {
  return {
    plain: { fetch: overrides.plain ?? (async () => { throw new Error('unused plain'); }) },
    camofox: {
      fetch: overrides.camofox ?? (async () => { throw new Error('unused camofox'); }),
    },
    firecrawl: {
      scrape: overrides.firecrawl ?? (async () => { throw new Error('unused firecrawl'); }),
    },
  } as unknown as Backends;
}

test('article 429 cooldown is rechecked after pacing for a concurrent same-host request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  const dispatches: { url: string; at: number }[] = [];
  const base = fakeBackends({
    plain: async (url) => {
      dispatches.push({ url, at: Date.now() });
      if (url === articleUrl && dispatches.length === 1) {
        throw Object.assign(new Error(`plain fetch ${url} -> 429`), {
          status: 429,
          retryAfterMs: 10_000,
        });
      }
      return 'article html';
    },
  });

  const pacedBudget = createArticleWaitBudget();
  const paced = withRateLimit(
    withArticleCooldown(base, { cooldown, url: articleUrl, budget: pacedBudget }),
    { lowerMs: 5_000, upperMs: 5_000 },
    'site',
    noopLogger,
  );
  const pacedArticle = withArticleRetry(paced, {
    cooldown,
    url: articleUrl,
    budget: pacedBudget,
  });
  const unpacedArticle = withArticleRetry(base, {
    cooldown,
    url: articleUrl,
    budget: createArticleWaitBudget(),
  });

  const second = pacedArticle.plain.fetch(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dispatches.length, 0, 'second request is still in its pacing delay');

  const first = unpacedArticle.plain.fetch(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(dispatches, [{ url: articleUrl, at: BASE }]);

  t.mock.timers.tick(4_999);
  assert.equal(dispatches.length, 1, 'paced request must not send inside the cooldown window');
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dispatches.length, 1, 'cooldown gate waits for the deadline after pacing');
  t.mock.timers.tick(5_000);
  await Promise.all([first, second]);

  assert.equal(dispatches.length, 3);
  assert.deepEqual(
    dispatches.map((d) => d.at),
    [BASE, BASE + 10_000, BASE + 10_000],
  );
});

test('all article engines observe the cooldown gate after pacing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  await cooldown.setNotBefore('publisher.test', BASE + 10_000);
  const dispatches: { engine: string; at: number }[] = [];
  const base = fakeBackends({
    camofox: async (_url, opts) => {
      const run = async () => {
        dispatches.push({ engine: 'camofox', at: Date.now() });
        return 'camo';
      };
      return opts?.dispatchGate ? opts.dispatchGate(run) : run();
    },
    firecrawl: async (_url, opts) => {
      const run = async () => {
        dispatches.push({ engine: 'firecrawl', at: Date.now() });
        return { html: 'fc' };
      };
      return opts?.dispatchGate ? opts.dispatchGate(run) : run();
    },
  });
  const budget = createArticleWaitBudget();
  const paced = withRateLimit(
    withArticleCooldown(base, { cooldown, url: articleUrl, budget }),
    { lowerMs: 5_000, upperMs: 5_000 },
    'site',
    noopLogger,
  );
  const camo = paced.camofox.fetch(articleUrl);
  const fire = paced.firecrawl.scrape(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dispatches.length, 0);
  t.mock.timers.tick(5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dispatches.length, 0, 'non-plain engines must wait past their pacing delay');
  t.mock.timers.tick(5_000);
  await Promise.all([camo, fire]);
  assert.deepEqual(dispatches, [
    { engine: 'camofox', at: BASE + 10_000 },
    { engine: 'firecrawl', at: BASE + 10_000 },
  ]);
});

test('article cooldown is per destination host and long delay defers without dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  const calls: string[] = [];
  const base = fakeBackends({
    plain: async (url) => {
      calls.push(url);
      if (url === 'https://throttled.test/a') {
        throw Object.assign(new Error(`plain fetch ${url} -> 429`), {
          status: 429,
          retryAfterMs: 60_000,
        });
      }
      return 'other html';
    },
  });
  const wrappedA = withArticleRetry(base, {
    cooldown,
    url: 'https://throttled.test/a',
    budget: createArticleWaitBudget(),
  });
  const wrappedB = withArticleRetry(base, {
    cooldown,
    url: 'https://independent.test/b',
    budget: createArticleWaitBudget(),
  });

  await assert.rejects(
    wrappedA.plain.fetch('https://throttled.test/a'),
    (err: unknown) =>
      err instanceof ArticleDeferredError && err.reason === 'throttle',
  );
  assert.deepEqual(calls, ['https://throttled.test/a']);
  assert.equal(await cooldown.notBefore('throttled.test'), BASE + 60_000);

  await assert.rejects(
    wrappedA.plain.fetch('https://throttled.test/a'),
    (err: unknown) => err instanceof ArticleDeferredError,
  );
  assert.deepEqual(calls, ['https://throttled.test/a'], 'deferred request must not dispatch again');

  assert.equal(await wrappedB.plain.fetch('https://independent.test/b'), 'other html');
  assert.deepEqual(calls, ['https://throttled.test/a', 'https://independent.test/b']);
});

test('article retry only covers the destination article URL, never caption requests', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  const calls: string[] = [];
  const base = fakeBackends({
    plain: async (url) => {
      calls.push(url);
      if (url === 'https://www.youtube.com/api/timedtext?v=abc') {
        throw Object.assign(new Error(`plain fetch ${url} -> 429`), {
          status: 429,
          retryAfterMs: 5_000,
        });
      }
      return 'article html';
    },
  });
  const wrapped = withArticleRetry(base, {
    cooldown,
    url: 'https://www.youtube.com/watch?v=abc',
    budget: createArticleWaitBudget(),
  });

  await assert.rejects(
    wrapped.plain.fetch('https://www.youtube.com/api/timedtext?v=abc'),
    { status: 429 },
  );
  assert.deepEqual(calls, ['https://www.youtube.com/api/timedtext?v=abc']);
  assert.equal(await cooldown.notBefore('www.youtube.com'), 0);
  assert.equal(
    await wrapped.plain.fetch('https://www.youtube.com/watch?v=abc'),
    'article html',
  );
  assert.deepEqual(calls, [
    'https://www.youtube.com/api/timedtext?v=abc',
    'https://www.youtube.com/watch?v=abc',
  ]);
});


test('Camofox article 429 publishes the host cooldown before delayed tab cleanup', async (t) => {
  const { CamofoxBackend } = await import('../src/backends/camofox.ts');
  const cfg = structuredClone(DEFAULT_CONFIG.backends.camofox);
  cfg.base_url = 'http://browser.test:9377';
  const backend = new CamofoxBackend(cfg);
  const calls: string[] = [];
  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (String(url).endsWith('/tabs')) return Response.json({ tabId: 'tab1' });
    if (String(url).endsWith('/evaluate')) {
      return Response.json({ result: { html: '<html>429 page</html>', status: 429 } });
    }
    if (init?.method === 'DELETE') {
      await deleteGate;
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const cooldown = createMemoryCooldownStore();
  const gated = withArticleCooldown(
    { ...fakeBackends({}), camofox: { fetch: (u, o) => backend.fetch(u, o) } } as Backends,
    { cooldown, url: articleUrl, budget: createArticleWaitBudget() },
  );
  const request = gated.camofox.fetch(articleUrl);
  const checked = assert.rejects(
    request,
    (err: unknown) => err instanceof Error && (err as { status?: number }).status === 429,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(calls.some((call) => call.startsWith('DELETE ')));
  assert.ok((await cooldown.notBefore('publisher.test')) > Date.now());
  releaseDelete();
  await checked;
  assert.equal(calls.filter((call) => call.startsWith('POST') && call.endsWith('/tabs')).length, 1);
});


test('Camofox terminal 429 after slow cleanup still defers without restarting cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const { CamofoxBackend } = await import('../src/backends/camofox.ts');
  const cfg = structuredClone(DEFAULT_CONFIG.backends.camofox);
  cfg.base_url = 'http://browser.test:9377';
  const backend = new CamofoxBackend(cfg);
  let tabs = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/tabs')) {
      tabs += 1;
      return Response.json({ tabId: `tab${tabs}` });
    }
    if (String(url).endsWith('/evaluate')) {
      return Response.json({ result: { html: '<html>429 page</html>', status: 429 } });
    }
    if (init?.method === 'DELETE') {
      await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const cooldown = createMemoryCooldownStore();
  const budget = createArticleWaitBudget();
  const wrapped = withArticleRetry(
    withArticleCooldown(
      { ...fakeBackends({}), camofox: { fetch: (u, o) => backend.fetch(u, o) } } as Backends,
      { cooldown, url: articleUrl, budget },
    ),
    { cooldown, url: articleUrl, budget },
  );
  const request = wrapped.camofox.fetch(articleUrl);
  const checked = assert.rejects(
    request,
    (err: unknown) =>
      err instanceof ArticleDeferredError && err.reason === 'throttle',
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(await cooldown.notBefore('publisher.test'), BASE + 5_000);
  t.mock.timers.tick(6_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(tabs, 2);
  assert.equal(await cooldown.notBefore('publisher.test'), BASE + 11_000);
  t.mock.timers.tick(6_000);
  await checked;
  assert.equal(tabs, 2);
  assert.equal(await cooldown.notBefore('publisher.test'), BASE + 11_000);
});

test('Camofox non-article fetchWithStatus returns a publisher 429 status', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/tabs')) return Response.json({ tabId: 'tab1' });
    if (String(url).endsWith('/evaluate')) {
      return Response.json({ result: { html: '<html>429 page</html>', status: 429 } });
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error(`unexpected fetch ${url}`);
  });
  const cfg = structuredClone(DEFAULT_CONFIG.backends.camofox);
  cfg.base_url = 'http://browser.test:9377';
  const backend = new (await import('../src/backends/camofox.ts')).CamofoxBackend(cfg);
  assert.deepEqual(await backend.fetchWithStatus(articleUrl), {
    html: '<html>429 page</html>',
    status: 429,
  });
  assert.equal(await backend.fetch(articleUrl), '<html>429 page</html>');
});


test('unmatched requests through the article wrapper keep non-article response contracts', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/v2/scrape')) {
      return Response.json({
        data: { html: '<p>429 page</p>', metadata: { statusCode: 429 } },
      });
    }
    if (String(url).endsWith('/tabs')) return Response.json({ tabId: 'tab1' });
    if (String(url).endsWith('/evaluate')) {
      return Response.json({ result: { html: '<html>429 page</html>', status: 429 } });
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error(`unexpected fetch ${url}`);
  });
  const camoCfg = structuredClone(DEFAULT_CONFIG.backends.camofox);
  camoCfg.base_url = 'http://browser.test:9377';
  const { CamofoxBackend } = await import('../src/backends/camofox.ts');
  const { FirecrawlBackend } = await import('../src/backends/firecrawl.ts');
  const gated = withArticleCooldown(
    {
      ...fakeBackends({}),
      camofox: { fetch: (u, o) => new CamofoxBackend(camoCfg).fetch(u, o) },
      firecrawl: {
        scrape: (u, o) =>
          new FirecrawlBackend(structuredClone(DEFAULT_CONFIG.backends.firecrawl)).scrape(u, o),
      },
    } as Backends,
    { cooldown: createMemoryCooldownStore(), url: articleUrl, budget: createArticleWaitBudget() },
  );
  const otherUrl = 'https://publisher.test/news/other';
  assert.equal(await gated.camofox.fetch(otherUrl), '<html>429 page</html>');
  const fc = await gated.firecrawl.scrape(otherUrl);
  assert.equal(fc.html, '<p>429 page</p>');
  assert.equal(fc.metadata?.statusCode, 429);
});

test('Camofox makes no request without a URL and works with an explicit URL and no key', async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(`${init.method} ${url}`);
    assert.equal(new Headers(init.headers).has('authorization'), false);
    if (url.endsWith('/tabs')) return Response.json({ tabId: 'tab' });
    if (url.endsWith('/evaluate')) return Response.json({ result: { html: '<p>article</p>', status: 200 } });
    return new Response(null, { status: 204 });
  });
  const config = structuredClone(DEFAULT_CONFIG);
  await assert.rejects(buildBackends(config).camofox.fetch(articleUrl), /Camofox is not configured/);
  assert.deepEqual(requests, []);

  config.backends.camofox.base_url = 'http://browser.test:9377';
  assert.equal(await buildBackends(config).camofox.fetch(articleUrl), '<p>article</p>');
  assert.deepEqual(requests, [
    'POST http://browser.test:9377/tabs',
    'POST http://browser.test:9377/tabs/tab/evaluate',
    'DELETE http://browser.test:9377/tabs/tab?userId=rssify',
  ]);
});

test('Camofox dispatch preserves a path-prefixed base URL and rejects unusable ones', async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    if (url.endsWith('/tabs')) return Response.json({ tabId: 'tab' });
    if (url.endsWith('/evaluate')) return Response.json({ result: { html: '<p>article</p>', status: 200 } });
    return new Response(null, { status: 204 });
  });
  const config = structuredClone(DEFAULT_CONFIG);
  config.backends.camofox.base_url = 'http://browser.test:9377/proxy/';
  assert.equal(await buildBackends(config).camofox.fetch(articleUrl), '<p>article</p>');
  assert.deepEqual(requests, [
    'http://browser.test:9377/proxy/tabs',
    'http://browser.test:9377/proxy/tabs/tab/evaluate',
    'http://browser.test:9377/proxy/tabs/tab?userId=rssify',
  ]);
  requests.length = 0;
  config.backends.camofox.base_url = 'http://browser.test:9377/proxy#fragment';
  await assert.rejects(buildBackends(config).camofox.fetch(articleUrl), /Camofox is not configured/);
  assert.deepEqual(requests, []);
});

test('article cooldown gate matches normalized destination URLs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  await cooldown.setNotBefore('publisher.test', BASE + 10_000);
  const dispatches: number[] = [];
  const base = fakeBackends({
    firecrawl: async (_url, opts) => {
      const run = async () => {
        dispatches.push(Date.now());
        return { html: 'cleaned' };
      };
      return opts?.dispatchGate ? opts.dispatchGate(run) : run();
    },
  });
  const gated = withArticleCooldown(base, {
    cooldown,
    url: 'https://publisher.test/news/article?utm_source=feed',
    budget: createArticleWaitBudget(),
  });
  const pending = gated.firecrawl.scrape('https://publisher.test/news/article');
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(9_999);
  assert.equal(dispatches.length, 0);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(dispatches, [BASE + 10_000]);
});

test('article inline wait budget is absolute across later cooldown extensions', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  let calls = 0;
  const base = fakeBackends({
    plain: async (url) => {
      calls += 1;
      throw Object.assign(new Error(`plain fetch ${url} -> 429`), {
        status: 429,
        retryAfterMs: 25_000,
      });
    },
  });
  const wrapped = withArticleRetry(base, {
    cooldown,
    url: articleUrl,
    budget: createArticleWaitBudget(),
  });
  const request = wrapped.plain.fetch(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(20_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await cooldown.setNotBefore('publisher.test', BASE + 45_000);
  t.mock.timers.tick(5_000);
  await assert.rejects(request, (err: unknown) => err instanceof ArticleDeferredError);
  assert.equal(calls, 1);
  assert.equal(await cooldown.notBefore('publisher.test'), BASE + 45_000);
});


test('a 30-second Retry-After after pacing still retries inline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  let calls = 0;
  const base = fakeBackends({
    plain: async (url) => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error(`plain fetch ${url} -> 429`), {
          status: 429,
          retryAfterMs: 30_000,
        });
      }
      return 'article html';
    },
  });
  const budget = createArticleWaitBudget();
  const paced = withRateLimit(
    withArticleCooldown(base, { cooldown, url: articleUrl, budget }),
    { lowerMs: 5_000, upperMs: 5_000 },
    'site',
    noopLogger,
  );
  const wrapped = withArticleRetry(paced, { cooldown, url: articleUrl, budget });
  const request = wrapped.plain.fetch(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(await cooldown.notBefore('publisher.test'), BASE + 35_000);
  t.mock.timers.tick(29_999);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5_000);
  assert.equal(await request, 'article html');
  assert.equal(calls, 2);
});


test('a concurrent longer cooldown written during a zero-delay 429 defers with the effective deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  let storedDeadline = 0;
  const racingStore: SyncCooldownStore = {
    async notBefore() {
      return 0;
    },
    notBeforeSync() {
      return storedDeadline;
    },
    async setNotBefore(_host, notBeforeMs) {
      storedDeadline = Math.max(BASE + 60_000, notBeforeMs);
    },
  };
  let calls = 0;
  const base = fakeBackends({
    plain: async (url) => {
      calls += 1;
      throw Object.assign(new Error(`plain fetch ${url} -> 429`), {
        status: 429,
        retryAfterMs: 0,
      });
    },
  });
  const wrapped = withArticleRetry(base, {
    cooldown: racingStore,
    url: articleUrl,
    budget: createArticleWaitBudget(),
  });
  await assert.rejects(
    wrapped.plain.fetch(articleUrl),
    (err: unknown) => err instanceof ArticleDeferredError && err.retryAfterMs === 60_000,
  );
  assert.equal(calls, 1);
});


test('the dispatch gate rejects a run-exhausted destination before dispatch', async () => {
  let dispatches = 0;
  const base = fakeBackends({
    plain: async () => {
      dispatches++;
      return 'article html';
    },
    camofox: async (_url, opts) => {
      const run = async () => {
        dispatches++;
        return 'camo html';
      };
      return opts?.dispatchGate ? opts.dispatchGate(run) : run();
    },
    firecrawl: async (_url, opts) => {
      const run = async () => {
        dispatches++;
        return { html: 'fire html' };
      };
      return opts?.dispatchGate ? opts.dispatchGate(run) : run();
    },
  });
  const cooldown = createMemoryCooldownStore();
  const gated = withArticleRetry(
    withArticleCooldown(base, {
      cooldown,
      url: articleUrl,
      budget: createArticleWaitBudget(),
      isExhaustedUrl: (url) => url === articleUrl,
    }),
    { cooldown, url: articleUrl, budget: createArticleWaitBudget() },
  );
  for (const request of [
    gated.plain.fetch(articleUrl),
    gated.camofox.fetch(articleUrl),
    gated.firecrawl.scrape(articleUrl),
  ]) {
    await assert.rejects(
      request,
      (err: unknown) =>
        err instanceof ArticleDeferredError &&
        err.reason === 'exhausted' &&
        err.dispatched === false &&
        !/429|cooldown|retry after/i.test(err.message),
    );
  }
  assert.equal(dispatches, 0);
});

test('dispatch gate rechecks run exhaustion after waiting for host cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  await cooldown.setNotBefore('publisher.test', BASE + 1_000);
  let exhausted = false;
  let dispatches = 0;
  const base = fakeBackends({
    plain: async () => {
      dispatches++;
      return 'article html';
    },
  });
  const gated = withArticleCooldown(base, {
    cooldown,
    url: articleUrl,
    budget: createArticleWaitBudget(),
    isExhaustedUrl: () => exhausted,
  });
  const request = gated.plain.fetch(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dispatches, 0);
  exhausted = true;
  t.mock.timers.tick(1_000);
  await assert.rejects(
    request,
    (err: unknown) =>
      err instanceof ArticleDeferredError &&
      err.reason === 'exhausted' &&
      err.dispatched === false,
  );
  assert.equal(dispatches, 0);
});

test('article retry covers camofox and firecrawl publisher 429s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const cooldown = createMemoryCooldownStore();
  let camoAttempts = 0;
  let fireAttempts = 0;
  const base = fakeBackends({
    camofox: async () => {
      camoAttempts += 1;
      if (camoAttempts === 1) {
        throw Object.assign(new Error('camofox fetch -> 429'), { status: 429 });
      }
      return 'camo ok';
    },
    firecrawl: async () => {
      fireAttempts += 1;
      if (fireAttempts === 1) {
        throw Object.assign(new Error('firecrawl target -> 429'), { status: 429 });
      }
      return { html: 'fire ok' };
    },
  });
  const wrapped = withArticleRetry(base, {
    cooldown,
    url: articleUrl,
    budget: createArticleWaitBudget(),
  });
  const camo = wrapped.camofox.fetch(articleUrl);
  const fire = wrapped.firecrawl.scrape(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(camoAttempts, 1);
  assert.equal(fireAttempts, 1);
  t.mock.timers.tick(5_000);
  assert.equal(await camo, 'camo ok');
  assert.deepEqual(await fire, { html: 'fire ok' });
  assert.equal(camoAttempts, 2);
  assert.equal(fireAttempts, 2);
});

test('firecrawl adapter retry observes an article cooldown recorded during its backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const { FirecrawlBackend } = await import('../src/backends/firecrawl.ts');
  const cooldown = createMemoryCooldownStore();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests += 1;
    return new Response('rate limited', {
      status: 429,
      headers: { 'retry-after': '25' },
    });
  });
  const backend = new FirecrawlBackend(structuredClone(DEFAULT_CONFIG.backends.firecrawl));
  const gated = withArticleCooldown(
    { ...fakeBackends({}), firecrawl: { scrape: (u, o) => backend.scrape(u, o) } } as Backends,
    { cooldown, url: articleUrl, budget: createArticleWaitBudget() },
  );
  const pending = gated.firecrawl.scrape(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  t.mock.timers.tick(10_000);
  await cooldown.setNotBefore('publisher.test', BASE + 80_000);
  t.mock.timers.tick(15_000);
  await assert.rejects(pending, (err: unknown) => err instanceof ArticleDeferredError);
  assert.equal(requests, 1);
});

test('camofox adapter retry observes an article cooldown recorded during its backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(BASE);
  const { CamofoxBackend } = await import('../src/backends/camofox.ts');
  const cooldown = createMemoryCooldownStore();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests += 1;
    assert.equal(String(url).endsWith('/tabs'), true);
    assert.equal(init.method, 'POST');
    return new Response('booting', { status: 500 });
  });
  const cfg = structuredClone(DEFAULT_CONFIG.backends.camofox);
  cfg.base_url = 'http://browser.test:9377';
  const backend = new CamofoxBackend(cfg);
  const gated = withArticleCooldown(
    { ...fakeBackends({}), camofox: { fetch: (u, o) => backend.fetch(u, o) } } as Backends,
    { cooldown, url: articleUrl, budget: createArticleWaitBudget() },
  );
  const pending = gated.camofox.fetch(articleUrl);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  t.mock.timers.tick(1_000);
  await cooldown.setNotBefore('publisher.test', BASE + 40_000);
  t.mock.timers.tick(1_000);
  await assert.rejects(pending, (err: unknown) => err instanceof ArticleDeferredError);
  assert.equal(requests, 1);
});

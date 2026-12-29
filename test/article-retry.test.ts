import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withArticleRetry } from '../src/backends/article-retry.ts';
import { buildBackends } from '../src/backends/index.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';

const articleUrl = 'https://publisher.test/news/article';

for (const scenario of [
  { name: '429 then success', statuses: [429, 200], header: '2', delay: 2_000, final: 200 },
  { name: 'persistent 429', statuses: [429, 429], delay: 5_000, final: 429 },
  { name: 'Retry-After exceeds wait budget', statuses: [429], header: '60', final: 429 },
  { name: 'non-429 error', statuses: [503], final: 503 },
]) {
  test(scenario.name, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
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
    const backends = withArticleRetry(buildBackends(DEFAULT_CONFIG));
    const request = backends.plain.fetch(articleUrl);
    const checked = scenario.final === 200
      ? request.then((html) => assert.equal(html, 'article html'))
      : assert.rejects(request, { status: scenario.final });

    if (scenario.delay !== undefined) {
      // Let the mocked fetch and the 429 handler settle before ticking timers.
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(scenario.delay - 1);
      assert.equal(calls, 1);
      t.mock.timers.tick(1);
    }
    await checked;
    assert.equal(calls, scenario.statuses.length);
  });
}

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

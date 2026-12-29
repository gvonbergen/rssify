import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FirecrawlBackend } from '../src/backends/firecrawl.ts';
import type { BackendFirecrawlConfig } from '../src/config.ts';

const cfg: BackendFirecrawlConfig = {
  mode: 'cloud',
  base_url: 'https://api.firecrawl.dev',
  api_key: 'test-key',
  request_timeout_ms: 5000,
};

/**
 * Stub globalThis.fetch (the boundary the backend uses): records every
 * request (url + headers + parsed body) and answers from a queue of
 * responses.
 */
function stubFetch(routes: Array<{ status: number; body: string; headers?: Record<string, string> }>) {
  const original = globalThis.fetch;
  const calls: { url: string; auth?: string; body: Record<string, unknown> }[] = [];
  let i = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      auth: headers['authorization'],
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    });
    const route = routes[Math.min(i, routes.length - 1)];
    i++;
    return new Response(route.body, {
      status: route.status,
      headers: { 'content-type': 'application/json', ...(route.headers ?? {}) },
    });
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = original) };
}

const backend = new FirecrawlBackend(cfg);

// ---------------------------------------------------------------------------
// /v2/scrape — request shape, response, failure classification
// ---------------------------------------------------------------------------

test('scrape POSTs /v2/scrape with auth, main-content options, and metadata', async () => {
  const stub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({
        data: { html: '<p>clean body</p>', metadata: { title: 'T', sourceURL: 'https://firecrawl.dev/x' } },
      }),
    },
  ]);
  try {
    const r = await backend.scrape('https://firecrawl.dev/x');
    assert.equal(r.html, '<p>clean body</p>');
    assert.deepEqual(r.metadata, { title: 'T', sourceURL: 'https://firecrawl.dev/x' });
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].url, 'https://api.firecrawl.dev/v2/scrape');
    assert.equal(stub.calls[0].auth, 'Bearer test-key');
    assert.deepEqual(stub.calls[0].body, {
      url: 'https://firecrawl.dev/x',
      formats: ['html'],
      onlyMainContent: true,
    });
  } finally {
    stub.restore();
  }
});

test('scrape preserves caller options for non-raw requests', async () => {
  const stub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({ data: { html: '<html><body>full</body></html>', metadata: {} } }),
    },
  ]);
  try {
    const opts = {
      waitFor: 500,
      onlyMainContent: false,
      formats: ['html', 'links'],
    } as unknown as Parameters<FirecrawlBackend['scrape']>[1];
    await backend.scrape('https://firecrawl.dev/x', opts);
    assert.deepEqual(stub.calls[0].body, {
      url: 'https://firecrawl.dev/x',
      formats: ['html', 'links'],
      onlyMainContent: false,
      waitFor: 500,
    });
  } finally {
    stub.restore();
  }
});

test('scrape throws on a non-2xx response and on empty HTML', async () => {
  const nonOk = stubFetch([{ status: 500, body: 'boom' }]);
  try {
    await assert.rejects(backend.scrape('https://firecrawl.dev/x'), /firecrawl \/v2\/scrape -> 500/);
  } finally {
    nonOk.restore();
  }
  const empty = stubFetch([{ status: 200, body: JSON.stringify({ data: { html: '' } }) }]);
  try {
    await assert.rejects(backend.scrape('https://firecrawl.dev/x'), /firecrawl returned no HTML/);
  } finally {
    empty.restore();
  }
});

test('scrape preserves provider API status when reading a non-2xx body fails', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    status: 503,
    ok: false,
    headers: new Headers(),
    async text(): Promise<string> {
      throw new Error('body read failed');
    },
  } as unknown as Response)) as typeof fetch;
  try {
    await assert.rejects(backend.scrape('https://firecrawl.dev/x'), (e: unknown) => {
      const err = e as Error & { apiStatus?: number; provider?: string; status?: number };
      assert.equal(err.message, 'body read failed');
      assert.equal(err.provider, 'firecrawl');
      assert.equal(err.apiStatus, 503);
      assert.equal(err.status, undefined);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});

test('scrape preserves metadata target status when HTML is empty', async () => {
  for (const statusCode of [404, 410, 429]) {
    const stub = stubFetch([
      {
        status: 200,
        body: JSON.stringify({ data: { html: '', metadata: { statusCode } } }),
      },
    ]);
    try {
      await assert.rejects(backend.scrape('https://firecrawl.dev/x'), (e: unknown) => {
        const err = e as Error & { status?: number };
        assert.equal(err.status, statusCode);
        assert.match(
          err.message,
          new RegExp(`firecrawl returned no HTML for https://firecrawl\\.dev/x -> ${statusCode}`),
        );
        return true;
      });
    } finally {
      stub.restore();
    }
  }
});

test('scrape rejects a non-success target status on rawHtml even when HTML is present', async () => {
  for (const statusCode of [403, 404, 410, 429, 500]) {
    const stub = stubFetch([
      {
        status: 200,
        body: JSON.stringify({
          data: {
            rawHtml: '<html><body><article><p>Branded error page body.</p></article></body></html>',
            metadata: { statusCode },
          },
        }),
      },
    ]);
    try {
      await assert.rejects(backend.scrape('https://firecrawl.dev/x', { rawHtml: true }), (e: unknown) => {
        const err = e as Error & { status?: number };
        assert.equal(err.status, statusCode);
        assert.match(err.message, new RegExp(`firecrawl target returned ${statusCode}`));
        return true;
      });
    } finally {
      stub.restore();
    }
  }
});

test('scrape keeps nonempty default HTML even with a non-success target status', async () => {
  const stub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({
        data: { html: '<a href="/news/a">Article</a>', metadata: { statusCode: 503 } },
      }),
    },
  ]);
  try {
    const r = await backend.scrape('https://firecrawl.dev/listing');
    assert.equal(r.html, '<a href="/news/a">Article</a>');
  } finally {
    stub.restore();
  }
});

test('scrape accepts a 2xx target status with HTML', async () => {
  const stub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({
        data: { rawHtml: '<html><body>ok</body></html>', metadata: { statusCode: 200 } },
      }),
    },
  ]);
  try {
    const r = await backend.scrape('https://firecrawl.dev/x', { rawHtml: true });
    assert.equal(r.html, '<html><body>ok</body></html>');
  } finally {
    stub.restore();
  }
});

test('scrape keeps missing rawHtml on a 2xx target distinct from target errors', async () => {
  for (const data of [
    { html: '<p>legacy html</p>', metadata: { statusCode: 200 } },
    { html: '<p>legacy html</p>', rawHtml: '\n  \t', metadata: { statusCode: 200 } },
  ]) {
    const rawStub = stubFetch([{ status: 200, body: JSON.stringify({ data }) }]);
    try {
      await assert.rejects(backend.scrape('https://firecrawl.dev/x', { rawHtml: true }), (e: unknown) => {
        const err = e as Error & { status?: number };
        assert.equal(err.status, undefined);
        assert.match(err.message, /firecrawl returned no HTML/);
        return true;
      });
    } finally {
      rawStub.restore();
    }
  }
  const whitespaceStub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({ data: { html: '   ', metadata: {} } }),
    },
  ]);
  try {
    const r = await backend.scrape('https://firecrawl.dev/x');
    assert.equal(r.html, '   ');
  } finally {
    whitespaceStub.restore();
  }
  const discoveryStub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({
        data: { html: '', metadata: { statusCode: 200 } },
      }),
    },
  ]);
  try {
    await assert.rejects(backend.scrape('https://firecrawl.dev/listing'), (e: unknown) => {
      const err = e as Error & { status?: number };
      assert.equal(err.status, 200);
      assert.match(err.message, /firecrawl returned no HTML for https:\/\/firecrawl\.dev\/listing -> 200/);
      return true;
    });
  } finally {
    discoveryStub.restore();
  }
});

test('scrape returns target 429 metadata to non-article callers and throws for article dispatch gates', async () => {
  const stub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({ data: { html: '<p>429 page</p>', metadata: { statusCode: 429 } } }),
    },
  ]);
  try {
    const r = await backend.scrape('https://firecrawl.dev/x');
    assert.equal(r.html, '<p>429 page</p>');
    assert.equal(r.metadata.statusCode, 429);
    await assert.rejects(
      backend.scrape('https://firecrawl.dev/x', { dispatchGate: async (start) => start() }),
      (err: unknown) => (err as { status?: number }).status === 429,
    );
  } finally {
    stub.restore();
  }
});

test('scrape honors Retry-After and retries once on a 429', async () => {
  let retryObservations = 0;
  const observedBackend = new FirecrawlBackend({
    ...cfg,
    logger: { info() {}, onRetry: () => { retryObservations++; } },
  });
  const stub = stubFetch([
    { status: 429, body: '{"error":"rate limited"}', headers: { 'retry-after': '0' } },
    {
      status: 200,
      body: JSON.stringify({ data: { html: '<p>ok</p>', metadata: {} } }),
    },
  ]);
  try {
    const r = await observedBackend.scrape('https://firecrawl.dev/x');
    assert.equal(r.html, '<p>ok</p>');
    assert.equal(retryObservations, 1);
    assert.equal(stub.calls.length, 2);
    assert.equal(stub.calls[0].url, 'https://api.firecrawl.dev/v2/scrape');
    assert.equal(stub.calls[1].url, 'https://api.firecrawl.dev/v2/scrape');
  } finally {
    stub.restore();
  }
});

test('non-string api_key is not sent as an Authorization header', async () => {
  const stub = stubFetch([
    { status: 200, body: JSON.stringify({ data: { html: '<p>ok</p>', metadata: {} } }) },
  ]);
  const backendWithNumericKey = new FirecrawlBackend({
    ...cfg,
    api_key: 123456 as unknown as string,
    base_url: 'http://firecrawl.test:3002/proxy',
  });
  try {
    await backendWithNumericKey.scrape('https://firecrawl.dev/x');
    assert.equal(stub.calls[0].url, 'http://firecrawl.test:3002/proxy/v2/scrape');
    assert.equal(stub.calls[0].auth, undefined);
  } finally {
    stub.restore();
  }
});

test('scrape dispatches the normalized endpoint for path-prefixed base URLs', async () => {
  const stub = stubFetch([
    { status: 200, body: JSON.stringify({ data: { html: '<p>ok</p>', metadata: {} } }) },
  ]);
  const withPath = new FirecrawlBackend({ ...cfg, base_url: 'http://firecrawl.test:3002/proxy/' });
  try {
    const r = await withPath.scrape('https://firecrawl.dev/x');
    assert.equal(r.html, '<p>ok</p>');
    assert.equal(stub.calls[0].url, 'http://firecrawl.test:3002/proxy/v2/scrape');
  } finally {
    stub.restore();
  }

  for (const baseUrl of ['https://user:pass@firecrawl.test', 'http://firecrawl.test:3002/proxy?route=api', 'http://firecrawl.test:3002/proxy#frag']) {
    const noFetch = stubFetch([{ status: 200, body: '{}' }]);
    const bad = new FirecrawlBackend({ ...cfg, base_url: baseUrl });
    try {
      await assert.rejects(bad.scrape('https://firecrawl.dev/x'), /usable http\(s\) endpoint/);
      assert.equal(noFetch.calls.length, 0);
    } finally {
      noFetch.restore();
    }
  }
});

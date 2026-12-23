import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FirecrawlBackend } from '../src/backends/firecrawl.ts';
import type { BackendFirecrawlConfig } from '../src/config.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');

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
// /v2/map — request shape + response normalization
// ---------------------------------------------------------------------------

test('map POSTs /v2/map with the shared auth and the sitemap-only options', async () => {
  const stub = stubFetch([
    { status: 200, body: JSON.stringify({ success: true, links: [{ url: 'https://firecrawl.dev/a' }] }) },
  ]);
  try {
    const links = await backend.map('https://firecrawl.dev', { sitemap: 'only', limit: 20000 });
    assert.deepEqual(links, ['https://firecrawl.dev/a']);
    assert.equal(stub.calls.length, 1);
    const call = stub.calls[0];
    assert.equal(call.url, 'https://api.firecrawl.dev/v2/map');
    assert.equal(call.auth, 'Bearer test-key');
    assert.deepEqual(call.body, {
      url: 'https://firecrawl.dev',
      sitemap: 'only',
      limit: 20000,
    });
  } finally {
    stub.restore();
  }
});

test('map normalizes object links, bare strings, and skips unusable entries', async () => {
  const stub = stubFetch([
    {
      status: 200,
      body: JSON.stringify({
        success: true,
        links: [
          { url: 'https://firecrawl.dev/one', title: 'One' },
          'https://firecrawl.dev/two',
          { title: 'no url field' },
          { url: '   ' },
          42,
          null,
        ],
      }),
    },
  ]);
  try {
    const links = await backend.map('https://firecrawl.dev');
    assert.deepEqual(links, ['https://firecrawl.dev/one', 'https://firecrawl.dev/two']);
  } finally {
    stub.restore();
  }
});

test('map parses the firecrawl.dev fixture response shape', async () => {
  const stub = stubFetch([{ status: 200, body: readFileSync(join(FIXTURES, 'firecrawl-map-firecrawl-dev.json'), 'utf8') }]);
  try {
    const links = await backend.map('https://firecrawl.dev', { sitemap: 'only' });
    assert.deepEqual(links, [
      'https://firecrawl.dev/blog/what-is-firecrawl',
      'https://firecrawl.dev/docs/api-reference',
      'https://firecrawl.dev/blog/scraping-with-ai',
      'https://firecrawl.dev/pricing',
      'https://firecrawl.dev/changelog/map-endpoint',
      'https://firecrawl.dev/blog/what-is-firecrawl?utm_source=news',
    ]);
  } finally {
    stub.restore();
  }
});

// ---------------------------------------------------------------------------
// /v2/map — failure classification
// ---------------------------------------------------------------------------

test('map throws with the status on a non-2xx response', async () => {
  const stub = stubFetch([{ status: 403, body: '{"error":"forbidden"}' }]);
  try {
    await assert.rejects(
      backend.map('https://firecrawl.dev', { sitemap: 'only' }),
      /firecrawl \/v2\/map -> 403/,
    );
  } finally {
    stub.restore();
  }
});

test('map throws on a structurally invalid response (no links, success false, bad JSON)', async () => {
  const cases: Array<{ status: number; body: string }> = [
    { status: 200, body: '{"success":true}' }, // no links array
    { status: 200, body: '{"success":false,"error":"boom"}' }, // explicit failure
    { status: 200, body: 'not json at all' }, // unparseable
    { status: 200, body: '{"success":true,"links":"nope"}' }, // links not an array
  ];
  for (const c of cases) {
    const stub = stubFetch([c]);
    try {
      await assert.rejects(
        backend.map('https://firecrawl.dev'),
        /firecrawl \/v2\/map returned no links array/,
        `expected a throw for ${c.body}`,
      );
    } finally {
      stub.restore();
    }
  }
});

test('map honors Retry-After and retries once on a 429', async () => {
  const stub = stubFetch([
    { status: 429, body: '{"error":"rate limited"}', headers: { 'retry-after': '0' } },
    { status: 200, body: JSON.stringify({ success: true, links: [{ url: 'https://firecrawl.dev/ok' }] }) },
  ]);
  try {
    const links = await backend.map('https://firecrawl.dev', { sitemap: 'only' });
    assert.deepEqual(links, ['https://firecrawl.dev/ok']);
    assert.equal(stub.calls.length, 2);
    assert.equal(stub.calls[0].url, 'https://api.firecrawl.dev/v2/map');
    assert.equal(stub.calls[1].url, 'https://api.firecrawl.dev/v2/map');
  } finally {
    stub.restore();
  }
});

// ---------------------------------------------------------------------------
// scrape regression (the 429/auth/timeout handling was refactored into the
// shared postJson helper — pin the old behavior here)
// ---------------------------------------------------------------------------

test('scrape still POSTs /v2/scrape with auth, main-content options, and metadata', async () => {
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
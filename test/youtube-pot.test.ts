import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Offline contract tests for the BotGuard WebPO minter.
 *
 * The real attestation needs the live WAA/BotGuard service (covered by
 * test/youtube-transcript.test.ts via the injected stub), but the module's
 * own contract is that minting NEVER throws: any transport/attestation
 * failure returns `null`, which fetchTranscript turns into the video
 * description fallback. That is what this file pins.
 */

test('mintWebPoToken: a failing BotGuard/WAA transport returns null, never throws', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network down');
  }) as typeof fetch;
  try {
    const { mintWebPoToken } = await import('../src/youtube-pot.ts');
    const token = await Promise.race([
      mintWebPoToken('UauJ9ELI0xQ'),
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('mint hung')), 5000)),
    ]);
    assert.equal(token, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('mintWebPoToken: an HTTP error from the WAA service returns null, never throws', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('server error', { status: 503 })) as typeof fetch;
  try {
    const { mintWebPoToken } = await import('../src/youtube-pot.ts');
    const token = await Promise.race([
      mintWebPoToken('UauJ9ELI0xQ'),
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('mint hung')), 5000)),
    ]);
    assert.equal(token, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('TIMEDTEXT_FINGERPRINT_QUERY: the web-client fingerprint the gated request must carry', async () => {
  const { TIMEDTEXT_FINGERPRINT_QUERY } = await import('../src/youtube-pot.ts');
  // The gated endpoint is served for the WEB client (the `c=WEB` + platform
  // fingerprint the web player sends); pin the important parts.
  assert.match(TIMEDTEXT_FINGERPRINT_QUERY, /(^|&)c=WEB(&|$)/);
  assert.match(TIMEDTEXT_FINGERPRINT_QUERY, /(^|&)cplatform=DESKTOP(&|$)/);
  assert.match(TIMEDTEXT_FINGERPRINT_QUERY, /(^|&)cver=[0-9.]+(&|$)/);
  // Every part is a query fragment — no leading `?`/`&`, so callers can join
  // with a single `&`.
  assert.ok(!TIMEDTEXT_FINGERPRINT_QUERY.startsWith('?'));
  assert.ok(!TIMEDTEXT_FINGERPRINT_QUERY.startsWith('&'));
});

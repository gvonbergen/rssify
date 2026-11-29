import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchTranscript, joinJson3Events } from '../src/youtube.ts';
import { TIMEDTEXT_FINGERPRINT_QUERY } from '../src/youtube-pot.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const VIDEO = 'UauJ9ELI0xQ';

/**
 * The GATED-timedtext regression tests.
 *
 * YouTube now serves some signed `api/timedtext` URLs (the ones with the
 * `exp=xpe` experiment flag) only to requests that carry a client-computed
 * `pot` token (a BotGuard WebPO attestation minted per video) plus the web
 * client fingerprint query. A plain HTTP client gets HTTP 200 with an EMPTY
 * body — the failure that made every captioned channel video fall back to
 * the description.
 *
 * The fixtures are recorded from the real video: the watch page's
 * `ytInitialPlayerResponse` (the real signed caption-track URLs) and the real
 * json3 transcript body (40 events, the video's own words). The recorded
 * json3 is only obtainable through the pot-gated request, which is what
 * these tests pin: the plain attempt sees the empty gated response, the
 * retried request (fingerprint + `&pot=…&potc=1`) returns the transcript,
 * and any failure mode degrades to the description fallback (null) exactly
 * like an un-captioned video.
 */

// The recorded watch page: its captionTracks carry the real (signed)
// baseUrl for each track; the en-US manual track is the one fetchTranscript
// must pick.
function recordedPage(): string {
  return readFileSync(join(FIXTURES, 'youtube-timedtext-page-recorded.html'), 'utf8');
}

// The recorded json3 body — what the gated endpoint returns to a request
// carrying the minted pot token.
function recordedJson3(): string {
  return readFileSync(join(FIXTURES, 'youtube-timedtext-json3-recorded.json'), 'utf8');
}

/**
 * Stub the injected plain-HTTP `get` the way the live gated endpoint behaves:
 * the plain signed URL answers with an empty body; the same URL plus the
 * fingerprint query + `pot`/`potc` params answers with the recorded json3.
 */
function gatedStub(
  opts: {
    /** The token the stub minter mints; undefined mints null. */
    pot?: string;
    /** The gated plain request also returns empty (the real behavior). */
    plainEmpty?: boolean;
    /** The pot-carrying retry returns empty too (double-failure mode). */
    retryEmpty?: boolean;
    /** Track every requested URL for the assertions. */
    urls?: string[];
    mintCalls?: string[];
  } = {},
): (url: string) => Promise<string> {
  const plainEmpty = opts.plainEmpty ?? true;
  return async (url: string) => {
    if (url.includes('/watch?v=')) return recordedPage();
    if (url.includes('fmt=json3')) {
      opts.urls?.push(url);
      if (url.includes('&pot=')) {
        if (opts.retryEmpty) return '';
        return recordedJson3();
      }
      return plainEmpty ? '' : recordedJson3();
    }
    throw new Error(`unexpected url ${url}`);
  };
}

test('fetchTranscript (recorded fixture): the gated empty response is retried with a minted pot and returns the non-empty transcript', async () => {
  const urls: string[] = [];
  const mintCalls: string[] = [];
  const get = gatedStub({ pot: 'RECORDED-POT-TOKEN', urls, mintCalls });
  const t = await fetchTranscript(
    VIDEO,
    get,
    { mintPotToken: async (id) => { mintCalls.push(id); return 'RECORDED-POT-TOKEN'; } },
  );
  assert.ok(t, 'the recorded captioned video must yield a transcript, not the description fallback');
  // The real recorded content — a non-empty, parseable transcript.
  assert.ok(t!.text.length > 500, `transcript is substantial, got ${t!.text.length} chars`);
  assert.ok(t!.text.includes('SenseNova Loop-9B'));
  assert.ok(t!.text.includes('SenseTime'));
  // Language: the recorded video has no defaultAudioLanguage, so the chosen
  // (manual, preferred) track's language is the summary language (normalized
  // to lowercase by the existing language helpers).
  assert.equal(t!.language, 'en-us');

  // Exactly two timedtext requests: the plain (gated, empty) one, then the
  // retry on the SAME signed URL carrying the fingerprint query + pot.
  assert.equal(urls.length, 2);
  assert.ok(!urls[0].includes('&pot='), 'first attempt is the plain signed URL');
  assert.ok(urls[1].startsWith(urls[0]), 'the retry keeps the exact signed base URL');
  assert.match(urls[1], /&fmt=json3/);
  assert.ok(urls[1].includes(`&${TIMEDTEXT_FINGERPRINT_QUERY}`), 'the retry carries the client fingerprint query');
  assert.ok(urls[1].includes(`&pot=${encodeURIComponent('RECORDED-POT-TOKEN')}`), 'the retry carries the minted pot');
  assert.ok(urls[1].includes('&potc=1'));
  // The pot is minted for the video, not for the track's baseUrl.
  assert.deepEqual(mintCalls, [VIDEO]);
});

test('fetchTranscript (gated): a failed mint (null) keeps the description-fallback contract — null, no throw', async () => {
  const t = await fetchTranscript(
    VIDEO,
    gatedStub({}),
    { mintPotToken: async () => null },
  );
  assert.equal(t, null);
});

test('fetchTranscript (gated): a throwing mint keeps the description-fallback contract — null, no throw', async () => {
  const t = await fetchTranscript(
    VIDEO,
    gatedStub({}),
    {
      mintPotToken: async () => {
        throw new Error('WAA GenerateIT → 503');
      },
    },
  );
  assert.equal(t, null);
});

test('fetchTranscript (gated): an empty pot-carrying retry is also null (never a partial/partially-minted body)', async () => {
  const t = await fetchTranscript(
    VIDEO,
    gatedStub({ retryEmpty: true }),
    { mintPotToken: async () => 'RECORDED-POT-TOKEN' },
  );
  assert.equal(t, null);
});

test('fetchTranscript (ungated): a healthy first response costs no mint and no second request', async () => {
  const urls: string[] = [];
  const get = gatedStub({ plainEmpty: false, urls });
  const minter = async () => {
    throw new Error('the minter must not be called for an ungated response');
  };
  const t = await fetchTranscript(VIDEO, get, { mintPotToken: minter });
  assert.ok(t);
  assert.ok(t!.text.includes('SenseNova Loop-9B'));
  assert.equal(urls.length, 1, 'exactly one timedtext request on the plain URL');
  assert.ok(!urls[0].includes('&pot='));
});

test('fetchTranscript (no minter provided): the legacy plain-only behavior is byte-for-byte unchanged', async () => {
  // Without a mintPotToken the function must not even try a second request —
  // this is the pre-fix code path the rest of the suite pins.
  const urls: string[] = [];
  const get = gatedStub({ urls });
  const t = await fetchTranscript(VIDEO, get);
  assert.equal(t, null);
  assert.equal(urls.length, 1);
});

test('joinJson3Events: joins segment utf8 text; empty / non-JSON / segment-less payloads yield empty string', () => {
  assert.equal(
    joinJson3Events(
      JSON.stringify({
        events: [
          { t: 0, segs: [{ utf8: 'Hello ' }, { utf8: 7 }] },
          { t: 1, segs: [{ utf8: 'world.' }] },
        ],
      }),
    ),
    'Hello world.',
  );
  assert.equal(joinJson3Events(''), '');
  assert.equal(joinJson3Events('<html>gateway page</html>'), '');
  assert.equal(joinJson3Events(JSON.stringify({ events: [{ t: 0, d: 1 }] })), '');
  assert.equal(joinJson3Events(JSON.stringify({ events: 'nope' })), '');
});

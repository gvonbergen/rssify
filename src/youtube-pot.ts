import { BotGuardClient, getChallenge } from 'bgutils-js/botguard';
import { WebPoMinter } from 'bgutils-js/webpo';
import type { WebPoSignalOutput } from 'bgutils-js/shared-types';
import { buildURL, getHeaders, USER_AGENT } from 'bgutils-js/utils';
import { JSDOM } from 'jsdom';

/**
 * BotGuard WebPO (Proof of Origin) token minting for YouTube's GATED
 * timedtext requests.
 *
 * Since late 2025 YouTube serves some signed `api/timedtext` URLs (the ones
 * carrying the `exp=xpe` experiment flag) to only the requests that carry a
 * client-computed `pot` token — the same WebPO attestation the web player
 * uses for `googlevideo.com` (GVS) stream requests — plus a static web-client
 * fingerprint query. Plain HTTP without the token gets HTTP 200 with an
 * empty body (observed on every channel's captioned videos).
 *
 * The token is minted WITHOUT a browser: `bgutils-js` (LuanRT/BgUtils, the
 * reverse-engineered BotGuard client also used by yt-dlp's tooling) runs the
 * BotGuard challenge —
 *   1. fetch the WAA challenge for the web request key (the key is embedded
 *      in the player bundle `base.js` and is a stable constant),
 *   2. execute the BotGuard interpreter (a plain `new Function` blob) inside
 *      a jsdom window (the library needs `window`/`navigator` globals),
 *   3. snapshot the program,
 *   4. POST the BotGuard response to the WAA `GenerateIT` endpoint → an
 *      integrity token (TTL ~12 h),
 *   5. build the `WebPoMinter` from the integrity token —
 * and `mintAsWebsafeString(<video id>)` produces the per-video token
 * (content-bound to the video id, matching what the web player sends on the
 * timedtext URL). The attestation itself is cached until its TTL expires;
 * only the cheap per-video minting runs on every call.
 *
 * `mintWebPoToken` is the only export the transcript flow uses; it never
 * throws — any failure (no network, challenge not mintable, …) yields `null`
 * and the caller falls back exactly like a missing transcript (the video
 * description), so a BotGuard outage can never break ingestion.
 */

/** The web BotGuard request key embedded in the YouTube player bundle. */
const BG_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';

/**
 * The web desktop client fingerprint the gated timedtext endpoint expects
 * (mirrors what the web player appends to its `api/timedtext` requests;
 * verified live against a real browser's request).
 */
export const TIMEDTEXT_FINGERPRINT_QUERY =
  'xorb=2&xobt=3&xovt=3&cbr=Chrome&cbrver=124.0.0.0' +
  '&c=WEB&cver=2.20261125.00.00&cplayer=UNIPLAYER&cos=MACINTOSH&cplatform=DESKTOP';

interface Attestation {
  minter: WebPoMinter;
  expiresAt: number;
}

/** Bound each WAA/BotGuard attestation request (fetch's default is 300 s). */
const ATTESTATION_FETCH_TIMEOUT_MS = 30_000;

const timedFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, signal: AbortSignal.timeout(ATTESTATION_FETCH_TIMEOUT_MS) });

let cached: Attestation | null = null;
let running: Promise<WebPoMinter> | null = null;
let globalsInstalled = false;

/**
 * Install the `window`/`document`/`navigator` globals the BotGuard
 * interpreter inspects. One jsdom window is created lazily (on the first
 * attestation) and kept for the process lifetime — the BotGuard VM snapshots
 * them at challenge time and re-reads them during minting.
 */
function ensureBotGuardGlobals(): void {
  if (globalsInstalled) return;
  const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
    url: 'https://www.youtube.com/',
    referrer: 'https://www.youtube.com/',
    // jsdom 29 reads the UA from the resources object (top-level `userAgent`
    // is ignored); the BotGuard interpreter inspects it during attestation.
    resources: { userAgent: USER_AGENT },
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
  globalsInstalled = true;
}

/** Run the full BotGuard attestation once and return the WebPO minter. */
async function attest(): Promise<WebPoMinter> {
  if (running) return running;
  running = (async () => {
    ensureBotGuardGlobals();
    const challenge = await getChallenge({
      fetchFunction: timedFetch,
      requestKey: BG_REQUEST_KEY,
    });
    const interpreter = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (!interpreter) throw new Error('BotGuard challenge has no interpreter script');
    new Function(interpreter)();
    const client = await BotGuardClient.create({
      program: challenge.program,
      globalName: challenge.globalName,
      globalObject: globalThis,
    });
    const webPoSignalOutput: WebPoSignalOutput = [];
    const botguardResponse = await client.snapshot({ webPoSignalOutput });
    const itResponse = await timedFetch(buildURL('GenerateIT', true), {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify([BG_REQUEST_KEY, botguardResponse]),
    });
    if (!itResponse.ok) throw new Error(`WAA GenerateIT → ${itResponse.status}`);
    const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] =
      (await itResponse.json()) as [string, number, number, string?];
    if (!integrityToken) throw new Error('WAA GenerateIT returned no integrity token');
    const minter = await WebPoMinter.create(
      {
        integrityToken,
        estimatedTtlSecs,
        mintRefreshThreshold,
        websafeFallbackToken,
      },
      webPoSignalOutput,
    );
    // Re-attest shortly before the integrity token's own TTL (reported by
    // WAA, ~12 h) rather than running a stale minter; cap at 24 h and floor
    // at 5 min so a bogus value can never pin or thrash the cache.
    const ttlSecs =
      typeof estimatedTtlSecs === 'number' && estimatedTtlSecs > 0
        ? estimatedTtlSecs
        : 12 * 60 * 60;
    const ttlMs = Math.min(Math.max(ttlSecs * 0.95, 5 * 60), 24 * 60 * 60) * 1000;
    cached = { minter, expiresAt: Date.now() + ttlMs };
    return minter;
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

/**
 * Mint the WebPO `pot` token for a single video (content-bound to the video
 * id). `null` on any failure — the caller treats that as "no transcript" and
 * uses the video description, exactly like an un-captioned video.
 */
export async function mintWebPoToken(videoId: string): Promise<string | null> {
  try {
    let minter: WebPoMinter;
    if (cached && cached.expiresAt > Date.now()) {
      minter = cached.minter;
    } else {
      minter = await attest();
    }
    return await minter.mintAsWebsafeString(videoId);
  } catch (e) {
    cached = null;
    console.warn(`[rssify] WebPO pot minting failed for ${videoId}: ${String(e)}`);
    return null;
  }
}

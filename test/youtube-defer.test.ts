/**
 * YouTube availability gate: a video that is not playable yet, or whose
 * transcript is still pending once it IS playable, must NOT be indexed — it is
 * deferred and re-checked on a later scrape, even after it ages out of the
 * channel Atom feed. An item already published prematurely is refreshed IN
 * PLACE (no duplicate, never removed).
 *
 * Everything here is synthetic (a fake watch page served through a stubbed
 * global fetch) but drives the REAL shared module sites/youtube-channel.ts
 * through the REAL runSiteScrape path and the REAL RSS output.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { insertItem, insertSection, insertSite, type Db } from '../src/db.ts';
import type { AppConfig } from '../src/config.ts';
import type { LlmEndpointConfig } from '../src/llm.ts';
import { buildBackends, makeContext, runSiteScrape } from '../src/scraper.ts';
import { createApp, storedBodyHtml } from '../src/server.ts';
import { normalizeUrl, sha1 } from '../src/util.ts';
import { fetchTranscriptResult } from '../src/youtube.ts';
import {
  DEFER_KV_KEY,
  DEFER_MAX_ATTEMPTS,
  DEFER_RETRY_MIN_MS,
  PREMATURE_MARKER,
  REFRESH_MAX_ATTEMPTS,
  deferDelayMs,
  looksIncompleteItem,
  refreshStoredItems,
  type DeferredVideo,
} from '../sites/youtube-channel.ts';
import {
  makeTempDir,
  openTempDb,
  removeTempDir,
  sectionRow,
  siteRow,
} from './helpers.ts';

const SITE = 'yt';
const CHANNEL = 'UCKGgp4Wk-OpTqH-2SQzR5_Q';
const VIDEO = 'iNPET7DQHLk';
const OTHER_VIDEO = 'xELkpEwxP1M';
const WATCH_URL = `https://www.youtube.com/watch?v=${VIDEO}`;
const FEED_URL = `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}`;
/** The announcement date: 9 days BEFORE the actual broadcast. */
const ANNOUNCED = '2026-12-15T22:13:33+00:00';
const DESCRIPTION = 'Day 24 of the advent of tech talks is live with Matt Corallo.';
const SUMMARY = 'Matt Corallo explains the economics of a cryptographically relevant quantum computer.';
const TITLE = 'bitcoin++ Advent 2026: The Economics of a CRQC -- Matt Corallo';

const LLM: LlmEndpointConfig = {
  name: 'stub',
  base_url: 'http://127.0.0.1:9/v1',
  model: 'stub-model',
};

// --- synthetic watch pages (the shapes read from the real youtube.com) ---

function watchPage(opts: {
  upcoming?: boolean;
  playabilityStatus?: string;
  captions?: boolean;
  postLiveDvr?: boolean;
  liveNow?: boolean;
  endedBroadcast?: boolean;
  noVideoDetails?: boolean;
  shortDescription?: string;
}): string {
  const json = {
    playabilityStatus: { status: opts.playabilityStatus ?? 'OK' },
    ...(opts.noVideoDetails
      ? {}
      : {
          videoDetails: {
            videoId: VIDEO,
            title: TITLE,
            defaultAudioLanguage: 'en',
            shortDescription: opts.shortDescription ?? DESCRIPTION,
            ...(opts.upcoming ? { isUpcoming: true } : {}),
            ...(opts.postLiveDvr ? { isPostLiveDvr: true } : {}),
            isLiveContent: true,
          },
        }),
    ...(opts.upcoming || opts.liveNow || opts.endedBroadcast
      ? {
          microformat: {
            playerMicroformatRenderer: {
              liveBroadcastDetails: {
                isLiveNow: opts.liveNow === true,
                startTimestamp: opts.endedBroadcast
                  ? '2026-12-15T18:00:00+00:00'
                  : '2026-12-24T18:00:00+00:00',
              },
            },
          },
        }
      : {}),
    ...(opts.captions
      ? {
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: 'https://www.youtube.com/api/timedtext?v=ID&lang=en&kind=asr',
                  kind: 'asr',
                  languageCode: 'en',
                },
              ],
            },
          },
        }
      : {}),
  };
  return `<html><head><title>watch</title></head><body><script>var ytInitialPlayerResponse = ${JSON.stringify(
    json,
  )};</script></body></html>`;
}

/** The scheduled-stream page: what youtube.com serves before the broadcast. */
const UPCOMING_PAGE = watchPage({
  upcoming: true,
  playabilityStatus: 'LIVE_STREAM_OFFLINE',
  captions: false,
});
/** Playable, captions ANNOUNCED but not generated yet (the post-premiere window). */
const PENDING_PAGE = watchPage({ captions: true });
/** Playable with genuinely no captions at all: a PERMANENT absence. */
const UNCAPTIONED_PAGE = watchPage({ captions: false });
/** Playable AND captioned. */
const READY_PAGE = watchPage({ captions: true });
/** A bot/consent gate: no video details and no captions in the player response. */
const BOT_GATED_PAGE = watchPage({
  playabilityStatus: 'LOGIN_REQUIRED',
  noVideoDetails: true,
  captions: false,
});
/** An archived stream still flagged post-live-DVR, but its captions are ready. */
const POST_LIVE_CAPTIONED_PAGE = watchPage({ postLiveDvr: true, captions: true });
/** A broadcast airing right now: even an announced caption track is partial. */
const LIVE_PAGE = watchPage({ liveNow: true, captions: true });
/** A finished broadcast whose captions have not appeared yet. */
const ENDED_BROADCAST_PAGE = watchPage({ endedBroadcast: true, captions: false });

/** Any video other than the one under test: playable, uncaptioned. */
const OTHER_PAGE = UNCAPTIONED_PAGE.replaceAll(`"videoId":"${VIDEO}"`, `"videoId":"${OTHER_VIDEO}"`);

const TRANSCRIPT = JSON.stringify({
  events: [{ t: 0, d: 1, segs: [{ utf8: 'A quantum computer that breaks bitcoin would cost a fortune.' }] }],
});

type World = {
  page: () => string;
  otherPage?: () => string;
  transcript: () => string;
  feed: () => string;
  requests: string[];
  llmCalls: number;
  llmStatus?: number;
  llmText?: string;
};

function feedXml(videos: Array<{ id: string; title: string; published: string }>): string {
  const entries = videos
    .map(
      (v) => `<entry>
  <id>yt:video:${v.id}</id>
  <yt:videoId>${v.id}</yt:videoId>
  <title>${v.title}</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=${v.id}"/>
  <published>${v.published}</published>
  <media:group>
    <media:thumbnail url="https://i.ytimg.com/vi/${v.id}/hqdefault.jpg"/>
    <media:description>${DESCRIPTION}</media:description>
  </media:group>
</entry>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/" xmlns:yt="http://www.youtube.com/xml/schemas/2015">
  <title>bitcoin++</title>
  <author><name>bitcoin++</name></author>
${entries}
</feed>`;
}

const FEED_WITH_VIDEO = () => feedXml([{ id: VIDEO, title: TITLE, published: ANNOUNCED }]);
/** The video has aged out of the channel's 15-entry window (no other video). */
const FEED_WITHOUT_VIDEO = () =>
  feedXml([{ id: OTHER_VIDEO, title: 'bitcoin++ Advent 2026: PIPEs v2', published: ANNOUNCED }]);
/**
 * A feed that still lists the video but whose own entry already carries the
 * transcript-ready state (so it is parsed normally, not from the queue).
 */
const EMPTY_FEED = () => feedXml([]);

let world: World;
let restoreFetch: () => void = () => {};

/** Stub every network call the youtube source makes (feed, page, captions, LLM). */
function installWorld(overrides: Partial<World> = {}): World {
  world = {
    requests: [],
    llmCalls: 0,
    page: () => UPCOMING_PAGE,
    transcript: () => TRANSCRIPT,
    feed: FEED_WITH_VIDEO,
    ...overrides,
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    world.requests.push(url);
    if (url.includes('/feeds/videos.xml')) {
      return new Response(world.feed(), { status: 200 });
    }
    if (url.includes('/chat/completions')) {
      world.llmCalls++;
      if (world.llmStatus && world.llmStatus >= 400) {
        return new Response('llm down', { status: world.llmStatus });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: world.llmText ?? SUMMARY } }] }),
        { status: 200 },
      );
    }
    if (url.includes('/watch?v=')) {
      const id = /[?&]v=([A-Za-z0-9_-]{11})/.exec(url)?.[1] ?? '';
      const page = id === VIDEO ? world.page() : (world.otherPage?.() ?? OTHER_PAGE);
      return new Response(page, { status: 200 });
    }
    if (url.includes('fmt=json3')) {
      // The announced track serves nothing while captions are generated, and
      // the pot-carrying retry (gated endpoint) gets the same answer.
      return new Response(world.transcript(), { status: 200 });
    }
    // BotGuard attestation (pot minting) is never exercised: a gated retry
    // answers with the transcript above, so minting is only attempted when the
    // track is announced and serves nothing — stub it as unavailable.
    if (url.includes('google.internal.waa') || url.includes('/api/jnn/')) {
      throw new Error('botguard stubbed');
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = original;
  };
  return world;
}

function seedYoutubeSite(db: Db, config: AppConfig): void {
  insertSite(db, {
    ...siteRow(SITE),
    url: `https://www.youtube.com/channel/${CHANNEL}`,
    title: 'bitcoin++',
    module_path: 'sites/youtube-channel.ts',
    config_json: JSON.stringify({
      template: 'youtube-channel',
      youtube: { channelId: CHANNEL, handle: '@btcplusplus', name: 'bitcoin++' },
      extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] },
      llm: { priority: ['stub'], language: 'auto' },
    }),
  });
  insertSection(db, { ...sectionRow(SITE, 'videos'), index_url: FEED_URL });
  config.backends.llm = [{ ...LLM }];
  config.defaults.scrape_delay = { lower_sec: 0, upper_sec: 0 } as AppConfig['defaults']['scrape_delay'];
}

async function withSite(
  fn: (env: { db: Db; config: AppConfig }) => Promise<void>,
  overrides: Partial<World> = {},
): Promise<void> {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  installWorld(overrides);
  try {
    seedYoutubeSite(db, config);
    await fn({ db, config });
  } finally {
    restoreFetch();
    restoreFetch = () => {};
    db.close();
    await removeTempDir(dir);
  }
}

function itemRows(db: Db) {
  return db.prepare('SELECT * FROM items WHERE site=? ORDER BY first_seen').all(SITE) as Array<{
    hash: string;
    url: string;
    title: string;
    published_at: number | null;
    content_path: string;
    content_hash: string | null;
  }>;
}

function kvValue(db: Db): string | null {
  const row = db
    .prepare('SELECT value FROM scratch_kv WHERE site=? AND key=?')
    .get(SITE, DEFER_KV_KEY) as { value: string } | undefined;
  return row?.value ?? null;
}

function deferredQueue(db: Db): DeferredVideo[] {
  const raw = kvValue(db);
  return raw ? (JSON.parse(raw) as { videos: DeferredVideo[] }).videos : [];
}

/** Make a queued video due immediately (its retry delay elapsed). */
function forceDue(db: Db, videoId: string): void {
  const queue = JSON.parse(kvValue(db) as string) as { videos: DeferredVideo[] };
  for (const v of queue.videos) if (v.videoId === videoId) v.nextAttemptAt = 0;
  db.prepare('UPDATE scratch_kv SET value=? WHERE site=? AND key=?').run(
    JSON.stringify(queue),
    SITE,
    DEFER_KV_KEY,
  );
}

async function readContent(row: { content_path: string }): Promise<string> {
  const path = isAbsolute(row.content_path) ? row.content_path : join(process.cwd(), row.content_path);
  return readFile(path, 'utf8');
}

function videoWatchRequests(): number {
  return world.requests.filter((u) => u.includes(`/watch?v=${VIDEO}`)).length;
}

/** Run a function with Date.now advanced (refresh cooldowns are wall-clock based). */
async function withAdvancedNow<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const realNow = Date.now;
  const future = realNow() + ms;
  Date.now = () => future;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

async function rssXml(db: Db, config: AppConfig): Promise<string> {
  const app = createApp(db, config);
  const res = await app.request(`http://internal.test/${SITE}`);
  assert.equal(res.status, 200);
  return res.text();
}

/** Pre-publish an item prematurely in the exact shape the source stores. */
async function seedPrematureItem(
  db: Db,
  config: AppConfig,
  storedDescription = DESCRIPTION,
  marked = true,
  wrapped = false,
): Promise<{ hash: string; path: string; doc: string }> {
  const hash = sha1(normalizeUrl(WATCH_URL));
  const dir = join(config.storage.data_dir, SITE);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${hash}.html`);
  const marker = marked ? ` ${PREMATURE_MARKER}="1"` : '';
  const article =
    `<figure><img src="https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg"></figure>\n` +
    `<p${marker}>${storedDescription}</p>`;
  const doc = wrapped
    ? `<html><head><title>t</title></head><body>${article}</body></html>`
    : article;
  await writeFile(path, doc, 'utf8');
  insertItem(db, {
    site: SITE,
    hash,
    url: normalizeUrl(WATCH_URL),
    title: TITLE,
    published_at: Date.parse(ANNOUNCED),
    first_seen: Date.now() - 60_000,
    content_path: path,
    content_hash: sha1(doc),
    raw_path: null,
  });
  return { hash, path, doc };
}

// ---------------------------------------------------------------------------
// Unit: availability / transcript classification and the retry band
// ---------------------------------------------------------------------------

test('transcript: upcoming/pending/empty-payload are pending; a playable uncaptioned video is permanently unavailable', async () => {
  const get =
    (opts: { page: string; payload?: string }) =>
    async (url: string): Promise<string> =>
      url.includes('fmt=json3') ? (opts.payload ?? '') : opts.page;

  assert.equal((await fetchTranscriptResult(VIDEO, get({ page: UPCOMING_PAGE }))).status, 'pending');
  assert.equal((await fetchTranscriptResult(VIDEO, get({ page: UNCAPTIONED_PAGE }))).status, 'unavailable');
  // A bot-gated player response is transient, never a permanent no-captions.
  assert.equal((await fetchTranscriptResult(VIDEO, get({ page: BOT_GATED_PAGE }))).status, 'pending');
  // A finished live stream still flagged post-live-DVR is transcribed normally.
  assert.equal(
    (await fetchTranscriptResult(VIDEO, get({ page: POST_LIVE_CAPTIONED_PAGE, payload: TRANSCRIPT }))).status,
    'ok',
  );
  // A broadcast airing now is deferred even when a partial caption track is
  // announced; a finished broadcast waits until its captions appear.
  assert.equal(
    (await fetchTranscriptResult(VIDEO, get({ page: LIVE_PAGE, payload: TRANSCRIPT }))).status,
    'pending',
  );
  assert.equal(
    (await fetchTranscriptResult(VIDEO, get({ page: ENDED_BROADCAST_PAGE }))).status,
    'pending',
  );
  assert.equal((await fetchTranscriptResult(VIDEO, get({ page: '<html>no player</html>' }))).status, 'pending');
  // An announced track that serves nothing (gated endpoint / captions being
  // generated): pending, never the permanent "no captions".
  assert.equal((await fetchTranscriptResult(VIDEO, get({ page: READY_PAGE, payload: '' }))).status, 'pending');
  assert.equal(
    (await fetchTranscriptResult(VIDEO, get({ page: READY_PAGE, payload: '{"events":[]}' }))).status,
    'pending',
  );
  // A failing caption endpoint: pending.
  assert.equal(
    (
      await fetchTranscriptResult(VIDEO, async (url) => {
        if (url.includes('fmt=json3')) throw new Error('502');
        return READY_PAGE;
      })
    ).status,
    'pending',
  );
  assert.equal((await fetchTranscriptResult(VIDEO, get({ page: READY_PAGE, payload: TRANSCRIPT }))).status, 'ok');
});

test('retry band: doubling from the minimum, capped at the maximum', () => {
  assert.equal(deferDelayMs(0), DEFER_RETRY_MIN_MS);
  assert.equal(deferDelayMs(1), DEFER_RETRY_MIN_MS * 2);
  assert.equal(deferDelayMs(2), DEFER_RETRY_MIN_MS * 4);
  assert.equal(deferDelayMs(50), 12 * 60 * 60 * 1000);
  assert.ok(Number.isFinite(deferDelayMs(10_000)));
});

test('looksIncompleteItem: description-only and placeholder bodies are incomplete; a real summary is not', () => {
  assert.equal(looksIncompleteItem('', DESCRIPTION), true);
  assert.equal(looksIncompleteItem('<p>No transcript available for this video.</p>', DESCRIPTION), true);
  assert.equal(looksIncompleteItem(`<p>${DESCRIPTION}</p>`, DESCRIPTION), true);
  assert.equal(looksIncompleteItem(`<p>${SUMMARY}</p>`, DESCRIPTION), false);
  // Without a known description only the exact placeholder counts.
  assert.equal(looksIncompleteItem(`<p>${DESCRIPTION}</p>`, ''), false);
});

// ---------------------------------------------------------------------------
// End to end: scheduled → playable with a pending transcript → ready
// ---------------------------------------------------------------------------

test('e2e: a scheduled stream is not indexed; after aging out of the feed it is indexed ONCE, once playable and captioned', async () => {
  await withSite(async ({ db, config }) => {
    // --- run 1: the stream is still upcoming (announced 9 days earlier) ---
    const r1 = await runSiteScrape(db, config, SITE);
    assert.equal(r1?.status, 'ok');
    assert.equal(r1?.newItems, 0);
    assert.deepEqual(itemRows(db), [], 'a scheduled stream must not be indexed');
    assert.equal(world.llmCalls, 0, 'no summary without a transcript');
    const queued = deferredQueue(db);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].videoId, VIDEO);
    assert.equal(queued[0].attempts, 0);
    assert.equal(queued[0].waiting, true);
    assert.ok(queued[0].nextAttemptAt > Date.now(), 'the retry is delayed, not immediate');
    assert.ok(!(await rssXml(db, config)).includes('<item>'), 'no early RSS entry');

    // --- run 2, right after: still upcoming, and still nothing published ---
    const r2 = await runSiteScrape(db, config, SITE);
    assert.equal(r2?.newItems, 0);
    assert.deepEqual(itemRows(db), []);
    assert.equal(deferredQueue(db).length, 1);
    assert.ok(!(await rssXml(db, config)).includes('<item>'));

    // --- run 3: the broadcast started (playable), transcript still pending ---
    forceDue(db, VIDEO);
    world.page = () => PENDING_PAGE;
    world.transcript = () => '';
    const r3 = await runSiteScrape(db, config, SITE);
    assert.equal(r3?.status, 'ok');
    assert.equal(r3?.newItems, 0);
    assert.deepEqual(itemRows(db), [], 'no contextless description-only entry is published');
    assert.equal(world.llmCalls, 0);
    const queued3 = deferredQueue(db);
    assert.equal(queued3.length, 1);
    // The broadcast wait does not consume the bounded budget; the first
    // bounded pending attempt starts it.
    assert.equal(queued3[0].attempts, 1);
    assert.equal(queued3[0].waiting, false);
    assert.ok(
      queued3[0].nextAttemptAt - Date.now() > deferDelayMs(0),
      'the bounded retry delay advances',
    );
    assert.ok(!(await rssXml(db, config)).includes('<item>'));

    // --- run 4: ready, and the video has aged OUT of the Atom feed ---
    forceDue(db, VIDEO);
    world.page = () => READY_PAGE;
    world.transcript = () => TRANSCRIPT;
    world.feed = EMPTY_FEED;
    const r4 = await runSiteScrape(db, config, SITE);
    assert.equal(r4?.status, 'ok');
    assert.equal(r4?.newItems, 1, 'exactly one item is created');

    const items = itemRows(db);
    assert.equal(items.length, 1, 'exactly one stored entry — no duplicate');
    const body = storedBodyHtml(await readContent(items[0]));
    assert.ok(body.includes(SUMMARY), 'the entry carries the transcript summary');
    assert.ok(!body.includes(DESCRIPTION), 'no description-only body');
    assert.equal(kvValue(db), null, 'the deferral queue is empty once the video is indexed');

    const xml = await rssXml(db, config);
    assert.equal((xml.match(/<item>/g) ?? []).length, 1, 'exactly one RSS entry');
    assert.ok(xml.includes(SUMMARY));
    assert.ok(!xml.includes(DESCRIPTION));
    // The feed date is the Atom <published>, unchanged by the deferral.
    const pubDate = /<pubDate>([^<]+)<\/pubDate>/.exec(xml)?.[1];
    assert.equal(pubDate, new Date(ANNOUNCED).toUTCString());
  });
});

test('e2e: a premature item already in the feed is refreshed IN PLACE — no duplicate, never removed', async () => {
  await withSite(async ({ db, config }) => {
    const premature = await seedPrematureItem(db, config);
    // Now ready, and no longer listed by the channel feed.
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;

    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 0, 'no duplicate item is created');

    const items = itemRows(db);
    assert.equal(items.length, 1, 'exactly one entry — the already-published one');
    assert.equal(items[0].hash, premature.hash);
    const content = await readFile(premature.path, 'utf8');
    const body = storedBodyHtml(content);
    assert.ok(body.includes(SUMMARY), 'the stored item now carries the transcript summary');
    assert.ok(!body.includes(DESCRIPTION));
    assert.ok(
      body.includes(`<img src="https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg">`),
      'the video thumbnail hero survives the in-place refresh',
    );
    assert.equal(items[0].content_hash, sha1(content), 'the content hash matches the refreshed file');

    const xml = await rssXml(db, config);
    assert.equal((xml.match(/<item>/g) ?? []).length, 1, 'still exactly one RSS entry');
    assert.ok(xml.includes(SUMMARY));

    // A further run is idempotent (and does not re-fetch the refreshed item on
    // every scrape).
    const requestsBefore = videoWatchRequests();
    const again = await runSiteScrape(db, config, SITE);
    assert.equal(again?.newItems, 0);
    assert.equal(itemRows(db).length, 1);
    assert.equal(await readFile(premature.path, 'utf8'), content);
    assert.equal(videoWatchRequests(), requestsBefore, 'the refreshed item is not re-checked every scrape');
  });
});

test('e2e: a positively verified current item is terminal — it is never re-fetched after the cooldown', async () => {
  await withSite(async ({ db, config }) => {
    await seedPrematureItem(db, config);
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;

    const first = await runSiteScrape(db, config, SITE);
    assert.equal(first?.status, 'ok');
    const requestsAfterRefresh = videoWatchRequests();

    const again = await withAdvancedNow(13 * 60 * 60 * 1000, () =>
      runSiteScrape(db, config, SITE),
    );
    assert.equal(again?.status, 'ok');
    assert.equal(
      videoWatchRequests(),
      requestsAfterRefresh,
      'a current item has no possible improvement and must not be re-verified',
    );
  });
});

test('e2e: a permanently uncaptioned item is terminal — no endless refresh re-parsing', async () => {
  await withSite(async ({ db, config }) => {
    const premature = await seedPrematureItem(db, config);
    world.page = () => UNCAPTIONED_PAGE;
    world.feed = EMPTY_FEED;

    const first = await runSiteScrape(db, config, SITE);
    assert.equal(first?.status, 'ok');
    assert.equal(await readFile(premature.path, 'utf8'), premature.doc);
    const requestsAfterFirst = videoWatchRequests();

    const again = await withAdvancedNow(13 * 60 * 60 * 1000, () =>
      runSiteScrape(db, config, SITE),
    );
    assert.equal(again?.status, 'ok');
    assert.equal(
      videoWatchRequests(),
      requestsAfterFirst,
      'a video that can never produce a transcript must not be re-checked',
    );
  });
});

test('e2e: a transient LLM failure is NOT terminal — it is retried after the cooldown', async () => {
  await withSite(async ({ db, config }) => {
    await seedPrematureItem(db, config);
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;
    world.llmStatus = 503;

    const first = await runSiteScrape(db, config, SITE);
    assert.equal(first?.status, 'ok');
    const requestsAfterFirst = videoWatchRequests();
    const llmCallsAfterFirst = world.llmCalls;

    const again = await withAdvancedNow(61 * 60 * 1000, () =>
      runSiteScrape(db, config, SITE),
    );
    assert.equal(again?.status, 'ok');
    assert.ok(
      videoWatchRequests() > requestsAfterFirst,
      'a transient failure must be retried, never recorded as permanent',
    );
    assert.ok(world.llmCalls > llmCallsAfterFirst);
  });
});

test('e2e: automatic refresh only repairs items with positive premature evidence', async () => {
  await withSite(async ({ db, config }) => {
    const legacy = await seedPrematureItem(db, config, DESCRIPTION, false);
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;

    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    assert.equal(await readFile(legacy.path, 'utf8'), legacy.doc);
    assert.equal(videoWatchRequests(), 0, 'an unmarked legacy item is not fetched automatically');
  });
});

test('e2e: a fresh complete insert is not re-summarized by the post-scrape refresh', async () => {
  await withSite(async ({ db, config }) => {
    world.page = () => READY_PAGE;

    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 1);
    assert.equal(world.llmCalls, 1, 'parse summarizes once; refresh leaves the fresh entry untouched');
    const items = itemRows(db);
    assert.equal(items.length, 1);
    const content = await readContent(items[0]);
    assert.ok(storedBodyHtml(content).includes(SUMMARY));

    const watchRequests = videoWatchRequests();
    const llmCalls = world.llmCalls;
    const again = await runSiteScrape(db, config, SITE);
    assert.equal(again?.newItems, 0);
    assert.equal(videoWatchRequests(), watchRequests, 'no extra page request for a healthy stored item');
    assert.equal(world.llmCalls, llmCalls, 'no extra LLM call for a healthy stored item');
    assert.equal(await readContent(items[0]), content);
  });
});

test('e2e: explicit reprocess can still repair an unmarked legacy premature item', async () => {
  await withSite(async ({ db, config }) => {
    const oldDescription = `${DESCRIPTION} Links: https://example.com/old`;
    const legacy = await seedPrematureItem(db, config, oldDescription, false);
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;

    const automatic = await runSiteScrape(db, config, SITE);
    assert.equal(automatic?.status, 'ok');
    assert.equal(await readFile(legacy.path, 'utf8'), legacy.doc);

    const log = { info() {}, warn() {}, error() {}, debug() {} };
    const ctx = makeContext(db, SITE, config, 'refresh');
    const refreshed = await refreshStoredItems(ctx, buildBackends(config, log), {
      db,
      site: SITE,
      log,
      explicit: true,
    });
    assert.equal(refreshed.refreshed, 1);
    const body = storedBodyHtml(await readFile(legacy.path, 'utf8'));
    assert.ok(body.includes(SUMMARY));
    assert.ok(!body.includes(oldDescription));

    const content = await readFile(legacy.path, 'utf8');
    const llmCalls = world.llmCalls;
    const again = await refreshStoredItems(ctx, buildBackends(config, log), {
      db,
      site: SITE,
      log,
      explicit: true,
    });
    assert.equal(again.refreshed, 0, 'a healthy stored summary is not rewritten');
    assert.equal(world.llmCalls, llmCalls, 'a healthy stored summary is not re-summarized');
    assert.equal(await readFile(legacy.path, 'utf8'), content);
  });
});

test('e2e: dollar sequences in a refreshed summary are inserted literally', async () => {
  await withSite(async ({ db, config }) => {
    const premature = await seedPrematureItem(db, config, DESCRIPTION, true, true);
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;
    world.llmText = 'The attack costs $1 billion and $& more.';

    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    const body = storedBodyHtml(await readFile(premature.path, 'utf8'));
    assert.ok(body.includes('The attack costs $1 billion and $&amp; more.'));
  });
});

test('e2e: a permanently-pending marked item exhausts its refresh budget', async () => {
  await withSite(async ({ db, config }) => {
    await seedPrematureItem(db, config);
    world.page = () => PENDING_PAGE;
    world.transcript = () => '';
    world.feed = EMPTY_FEED;

    for (let i = 0; i < REFRESH_MAX_ATTEMPTS; i++) {
      await withAdvancedNow((i + 1) * 13 * 60 * 60 * 1000, () =>
        runSiteScrape(db, config, SITE),
      );
    }
    const requests = videoWatchRequests();
    const after = await withAdvancedNow(
      (REFRESH_MAX_ATTEMPTS + 1) * 13 * 60 * 60 * 1000,
      () => runSiteScrape(db, config, SITE),
    );
    assert.equal(after?.status, 'ok');
    assert.equal(videoWatchRequests(), requests, 'a finite pending refresh stops after the budget');
  });
});

test('e2e: a scheduled broadcast stays eligible past the refresh budget', async () => {
  await withSite(async ({ db, config }) => {
    const premature = await seedPrematureItem(db, config);
    world.page = () => LIVE_PAGE;
    world.feed = EMPTY_FEED;

    for (let i = 0; i < REFRESH_MAX_ATTEMPTS + 1; i++) {
      await withAdvancedNow((i + 1) * 13 * 60 * 60 * 1000, () =>
        runSiteScrape(db, config, SITE),
      );
    }

    world.page = () => READY_PAGE;
    world.transcript = () => TRANSCRIPT;
    const ready = await withAdvancedNow(
      (REFRESH_MAX_ATTEMPTS + 2) * 13 * 60 * 60 * 1000,
      () => runSiteScrape(db, config, SITE),
    );
    assert.equal(ready?.status, 'ok');
    const body = storedBodyHtml(await readFile(premature.path, 'utf8'));
    assert.ok(body.includes(SUMMARY), 'a waiting broadcast remains eligible for later repair');
  });
});

test('e2e: a changed description does not strand a premature item as current', async () => {
  await withSite(async ({ db, config }) => {
    const oldDescription = 'Announcement text from before the broadcast.';
    const premature = await seedPrematureItem(db, config, oldDescription);
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;

    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 0);
    const body = storedBodyHtml(await readFile(premature.path, 'utf8'));
    assert.ok(body.includes(SUMMARY), 'the transcript summary replaces the stale description');
    assert.ok(!body.includes(oldDescription));
  });
});

test('e2e: a real marker produced at publish time is later upgraded once an endpoint is configured', async () => {
  await withSite(async ({ db, config }) => {
    world.page = () => READY_PAGE;
    const llm = config.backends.llm;
    config.backends.llm = [];

    const first = await runSiteScrape(db, config, SITE);
    assert.equal(first?.status, 'ok');
    assert.equal(first?.newItems, 1);
    const before = itemRows(db);
    assert.equal(before.length, 1);
    assert.ok(
      storedBodyHtml(await readContent(before[0])).includes(DESCRIPTION),
      'without an endpoint the description fallback is stored by parse',
    );

    config.backends.llm = llm;
    const again = await withAdvancedNow(61 * 60 * 1000, () =>
      runSiteScrape(db, config, SITE),
    );
    assert.equal(again?.status, 'ok');
    assert.equal(again?.newItems, 0);
    const after = itemRows(db);
    assert.equal(after.length, 1, 'no duplicate is created');
    assert.equal(after[0].hash, before[0].hash);
    const body = storedBodyHtml(await readContent(after[0]));
    assert.ok(body.includes(SUMMARY), 'the later-configured endpoint upgrades the item in place');
    assert.ok(!body.includes(DESCRIPTION));
  });
});

test('e2e: a video that never becomes ready exhausts its bounded deferrals and stays unpublished', async () => {
  await withSite(async ({ db, config }) => {
    world.page = () => BOT_GATED_PAGE;

    for (let i = 0; i < DEFER_MAX_ATTEMPTS; i++) {
      const res = await runSiteScrape(db, config, SITE);
      assert.equal(res?.status, 'ok');
      assert.equal(res?.newItems, 0);
      const entry = deferredQueue(db).find((v) => v.videoId === VIDEO);
      if (entry && !entry.exhausted) forceDue(db, VIDEO);
    }
    const exhausted = deferredQueue(db).find((v) => v.videoId === VIDEO);
    assert.equal(exhausted?.exhausted, true);
    assert.deepEqual(itemRows(db), [], 'a never-ready video is never published without context');
    assert.equal((await rssXml(db, config)).includes('<item>'), false);

    const requests = videoWatchRequests();
    const again = await runSiteScrape(db, config, SITE);
    assert.equal(again?.newItems, 0);
    assert.equal(videoWatchRequests(), requests, 'discover must not resurrect an exhausted video');
    assert.deepEqual(itemRows(db), []);
  });
});

test('e2e: an active broadcast is deferred and indexed once it ends with captions', async () => {
  await withSite(async ({ db, config }) => {
    world.page = () => LIVE_PAGE;

    const live = await runSiteScrape(db, config, SITE);
    assert.equal(live?.status, 'ok');
    assert.equal(live?.newItems, 0, 'a broadcast airing now is not indexed');
    assert.deepEqual(itemRows(db), []);
    assert.equal(deferredQueue(db).length, 1);

    forceDue(db, VIDEO);
    world.page = () => READY_PAGE;
    world.feed = EMPTY_FEED;
    const ready = await runSiteScrape(db, config, SITE);
    assert.equal(ready?.status, 'ok');
    assert.equal(ready?.newItems, 1);
    const items = itemRows(db);
    assert.equal(items.length, 1);
    assert.ok(storedBodyHtml(await readContent(items[0])).includes(SUMMARY));
  });
});

test('e2e: a published item whose video is STILL pending is neither removed nor duplicated', async () => {
  await withSite(async ({ db, config }) => {
    const premature = await seedPrematureItem(db, config);
    world.page = () => PENDING_PAGE;
    world.transcript = () => '';
    world.feed = EMPTY_FEED;

    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    assert.equal(itemRows(db).length, 1, 'the published item is never removed');
    assert.equal(await readFile(premature.path, 'utf8'), premature.doc, 'its content is untouched');
    assert.equal(deferredQueue(db).length, 0, 'refresh never enqueues an already-published item');
    assert.equal((await rssXml(db, config)).includes('<item>'), true);
  });
});

test('e2e: a playable video with genuinely no captions is published immediately (permanent, not deferred)', async () => {
  await withSite(async ({ db, config }) => {
    world.page = () => UNCAPTIONED_PAGE;
    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 1);
    const items = itemRows(db);
    assert.equal(items.length, 1);
    assert.ok(storedBodyHtml(await readContent(items[0])).includes(DESCRIPTION));
    assert.equal(kvValue(db), null, 'a permanent absence is never queued');
  });
});

test('e2e: two upcoming videos parsed concurrently are both kept in the deferral queue', async () => {
  await withSite(async ({ db, config }) => {
    config.defaults.scrape_concurrency = 2;
    world.feed = () =>
      feedXml([
        { id: VIDEO, title: TITLE, published: ANNOUNCED },
        { id: OTHER_VIDEO, title: 'bitcoin++ Advent 2026: PIPEs v2', published: ANNOUNCED },
      ]);
    world.page = () => UPCOMING_PAGE;
    world.otherPage = () => UPCOMING_PAGE;

    const res = await runSiteScrape(db, config, SITE);
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 0);
    assert.deepEqual(
      deferredQueue(db)
        .map((v) => v.videoId)
        .sort(),
      [VIDEO, OTHER_VIDEO].sort(),
      'neither concurrent deferral may be lost to a stale queue write',
    );
  });
});

test('summarizeParseResults: a module-declared deferral is a skip, not an error or a weak article', async () => {
  const { summarizeParseResults } = await import('../src/scraper.ts');
  const quality = { parsed: 0, bodyGood: 0, dateGood: 0 };
  const out = summarizeParseResults(
    [
      { ok: true, inserted: 0, bodyGood: false, dateGood: false, paywalled: false, picture: false, deferred: true },
      { ok: true, inserted: 1, bodyGood: true, dateGood: true, paywalled: false, picture: false },
    ],
    quality,
  );
  assert.deepEqual(out, { newItems: 1, paywalled: 0, pictures: 0, deferred: 1 });
  // The deferred candidate never drags the extraction-quality rates down.
  assert.deepEqual(quality, { parsed: 1, bodyGood: 1, dateGood: 1 });
});

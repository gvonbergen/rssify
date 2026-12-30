import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import type { Logger } from '../src/logger.ts';
import {
  defaultLlmFetch,
  llmChat,
  resolveLlmEndpoints,
  type LlmEndpointConfig,
  type LlmFetch,
} from '../src/llm.ts';
import {
  extractChannelHandle,
  extractChannelId,
  extractVideoId,
  extractYtInitialJson,
  fetchTranscript,
  parseChannelFeed,
  summarizePrompt,
  textToHtml,
  type ChannelFeedVideo,
} from '../src/youtube.ts';
import type { Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';
import { add } from '../src/add.ts';
import { getSite, insertSection, insertSite } from '../src/db.ts';
import { persistArticle, runSiteScrape } from '../src/scraper.ts';
import { createApp } from '../src/server.ts';
import {
  makeTempDir,
  openTempDb,
  removeTempDir,
  sectionRow,
  seedSite,
  siteRow,
} from './helpers.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const VIDEO = 'e6XxDsL6DIM';
const CHANNEL = 'UCX6OcaQzarpRNIcoPKGivGg';

const VLLM: LlmEndpointConfig = {
  name: 'vllm',
  base_url: 'http://127.0.0.1:8000/v1',
  model: 'local-model',
};
const OPENROUTER: LlmEndpointConfig = {
  name: 'openrouter',
  base_url: 'https://openrouter.ai/api/v1',
  model: 'openai/gpt-4o-mini',
  api_key: 'test-key',
};

// --- transcript fixtures (keyless timedtext flow) ---

function playerResponsePage(
  captions?: Array<{ baseUrl: string; kind?: string; languageCode?: string }>,
  extras: {
    defaultAudioLanguage?: string;
    defaultAudioTrackIndex?: number;
    audioTracks?: Array<{ captionTrackIndices?: number[]; defaultCaptionTrackIndex?: number }>;
  } = {},
): string {
  const { defaultAudioLanguage, ...rendererExtras } = extras;
  const json = {
    videoDetails: {
      videoId: VIDEO,
      title: 'I Survived 50 Hours In The Ocean',
      ...(defaultAudioLanguage ? { defaultAudioLanguage } : {}),
    },
    captions:
      captions === undefined
        ? {}
        : {
            playerCaptionsTracklistRenderer: {
              captionTracks: captions,
              ...rendererExtras,
            },
          },
    // braces + an escaped quote inside a string value: the balanced-brace
    // scanner must survive them.
    description: { text: 'a { brace } and "quoted" { value' },
  };
  return `<html><head><title>t</title></head><body><script>var ytInitialPlayerResponse = ${JSON.stringify(
    json,
  )};</script><p>body</p></body></html>`;
}

const JSON3 = {
  events: [
    { t: 0, d: 1.2, segs: [{ utf8: 'Hello ' }, { utf8: 'world.' }] },
    { t: 1.2, d: 0.5 },
    { t: 1.7, d: 2.0, segs: [{ utf8: ' Second ' }, { utf8: 'sentence.' }] },
  ],
};

function transcriptStub(page: string | (() => never), payload: string | object): (url: string) => Promise<string> {
  return async (url: string) => {
    if (url.includes('/watch?v=')) return typeof page === 'string' ? page : (page as () => never)();
    if (url.includes('fmt=json3')) return typeof payload === 'string' ? payload : JSON.stringify(payload);
    throw new Error(`unexpected url ${url}`);
  };
}

const GERMAN_TRACKS = [
  { baseUrl: 'https://www.youtube.com/api/timedtext?v=ID&lang=en&kind=asr', kind: 'asr', languageCode: 'en' },
  { baseUrl: 'https://www.youtube.com/api/timedtext?v=ID&lang=de', languageCode: 'de' },
];
const EN_ASR_TRACKS = [
  { baseUrl: 'https://www.youtube.com/api/timedtext?v=ID&lang=en&kind=asr', kind: 'asr', languageCode: 'en' },
];

// --- module-parse fixtures (the real sites/youtube-channel.ts module) ---

function moduleCtx(llm?: ScraperContext['llm']): ScraperContext {
  return {
    logger: { info: (a: unknown, m?: string) => console.log("L:", m, a), warn: (a: unknown, m?: string) => console.log("W:", m, a), error: (a: unknown, m?: string) => console.log("E:", m, a), debug: () => {} },
    config: { youtube: { channelId: CHANNEL, handle: '@MrBeast', name: 'MrBeast' } },
    kv: { get: async () => null, set: async () => {}, del: async () => {} },
    engine: 'plain',
    discoverMax: 100,
    follow: true,
    followDepth: 3,
    followUntil404: false,
    waitMs: 0,
    ...(llm ? { llm } : {}),
  };
}

function stubBackends(get: (url: string) => Promise<string>): Backends {
  return {
    plain: { fetch: get },
    camofox: { fetch: async () => { throw new Error('not used'); } },
    firecrawl: { scrape: async () => { throw new Error('not used'); } },
  } as unknown as Backends;
}

const ITEM_WITH_PAYLOAD: DiscoveredItem = {
  url: `https://www.youtube.com/watch?v=${VIDEO}`,
  hintTitle: 'I Survived 50 Hours In The Ocean',
  hintDate: '2026-07-03T11:25:41+00:00',
  payload: {
    videoId: VIDEO,
    title: 'I Survived 50 Hours In The Ocean',
    url: `https://www.youtube.com/watch?v=${VIDEO}`,
    published: '2026-07-03T11:25:41+00:00',
    description:
      'We tried to survive 50 hours in the middle of the ocean, with no food and no sleep.',
    thumbnail: `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`,
    channelName: 'MrBeast',
  } satisfies Partial<ChannelFeedVideo>,
};

function okLlm(content: string): LlmFetch {
  return async () => ({
    status: 200,
    ok: true,
    text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
  });
}

// ---------------------------------------------------------------------------
// Atom feed parsing
// ---------------------------------------------------------------------------

test('parseChannelFeed: parses the YouTube channel Atom feed fixture (ids, dates, descriptions, thumbnails, order)', () => {
  const xml = readFileSync(join(FIXTURES, 'youtube-channel-feed.xml'), 'utf8');
  const feed = parseChannelFeed(xml);
  assert.equal(feed.feedTitle, 'MrBeast');
  assert.equal(feed.authorName, 'MrBeast');
  assert.equal(feed.videos.length, 3);
  const [v1, , v3] = feed.videos;
  assert.equal(v1.videoId, 'e6XxDsL6DIM');
  assert.equal(v1.title, 'I Survived 50 Hours In The Ocean');
  assert.equal(v1.url, `https://www.youtube.com/watch?v=${VIDEO}`);
  assert.equal(v1.published, '2026-07-03T11:25:41+00:00');
  assert.ok(v1.description.includes('50 hours in the middle of the ocean'));
  assert.equal(v1.thumbnail, `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`);
  assert.equal(v1.channelName, 'MrBeast');
  // feed order is newest first — preserved
  assert.equal(v3.videoId, 'Ks-_1hmWs9k');
});

test('parseChannelFeed: falls back to plain <id>/<published> when the yt: namespace is absent', () => {
  const xml = [
    '<?xml version="1.0"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    '<title>Ch</title><author><name>Ch</name></author>',
    '<entry>',
    '<id>tag:youtube.com,2011:video/abcdefgh123</id>',
    '<title>V</title>',
    '<link href="https://www.youtube.com/watch?v=abcdefgh123"/>',
    '<published>2026-01-01T00:00:00Z</published>',
    '<media:group><media:description>desc</media:description></media:group>',
    '</entry>',
    '</feed>',
  ].join('');
  const feed = parseChannelFeed(xml);
  assert.equal(feed.videos.length, 1);
  assert.equal(feed.videos[0].videoId, 'abcdefgh123');
  assert.equal(feed.videos[0].published, '2026-01-01T00:00:00Z');
  assert.equal(feed.videos[0].description, 'desc');
});

// ---------------------------------------------------------------------------
// Channel / video id extraction
// ---------------------------------------------------------------------------

test('extractChannelId: from /channel/UC… URLs, the canonical link, and embedded JSON fields', () => {
  assert.equal(extractChannelId(`https://www.youtube.com/channel/${CHANNEL}`), CHANNEL);
  assert.equal(extractChannelId(`https://m.youtube.com/channel/${CHANNEL}?x=1`), CHANNEL);
  const page = `<html><head><link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}"></head><body></body></html>`;
  assert.equal(extractChannelId('https://www.youtube.com/@somehandle', page), CHANNEL);
  assert.equal(extractChannelId('https://www.youtube.com/@somehandle', `<script>{"externalId":"${CHANNEL}"}</script>`), CHANNEL);
  assert.equal(extractChannelId('https://example.com/channel/UCx', page), null);
  assert.equal(extractChannelId(`https://www.youtube.com/watch?v=${VIDEO}`), null);
  assert.equal(extractChannelId('not a url'), null);
});

test('extractChannelHandle: reads the canonicalBaseUrl field', () => {
  assert.equal(
    extractChannelHandle('<script>var ytInitialData = {"channel": {"canonicalBaseUrl": "/@mkbhd"}};</script>'),
    '@mkbhd',
  );
  assert.equal(extractChannelHandle('<html></html>'), null);
});

test('extractVideoId: watch / shorts / embed / live URLs', () => {
  assert.equal(extractVideoId(`https://www.youtube.com/watch?v=${VIDEO}&t=12s`), VIDEO);
  assert.equal(extractVideoId(`https://www.youtube.com/shorts/${VIDEO}`), VIDEO);
  assert.equal(extractVideoId(`https://www.youtube.com/embed/${VIDEO}?autoplay=1`), VIDEO);
  assert.equal(extractVideoId(`https://www.youtube.com/live/${VIDEO}`), VIDEO);
  assert.equal(extractVideoId(`https://youtu.be/${VIDEO}`), null); // not a youtube.com host
  assert.equal(extractVideoId('https://example.com/watch?v=abcdefgh123'), null);
  assert.equal(extractVideoId('https://www.youtube.com/watch?v=short'), null);
});

// ---------------------------------------------------------------------------
// Transcript (keyless timedtext)
// ---------------------------------------------------------------------------

test('extractYtInitialJson: balanced-brace scan survives braces and escapes inside strings', () => {
  const page = playerResponsePage(GERMAN_TRACKS);
  const json = extractYtInitialJson(page, 'ytInitialPlayerResponse');
  assert.ok(json);
  const parsed = JSON.parse(json!);
  assert.equal(parsed.description.text, 'a { brace } and "quoted" { value');
  assert.equal(extractYtInitialJson('<html>no marker here</html>', 'ytInitialPlayerResponse'), null);
});

test('fetchTranscript: keyless timedtext flow — manual caption track preferred over asr, json3 text joined', async () => {
  const t = await fetchTranscript(VIDEO, transcriptStub(playerResponsePage(GERMAN_TRACKS), JSON3));
  assert.ok(t);
  assert.equal(t!.language, 'de'); // the manual track, not the en asr one
  assert.equal(t!.text, 'Hello world. Second sentence.');
});

test('fetchTranscript: asr-only tracks are used when no manual track exists', async () => {
  const t = await fetchTranscript(VIDEO, transcriptStub(playerResponsePage(EN_ASR_TRACKS), JSON3));
  assert.ok(t);
  assert.equal(t!.language, 'en');
});

test('fetchTranscript: prefers the video default audio language over an arbitrary manual subtitle track', async () => {
  let requestedTrack = '';
  const get = transcriptStub(
    playerResponsePage(GERMAN_TRACKS, { defaultAudioLanguage: 'en' }),
    JSON3,
  );
  const t = await fetchTranscript(VIDEO, async (url) => {
    if (url.includes('fmt=json3')) requestedTrack = url;
    return get(url);
  });
  assert.ok(t);
  assert.equal(t!.language, 'en');
  assert.match(requestedTrack, /lang=en/);
});

test('fetchTranscript: defaultAudioTrackIndex identifies the spoken language when videoDetails has none', async () => {
  const tracks = [
    { baseUrl: 'https://www.youtube.com/api/timedtext?v=ID&lang=de', languageCode: 'de' },
    { baseUrl: 'https://www.youtube.com/api/timedtext?v=ID&lang=fr', languageCode: 'fr' },
  ];
  const t = await fetchTranscript(
    VIDEO,
    transcriptStub(
      playerResponsePage(tracks, {
        defaultAudioTrackIndex: 1,
        audioTracks: [
          { captionTrackIndices: [0] },
          { captionTrackIndices: [1], defaultCaptionTrackIndex: 1 },
        ],
      }),
      JSON3,
    ),
  );
  assert.ok(t);
  assert.equal(t!.language, 'fr');
});

test('fetchTranscript: the spoken default audio language wins even when only a translated track exists', async () => {
  let requestedTrack = '';
  const get = transcriptStub(
    playerResponsePage(EN_ASR_TRACKS, { defaultAudioLanguage: 'de' }),
    JSON3,
  );
  const t = await fetchTranscript(VIDEO, async (url) => {
    if (url.includes('fmt=json3')) requestedTrack = url;
    return get(url);
  });
  assert.ok(t);
  // The text still comes from the available (English) track, but the summary
  // language is the video's spoken language.
  assert.equal(t!.text, 'Hello world. Second sentence.');
  assert.equal(t!.language, 'de');
  assert.match(requestedTrack, /lang=en/);
});

test('fetchTranscript: no caption tracks → null (no transcript, not an error)', async () => {
  const t = await fetchTranscript(VIDEO, transcriptStub(playerResponsePage(undefined), JSON3));
  assert.equal(t, null);
});

test('fetchTranscript: no ytInitialPlayerResponse on the page → null', async () => {
  const t = await fetchTranscript(VIDEO, transcriptStub('<html><body>no script</body></html>', JSON3));
  assert.equal(t, null);
});

test('fetchTranscript: a failing watch-page fetch → null (never throws)', async () => {
  const t = await fetchTranscript(VIDEO, async () => {
    throw new Error('plain fetch https://www.youtube.com/watch -> 404');
  });
  assert.equal(t, null);
});

test('fetchTranscript: empty json3 payload (no segments) → null', async () => {
  const t = await fetchTranscript(
    VIDEO,
    transcriptStub(playerResponsePage(EN_ASR_TRACKS), { events: [{ t: 0, d: 1 }] }),
  );
  assert.equal(t, null);
});

test('fetchTranscript: returns the full transcript — no silent prefix truncation', async () => {
  const long = { events: [{ t: 0, d: 9, segs: [{ utf8: 'x'.repeat(30_000) }, { utf8: ' TAIL_TOPIC' }] }] };
  const t = await fetchTranscript(VIDEO, transcriptStub(playerResponsePage(EN_ASR_TRACKS), long));
  assert.ok(t);
  assert.equal(t!.text.length, 30_011);
  assert.ok(t!.text.endsWith('TAIL_TOPIC'));
});

// ---------------------------------------------------------------------------
// Prompt + HTML helpers
// ---------------------------------------------------------------------------

test('summarizePrompt: the prompt carries the transcript and the requested language', () => {
  const { system, user } = summarizePrompt('the transcript words', 'zz-TEST');
  assert.ok(system.includes('zz-TEST'));
  assert.ok(user.includes('the transcript words'));
  assert.ok(user.includes('zz-TEST'));
});

test('textToHtml: blank lines split paragraphs; HTML is escaped', () => {
  assert.equal(
    textToHtml('first para\nsecond\n\nthird <b>para</b> & amp'),
    '<p>first para second</p>\n<p>third &lt;b&gt;para&lt;/b&gt; &amp; amp</p>',
  );
  assert.equal(textToHtml(''), '<p></p>');
});

// ---------------------------------------------------------------------------
// LLM endpoint resolution (selection / failover order)
// ---------------------------------------------------------------------------

function cfgWithLlm(overrides?: { backends?: unknown; defaults?: Partial<AppConfig['defaults']> }): AppConfig {
  const cfg = structuredClone(DEFAULT_CONFIG) as AppConfig;
  if (overrides?.backends !== undefined) (cfg.backends as Record<string, unknown>)['llm'] = overrides.backends;
  if (overrides?.defaults) cfg.defaults = { ...cfg.defaults, ...overrides.defaults };
  return cfg;
}

test('resolveLlmEndpoints: no backends.llm configured → empty list, language auto (normal supported state)', () => {
  assert.deepEqual(resolveLlmEndpoints(structuredClone(DEFAULT_CONFIG)), { endpoints: [], language: 'auto' });
});

test('resolveLlmEndpoints: default order is local vLLM first, OpenRouter as failover', () => {
  const cfg = cfgWithLlm({ backends: [VLLM, OPENROUTER] });
  const r = resolveLlmEndpoints(cfg);
  assert.deepEqual(r.endpoints.map((e) => e.name), ['vllm', 'openrouter']);
  assert.equal(r.language, 'auto');
});

test('resolveLlmEndpoints: per-feed config_json llm.priority replaces the global order', () => {
  const cfg = cfgWithLlm({ backends: [VLLM, OPENROUTER] });
  const r = resolveLlmEndpoints(cfg, { llm: { priority: ['openrouter', 'vllm'] } });
  assert.deepEqual(r.endpoints.map((e) => e.name), ['openrouter', 'vllm']);
});

test('resolveLlmEndpoints: unknown priority names are dropped, duplicates removed', () => {
  const cfg = cfgWithLlm({ backends: [VLLM, OPENROUTER] });
  const r = resolveLlmEndpoints(cfg, { llm: { priority: ['openrouter', 'bogus', 'openrouter'] } });
  assert.deepEqual(r.endpoints.map((e) => e.name), ['openrouter']);
});

test('resolveLlmEndpoints: default priority names missing from the configured endpoints fall back to config order', () => {
  const local = { ...VLLM, name: 'local' };
  const onlyLocal = cfgWithLlm({ backends: [local] });
  assert.deepEqual(resolveLlmEndpoints(onlyLocal).endpoints.map((e) => e.name), ['local']);
  const both = cfgWithLlm({ backends: [local, OPENROUTER] });
  assert.deepEqual(resolveLlmEndpoints(both).endpoints.map((e) => e.name), [
    'local',
    'openrouter',
  ]);
});

test('resolveLlmEndpoints: a per-feed priority that matches nothing keeps the configured endpoints usable', () => {
  const cfg = cfgWithLlm({ backends: [VLLM, OPENROUTER] });
  const r = resolveLlmEndpoints(cfg, { llm: { priority: ['typo'] } });
  assert.deepEqual(r.endpoints.map((e) => e.name), ['vllm', 'openrouter']);
});

test('resolveLlmEndpoints: empty priority → all configured entries in config order', () => {
  const cfg = cfgWithLlm({ backends: [OPENROUTER, VLLM], defaults: { llm: { ...DEFAULT_CONFIG.defaults.llm, priority: [] } } });
  const r = resolveLlmEndpoints(cfg);
  assert.deepEqual(r.endpoints.map((e) => e.name), ['openrouter', 'vllm']);
});

test('resolveLlmEndpoints: entries missing name/base_url/model are dropped', () => {
  const cfg = cfgWithLlm({
    backends: [
      { name: 'no-base', model: 'm' },
      { name: 'no-model', base_url: 'http://x' },
      VLLM,
    ],
  });
  const r = resolveLlmEndpoints(cfg);
  assert.deepEqual(r.endpoints.map((e) => e.name), ['vllm']);
});

test('resolveLlmEndpoints: per-feed language override wins; the global default propagates when absent', () => {
  const cfg = cfgWithLlm({ backends: [VLLM] });
  assert.equal(resolveLlmEndpoints(cfg, { llm: { language: 'de' } }).language, 'de');
  assert.equal(resolveLlmEndpoints(cfg).language, 'auto');
  const cfgFr = cfgWithLlm({ backends: [VLLM], defaults: { llm: { ...DEFAULT_CONFIG.defaults.llm, language: 'fr' } } });
  assert.equal(resolveLlmEndpoints(cfgFr).language, 'fr');
  const cfgBlank = cfgWithLlm({
    backends: [VLLM],
    defaults: { llm: { ...DEFAULT_CONFIG.defaults.llm, language: '   ' } },
  });
  assert.equal(resolveLlmEndpoints(cfgBlank).language, 'auto');
  assert.equal(
    resolveLlmEndpoints(cfgBlank, { llm: { language: '  de  ' } }).language,
    'de',
  );
});

test('resolveLlmEndpoints: the global default request timeout propagates to endpoints without their own', () => {
  const cfg = cfgWithLlm({ backends: [{ ...VLLM, request_timeout_ms: 30_000 }, OPENROUTER] });
  const r = resolveLlmEndpoints(cfg);
  assert.equal(r.endpoints[0].request_timeout_ms, 30_000);
  assert.equal(r.endpoints[1].request_timeout_ms, DEFAULT_CONFIG.defaults.llm.request_timeout_ms);
});

// ---------------------------------------------------------------------------
// llmChat (OpenAI-compatible call)
// ---------------------------------------------------------------------------

test('llmChat: posts /chat/completions with the model + bearer key and returns the trimmed content', async () => {
  const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
  const fetchStub: LlmFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ choices: [{ message: { content: '  summary text  ' } }] }),
    };
  };
  const out = await llmChat(OPENROUTER, { system: 's', user: 'u', fetch: fetchStub });
  assert.equal(out, 'summary text');
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  const body = JSON.parse(calls[0].init.body) as { model: string; messages: unknown };
  assert.equal(body.model, 'openai/gpt-4o-mini');
  assert.deepEqual(body.messages, [
    { role: 'system', content: 's' },
    { role: 'user', content: 'u' },
  ]);
  assert.equal(calls[0].init.headers['authorization'], 'Bearer test-key');
});

test('llmChat: a base_url that already ends in /chat/completions is not doubled', async () => {
  let url = '';
  const out = await llmChat(
    { name: 'x', base_url: 'http://127.0.0.1:8000/v1/chat/completions', model: 'm' },
    {
      system: 's',
      user: 'u',
      fetch: async (u) => {
        url = u;
        return { status: 200, ok: true, text: async () => '{"choices":[{"message":{"content":"ok"}}]}' };
      },
    },
  );
  assert.equal(out, 'ok');
  assert.equal(url, 'http://127.0.0.1:8000/v1/chat/completions');
});

test('llmChat: the endpoint request_timeout_ms is forwarded to the transport', async () => {
  let seen: number | undefined;
  await llmChat(
    { ...VLLM, request_timeout_ms: 4321 },
    {
      system: 's',
      user: 'u',
      fetch: async (_url, init) => {
        seen = init.timeoutMs;
        return { status: 200, ok: true, text: async () => '{"choices":[{"message":{"content":"ok"}}]}' };
      },
    },
  );
  assert.equal(seen, 4321);
});

test('llmChat: non-2xx, non-JSON, and empty content all throw (so failover advances)', async () => {
  const non2xx: LlmFetch = async () => ({ status: 500, ok: false, text: async () => 'server error' });
  await assert.rejects(llmChat(VLLM, { system: 's', user: 'u', fetch: non2xx }), /500/);
  const nonJson: LlmFetch = async () => ({ status: 200, ok: true, text: async () => 'not json' });
  await assert.rejects(llmChat(VLLM, { system: 's', user: 'u', fetch: nonJson }), /non-JSON/);
  const empty: LlmFetch = async () => ({ status: 200, ok: true, text: async () => '{"choices":[{"message":{"content":""}}]}' });
  await assert.rejects(llmChat(VLLM, { system: 's', user: 'u', fetch: empty }), /empty content/);
});

test('defaultLlmFetch: the timeout stays live until the response body is read', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    const signal = (init as RequestInit | undefined)?.signal;
    return {
      status: 200,
      ok: true,
      text: () =>
        new Promise<string>((_resolve, reject) => {
          if (!signal) return reject(new Error('missing request signal'));
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    } as Response;
  }) as typeof fetch;
  try {
    const res = await defaultLlmFetch('http://llm.test/v1/chat/completions', {
      method: 'POST',
      headers: {},
      body: '{}',
      timeoutMs: 20,
    });
    const settled = res.text().then(
      () => false,
      () => true,
    );
    const timedOut = await Promise.race([
      settled,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
    ]);
    assert.equal(timedOut, true, 'a stalled body must be aborted by the request timeout');
    const llmRejected = await Promise.race([
      llmChat({ ...VLLM, request_timeout_ms: 20 }, { system: 's', user: 'u' }).then(
        () => false,
        () => true,
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
    ]);
    assert.equal(llmRejected, true, 'llmChat must throw so failover advances when the body stalls');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// The shared module (sites/youtube-channel.ts): discover + parse
// ---------------------------------------------------------------------------

test('youtube-channel discover: the Atom feed via plain fetch → items with the feed payload (newest first)', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const xml = readFileSync(join(FIXTURES, 'youtube-channel-feed.xml'), 'utf8');
  const items = await mod.discover(
    moduleCtx(),
    stubBackends(async (url) => {
      if (url.includes('feeds/videos.xml')) return xml;
      throw new Error(`unexpected url ${url}`);
    }),
    { section: 'videos', indexUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}` } satisfies SectionRef,
  );
  assert.equal(items.length, 3);
  assert.equal(items[0].url, `https://www.youtube.com/watch?v=${VIDEO}`);
  assert.equal(items[0].hintTitle, 'I Survived 50 Hours In The Ocean');
  assert.equal(items[0].hintDate, '2026-07-03T11:25:41+00:00');
  const payload = items[0].payload as ChannelFeedVideo;
  assert.equal(payload.description, 'We tried to survive 50 hours in the middle of the ocean, with no food and no sleep.');
  assert.equal(payload.thumbnail, `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`);
});

test('youtube-channel parse: a queue read failure aborts instead of overwriting the deferrals', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const ctx = moduleCtx();
  const writes: string[] = [];
  ctx.kv = {
    get: async () => {
      throw new Error('SQLITE_BUSY');
    },
    set: async (key) => {
      writes.push(key);
    },
    del: async () => {},
  };
  const upcoming = {
    playabilityStatus: { status: 'LIVE_STREAM_OFFLINE' },
    videoDetails: { videoId: VIDEO, title: 'Upcoming', isUpcoming: true },
  };
  const page = `<html><body><script>var ytInitialPlayerResponse = ${JSON.stringify(upcoming)};</script></body></html>`;
  await assert.rejects(
    mod.parse(ctx, stubBackends(transcriptStub(page, JSON3)), ITEM_WITH_PAYLOAD),
    /SQLITE_BUSY/,
  );
  assert.deepEqual(writes, [], 'an unreadable queue must never be replaced by a partial write');
});

test('youtube-channel parse: transcript → LLM summary, failover to the second endpoint (local first), language auto-detected from the transcript', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const llmCalls: string[] = [];
  const llmFetch: LlmFetch = async (_url, init) => {
    const model = (JSON.parse(init.body) as { model: string }).model;
    llmCalls.push(model);
    if (model === VLLM.model) return { status: 500, ok: false, text: async () => 'vllm down' };
    return okLlm('Zusammenfassung: Wir überlebten 50 Stunden im Ozean.\n\nZweitens: ohne Essen und Schlaf.')(_url, init);
  };
  const article = await mod.parse(
    moduleCtx({ endpoints: [VLLM, OPENROUTER], language: 'auto', fetch: llmFetch }),
    stubBackends(transcriptStub(playerResponsePage(GERMAN_TRACKS), JSON3)),
    ITEM_WITH_PAYLOAD,
  );
  assert.equal(article.cleaned, true);
  assert.ok(article.html.includes('<p>Zusammenfassung: Wir überlebten 50 Stunden im Ozean.</p>'));
  assert.ok(article.html.includes('<p>Zweitens: ohne Essen und Schlaf.</p>'));
  // local vLLM failed first → the OpenRouter failover produced the summary
  assert.deepEqual(llmCalls, [VLLM.model, OPENROUTER.model]);
  assert.equal(article.title, 'I Survived 50 Hours In The Ocean');
  assert.equal(article.url, `https://www.youtube.com/watch?v=${VIDEO}`);
  assert.equal(article.publishedAt, '2026-07-03T11:25:41+00:00');
  assert.deepEqual(article.metadata, { image: `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg` });
});

test('youtube-channel parse: an explicit language override wins over the transcript language', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const prompts: string[] = [];
  const llmFetch: LlmFetch = async (_url, init) => {
    prompts.push(init.body);
    return okLlm('Zusammenfassung auf Deutsch.')(_url, init);
  };
  const article = await mod.parse(
    moduleCtx({ endpoints: [OPENROUTER], language: 'zz-TEST', fetch: llmFetch }),
    stubBackends(transcriptStub(playerResponsePage(EN_ASR_TRACKS), JSON3)),
    ITEM_WITH_PAYLOAD,
  );
  assert.ok(article.html.includes('Zusammenfassung auf Deutsch.'));
  assert.equal(prompts.length, 1);
  // transcript is en, the explicit override must reach the model
  assert.ok(prompts[0].includes('zz-TEST'));
  assert.ok(prompts[0].includes('Hello world. Second sentence.'));
});

test('youtube-channel parse: auto language uses the spoken language, not a translated track', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const prompts: string[] = [];
  const llmFetch: LlmFetch = async (_url, init) => {
    prompts.push(init.body);
    return okLlm('Summary.')(_url, init);
  };
  await mod.parse(
    moduleCtx({ endpoints: [OPENROUTER], language: 'auto', fetch: llmFetch }),
    stubBackends(
      transcriptStub(
        playerResponsePage(EN_ASR_TRACKS, { defaultAudioLanguage: 'zz-TEST' }),
        JSON3,
      ),
    ),
    ITEM_WITH_PAYLOAD,
  );
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('zz-test'));
});

test('youtube-channel parse preserves the Atom date; save accepts the inclusive 24h boundary and rejects beyond it', async (t) => {
  const mod = await import('../sites/youtube-channel.ts');
  const firstSeen = Date.parse('2026-12-29T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: firstSeen });
  const exact = new Date(firstSeen + 24 * 60 * 60 * 1000).toISOString();
  const beyond = new Date(firstSeen + 24 * 60 * 60 * 1000 + 1).toISOString();
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const log = { info() {}, warn() {} } as unknown as Logger;
  try {
    seedSite(db);
    db.prepare('UPDATE sites SET config_json=? WHERE site=?').run(
      JSON.stringify({ extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] } }),
      'example',
    );
    const backends = stubBackends(async (url) => {
      if (url.includes('/watch?v=')) return playerResponsePage(undefined);
      throw new Error(`unexpected url ${url}`);
    });
    for (const [i, [hintDate, expected]] of ([[exact, firstSeen + 86_400_000], [beyond, firstSeen]] as const).entries()) {
      const cand = { ...ITEM_WITH_PAYLOAD, url: `${ITEM_WITH_PAYLOAD.url}&case=${i}`, hintDate };
      const article = await mod.parse(moduleCtx(), backends, cand);
      assert.equal(article.publishedAt, hintDate);
      const res = await persistArticle(db, config, 'example', 'news', cand, article, backends, log);
      assert.equal(res.inserted, 1);
      const row = db
        .prepare('SELECT published_at, first_seen FROM items WHERE site=? AND url=?')
        .get('example', article.url) as { published_at: number | null; first_seen: number };
      assert.equal(row.first_seen, firstSeen);
      assert.equal(row.published_at, expected);
    }
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('youtube-channel parse: no transcript (page without caption tracks) → the Atom description becomes the body, no LLM call', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  let llmCalls = 0;
  const llmFetch: LlmFetch = async () => {
    llmCalls++;
    throw new Error('llm must not be called when there is no transcript');
  };
  const article = await mod.parse(
    moduleCtx({ endpoints: [OPENROUTER], language: 'auto', fetch: llmFetch }),
    stubBackends(async (url) => {
      if (url.includes('/watch?v=')) return playerResponsePage(undefined);
      throw new Error(`unexpected url ${url}`);
    }),
    ITEM_WITH_PAYLOAD,
  );
  assert.equal(llmCalls, 0);
  assert.ok(article.html.includes('We tried to survive 50 hours in the middle of the ocean, with no food and no sleep.'));
});

test('youtube-channel parse: transcript present but every LLM endpoint fails → the description fallback', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const llmFetch: LlmFetch = async () => ({ status: 503, ok: false, text: async () => 'unavailable' });
  const article = await mod.parse(
    moduleCtx({ endpoints: [VLLM, OPENROUTER], language: 'auto', fetch: llmFetch }),
    stubBackends(transcriptStub(playerResponsePage(GERMAN_TRACKS), JSON3)),
    ITEM_WITH_PAYLOAD,
  );
  assert.ok(article.html.includes('We tried to survive 50 hours in the middle of the ocean'));
});

test('youtube-channel parse: no LLM endpoints configured at all → the description fallback (no crash)', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const article = await mod.parse(
    moduleCtx({ endpoints: [], language: 'auto' }),
    stubBackends(transcriptStub(playerResponsePage(GERMAN_TRACKS), JSON3)),
    ITEM_WITH_PAYLOAD,
  );
  assert.ok(article.html.includes('We tried to survive 50 hours in the middle of the ocean'));
});

const LONG_PREFIX =
  'This is a stretch of the opening discussion with ordinary sentences. '.repeat(400);
const TAIL_TOPIC = 'In the final minutes we cover the TAIL_TOPIC in detail.';

function longTranscript(): { events: Array<{ segs: Array<{ utf8: string }> }> } {
  return { events: [{ segs: [{ utf8: `${LONG_PREFIX}${TAIL_TOPIC}` }] }] };
}

test('youtube-channel parse: a long transcript is summarized via chunks — a topic only at the END reaches the final summary', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const requestUsers: string[] = [];
  const llmFetch: LlmFetch = async (_url, init) => {
    const body = JSON.parse(init.body) as { messages: Array<{ role: string; content: string }> };
    const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
    requestUsers.push(user);
    return okLlm(
      user.includes('TAIL_TOPIC')
        ? 'Summary covering TAIL_TOPIC.'
        : `Summary ${requestUsers.length} without the tail.`,
    )(_url, init);
  };
  const article = await mod.parse(
    moduleCtx({ endpoints: [OPENROUTER], language: 'auto', fetch: llmFetch }),
    stubBackends(transcriptStub(playerResponsePage(EN_ASR_TRACKS), longTranscript())),
    ITEM_WITH_PAYLOAD,
  );
  assert.ok(requestUsers.length >= 3, 'a long transcript needs at least two chunks plus synthesis');
  assert.ok(
    requestUsers.slice(0, -1).some((u) => u.includes('TAIL_TOPIC')),
    'the chunk containing the tail topic must be sent to the model',
  );
  assert.ok(
    requestUsers[requestUsers.length - 1].includes('TAIL_TOPIC'),
    'the final synthesis must receive the tail chunk summary',
  );
  assert.ok(article.html.includes('<p>Summary covering TAIL_TOPIC.</p>'));
  assert.ok(!article.html.includes('without the tail'));
});

test('youtube-channel parse: a failed chunk never yields a prefix summary — the description fallback wins', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  let requests = 0;
  const llmFetch: LlmFetch = async (_url, init) => {
    const body = JSON.parse(init.body) as { messages: Array<{ role: string; content: string }> };
    const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
    requests++;
    if (user.includes('TAIL_TOPIC')) throw new Error('endpoint unavailable for the tail chunk');
    return okLlm('PREFIX_SUMMARY_MARKER')(_url, init);
  };
  const article = await mod.parse(
    moduleCtx({ endpoints: [OPENROUTER], language: 'auto', fetch: llmFetch }),
    stubBackends(transcriptStub(playerResponsePage(EN_ASR_TRACKS), longTranscript())),
    ITEM_WITH_PAYLOAD,
  );
  assert.ok(requests >= 2, 'the tail chunk must be attempted');
  assert.ok(article.html.includes('We tried to survive 50 hours in the middle of the ocean'));
  assert.ok(!article.html.includes('PREFIX_SUMMARY_MARKER'));
});

test('youtube-channel parse: model output is untrusted plain text — HTML tags are escaped', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const injected = 'Summary <script>alert("x")</script>\n\n<img src=x onerror=alert(1)>';
  const article = await mod.parse(
    moduleCtx({ endpoints: [OPENROUTER], language: 'auto', fetch: okLlm(injected) }),
    stubBackends(transcriptStub(playerResponsePage(EN_ASR_TRACKS), JSON3)),
    ITEM_WITH_PAYLOAD,
  );
  assert.ok(article.html.includes('&lt;script&gt;alert("x")&lt;/script&gt;'));
  assert.ok(article.html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!article.html.includes('<script>'));
  assert.ok(!article.html.includes('<img'));
});

test('youtube-channel parse: the description fallback is untrusted plain text too — HTML tags are escaped', async () => {
  const mod = await import('../sites/youtube-channel.ts');
  const item: DiscoveredItem = {
    ...ITEM_WITH_PAYLOAD,
    payload: {
      ...(ITEM_WITH_PAYLOAD.payload as Partial<ChannelFeedVideo>),
      description: 'Description <script>alert(1)</script> <img src=x onerror=alert(2)>',
    },
  };
  const article = await mod.parse(
    moduleCtx({ endpoints: [OPENROUTER], language: 'auto' }),
    stubBackends(async (url) => {
      if (url.includes('/watch?v=')) return playerResponsePage(undefined);
      throw new Error(`unexpected url ${url}`);
    }),
    item,
  );
  assert.ok(article.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(article.html.includes('&lt;img src=x onerror=alert(2)&gt;'));
  assert.ok(!article.html.includes('<script>'));
  assert.ok(!article.html.includes('<img'));
});

// ---------------------------------------------------------------------------
// End to end: runSiteScrape through the (fake) module → stored item → RSS output
// ---------------------------------------------------------------------------

const FAKE_MODULE = 'sites/fm-youtube-e2e.ts';
const FAKE_SOURCE = `import type {
  Article,
  Backends,
  DiscoveredItem,
  ScraperContext,
  SectionRef,
} from '../src/contract.ts';
import { fetchTranscript } from '../src/youtube.ts';
import { llmChat } from '../src/llm.ts';

export const site = 'youtube-e2e';
export const calls: string[] = [];
let stubGet: (url: string) => Promise<string> = async () => { throw new Error('stubGet not set'); };
let stubLlm: (model: string) => Promise<string> = async () => { throw new Error('stubLlm not set'); };
export function __setGet(fn: (url: string) => Promise<string>): void { stubGet = fn; }
export function __setLlm(fn: (model: string) => Promise<string>): void { stubLlm = fn; }

export async function discover(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
): Promise<DiscoveredItem[]> {
  calls.push('discover');
  return [{
    url: 'https://www.youtube.com/watch?v=e6XxDsL6DIM',
    hintTitle: 'I Survived 50 Hours In The Ocean',
    hintDate: '2026-07-03T11:25:41+00:00',
    payload: {
      videoId: 'e6XxDsL6DIM',
      title: 'I Survived 50 Hours In The Ocean',
      url: 'https://www.youtube.com/watch?v=e6XxDsL6DIM',
      published: '2026-07-03T11:25:41+00:00',
      description: 'We tried to survive 50 hours in the middle of the ocean, with no food and no sleep.',
      thumbnail: 'https://i.ytimg.com/vi/e6XxDsL6DIM/hqdefault.jpg',
      channelName: 'MrBeast',
    },
  }];
}

export async function parse(
  ctx: ScraperContext,
  backends: Backends,
  item: DiscoveredItem,
): Promise<Article> {
  calls.push('parse');
  const video = item.payload as {
    description?: string;
    thumbnail?: string;
    channelName?: string;
    title?: string;
  };
  let body = '';
  try {
    const transcript = await fetchTranscript('e6XxDsL6DIM', (u) => stubGet(u));
    if (transcript && ctx.llm && ctx.llm.endpoints.length > 0) {
      for (const ep of ctx.llm.endpoints) {
        calls.push('llm:' + ep.model);
        try {
          body = await llmChat(ep, {
            system: 's',
            user: 'u',
            fetch: async (_u, init) => {
              const b = JSON.parse(init.body) as { model: string };
              const content = await stubLlm(b.model);
              return { status: 200, ok: true, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
            },
          });
          if (body) break;
        } catch {
          /* failover to the next endpoint */
        }
      }
    }
  } catch (e) {
    calls.push('transcript-error:' + String(e));
  }
  if (body && !body.startsWith('<')) {
    body = body.split(/\\n{2,}/).map((p) => '<p>' + p.replace(/\\n/g, ' ') + '</p>').join('');
  }
  if (!body) body = '<p>' + (video.description ?? 'no description') + '</p>';
  return {
    url: item.url,
    title: item.hintTitle ?? video.title ?? 'Untitled',
    html: body,
    cleaned: true,
    metadata: video.thumbnail ? { image: video.thumbnail } : undefined,
    publishedAt: item.hintDate,
  };
}

export default { site, discover, parse };
`;

test('runSiteScrape → RSS: a youtube-channel item has the video URL, the LLM summary body, and the feed date', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.backends.llm = [{ ...VLLM }, { ...OPENROUTER }];
  await writeFile(FAKE_MODULE, FAKE_SOURCE, 'utf8');
  try {
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=?, config_json=? WHERE site=?').run(
      FAKE_MODULE,
      JSON.stringify({
        template: 'youtube-channel',
        youtube: { channelId: CHANNEL, handle: '@MrBeast', name: 'MrBeast' },
        extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] },
        llm: { priority: ['vllm', 'openrouter'], language: 'auto' },
      }),
      'example',
    );
    const fake = (await import(`../${FAKE_MODULE}`)) as {
      __setGet: (fn: (url: string) => Promise<string>) => void;
      __setLlm: (fn: (model: string) => Promise<string>) => void;
      calls: string[];
    };
    const page = playerResponsePage(EN_ASR_TRACKS);
    fake.__setGet(async (url) => {
      if (url.includes('/watch?v=')) return page;
      if (url.includes('fmt=json3')) return JSON.stringify(JSON3);
      throw new Error(`unexpected url ${url}`);
    });
    fake.__setLlm(async (model) => {
      if (model === VLLM.model) throw new Error('vllm down');
      return 'We survived 50 hours in the ocean.\n\nA full multi-paragraph summary of the video.';
    });

    const res = await runSiteScrape(db, config, 'example');
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 1);
    // local-first: the vllm attempt (fails) advances to openrouter
    assert.deepEqual(fake.calls, ['discover', 'parse', `llm:${VLLM.model}`, `llm:${OPENROUTER.model}`]);

    const app = createApp(db, config);
    const feed = await app.request('http://internal.test/example');
    assert.equal(feed.status, 200);
    const xml = await feed.text();
    assert.ok(xml.includes('<title>I Survived 50 Hours In The Ocean</title>'));
    assert.ok(xml.includes(`<link>https://www.youtube.com/watch?v=${VIDEO}</link>`));
    // the summary text reaches <description>, the summary HTML + hero the encoded content
    assert.ok(xml.includes('We survived 50 hours in the ocean.'));
    assert.ok(xml.includes('<content:encoded><![CDATA['));
    assert.ok(xml.includes('<p>We survived 50 hours in the ocean.</p>'));
    assert.ok(xml.includes(`<figure><img src="https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg"></figure>`));
    // the Atom feed date (not first_seen) drives pubDate
    const pubDate = /<pubDate>([^<]+)<\/pubDate>/.exec(xml)?.[1];
    assert.equal(pubDate, new Date('2026-07-03T11:25:41+00:00').toUTCString());
    const { sha1, normalizeUrl } = await import('../src/util.ts');
    assert.ok(
      xml.includes(`<guid isPermaLink="false">${sha1(normalizeUrl(`https://www.youtube.com/watch?v=${VIDEO}`))}</guid>`),
    );
  } finally {
    await rm(FAKE_MODULE, { force: true });
    await removeTempDir(dir);
  }
});

test('add rejects unsupported YouTube URL shapes instead of creating an empty generic feed', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    await assert.rejects(
      add(db, config, 'https://www.youtube.com/user/legacy-name', 'Legacy'),
      /unsupported YouTube URL/,
    );
    await assert.rejects(
      add(db, config, 'https://www.youtube.com/playlist?list=PL123', 'Playlist'),
      /unsupported YouTube URL/,
    );
    const rows = db.prepare('SELECT site FROM sites').all();
    assert.deepEqual(rows, []);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('add resolves an @handle channel id from the plain channel page, not the cleaned engine', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  const originalFetch = globalThis.fetch;
  const handleUrl = 'https://www.youtube.com/@MrBeast';
  const xml = readFileSync(join(FIXTURES, 'youtube-channel-feed.xml'), 'utf8');
  const channelPage =
    `<html><head><link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}"></head>` +
    '<body><script>{"canonicalBaseUrl":"/@MrBeast"}</script></body></html>';
  const fetched: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetched.push(url);
    if (url === handleUrl) {
      return new Response(channelPage, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (url.includes('/feeds/videos.xml')) {
      return new Response(xml, {
        status: 200,
        headers: { 'content-type': 'application/atom+xml' },
      });
    }
    if (url.includes('/watch?v=')) {
      return new Response('<html><body>no player response</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    const result = await add(db, config, handleUrl, 'MrBeast');
    assert.equal(result.site, 'youtube-mrbeast');
    const site = getSite(db, result.site);
    assert.ok(site);
    assert.equal(site!.url, `https://www.youtube.com/channel/${CHANNEL}`);
    assert.deepEqual(
      (JSON.parse(site!.config_json) as { youtube: unknown }).youtube,
      { channelId: CHANNEL, handle: '@MrBeast', name: 'MrBeast' },
    );
    assert.ok(fetched.includes(handleUrl));
    assert.ok(fetched.includes(`https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}`));
    assert.ok(!fetched.some((url) => url.includes('/v2/scrape')));
    assert.ok(!result.log.some((line) => /dry run warning/.test(line)));
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
    await removeTempDir(dir);
  }
});

test('add reuses an existing youtube-channel registration by canonical channel id', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    insertSite(db, {
      ...siteRow('yt-existing'),
      module_path: 'sites/youtube-channel.ts',
      config_json: JSON.stringify({
        template: 'youtube-channel',
        youtube: { channelId: CHANNEL, handle: '@MrBeast', name: 'MrBeast' },
        extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] },
      }),
    });
    insertSection(db, {
      ...sectionRow('yt-existing', 'videos'),
      index_url: `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}`,
    });

    const result = await add(db, config, `https://www.youtube.com/channel/${CHANNEL}`);
    assert.equal(result.site, 'yt-existing');
    assert.equal(result.section, 'videos');
    assert.equal(result.newDomain, false);
    assert.ok(result.log.some((line) => /already registered/.test(line)));
    const rows = db.prepare('SELECT site FROM sites').all();
    assert.deepEqual(rows, [{ site: 'yt-existing' }]);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('runSiteScrape → RSS: transcript + LLM both unavailable → the description fallback still publishes the item', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  config.backends.llm = [{ ...VLLM }];
  await writeFile(FAKE_MODULE, FAKE_SOURCE, 'utf8');
  try {
    seedSite(db);
    db.prepare('UPDATE sites SET module_path=?, config_json=? WHERE site=?').run(
      FAKE_MODULE,
      JSON.stringify({
        template: 'youtube-channel',
        youtube: { channelId: CHANNEL, handle: '@MrBeast', name: 'MrBeast' },
        extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] },
        llm: { priority: ['vllm'], language: 'auto' },
      }),
      'example',
    );
    const fake = (await import(`../${FAKE_MODULE}`)) as {
      __setGet: (fn: (url: string) => Promise<string>) => void;
      __setLlm: (fn: (model: string) => Promise<string>) => void;
      calls: string[];
    };
    fake.__setGet(async () => {
      throw new Error('plain fetch https://www.youtube.com/watch -> 503');
    });
    fake.__setLlm(async () => 'unused');

    const res = await runSiteScrape(db, config, 'example');
    assert.equal(res?.status, 'ok');
    assert.equal(res?.newItems, 1);

    const app = createApp(db, config);
    const xml = await (await app.request('http://internal.test/example')).text();
    assert.ok(xml.includes('We tried to survive 50 hours in the middle of the ocean'));
  } finally {
    await rm(FAKE_MODULE, { force: true });
    await removeTempDir(dir);
  }
});

import { load as cheerioLoad } from 'cheerio';
import type { Element as CheerioElement } from 'domhandler';
import { TIMEDTEXT_FINGERPRINT_QUERY } from './youtube-pot.ts';

/**
 * YouTube channel source support (the `youtube-channel` source type).
 *
 * Everything here is plain HTTP and pure — no YouTube Data API key:
 *  - the channel's native Atom feed (`/feeds/videos.xml?channel_id=…`) is the
 *    polled source (newest 15 videos, plain XML);
 *  - transcripts come from the keyless timedtext flow: watch page →
 *    `ytInitialPlayerResponse` → caption tracks → the track's `baseUrl` with
 *    `&fmt=json3`. Some tracks are served by a GATED timedtext endpoint
 *    (the signed URL carries the `exp=xpe` experiment flag and answers only
 *    requests that also carry a client-computed `pot` token — a BotGuard
 *    WebPO attestation minted per video, see `src/youtube-pot.ts` — plus the
 *    web client fingerprint query). `fetchTranscript` detects the empty
 *    (gated) response and retries with a minted token; when minting is
 *    unavailable (or the retry is empty too) it returns null, and the caller
 *    falls back to the video's own description — the same fallback as a video
 *    without captions.
 *
 * The site module (sites/youtube-channel.ts) composes these: discover() reads
 * the Atom feed, parse() summarizes each new video's transcript with the
 * app-resolved LLM endpoints (src/llm.ts) and falls back to the video's own
 * description when no transcript or no working LLM endpoint is available.
 */

/** 'UC' + 22 chars of [A-Za-z0-9_-] — the YouTube channel-id shape. */
const UC_ID = /UC[A-Za-z0-9_-]{22}/;

function isYouTubeHost(hostname: string): boolean {
  return /(^|\.)youtube\.com$/i.test(hostname);
}

/**
 * Extract the UC… channel id: from the URL when it is a `/channel/UC…` page,
 * otherwise (when `html` is a fetched channel page) from the page's
 * canonical `<link>` or the `channelId` / `externalId` fields embedded in
 * the page JSON. Null when no id is found.
 */
export function extractChannelId(url: string, html?: string): string | null {
  let onYouTube = false;
  try {
    const u = new URL(url);
    onYouTube = isYouTubeHost(u.hostname);
    if (onYouTube) {
      const m = u.pathname.match(/\/channel\/(UC[A-Za-z0-9_-]{22})/);
      if (m) return m[1];
    }
  } catch {
    /* malformed url */
  }
  // The page fallback only makes sense for YouTube pages (an @handle page
  // whose UC id only appears in the page's canonical/JSON fields).
  if (html && onYouTube) {
    for (const tag of cheerioLoad(html, { xml: false })('link')) {
      if (tag.attribs.rel !== 'canonical') continue;
      const m = (tag.attribs.href ?? '').match(/\/channel\/(UC[A-Za-z0-9_-]{22})/);
      if (m) return m[1];
    }
    const m =
      /"channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/.exec(html) ??
      /"externalId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/.exec(html);
    if (m) return m[1];
  }
  return null;
}

/**
 * The channel handle (`@name`) from a fetched channel page's ytInitialData
 * `canonicalBaseUrl` field. Null when the page does not expose one.
 */
export function extractChannelHandle(html: string): string | null {
  const m = /"canonicalBaseUrl"\s*:\s*"\/@([A-Za-z0-9._-]+)"/.exec(html);
  return m ? `@${m[1]}` : null;
}

/** The 11-char video id from a YouTube watch/shorts/embed/live URL, else null. */
export function extractVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    if (!isYouTubeHost(u.hostname)) return null;
    if (u.pathname === '/watch') {
      const v = u.searchParams.get('v') ?? '';
      if (/^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    }
    const m = u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
  } catch {
    /* malformed url */
  }
  return null;
}

/** One video entry of a channel Atom feed. */
export interface ChannelFeedVideo {
  videoId: string;
  title: string;
  /** The video's watch-page URL (the item's url / <link> in RSS). */
  url: string;
  /** ISO-8601 `<published>` (the authoritative feed date). */
  published: string;
  /** The full `media:description` text (the fallback body when no transcript). */
  description: string;
  /** First `media:thumbnail` url (feeds the og:image hero recovery). */
  thumbnail: string;
  /** The feed's author name (the channel name). */
  channelName: string;
}

export interface ChannelFeed {
  feedTitle: string;
  authorName: string;
  /** Newest first, as the feed lists them. */
  videos: ChannelFeedVideo[];
}

/**
 * Parse a YouTube channel Atom feed
 * (`https://www.youtube.com/feeds/videos.xml?channel_id=…`).
 *
 * Accepts the real YouTube entry shape (`yt:videoId` plus plain
 * `id`/`published`) and tolerates a missing id field by recovering it from
 * the entry's watch-page link.
 */
export function parseChannelFeed(xml: string): ChannelFeed {
  const $ = cheerioLoad(xml, { xmlMode: true });
  const feedTitle = ($('feed > title').first().text() ?? '').trim();
  const authorName =
    ($('feed > author > name').first().text() ?? '').trim() || feedTitle;
  const videos: ChannelFeedVideo[] = [];

  $('entry').each((_i, el) => {
    const $e = $(el);
    const child = (tag: string): CheerioElement | undefined => {
      for (const sub of $e.find('*')) {
        if ((sub.tagName ?? '').toLowerCase() === tag) return sub;
      }
      return undefined;
    };
    const ytVideoIdEl = child('yt:videoid');
    const plainIdEl = child('id');
    const publishedEl = child('published');
    const descEl = child('media:description');
    const thumbEl = child('media:thumbnail');
    const linkEl = child('link');

    let videoId = ytVideoIdEl ? $(ytVideoIdEl).text().trim() : '';
    if (!videoId && plainIdEl) {
      // id looks like 'yt:video:…' / 'tag:youtube.com,2011:video/…'
      const idText = $(plainIdEl).text().trim();
      const m = idText.match(/(?:video\/|video:)([A-Za-z0-9_-]{11})/);
      if (m) videoId = m[1];
    }
    const url = linkEl ? (linkEl.attribs?.href ?? '') : '';
    if (!videoId) videoId = extractVideoId(url) ?? '';

    const video: ChannelFeedVideo = {
      videoId,
      title: ($e.find('title').first().text() ?? '').trim(),
      url,
      published: publishedEl ? $(publishedEl).text().trim() : '',
      description: descEl ? $(descEl).text().trim() : '',
      thumbnail: thumbEl ? (thumbEl.attribs?.url ?? '') : '',
      channelName: authorName,
    };
    if (video.videoId && /^https?:\/\//i.test(video.url)) {
      videos.push(video);
    }
  });

  return { feedTitle, authorName, videos };
}

/**
 * Extract a `var <name> = {…}` JSON object literal from a YouTube page.
 * Balanced-brace scan that is JSON-string aware (braces inside string values
 * do not break the count) — no parser dependency, no regex fragility.
 */
export function extractYtInitialJson(html: string, name: string): string | null {
  const marker = `var ${name} = `;
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf('{', idx);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  return null;
}

interface CaptionTrack {
  baseUrl?: string;
  languageCode?: string;
  /** 'asr' for auto-generated captions; absent for manually created ones. */
  kind?: string;
}

interface AudioTrack {
  captionTrackIndices?: number[];
  defaultCaptionTrackIndex?: number;
}

interface PlayerResponse {
  videoDetails?: {
    defaultAudioLanguage?: string;
    shortDescription?: string;
    isUpcoming?: boolean;
    isPostLiveDvr?: boolean;
  };
  microformat?: {
    playerMicroformatRenderer?: {
      liveBroadcastDetails?: { isLiveNow?: boolean; startTimestamp?: string; endTimestamp?: string };
    };
  };
  playabilityStatus?: { status?: string };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: CaptionTrack[];
      audioTracks?: AudioTrack[];
      defaultAudioTrackIndex?: number;
    };
  };
}

function normalizedLanguage(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function sameLanguage(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.split('-')[0] === b.split('-')[0];
}

function preferredAudioLanguage(json: PlayerResponse, tracks: CaptionTrack[]): string {
  const renderer = json.captions?.playerCaptionsTracklistRenderer;
  const fromVideo = normalizedLanguage(json.videoDetails?.defaultAudioLanguage);
  if (fromVideo) return fromVideo;
  const audioIndex = renderer?.defaultAudioTrackIndex;
  const audio = typeof audioIndex === 'number' ? renderer?.audioTracks?.[audioIndex] : undefined;
  const captionIndex = audio?.defaultCaptionTrackIndex ?? audio?.captionTrackIndices?.[0];
  if (typeof captionIndex === 'number') {
    return normalizedLanguage(tracks[captionIndex]?.languageCode);
  }
  return '';
}

function pickCaptionTrack(candidates: CaptionTrack[]): CaptionTrack | undefined {
  return (
    candidates.find((t) => t && !t.kind) ??
    candidates.find((t) => t && t.kind === 'asr') ??
    candidates[0]
  );
}

/**
 * A video's availability as declared by the watch page's own player response.
 *
 * `upcoming` — a scheduled premiere/stream (`videoDetails.isUpcoming`, or the
 * LIVE_STREAM_OFFLINE / PREMIERE_OFFLINE playability states): it has no video
 * and no transcript yet, and its feed date is the ANNOUNCEMENT date, sometimes
 * days before the actual broadcast. `live` — a broadcast that is currently
 * airing: its captions (when present) are only partial, so it waits for the
 * broadcast to end. `pending` — the video may play but the response proves
 * nothing about its captions (a stream still processing per `isPostLiveDvr`,
 * a non-OK/unrecognized playability status such as a bot or consent gate, or
 * no `videoDetails` at all); retry later. `available` — an OK player response
 * with video details, including an ordinary video with no captions at all (a
 * permanent condition, never a reason to wait).
 *
 * This is the ONLY availability evidence RSSify gates on: never the Atom
 * `<published>` timestamp, never the mere absence of caption tracks.
 */
type VideoAvailability = 'available' | 'upcoming' | 'live' | 'pending';

/** Playability statuses meaning "the video itself does not exist yet". */
const UPCOMING_PLAYABILITY_STATUSES = new Set([
  'LIVE_STREAM_OFFLINE', // a scheduled stream, before it starts
  'PREMIERE_OFFLINE', // a scheduled premiere that has not run yet
  'UPCOMING',
]);

function liveBroadcast(json: PlayerResponse) {
  return json.microformat?.playerMicroformatRenderer?.liveBroadcastDetails;
}

/** A live broadcast (airing now or already aired), not an ordinary upload. */
function isBroadcast(json: PlayerResponse): boolean {
  const live = liveBroadcast(json);
  return !!live && (live.isLiveNow === true || !!live.startTimestamp || !!live.endTimestamp);
}

function videoAvailability(json: PlayerResponse): VideoAvailability {
  const details = json.videoDetails;
  if (details?.isUpcoming === true) return 'upcoming';
  const status = (json.playabilityStatus?.status ?? '').toUpperCase();
  if (UPCOMING_PLAYABILITY_STATUSES.has(status)) return 'upcoming';
  const live = liveBroadcast(json);
  // A broadcast that is airing right now has only partial captions (or none
  // until it ends): it must wait, even when caption tracks are announced.
  if (live?.isLiveNow === true) return 'live';
  // Defense in depth: a broadcast whose declared start is still in the future
  // has not played yet, even if neither flag above says so.
  if (live && live.startTimestamp) {
    const start = Date.parse(live.startTimestamp);
    if (Number.isFinite(start) && start > Date.now()) return 'upcoming';
  }
  if (details?.isPostLiveDvr === true) return 'pending';
  // A non-OK playability status (bot/consent/age gate) or a response without
  // video details proves nothing about the video: never publish its fallback.
  if (!details || (status !== '' && status !== 'OK')) return 'pending';
  return 'available';
}

/** The video's own description from a `ytInitialPlayerResponse` JSON text. */
export function videoDescriptionFromPlayerJson(jsonText: string | null): string {
  if (!jsonText) return '';
  let json: PlayerResponse;
  try {
    json = JSON.parse(jsonText) as PlayerResponse;
  } catch {
    return '';
  }
  return (json.videoDetails?.shortDescription ?? '').trim();
}

/**
 * Fetch a video's watch-page description only (for the premature-item refresh
 * completeness check). Returns '' when the page is unreadable — callers must
 * then fall back to their other known descriptions.
 */
export async function fetchVideoDescription(
  videoId: string,
  get: (url: string) => Promise<string>,
): Promise<string> {
  try {
    const html = await get(`https://www.youtube.com/watch?v=${videoId}`);
    return videoDescriptionFromPlayerJson(extractYtInitialJson(html, 'ytInitialPlayerResponse'));
  } catch {
    return '';
  }
}

/**
 * How a transcript fetch ended (see {@link fetchTranscriptResult}):
 *  - `ok`          — the transcript text is present;
 *  - `pending`     — not playable yet, still being processed, or the caption
 *                    endpoint served nothing this time. Transient: retry on a
 *                    later scrape;
 *  - `unavailable` — a fully playable video has no captions. Permanent.
 */
export type TranscriptStatus = 'ok' | 'pending' | 'unavailable';

export interface TranscriptResult {
  status: TranscriptStatus;
  text: string;
  language: string;
  /** A scheduled/airing broadcast keeps waiting; other pending outcomes are budgeted. */
  indefinite?: boolean;
}

/**
 * Options for {@link fetchTranscript}. All fields are optional; without a
 * `mintPotToken` the function behaves exactly like the plain (ungated)
 * timedtext flow.
 */
export interface FetchTranscriptDeps {
  /**
   * Mint the BotGuard WebPO `pot` token for a single video (content-bound to
   * the video id) for the gated timedtext retry. Returns null when
   * attestation is unavailable. The default (in the site module) is the real
   * bgutils-js implementation from src/youtube-pot.ts.
   */
  mintPotToken?: (videoId: string) => Promise<string | null>;
}

/**
 * Join the segment text of a `timedtext` json3 payload. Returns '' for an
 * empty / non-JSON / segment-less payload (the gated-response shape and a
 * caption-less track share it).
 */
export function joinJson3Events(payload: string): string {
  if (!payload) return '';
  let parsed: { events?: Array<{ segs?: Array<{ utf8?: unknown }> }> };
  try {
    parsed = JSON.parse(payload);
  } catch {
    return '';
  }
  const parts: string[] = [];
  for (const ev of Array.isArray(parsed.events) ? parsed.events : []) {
    for (const seg of Array.isArray(ev?.segs) ? ev.segs : []) {
      if (typeof seg?.utf8 === 'string') parts.push(seg.utf8);
    }
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/**
 * Fetch a video's transcript (keyless, no API key):
 * 1. GET the watch page (the injected `get` — the site module's plain fetch);
 * 2. read `ytInitialPlayerResponse.captions.playerCaptionsTracklistRenderer`
 *    caption tracks — prefer the video's spoken/default audio language, then
 *    a manually created track over the auto-generated (`kind: 'asr'`) one;
 * 3. GET the track's `baseUrl` with `fmt=json3` and join the segment text.
 *    When that response is empty (the gated `exp=xpe` endpoint answering
 *    plain HTTP with a 200 + 0 bytes) and a `mintPotToken` is available, the
 *    same signed URL is retried with the web client fingerprint query and
 *    `&pot=<minted token>&potc=1` appended — the form a real browser's
 *    request takes.
 *
 * Returns null on any non-ok outcome (unfetchable page, no caption tracks,
 * empty text, empty gated retry). A caller that must tell a permanent absence
 * from a transient pending state uses {@link fetchTranscriptResult} instead —
 * the channel module defers pending videos rather than publishing the
 * description fallback. `language` is the spoken/default audio language when
 * the page exposes it, else the chosen track's language code.
 */
export async function fetchTranscript(
  videoId: string,
  get: (url: string) => Promise<string>,
  deps?: FetchTranscriptDeps,
): Promise<{ text: string; language: string } | null> {
  const r = await fetchTranscriptResult(videoId, get, deps);
  return r.status === 'ok' ? { text: r.text, language: r.language } : null;
}

/**
 * {@link fetchTranscript} that also reports WHY there is no transcript — the
 * distinction the caller needs: `pending` (a scheduled premiere/stream, a
 * stream still being processed, or a caption endpoint that served nothing
 * now) is transient, while `unavailable` (a playable video genuinely without
 * captions) is permanent. Never throws.
 */
export async function fetchTranscriptResult(
  videoId: string,
  get: (url: string) => Promise<string>,
  deps?: FetchTranscriptDeps,
): Promise<TranscriptResult> {
  const pending: TranscriptResult = { status: 'pending', text: '', language: '' };
  const waiting: TranscriptResult = {
    status: 'pending',
    text: '',
    language: '',
    indefinite: true,
  };
  const unavailable: TranscriptResult = { status: 'unavailable', text: '', language: '' };
  let pageHtml: string;
  try {
    pageHtml = await get(`https://www.youtube.com/watch?v=${videoId}`);
  } catch {
    return pending;
  }
  const jsonText = extractYtInitialJson(pageHtml, 'ytInitialPlayerResponse');
  // No player response at all: the page could not be parsed (blocked or
  // partially rendered), which proves nothing about the video — retry later.
  if (!jsonText) return pending;
  let json: PlayerResponse;
  try {
    json = JSON.parse(jsonText);
  } catch {
    return pending;
  }
  const availability = videoAvailability(json);
  // A scheduled or currently-airing broadcast has no complete captions yet,
  // even when a partial track is announced: wait for it to finish.
  if (availability === 'upcoming' || availability === 'live') return waiting;
  const rawTracks = json.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  const allTracks = Array.isArray(rawTracks) ? rawTracks : [];
  const tracks = allTracks.filter((t): t is CaptionTrack => !!t?.baseUrl);
  // Announcement caption tracks are positive evidence: use them even when the
  // availability flags still call the video processing. Their absence is only
  // the permanent "no captions" for an ordinary (non-broadcast) video: a
  // broadcast can gain its captions after it ends.
  if (tracks.length === 0) {
    return availability === 'available' && !isBroadcast(json) ? unavailable : pending;
  }
  const preferred = preferredAudioLanguage(json, allTracks);
  const matching = preferred
    ? tracks.filter((t) => sameLanguage(normalizedLanguage(t.languageCode), preferred))
    : [];
  const track = pickCaptionTrack(matching.length > 0 ? matching : tracks);
  if (!track?.baseUrl) return unavailable;

  const timedtextUrl = `${track.baseUrl}${track.baseUrl.includes('?') ? '&' : '?'}fmt=json3`;
  let payload: string;
  try {
    payload = await get(timedtextUrl);
  } catch {
    // The caption endpoint failed on this attempt (gated or transient).
    return pending;
  }
  // The gated endpoint answers an unauthenticated plain request with an
  // empty body (HTTP 200, 0 bytes). Retry with the client-computed pot token
  // on the SAME signed URL — the only difference a real browser makes.
  if (joinJson3Events(payload) === '' && deps?.mintPotToken) {
    let pot: string | null = null;
    try {
      pot = await deps.mintPotToken(videoId);
    } catch {
      pot = null;
    }
    if (pot) {
      try {
        payload = await get(
          `${timedtextUrl}&${TIMEDTEXT_FINGERPRINT_QUERY}` +
          `&pot=${encodeURIComponent(pot)}&potc=1`
        );
      } catch {
        // keep the original (empty) payload — same null result
      }
    }
  }
  const text = joinJson3Events(payload);
  // A track was announced but served no text: the gated endpoint also answers
  // an empty body right after a premiere ends, while captions are generated.
  // Pending, never a permanent "no captions".
  if (!text) return pending;
  const language = preferred || normalizedLanguage(track.languageCode) || 'en';
  return { status: 'ok', text, language };
}

/** Max characters sent in one transcript request. */
export const TRANSCRIPT_CHUNK_CHARS = 24_000;
/** Hard bound on a chunked summarization run (full coverage or a failure). */
export const MAX_TRANSCRIPT_CHUNKS = 32;

/**
 * Split a transcript into consecutive chunks at sentence (or word) boundaries
 * when it does not fit one request. The chunks concatenate back to the whole
 * transcript — no prefix is ever dropped.
 */
export function chunkTranscript(
  text: string,
  maxChars = TRANSCRIPT_CHUNK_CHARS,
): string[] {
  let rest = text.trim();
  if (rest === '') return [];
  const chunks: string[] = [];
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const sentence = Math.max(
      window.lastIndexOf('. '),
      window.lastIndexOf('! '),
      window.lastIndexOf('? '),
    );
    let cut = sentence >= maxChars / 2 ? sentence + 1 : window.lastIndexOf(' ');
    if (cut <= 0) cut = maxChars;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== '') chunks.push(rest);
  return chunks;
}

export function chunkSummaryPrompt(
  chunk: string,
  language: string,
  index: number,
  total: number,
): { system: string; user: string } {
  const system = [
    'You are an expert summarizer of video content.',
    `This is part ${index} of ${total} of one video's transcript.`,
    'Write a faithful, complete summary of every main topic, argument, example and conclusion in THIS part, in the order they appear.',
    'Do not invent facts that are not in the transcript. No bullet points, headings, or quotes.',
    `The summary must be written in this language: ${language}.`,
  ].join(' ');
  const user =
    `Part ${index} of ${total} of the video transcript:\n\n${chunk}\n\n` +
    `Now write the complete summary of this part, in ${language}.`;
  return { system, user };
}

/** Combine consecutive chunk summaries into one complete video summary. */
export function synthesizePrompt(
  summaries: string[],
  language: string,
): { system: string; user: string } {
  const system = [
    'You are an expert summarizer of video content.',
    'You are given summaries of consecutive parts of one video, in order.',
    'Write one complete, faithful, multi-paragraph summary of the whole video.',
    'Cover every main topic, argument, example and conclusion, in the order they appear.',
    'Do not invent facts that are not in the summaries. No bullet points, headings, or quotes.',
    `The summary must be written in this language: ${language}.`,
  ].join(' ');
  const user =
    `Summaries of the video's parts, in order:\n\n${summaries.join('\n\n')}\n\n` +
    `Now write the complete multi-paragraph summary of the whole video, in ${language}.`;
  return { system, user };
}
/**
 * The single-request summarization prompt: a FULL, multi-paragraph summary of
 * the video (no teaser truncation — that is the point of this source),
 * written in the video's language: the spoken/default audio language for the
 * 'auto' default (falling back to the transcript track), or the configured
 * override (a language code like 'en' or 'de').
 */
export function summarizePrompt(
  transcript: string,
  language: string,
): { system: string; user: string } {
  const system = [
    'You are an expert summarizer of video content.',
    'Write a complete, faithful, multi-paragraph summary of the video from its transcript.',
    'Cover every main topic, argument, example and conclusion, in the order they appear.',
    'Do not invent facts that are not in the transcript. No bullet points, headings, or quotes.',
    `The summary must be written in this language: ${language}.`,
  ].join(' ');
  const user =
    `Video transcript:\n\n${transcript}\n\n` +
    `Now write the complete multi-paragraph summary of this video, in ${language}.`;
  return { system, user };
}

/**
 * Escape plain summary/description text into `<p>` paragraphs
 * (blank lines split paragraphs). The result is self-contained HTML —
 * persistArticle stores it verbatim (cleaned path) and the shared article
 * view shell renders it.
 */
export function textToHtml(text: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return '<p></p>';
  return paragraphs.map((p) => `<p>${esc(p)}</p>`).join('\n');
}

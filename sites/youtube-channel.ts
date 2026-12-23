import type {
  Article,
  Backends,
  DiscoveredItem,
  Logger,
  ScraperContext,
  ScraperKV,
  SectionRef,
} from '../src/contract.ts';
import {
  MAX_TRANSCRIPT_CHUNKS,
  chunkSummaryPrompt,
  chunkTranscript,
  extractVideoId,
  fetchTranscriptResult,
  fetchVideoDescription,
  parseChannelFeed,
  summarizePrompt,
  synthesizePrompt,
  textToHtml,
  type ChannelFeedVideo,
  type TranscriptStatus,
} from '../src/youtube.ts';
import { mintWebPoToken } from '../src/youtube-pot.ts';
import { llmChat } from '../src/llm.ts';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { ROOT } from '../src/logger.ts';
import { sha1 } from '../src/util.ts';
import type { Db, ItemRow } from '../src/db.ts';

/**
 * YouTube channel source (explicit, not a scrape) — shared by every
 * `rssify add <channel-url>` site row (config_json carries the channel id).
 *
 * The section's indexUrl is the channel's native Atom feed
 * (https://www.youtube.com/feeds/videos.xml?channel_id=UC…), polled on the
 * normal rssify schedule with plain HTTP — no YouTube Data API key, no JS.
 *
 * For each new video, parse() builds the item body:
 *   1. fetch the transcript (keyless timedtext: watch page →
 *      ytInitialPlayerResponse caption tracks → json3; when the signed
 *      timedtext endpoint is the gated `exp=xpe` variant that answers plain
 *      HTTP with an empty body, the same URL is retried with a minted
 *      BotGuard WebPO `pot` token (src/youtube-pot.ts) plus the web client
 *      fingerprint — the exact shape of a real browser's request);
 *   2. summarize it with the app-resolved LLM endpoints (ctx.llm — global
 *      backends.llm + defaults.llm, per-feed override via config_json `llm`),
 *      in the video's own language ('auto' = the spoken/default audio language
 *      when known, else the transcript track's language; an explicit override
 *      wins), in a FULL multi-paragraph summary. A
 *      transcript that fits one request stays one call; a longer one is
 *      chunked and its summaries synthesized, so later topics are never
 *      silently dropped;
 *   3. on a permanent transcript absence (a playable video without captions)
 *      or LLM failure, fall back to the video's own description (the Atom
 *      media:description carried in the payload) — the feed keeps updating no
 *      matter what.
 *
 * A video that is NOT AVAILABLE yet is deferred instead of published, and its
 * transcript is pending meanwhile:
 *  - an upcoming premiere/stream (`videoDetails.isUpcoming`, the watch page's
 *    LIVE_STREAM_OFFLINE/PREMIERE_OFFLINE playability states — read through
 *    src/youtube.ts, never the Atom `<published>` timestamp) is not indexed;
 *    its feed date is the announcement date, often days before the broadcast;
 *  - a video whose transcript is still `pending` once it IS playable (a
 *    stream being processed, captions not generated yet, an unreadable page)
 *    is retried on a later scrape instead of being published with a
 *    contextless description-only body;
 *  - deferred videos stay in a plugin-owned deferral queue persisted in the
 *    module's own `kv` store, at a fixed retry band (DEFER_RETRY_MIN_MS …
 *    DEFER_RETRY_MAX_MS, doubling per failed attempt). They are re-checked by
 *    discover() even after they age out of the channel Atom feed.
 *  - an item already published prematurely (description-only body, stored
 *    before this queue existed or before its transcript appeared) is REFRESHED
 *    IN PLACE: the transcript summary is written into the stored article file
 *    and its content hash updated, so no duplicate entry appears and the item
 *    is never removed on its own.
 *
 * LLM output and the description are untrusted PLAIN TEXT: both are escaped
 * through textToHtml. The body is returned as pre-built `<p>` HTML with
 * `cleaned: true` (the persistArticle cleaned path stores it verbatim), and
 * the Atom entry's thumbnail rides along as metadata.image (the og:image
 * hero recovery injects it into the stored content).
 */

export const site = 'youtube-channel';
/**
 * The body text a video without any available description gets. Such an item
 * is a placeholder, never a complete summary — the refresh path recognizes it
 * and replaces it once a transcript is ready.
 */
export const NO_CONTENT_PLACEHOLDER = 'No transcript available for this video.';

/** Durable positive evidence that an item was published without its video context. */
export const PREMATURE_MARKER = 'data-youtube-premature';

/** Deferral retry band: the first re-check … */
export const DEFER_RETRY_MIN_MS = 30 * 60 * 1000;
/** … doubling per failed attempt up to this cap. */
export const DEFER_RETRY_MAX_MS = 12 * 60 * 60 * 1000;

/** Bounded re-checks for a video that never becomes ready (scheduled/airing broadcasts wait indefinitely). */
export const DEFER_MAX_ATTEMPTS = 24;

/** kv key of the deferral queue (plugin-owned, per site). */
export const DEFER_KV_KEY = 'youtube.pending_videos';

/** kv key of the per-video refresh cooldown (stored items are not re-fetched every scrape). */
export const REFRESH_KV_KEY = 'youtube.refresh_checked';

/** How many of the newest stored videos one refresh scan considers. */
export const REFRESH_SCAN_LIMIT = 100;

/** Bounded automatic repair: attempts before an ambiguous legacy item is given up. */
export const REFRESH_MAX_ATTEMPTS = 24;

/** One deferred video plus its retry bookkeeping. */
export interface DeferredVideo {
  videoId: string;
  url: string;
  title: string;
  /** Last known feed/watch-page date (the Atom `<published>`). */
  published: string;
  /** Feed description — the legitimate fallback for a PERMANENT absence. */
  description: string;
  thumbnail: string;
  channelName: string;
  /** Attempts that ended still-pending. */
  attempts: number;
  /** Epoch ms of the next eligible re-check. */
  nextAttemptAt: number;
  /** Last reason the video was deferred (diagnostics). */
  reason: string;
  /** A scheduled/airing broadcast: keep waiting, never exhaust the budget. */
  waiting?: boolean;
  /** Budget exhausted: stop re-checking and never publish it without context. */
  exhausted?: boolean;
}

/** The delay before the next re-check: doubling from the band minimum. */
export function deferDelayMs(attempts: number): number {
  const n = Math.max(0, Math.min(attempts, 20));
  return Math.min(DEFER_RETRY_MIN_MS * 2 ** n, DEFER_RETRY_MAX_MS);
}

async function loadQueue(kv: ScraperKV): Promise<Map<string, DeferredVideo>> {
  const out = new Map<string, DeferredVideo>();
  const raw = await kv.get(DEFER_KV_KEY);
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as { videos?: unknown };
    const list = Array.isArray(parsed?.videos) ? parsed.videos : [];
    for (const v of list as DeferredVideo[]) {
      if (v && typeof v.videoId === 'string' && v.videoId) out.set(v.videoId, v);
    }
  } catch {
    /* a corrupt queue must never break the scrape: start from empty */
  }
  return out;
}

async function saveQueue(kv: ScraperKV, queue: Map<string, DeferredVideo>): Promise<void> {
  if (queue.size === 0) {
    await kv.del(DEFER_KV_KEY);
    return;
  }
  await kv.set(DEFER_KV_KEY, JSON.stringify({ videos: [...queue.values()] }));
}

let queueTail: Promise<void> = Promise.resolve();

/**
 * Serialize a read-modify-write of the deferral queue. parse() runs with
 * bounded concurrency, so two videos must never overwrite each other's
 * deferral with a stale last-writer-wins map.
 */
async function mutateQueue(
  kv: ScraperKV,
  mutate: (queue: Map<string, DeferredVideo>) => boolean,
): Promise<boolean> {
  const run = queueTail.then(async () => {
    const queue = await loadQueue(kv);
    if (!mutate(queue)) return false;
    await saveQueue(kv, queue);
    return true;
  });
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

interface RefreshCheck {
  attempts: number;
  nextAttemptAt: number;
  /** A scheduled/airing broadcast: keep waiting without consuming the budget. */
  waiting?: boolean;
}

async function loadRefreshChecks(kv: ScraperKV): Promise<Map<string, RefreshCheck>> {
  const out = new Map<string, RefreshCheck>();
  const raw = await kv.get(REFRESH_KV_KEY);
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as { videos?: Record<string, RefreshCheck> };
    const entries = parsed?.videos;
    if (entries && typeof entries === 'object') {
      for (const [videoId, check] of Object.entries(entries)) {
        if (videoId && check && Number.isFinite(check.nextAttemptAt)) {
          out.set(videoId, check);
        }
      }
    }
  } catch {
    /* a corrupt state must never break the refresh: start from empty */
  }
  return out;
}

async function saveRefreshChecks(
  kv: ScraperKV,
  checks: Map<string, RefreshCheck>,
): Promise<void> {
  if (checks.size === 0) {
    await kv.del(REFRESH_KV_KEY);
    return;
  }
  await kv.set(REFRESH_KV_KEY, JSON.stringify({ videos: Object.fromEntries(checks) }));
}

function toDeferred(video: Partial<ChannelFeedVideo>, reason: string): DeferredVideo {
  const videoId = video.videoId ?? '';
  return {
    videoId,
    url:
      video.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ''),
    title: video.title ?? '',
    published: video.published ?? '',
    description: video.description ?? '',
    thumbnail: video.thumbnail ?? '',
    channelName: video.channelName ?? '',
    attempts: 0,
    nextAttemptAt: 0,
    reason,
  };
}

/**
 * Mark a video deferred: keep its attempt count (so the retry band keeps
 * doubling) and schedule the next re-check. A video the feed no longer lists
 * keeps its last-known fields instead of being blanked by an empty refresh.
 */
async function recordDeferred(
  ctx: ScraperContext,
  video: Partial<ChannelFeedVideo>,
  reason: string,
  opts: { exhaustible?: boolean } = {},
): Promise<void> {
  const videoId = video.videoId ?? '';
  if (!videoId) return;
  let logged: DeferredVideo | undefined;
  await mutateQueue(ctx.kv, (queue) => {
    const known = queue.get(videoId);
    const indefinite = opts.exhaustible === false;
    const attempts = indefinite
      ? known?.attempts ?? 0
      : (known?.waiting ? 0 : known?.attempts ?? 0) + 1;
    const merged: DeferredVideo = {
      ...(known ? toDeferred({ ...known, videoId }, reason) : toDeferred({ ...video, videoId }, reason)),
      ...pickNonEmpty(video),
      attempts,
      nextAttemptAt: 0,
      reason,
      waiting: indefinite,
      exhausted: !indefinite && attempts >= DEFER_MAX_ATTEMPTS,
    };
    merged.nextAttemptAt = merged.exhausted
      ? Number.MAX_SAFE_INTEGER
      : Date.now() + deferDelayMs(merged.attempts);
    queue.set(videoId, merged);
    logged = merged;
    return true;
  });
  if (!logged) return;
  ctx.logger.info(
    { videoId, title: logged.title, reason, attempts: logged.attempts, retryInMs: logged.nextAttemptAt - Date.now() },
    'video deferred — not indexed yet; it will be re-checked on a later scrape',
  );
}

/** Remove a video from the deferral queue once it is indexed (serialized). */
async function clearDeferred(kv: ScraperKV, videoId: string): Promise<boolean> {
  return mutateQueue(kv, (queue) => queue.delete(videoId));
}

/** Non-empty fields of a feed/watch-page video (never blank a stored value). */
function pickNonEmpty(v: Partial<ChannelFeedVideo>): Partial<DeferredVideo> {
  const out: Partial<DeferredVideo> = {};
  if (v.url) out.url = v.url;
  if (v.title) out.title = v.title;
  if (v.published) out.published = v.published;
  if (v.description) out.description = v.description;
  if (v.thumbnail) out.thumbnail = v.thumbnail;
  if (v.channelName) out.channelName = v.channelName;
  return out;
}

export async function discover(
  ctx: ScraperContext,
  backends: Backends,
  section: SectionRef,
): Promise<DiscoveredItem[]> {
  // The channel feed is plain Atom XML — no JS and no bot gate in practice;
  // the plain backend (like the googlenews feed source) is sufficient.
  const xml = await backends.plain.fetch(section.indexUrl, {
    headers: { accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8' },
  });
  const { videos } = parseChannelFeed(xml);
  const now = Date.now();
  let queue: Map<string, DeferredVideo>;
  try {
    queue = await loadQueue(ctx.kv);
  } catch (e) {
    ctx.logger.warn({ err: String(e) }, 'deferral queue unreadable — skipping its re-checks this run');
    queue = new Map();
  }

  // parse() reads each video's watch page for authoritative availability
  // evidence and defers an upcoming/not-yet-transcribed video (recording it in
  // the queue below) instead of returning body content the app would index.
  const exhausted = new Set(
    [...queue.values()].filter((v) => v.exhausted).map((v) => v.videoId),
  );
  const discovered = new Set<string>(videos.map((v) => v.videoId));

  const items: DiscoveredItem[] = videos
    .filter((video) => !exhausted.has(video.videoId))
    .map((video) => ({
      url: video.url,
      hintTitle: video.title,
      hintDate: video.published,
      // Feed-entry fields the watch page alone does not provide (full
      // description = the fallback body; thumbnail = hero image).
      payload: video,
    }));

  // Deferred videos stay eligible for a later scrape even after they age out
  // of the feed: re-check them once their retry delay has elapsed.
  let due = 0;
  for (const v of queue.values()) {
    if (v.exhausted) continue;
    if (discovered.has(v.videoId)) continue;
    if (v.nextAttemptAt > now) continue;
    due++;
    const url = v.url || `https://www.youtube.com/watch?v=${v.videoId}`;
    items.push({
      url,
      hintTitle: v.title,
      hintDate: v.published,
      payload: {
        videoId: v.videoId,
        title: v.title,
        url,
        published: v.published,
        description: v.description,
        thumbnail: v.thumbnail,
        channelName: v.channelName,
      } satisfies Partial<ChannelFeedVideo>,
    });
  }
  if (queue.size > 0) {
    ctx.logger.info(
      { deferred: queue.size, recheckedFromQueue: due },
      'deferral queue: videos waiting for their video/transcript',
    );
  }

  // The feed lists newest first — keep that order; the queue tail keeps a
  // stable order too (insertion order of the Map).
  return items;
}

async function summarizeWithFailover(
  ctx: ScraperContext,
  llm: NonNullable<ScraperContext['llm']>,
  system: string,
  user: string,
): Promise<string> {
  let lastError: unknown;
  for (const endpoint of llm.endpoints) {
    try {
      const text = await llmChat(endpoint, { system, user, fetch: llm.fetch });
      ctx.logger.info(
        { endpoint: endpoint.name, model: endpoint.model, chars: text.length },
        'summarized video',
      );
      return text;
    } catch (e) {
      lastError = e;
      ctx.logger.warn(
        { endpoint: endpoint.name, err: String(e) },
        'llm endpoint failed — trying next in priority order',
      );
    }
  }
  throw lastError ?? new Error('no usable llm endpoint');
}

interface VideoParseResult {
  article: Article;
  transcriptStatus: TranscriptStatus | '';
  indefinite?: boolean;
}

export async function parse(
  ctx: ScraperContext,
  backends: Backends,
  item: DiscoveredItem,
): Promise<Article> {
  return (await parseVideo(ctx, backends, item)).article;
}

async function parseVideo(
  ctx: ScraperContext,
  backends: Backends,
  item: DiscoveredItem,
  opts: { defer?: boolean } = {},
): Promise<VideoParseResult> {
  const video = (item.payload ?? {}) as Partial<ChannelFeedVideo>;
  const description = (video.description ?? '').trim();
  const videoId = extractVideoId(item.url) ?? video.videoId ?? '';

  let summary = '';
  let transcriptStatus: TranscriptStatus | '' = '';
  if (videoId) {
    let transcript: Awaited<ReturnType<typeof fetchTranscriptResult>>;
    try {
      transcript = await fetchTranscriptResult(
        videoId,
        (url) => backends.plain.fetch(url, { headers: { accept: 'application/json, */*' } }),
        { mintPotToken: mintWebPoToken },
      );
    } catch (e) {
      // fetchTranscriptResult never throws; an unexpected throw proves nothing
      // about the video, so treat it as pending.
      ctx.logger.warn({ videoId, err: String(e) }, 'transcript fetch failed');
      transcript = { status: 'pending', text: '', language: '' };
    }

    transcriptStatus = transcript.status;
    if (transcript.status === 'pending') {
      // No video content available yet (scheduled premiere/stream, a stream
      // being processed, captions not generated). The video must NOT be
      // indexed without its context: defer it and retry on a later scrape.
      if (opts.defer !== false) {
        await recordDeferred(
          ctx,
          { ...video, videoId },
          transcript.indefinite
            ? 'scheduled or airing broadcast — waiting for it to finish'
            : 'video not playable yet / transcript pending',
          { exhaustible: transcript.indefinite !== true },
        );
      }
      return {
        article: { skip: 'deferred', url: item.url, title: '', html: '' },
        transcriptStatus,
        indefinite: transcript.indefinite === true,
      };
    }

    if (transcript.status === 'ok') {
      summary = await summarizeTranscript(ctx, videoId, transcript.text, transcript.language);
    }
  }

  // The video is ready (a permanent no-captions absence is ready too): it leaves
  // the deferral queue.
  if (videoId && (await clearDeferred(ctx.kv, videoId))) {
    ctx.logger.info({ videoId }, 'deferred video is ready — indexing it now');
  }

  // Model output and the fallback description are untrusted plain text: escape
  // them unconditionally (never pass HTML through the cleaned path).
  let body = summary ? textToHtml(summary) : '';
  if (!body) {
    const fallback =
      description !== ''
        ? textToHtml(description)
        : `<p>${NO_CONTENT_PLACEHOLDER}</p>`;
    body = fallback.replace(/^<p(?=[ >])/, `<p ${PREMATURE_MARKER}="1"`);
  }

  const now = Date.now();
  const oneDayMs = 24 * 60 * 60 * 1000;
  let publishedAt = item.hintDate || undefined;
  if (publishedAt) {
    const t = Date.parse(publishedAt);
    if (Number.isFinite(t) && t > now + oneDayMs) {
      publishedAt = new Date(now).toISOString();
    }
  }

  return {
    article: {
      url: item.url,
      title: item.hintTitle || video.title || 'Untitled',
      html: body,
      cleaned: true,
      // The thumbnail feeds the og:image hero recovery in persistArticle
      // (withHeroImage) — the stored article view shows the video's thumbnail.
      metadata: video.thumbnail ? { image: video.thumbnail } : undefined,
      // The Atom <published> is the authoritative feed date, clamped by the
      // same one-day discovery window as the generic scrape path.
      publishedAt,
    },
    transcriptStatus,
  };
}

/**
 * Summarize a transcript with the app-resolved LLM endpoints. Returns '' when
 * no endpoint is configured or every endpoint failed — the caller then uses the
 * video's own description (the pre-existing fallback).
 */
async function summarizeTranscript(
  ctx: ScraperContext,
  videoId: string,
  transcript: string,
  transcriptLanguage: string,
): Promise<string> {
  const llm = ctx.llm;
  if (!llm || llm.endpoints.length === 0) {
    ctx.logger.info({ videoId }, 'no llm endpoint configured — falling back to the video description');
    return '';
  }
  // 'auto' → the video's spoken/default audio language when known, else the
  // transcript track's language; an explicit code (per-feed override or global
  // default) wins and is used for every request.
  const language = llm.language === 'auto' ? transcriptLanguage : llm.language;
  try {
    const chunks = chunkTranscript(transcript);
    if (chunks.length > MAX_TRANSCRIPT_CHUNKS) {
      ctx.logger.warn(
        {
          videoId,
          chars: transcript.length,
          chunks: chunks.length,
          limit: MAX_TRANSCRIPT_CHUNKS,
        },
        'transcript exceeds the chunk limit — falling back to the video description (a prefix summary is never emitted)',
      );
      return '';
    }
    if (chunks.length === 1) {
      const { system, user } = summarizePrompt(chunks[0], language);
      return await summarizeWithFailover(ctx, llm, system, user);
    }
    const chunkSummaries: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const { system, user } = chunkSummaryPrompt(chunks[i], language, i + 1, chunks.length);
      chunkSummaries.push(await summarizeWithFailover(ctx, llm, system, user));
    }
    const { system, user } = synthesizePrompt(chunkSummaries, language);
    return await summarizeWithFailover(ctx, llm, system, user);
  } catch (e) {
    ctx.logger.warn(
      { videoId, err: String(e) },
      'full transcript summarization failed — falling back to the video description (a prefix summary is never emitted)',
    );
    return '';
  }
}

/** Strip tags/entities to comparable text. */
function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Is a stored video item still WITHOUT its video context — published from the
 * description alone (or the no-description placeholder)? Such an item was
 * indexed prematurely and is refreshed in place once its transcript exists.
 */
export function looksIncompleteItem(storedBodyHtml: string, description: string): boolean {
  const stored = storedBodyHtml.trim();
  if (stored === '') return true;
  const text = plainText(stored);
  if (text === '' || text === NO_CONTENT_PLACEHOLDER) return true;
  // A description-only body is exactly the feed description rendered as text.
  const desc = plainText(description);
  return desc !== '' && text === desc;
}

/** True only for a real attribute on a tag, never matching escaped description text. */
function hasPrematureMarker(html: string): boolean {
  return new RegExp(`<[^>]*\\b${PREMATURE_MARKER}\\s*=`, 'i').test(html);
}

/** A legacy description that has drifted (links/chapters appended) is still premature evidence. */
function looksLikeDriftedDescription(storedBody: string, description: string): boolean {
  const stored = plainText(storedBody).toLowerCase();
  const current = plainText(description).toLowerCase();
  if (!stored || !current) return false;
  if (
    stored.length > 20 &&
    current.length > 20 &&
    (stored.includes(current) || current.includes(stored))
  ) {
    return true;
  }
  const words = (text: string) =>
    new Set(
      text
        .split(/\s+/)
        .map((w) => w.replace(/[^\p{L}\p{N}]+/gu, ''))
        .filter((w) => w.length > 3),
    );
  const a = words(stored);
  const b = words(current);
  if (a.size === 0 || b.size === 0) return false;
  let common = 0;
  for (const w of a) if (b.has(w)) common++;
  return common / (a.size + b.size - common) >= 0.5;
}

/** What refreshStoredArticle() did. */
export interface RefreshResult {
  status: 'skipped' | 'current' | 'refreshed';
  reason?: string;
  /** Positively verified complete or permanently non-improvable: stop re-checking it. */
  terminal?: boolean;
  /** Deferred but a scheduled/airing broadcast: keep eligible without exhausting the budget. */
  indefinite?: boolean;
}

/**
 * Refresh the already-published PREMATURE items of one site IN PLACE: an item
 * marked as published without its video context gets the transcript summary
 * written into the SAME content file and its content hash updated — never a
 * new item (no duplicate), and never a removal: an item whose video still has
 * nothing to say is left exactly as it is. An `explicit` run may also inspect
 * an unmarked legacy item; the automatic post-scrape path never guesses.
 *
 * The site's own parseVideo() builds the candidate body without mutating the
 * ingest deferral queue; this helper owns the file/database update so live
 * ingest and `rssify reprocess` share one implementation.
 */
export async function refreshStoredArticle(
  db: Db,
  site: string,
  row: ItemRow,
  ctx: ScraperContext,
  backends: Backends,
  log: Logger,
  opts: { explicit?: boolean } = {},
): Promise<RefreshResult> {
  const contentPath = isAbsolute(row.content_path)
    ? row.content_path
    : resolve(ROOT, row.content_path);
  let stored: string;
  try {
    stored = await readFile(contentPath, 'utf8');
  } catch {
    return { status: 'skipped', reason: 'content file missing' };
  }
  const storedBody = storedBodyHtml(stored);
  const marked = hasPrematureMarker(storedBody);
  if (!marked && !opts.explicit) {
    return { status: 'skipped', reason: 'no positive premature evidence' };
  }
  const description = await peekDescription(ctx.kv, row.url);
  const videoId = extractVideoId(row.url);
  const currentDescription =
    description ||
    (videoId
      ? await fetchVideoDescription(videoId, (url) =>
          backends.plain.fetch(url, { headers: { accept: 'application/json, */*' } }),
        )
      : '');
  if (
    !marked &&
    !looksIncompleteItem(storedBody, currentDescription) &&
    !looksLikeDriftedDescription(storedBody, currentDescription)
  ) {
    return { status: 'current', terminal: true };
  }
  const parsed = await parseVideo(ctx, backends, {
    url: row.url,
    hintTitle: row.title,
    hintDate: row.published_at ? new Date(row.published_at).toISOString() : undefined,
    payload: {
      videoId: videoId ?? undefined,
      url: row.url,
      title: row.title,
      description: currentDescription,
    },
  }, { defer: false });
  const article = parsed.article;
  if (article.skip) {
    return { status: 'skipped', reason: article.skip, indefinite: parsed.indefinite === true };
  }
  const body = storedBodyHtml(article.html);
  if (looksIncompleteItem(body, currentDescription)) {
    return {
      status: 'skipped',
      reason: 'video still has no transcript',
      terminal: parsed.transcriptStatus === 'unavailable',
    };
  }
  const rewritten = withBody(stored, body);
  if (rewritten === stored) return { status: 'current', terminal: true };
  await writeFile(contentPath, rewritten, 'utf8');
  const contentHash = sha1(rewritten);
  if (contentHash !== row.content_hash) {
    db.prepare('UPDATE items SET content_hash=? WHERE site=? AND hash=?').run(
      contentHash,
      site,
      row.hash,
    );
  }
  log.info({ url: row.url, hash: row.hash }, 'premature video item refreshed in place with its transcript summary');
  return { status: 'refreshed', terminal: true };
}

/** The `<body>` inner HTML of a stored document (the body itself if not wrapped). */
function storedBodyHtml(stored: string): string {
  const m = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(stored);
  return (m ? m[1] : stored).trim();
}

/** Replace a stored document's `<body>` content, keeping its surrounding shell and hero figure. */
function withBody(stored: string, body: string): string {
  const figure = /<figure\b[^>]*>[\s\S]*?<\/figure>/i.exec(storedBodyHtml(stored))?.[0];
  const nextBody = figure && !/<img\b/i.test(body) ? `${figure}\n${body}` : body;
  if (/<body[^>]*>[\s\S]*<\/body>/i.test(stored)) {
    return stored.replace(
      /(<body[^>]*>)[\s\S]*(<\/body>)/i,
      (_match: string, open: string, close: string) => `${open}\n${nextBody}\n${close}`,
    );
  }
  return nextBody;
}

/**
 * The video's last-known description, when the deferral queue still knows the
 * video. The refresh path uses it as the parse fallback and completeness
 * reference; eligibility itself comes from the stored PREMATURE_MARKER.
 */
async function peekDescription(kv: ScraperKV, url: string): Promise<string> {
  const videoId = extractVideoId(url);
  if (!videoId) return '';
  try {
    const queue = await loadQueue(kv);
    return queue.get(videoId)?.description ?? '';
  } catch {
    return '';
  }
}

export default { site, discover, parse, refreshStoredItems };

/**
 * The app's post-scrape hook (src/scraper.ts runStoredItemRefresh): refresh the
 * site's already-stored video items that were published prematurely — before
 * their video existed or while its transcript was still pending — with their
 * transcript summary. Works in place: no new entry, no removal.
 *
 * Only stored watch-page item URLs are considered; a video that is still
 * pending is skipped without adding the already-published item to the ingest
 * queue.
 */
export async function refreshStoredItems(
  ctx: ScraperContext,
  backends: Backends,
  opts: { db: Db; site: string; log: Logger; explicit?: boolean },
): Promise<{ refreshed: number; checked: number }> {
  const rows = opts.db
    .prepare('SELECT * FROM items WHERE site=? ORDER BY first_seen DESC')
    .all(opts.site) as ItemRow[];
  const videos = rows.filter((r) => extractVideoId(r.url)).slice(0, REFRESH_SCAN_LIMIT);
  let checks: Map<string, RefreshCheck>;
  try {
    checks = await loadRefreshChecks(ctx.kv);
  } catch (e) {
    opts.log.warn({ err: String(e) }, 'refresh state unreadable — skipping this refresh run');
    return { refreshed: 0, checked: 0 };
  }
  const nextChecks = new Map<string, RefreshCheck>();
  const now = Date.now();
  let refreshed = 0;
  let checked = 0;
  for (const row of videos) {
    const videoId = extractVideoId(row.url) as string;
    const previous = checks.get(videoId);
    if (!opts.explicit && previous && previous.nextAttemptAt > now) {
      nextChecks.set(videoId, previous);
      continue;
    }
    let result: RefreshResult | undefined;
    let failed = false;
    try {
      result = await refreshStoredArticle(opts.db, opts.site, row, ctx, backends, opts.log, {
        explicit: opts.explicit,
      });
    } catch (e) {
      failed = true;
      opts.log.warn({ url: row.url, err: String(e) }, 'premature-item refresh failed');
    }
    const attempts = previous?.waiting ? 0 : previous?.attempts ?? 0;
    if (!failed && result?.terminal) {
      nextChecks.set(videoId, { attempts: 0, nextAttemptAt: Number.MAX_SAFE_INTEGER });
    } else if (!failed && result?.status === 'skipped' && result.reason === 'deferred') {
      const nextAttempts = attempts + 1;
      const exhausted = !result.indefinite && nextAttempts >= REFRESH_MAX_ATTEMPTS;
      nextChecks.set(
        videoId,
        exhausted
          ? { attempts: nextAttempts, nextAttemptAt: Number.MAX_SAFE_INTEGER }
          : {
              attempts: nextAttempts,
              nextAttemptAt: now + deferDelayMs(nextAttempts),
              waiting: result.indefinite === true,
            },
      );
    } else {
      const nextAttempts = attempts + 1;
      nextChecks.set(
        videoId,
        nextAttempts >= REFRESH_MAX_ATTEMPTS
          ? { attempts: nextAttempts, nextAttemptAt: Number.MAX_SAFE_INTEGER }
          : { attempts: nextAttempts, nextAttemptAt: now + deferDelayMs(nextAttempts) },
      );
    }
    if (!result) continue;
    if (result.status === 'refreshed') refreshed++;
    if (result.status !== 'current') checked++;
    if (result.status === 'skipped') {
      opts.log.info({ videoId, url: row.url, reason: result.reason }, 'stored item not refreshed');
    }
  }
  await saveRefreshChecks(ctx.kv, nextChecks);
  return { refreshed, checked };
}

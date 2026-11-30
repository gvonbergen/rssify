import type {
  Article,
  Backends,
  DiscoveredItem,
  ScraperContext,
  SectionRef,
} from '../src/contract.ts';
import {
  MAX_TRANSCRIPT_CHUNKS,
  chunkSummaryPrompt,
  chunkTranscript,
  extractVideoId,
  fetchTranscript,
  parseChannelFeed,
  summarizePrompt,
  synthesizePrompt,
  textToHtml,
  type ChannelFeedVideo,
} from '../src/youtube.ts';
import { mintWebPoToken } from '../src/youtube-pot.ts';
import { llmChat } from '../src/llm.ts';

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
 *   3. on transcript or LLM failure, fall back to the video's own
 *      description (the Atom media:description carried in the payload) — the
 *      feed keeps updating no matter what.
 *
 * LLM output and the description are untrusted PLAIN TEXT: both are escaped
 * through textToHtml. The body is returned as pre-built `<p>` HTML with
 * `cleaned: true` (the persistArticle cleaned path stores it verbatim), and
 * the Atom entry's thumbnail rides along as metadata.image (the og:image
 * hero recovery injects it into the stored content).
 */

export const site = 'youtube-channel';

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
  // The feed lists newest first — keep that order.
  return videos.map((v) => ({
    url: v.url,
    hintTitle: v.title,
    hintDate: v.published,
    // Feed-entry fields the watch page alone does not provide (full
    // description = the fallback body; thumbnail = hero image).
    payload: v,
  }));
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

export async function parse(
  ctx: ScraperContext,
  backends: Backends,
  item: DiscoveredItem,
): Promise<Article> {
  const video = (item.payload ?? {}) as Partial<ChannelFeedVideo>;
  const description = (video.description ?? '').trim();
  let body = '';

  const videoId = extractVideoId(item.url);

  if (videoId) {
    try {
      const transcript = await fetchTranscript(
        videoId,
        (url) => backends.plain.fetch(url, { headers: { accept: 'application/json, */*' } }),
        { mintPotToken: mintWebPoToken },
      );
      if (transcript) {
        const llm = ctx.llm;
        if (llm && llm.endpoints.length > 0) {
          // 'auto' → the video's spoken/default audio language when known, else
          // the transcript track's language; an explicit code (per-feed override
          // or global default) wins and is used for every request.
          const language = llm.language === 'auto' ? transcript.language : llm.language;
          try {
            const chunks = chunkTranscript(transcript.text);
            if (chunks.length > MAX_TRANSCRIPT_CHUNKS) {
              ctx.logger.warn(
                {
                  videoId,
                  chars: transcript.text.length,
                  chunks: chunks.length,
                  limit: MAX_TRANSCRIPT_CHUNKS,
                },
                'transcript exceeds the chunk limit — falling back to the video description (a prefix summary is never emitted)',
              );
            } else if (chunks.length === 1) {
              const { system, user } = summarizePrompt(chunks[0], language);
              body = await summarizeWithFailover(ctx, llm, system, user);
            } else {
              const chunkSummaries: string[] = [];
              for (let i = 0; i < chunks.length; i++) {
                const { system, user } = chunkSummaryPrompt(
                  chunks[i],
                  language,
                  i + 1,
                  chunks.length,
                );
                chunkSummaries.push(await summarizeWithFailover(ctx, llm, system, user));
              }
              const { system, user } = synthesizePrompt(chunkSummaries, language);
              body = await summarizeWithFailover(ctx, llm, system, user);
            }
          } catch (e) {
            body = '';
            ctx.logger.warn(
              { videoId, err: String(e) },
              'full transcript summarization failed — falling back to the video description (a prefix summary is never emitted)',
            );
          }
        } else {
          ctx.logger.info({ videoId }, 'no llm endpoint configured — falling back to the video description');
        }
      } else {
        ctx.logger.warn({ videoId }, 'no transcript available — falling back to the video description');
      }
    } catch (e) {
      ctx.logger.warn({ videoId, err: String(e) }, 'transcript fetch failed — falling back to the video description');
    }
  }

  // Model output and the fallback description are untrusted plain text: escape
  // them unconditionally (never pass HTML through the cleaned path).
  if (body) body = textToHtml(body);
  if (!body) {
    body =
      description !== ''
        ? textToHtml(description)
        : '<p>No transcript available for this video.</p>';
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
  };
}

export default { site, discover, parse };

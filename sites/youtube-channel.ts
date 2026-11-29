import type {
  Article,
  Backends,
  DiscoveredItem,
  ScraperContext,
  SectionRef,
} from '../src/contract.ts';
import {
  extractVideoId,
  fetchTranscript,
  parseChannelFeed,
  summarizePrompt,
  textToHtml,
  type ChannelFeedVideo,
} from '../src/youtube.ts';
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
 *      ytInitialPlayerResponse caption tracks → json3);
 *   2. summarize it with the app-resolved LLM endpoints (ctx.llm — global
 *      backends.llm + defaults.llm, per-feed override via config_json `llm`),
 *      in the video's own language ('auto' = the transcript's language code;
 *      an explicit override wins), in a FULL multi-paragraph summary;
 *   3. on transcript or LLM failure, fall back to the video's own
 *      description (the Atom media:description carried in the payload) — the
 *      feed keeps updating no matter what.
 *
 * The summary/description is returned as pre-built `<p>` HTML with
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
      );
      if (transcript) {
        const llm = ctx.llm;
        if (llm && llm.endpoints.length > 0) {
          // 'auto' → the transcript's language code; an explicit code (per-feed
          // override or global default) wins.
          const language = llm.language === 'auto' ? transcript.language : llm.language;
          const { system, user } = summarizePrompt(transcript.text, language);
          // Failover in priority order: the first working endpoint wins.
          for (const endpoint of llm.endpoints) {
            try {
              body = await llmChat(endpoint, { system, user, fetch: llm.fetch });
              ctx.logger.info(
                { endpoint: endpoint.name, model: endpoint.model, language, chars: body.length },
                'summarized video',
              );
              break;
            } catch (e) {
              ctx.logger.warn(
                { endpoint: endpoint.name, err: String(e) },
                'llm endpoint failed — trying next in priority order',
              );
            }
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

  // LLMs may return plain text even though they are asked for HTML — wrap it
  // into paragraphs so the reading column renders it.
  if (body && !/<[\w!]/.test(body)) body = textToHtml(body);
  if (!body) {
    body =
      description !== ''
        ? textToHtml(description)
        : '<p>No transcript available for this video.</p>';
  }

  return {
    url: item.url,
    title: item.hintTitle || video.title || 'Untitled',
    html: body,
    cleaned: true,
    // The thumbnail feeds the og:image hero recovery in persistArticle
    // (withHeroImage) — the stored article view shows the video's thumbnail.
    metadata: video.thumbnail ? { image: video.thumbnail } : undefined,
    // The Atom <published> is the authoritative feed date (same pattern as
    // the googlenews feed source).
    publishedAt: item.hintDate || undefined,
    author: video.channelName || undefined,
  };
}

export default { site, discover, parse };

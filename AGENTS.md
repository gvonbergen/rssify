# Project agent memory

This file is the project's committed home for project-intrinsic agent knowledge: build, test, release, architecture, and sharp-edge notes that should travel with the code.

- Add durable project-specific notes here as they are discovered through real work.
- The test foundation uses Node 25's built-in runner; run `npm run typecheck && npm test` (details in `TESTING.md`).

## Article rendering

- The rendered article view `/site/item/<hash>` (cleaned) renders through ONE
  shared page shell (`articlePageHtml` + `ARTICLE_PAGE_CSS` in
  `src/server.ts`). New article-adjacent pages must reuse that shell instead
  of copying CSS. (The former `/item/<hash>/llm` view was removed with the
  unused LLM-sidecar subsystem — that route now 404s.)
- Article images must stay inside the reading column. The defenses live in
  `src/server.ts`: `ARTICLE_IMAGE_CSS` (the `<article>`-scoped rule in
  `ARTICLE_PAGE_CSS`) and `neutralizeImgInlineSizing()` (strips hostile
  inline img sizing declarations — the exact property set lives in the
  FUNCTIONS.md export table; inline `!important` sizing would otherwise
  outrank the reader CSS, and `min-width` clamps `max-width`). Stored
  cleaned docs are full-document serializations; `storedBodyHtml()`
  extracts the verbatim `<body>` content for the shell. Never let a stored
  `<img>` render at natural size (source artwork is typically 1200–2000px wide).
- The breadcrumb site-name link on article views targets the HTML article
  history `/feed/<site>/articles` — never the RSS XML endpoint `/<site>`, which
  an RSS reader would open as a subscription.
- On every article list surface (`/` and `/feed/<site>/articles`, one shared
  `articleItemHtml` row in `src/server.ts`) the title link ALWAYS opens the
  cleaned article view `/site/item/<hash>` — never the external `original`
  URL, never plain text. `original` keeps its `target=_blank` external link.
  Don't regress the title to any other target.
- Every internal article link percent-encodes its site segment through ONE
  rule (`siteItemHref` in `src/server.ts`) — the breadcrumb's feed-history
  link AND the article-row `cleaned`/title links on `/` and
  `/feed/<site>/articles`. A literal `%`+hex in a site name (e.g.
  `pct%20name`) keeps that encoding in the href, or the browser re-decodes it
  and the item route 404s. Never hand-build an internal item href.
- Every HTML page (main index, `/feed/<site>/articles`, article views)
  shares one container contract: `PAGE_SHELL_CSS` (50rem max width, 1rem
  gutters). Don't introduce a page with its own body geometry.
- Stored cleaned content is cheerio-serialized as a FULL document
  (`<html><head>…<body>…`) with no `<article>` wrapper — readability keeps
  `<div id="readability-page-1">`. The serve path extracts the verbatim
  `<body>` content (`storedBodyHtml()`) and the shell places it inside
  `<article>`, so the `<article>`-scoped image rule applies
  without touching stored data.
- og:image hero recovery: `withHeroImage` (src/clean.ts) injects the
  source-declared hero image right after `<body>` when the cleaned article
  has no in-body image (http(s) only); `rssify reprocess` mirrors it.
  Text-only feeds (`ignore_images`) strip it at serve time — don't skip
  storing the hero for text-only sites.

## Article dates

- The RSS feed and the HTML overview (main index and `/feed/<site>/articles`)
  must derive every article's date from ONE database-backed value:
  `published_at ?? first_seen` (ordering in `recentItems`, rendering in
  `articleItemHtml`/`siteFeedHtml`, all in `src/server.ts`).
  `published_at` must never be more than a day after `first_seen`: article
  persistence (`persistArticle` in `src/scraper.ts`) and `rssify reprocess`
  (`src/cli.ts`) check the same one-day tolerance against the stored `first_seen`.
  Generic date selection (`choosePublishedDate` in `src/extract/generic.ts`)
  also applies the tolerance relative to a valid discovery hint. Reprocess
  heals an already-polluted future `published_at` back to `first_seen`
  (or the eligible refetched publisher date on `reprocess --refetch`; local
  reprocess preserves valid stored dates). Regression tests live in
  `tests/feed-date-source.test.ts`.

## Cleaning pipeline

- All long-lived cleaning (`persistArticle` scrape path, `rssify reprocess`)
  goes through `cleanHtmlAsync` (src/cleanRunner.ts), a
  worker thread recycled on a 16 MB / 200-item budget. Reason: jsdom 29 retains
  ~35–40× the document size per window even after `window.close()` + GC, and a
  whole-backlog reprocess OOM-crashed the main process at ~4 GB. Never call the
  synchronous `cleanHtml` (src/clean.ts) in a main-thread loop over many
  articles; the recycle + defer-retirement contracts are pinned by
  test/clean-runner.test.ts.
- jsdom "Could not parse CSS stylesheet" warnings are recoverable (non-fatal)
  and are attributed with the page URL + css snippet via `openAttributedDom`
  (src/clean.ts) — they diagnose a broken site stylesheet, not a failed
  extraction.
- Second-chance recovery lives INSIDE `cleanHtml` (src/clean.ts), not in the
  callers: when the primary Readability result is missing, junk-classified,
  or near-empty (< 200 chars), it retries Readability scoped to the raw
  page's largest `<article>` element, then falls back to a sanitized JSON-LD
  `articleBody` (Moneycontrol pattern). Recovered candidates are accepted
  only when they themselves classify non-junk, and a picture-item-shaped
  primary (near-empty + `<img>`) is never replaced by either recovery pass.
  Because it is one function, the scrape path and `rssify reprocess` stay in
  sync automatically — don't fork the logic per call site. JSON-LD is parsed
  leniently (`parseJsonLdLenient`): raw control characters inside string
  literals are repaired once, other
  malformation is still discarded.

## Extraction quality

- The `bodyGood`/`dateGood` rates in the scrape quality log (`summarizeParseResults`
  in `src/scraper.ts`) count only NEWLY INSERTED TEXT ARTICLES: duplicates,
  paywalled skips and picture items are excluded. A picture item
  (`looksLikePictureItem`: ≥1 `<img>` + cleaned text < 500 chars +
  substantial-paragraph ratio < 0.7) is still inserted and stored normally —
  a caption + image is a legitimate feed item — but must never be scored as a
  weak text article. Don't raise `MIN_QUALITY_BODY` to handle photo cards; the
  classifier is the fix (a readable single-paragraph quicktake can measure
  barely above 200 chars).
- `looksBotGated`/`BOT_GATE_MARKERS` only steer the Firecrawl fallback when
  cleaning FAILED on the legacy single-engine path (an active cascade advances
  to the next configured engine instead). Real pages of bot-protected sites
  legitimately embed marker strings (Cloudflare `challenge-platform`,
  `js.datadome.co` scripts), so a marker match on raw HTML is not itself a
  false-positive signal — the fixtures in `test/fixtures/` pin this behavior.

## Ingest guards (junk gate, blacklist, boilerplate, hero)

- Junk-body classification (`looksLikeJunkBody`, src/quality.ts) extends the
  cascade's quality trigger beyond the near-empty word-count rule: JS gates,
  playback errors, consent-dominated bodies, © footer plates,
  subscription-offer walls and nav-only fragments advance to the next engine
  too. Marker/structure ONLY — never gate persistence on source-similarity
  (two sampled aggregators rewrite/translate article text; faithful captures
  can legitimately fail containment). Picture items are exempt; without a
  cascade persistArticle is byte-for-byte legacy (junk still stored, flagged).
- Source-URL skip rules (src/skip.ts): `defaults.url_blacklist`
  (YouTube — youtube.com + youtu.be — excluded from ingestion by default;
  host-suffix matching incl. subdomains, optional path prefixes) and
  `defaults.skip_url_patterns` (narrow non-article URL shapes). Checked
  BEFORE any fetch in runSiteScrape and re-checked on the resolved canonical
  URL in persistArticle; every skip logs the matched entry/pattern. Per-site
  `extract.urlBlacklist` / `extract.skipUrlPatterns` REPLACE the global
  lists (empty array disables). The blacklist still excludes youtube.com from
  GENERIC ingestion; the explicit `youtube-channel` source type below is the
  one sanctioned exception (per-site empty blacklist), not a specialized
  extractor bolted onto generic scraping.
- YouTube channels are an explicit source type, not generic scraping: one
  shared module `sites/youtube-channel.ts` (chosen at add time, never
  per-site) polls the channel's native Atom feed
  (`/feeds/videos.xml?channel_id=UC…`, keyless) and, per new video, fetches the
  keyless timedtext transcript, summarizes it via `ctx.llm` and falls back to
  the Atom `media:description`. The timedtext fetch is pot-gated: some signed
  caption URLs (the `exp=xpe` variant) answer a plain request with HTTP 200 +
  a 0-byte body, and only a request carrying a client-computed `pot` token
  (BotGuard WebPO attestation, content-bound to the video id) plus the web
  client fingerprint query returns the json3. `src/youtube-pot.ts` (bgutils-js,
  no browser) mints that token, and `fetchTranscript` (src/youtube.ts) retries
  the SAME signed URL only when the plain body is empty — the retry is
  lazy so un-gated videos cost nothing extra, and `mintWebPoToken` never throws
  (null → the description fallback). Don't hand-build or cache per-video pots
  elsewhere: the attestation is cached inside the module until its ~12 h TTL or
  a failed mint, so the per-video mint is the only per-call work. In `auto`
  language mode the summary language follows the video's spoken/default audio
  language when known (else the chosen caption track's language); the
  transcript text may come from another (volunteer/translated) language's track
  when no matching track exists. A
  transcript that fits one request is a single LLM call; a
  longer one is chunked and its chunk summaries synthesized so all sections are
  covered — any chunk failure is a description fallback, never a silent prefix
  summary. The description fallback is stored (marked `PREMATURE_MARKER` for
  later in-place repair) whenever the transcript is ok but summarization is
  unavailable/failed, or the video permanently has no caption tracks.
  Pending/upcoming/live candidates are deferred instead; a video that never
  becomes ready after the bounded retries is kept out of the feed entirely,
  never published description-only.
  Availability is gated on the watch page's own `ytInitialPlayerResponse`,
  never on the Atom `<published>` (a scheduled stream's feed date is its
  ANNOUNCEMENT date, days before the broadcast) and never on missing captions
  alone: `videoAvailability`/`fetchTranscriptResult` (src/youtube.ts)
  distinguish `upcoming` (isUpcoming / LIVE_STREAM_OFFLINE / PREMIERE_OFFLINE),
  `live` (isLiveNow — defer even announced/partial caption tracks until it
  ends), and `pending` (transient: still processing, a finished broadcast
  waiting for captions, announced track serving nothing, a non-OK/no-details
  bot or consent gate, an unreadable page) from `unavailable` (permanent, an
  ordinary playable video without captions). parse() returns
  `{ skip: 'deferred' }` for upcoming/live/pending, which `persistArticle` stores
  nothing for, and records the video in the module-owned deferral queue
  (`ctx.kv`, `DEFER_KV_KEY`, doubling delay capped at 12 h); discover()
  re-checks queued videos once due EVEN AFTER they age out of the 15-entry
  feed. Scheduled/airing broadcasts wait indefinitely; a video that never
  becomes ready is marked `exhausted` after `DEFER_MAX_ATTEMPTS` and is then
  skipped by discover() even while the feed still lists it — never published
  without context. An item already published prematurely is refreshed IN PLACE by the
  optional `refreshStoredItems` module hook (run after every scrape and by
  `rssify reprocess` for a youtube site) — same hash/content file, no
  duplicate, never removed. Automatic refresh repairs only items carrying the
  durable `PREMATURE_MARKER` (an item published without its context); unmarked
  legacy items are left for an explicit `rssify reprocess`, which repairs those
  whose stored body is description-like (exact, contained, or high token
  overlap with the current description, including drift); this similarity
  heuristic is not a hard guarantee for an unrelated legacy summary. A marked item runs
  the same parse path — so a changed description or a later-configured LLM can
  heal it — without touching the ingest deferral queue, then marks terminal
  only a positively verified current/refreshed body or an ordinary video's
  permanent no-captions state. Scheduled/airing broadcast deferrals stay
  eligible without consuming the budget; finite pending and other ambiguous
  retries use the doubling cooldown up to `REFRESH_MAX_ATTEMPTS`. A
  deferral-queue or refresh-state READ failure aborts the mutation/refresh
  instead of rewriting it as an empty state. All LLM config is resolved centrally by
  `resolveLlmEndpoints` (src/llm.ts): `backends.llm` defines named endpoints,
  `defaults.llm.priority`/`language` order/default them, and per-feed
  `config_json.llm` overrides. Configured endpoints are never silently disabled:
  a default priority list naming unconfigured endpoints falls back to config
  order. `llmChat` throws so the caller advances to the next endpoint;
  `backends.llm: []` disables summarization (description only).
  The generic `reprofile` command skips `template: youtube-channel` sites, and
  `reprocess` skips re-cleaning them too: neither may rewrite the channel
  config or replace stored summaries (reprocess only runs the in-place
  premature-item refresh above). `rssify add <channel>` resolves `/@handle` pages with plain HTTP
  (cleaned engines drop the canonical/embedded channel metadata), reuses an
  existing registration by the resolved canonical
  `config_json.youtube.channelId`, and rejects unsupported YouTube URL shapes
  instead of becoming empty generic feeds.
  `rssify remove` deletes a module only when the site owns `sites/<site>.ts`,
  so the shared `youtube-channel.ts` survives.
- `sites/youtube-channel.ts` returns `cleaned: true` with pre-built
  summary/description HTML; LLM output and the description are untrusted plain
  text and are wrapped unconditionally via `textToHtml`, never passed through
  as HTML. The thumbnail rides as `metadata.image`; the channel name is site
  metadata, not a per-item column.
- Boilerplate trimming (`stripBoilerplateBlocks`, src/clean.ts) removes short
  blocks (< 600 chars AND < half the document text) matching
  `defaults.boilerplate_markers` / per-site `extract.boilerplateMarkers`.
  The container-share guard is essential: without it the readability wrapper
  div of a short photo card matches a footer marker and the WHOLE article is
  removed (observed on the caption fixture).
- `rssify reprocess` mirrors the scrape-time og:image hero recovery and
  honors `boilerplate_markers` — keep both call sites in sync when changing
  clean options.

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.

## URL resolution

- Use the shared `resolveHref` for discovery and canonical/og:url resolution; keep same-origin checks after resolution. See its contract in [FUNCTIONS.md](FUNCTIONS.md) and regressions in `test/util.test.ts` and `test/clean.test.ts`.

## Fetch cascade (engine priority)

- Destination-article fetching is a configuration-driven cascade
  (`src/engines.ts`): per-site `extract.enginePriority` → global
  `defaults.engine_priority` (default `['plain','camofox','firecrawl']`) →
  legacy single `defaults.engine`. `filterConfiguredEngines` drops unconfigured
  Camofox and unconfigured Firecrawl (a keyless explicit non-default Firecrawl
  endpoint stays usable). `resolveArticleEngines` fails before dispatch when a
  malformed/non-empty invalid priority or an invalid selected fallback
  `defaults.engine` leaves no usable engine (the fallback is validated only
  when no non-empty priority list is ahead of it); there is no
  unconfigured-Firecrawl exception.
- Two halves: fetch errors advance in `runSiteScrape`'s parse loop; empty/
  near-empty cleaned bodies advance inside `persistArticle` via the
  `FetchCascade` seam (`{ engines, startIndex, refetch }` in src/contract.ts).
  Picture items are exempt (a photo card never triggers fallback-engine spend).
- Discovery is NOT cascaded and NOT priority-driven — index/listing pages stay
  on the single `defaults.engine`. `loadConfig` only infers `plain` when
  `defaults.engine` is omitted and Firecrawl is unconfigured; an explicit
  setting (including an older generated `firecrawl` or `camofox`) is preserved.
  Google Alerts Atom feed discovery is hardcoded plain HTTP in `sites/googlenews.ts`.
  `persistArticle` without a cascade does not advance through fallback
  engines; `engine_priority: []` restores exact single-engine behavior.
- Tests: test/fetch-cascade.test.ts (resolution rules, near-empty advance,
  picture exemption, exhaustion, end-to-end runSiteScrape via a fake module
  written into git-ignored sites/ at test time).

## Sitemap discovery: pacing + 429 backoff

- Add-time dry runs wrap their backends with the SAME `withRateLimit` +
  `delayBandMs` pacing the runtime applies (`src/add.ts`); never add a sleep
  inside discovery. Plain Add also uses that delay band for robots preflight
  and the Mode-A snapshot. Generic Add checks the saved sitemap cooldown for
  the submitted host before preflight.
- Target-site sitemap HTTP 429 is throttling, not "unavailable": the internal
  `SitemapThrottledError` stops every remaining probe (index children
  included), persists a per-host cooldown (server `Retry-After` when usable,
  else `SITEMAP_BACKOFF_DEFAULT_MS`) in the `sitemap_backoff` table, and
  `discoverFromSitemap` returns an EMPTY (non-null) list — an active cooldown
  at run start skips the probes the same way — so the listing crawl is skipped
  while the host is throttled. Never retry a throttled sitemap request via
  another engine.
- Runtime scraping uses ONLY the per-feed Admin-selected sitemap inventory
  (`sitemap_sources`); unselected sources are never substituted, and a feed
  with no usable selected source falls back to its exact registered listing
  URL. The all-source order (last-good promotion, robots-advertised hints,
  conventional probes) applies only to store-less/setup discovery. In that
  path last-good promotion is per-section (kv `sitemap_good:<section>`):
  only a source that produced accepted candidates for THIS section is
  promoted first next run — a video-only sitemap that fed a video section is
  never auto-promoted into a written-article section.

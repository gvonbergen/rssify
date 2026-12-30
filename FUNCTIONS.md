# RSSify — Function & Module Reference

**Purpose:** complete catalog of every function, class, command, route, config knob
and data structure in this repo, so a new session/developer can find anything
without re-reading the whole codebase. Written from the source (verified against
`src/`, `sites/`, `bin/`).

- Language: TypeScript, run **directly by Node ≥ 25** via native type stripping —
  **no build step**. Entry point: `bin/rssify.js` → `src/cli.ts`.
- DB: SQLite (`better-sqlite3`), WAL mode, file `data/state.sqlite` (see `config.yaml`).
- CLI: commander (`node src/cli.ts <command>` or `rssify <command>`).

---

## 1. Fast navigation

| I need to… | Go to |
|---|---|
| Add/remove a site, scrape, serve | [CLI commands](#2-cli-commands) |
| Understand the scrape pipeline | [Scrape lifecycle](#11-scrape-lifecycle-srcscraperts) |
| Write/extend a site module (`sites/<site>.ts`) | [Scraper-module contract](#6-scraper-module-contract) + [§5 `src/contract.ts`](#5-srccontractts--scraper-module-contract) |
| Tune per-site extraction (mode, max, follow, ad/paywall, images…) | [Site config_json knobs](#4-site-config_json-knobs) |
| Add/configure YouTube channels (transcript → LLM summary) | [§18b `src/llm.ts`](#18b-srcllmts--llm-endpoints--chat), [§18c `src/youtube.ts`](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels) |
| Fix extraction quality / paywall / ad-box issues | [§11 `persistArticle`](#11-scrape-lifecycle-srcscraperts), [§10 `src/clean.ts`](#10-srccleants--cleaning-metadata-filters), [§10c worker cleaning](#10c-srccleanrunnerts--worker-bounded-cleaning), [reprocess command](#2-cli-commands) |
| Understand the fetch cascade and engine priority | [§11 `runSiteScrape`](#11-scrape-lifecycle-srcscraperts), [§13 `engine_priority`](#13-global-config-configyaml-env) |
| Understand junk/gate-body detection | [§10b `src/quality.ts`](#10b-srcqualityts--junk-body-classification) |
| Skip blacklisted or non-article source URLs | [§10b-2 `src/skip.ts`](#10b-2-srcskipts--source-url-blacklist--non-article-skip-patterns), defaults `url_blacklist` / `skip_url_patterns` |
| Respect robots.txt when adding a site | [§20b `src/robots.ts`](#20b-srcrobotsts--add-time-robotstxt-gate), `rssify add --force` |
| Refresh sitemap hints for an already-registered feed | [§20c `src/sitemap-refresh.ts`](#20c-srcsitemap-refreshts--explicit-sitemap-hint-refresh), `rssify sitemap refresh` |
| Understand discovery (anchors / embedded JSON / JSON-LD) | [§8 `src/extract/discover.ts`](#8-srcextractdiscoverts--discovery-engine) |
| Understand sitemap-first discovery (selected inventory, incremental retrieval, fallback) | [§8b `src/extract/sitemap.ts`](#8b-srcextractsitemapts--sitemap-first-discovery) |
| See feed/HTML routes | [HTTP routes](#3-http-routes) |
| Query the DB | [§12 `src/db.ts`](#12-database-schema-srcdbts) + [schema](#12-database-schema-srcdbts) |
| Change global config | [§13 `src/config.ts`](#13-global-config-configyaml-env) + [`config.yaml`](#13-global-config-configyaml-env) |
| How the scheduler fires scrapes | [§16 `src/scheduler.ts`](#16-srcschedulerts--srccronts--scheduling), [`src/cron.ts`](#16-srcschedulerts--srccronts--scheduling) |
| What the backends do (camofox/firecrawl/plain) | [§17 `src/backends/`](#17-srcbackends--fetch-adapters) |

### File map

| File | Purpose |
|---|---|
| `bin/rssify.js` | Launcher; imports `src/cli.ts` |
| `src/cli.ts` | All CLI commands (commander) |
| `src/add.ts` | `rssify add` — site registration, dry-run |
| `src/googleAlerts.ts` | Shared Google Alerts registration (`rssify gnews add` + Admin) and Alerts URL classification |
| `src/robots.ts` | Add-time robots.txt gate for `rssify add` (parse + decide + `--force` override + `Sitemap:` directive harvest) ([§20b](#20b-srcrobotsts--add-time-robotstxt-gate)) |
| `src/sitemap-refresh.ts` | `rssify sitemap refresh` — explicit per-feed robots.txt read + `discovery.sitemaps` save and unselected inventory sync for feeds that already exist ([§20c](#20c-srcsitemap-refreshts--explicit-sitemap-hint-refresh)) |
| `src/delete-article.ts` | `rssify delete-article` — deletes one item row + its own artifacts (tombstone staging, DB-commit rollback) |
| `src/itemCommit.ts` | Guarded capture commit for `reprocess --refetch`, local reprocess and raw backfill: transactional item-state/raw-version checks, staged temp/backup replacement, access-preservation checks ([§2 capture replacement](#capture-replacement-srcitemcommitts)) |
| `src/scraper.ts` | Scrape engine: discovery loop, parse phase, persist, paywall/ad filters, quality tracking, rate limiting |
| `src/articleFetch.ts` | Shared raw article fetch boundary: `fetchRawArticle` (Firecrawl requests `rawHtml`, camofox uses `fetch`, else plain) and `fetchRawArticleWithObservation` (adds target status + final URL for guarded refetch) |
| `src/clean.ts` | Readability cleaning, ad-block stripping, metadata extraction, image stripping |
| `src/extract/generic.ts` | Generic scraper used by the generic `sites/<site>.ts` modules |
| `src/extract/discover.ts` | Layout-agnostic candidate discovery + follow-link crawling |
| `src/extract/sitemap.ts` | Sitemap-first discovery: per-feed source inventory/selection, incremental revalidation, bounded child scheduling, legacy advertised/conventional probes, shared article filter |
| `src/extract/profile.ts` | Auto-adaptive site profile generation + re-probe |
| `src/llm.ts` | OpenAI-compatible LLM endpoint resolution (`backends.llm` / `defaults.llm`) + `llmChat` |
| `src/youtube.ts` | YouTube channel Atom feed / transcript / prompt helpers |
| `src/youtube-pot.ts` | BotGuard WebPO `pot` token minting for gated timedtext requests ([§18c](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels)) |
| `src/contract.ts` | TypeScript contract for scraper modules (`SiteScraper`, `Backends`, …) |
| `src/db.ts` | SQLite schema + all queries |
| `src/config.ts` | config.yaml + .env loading, deep-merge, `config set` |
| `src/server.ts` | Hono HTTP server (feeds, item pages, status, root, admin mount) |
| `src/admin/` | Password-protected `/admin` dashboard: auth, routes, global/per-feed settings writers, add-feed job registry, views ([§24](#24-srcadmin--dashboard)) |
| `src/rss.ts` | RSS 2.0 document builder |
| `src/scheduler.ts` | In-process per-site staggered cron timers |
| `src/cron.ts` | Cron validation + next-run computation |
| `src/logger.ts` | pino logger + `ROOT` |
| `src/loader.ts`, `src/loader-hook.ts` | `.js`→`.ts` relative-import resolution for site modules |
| `src/backends/` | `camofox`, `firecrawl`, `plain` fetch adapters |
| `sites/<site>.ts` + `.config.json` | Per-site scraper module + sidecar config of a generic site; `youtube-channel` sites share `sites/youtube-channel.ts` ([§18c](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels)) |

---

## 2. CLI commands

All commands open the DB via `withDb()` (creates config if missing). Invoke:
`node src/cli.ts <command>` or `rssify <command>`.

| Command | Description | Options |
|---|---|---|
| `add <url>` | Register a site (new domain: auto-extract; existing domain: add a section). A YouTube channel URL registers an explicit `youtube-channel` source instead (see [§18c](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels)). A private Google Alerts feed URL (normalized `/alerts/feeds/` path) is refused with redacted guidance to use `rssify gnews add`; public Alerts pages are not blocked. **New sites require `-n/--name`.** Before any discovery/registration side effect, the add-time robots.txt gate refuses a URL the site's robots.txt disallows (see [§20b](#20b-srcrobotsts--add-time-robotstxt-gate)). | `-n, --name <name>`; `--force` (robots override, add-time only) |
| `rename <site> <name>` | Set site display name (feed `<title>`). | |
| `list` | Table of sites: sections, schedule, last scrape, status, item count. | |
| `delay <site> [lower] [upper]` | View/set per-site random scrape-delay band (seconds). | |
| `limit <site> [n\|none]` | View/set per-site discovery candidate cap (`extract.max`). | |
| `follow <site> [action]` | View/set pagination-follow: `on \| off \| until404 \| <depth 0-8> \| none`. | |
| `images <site> [action]` | View/set picture stripping: `on \| off \| none`. Applied at serve time. | |
| `reprofile <site>` | Re-fetch index, re-detect extraction mode, update saved profile. Skips explicit `youtube-channel` sources (never rewrites their channel config) and Google Alerts (`googlenews`, private Atom feeds). | |
| `sitemap refresh <site>` | Read the site's robots.txt ONCE on demand and save its advertised `Sitemap:` URLs to the existing feed (`discovery.sitemaps`) — the explicit opt-in for feeds registered before the add-time capture ([§20c](#20c-srcsitemap-refreshts--explicit-sitemap-hint-refresh)). Discovery modules that cannot use hints (`youtube-channel`, googlenews) are refused before any fetch/write; failed/empty reads never erase valid persisted hints. | `--sitemap-url <url>` (repeatable; saves explicit URLs instead of reading robots.txt); `--dry-run` |
| `reprocess <site>` | Re-clean **stored items from saved raw HTML** (no re-scrape), passing the stored title as `expectedStory` so a page whose visible story no longer matches leaves the stored content unchanged. Updates content hash and title. Dates are checked against the stored `first_seen` with the one-day tolerance: an implausible future `published_at` is reset to `first_seen` (or, on `--refetch`, to the first eligible explicit publisher date) with its explicit provenance cleared, an undated row may be filled from eligible page metadata, and `--refetch` may replace a valid generic date with an eligible explicit publisher date; local reprocess preserves valid stored dates. An eligible verified Google Alerts Atom date is marked explicit only by ingest and is never replaced by reprocess (an out-of-window date is still repaired with its provenance cleared); `gnews repair-dates` only updates unverified legacy dates without granting provenance, because current topic membership and URL cannot prove the original Alert occurrence (legacy rows associated with multiple topics or with conflicting eligible matches in their section are left untouched; other topics' matches are ignored), already-verified dates are preserved, and older rows lacking verified Atom evidence stay unprotected (provenance is never guessed or bulk-marked). For an explicit `youtube-channel` source it never re-cleans stored summaries but instead runs that module's in-place premature-item refresh (`refreshStoredItems` with `explicit: true`, §18c). | `--refetch` (re-fetch pages instead of using raw and guarded-replace existing raw/cleaned captures) |
| `scrape <site> [section]` | Manual scrape; `<site>` may be `<site>/<section>`. | `--force` |
| `serve` | Start HTTP server + scheduler. | `--port`, `--host`, `--all`, `--limit <n>` |
| `remove <site> [section]` | Unregister site (deletes `sites/<site>.ts` + `.config.json` only when the site owns that module path; keeps `data/` unless `--purge`) or one section. | `--purge` |
| `delete-article <site> <hash>` | Delete exactly one item plus its cleaned/raw/metadata artifacts (legacy `.llm.json` files are cleaned up too if present). Copy the full 40-character hash from a listing's `/<site>/item/<hash>` link; site/section state is preserved. | |
| `logs <site>` | Recent scrape runs + tail of `logs/rssify.log` for the site. | `--tail <n>` (default 50) |
| `config show` | Print merged config (secrets masked). | |
| `config set <key> <value>` | Set dotted config path; `*api_key*`/`*KEY*`/`admin.password` values go to `.env` (writing `admin.password` is refused while process `ADMIN_PASSWORD` is defined). | |

### Capture replacement (`src/itemCommit.ts`)

`commitItemFilesAndMetadata` (guarded refetch of an existing capture),
`commitBackfillRawCapture` (first raw backfill), and `commitLocalItemUpdate`
(local reprocess) run inside `BEGIN IMMEDIATE`: they verify the stored item
state still matches the row read by the reprocess loop (and, where relevant,
the raw file still has the expected hash), then commit file + metadata changes
and return `stale` when another writer or deletion won the race.

Existing-capture replacement stages every new file beside its target, verifies
its filesystem is a supported local Linux filesystem and its access is basic
mode-only (no extended POSIX ACLs), preserves uid/gid/mode, and requires
direct `security.*` xattrs to match the original before and after replacement;
it refuses multiply-linked files, special mode bits, non-regular files,
unreadable security attributes (including `getfattr` stderr), or any access
change before rename. Handled failures roll back both renamed files and the
database transaction. Process termination between renames and the metadata
commit is not crash-recovered.

Guarded refetch (only when the item has an existing raw capture) also refuses
replacement when the fetched target status is non-2xx, the observed destination
is missing/invalid or its document base (fragment ignored) differs from the
stored item URL, the selected canonical/og:url hint is not equivalent to the
stored URL, the first article JSON-LD node declares a different `url` or
`mainEntityOfPage` story, or the cleaned result is not cleanable or is
paywalled/access-wall/footer-plate junk (picture items exempt from the general
junk verdict).

---

## 3. HTTP routes

Server built by `createApp(db, config, opts)` (`src/server.ts`), bound by `rssify serve`.

| Route | Output |
|---|---|
| `GET /` | HTML index (concise overview) of all sites + recent items + feed links (exactly `defaults.website_item_limit` per feed; query params do not expand it) |
| `GET /feed/<site>/articles` | Dedicated per-feed articles page: identifies the feed, links back to `/`, bounded/progressive `limit` (+ `offset` once the 1000-item cap is reached); 404 for unknown sites |
| `GET /health` | `{ status: 'ok', time }` |
| `GET /<site>` or `/<site>.xml` | Merged RSS 2.0 feed for the site |
| `GET /<site>/<section>` or `/<site>/<section>.xml` | Section-scoped RSS feed |
| `GET /<site>/status` | JSON: site + per-section item counts, last scrape |
| `GET /<site>/item/<hash>` or `/<hash>.html` | Cleaned article rendered through the shared article page shell (breadcrumb → `/feed/<site>/articles` article history, title, source link + date, shared typography/image constraints; body verbatim from `content_path` with inline img sizing neutralized); images stripped instead when `ignore_images` |
| `GET /admin`, `GET /admin/` | Password-protected dashboard (feeds list); redirects to `/admin/login` when unauthenticated |
| `GET /admin/login`, `POST /admin/login` | Login page / password submit (JSON or native urlencoded form) |
| `POST /admin/logout` | Clear the admin session (POST only) |
| `POST /admin/password` | Change the admin password for the signed-in operator: requires the current password (constant-time check) and a confirmed, different new password; writes `ADMIN_PASSWORD` to `.env` via the CLI's `configSet`; the caller's session stays, every other session is revoked; 403 when process `ADMIN_PASSWORD` is defined, 400 `{error, fields}` for validation, 500 when `.env` is unwritable (never a success claim). JSON or native urlencoded body, like the login route; no GET action exists |
| `GET /admin/settings`, `POST /admin/settings` | Global-settings page / JSON `{patch}` save |
| `GET /admin/sites/<site>`, `POST /admin/sites/<site>` | Per-feed controls/config/activity page / JSON `{patch}` save |
| `POST /admin/sites/<site>/scrape` | Manual "Scrape now": body must be a JSON object (`{}`); launches `runSiteScrape` in the background (manual runs always scrape — no due-time gate) and answers the launch state immediately: `{ok, status: 'started'}`, `{ok, status: 'already-running'}` (the scrape service's in-flight set rejected a duplicate), 400 for a non-JSON/non-object body, or 404 for an unknown site. Never blocks on the scrape outcome |
| `POST /admin/sites/<site>/articles/<hash>/delete` | Delete exactly one stored article + its artifacts — the `deleteStoredArticle` path `rssify delete-article` runs; the item must belong to `<site>` (a hash stored under another feed answers 404 and deletes nothing anywhere). The body must be a JSON object carrying `{"confirm": "<hash>"}` — the explicit confirmation bound to the article; a missing or mismatched confirm is a cancel (400, nothing deleted). Answers 200 `{ok, deleted}`, 400 (unconfirmed / invalid hash or body), or 404 (unknown site / article not in this feed) |
| `POST /admin/add` | Dashboard "Add feed" registration: body `{url, name?, force?, type?}` JSON where `type` is `website` (default), `youtube`, or `google-alerts`. Website and YouTube launch the shared `add()` service as a background job and answer the launch state `{ok, status: 'started'}` / `{ok, status: 'already-running', url}` (`url` is the active job's URL; the single-active registry rejected any submission while an add runs). Website runs the robots.txt gate with the explicit `force` override, auto-discovery, and dry run; YouTube dispatches directly to the channel-specific flow (resolve the channel id from a handle/channel URL, validate its Atom feed, commit the channel source — no robots.txt, sitemap, or generic discovery) under the same background job lifecycle. Google Alerts validates an exact canonical HTTPS Atom feed URL and registers synchronously via the shared `rssify gnews add` behavior, answering `{ok: true, status: 'registered', result: {site: 'googlenews', section}}`; Alerts and Google News URLs under Website are rejected with a redacted `{error, fields}` 400. Never blocks on a background registration outcome |
| `GET /admin/add/status` | The background add job for `?url=<submitted Website or YouTube URL>`: `{ok, job: {state: 'running'\|'done'\|'failed', url, log, result, error, startedAt, finishedAt}}` — progress lines, the committed feed identity, or the failure report; 404 when no job is tracked for that URL (never submitted, pruned, or the process restarted) |
| `GET /public/admin/*` | Admin dashboard CSS/JS assets (public, non-secret, allow-listed filenames) |
| any other | 404 (the former `/item/<hash>/llm` route was removed with the unused LLM sidecar subsystem) |

Feed item model: `<description>` = full article body text, `<content:encoded>` = full cleaned
HTML, `<guid isPermaLink="false">` = content hash, `<dc:creator>` = author when present.
`<pubDate>` and the HTML overview share one database-backed date
(`published_at ?? first_seen`).

---

## 4. Site config_json knobs

Each site row stores a JSON `config_json` in the DB. **The DB is the runtime
source of truth** — `sites/<site>.config.json` is the authoring sidecar written at
`add` time and is **not** hot-read by the scraper/server. Keep both in sync when
editing by hand (the CLI commands below update the DB; `remove` deletes the file).

### Top-level keys

| Key | Type | Meaning |
|---|---|---|
| `title` | string | Feed title (lifted to DB `sites.title` at add; display name owned by user) |
| `description` | string | Feed description |
| `template` | string | `"generic"` for auto-adaptive sites (`GENERIC_TEMPLATE`), `"youtube-channel"` for explicit channel sources (`YOUTUBE_CHANNEL_TEMPLATE` — generic maintenance skips them) |
| `ignore_images` | boolean | Per-site picture stripping (CLI: `rssify images`) |
| `scrape_delay` | `{ lower_sec, upper_sec }` | Per-site random delay band (CLI: `rssify delay`) |
| `llm` | `{ priority?: string[]; language?: string }` | Per-feed YouTube-summarization override: endpoint order and/or language (see [§18b](#18b-srcllmts--llm-endpoints--chat)) |
| `discovery` | `{ sitemaps?: string[] }` | robots.txt-advertised sitemap URLs captured by `rssify add` from the same robots.txt response, or refreshed on demand by `rssify sitemap refresh` (§20c) (app-written, never user-set); the add-time inventory lists/verifies them and the per-feed selection picks what runtime scrapes ([§8b](#8b-srcextractsitemapts--sitemap-first-discovery)) |
| `extract` | object | See below |

For `youtube-channel` sites the top-level `youtube` key carries the resolved
`channelId`/`handle`/`name` set at add time.

### `extract` keys (consumed by `createGenericScraper` / `persistArticle`)

| Key | Type | Default | Meaning |
|---|---|---|---|
| `mode` | `'auto' \| 'anchors' \| 'embedded-json' \| 'jsonld-list'` | auto-detected | Discovery source preference |
| `max` | number | `defaults.discover_max` | Discovery candidate cap (CLI: `rssify limit`) |
| `follow` | boolean | `defaults.follow` | Follow pagination/listing pages (CLI: `rssify follow`) |
| `followDepth` | number | `defaults.follow_depth` | Follow pages beyond index (CLI: `rssify follow`) |
| `followUntil404` | boolean | `defaults.follow_until_404` | Crawl pagination until HTTP 404 (CLI: `rssify follow`) |
| `waitMs` | number | `defaults.wait_ms` | Extra render wait for JS-capable engines |
| `ad_markers` | **string[]** | `[]` | Case-insensitive phrases; any cleaned element (≤600 chars) containing one is removed (GlobalData promo boxes etc.). ⚠️ **Must be an ARRAY** — a JSON-string value silently disables stripping (`Array.isArray` guard). |
| `paywall_markers` | **string[]** | `[]` | Case-insensitive phrases in the **cleaned text**; if any matches, the article is **not stored** (counted as paywall skip). |
| `storeRaw` | boolean | `defaults.store_raw` | Save `data/<site>/<hash>.raw.html` next to cleaned content |
| `urlBlacklist` | **string[]** | `defaults.url_blacklist` | Per-site source-URL blacklist, REPLACES the global list (empty array disables). Host patterns + optional path prefixes. |
| `skipUrlPatterns` | **string[]** | `defaults.skip_url_patterns` | Per-site non-article wildcard patterns, REPLACES the global list. |
| `boilerplateMarkers` | **string[]** | `defaults.boilerplate_markers` | Per-site boilerplate-trimming markers, REPLACES the global list (empty array disables trimming). |
| `enginePriority` | **string[]** | `defaults.engine_priority` | Per-site fetch-cascade order (`src/engines.ts`); valid values `plain`/`camofox`/`firecrawl` |

Example (see `sites/electronicpaymentsinternational.config.json`):

```jsonc
{
  "title": "News - Electronic Payments International",
  "template": "generic",
  "ignore_images": true,
  "extract": {
    "mode": "anchors",
    "ad_markers": ["access deeper industry intelligence", "experience unmatched clarity"],
    "paywall_markers": ["unlock free access"]
  }
}
```

---

## 5. `src/contract.ts` — scraper-module contract

Interfaces shared between the app and site modules. Site modules may `import type`
these plus pure helpers from `src/util.ts`; they must **never** import backend
adapters — network access only via the injected `backends`.

| Export | Kind | Notes |
|---|---|---|
| `Logger` | interface | pino-shaped logger (`info/warn/error/debug`, optional `child`) |
| `SectionRef` | interface | `{ section: string; indexUrl: string }` |
| `DiscoveredItem` | interface | `{ url; hintTitle?; hintDate?; publishedAtOverride?; sitemapPriorEmittedAt?; payload? }` — `hintDate` is an ordinary listing hint that page metadata may replace, while `publishedAtOverride` is a source-selected publication date (Google Alerts Atom) honored once at shared persistence only when within one day of `first_seen` (then marked explicit; otherwise Alerts uses an eligible publisher date or `first_seen`); `payload` carries source-specific data (e.g. the full Atom feed entry) into `parse`; `sitemapPriorEmittedAt` preserves a sitemap candidate's prior emission marker so a pre-dispatch cooldown block can restore it |
| `Article` | interface | `{ url; title; html; cleaned?; metadata?; publishedAt?; publishedAtDerived?; author?; bylineImage?; skip? }` — `cleaned: true` = pre-cleaned main content, unset = raw page for Readability; `publishedAtDerived: true` marks a generic-parse page/hint date (module date overrides clear it); `skip` = a module-declared transient deferral (the candidate is not indexed now and the module retries it later — `html` may be empty) |
| `ScraperKV` | interface | per-site kv: `get/set/del` (backed by `scratch_kv` table) |
| `SitemapBackoffStore` | interface | `{ notBefore(host) → Promise<number>; setNotBefore(host, ms) → Promise<void> }` — per-host 429 cooldown over the `sitemap_backoff` table (sitemap discovery and article fetches use separate key namespaces); app-wired, optional on `ScraperContext` (dry-run/test contexts omit it) |
| `ScraperContext` | interface | `{ logger, config, kv, sitemapStore?, sitemapBackoff?, isKnownUrl?, isExhaustedUrl?, engine, discoverMax, follow, followDepth, followUntil404, waitMs, llm? }` — `isExhaustedUrl` is the run-local slash-insensitive exhausted-article predicate applied before discovery caps; `llm` is the app-resolved `{ endpoints, language, fetch? }` for summarization |
| `FirecrawlResult` | interface | `{ html; metadata }` |
| `CamofoxFetchOpts` | interface | `{ waitMs?; evaluateJs?; dispatchGate?; onPublisherThrottle? }` |
| `PlainFetchOpts` | interface | `{ headers? }` |
| `FirecrawlScrapeOpts` | interface | `{ rawHtml?; waitFor?; maxDepth?; dispatchGate?; … }` |
| `DispatchGate` | type | `<T>(start: () => Promise<T>) => Promise<T>` — article-call dispatch gate used to enforce/record the shared per-host cooldown |
| `formatSitemapDeadline` | `(notBefore) → string` | Formats a cooldown deadline as ISO when in Date range, else the raw epoch value |
| `LocalDispatchCooldownError` | class | Add-time local dispatch refusal carrying the host and active cooldown deadline |
| `SITEMAP_EMIT_RETRY_MS` | const `24h` | Shared emission-retry window (re-exported by `src/extract/sitemap.ts`) |
| `Backends` | interface | `{ camofox: { fetch, fetchWithStatus? }, firecrawl: { scrape }, plain: { fetch } }` |
| `SiteScraper` | interface | required: `site`, `discover(ctx, backends, section) → DiscoveredItem[]`, `parse(ctx, backends, item) → Article`; extra fields allowed |

---

## 6. Scraper-module contract

Every site has a module exporting `default { site, discover, parse }`: a generic site
through its own `sites/<site>.ts` (normally a thin wrapper around the generic
scraper), a `youtube-channel` site through the shared `sites/youtube-channel.ts`
(see [§18c](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels)). A
generic module looks like:

```ts
import { createGenericScraper } from '../src/extract/generic.ts';
export const site = 'thepaypers';
const inner = createGenericScraper('thepaypers');
export async function discover(ctx, backends, section) { return inner.discover(ctx, backends, section); }
export async function parse(ctx, backends, item) { return inner.parse(ctx, backends, item); }
export default { site, discover, parse };
```

Rules (scraper-module contract):
- Type-strippable TS only (no enums/namespaces/parameter properties); relative imports use explicit `.ts`.
- `discover` is called once per registered section and must only return article URLs reachable from `section.indexUrl` — never crawl the whole site.
- Return **raw** page HTML in `Article.html` for local cleaning. With Firecrawl, request `{ rawHtml: true }` for the raw page (the shared raw article-fetch boundary does this for parse, fallback retries, and `reprocess --refetch`).
- Only override `title/author/publishedAt` when the site's structured data is wrong.

---

## 7. `src/extract/generic.ts` — generic scraper

| Export | Signature | Notes |
|---|---|---|
| `fetchHtml` | `(backends, engine: string, url) → Promise<string>` | Engine dispatch: firecrawl → `scrape().html`; camofox → `fetch()`; else plain |
| `createGenericScraper` | `(site: string) → SiteScraper` | The default scraper used by every site module |
| `statusFromError` | `(msg: string) → number \| null` | Pulls HTTP status out of error text (`-> 404`) |

`createGenericScraper().discover`: **sitemap-first** over the per-feed
selected inventory (`discoverFromSitemap`, §8b): runtime scrapes only the
saved selected sources and falls back to the exact registered listing URL
when none is usable; store-less/setup contexts keep the legacy all-source
order (per-section last-good, robots-advertised `discovery.sitemaps`,
conventional `/sitemap.xml` → `/sitemap_index.xml` → `/wp-sitemap.xml`).
An HTTP 429 or active per-host cooldown returns an empty list, which skips
the listing crawl too; an Add-time local dispatch refusal throws the typed
`LocalDispatchCooldownError` instead. BFS over index +
follow pages (bounded by
`extract.max`, `followDepth` ≤ 8, safety ≤ 40 pages), merges candidates from
`discoverCandidates`, follows category-scoped listing links via `findFollowLinks`.
Honors `followUntil404` (stops at HTTP 404; uses `camofox.fetchWithStatus`).

`createGenericScraper().parse`: returns `{ url, title, html }` (+ `publishedAt`
from `extractMetadata` of the article page, falling back to the discovery hint).
`title` is the discovery hint when present and empty otherwise — it is NOT
pre-filled with `Untitled`, so `persistArticle` can still pick up the real page
metadata title (`Untitled` remains only the final save-time fallback).
All Firecrawl article fetches (parse, fallback retries, `reprocess --refetch`) request `rawHtml` and use page metadata and Readability, just like plain fetches; discovery requests stay unchanged.

---

## 8. `src/extract/discover.ts` — discovery engine

| Export | Signature | Notes |
|---|---|---|
| `DiscoveryMode` | type | `'auto' \| 'anchors' \| 'embedded-json' \| 'jsonld-list'` |
| `Candidate` | interface | `{ url; title?; date?; source: 'anchor'\|'json'\|'jsonld'\|'uri-regex'; score }` |
| `DiscoverHints` | interface | `{ mode?; max?; isExhaustedUrl? }` — optional run-local exhausted-article predicate applied before the cap |
| `FollowLink` | interface | `{ url; label }` |
| `findFollowLinks` | `(html, sectionUrl, max = 6) → FollowLink[]` | Finds "See All News"/pagination links **within the same category subtree**, sequential-next-page only, never article pages |
| `isArticleCandidateUrl` | `(u: URL) → boolean` | The shared article-URL shape filter (binary assets, non-article path shapes, single-segment nav roots); used by `discoverCandidates` AND sitemap discovery (§8b) so every discovery surface applies the same filter |
| `discoverCandidates` | `(html, indexUrl, hints?) → Candidate[]` | Collects anchors + embedded JSON + JSON-LD, scores by article-likeness (year-in-path, headline text, date presence, source bonus), drops `hints.isExhaustedUrl` matches, dedupes, sorts best-first, caps at `max` |
| `detectMode` | `(cands) → DiscoveryMode` | Picks the dominant source ("page personality") for the site profile |

Internal helpers (not exported): `collectAnchors`, `collectJson`,
`isArticleLike`, `isListingLike`, `FOLLOW_TEXT`, `pageNumber`, `pathScore`,
`textScore`, `sourceBonus`, `leadingDate`, `trailingDate`, `dateFromPath`,
`pick`, `walk`, `URL_KEYS`, `TITLE_KEYS`, `DATE_KEYS`, `NON_ARTICLE_PATH`, `BINARY`.

---

## 8b. `src/extract/sitemap.ts` — sitemap-first discovery

Runtime contexts carry an app-wired `SitemapStore` and scrape ONLY the
per-feed SELECTED sources (`discoverFromSelectedSources`): the saved
selection is authoritative, no unselected source is silently substituted,
and a feed with no usable selected source falls back to its exact registered
listing URL (subject to the 429 cooldown). Reading a selected index is
INVENTORY ONLY and the saved membership is IMMUTABLE at runtime — a crawl
never selects or deselects anything; unsuitable (non-article/unknown content,
no credible article dates, or a language mismatch) saved auto sources stay
checked but are not emitted; a same-origin gate runs before every selected
source. In store-less or setup-mode contexts (unit
tests, add-time setup/dry runs) discovery walks the approved sitemap sources
**in order** — the first source that yields usable candidates wins; only
when EVERY source is exhausted does `discoverFromSitemap` return null (the
caller keeps its listing crawl):

1. **Last-good promotion** — the sitemap URL that last produced accepted candidates for THIS section (per-section kv memory `sitemap_good:<section>`, written best-effort on every success). Re-vetted same-origin before the fetch; the memory is per-section, so a video-only sitemap that fed a video section is never auto-promoted into a written-article section.
2. **robots-advertised URLs** — `ctx.config.discovery.sitemaps`, persisted at add time from the same robots.txt response (`parseSitemapDirectives` in §20b) or by the explicit `rssify sitemap refresh` (§20c); robots.txt itself is NEVER re-fetched at crawl time. Capped at `SITEMAP_MAX_ADVERTISED` per run (bounded fetch amplification); each hint gets the same-origin gate BEFORE fetching (the protection index children apply), then the full XML pipeline.
3. **conventional locations** — `<origin>/sitemap.xml`, then `<origin>/sitemap_index.xml` (WordPress/Yoast), then `<origin>/wp-sitemap.xml` (WordPress core), over plain HTTP — or through the firecrawl scrape backend when the selected engine is firecrawl.

**Throttle backoff (HTTP 429):** a TARGET-site 429 on any sitemap source raises the internal `SitemapThrottledError`, stops every remaining probe (index children included), persists a per-host cooldown — the server's `Retry-After` when usable (> 0), else `SITEMAP_BACKOFF_DEFAULT_MS` — in the `sitemap_backoff` table, and returns an EMPTY (non-null) list so the caller skips the listing crawl too. Target 429s are recognized from the structured `status` the plain backend attaches (with `retryAfterMs` from `Retry-After`) or the firecrawl `metadata.statusCode === 429` target status — never by regexing a response body. While a cooldown is active, later runs skip the probes the same way. A throttled sitemap request is never retried via another engine. A firecrawl `/v2/scrape` transport 429 is PROVIDER-level throttling, not a target-host throttle: it carries no target status, classifies the source `unavailable`, persists no cooldown, and discovery moves on to the next source.

XML fetching is plain HTTP — **EXCEPT when the selected engine is firecrawl**: then every concrete sitemap XML URL (advertised hints, conventional probes AND sitemap-index children) is fetched through the firecrawl scrape backend (`fetchSitemapXml`, never the removed `/v2/map`). The provider returns the sitemap XML wrapped in an HTML shell (`webkit-xml-viewer-source-xml` div around the `<urlset>`/`<sitemapindex>`), which `parseSitemapXmlWith` locates inside; a target 404/410/429 arrives as `metadata.statusCode` on a successful API call — including when the HTML body is empty, where the scrape error carries the structured `status` (404/410 classify `absent` like the plain path; 429 raises the target throttle). Rate limiting still applies (the backends are rate-limit-wrapped).

In the all-source path every XML source feeds the same pipeline:
`<urlset>`/`<sitemapindex>` parsing, index children newest-`<lastmod>`-first
(same-origin only, bounded), the shared article/section filters, dedupe,
ordering, caps.

| Export | Signature | Notes |
|---|---|---|
| `SITEMAP_MAX_INDEX_CHILDREN` | const `20` | Max child-sitemap fetches per sitemap tree (nested indexes count against the same budget) |
| `SITEMAP_MAX_ENTRIES` | const `20000` | Hard cap on section-matching entries collected from one sitemap tree (applied per urlset and across merged index children) |
| `SITEMAP_PROBE_PATHS` | const `['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml']` | The conventional locations direct XML discovery probes, in order |
| `SITEMAP_MAX_ADVERTISED` | const `20` | Cap on robots-advertised URLs consumed per discovery run |
| `SITEMAP_BACKOFF_DEFAULT_MS` | const `3600000` | Default per-host sitemap cooldown when a 429 carries no usable Retry-After |
| `SITEMAP_MAX_SOURCES` | const `100` | Bounded per-feed inventory size (selected rows kept first; user selections never dropped) |
| `SITEMAP_INVENTORY_MAX_PROBES` / `SITEMAP_INVENTORY_MAX_CHILDREN` / `SITEMAP_INVENTORY_SAMPLE` | const `40` / `8` / `25` | Add-time inventory bounds: root probes, children sampled per index (the FIRST and LAST `SITEMAP_INVENTORY_MAX_CHILDREN` entries in DOCUMENT order — both ends, so later shards are verified), entries sampled per source for classification |
| `SITEMAP_INDEX_RECHECK_MS` / `SITEMAP_CURRENT_CHILD_RECHECK_MS` / `SITEMAP_OLD_CHILD_RECHECK_MS` | const `6h` / `6h` / `7d` | Bounded refresh schedule: indexes regularly, current children often, older children less often |
| `SITEMAP_NO_VALIDATOR_RECHECK_MS` | const `24h` | Refresh interval when the backend cannot do conditional requests (never a silent backend switch) |
| `SITEMAP_CURRENT_WINDOW_MS` / `SITEMAP_EMIT_RETRY_MS` | const `45d` / `24h` | Child "current" window / how long an attempted URL waits before re-emission (the latter re-exported from `src/contract.ts`) |
| `sitemapUrlFor` | `(indexUrl) → string \| null` | The conventional `<origin>/sitemap.xml` location |
| `advertisedSitemapUrls` | `(config) → string[]` | Reads/defensively validates `config.discovery.sitemaps` (non-strings, unparseable, non-http dropped; deduped) |
| `withAdvertisedSitemaps` | `(inputs, sitemaps) → inputs` | Merges the captured URLs into a site config under `discovery.sitemaps` (used by add and `rssify sitemap refresh` §20c; empty list is a no-op, existing keys preserved) |
| `parseSitemapXml` | `(xml) → SitemapDoc \| null` | Parses `<urlset>`/`<sitemapindex>` (namespace prefixes tolerated, entities decoded); null for non-sitemap responses (e.g. soft-404 HTML) |
| `fetchSitemap` | `(indexUrl, backends, options?, engine?) → Promise<SitemapFetchResult>` | Fetch + parse of the conventional location (optional `{ accept?, limit? }` filter for the root urlset); plain HTTP unless `engine` is `firecrawl` (then the scrape backend); classifies `ok` / `absent` (404/410) / `unavailable` (fetch error, non-2xx, unparseable); throws only the internal 429 throttle signal |
| `fetchSitemapAtUrl` | `(url, backends, options?, engine?) → Promise<SitemapFetchResult>` | Same fetch+parse+classification for ONE specific URL (the per-source seam); same engine dispatch and 429 throttle exception |
| `discoverFromSitemap` | `(ctx, backends, section, max) → Promise<DiscoveredItem[] \| null>` | The discovery seam used by `createGenericScraper().discover`. With a runtime `SitemapStore`: scrapes ONLY the SELECTED sources (`discoverFromSelectedSources`) with same-origin gates, incremental 304/hash revalidation, bounded child scheduling, known-URL rotation via `ctx.isKnownUrl`, and the exact listing URL as fallback. Runtime discovery marks emitted candidates and suppresses re-emission for the shared retry window. A deferred article after dispatch releases its URL-based emission marker (URL-only, not per-sitemap identity), while a candidate blocked before dispatch by an active host cooldown restores its prior marker, so recovery happens after the publisher cooldown; a run-scoped exhausted-URL guard also prevents redispatch across overlapping sections in the same run, including listing discovery. Reading a selected index is INVENTORY ONLY: newly discovered children are recorded as UNCHECKED candidates — never crawled, never auto-selected; the saved crawl list is never expanded at runtime. Membership is never reduced either: unsuitable saved auto sources stay checked but stop emitting, while any checked source is fetched directly from its saved selection. `<lastmod>` is a scheduling hint only — never a `hintDate`. Store-less contexts: the legacy source order; index children fetched newest-first (same-origin only), entries filtered with `isArticleCandidateUrl` + same-origin + section path-prefix scoping + section-index exclusion, `normalizeUrl` dedupe, newest-`<lastmod>`-first ordering, section-filtered before the raw entry cap and before the per-section `max` cap. Returns **null** when every source is exhausted or nothing is selected (the caller keeps its listing crawl); an HTTP 429 (or an active per-host cooldown at run start) returns an EMPTY list instead — the caller must skip the listing crawl too. Throws `LocalDispatchCooldownError` when an Add-time local dispatch guard refuses a probe (distinct from the ordinary start-of-discovery cooldown empty-list path) |
| `discoverSitemapInventory` | `(opts: { ctx, backends, section, config, store, languages, autoSelect, now? }) → Promise<SitemapSourceRecord[]>` | Bounded add-time inventory: lists advertised + conventional + remembered sources, probes a bounded number (≤ `SITEMAP_INVENTORY_MAX_PROBES` new fetches; roots + BOTH ends of each index's document order, walking cached indexes and reusing cached XML without new fetches), and records EVERY child of a probed index as an inventory row (unprobed children stay honest unverified candidates); a shared child contributes edges to every probed parent index. A target 429 stops live probes and is persisted/rethrown, but already-downloaded cached XML (including child maps) is still processed and classified for selection without any new fetch; uncached candidates remain unverified. Automatic selection (new rows only, `autoSelect` runs) is recursive over urlset leaves: an index qualifies when any descendant leaf is verified, article-classified, carries credible same-entry date evidence (`hasCredibleArticleDates`: never `<lastmod>`, alone or in aggregate), and is language-suitable. Saved selections are sticky and never changed; existing legacy feeds stay explicitly unselected |
| `createMemorySitemapStore` | `(initial?, mode?) → SitemapStore` | In-memory store for add-time setup and tests; same selection-stickiness and unselected-auto bound as the DB store |
| `languageFromUrl` / `languagesSuitable` | URL language-token detection / preferred-language gate | No signal = compatible; explicit other-language signals exclude auto-selection |
| `classifySitemapSource` | `(url, doc, xml?) → { languages, content }` | URL-derived language signals (entry URLs, else source URL) → language set (`hreflang` alternates are not consulted); content kind `article`/`static`/`video`/`unknown` |
| `sitemapDateEvidence` | `(doc) → SitemapDateEvidence` | Tallies the classification sample's `{ urlDated }`: article-candidate entries whose URL path carries a year-month (or fuller) date |
| `hasCredibleArticleDates` | `(ev: SitemapDateEvidence) → boolean` | The automatic-selection date gate: an article-shaped entry URL itself must carry a date — one such URL-embedded date qualifies; `<lastmod>` NEVER qualifies, alone or in aggregate (an update stamp is not a publication date) |
| `sitemapChildIsCurrent` | `(url, lastmod, now) → boolean` | Reliable lastmod/URL date within `SITEMAP_CURRENT_WINDOW_MS`; missing/implausible dates count as current (never discarded) |

Types: `SitemapEntry` (`{ url; lastmod? }`), `SitemapDoc` (`{ kind: 'urlset' | 'index'; entries; truncated? }`),
`SitemapStatus` (`'ok' | 'absent' | 'unavailable'`), `SitemapFetchResult` (adds
`notModified`/`unchanged`/validators/`contentHash`/`xml` for incremental retrieval),
`SitemapSourceRecord` (inventory row: state/kind/languages/content/selection +
lastmod scheduling hint), `SitemapScanRecord` (validators + scan history +
`nextScanAt`), `SitemapEntryRecord` (cached entry + `lastEmittedAt` rotation),
`SitemapStore` (`runtime` scrapes selected sources only; `setup` may probe but
never changes a selection; optional `clearEmitted(urls)` releases a deferred article candidate's emission marker), `SitemapProbeRecord` (add-time probe cache),
`SitemapDateEvidence` (`{ urlDated }` — the add-time date-evidence tally).

Internal helpers (not exported): `localName`, `elementChildren`, `nodeText`,
`directChildText`, `parseSitemapXmlWith`, `lastmodMs`, `sortByLastmodDesc`
(dated-first total order — the rank-first shape matters: comparing dates only
when both sides have one is an inconsistent order TimSort may expose),
`plausibleLastmod`, `sectionScope`, `matchSectionEntry`, `collectIndexEntries`,
`filterSitemapEntries`, `errorStatus` (structured HTTP status on a backend
error), `SitemapThrottledError` (the 429 signal: url + host + optional
retryAfterMs), `throttleSignalFrom` (structured 429 → throttle signal),
`hostnameOf`, `SITEMAP_GOOD_KV`, `fetchSitemapXml` (engine-dispatched XML
fetch), `discoverFromSitemapLocation`
(one XML source through the full pipeline), `discoverFromPersistedSitemap` (one persisted URL —
advertised hint or promoted last-good — with the same-origin gate),
`rememberedSitemapUrl` / `rememberGoodSitemap` (the per-section promotion
memory), `sampleIndexChildren` (the add-time both-ends document-order child
sample), `pathHasDate` + `DATE_WITH_DAY_IN_PATH` / `MONTH_ONLY_IN_PATH` / `COMPACT_DATE_IN_PATH` (URL-path date detection with real UTC calendar validation — a bare year or impossible date is never date evidence), `parseProbeDoc` /
`NO_DATE_EVIDENCE` (probe-record parsing and date evidence; cached dry-run XML
is reused without a new fetch).

Regression tests: `test/sitemap-discovery.test.ts` (parsing, absent-vs-broken
classification, filtering/dedupe/ordering/bounds, index + nested index, and
generic-scraper preference/fallback end-to-end with route-table fake backends),
`test/sitemap-providers.test.ts` (source order, firecrawl-selected engines
using the same XML sources with no map call, advertised hints incl.
custom path / index child / off-origin skip / cap / unusable-hint fallthrough,
alternate + WordPress-core locations, early success without needless probes,
exhaustion), `test/sitemap-incremental.test.ts` (selected-sources-only runtime,
newly discovered children recorded unchecked and never fetched, runtime
membership immutability — unsuitable saved auto sources stay checked but stop
emitting, while checked sources are fetched directly even when their index no
longer lists them,
304/content-hash revalidation, no-validator bounded refresh, current/old child
scheduling, changed-lastmod re-due, cached unseen-URL rotation, inventory
language preselection, add-time both-ends child sampling + credible
article-date gate (later shards, undated/wrong-language/unknown candidates),
listing fallback + 429 cooldown),
`test/sitemap-selection-authority.test.ts` (add → scrape → Admin agree on one
durable membership: saved selection is the only crawl set, newly advertised
children are unchecked candidates, explicit operator selection/deselection is
honored, the Admin discover route records new candidates unchecked),
`test/sitemap-add-inventory.test.ts` (add-time inventory + preselection),
`test/sitemap-admin.test.ts` (global language setting, per-feed selection
persistence/clearing, rendered verification state),
`test/sitemap-backoff.test.ts` (429 → bounded probes + persisted
per-host cooldown honoring Retry-After, default cooldown incl. zero/past
Retry-After, index-child throttling, active/expired cooldown, firecrawl
target-vs-provider 429, empty-html target status, empty-list no-fallback
end-to-end, cooldown extension, and the promotion rules incl. per-section
isolation and the video-only guard), `test/firecrawl-backend.test.ts` (the
`/v2/scrape` HTTP boundary incl. empty-HTML metadata status).

---

## 9. `src/extract/profile.ts` — auto-adaptive profiles

| Export | Signature | Notes |
|---|---|---|
| `GENERIC_TEMPLATE` | const `'generic'` | Marker for auto-generated site modules |
| `YOUTUBE_CHANNEL_TEMPLATE` | const `'youtube-channel'` | Marker for explicit YouTube channel sources (generic maintenance skips it) |
| `profileFromSnapshot` | `(opts) → Record<string, unknown>` | Builds a sidecar config from a fetched index page: detects mode, bakes only knobs differing from defaults (so later `defaults.*` changes still govern) |
| `genericModuleSource` | `(site: string) → string` | Source of the thin generic site module |
| `reprofileSite` | `(db, config, site, log) → Promise<DiscoveryMode \| 'skipped' \| null>` | Refetches index, re-detects mode, updates saved `config_json` while preserving other per-feed `extract` overrides; `'skipped'` for an explicit `youtube-channel` source or Google Alerts (`googlenews`); null when nothing changed / no index |

---

## 10. `src/clean.ts` — cleaning, metadata, filters

| Export | Signature | Notes |
|---|---|---|
| `ParsedMetadata` | interface | `{ title?; author?; publishedAt?; explicitPublishedAtCandidates?: string[]; image?; canonical?; ogUrl? }` |
| `CleanResult` | interface | `{ content: string; text: string }` |
| `ExpectedStory` | interface | `{ title?: string; siblings?: string[]; unresolved?: string[] }` — requested/stored story identity plus known sibling headlines and unresolved competing story titles carried from earlier attempts |
| `CleanOpts` | interface | `{ adMarkers?: string[]; boilerplateMarkers?: string[]; expectedStory?: ExpectedStory; log?: JsdomWarningSink }` |
| `JsdomWarningSink` | interface | `{ warn(fields, msg) }` — minimal pino-shaped sink the jsdom warning router needs (tests pass a capturing fake) |
| `openAttributedDom` | `(html, url, sink = logger) → JSDOM` | JSDOM with a virtual console routing recoverable `jsdomError`s — e.g. "Could not parse CSS stylesheet" — to the RSSify logger WITH the page URL and truncated offending-CSS snippet instead of jsdom's bare `console.error`; non-fatal. Every `new JSDOM` in the app builds through here |
| `stripImages` | `(html) → string` | Text-only mode: removes `<picture>` wrappers, `<img>`, `<figcaption>` (caption without picture = noise) and now-empty `<figure>`/`<div>` wrappers (regex; used at serve time for `ignore_images`) |
| `stripPrintBoilerplate` | `(html) → string` | Removes print-header/"An article from" paragraphs, breadcrumbs, footers, nav |
| `stripAdBlocks` | `(html, markers: string[]) → string` | Removes whole blocks (any of div/section/article/…/p/span/a) whose own text (≤600 chars) contains a marker phrase; length guard protects real bodies |
| `cleanHtml` | `(rawHtml, baseUrl, opts?) → CleanResult \| null` | Resolves story identity before extraction: on clearly labeled multi-story pages it scopes to the identified lead and removes unrelated sibling containers (and their headings), while a story conflict (an ambiguous multi-match page, an incomplete identified lead beside an unrelated sibling, a page positively identifying a different story, a canonical/AMP contradiction, or a conflict with `opts.expectedStory` siblings, unresolved claims, or non-independent lower heading) returns null so the caller can try another engine. A retry whose identity is positively established only by corroborated JSON-LD `articleBody` renders exactly that verified body and never falls back to unrelated DOM extraction. Then runs `revealInlineHiddenContent` (neutralizes inline `visibility:hidden` reveal-clamps that would make Readability drop the real body), JSDOM + `@mozilla/readability` → content, `stripPrintBoilerplate` + optional `stripBoilerplateBlocks` + optional `stripAdBlocks`. When the primary result is missing, junk-classified (§10b), or near-empty (< 200 chars), second-chance recoveries run: (1) re-run Readability scoped to the raw page's largest `<article>` element (accepted only if the recovered body is non-junk and fuller than a merely-near-empty primary), then (2) sanitize an article-typed JSON-LD `articleBody` (≥ 200 chars) into plain `<p>` paragraphs (never replaces a picture-item-shaped primary; rejects nodes bound to a different/sibling story). Recovered content passes the same stripper chain. CSS errors are routed per-URL (non-fatal) and windows closed eagerly; long-lived loops use the worker front end `cleanHtmlAsync` (§10c) |
| `inspectStory` | `(rawHtml, baseUrl, expected?) → { title?; siblings: string[]; unresolved?: string[] } \| null` | Extracts story-aware cascade evidence: the identified lead headline and sibling competing headlines on resolution, or conflict evidence (a page primary with its siblings, or the competing unresolved titles) on conflict; null when no story decision applies |
| `storyTitleKey` | `(value) → string` | Normalizes story titles (NFC, whitespace-collapsed, lowercased) for identity comparison |
| `revealInlineHiddenContent` | `(html) → string` | Parsed-DOM pre-pass: drops `visibility:hidden` (optional `!important`) declarations from element `style` attributes (declaration-boundary exact, so sibling `content-visibility`/`backface-visibility` are untouched). Neutralizes SSR "reveal clamp" containers (e.g. The Paypers Nuxt site) so Readability's `_isProbablyVisible` does not drop the real body before scoring; script bodies, comments, and onclick handlers (text nodes in the DOM) can never be corrupted |
| `absolutize` | `(html, baseUrl) → string` | Resolves relative `src/href/srcset` to absolute |
| `blockMarkerHit` | `(text, marker) → boolean` | Marker matcher for the block strippers: phrase markers substring-match, single-token markers match on word boundaries (so `advt` never bites into `adventure`) |
| `stripBoilerplateBlocks` | `(html, markers) → string` | Removes short (< 600 chars, < half the document text) boilerplate blocks matching `defaults.boilerplate_markers` / `extract.boilerplateMarkers` — consent banners, "Preferred Sources" widgets, "Advt" labels, app promos, © footer plates, related-content tails; long article text is never touched |
| `withHeroImage` | `(content, imageUrl, baseUrl) → string` | Restores the source-declared hero (og:image/JSON-LD) as a `<figure>` right after `<body>` when the cleaned article has no in-body image; http(s) URLs only, relative URLs absolutized; fragments get the figure prepended |
| `textFromHtml` | `(html) → string` | Plain-text extraction from cleaned HTML |
| `extractMetadata` | `(rawHtml, url, opts?) → ParsedMetadata` | JSON-LD (prefers Article/NewsArticle/BlogPosting over BreadcrumbList; parsed leniently — raw control characters inside string literals are repaired in one bounded pass instead of discarding the block) → OG/Twitter (incl. `og:article:published_time`) → `<time>` → visible-text date fallback; canonical + og:url. Honors `opts.expectedStory`: returns empty metadata on a story conflict, excludes sibling story containers and headings, OG/Twitter declarations, URLs, and JSON-LD nodes that belong to another story, scopes date fallbacks to the resolved lead, and uses the resolved lead headline as the title. Also records `explicitPublishedAtCandidates` from the primary article JSON-LD `datePublished` string and page-head Open Graph publication tags, rejecting non-date placeholders; ordinary inference otherwise unchanged, except dates from a primary article-typed JSON-LD node that declares a different story (matching fetched URL or effective canonical, with trailing-slash twin equivalence) are skipped |
| `hasConflictingJsonLdStory` | `(rawHtml, identityUrls) → boolean` | Checks only the first article-typed JSON-LD node against the verified identity URLs (exact or trailing-slash twin), reading both `url` and `mainEntityOfPage` (string or `@id`); unused and site-level JSON-LD nodes never trigger a conflict |
| `parseJsonLdLenient` | `(txt) → unknown \| undefined` | Strict `JSON.parse` first; on failure, ONE bounded repair pass escaping raw control characters inside JSON string literals (string-boundary aware; short escapes for `\n\r\t\b\f`, `\uXXXX` otherwise), then re-parse; any other malformation stays discarded (undefined) |

Internal: `first`, `unwrapJsonLd`, `authorFromJsonLd`, `imageFromJsonLd`, story-identity helpers (`resolvePageStoryIdentity`, `resolveStoryDecision`, `collectArticleHeadlines`, `nodeBoundToStory`, `selectMetadataJsonLdNode`), plus the second-chance recovery helpers (`finalizeClean`, `extractFromArticleElement`, `extractFromJsonLdArticleBody`, `finalizeJsonLdBody`, `articleBodyToHtml`, `collectJsonLdNodes`, `isArticleNode`, `repairJsonLdControlChars`).

---

## 10b. `src/quality.ts` — junk-body classification

`looksLikeJunkBody(text, content?, opts?) → { junk: boolean; reason: string | null }` (`opts.ignoreStructureThin` skips the structure-thin check when distinguishing a caption-only picture item)
classifies a cleaned article body as junk when it is really a gate/error/
consent/offer/footer response, not an article. Marker tiers (verified against
the 2026-09 audit fixtures):

- **Gate markers** (unconditional): JS-required notices, YouTube playback
  errors, "page is unavailable", "Reference Error ID".
- **Structure-thin**: < 60 words and no substantial paragraph (nav/ticker
  fragments).
- **Subscription offers**: two distinct offer markers, or one marker in a
  < 150-word body.
- **Consent bodies**: a consent marker whose TAIL dominates (> 40% of a
  < 600-word body).
- **Footer plates**: ©/rights/copyright/disclosure marker in the first 120
  chars of a < 150-word body — plus the PANews SSR disclaimer-plate phrases
  (`not financial or tax advice`, `protected by recaptcha`) that Readability
  can select INSTEAD of a real short brief.

Detection is marker/structure only — source-similarity is deliberately NOT a
signal (aggregators rewrite/translate article text; faithful captures can
legitimately fail containment). The verdict only steers the fetch cascade
(see `persistArticle`); content is never silently dropped.

`looksLikeAccessWall(text)` reuses the gate/subscription-offer/consent rules
without the structure-thin/footer rules; `looksLikeFooterPlate(text)` detects
short footer plates but treats a non-leading `©` as a credit rather than a
whole-body rights notice. Both are used by guarded `reprocess --refetch` to
refuse replacing an existing capture with a wall or footer stub.

---

## 10b-2. `src/skip.ts` — source-URL blacklist + non-article skip patterns

| Export | Notes |
|---|---|
| `DEFAULT_URL_BLACKLIST` | `['youtube.com', 'youtu.be']` — YouTube is excluded from ingestion by default |
| `resolveUrlBlacklist(config, siteCfg)` | Per-site `extract.urlBlacklist` REPLACES `defaults.url_blacklist` (empty array disables) |
| `resolveSkipUrlPatterns(config, siteCfg)` | Per-site `extract.skipUrlPatterns` REPLACES `defaults.skip_url_patterns` |
| `matchesBlacklistEntry(url, entry)` | Host-suffix match (host == entry or subdomain); optional `host/path` prefix narrows to that path |
| `matchUrlBlacklist(url, entries)` | First matching entry or null |
| `matchesSkipPattern(url, pattern)` | Wildcard pattern (`*` = any run) against `<host><pathname>`; bare-host patterns match subdomains too |
| `matchSkipPatterns(url, patterns)` | First matching pattern or null |

Enforcement: `runSiteScrape` filters candidates BEFORE any fetch (logged with
the matched entry/pattern); `persistArticle` re-checks the resolved canonical
URL so redirects/canonical drift into blacklisted hosts are never stored.

---

## 10c. `src/cleanRunner.ts` — worker-bounded cleaning

The synchronous `cleanHtml` runs JSDOM on the caller's thread; jsdom 29 retains
one window per parse (~35–40x the raw document size) even after `window.close()`
+ GC, so calling it in a loop over many articles grows the main-process heap
and a whole-backlog `rssify reprocess` OOM-crashed with a core dump at ~4 GB
(observed on the googlenews reprocess, 2026-09). `cleanHtmlAsync` runs each
clean on a dedicated worker thread that is terminated and respawned once it has
handled a bounded byte/item budget, so retained windows — and any in-worker
crash — die with the worker. Requests are answered in submission order; a wedged
request is dropped by a watchdog that recycles its worker; a worker is never
terminated while requests are still in flight on it. The worker is `ref()`ed only
while in flight, so an idle process can exit. jsdom CSS warnings are posted back
over the message channel and logged through the CALLER's sink, so site context
survives the thread hop. Regression tests: `test/clean-runner.test.ts`.

| Export | Signature | Notes |
|---|---|---|
| `cleanHtmlAsync` | `(rawHtml, baseUrl, opts?) → Promise<CleanResult \| null>` | Same result as synchronous `cleanHtml`, but on a recycled worker; null when extraction fails, the worker crashed (respawned on the next call), or the request watchdog fired. `log` stays on the caller thread |
| `cleanRecycleLimits` | const `{ bytes, items, requestTimeoutMs }` | Per-worker budget: 16 MB of processed HTML (keeps retained windows under ~650 MB), 200 items, 120 s watchdog. Mutable for tests (restore in a `finally`) |
| `cleanRunnerStats` | `() → stats` | Pool counters + current-generation budget (`spawned`/`recycled`/`failed`/`bytesSinceSpawn`/`itemsSinceSpawn`/`workerAlive`) |
| `resetCleanRunnerForTests` | `() → Promise<void>` | Test seam: drops the worker + counters so each test starts isolated |
| `currentCleanWorkerForTests` | `() → Worker \| null` | Test seam: live worker handle for crash-shutdown simulation |

Internal (`cleanRunner.ts`): `spawnWorker` (resets the generation budget),
`scheduleRetirement`/`retireWorker`/`retireIdleWorkers` (recycle only once the
worker's pending set is empty), `dropPending`, `idleIfNoPending`. The worker
side (`src/cleanWorker.ts`) runs `cleanHtml` and posts results/errors plus
`jsdom-warning` bridge messages back to the parent.

---

## 11. Scrape lifecycle (`src/scraper.ts`)

`runSiteScrape(db, config, site, section?)` is the engine. Flow per section:

0. **fetch cascade order**: `resolveArticleEngines(config, siteCfg)` resolves
   per-site `extract.enginePriority` → `defaults.engine_priority` → single
   `defaults.engine` and filters the result with `filterConfiguredEngines`
   (Camofox skipped unless `backends.camofox.base_url` is a valid HTTP(S) URL
   without credentials/query/fragment; Firecrawl skipped unless an API key or
   an explicit non-default endpoint is configured). A malformed/non-empty
   invalid priority, an invalid `defaults.engine` selected because no
   non-empty priority list is ahead of it, or an empty eligible list produces
   a configuration error before any discovery/fetch; there is no
   unconfigured-Firecrawl exception.
   `youtube-channel` sites always use `plain`. Discovery is NOT cascaded
   and NOT priority-driven — listing/index discovery uses the single
   `defaults.engine`; generic sites run sitemap-first discovery over their
   selected sitemap inventory (§8b), falling back to the registered listing
   page when no selected source is usable; setup/store-less contexts probe
   the robots-advertised URLs persisted at add time, else the conventional
   `/sitemap.xml` → `/sitemap_index.xml` → `/wp-sitemap.xml` locations over
   plain HTTP (or via the firecrawl scrape backend when the site's engine is
   firecrawl — the XML sitemap sources never use the cascade), and Google Alerts
   Atom feed discovery is hardcoded plain HTTP.
1. **discover** via the site module → candidates (deduped by normalized URL).
2. **pre-parse skip** (no fetch): listing URLs (paths matching any registered
   section index) and already-known items (sha1 of both slash spellings).
3. **parse phase** with bounded concurrency (`defaults.scrape_concurrency`):
   each non-YouTube candidate's article backends wrap the fetch cascade with a
   shared per-host 429 cooldown (inline wait/retry within a 30 s budget, else
   defer without advancing to the next engine) → fetch-cascade parse
   (`scraper.parse` through the configured engine priority, advancing on fetch
   failure) → `persistArticle` (advances the cascade on a near-empty cleaned
   body). Pre-dispatch blocked emissions are restored after each section's
   workers finish; dispatched deferred emissions are released after the
   section loop so an exhausted sitemap URL cannot consume a later section's
   slot, and a run-scoped guard (applied before discovery candidate caps,
   including sitemap and listing caps) skips only dispatched-exhausted URLs
   in later sections of the same run (§8b).
4. **quality tracking** (via `summarizeParseResults`): `bodyGood` = cleaned text
   ≥ `MIN_QUALITY_BODY` (200); `dateGood` = an eligible candidate date within
   the one-day window (publisher/meta date, explicit metadata/override, or the
   discovery hint), not the `first_seen` fallback written to `published_at`.
   Picture items
   (`looksLikePictureItem`: ≥1 img + text < 500 + substantial-paragraph ratio
   < 0.7 — a photo card, not a text article) are stored normally but excluded
   from the rates. If body/date rate < 0.6 on a generic site,
   auto-`reprofileSite` (cooldown `REPROFILE_COOLDOWN_MS` = 6 h).
5. Summary: status `ok` / `partial` / `error`, run row + site last-scrape
   update. `attempts` = candidates actually dispatched or attempted across all
   sections (excludes candidates blocked before dispatch by an active host
   cooldown), `succeeded` = candidates whose parse succeeded; both are stored on
   the run row for the dashboard's one-line run summary (per-URL errors stay on
   the Activity tab).

### Exported functions

| Export | Signature | Notes |
|---|---|---|
| `buildBackends` | re-export from `src/backends/index.ts` | |
| `DelayBand` | interface | `{ lowerMs; upperMs }` |
| `delayBandMs` | `(siteConfig, globalDefault) → DelayBand` | Per-site `scrape_delay` wins over `defaults.scrape_delay`; ms conversion |
| `requestPacer` | `(band, log, privateUrls?) → (url) → Promise<number>` | Shared pre-request delay; used by `withRateLimit` and plain Add preflight |
| `withRateLimit` | `(backends, band, site, log, privateUrls?) → Backends` | Wraps every fetch with a random sleep + latency/status logging; warns on throttling (403/429/503/529, rate-limit text), except article deferrals (`ArticleDeferredError`), which log at info as deferred or as a run-local exhausted skip (no host-cooldown/429 attribution), and typed local dispatch cooldown refusals (`LocalDispatchCooldownError`), which log at info as skipped. When `privateUrls` contains the request URL (Google Alerts feeds at scrape time), logs and failure text replace it with `[private feed URL]`. Also wraps the add-time dry-run backends (§20) — the same pacing the runtime applies |
| `looksBotGated` | `(html) → boolean` | True when HTML carries a bot-protection marker (`BOT_GATE_MARKERS`: Cloudflare `cf-chl`/`challenge-platform`/etc., DataDome `captcha-delivery`/`datadome`). Only consulted when cleaning fails on the legacy single-engine path — with a cascade the fetch advances to the next engine instead |
| `looksLikePictureItem` | `(content, text) → boolean` | Picture-item gate: ≥1 `<img>` AND text < 500 chars AND paragraphs ≥80 chars / total < 0.7 |
| `summarizeParseResults` | `(results, quality) → { newItems; paywalled; pictures; deferred }` | Aggregates per-candidate `ParseOutcome`s into the quality tallies; duplicates, paywalls, picture items and module-declared deferrals never count |
| `ParseOutcome` | interface | `{ ok; inserted; bodyGood; dateGood; paywalled; picture; deferred?; dispatched? }` — `deferred` marks an `Article.skip` or article-cooldown deferral (nothing stored); `dispatched: false` marks a candidate blocked before dispatch |
| `StoredItemRefresher` | type | The optional module hook `refreshStoredItems(ctx, backends, { db; site; config; log; explicit? }) → { refreshed; checked }`, run after every scrape when the module implements it (`explicit` is set only by `rssify reprocess`); a hook failure is logged, never fails the run |
| `makeContext` | `(db, site, config, section, engine?) → ScraperContext` | The context the app hands a module (exported so CLI paths build the same one); also wires `sitemapBackoff` (the per-host 429 cooldown store, §8b), `sitemapStore` (per-feed sitemap inventory + scan state, §8b), `sitemapLanguages` (`defaults.sitemap_languages`), and a lazy `isKnownUrl` check over stored item URLs |
| `runSiteScrape` | `(db, config, site, section?) → Promise<ScrapeResult \| null>` | One full scrape run; serialized per site via `inflight` |
| `isScrapeInFlight` | `(site) → boolean` | True while a run of this site is in flight in this process; the guard the admin "Scrape now" launch consults for an honest already-running answer (the set itself stays private — `runSiteScrape` re-checks it) |
| `persistArticle` | see below | Exported as a backend-injected test seam; identical to the internal call path |

### `persistArticle`

`(db, config, site, section, cand, article, backends, log, cascade?, usedEngineIndex?, sourceEngine?) → { inserted; bodyGood; dateGood; paywalled?; pictureItem?; blacklisted? }`

`cascade?: FetchCascade` (`{ engines, startIndex, refetch }` from
`src/contract.ts`) enables the quality-triggered fetch cascade: when cleaning
fails or the cleaned text is near-empty OR junk-classified
(`looksLikeJunkBody`: gate/error/consent/offer/footer bodies, below
`MIN_QUALITY_BODY` and NOT a picture item — a photo card is legitimate
content), the next engine in `cascade.engines` is re-fetched via `refetch`
and the attempt repeats; a weak body on the final attempt is stored (flagged
weak) when the list is exhausted, and the winning attempt feeds
title/date/metadata downstream. Story identity is carried across attempts
(`expectedStory`: candidate title plus `inspectStory` lead/sibling/unresolved
competing-story evidence); clean/metadata rejections due to a conflicting or
sibling story prevent that attempt from being stored, so exhausting the cascade
on a rejection throws instead of publishing a mismatched body. A verified
structured-only retry body is stored together with its owned headline, and
sibling titles are filtered from the final title. Page dates are taken from the first eligible candidate (≤ `first_seen + 1 day`)
among the Atom `publishedAtOverride`, the winning attempt's date (module explicit,
or for `publishedAtDerived` recomputed from the winning scoped metadata with
`choosePublishedDate`), explicit metadata candidates, ordinary metadata and the
discovery hint; when finite candidates exist but none is eligible it stores
`first_seen`, otherwise `NULL`.
Without a cascade the junk gate does not advance; the legacy bot-gate
Firecrawl fallback still runs inside step 2, fetching raw HTML through the
same Readability pipeline (preserving a module's explicit date override and
re-deriving a generic-parsed date).

1. Normalizes URL/title; reads site config for `ad_markers` + `boilerplateMarkers`.
2. Cleans: pre-cleaned module path (`article.cleaned`) → `absolutizeBody` + `stripBoilerplateBlocks`
   + `stripAdBlocks` + `textFromHtml`; raw path (Firecrawl/camofox/plain) → `cleanHtmlAsync(raw, url, { adMarkers,
   boilerplateMarkers, expectedStory, log })` (worker-threaded, §10c; jsdom CSS
   warnings attributed to the URL), with `inspectStory` updating expected
   lead/sibling/unresolved evidence for later attempts. Near-empty, junk-classified, or
   story-rejected cleaned bodies advance the cascade (step 2 repeats through
   `refetch`).
3. **Paywall filter** (before any insert): if `extract.paywall_markers` non-empty
   and the cleaned plain text contains any marker → returns
   `{ inserted: 0, paywalled: true }` (never stored, not counted as failure).
4. Field precedence: the cleaned story's owned headline > module explicit >
   `extractMetadata` > hint > `Untitled`; known sibling titles are excluded
   from each candidate title. The stored date
   is the first eligible candidate (≤ `first_seen + 1 day`) among the Atom
   `publishedAtOverride`, the winning attempt's date (module explicit, or
   recomputed from the winning scoped metadata when `publishedAtDerived`),
   explicit metadata candidates, ordinary metadata and the discovery hint; when
   finite candidates exist but none is eligible it stores `first_seen`, otherwise
   `NULL`.
5. Canonical URL (same-origin only, fallback `og:url` → fetched URL) → sha1 hash;
   re-checks dedup (slash-insensitive) → `addItemSection` if known.
6. Writes `data/<site>/<hash>.html` (+ `.raw.html` when `storeRaw`,
   + `.meta.json` when author/image/metadata present).
7. **og:image hero recovery**: when the cleaned article has no in-body image
   but the source declares og:image/JSON-LD image, `withHeroImage` injects a
   hero figure (http(s) URLs only) right after `<body>`.
8. **Blacklist/pattern re-check** on the resolved canonical URL: a match
   returns `{ inserted: 0, blacklisted: true }` — never stored, not a failure.
9. `insertItem` (UNIQUE race → duplicate, not failure) + `addItemSection`.

### Other internals

`loadScraper`, `makeContext`, `parseIso`, `randomMs`, `sleep`, `isThrottle`,
`extractStatus`, `absolutizeBody`, `firecrawlMetadata`, `otherMeta`,
`sha1SlashInsensitive`, `sha1BothSlashSpellings`, `mapLimit`, `inflight`,
`MIN_QUALITY_BODY`, `PICTURE_ITEM_MAX_TEXT`, `PICTURE_ITEM_MIN_PARA`,
`PICTURE_ITEM_MAX_RATIO`, `REPROFILE_COOLDOWN_MS`, `ScrapeResult`,
`BOT_GATE_MARKERS`.

---

## 12. Database schema (`src/db.ts`)

Tables (all created idempotently by `openDb`):

| Table | Columns | Notes |
|---|---|---|
| `sites` | `site PK, url, title, description, schedule, config_json, module_path, private, created_at, last_scrape_at, last_scrape_status, last_error` | `config_json` = all per-site knobs |
| `sections` | `site FK→sites, section, index_url, title, description, created_at` | PK `(site, section)`; cascade delete |
| `items` | `site FK→sites, hash, url, title, published_at, published_at_explicit, first_seen, content_path, content_hash, raw_path` | PK `(site, hash)`; index on `(site, first_seen DESC)`; `published_at_explicit` records a source/module date authority (legacy migrated rows default 0) |
| `item_sections` | `site, section, hash` | PK `(site, section, hash)`; FKs → items + sections, cascade |
| `scrape_runs` | `id PK AUTOINCREMENT, site, started_at, finished_at, status, discovered, new_items, error, log_excerpt, quality_json, attempts, succeeded` | quality_json, attempts and succeeded added by migrations |
| `scratch_kv` | `site, key, value` | PK `(site, key)`; per-site module persistence |
| `sitemap_backoff` | `host PK, not_before` | Per-host 429 cooldown: sitemap discovery uses the bare `host`, article fetches use `article:<host>`; `not_before` = epoch-ms expiry. Discovery skips sitemap probes (and the listing fallback) while its cooldown is active; article fetches respect the article cooldown across runs |
| `sitemap_sources` | `site,url PK; origin, parent_url, state, kind, languages(JSON), content, selected, selection_source, entry_count, sample_count, last_verified_at, lastmod, note, first_seen_at, last_seen_at` | Per-feed sitemap inventory: verification state + saved per-feed selection (`selected` is the only runtime approval; user selections are sticky) |

### Exported functions

| Function | Signature | Notes |
|---|---|---|
| `Db` | type | `better-sqlite3` Database |
| `openDb` | `(config) → Db` | Creates file, WAL, foreign keys, schema, idempotent migrations |
| `parseSiteConfig` | `(row) → Record<string, unknown>` | Safe JSON parse of `config_json` |
| `sanitizeSiteConfig` | `(json) → string` | Strips a legacy top-level `engine` key; called by every write |
| `insertSite` | `(db, s)` | Sanitizes config_json |
| `getSite` / `listSites` | `(db, site)` / `(db)` | |
| `deleteSite` | `(db, site)` | Cascades sections/items/runs |
| `updateSiteLastScrape` | `(db, site, at, status, error)` | |
| `updateSiteConfig` | `(db, site, configJson)` | Sanitizes; used by CLI knobs |
| `updateSiteTitle` | `(db, site, title)` | |
| `countItems` | `(db, site) → number` | |
| `getSectionTitle` | `(db, site, section) → string?` | |
| `insertSection` / `getSection` / `listSections` / `deleteSection` | | Section CRUD |
| `deleteOrphanItems` | `(db, site)` | Deletes items no longer in any section |
| `getItem` | `(db, site, hash) → ItemRow?` | |
| `deleteItem` | `(db, site, hash) → number` | Deletes one exact item; `item_sections` rows cascade |
| `updateItemPublishedAtByHash` | `(db, site, hash, publishedAt) → number` | Update `published_at` only for non-explicit (`published_at_explicit=0`) rows and when it stays within the one-day tolerance of `first_seen` |
| `itemSectionHashes` | `(db, site, section) → Set<string>` | |
| `itemBelongsToSite` | `(db, site, hash) → boolean` | |
| `insertItem` / `addItemSection` | | Item + membership (INSERT OR IGNORE) |
| `recentItems` | `(db, site, section \| null, limit, offset=0) → ItemRow[]` | Sorted: undated sink, then `COALESCE(published_at, first_seen) DESC`; supports offset pagination |
| `insertRun` | `(db, site, startedAt) → id` | |
| `finishRun` | `(db, id, finishedAt, status, opts)` | opts: discovered/newItems/error/excerpt/quality/attempts/succeeded |
| `runsForSite` | `(db, site, limit=50) → RunRow[]` | |
| `kvGet` / `kvSet` / `kvDel` | | scratch_kv upsert/read/delete |
| `sitemapBackoffGet` / `sitemapBackoffSet` | `(db, host) → number` / `(db, host, notBefore)` | sitemap_backoff read / upsert (extends only — never shortens an existing cooldown) |
| `sitemapBackoffStore` | `(db) → SitemapBackoffStore` | The app-wired async store `makeContext` attaches to `ScraperContext` |
| `articleCooldownStore` | `(db) → SitemapBackoffStore & { notBeforeSync(host) }` | Article per-host 429 cooldown store over the same table under the `article:<host>` key namespace; adds synchronous read for dispatch gates |
| `listSitemapSources` / `upsertSitemapSources` / `updateSitemapSourceSelections` / `replaceSitemapSources` | sitemap_sources CRUD | Upsert preserves an existing row's saved selection/first-seen; bounded to `SITEMAP_MAX_SOURCES` unselected auto rows while keeping all selected and explicit user rows; `updateSitemapSourceSelections` updates selected/selection_source in place for operator deltas; `replace` prunes orphaned scan/entry cache rows |
| `sitemapStore` | `(db, site, mode?) → SitemapStore` | App-wired `SitemapStore` over `sitemap_sources` + per-site scratch_kv scan/entry caches (keys hashed); `clearEmitted(urls)` subtracts the emission-retry window from every matching cached entry |

Row interfaces: `SiteRow`, `SectionRow`, `ItemRow`, `RunRow`, `ScrapeQuality`.

---

## 13. Global config (`config.yaml` + `.env`)

Loaded by `src/config.ts`; `DEFAULT_CONFIG` deep-merged with on-disk YAML,
then `${VAR}` env expansion. Secrets (`*api_key*`) live in `.env`
(`FIRECRAWL_API_KEY`, `CAMOFOX_ACCESS_KEY`, `ADMIN_PASSWORD`) — i.e. every
`*api_key*`/`*KEY*` path plus `admin.password`. Process `ADMIN_PASSWORD`
takes precedence over `.env` (even when empty), and `configSet` refuses to
write `admin.password` while it is defined.

### `src/config.ts` exports

| Export | Signature | Notes |
|---|---|---|
| `CONFIG_PATH`, `ENV_PATH` | consts | Default `config.yaml`, `.env` paths at project root |
| `AppConfig` + sub-interfaces | interfaces | `server`, `backends.{camofox,firecrawl,plain,llm}`, `defaults`, `storage` |
| `ConfigPaths` | interface | Optional `configPath` / `envPath` overrides accepted by the loaders and settings writers |
| `DEFAULT_CONFIG` | const | See below |
| `loadEnvFile` | `() → Record<string, string>` | Minimal `.env` parser |
| `resolveServeBind` | `(server, flags) → { host, port }` | Startup-only bind precedence, each setting independently: `--host`/`--port`, process `RSSIFY_HOST`/`RSSIFY_PORT`, `.env` variables, `server.*`, defaults. Validates only environment/.env overrides (hostname/IP, integer port 1–65535); legacy flag/YAML/`--port 0` semantics preserved and the loaded config is not mutated |
| `loadConfig` | `(paths?) → AppConfig` | deep-merge defaults + disk + env expansion; explicit paths or `RSSIFY_CONFIG_PATH`/`RSSIFY_ENV_PATH` overrides. An explicit null on-disk `defaults.engine_priority`, `defaults.engine` or `backends.firecrawl.base_url` is preserved instead of being replaced by the merge default. When `defaults.engine` is omitted and Firecrawl is unconfigured, the effective engine becomes `plain`; an explicit on-disk engine (including null) is preserved |
| `ensureConfig` | `(paths?)` | Writes default `config.yaml` + `.env` if missing (honors the same path overrides); generated configs explicitly select `defaults.engine: plain` |
| `configGet` | `(dotted path) → unknown` | |
| `configSet` | `(path, value) → string \| null` | Secrets → `.env` (including `admin.password` → `ADMIN_PASSWORD`, unless defined in the process environment); otherwise YAML write; returns env key name when secret |
| `resolveConfigPaths` | `(paths) → Required<ConfigPaths>` | Resolves explicit paths or `RSSIFY_CONFIG_PATH` / `RSSIFY_ENV_PATH` overrides |
| `configWriteValue` | `(dotted path, value, paths?)` | Typed/list-aware YAML writer for the admin settings backend; writes values verbatim and refuses secret paths (`api_key`, `access_key`, `*KEY*`, `admin.password`) |
| `setEnvVar` | `(name, value, paths?)` | Sets one variable in `.env` (created if missing), keeping the others; refuses `ADMIN_PASSWORD` while the process environment defines it; used by `configSet` secrets and the admin LLM endpoint keys (`LLM_<NAME>_API_KEY`) |
| `camofoxBaseUrl` / `camofoxConfigured` | `(value) → string \| null` / `(cfg) → boolean` | Canonical base URL (HTTP(S), optional path prefix; rejects credentials, query and fragment) reused by Admin validation, eligibility and dispatch; Camofox is configured only when it returns a URL |
| `hasFirecrawlApiKey` | `(cfg) → boolean` | True with a non-empty `api_key` |
| `firecrawlEndpoint` | `(cfg) → string \| null` | Usable `/v2/scrape` endpoint derived from `base_url`: HTTP(S), no embedded credentials/query/hash, trailing slashes trimmed before appending `/v2/scrape`; null otherwise |
| `firecrawlConfigured` | `(cfg) → boolean` | True with a non-empty `api_key` and a usable `firecrawlEndpoint`, or a usable endpoint whose origin is not `https://api.firecrawl.dev` (keyless self-hosted/explicit endpoint) |
| `resolveSitemapLanguages` | `(config) → string[]` | Effective `defaults.sitemap_languages` (defensively normalized; missing/malformed falls back to `['en', 'de']`) |

### `defaults` keys (with per-site override)

| Key | Default | Per-site override |
|---|---|---|
| `schedule` | `0 */6 * * *` | per-site `sites.schedule` |
| `engine` | `firecrawl` in `DEFAULT_CONFIG` (overridden to `plain` by `loadConfig` when omitted on disk and Firecrawl is unconfigured); `plain` in `ensureConfig`-generated configs and `config.example.yaml` | none (global); single-engine fallback when `engine_priority` is empty; an invalid value is a configuration error only when that fallback is selected |
| `engine_priority` | `['plain','camofox','firecrawl']` (code + `config.example.yaml`) | fetch-cascade order for article pages (`src/engines.ts`); unconfigured Camofox and unconfigured Firecrawl are filtered out; per-site `config_json.extract.enginePriority` replaces the whole list. Empty list → exact legacy single-`engine` behavior. A non-empty list with no recognized engine (or a non-array) is a configuration error, as is an eligible-list-empty result before dispatch |
| `website_item_limit` | 10 | HTML index per-feed article count (the index is always a fixed overview); the dedicated `GET /feed/<site>/articles` page falls back to it when `limit` is missing/invalid (hard cap 1000) |
| `feed_item_limit` | 10 | RSS output; `serve --limit` / `--all` |
| `scrape_concurrency` | 2 | none |
| `scrape_delay` | `{ lower_sec: 2, upper_sec: 5 }` | `config_json.scrape_delay` |
| `discover_max` | 100 | `config_json.extract.max` |
| `sitemap_languages` | `['en', 'de']` | Global Admin setting: languages used when auto-selecting NEW verified, dated article sitemap sources at add time; saved per-feed selections are never rewritten |
| `follow` | true | `config_json.extract.follow` |
| `follow_depth` | 3 | `config_json.extract.followDepth` |
| `follow_until_404` | false | `config_json.extract.followUntil404` |
| `wait_ms` | 0 | `config_json.extract.waitMs` |
| `ignore_images` | false | `config_json.ignore_images` |
| `schedule_jitter_seconds` | 1800 | none |
| `store_raw` | true | `config_json.extract.storeRaw` |
| `url_blacklist` | `['youtube.com','youtu.be']` | `config_json.extract.urlBlacklist` REPLACES the list (empty array disables) |
| `skip_url_patterns` | `[]` | `config_json.extract.skipUrlPatterns` REPLACES the list |
| `boilerplate_markers` | audit-derived list (see `config.example.yaml`) | `config_json.extract.boilerplateMarkers` REPLACES the list |
| `llm.priority` | `['vllm','openrouter']` | ORDER of `backends.llm` names for youtube summarization failover; per-feed `config_json.llm.priority` REPLACES it (unknown names dropped) |
| `llm.language` | `auto` | Summary language; `auto` = the video's spoken/default audio language when known, else the transcript track's language. Per-feed `config_json.llm.language` overrides |
| `llm.request_timeout_ms` | `120000` | Default per-endpoint request timeout (endpoint's own `request_timeout_ms` wins) |

`backends.llm`: named OpenAI-compatible endpoints `{ name, base_url, model, api_key?, request_timeout_ms? }`;
used only by the `youtube-channel` source type (see [§18b](#18b-srcllmts--llm-endpoints--chat)).
The OpenRouter key lives in `.env` (`OPENROUTER_API_KEY`), never in `config.yaml`.

`storage`: `data_dir: ./data`, `db_path: ./data/state.sqlite`,
`keep_content_forever: true` (declared but unused — no automatic cleanup runs yet).

---

## 14. `src/server.ts` — HTTP app

| Export | Signature | Notes |
|---|---|---|
| `createApp` | `(db, config, opts?: { feedLimit?: number; admin?: { paths: ConfigPaths } }) → Hono` | Public catch-all routes plus, when `opts.admin` is set, the admin dashboard mounted UNDER `/admin` (sub-app plus `/admin` and `/admin/` main-app routes) before the catch-all; `adminRouteCollision` disables the dashboard (with a warning) when a public feed/section already owns `/admin` or `/public/admin`. `feedLimit 0` = every stored RSS article; HTML index uses `defaults.website_item_limit` independently |
| `ARTICLE_IMAGE_CSS` | constant | Reader constraint for article images (`article img { max-width:100% !important; height:auto !important }`), part of `ARTICLE_PAGE_CSS` — the shared article-page style source |
| `neutralizeImgInlineSizing` | `(html) → string` | Strips sizing declarations — `width`/`height` and the logical `inline-size`/`block-size`, each with `min-`/`max-` variants — from `<img>` inline `style` attributes (quote- and paren-aware, `!important` or not), preserving unrelated declarations verbatim — inline `!important` sizing would otherwise outrank the reader CSS |
| `storedBodyHtml` | `(doc) → string` | Extracts the verbatim `<body>` inner HTML of a stored cleaned document (the clean pipeline's full-document serialization); fragment-shaped stored files are returned verbatim |

Internal: `resolvePath`, `readContent`, `esc`/`fmt` (shared HTML escape + date
format), `ignoreImagesFor` (per-site `ignore_images` → else global; applied at
serve time),
`siteItemHref` (ONLY internal item-link builder: percent-encodes the site
segment so a literal `%` in a site name survives browser URL parsing and the
route's `decodeURIComponent` — the single rule shared by the breadcrumb and
every article-row link),
`articleItemHtml` (shared article-list row for `/` and `/feed/<site>/articles`:
`Title · cleaned · original` — title ALWAYS opens the cleaned
article view (`/<site>/item/<hash>`), never the external URL or
plain text; `original` opens the
canonical external scraped-source URL and is omitted when none exists), `siteFeedHtml`,
`siteStatus`, `stripExt`, `serveRss`, `rootPageHtml` (fixed concise overview;
"Show more articles" links to the dedicated page),
`feedArticlesPageHtml` (dedicated `/feed/<site>/articles` page: identifies the
feed, back link to the index, bounded progressive `limit`/`offset` paging),
`breadcrumbHtml` (article-view breadcrumb: `← site · cleaned` — the site name
opens the HTML article history at
`/feed/<site>/articles`, never the RSS XML endpoint; every href percent-encodes
the site segment via the same `siteItemHref` rule) and
`articlePageHtml` (the article page shell — one CSS source,
`ARTICLE_PAGE_CSS`).
Exported limit helpers: `normalizeWebsiteItemLimit` safely falls back and caps
website article limits at 1000; `DEFAULT_WEBSITE_ITEM_LIMIT` and
`MAX_WEBSITE_ITEM_LIMIT` expose those bounds.

---

## 15. `src/rss.ts` — RSS builder

| Export | Signature | Notes |
|---|---|---|
| `FeedItem` | interface | `{ title; link; guid; pubDate; description; contentHtml; author? }` |
| `FeedMeta` | interface | `{ title; description; link; feedUrl; ttlMinutes; lastBuildDate; items }` |
| `buildRss` | `(meta) → string` | RSS 2.0 with `<content:encoded>` full content + `<dc:creator>` |
| `ttlFromSchedule` | `(schedule) → number` | `*/N * * * *` → N minutes, else 15 |

Internal: `esc`, `cdata` (safe `]]>` splitting).

---

## 16. `src/scheduler.ts` + `src/cron.ts` — scheduling

`Scheduler` class (started by `rssify serve`):

| Member | Signature | Notes |
|---|---|---|
| `constructor` | `(db, config)` | |
| `start` | `()` | Schedules one staggered timer per registered site |
| `scheduleSite` | `(site: SiteRow)` | Validates cron (fallback to default), computes next run + random jitter, re-arms after each tick |
| `unschedule` | `(site)` | Clear one timer |
| `stop` | `()` | Clear all timers |

`src/cron.ts`:

| Export | Signature | Notes |
|---|---|---|
| `validateCron` | `(expr) → boolean` | node-cron 5-field validation |
| `nextCronRun` | `(expr, afterMs) → number` | Next epoch ms; supports wildcard/step/range/list; Vixie dom+dow OR semantics; 5-year horizon then hourly fallback |

---

## 17. `src/backends/` — fetch adapters

`src/backends/index.ts`:

| Export | Signature | Notes |
|---|---|---|
| `buildBackends` | `(config, logger?) → Backends` | Wires camofox/firecrawl/plain from config; the optional logger is the Firecrawl backend's `{ info, onRetry?, onRetryFailure? }` observer (Admin adds observe the keyless-429 retry and a failed retry attempt as redacted provider events) |
| `EngineName` | type `'camofox' \| 'firecrawl' \| 'plain'` | |
| `engineName` | `(config) → EngineName` | |

| Class | Key methods | Notes |
|---|---|---|
| `CamofoxBackend` (`camofox.ts`) | `fetch(url, opts?: CamofoxFetchOpts) → html`; `fetchWithStatus(url, opts?) → { html, status \| null }`; `fetchDocument(url, opts?) → { html, status \| null, finalUrl \| null }`; internals `base`, `authHeaders`, `request`, `fetchOnce` | Stealth Firefox REST API: POST `/tabs` → POST `/tabs/:id/evaluate` (`document.documentElement.outerHTML`; status via `performance.getEntriesByType('navigation')[0].responseStatus`) → DELETE tab. `fetchDocument` reports `finalUrl` only when the navigation entry URL and `location.href` are the same document (fragment ignored), else `null`. Throws when `backends.camofox.base_url` is not a valid HTTP(S) URL. One retry on 5xx. Provider errors include bounded diagnostic fields. For article calls (`dispatchGate` set), a target 429 becomes a structured error with `status: 429` (and `cooldownPublished` when the throttle callback persisted a cooldown); non-article calls keep their existing response behavior. |
| `FirecrawlBackend` (`firecrawl.ts`) | `scrape(url, opts?) → { html, metadata }` | Shared `postJson` resolves the target via `firecrawlEndpoint` (appends `/v2/scrape`, rejects an unusable base URL before fetch) and sends the auth header only with a non-empty API key, timeout, dispatch gate, one Retry-After retry on provider 429 (defaults to `html` with `onlyMainContent: true`; `rawHtml: true` forces `formats: ['rawHtml']` and `onlyMainContent: false`; dispatch options never enter the body). A still-429 response throws a transport error (`firecrawl /v2/scrape -> 429: <body>`) with no target status — provider-level throttling, not a target-site sitemap throttle (§8b). An empty HTML body preserves `metadata.statusCode` as a structured `status` on the thrown error (target 404/410/429 classification); for article calls (`dispatchGate` set) a non-empty HTML response with `metadata.statusCode === 429` also throws a structured `status: 429`. Raw responses reject known non-2xx target statuses even when HTML is present; blank raw HTML on a 2xx target has no target status. Provider failures include bounded diagnostics; optional retry callbacks report provider retry progress. Cloud or self-hosted |
| `PlainBackend` (`plain.ts`) | `fetch(url, {headers?}) → html`; `fetchDocument(url, {headers?}) → { html, status, finalUrl \| null }`; `fetchConditional(url, {etag?, lastModified?}) → { status, body, etag?, lastModified? }` (304 resolves, never throws); `DEFAULT_PLAIN_USER_AGENT` const | Plain `fetch` with browser-like headers, redirect follow, timeout. The built-in UA is shared with the add-time robots gate ([§20b](#20b-srcrobotsts--add-time-robotstxt-gate)) so the politeness check evaluates the identity the crawler actually sends. A 429 error carries `status` + `retryAfterMs` (used by both sitemap backoff and article retry) and cancels the unused body. Failures include bounded provider/status/reason diagnostics. Conditional fetching is the incremental-sitemap revalidation seam (§8b); backends without it force bounded refresh scheduling instead of a silent backend switch. |

`src/backends/retry-after.ts`: `parseRetryAfterMs(header) → number | null` —
`Retry-After` parsing (delta-seconds or validated HTTP-date: IMF-fixdate,
RFC 850, asctime with UTC weekday/calendar checks) used by sitemap backoff and
article retry to surface target 429 delays.

`src/backends/article-retry.ts`:

| Export | Signature | Notes |
|---|---|---|
| `ARTICLE_RETRY_DEFAULT_MS` / `ARTICLE_RETRY_MAX_WAIT_MS` | const `5000` / `30000` | Default host cooldown without Retry-After / per-candidate inline wait budget |
| `ArticleDeferredError` | class | Carries `retryAfterMs`, optional `engine`, `dispatched`, `reason` (`'cooldown' \| 'throttle' \| 'exhausted'`), optional `storageError`; `isArticleDeferredError(err)` type guard |
| `createArticleWaitBudget` | `() → ArticleWaitBudget` | Shared per-candidate wait budget `{ cutoff?; dispatched? }` |
| `awaitHostCooldown` | `(url, cooldown, budget) → Promise<void>` | Wait for the `article:<host>` cooldown while it fits the budget, else throw `ArticleDeferredError` (reason `cooldown`) |
| `withArticleCooldown` | `(backends, { url, cooldown, budget, onDispatch?, isExhaustedUrl? }) → Backends` | Attaches the dispatch gate / throttle callback only to requests whose normalized destination matches the candidate URL; the gate rejects a run-exhausted URL (reason `exhausted`, undispatched when no request was sent yet), rechecks exhaustion after waiting out a cooldown immediately before recording dispatch and invoking `onDispatch?.()`, then enforces the cooldown before `start()` |
| `withArticleRetry` | `(backends, { url, cooldown, budget }) → Backends` | Wraps plain/camofox/firecrawl article calls matching the candidate: on structured `status: 429` persists the host cooldown from `retryAfterMs` or the 5 s default, waits and retries once inline when it fits the 30 s budget, otherwise (including a second 429) throws `ArticleDeferredError` (never silently advances to another engine) |
| `articleBackendsForCandidate` | `(backends, { url, cooldown, onDispatch?, isExhaustedUrl? }, pace) → Backends` | Composes pacing + cooldown + retry for one article candidate, forwarding the run-local exhausted predicate to the dispatch gate |

`src/backends/diagnostics.ts`: shared adapter diagnostic vocabulary —
`attachFailureDiagnostic`/`transportFailureReason`/`bodyReadFailureReason`
attach bounded `provider`/`reason`/`apiStatus` fields (never raw error text) to
adapter failures, and `projectFailureFields` is the allowlist projecting only
known providers, HTTP statuses (100–599), and known reason strings for
telemetry.

---

## 18. `src/util.ts` — pure helpers (importable by site modules)

| Export | Signature | Notes |
|---|---|---|
| `sha1` | `(s) → string` | Hex sha1 |
| `normalizeUrl` | `(raw) → string` | Lowercases scheme+host, drops fragments + tracking params (utm_*, fbclid, gclid, ref…), collapses duplicate slashes |
| `resolveHref` | `(href, baseUrl) → string` | Trims surrounding whitespace, prefixes scheme-less lowercase `www.` + dotted hostname links (optional port) with `https://`, then resolves against the base via `new URL`; other forms use normal URL resolution. Shared by discovery anchors/JSON/follow links and canonical/og:url metadata; callers retain origin checks |
| `slugify` | `(s) → string` | URL-safe identifier |
| `isValidIdentifier` | `(id, max=40) → boolean` | `[a-z0-9-]`, non-empty, ≤ max |
| `nowMs` | `() → number` | `Date.now()` |
| `PUBLISHED_DATE_TOLERANCE_MS` | const `24h` | Maximum allowed publication-date lead over `first_seen`/discovery |
| `isEligiblePublishedDate` | `(timestamp, referenceMs) → timestamp is number` | True when `timestamp` is finite and `<= referenceMs + PUBLISHED_DATE_TOLERANCE_MS` |
| `rfc822` | `(epochMs) → string` | RSS-required RFC-822 GMT |

---

## 18b. `src/llm.ts` — LLM endpoints + chat

The OpenAI-compatible LLM layer used only by the `youtube-channel` source type.
Pure and injectable: `llmChat` takes an optional `fetch` (`LlmFetch`), so tests
never touch the network.

| Export | Signature | Notes |
|---|---|---|
| `LlmEndpointConfig` | interface | `{ name; base_url; model; api_key?; request_timeout_ms? }` |
| `LlmResponse` | interface | `{ status; ok; text() }` |
| `LlmFetch` | type | `(url, init) → Promise<LlmResponse>` |
| `defaultLlmFetch` | const | `globalThis.fetch`-backed default with an `AbortSignal.timeout` covering headers and the response body |
| `resolveLlmEndpoints` | `(config, siteConfig?) → { endpoints: LlmEndpointConfig[]; language: string }` | Resolves `backends.llm` in `defaults.llm.priority` order; per-feed `config_json.llm.priority`/`llm.language` override; malformed/duplicate names dropped, and a default list that names unconfigured endpoints (or a per-feed list matching nothing) falls back to config order so endpoints are never silently disabled; fills each endpoint's `request_timeout_ms` from the default |
| `llmChat` | `(endpoint, { system, user, fetch? }) → Promise<string>` | POST `{base_url}/chat/completions` (adds `/chat/completions` only when absent); Bearer `api_key`; throws on transport error, non-2xx, non-JSON, or empty content so the caller advances to the next endpoint |

---

## 18c. `src/youtube.ts` + `sites/youtube-channel.ts` — YouTube channels

`src/youtube.ts` is plain-HTTP (no YouTube Data API key): the channel's
native Atom feed is the polled source, and transcripts come from the keyless
timedtext flow (watch page → `ytInitialPlayerResponse` → caption tracks →
`baseUrl` + `&fmt=json3`). Some signed timedtext URLs are GATED: they carry
the `exp=xpe` experiment flag and answer a plain request with HTTP 200 and an
empty body — a real browser's request additionally carries a client-computed
`pot` token (BotGuard WebPO attestation, content-bound to the video id; minted
without a browser by `src/youtube-pot.ts` via `bgutils-js`) plus a static web
client fingerprint query. `fetchTranscript` detects the empty (gated)
response and retries the SAME signed URL with the minted pot. `fetchTranscript`
returns only `{ text, language } | null`; the site module uses
`fetchTranscriptResult`, which also reports WHY there is none: a playable video
without caption tracks is `unavailable` → the description fallback, while a
not-yet-playable/processing video, an empty (possibly gated) payload or an
unreadable page is `pending` → deferred, never published description-only. So a
BotGuard outage can never break ingestion — at worst the video waits.

| Export | Signature | Notes |
|---|---|---|
| `extractChannelId` | `(url, html?) → string \| null` | `UC…` from a `/channel/UC…` URL; else from a fetched YouTube page's canonical link / `channelId` / `externalId` JSON fields |
| `extractChannelHandle` | `(html) → string \| null` | `@handle` from `canonicalBaseUrl` in page JSON |
| `extractVideoId` | `(url) → string \| null` | 11-char id from `watch?v=`, `/shorts/`, `/embed/`, `/live/` on a `youtube.com` host |
| `ChannelFeedVideo` | interface | `{ videoId; title; url; published; description; thumbnail; channelName }` |
| `ChannelFeed` | interface | `{ feedTitle; authorName; videos: ChannelFeedVideo[] }` (feed order, newest first) |
| `parseChannelFeed` | `(xml) → ChannelFeed` | XML-tolerant (works without the `yt:` namespace); `media:description`/`media:thumbnail` |
| `extractYtInitialJson` | `(html, name) → string \| null` | Balanced-brace scanner (survives braces/escapes inside string values) |
| `videoDescriptionFromPlayerJson` | `(jsonText) → string` | The video's `videoDetails.shortDescription` (empty when absent/unparseable) |
| `fetchVideoDescription` | `(videoId, get) → Promise<string>` | Fetches only the watch page's own description for the premature-item refresh completeness check; `''` when the page is unreadable |
| `fetchTranscriptResult` | `(videoId, get, deps?) → Promise<TranscriptResult>` | `fetchTranscript` plus the reason it ended: `ok`, `pending` (not yet playable, an airing/scheduled/finished broadcast without complete captions, still processing, an announced track serving an empty payload, an unreadable page or a caption-endpoint failure — transient) or `unavailable` (an ordinary playable video with no caption tracks — permanent). Never throws |
| `TranscriptResult` / `TranscriptStatus` | interface / type | `{ status; text; language; indefinite? }` with status `'ok' \| 'pending' \| 'unavailable'`; `indefinite` marks a scheduled/airing broadcast that waits without exhausting the deferral budget |
| `fetchTranscript` | `(videoId, get, deps?) → Promise<{ text; language } \| null>` | Never throws (returns `null`); uses the best available transcript text, preferring a track in the video's default audio language; `language` is that spoken/default language when known, else the chosen track's code; returns the FULL transcript. `deps.mintPotToken` (optional) is called only when the plain timedtext response is empty (the gated `exp=xpe` endpoint) to mint the BotGuard WebPO `pot` token; the retry reuses the same signed URL + the fingerprint query + `&pot=…&potc=1` (cookies not required) |
| `FetchTranscriptDeps` | interface | `{ mintPotToken?: (videoId) → Promise<string \| null> }` — optional; the site module passes the real `mintWebPoToken` |
| `joinJson3Events` | `(payload) → string` | Joins `timedtext` json3 segment `utf8` text; `''` for empty / non-JSON / segment-less payloads (the gated-response shape) |
| `TRANSCRIPT_CHUNK_CHARS` | const `24000` | Max transcript characters per summarization request |
| `MAX_TRANSCRIPT_CHUNKS` | const `32` | Hard chunk bound; exceeding it is a failure (description fallback, never a prefix summary) |
| `chunkTranscript` | `(text, maxChars?) → string[]` | Consecutive chunks at sentence/word boundaries; concatenate back to the full transcript |
| `summarizePrompt` | `(transcript, language) → { system; user }` | Single-request full multi-paragraph-summary prompt, written in `language` |
| `chunkSummaryPrompt` | `(chunk, language, index, total) → { system; user }` | Per-chunk summary prompt (same language, part index/total) |
| `synthesizePrompt` | `(summaries, language) → { system; user }` | Combines consecutive chunk summaries into one complete video summary |
| `textToHtml` | `(text) → string` | Plain text → escaped `<p>` paragraphs (blank-line split) |

`sites/youtube-channel.ts` export table (the deferral/refresh contract):

| Export | Signature | Notes |
|---|---|---|
| `DEFER_KV_KEY` | const `'youtube.pending_videos'` | `ctx.kv` key of the module-owned deferral queue (`{ videos: DeferredVideo[] }`); every read-modify-write is serialized so concurrent parses never drop each other's deferral |
| `REFRESH_KV_KEY` | const `'youtube.refresh_checked'` | `ctx.kv` key of the per-video refresh cooldown (a stored item is not re-fetched on every scrape) |
| `REFRESH_SCAN_LIMIT` | const `100` | Bound on how many newest stored videos one refresh scan considers |
| `REFRESH_MAX_ATTEMPTS` | const `24` | Bounded automatic-repair budget for ambiguous legacy and finite-deferred refresh outcomes; only scheduled/airing (`indefinite`) broadcast deferrals stay eligible without consuming it |
| `DeferredVideo` | interface | `{ videoId; url; title; published; description; thumbnail; channelName; attempts; nextAttemptAt; reason; waiting?; exhausted? }`; an exhausted entry is skipped by `discover` even while the Atom feed still lists it |
| `DEFER_RETRY_MIN_MS` / `DEFER_RETRY_MAX_MS` | const `30 min` / `12 h` | Retry band: the first re-check, and the doubling cap |
| `DEFER_MAX_ATTEMPTS` | const `24` | Bounded re-checks for a video that never becomes ready; scheduled/airing broadcasts (`waiting`) are exempt |
| `deferDelayMs` | `(attempts) → number` | `min(MIN * 2^attempts, MAX)` — the backoff before the next re-check |
| `NO_CONTENT_PLACEHOLDER` | const | Body text of a video with no description at all (recognized by the refresh path) |
| `PREMATURE_MARKER` | const `'data-youtube-premature'` | Positive evidence persisted in the body of an item published without its video context (the automatic refresh eligibility test) |
| `looksIncompleteItem` | `(storedBodyHtml, description) → boolean` | `true` for a placeholder or a description-only body — i.e. an item published without its video context |
| `refreshStoredArticle` | `(db, site, row, ctx, backends, log, opts?) → Promise<RefreshResult>` | Automatically eligible only when the stored body carries `PREMATURE_MARKER`; `opts.explicit` (the reprocess path) may also repair an unmarked legacy item whose stored body is description-like (exact, contained, or high token overlap with the current description), including a drifted description; that similarity heuristic is not a guarantee for an unrelated legacy summary. Builds the body through the same parse path WITHOUT touching the ingest deferral queue, rewrites the SAME content file when it differs (keeping its hero figure) and updates `content_hash`; never inserts, never deletes. `RefreshResult.status` is `current`/`refreshed`/`skipped`; `terminal` only marks a positively verified current/refreshed body or an ordinary video whose permanent no-captions state is established |
| `refreshStoredItems` | `(ctx, backends, { db, site, config, log, explicit? }) → Promise<{ refreshed; checked }>` | The app's optional post-scrape module hook (and `rssify reprocess`, which passes `explicit: true`): runs `refreshStoredArticle` over the newest `REFRESH_SCAN_LIMIT` stored video items. Terminal outcomes are never re-checked; scheduled/airing broadcast deferrals remain eligible without consuming the budget; finite deferred and other incomplete/transient outcomes use the doubling cooldown up to `REFRESH_MAX_ATTEMPTS`, then stop. A queue or refresh-state read failure aborts the run instead of overwriting persisted state |

`src/youtube-pot.ts` (BotGuard WebPO minting, `bgutils-js` + one jsdom window):

| Export | Signature | Notes |
|---|---|---|
| `mintWebPoToken` | `(videoId) → Promise<string \| null>` | Mints the per-video WebPO `pot` token (WAA challenge → BotGuard interpreter in jsdom → snapshot → WAA `GenerateIT` → `WebPoMinter`); each attestation request carries a 30 s `AbortSignal.timeout`. The attestation is cached until the integrity token's own TTL (~12 h, capped at 24 h) or a failed mint, so only the cheap per-video mint runs each call. Never throws (`null` = the description fallback) |
| `TIMEDTEXT_FINGERPRINT_QUERY` | const string | The web client fingerprint query (`c=WEB&cver=…&cplatform=DESKTOP&xorb=2…`) the gated timedtext request must carry, verified against a real browser's request |

`sites/youtube-channel.ts` is the shared module every channel site points at
(`module_path = 'sites/youtube-channel.ts'`). `discover` fetches the Atom feed via
`backends.plain.fetch` and returns newest-first items whose `payload` is the full
feed entry; `parse` fetches the transcript and summarizes it through
`ctx.llm.endpoints` in priority order (language `auto` → the video's
spoken/default audio language when known, else the transcript track's language;
an explicit code wins; the pot-gated transcript retry is wired in here via
`deps.mintPotToken = mintWebPoToken` from `src/youtube-pot.ts`). A transcript
that fits one request is a single call; a
longer one is chunked and its chunk summaries synthesized, so every section is
covered. Any chunk/endpoint failure or the chunk bound falls back to the video
description (or a “no transcript” note), never a prefix summary; that fallback
is stored with `PREMATURE_MARKER` (later in-place repair) both when
summarization is unavailable/failed and for a PERMANENT absence (a playable
video with no caption tracks). An
`upcoming`/`live`/`pending` video is deferred instead of published: `parse`
records it in the `ctx.kv` deferral queue and returns
`{ skip: 'deferred' }` (the app's `Article.skip`, which `persistArticle` turns
into a deliberate skip — nothing stored, not an error), and `discover` re-checks
queued videos once their backoff has elapsed even after they age out of the
15-entry feed. An item already published prematurely is refreshed in place by
`refreshStoredItems` (see its export table above). LLM output and the description are untrusted plain text,
escaped via `textToHtml`. It returns `Article` with `cleaned: true`, pre-built
summary/description HTML, the thumbnail as `metadata.image`, and the Atom
`<published>` as `publishedAt` (the save boundary enforces the one-day discovery window). The
channel name lives in the site metadata, not on each item.

`rssify add <channel-url>` (`src/add.ts`) detects the channel, resolves the
`UC…` id (a `/@handle` page is fetched with plain HTTP so its canonical link
and embedded JSON survive), validates the feed, and registers the site with per-site
`extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] }`
(the global YouTube blacklist is deliberately disabled for this explicit
source type). Re-adding a channel is detected by its canonical
`config_json.youtube.channelId` and reports the existing site instead of
creating a duplicate. Single-video and unsupported YouTube URL shapes are
rejected with a friendly error; a display name is required only for a new
channel feed.

---

## 19. `src/logger.ts`, `src/loader*.ts`

| Export | Signature | Notes |
|---|---|---|
| `ROOT` | const | Project root (parent of `src/`) |
| `LOG_FILE` | const | `logs/rssify.log` (pino file destination path) |
| `logger` | pino Logger | JSON to stdout + `logs/rssify.log` (sync file destination) |
| `siteLogger` | `(site, extra?) → Logger` | Child logger bound to a site |
| `loader.ts` `register` | — | Registers the `.js`→`.ts` import hook at CLI entry |
| `loader-hook.ts` `resolve` | `(specifier, context, nextResolve)` | Rewrites relative `.js`/extensionless imports to `.ts` when a `.ts` sibling exists (for site modules) |

---

## 20. `src/add.ts` — site registration

`rssify add <url>` / dashboard "Add a feed" flow:

Before any registration branch, `add()` rejects a recognized private Google
Alerts feed URL (normalized `/alerts/feeds/` path on `google.com` / `www.google.com`)
with a redacted validation error pointing to `rssify gnews add`; public
`/alerts` pages are not rejected by this guard. The Admin dashboard also
rejects Alerts and Google News URLs in Website mode and registers Google Alerts
synchronously through the shared topic registry.

0. **robots.txt gate (add-time only)**: fetch `<origin>/robots.txt` with the
   actual crawler user agent, evaluate the URL's path+query, and follow its
   redirect chain checking every origin/target — a `denied` result at any hop
   refuses the add unless the force override was passed (`rssify add --force`
   or the dashboard's override checkbox); `no-file`/`unavailable`/`allowed`
   proceed (each logged distinctly). The same response's `Sitemap:` directives
   are harvested into `advertisedSitemaps` (valid URLs, redirect-chain origins
   included) and persisted with the site config (`discovery.sitemaps`) for
   the add-time sitemap inventory and selection (§8b) — never re-fetched at
   crawl time. Runs BEFORE
   any discovery or registration side effect; the explicit `youtube-channel`
   source is exempt. See
   [§20b](#20b-srcrobotsts--add-time-robotstxt-gate).
1. **Mode A (new domain)**: fetch index via engine → snapshot → **auto/generic
   add** (`tryGenericAdd`: write generic module + profile, dry-run, commit).
   When generic discovery can't cover the site (< 3 candidates / dry-run fail)
   the generated module/sidecar are removed again and the add fails with an
   actionable error whose sitemap verdict names the actual decisive source
   (advertised hint or a conventional location — absent vs.
   unusable vs. present-but-no-usable-candidates per probe's own logged
   outcome) — there is no escalation path.
2. **Mode B (existing domain)**: derive section id, deep-merge the sidecar
   profile with the stored `config_json` (stored values win over stale sidecar
   keys; nested objects merge) so the dry run validates the same config the
   runtime uses, overlay this add's advertised sitemap hints (an empty capture
   preserves the stored `discovery.sitemaps`), dry-run the module, then commit
   the section and refresh the site's `config_json` plus sitemap inventory in
   one transaction. At commit it re-reads the live site row and inventory:
   concurrent non-article config edits, live selections, index hints and newer
   live sitemap verifications are preserved, with the dry run filling gaps
   (and the result reports the inventory as persisted, after the source cap).
   The stored article-policy keys (`extract.{enginePriority,urlBlacklist,url_blacklist,
   skipUrlPatterns,skip_url_patterns}`) are never overwritten by a section
   add: they are snapshotted before the dry run, checked at each article
   dispatch and before commit, and a concurrent change aborts the add before
   committing the section, site config and inventory transaction (the
   already-published article host cooldown from a dry-run 429 is not rolled
   back).

Both modes' dry runs reuse the runtime page-fetch pacing: the dry-run
backends are wrapped with the shared `withRateLimit` wrapper over the
effective `scrape_delay` band (site override, else global default), so every
sitemap probe and page fetch sleeps in the band first, with no second sleep
in discovery. Plain Add also applies that band before each robots preflight
request and the Mode-A snapshot. Before preflight, plain Add checks the
submitted hostname's saved sitemap cooldown and reports its retry time
without sending any publisher requests if it is still active.

| Export | Signature | Notes |
|---|---|---|
| `RESERVED` | Set | `health, opml, item, status, admin` (never valid site/section ids) |
| `deriveSectionId` | `(url) → string` | Last path segment slugified, fallback `index` |
| `AddSnapshot` | interface | `{ url; title; html }` |
| `AddPhase`, `AddTerminalPhase`, `RobotsStatus`, `AddFailureDetails` | types | Operation phases (`registration-check`, `robots-check`, `index-fetch`, `feed-profile`, `dry-run-discover`, `dry-run-parse`, `sitemap-check`, `channel-resolve`, `channel-feed-check`, `registration`), plus the terminal-only `dry-run-validation`; `RobotsStatus` is `allowed`\|`denied`\|`unavailable`\|`no-file`; `AddFailureDetails` carries bounded failure fields plus optional `phase` and `lastSample` |
| `AddEventStage`, `AddEvent` | type / interface | Structured progress event emitted by `add`/`dryRun` via `onEvent`: phase stages plus `robots` (with `robotsStatus`), `sitemap-candidates`, `sitemap-throttled`, `sitemap-cooldown`, `sitemap-inventory` (with `sitemapInventory: 'partial'\|'throttled'`), `candidate-parse-failed`, `dry-run-failed`, `provider-retry` (provider-level `provider: 'firecrawl'`, `apiStatus: 429`, `waitSeconds` or publisher-level `provider: 'plain'|'camofox'|'firecrawl'`, `status: 429`, `waitSeconds`), `provider-retry-failed` (with failure fields), and `registered`. Diagnostic fields are limited to allowlisted `provider` labels (`plain`/`camofox`/`firecrawl`), bounded `reason` strings, and `apiStatus`/`status` integers 100–599 |
| `addFailureDetails` | `(error) → AddFailureDetails` | Projects a thrown add failure to telemetry-safe fields: allowlisted provider/status/reason, validation phase/reason, and (for exhausted sample parsing) the bounded `lastSample` failure; folds `DryRunDeferredError` to the deferred reason |
| `dryRun` | `(opts) → Promise<{ candidates; article }>` | Discovers + parses the first valid candidate (up to 3 tries). It writes no site/section/content state and no module files, but a sample that receives a publisher `429` persists the shared per-host article cooldown in the DB (Retry-After or the 5 s default). Discovery candidates are filtered by the effective URL blacklist/skip patterns before sampling; `opts.minCandidates` is checked against all discovered candidates BEFORE any article parse (new-site adds require 3, so under-count failures never spend provider credits on sampling). Each candidate is tried across `opts.articleEngines` in configured order. A module-declared deferral (`Article.skip`) moves on to the next candidate; when every inspected candidate was module-deferred it throws `DryRunDeferredError` (registration still succeeds, logged as "indexed once playable"). A publisher article deferral (`ArticleDeferredError`) emits `candidate-parse-failed` with its projected failure fields, moves to the next candidate, and — if no candidate validates — ends in `SampleParseError` (never `DryRunDeferredError`). For `youtube-channel` it resolves transcript + LLM calls (the add-time best-effort check), so AI calls may occur. `opts.onEvent` receives redacted progress events. |
| `DryRunDeferredError` | class | Thrown by `parseFirstValid` when every inspected dry-run candidate was deferred by the source module itself via `Article.skip` (an upcoming premiere/stream) — not a configuration error, so `youtubeChannelAdd` reports it without a failure warning; publisher `429` deferrals instead end in `SampleParseError` with the bounded `lastSample` failure |
| `AddResult` | interface | `{ site; section; newDomain; log; sitemapSources? }` — `sitemapSources` is the persisted add-time inventory after the source cap |
| `add` | `(db, config, url, name?, opts?: { force?: boolean; onLog?: (line: string) => void; onEvent?: (event: AddEvent) => void }) → Promise<AddResult>` | Main registration entry; rejects recognized private Google Alerts feed paths with redacted guidance to use `rssify gnews add`; `opts.force` is the explicit add-time robots override (never persisted); `opts.onLog` receives every progress line as it is produced (the admin "Add feed" launch reports them while the add runs; the CLI passes nothing and keeps the live stderr echo); `opts.onEvent` receives structured progress events for telemetry sinks (the Admin dashboard logs them redacted through the application logger); thrown failures are reduced to `addFailureDetails` before telemetry |
| `YOUTUBE_CHANNEL_MODULE` | const | `'sites/youtube-channel.ts'` — module for every channel site |
| `detectYouTubeChannelUrl` | `(url) → { channelId: string \| null; handle: string \| null } \| null` | Exact `youtube.com` channel-root shapes `/channel/UC…` (22-char id) and `/@handle`, with optional trailing slash; any extra path or other YouTube URL returns null |
| `isYouTubeVideoUrl` | `(url) → boolean` | True for a single watch/shorts/embed/live video URL (rejected by `add`) |

Both modes also give dry-run article parses the same per-host article 429
cooldown/retry wrapper as runtime scrapes (using the persisted article cooldown
store).

Internal: `buildAddSnapshot`, `extractTitle`, `prettyHost`, `liveLog`,
`sidecarConfig`, `isPlainObject`, `mergeConfigDefaults`, `loadScraperFor`,
`dryRunContext`, `formatLogArg`, `rateLimitLogger`, `parseFirstValid`, `tryGenericAdd`,
`classifySitemapLogLine`, `isSitemapThrottledError`, `sitemapSetupSummary`,
`discoveryFailureDetail`, `deriveBaseIdent`, `findSiteForUrl`, `prettify`,
`youtubeChannelAdd`, `providerRetryLogger`, `AddValidationError`,
`SampleParseError`
(YouTube channel registration; see [§18c](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels)).

---

## 20b. `src/robots.ts` — add-time robots.txt gate

`rssify add` (and the dashboard "Add a feed" form) checks the target's
robots.txt BEFORE any discovery or registration side effect (no discovery
fetch, no module write, no DB row; the redirect-chain probe sends only
manual-redirect requests to the added URL). The
explicit `youtube-channel` source is exempt (official Atom feed, not scraped
pages); runtime scraping, the fetch cascade, and feed discovery never consult
robots.txt. The SAME add-time robots.txt response also carries the site's
advertised sitemap locations: `checkAddRobots` harvests every readable file's
`Sitemap:` directives, `add` persists them under the site config's
`discovery.sitemaps`, and the add-time sitemap inventory (§8b) includes them
as candidates — robots.txt is never re-fetched at crawl time. The explicit
`rssify sitemap refresh` command is the only other reader: one on-demand
robots.txt fetch per feed via `fetchAdvertisedSitemaps` (§20c).

| Export | Notes |
|---|---|
| `ROBOTS_TIMEOUT_MS` | 10 s bounded budget for the robots fetch (never inherits the 60 s page-fetch timeout) |
| `crawlerUserAgent(config)` | `backends.plain.user_agent` or `DEFAULT_PLAIN_USER_AGENT` — the UA the crawler actually sends |
| `parseRobotsTxt(text)` | Rule groups; comments, unknown fields (`Crawl-delay`, `Sitemap`), and rules before any `User-agent` are ignored; empty `Allow:`/`Disallow:` values normalize to allow-all (RFC 9309 §2.2.2) |
| `parseSitemapDirectives(text)` | `Sitemap:` URLs as valid absolute http(s) locations (one URI per directive line per RFC 9309, case-insensitive field, literal commas in URLs preserved, comments/invalid values/embedded whitespace/non-http dropped, normalized + deduped, document order) |
| `groupAppliesToUserAgent(group, ua)` | Group applies when a `User-agent` field is `*` or a case-insensitive substring of the UA |
| `MAX_ROBOTS_BYTES` | 500 KiB parse cap for robots.txt bodies (RFC 9309 §2.5) |
| `patternMatchesPath(pattern, path)` | Path (pathname + query): `*` wildcard, trailing `$` anchor, prefix match otherwise; literal non-wildcard characters; linear segment matcher (no backtracking regex); empty pattern matches all |
| `decideRobots(groups, ua, path)` | Applicable groups only; longest matching pattern wins; exact tie → allow; no match → allow |
| `checkAddRobots(opts)` | Fetch `<origin>/robots.txt` (crawler UA header, bounded timeout/body, `fetchImpl` injectable; optional `beforeRequest` pacing and synchronous `beforeDispatch` guard hooks for plain Add), evaluate path+query, follow the added URL's redirect chain checking every origin/target → `allowed` / `denied` / `no-file` (404/410 — distinct from unreachable) / `unavailable` (network/timeout/error status — restrictions unknown, proceeds with a warning). Returns `RobotsCheckWithSitemaps`: the decision PLUS `sitemaps` — every readable file's `Sitemap:` URLs across the chain, deduped (a `denied` result still carries them: `--force` proceeds with the add and the captured hints) |
| `fetchAdvertisedSitemaps(opts)` | Read ONE origin's robots.txt — a single bounded fetch with the crawler UA (no redirect-chain probing of the URL itself), `fetchImpl` injectable → `ok` / `no-file` / `unavailable` + the `Sitemap:` URLs. The explicit `rssify sitemap refresh` reader (§20c); the only other robots.txt reader besides the add-time gate |
| `enforceAddRobots(result, opts)` | `denied` refuses (throws) unless `opts.force`; every other status proceeds; each logs its own line |

Tests: `test/robots-add.test.ts` + `test/fixtures/robots/*.txt` — allow/deny/
override, UA targeting, specificity/anchor/wildcard evaluation,
Sitemap-directive parsing + redirect-chain aggregation + a denied check
carrying its hints, and through `add`: capture → `discovery.sitemaps`
persistence → registration-time discovery via the hinted sitemap → later
runtime-shaped discovery with NO robots fetch (plus a no-directives add that
persists no hint config); no-partial-registration on denial (a denied add
fetches nothing else and writes no DB row or module file).

---

## 20c. `src/sitemap-refresh.ts` — explicit sitemap hint refresh

`rssify sitemap refresh <site>` closes the gap for feeds registered BEFORE
the add-time robots.txt capture existed (or whose robots.txt changed
afterwards): it reads the site's robots.txt ONCE on demand (via
`fetchAdvertisedSitemaps` in §20b — the only new robots request path; no
automatic crawl-time fetch, no bulk refresh), displays the advertised
`Sitemap:` URLs, and saves them to the existing feed under the SAME
persisted representation `add` uses (`discovery.sitemaps` via
`withAdvertisedSitemaps`) and mirrors them into the feed's `sitemap_sources`
inventory as UNVERIFIED/UNSELECTED candidates (existing rows and saved
selections preserved); runtime scrapes only Admin-selected sources, and
robots.txt is never fetched at crawl time. The write touches config_json
(`updateSiteConfig`) plus inventory rows (`upsertSitemapSources`) — existing
site/section IDs, articles, feed URLs, unrelated settings, saved selections,
and run history are preserved, and module files are never rewritten (custom
modules included).

| Export | Notes |
|---|---|
| `GOOGLENWS_MODULE` | const `'sites/googlenews.ts'` — the shared Google Alerts module path |
| `classifySitemapConsumer(site)` | Classifies the discovery from the site row (module path + `template` marker — the same markers reprofile/reprocess use): `generic` (add-time inventory consumes hints as candidates; runtime scrapes only selected inventory rows), `youtube-channel` / `googlenews` (Atom-feed discovery — hints can never apply; REFUSED before any fetch/write), `custom` (hints saved, consumed only if the module's `discover()` reads `discovery.sitemaps` itself); every verdict carries a clear note for the CLI report |
| `validateExplicitSitemapUrls(urls)` | `--sitemap-url` values with the robots-harvest rules (absolute http(s) only, `normalizeUrl`ded, deduped, document order); throws listing every invalid value |
| `refreshSiteSitemaps(db, config, site, opts)` | The command logic: `{ sitemapUrls?, dryRun?, fetchImpl? }` → `SitemapRefreshOutcome` (`updated` / `unchanged` / `dry-run` / `nothing-found` / `no-file` / `fetch-failed` / `unsupported`). Failed/empty auto-detection NEVER erases valid persisted hints; an identical set leaves the config untouched (no churn write) but still syncs unselected inventory rows; throws `no such site` for unknown identifiers |

Types: `SitemapConsumerKind`, `SitemapConsumer`, `SitemapRefreshOptions`,
`SitemapRefreshStatus`, `SitemapRefreshOutcome`.

CLI: `rssify sitemap refresh <site> [--sitemap-url <url>]... [--dry-run]`
(exit 1 for `unsupported` / `fetch-failed` / invalid explicit URLs; the
custom-module caveat is printed with every save/preview).

Regression tests: `test/sitemap-refresh.test.ts` — consumer classification,
one synthetic existing feed end to end (dry-run non-mutation, explicit URLs
saved without any robots fetch, invalid URLs throwing before any write,
unsupported modules refused before fetch/write, failed/empty reads keeping
valid hints, identical set unchanged, custom-module caveat, unknown site),
plus the runtime-shaped discovery reuse through the persisted hints with NO
robots fetch at crawl time.

---

## 21. Site modules (`sites/`)

Generic sites are thin wrappers around the generic scraper (see [§6](#6-scraper-module-contract));
`youtube-channel` sites share one dedicated module (see [§18c](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels)):

| Site | Module | Config highlights |
|---|---|---|
| `a16zcrypto` | `sites/a16zcrypto.ts` | generic |
| `ccn` | `sites/ccn.ts` | generic |
| `electronicpaymentsinternational` | `sites/electronicpaymentsinternational.ts` | generic + `ad_markers` (GlobalData promo box), `paywall_markers` (`unlock free access`), `ignore_images: true` |
| `fintech` | `sites/fintech.ts` | generic + `ad_markers` (newsletter CTA, copyright footer, investor tag block, sponsor links), `ignore_images: true` |
| `forbes` | `sites/forbes.ts` | generic + `ad_markers` (CryptoCodex / CryptoAsset Advisor newsletter plugs, `MORE FOR YOU` / `MORE FROM FORBES` related inserts) |
| `imf` | `sites/imf.ts` | generic |
| `mastercard` | `sites/mastercard.ts` | generic |
| `paymentsdive` | `sites/paymentsdive.ts` | generic |
| `thepaypers` | `sites/thepaypers.ts` | generic |
| `visa` | `sites/visa.ts` | generic |
| `youtube-channel` (per channel) | `sites/youtube-channel.ts` (shared) | `template: youtube-channel`, `youtube.{channelId,handle,name}`, `extract.{urlBlacklist:[],skipUrlPatterns:[],enginePriority:['plain']}`, optional `llm.{priority,language}`; Atom feed discovery + transcript→LLM summary (see [§18c](#18c-srcyoutubets--sitesyoutube-channelts--youtube-channels)) |

---

## 22. Data layout

```
data/state.sqlite                  # SQLite registry + items
data/<site>/<hash>.html            # cleaned main-content HTML (served as article content)
data/<site>/<hash>.raw.html        # raw page HTML (defaults.store_raw) — reprocess source
data/<site>/<hash>.meta.json       # optional { author?, bylineImage?, metadata? }
data/<site>/<hash>.llm.json        # LEGACY LLM-extraction sidecar (subsystem removed) — still cleaned up by delete-article
logs/rssify.log                    # pino JSON logs
sites/<site>.ts, .config.json      # generic scraper module + sidecar config
                                   # (channel sites share sites/youtube-channel.ts)
config.yaml, .env                  # global config + secrets
```

---

## 23. Gotchas & design notes

- **`ad_markers` / `paywall_markers` must be real JSON arrays** in `config_json`.
  A string value (e.g. `"[\"...\"]"`) silently disables ad stripping because the
  code guards with `Array.isArray(...)`. This happened for
  `electronicpaymentsinternational` and was fixed (see git history).
- **DB `config_json` is the runtime truth.** `sites/*.config.json` is only the
  authoring sidecar. Editing just the file does nothing until the DB is updated
  (CLI knobs do this automatically).
- **Paywall filter runs on cleaned plain text** (after readability), before any
  insert; matched items are skipped (never stored) and counted as `paywalled`,
  not as failures.
- **Dedup hashing**: item identity = sha1 of the normalized canonical URL
  (same-origin canonical → og:url → fetched URL), slash-insensitive. Pre-parse
  dedupe checks both slash spellings so listings that link "/slug" vs "/slug/"
  count as known without fetching. The full 40-character lowercase hash appears
  in listing links and is the unambiguous identifier accepted by
  `delete-article <site> <hash>`; legacy `remove` remains site/section-only.
- **Ignore-images is applied at serve time** — `rssify images <site> on` takes
  effect immediately without re-scraping (strips `<picture>` + `<img>` from
  feeds and item pages).
- **Reprocess re-cleans from saved raw HTML** — run it after changing cleaning
  rules/ad/boilerplate markers so stored items pick up the fix without
  re-scraping. It does NOT apply the paywall filter (per-site opt-in), but it
  mirrors the scrape-time og:image hero recovery.
- **Engine priority is global** (`defaults.engine_priority`, falling back to the
  single `defaults.engine` only when empty) for article pages; per-site
  `config_json.extract.enginePriority` replaces the whole cascade order.
  Invalid non-empty priorities are configuration errors, as is an invalid
  fallback `engine` when selected; they fail before dispatch, not as silent
  fallbacks. Legacy per-site top-level `engine` keys
  are stripped by `sanitizeSiteConfig`.
- **Quality self-correction**: generic sites whose body/date extraction rate
  drops below 60% are auto-reprofiled (6 h cooldown).
- **Cleaning always runs through a worker thread** (`cleanHtmlAsync`, §10c) —
  the scrape path, `reprocess` and `add` all share it; don't call the
  synchronous `cleanHtml` on the main thread inside a loop over many articles
  (jsdom 29's per-window retention OOM-crashed a whole-backlog reprocess).
- **Site modules must never import backend adapters**; all network access goes
  through the injected `backends` object.

---

## 24. `src/admin/` — dashboard

Password-protected settings surface served by `createApp` (§14). Sessions are
in-memory. The password comes from process `ADMIN_PASSWORD` (even when empty)
before a fresh `.env` read on every login; an empty process value disables
sign-in. The cookie is HttpOnly + SameSite=Lax + `Path=/admin` (+Secure on
https or an https `server.public_url`). Mutation services share the CLI's
config_json keys. In file mode (process `ADMIN_PASSWORD` unset), an
authenticated operator can rotate the password from the settings page
(`POST /admin/password`, §5.1-3 of the parity audit), and the CLI keeps the
initial bootstrap and recovery (`rssify config set admin.password`). When
process `ADMIN_PASSWORD` is defined, Admin disables password changes and
explains why, and the CLI refuses password writes; rotate or recover it by
updating the deployment's process environment and recreating or redeploying
the container with the updated environment.

### `src/admin/auth.ts`

| Export | Signature | Notes |
|---|---|---|
| `ADMIN_COOKIE` | const | Session cookie name (`rssify_admin`) |
| `AdminAuth` | interface | `hasPassword`, `checkPassword`, `signIn`, `authenticate`, `signOut`, `revokeOtherSessions` (password rotation: drop every session except the caller's) |
| `createAdminAuth` | `(paths?, publicUrl?) → AdminAuth` | Process `ADMIN_PASSWORD` (even if empty) before a fresh `.env` password read, constant-time compare, 12 h sliding in-memory sessions, cookie issue/refresh/clear |
| `requireAdmin` | `(auth) → middleware` | 302 to the login page for unauthenticated HTML GETs, 401 JSON for other methods |

### `src/admin/routes.ts`

| Export | Signature | Notes |
|---|---|---|
| `createAdminApp` | `(db, bootConfig, { paths, auth? }) → Hono` | Login/logout, the signed-in operator's `POST /password` change (file mode only; 403 when process `ADMIN_PASSWORD` is defined; current password required + confirmation; `configSet` → `.env`; other sessions revoked; 500 on an unwritable `.env`), dashboard data, global and per-feed page/save routes, the per-feed `POST /sites/:site/sitemaps/discover` bounded inventory refresh (discovers/verifies sources without changing saved selections), the per-feed `POST /sites/:site/scrape` launch route (background `runSiteScrape`; answers started / already-running / 400 / 404, never the scrape outcome), the per-article `POST /sites/:site/articles/:hash/delete` route (reuses `deleteStoredArticle`; the body's `confirm` must equal the hash — unconfirmed is a 400 cancel), and the dashboard registration routes `POST /add` + `GET /add/status` (optional `type`: Website runs robots.txt gate, auto-discovery, and dry run while YouTube uses its channel-specific flow, both as background `add()` jobs via §24's addJobs registry answering started / already-running / 400 field errors with outcome via the status poll; Google Alerts registers synchronously through the shared gnews registration and answers `{ok, status: 'registered', result: {site, section}}`; Website rejects Alerts and Google News URLs with redacted field errors, while Google Alerts accepts only the exact canonical HTTPS Atom link and rejects noncanonical Alerts inputs without echoing them); every mutation body must be JSON (`{patch}` for saves, `{}` for scrape/discover, `{confirm: <hash>}` for article delete, `{url, name?, force?, type?}` for add; native urlencoded posts are accepted by the login and password routes only) |

Internal: `readJson` (content-type + object guard), `readPatch`, `settingsError`
(field-error mapping), `isRecord`, `BAD_BODY`, `BAD_PASSWORD_BODY`, `TABS`.

### `src/admin/addJobs.ts`

The dashboard "Add feed" job registry. It does NOT reimplement registration:
every job runs the shared `add()` service (§20) — the exact `rssify add` code
path — and only tracks launch state so the browser never holds a long request
and any submission while an add is active is answered honestly with the active job's URL.

| Export | Signature | Notes |
|---|---|---|
| `AddJob` | interface | `{ url, state: 'running'\|'done'\|'failed', log, result: { site; section; newDomain } \| null, error, startedAt, finishedAt }` |
| `getAddJob` | `(url) → AddJob \| undefined` | The job for this exact URL (the `GET /add/status` read) |
| `startAdd` | `(db, config, url, name?, force) → { status: 'started' } \| { status: 'already-running', url }` | Registers the job, then launches `add()` in the background with an `onLog` hook feeding the job's progress log and an `onEvent` hook emitting structured `operation: 'admin-add'` records through the application logger (`started`, human-readable per-phase progress events, `succeeded`/`failed`). Failure records carry the active/failed phase and a bounded reason (including HTTP status, validation reason, and exhausted last-sample cause) and the logger message never defer details to the dashboard; logger failures are swallowed so telemetry can never change the job outcome. While any add is running it returns the active job's URL and starts nothing (no queue); the outcome (committed identity or failure message) lands on the job |

State is in-memory (single-process server, like the session map): at most one
add runs at a time; finished jobs are kept per submitted URL until the same
URL is added again or the process restarts; finished jobs are bounded
(`MAX_JOBS`, oldest pruned first, running jobs never).

### `src/admin/globalSettings.ts`

| Export | Signature | Notes |
|---|---|---|
| `GlobalSettings` | interface | Flat global view: non-secret settings (incl. `sitemapLanguages`, `engineInvalid`, `enginePriorityInvalid`), set/unset secret flags (never values), LLM endpoint definitions (`llmEndpoints`, editable) and the LLM order |
| `GlobalSettingsPatch` | type | Flat patch keys accepted by `POST /admin/settings`, incl. writable `llmEndpoints` (`<i>.<field>` numeric-keyed object or array; endpoint names stay a config.yaml edit), `sitemapLanguages`, and the blank-keeps secret keys `camofoxAccessKey` / `firecrawlApiKey` |
| `ApplyGlobalResult` | interface | `{ changed }` — setting paths written by the save: dotted config.yaml paths plus `.env`-written secret paths (`backends.camofox.access_key`, `backends.firecrawl.api_key`, `backends.llm.<i>.api_key`) |
| `LlmOrder`, `LlmEndpointView`, `FieldError` | interfaces/types | Usable/tried LLM endpoints, per-endpoint view (definition + key set flag), validation errors |
| `llmEndpointOrder` | `(config, siteConfig?) → LlmOrder` | Tried endpoints in runtime order, then remaining configured endpoints |
| `stringList` | `(value, field, errors) → string[] \| null` | List-shape validation (non-empty strings) |
| `validateGlobalPatch` | `(patch, config, rawLlm?) → FieldError[]` | All-or-nothing validation against the current effective config (`rawLlm` = unexpanded on-disk `backends.llm`, used for key-variable targeting) |
| `readGlobalSettings` | `(paths?) → GlobalSettings` | Effective (merged, env-expanded) view for the settings page |
| `applyGlobalSettings` | `(patch, paths?) → ApplyGlobalResult` | Validate everything first (all-or-nothing), then write `.env` secrets before config.yaml. `backends.llm` is merged over the RAW on-disk entries (unchanged fields keep their `${VAR}` references). A typed endpoint key lands in the variable the entry's `api_key` already references (`${X}`, `[A-Z0-9_]+` only), else in derived `LLM_<NAME>_API_KEY` with that reference written; camofox/firecrawl keys land in their dedicated variable and a `${VAR}` reference is ensured in config.yaml |

### `src/admin/siteSettings.ts`

| Export | Signature | Notes |
|---|---|---|
| `FollowMode` | type | `on`, `off`, `until404`, `depth`, or a depth `0–8` |
| `SiteSetting<T>`, `SiteSettings` | interfaces | `{ value, source: 'site'\|'default', effective }` per-feed view plus LLM order, sitemap-source inventory, and `enginePriorityInvalid` for an invalid stored per-feed priority |
| `SiteSettingsPatch` | type | Per-feed patch keys; `null` resets to the inherited default; `sitemapSelected`/`sitemapSelectionChanges` persist explicit per-feed sitemap selections without rewriting untouched/concurrent rows |
| `SiteSettingsRow`, `ApplySiteResult` | interface/type | Row-shape input (`site`, `title`, `schedule`, `config_json`) and `{ changed }` result of `applySiteSettings` |
| `validateSitePatch` | `(patch, config) → FieldError[]` | CLI-parity validation (cron, caps, delay bounds, follow depth, lists, LLM names) |
| `readSiteSettings` | `(db, site, config) → SiteSettings` | One site's stored view + inheritance/effective values |
| `siteSettingsFromRow` | `(row, config) → SiteSettings` | Row-shaped equivalent used by reads, inserts and apply |
| `applySiteSettings` | `(db, site, patch, config) → { changed }` | Validate then write the schedule column and config_json overrides; exactly one `updateSiteConfig` after all branches when anything changed |

### `src/admin/views.ts`

| Export | Signature | Notes |
|---|---|---|
| `loginPage` | `(error?, hint?) → string` | Password-only login page |
| `dashboardPage` | `(db, config) → string` | Feeds table with a one-line last-run summary (`succeeded out of attempts`), no per-article URLs; every row carries a "Scrape now" launch button (`data-scrape-now`, accessible name disambiguated by site key); above the table, the "Add a feed" registration form (`data-add-feed`: source type, URL and name; unchecked robots override for Website). Website and YouTube launch the shared add service; Google Alerts uses the CLI topic registry without website discovery or URL-keyed polling |
| `settingsPage` | `(view: GlobalSettings, passwordSet: boolean, passwordManaged: boolean) → string` | Global settings + LLM reorder + per-endpoint editor, plus an environment-management note or the separate admin-password change form (`data-admin-password`, flat credentials to `/admin/password`; set-only secret UX, the value is never rendered). Untouched preserve-marked controls (engine choices, Firecrawl base URL, invalid stored priority lists) are omitted from the submitted patch so saving another field does not overwrite stored config |
| `Tab` | type | `'controls'`, `'config'` or `'activity'` (`?tab=` value, defaults to `controls`) |
| `sitePage` | `(db, config, site, view, tab) → string` | Per-feed tabs, displayed in the order Activity, Controls, Extraction config; the Activity tab carries the feed's single "Scrape now" launch button (`data-scrape-now`), per-article delete controls (`data-delete-article`) and the page's single confirmation dialog (`dialog[data-confirm-article]`, native `<dialog>` with a `<form method="dialog">` Cancel [autofocus] / Delete answer) |
| `logTail` | `(site, maxLines, file=LOG_FILE) → string` | Newest log lines attributed to exactly that site, from a bounded read of the log end |
| `notFoundPage` | `(msg) → string` | Unknown-feed admin page |

Internal: `shell`, `head`, `statusSlots`, `tableWrap`, `group`, `textField`,
`checkField`, `selectField`, `reorderList`, `chipList`, `fieldHeading`, `inheritBadge`,
`resetButton`, `effectChip`, `addFeedForm`, `siteControls`, `siteConfig`, `siteActivity`,
`llmEndpointEditor`, `sitemapSourcePicker`, `passwordGroup`, `readFileEnd`,
`loggedSite`, `LOG_TAIL_BYTES`, `esc`, `fmtTime`.

# RSSify

Self-hosted service that scrapes websites into cleaned, distraction-free HTML,
indexes new articles on a schedule, and serves them as **RSS 2.0 feeds** at
`<RSSify-domain>/<site>`. Extraction-quality safeguards ship built in: a
config-driven fetch cascade, junk/gate-body detection, a source-URL blacklist
(YouTube excluded from ingestion by default), boilerplate trimming, and
og:image hero recovery.

This repository is the **Phase 1 MVP** implementation of [`PLAN.md`](PLAN.md).

> **New here?** [`FUNCTIONS.md`](FUNCTIONS.md) is the complete function/module
> reference — every CLI command, exported function, config knob, DB table and
> HTTP route, with a fast-navigation table.

## Requirements

- **Node.js ≥ 25** (uses native TypeScript type-stripping — no build step).

## Install & run

```sh
npm install
# First run creates config.yaml + .env with defaults.
node src/cli.ts list
```

CLI entry: `node src/cli.ts <command>` (or `npm run`). A `bin/rssify` launcher
is wired via `npm link` if you want it on `PATH`.

## Testing

See [TESTING.md](TESTING.md) for the deterministic unit, HTTP-route, and SQLite persistence suite.

```sh
npm run typecheck
npm test
```

## Docker

```sh
cp docker-compose.example.yml docker-compose.yml   # your local file stays out of git
cp config.example.yaml config.yaml   # Docker: keep server.host 0.0.0.0
cp .env.example .env                  # fill in FIRECRAWL_API_KEY (if used)
docker compose up -d --build          # serves on http://<host>:3000
```

### External access

By default feeds are served on whatever host you reach the server on
(`http://<host>:3000`). To give feeds a stable public URL (useful behind a
reverse proxy with TLS), set `server.public_url` in `config.yaml` — feed
self-links (`atom:link self`) then point at that base even when the request
arrives via an internal IP/hostname:

```yaml
server:
  host: 0.0.0.0
  port: 3000
  public_url: https://rssify.example.com
```

For Dokploy, set these in the app's environment:

```dotenv
RSSIFY_HOST=0.0.0.0
RSSIFY_PORT=3000
```

Each bind setting is resolved independently: `rssify serve --host` / `--port`,
then the process environment, then the RSSify `.env` file, then `config.yaml`,
then the defaults (`127.0.0.1:3000`). Restart RSSify after changing bind
settings (recreate the container if its environment changed), and keep
Dokploy's internal routing port aligned with the effective listening port. The
Dockerfile's built-in health check probes port 3000; if the effective listening
port is not 3000, override the container health check to probe that port (as
with the Compose example).

With Traefik on the same host, label-based discovery works without a custom
compose file — see the commented `traefik` block in `docker-compose.example.yml`.

Secrets are **not** baked into the image — `config.yaml` and `.env` are
bind-mounted read-only, edit them on the host and `docker compose restart`.
`./data` (sqlite DB, raw HTML, metadata sidecars) and `./logs` persist on the host
as volumes. Feed URLs are unchanged: `/health`, `/<site>`, `/<site>/<section>`.

When moving the container to another machine, also check the two `docker-compose.yml`
comments: RSSify must bind to `0.0.0.0`, and if you enable Camofox its
`backends.camofox.base_url` must be reachable from that box — the example
config leaves Camofox disabled and selects `plain`.

## Quick start (works offline against a local/simple site)

Scraping backends are pluggable (see `config.yaml` → `backends`). The
`defaults.engine` setting drives feed discovery and is the single-engine
fallback; article pages use the cascade below. When that setting is omitted,
RSSify uses `plain` unless Firecrawl is configured with an API key or a custom
endpoint. Newly generated configs and `config.example.yaml` explicitly select
`plain`.

Article pages are fetched through a **config-driven engine cascade**
(`defaults.engine_priority`, default `[plain, camofox, firecrawl]`): plain HTTP
first, then the next configured engine when the fetch fails (bot gate, timeout,
network error) or the cleaned body comes back empty/near-empty. An article
request that gets HTTP 429 shares a per-host cooldown taken from `Retry-After`
(or 5 seconds without one), waits and retries once inline when the delay fits
the 30-second inline budget, and otherwise defers the candidate (retaining the
cooldown) instead of falling back to another engine immediately. Camofox is
skipped unless `backends.camofox.base_url` is set to an explicit HTTP(S) URL
with an optional path prefix (credentials, query strings and fragments are
rejected); its access key is optional. An existing URL in `config.yaml` is
explicit configuration, including a URL from an older generated config. Clear
it to disable Camofox, and change `defaults.engine` if that setting still names
it. Firecrawl is skipped in the cascade unless an API key or an explicit
non-default endpoint is configured. An empty `engine_priority` selects a
single engine via `engine`; that fallback `engine` value is validated only when
selected (no non-empty priority list ahead of it). A non-empty list naming no
recognized engine or a malformed list is a configuration error, not a silent
fallback. If the resolved priority has no eligible backend, the scrape or add
fails with a configuration error before any external request is made.
Override per site
with
`{"extract": {"enginePriority": ["plain", "camofox"]}}` in the site's
config_json. Feed discovery (index/listing pages) is not part of the cascade —
it always stays on the `engine` setting (Google Alerts Atom feed discovery is
hardcoded plain HTTP). Generic sites additionally run **sitemap-first
discovery over explicitly selected sitemap sources**. At add time the app
inventories every advertised sitemap source (robots.txt `Sitemap:` URLs plus
the conventional `<origin>/sitemap.xml`, `<origin>/sitemap_index.xml`, and
`<origin>/wp-sitemap.xml` locations), probes root sources and both ends of
each index's child list (reusing cached dry-run XML without new fetches),
classifies language from URL-derived signals (entry URLs, or the source URL
when entry URLs are language-neutral) and content kind (article vs. static
pages vs. video), and preselects the suitable article sources that carry
credible article dates in their entry URLs (never `<lastmod>`) in the preferred
languages (configurable via `defaults.sitemap_languages` in Admin Settings;
other languages, undated, static page and video-only sources are never
auto-selected). After
`rssify add` the CLI prints a concise summary (source counts plus the
selected/preselection status) and points to the feed's Admin view; the
complete discovered-sources inventory, including every source's verification
state, language, and saved per-feed selection, lives in Admin → feed →
Extraction config — only SELECTED sources are ever scraped, and no
unselected source is silently substituted. Reading a selected index at runtime
is inventory only: newly discovered children are recorded as UNCHECKED
candidates and never crawled or selected automatically (the crawl list is
never silently expanded). Saved auto-selected sources that stop qualifying
(content, language, or no credible article date) stay checked but are not
emitted; sources you explicitly check are honored as chosen.
Runtime retrieval is incremental:
per-sitemap ETag/`Last-Modified` validators and scan history are persisted,
unchanged XML is revalidated with a 304 (or skipped via a content-hash guard)
without re-downloading or reparsing, indexes are revisited regularly, current
children more often than older children, and a backend without conditional
support gets a bounded refresh instead of a silent backend switch. Sitemap
`lastmod` is a scheduling hint only and never qualifies a source for automatic
selection; URL dates serve as selection/emission evidence and prioritization,
but the article page's own metadata remains authoritative for publication
dates, and
a URL is never discarded solely for a missing or old lastmod. Previously
skipped/capped unseen URLs stay discoverable through cached entry rotation.
When no selected source yields usable candidates, the exact registered
listing URL is the fallback (subject to cooldown); an existing feed without
any saved selection scrapes its listing page until sources are explicitly
selected in Admin. A target-site HTTP 429 on a sitemap source is treated as
host throttling: further probes stop, a short per-host cooldown (the server's
`Retry-After` when usable) is persisted across runs, and the listing fallback
is skipped while the cooldown is active. During add-time inventory, sitemap XML
already downloaded (for example sampled index children) is still processed and
used for source selection after such a 429, without making additional requests.
Plain Add applies the same page-fetch pacing (the `scrape_delay` band via the
shared rate-limit wrapper) throughout registration, including robots.txt
preflight, the snapshot, discovery and inventory, and checks the submitted
host's saved sitemap cooldown before sending any publisher request.

```sh
# Add a site (new domain) — the app auto-discovers its layout:
rssify add https://example.com/section
# Add another section of an already-registered domain:
rssify add https://example.com/other

rssify list                 # registered sites
rssify scrape <site>        # manual scrape now
rssify serve                # HTTP server + scheduler
# Feeds:
#   GET /                        concise HTML index (up to N articles per feed)
#   GET /feed/<site>/articles    dedicated HTML page for one feed's article history
#   GET /<site>                  merged RSS feed
#   GET /<site>/<section>        per-section feed
#   GET /<site>/item/<hash>      cleaned article HTML
#   GET /<site>/status           scrape status
#   GET /health                  liveness
```

The HTML index (`GET /`) is a concise overview: it shows up to
`defaults.website_item_limit` articles per feed by default, configured
independently from RSS output:

```yaml
defaults:
  website_item_limit: 20
```

When more articles are stored, each feed gets a **Show more articles** link.
That link performs a normal navigation to a dedicated page for that feed at
`/feed/<site>/articles` (e.g. `/feed/example/articles?limit=20`) — the main
index itself never expands, appends to, or otherwise mutates in place. The
dedicated page identifies the feed, links back to the main index (and to the
RSS feed), and pages through the full article history with a bounded,
progressive `limit` parameter (plus `offset` once the 1000-item cap is
reached); invalid, zero, negative, and missing values fall back safely, and
excessively large values are capped. RSS item limits and RSS output are
controlled separately by `defaults.feed_item_limit`.


## Commands

| Command | Purpose |
|---|---|
| `rssify add <url> [--force]` | Register a site — the app auto-discovers the layout (a YouTube channel URL becomes a `youtube-channel` source, see [YouTube channels](#youtube-channels-transcript--llm-summary)). A robots.txt that disallows the URL refuses the add unless `--force` (see [robots.txt at add time](#robotstxt-at-add-time-rssify-add-force)) |
| `rssify list` | Registered sites, sections, schedule, last scrape, item count |
| `rssify scrape <site> [section] [--force]` | Manual scrape now |
| `rssify serve [--port] [--host]` | HTTP server + in-process scheduler |
| `rssify remove <site> [section] [--purge]` | Unregister a whole site or section (keeps `data/` unless `--purge`) |
| `rssify delete-article <site> <hash>` | Delete exactly one stored article and all of its artifacts |
| `rssify delay <site> [lower upper]` | View or set a site's random scrape-delay band in seconds |
| `rssify reprofile <site>` | Re-probe a site and update its auto-adaptive extraction profile |
| `rssify sitemap refresh <site> [--sitemap-url <url>]... [--dry-run]` | Read the site's robots.txt once on demand and add its advertised `Sitemap:` URLs to the existing feed's sitemap inventory as unselected candidates for Admin selection — the explicit opt-in for feeds registered before the add-time robots capture; `--sitemap-url` saves explicit URLs instead, `--dry-run` previews without writing |
| `rssify reprocess <site>` | Re-clean stored items from saved raw HTML (no re-scrape) — refreshes content/date after extraction fixes; for a YouTube channel it instead refreshes premature video items in place from their transcripts (see [YouTube channels](#youtube-channels-transcript--llm-summary)) |
| `rssify logs <site> [--tail N]` | Recent scrape runs + log lines |
| `rssify config show / config set <key> <value>` | Edit config; secret values (`*.api_key`, `admin.password`) write to `.env` (writing `admin.password` is refused while process `ADMIN_PASSWORD` is defined) |

To delete one article, copy its 40-character `<hash>` from the `cleaned` link
on `/` or `/feed/<site>/articles`, then run:

```sh
rssify delete-article <site> <hash>
```

This dedicated command removes only that article's database row and its
cleaned, raw, and metadata files. It does not alter the site, sections,
schedule, or configuration. `rssify remove` retains its existing whole-site or
section meaning.

`rssify reprocess <site> --refetch` atomically replaces each existing capture
file at the same path and restores the previous files on handled failures;
readers can briefly observe new files with the old database row between the
rename and metadata commit, and process termination during a refresh is not
crash-recovered. For an existing capture, replacement is also refused when the
fetched target fails, its document base or declared story no longer matches the
stored article, or the cleaned result is a paywall/access-wall/footer stub.
Replacement is limited to supported local Linux filesystems and basic mode-only
access (no extended POSIX ACLs), preserves owner/group/mode, and requires direct
`security.*` attributes to remain unchanged. The check requires Linux with
`getfacl`/`getfattr` (provided by the `acl` and `attr` packages in the Docker
image); replacement is refused for unsupported/indeterminate storage, unreadable
or changed security attributes, or when equivalence cannot be established
(including on native macOS).

## robots.txt at add time (`rssify add --force`)

`rssify add` checks the target's `robots.txt` **before** it discovers or
registers anything: it fetches `<origin>/robots.txt` with the same user agent
the crawler actually sends (`backends.plain.user_agent`, or the built-in
default) and evaluates the URL you passed (path plus query) against the rules
that apply to it. It also follows the added URL's redirect chain and checks the
`robots.txt` of every origin/path the crawler would land on; a denial at any
hop refuses the add. A leading UTF-8 BOM, patterns with `*`/`$`, and large
robots.txt bodies (capped at 500 KiB) are handled without backtracking.

* **Disallowed** — an explicit applicable rule refuses the add. Only rule
  groups whose `User-agent` is `*` or matches the crawler's user agent are
  considered; among the matching rules the longest (most specific) pattern
  wins, `*` acts as a wildcard, and a trailing `$` anchors the path. An
  exact tie resolves to allow:

  ```sh
  rssify add https://example.com/section
  # add failed: refusing to add https://example.com/section: robots.txt at
  # https://example.com/robots.txt disallows crawling this path (matching
  # rule: Disallow: /section). Pass --force to add the site anyway …
  ```

  Pass `--force` to add the site anyway. The override is **add-time only** —
  it is not stored anywhere, and it changes nothing about runtime fetching:

  ```sh
  rssify add https://example.com/section --force
  ```

* **No robots file** (404/410) — the site declares no crawl restrictions; the
  add proceeds. This is logged differently from an unreachable file so a
  missing file is never confused with a broken one.
* **Unavailable** (network error, timeout, server or auth error status) — the
  restrictions are unknown; a refusal cannot be concluded from that, so the
  add proceeds with a warning.

The gate runs exactly once per `add` (new-domain and section adds alike),
before any index fetch, module write, or database row — a denied add leaves no
partial registration behind. The explicit `youtube-channel` source is exempt:
it consumes the channel's official Atom feed, not scraped pages. Runtime
scraping, the fetch cascade, and feed discovery never consult robots.txt —
this check exists solely to keep `rssify add` from registering a site that has
asked crawlers not to touch it.

The same robots.txt response also carries the site's advertised sitemap
locations: every `Sitemap:` directive the check reads (across the whole
redirect chain) is captured, and `add` persists the valid URLs under the site
config's `discovery.sitemaps`; the add-time sitemap inventory includes them
alongside the conventional probe locations, and later runs read the persisted
list — robots.txt itself is never fetched at crawl time. A denied add with
`--force` keeps the captured hints too.

Feeds registered before this capture existed — or whose robots.txt changed
afterwards — can opt in explicitly: `rssify sitemap refresh <site>` reads the
site's robots.txt **once on demand**, displays the advertised `Sitemap:`
URLs, and saves them to the existing feed under the same `discovery.sitemaps`
key (site/section IDs, articles, feed URLs, unrelated settings, and existing
selections are all preserved; the refreshed URLs join the inventory as
unselected candidates). `--dry-run`
previews without writing, and `--sitemap-url <url>` (repeatable) saves explicit
URLs instead of reading robots.txt. A failed or empty read never erases valid
persisted hints, and discovery modules that cannot use sitemap hints (the
`youtube-channel` source, Google Alerts topics) are refused with a clear message
before anything is fetched or written. An explicit refresh never approves a
source on your behalf: refreshed advertised URLs appear in the per-feed
inventory as unverified/unselected and must be selected in Admin.

Admin → feed → Extraction config lists every advertised/discovered sitemap
source with its verification state, language, and content kind, plus a
"Discover / verify sources" action (a bounded inventory refresh that never
changes saved selections; newly discovered sources appear as unchecked
candidates). Global Settings → Sitemaps holds the preferred
languages (default `en, de`) for add-time auto-selection; changing them never
rewrites saved per-feed selections.

## Admin dashboard (`/admin`)

`rssify serve` mounts a password-protected settings dashboard. To manage the
password in Dokploy, set `ADMIN_PASSWORD` in the service's process environment;
after adding, changing, or removing it, recreate or redeploy the container with
the updated environment. A defined process
value overrides `ADMIN_PASSWORD` in `.env`; an empty process value disables
sign-in rather than falling back to the file. Settings and the CLI cannot
change an environment-managed password.

If `ADMIN_PASSWORD` is unset in the process environment, set the initial file
password with `rssify config set admin.password <password>`. A signed-in
operator can change it on the Settings page by entering the current password
and a confirmed new one; the change applies immediately, keeps the current
sign-in, and signs out every other session. Sessions are in memory and
expire after 12 h without activity. The session cookie is
marked `Secure` on https requests and whenever `server.public_url` is https
(`X-Forwarded-Proto` is not trusted). v1 ships without login-attempt
throttling, so an internet-exposed dashboard is expected to sit behind a trusted
network or a reverse proxy that provides rate limiting.

The feeds overview shows each feed's last known status plus a one-line run
summary (for example `partial: 4 out of 5 successfully retrieved or parsed`);
individual article URLs and parse errors stay on that feed's Activity tab.
Every feed row on the dashboard and the Activity tab has a **Scrape now**
button that launches that feed's scrape in the background without waiting for
its schedule; a launch while the same feed is already being scraped reports
that it is already running, and the started run appears in the Activity tab's
runs table after a Refresh.

The Activity tab also lists the feed's recent articles with a per-article
**Delete** control. Each delete opens a confirmation dialog; the confirmed
request must carry the article's hash as an explicit confirmation — a missing
or mismatched confirmation deletes nothing. A confirmed delete removes that
one article and its stored files (the same path as `rssify delete-article`);
there is no bulk delete in the dashboard.

The Feeds dashboard has an **Add a feed** form. For **Website**, it uses
`rssify add` (no separate discovery path): the add-time
robots.txt gate runs first, and a URL its robots.txt disallows is refused
unless the explicit, unchecked-by-default override checkbox is set (the
override is add-time only and never stored; runtime fetching never consults
robots.txt). Auto-discovery and the dry run then validate the site before
anything is committed. The registration runs in the background: progress
lines show below the form, a committed feed reloads the page into the table,
and a failed add reports the service's own failure message with nothing
registered. Only one background add runs at a time: another website or
YouTube submission while an add is active (including an alias) is reported as
already running and starts nothing; after it finishes the next submission
starts normally. The dashboard add also emits structured progress and outcome
records to RSSify's application logger (visible in Docker container logs and
`logs/rssify.log`): each phase and any failure reason (including the phase and
bounded HTTP or validation cause) is stated in the log message itself. These
records are redacted to avoid exposing the submitted URL, feed name, provider
response bodies, or other free-form details.

- **YouTube channel:** Enter a feed name and a channel page in the form
  `https://www.youtube.com/@handle` or `https://www.youtube.com/channel/UC…`.
  This uses the same channel registration as `rssify add`. Video, playlist
  and raw Atom URLs are not accepted.
- **Google Alerts:** Create or edit an alert, open **Show options**, choose
  **RSS feed** under **Deliver to**, save the alert, and copy the RSS icon's
  link. Enter a topic name and that Atom URL. Alerts URLs submitted under
  **Website** are rejected with guidance to choose **Google Alerts**. This
  uses `rssify gnews add` registration and keeps the source URL out of
  RSSify's public pages and logs; the CLI registers a topic with
  `rssify gnews add <topic> <feed-url>`, and `rssify add` refuses private
  Google Alerts feed URLs. After registering the first topic, use
  **Scrape now** for its first fetch; restart RSSify to pick up the schedule
  for a newly created Google Alerts feed. Google News RSS URLs are not
  supported.

It edits non-secret global settings (applied after a server restart) and
per-feed settings (applied at the next scrape; schedules re-arm on restart).
`server.host`, `server.port`, `server.domain`, `storage.data_dir` and
`storage.db_path` have no admin controls or endpoints in v1: change them in
`config.yaml` or with `rssify config set` (host and port can also be overridden
at startup as described above). Credentials stay in `.env`, except that process
`ADMIN_PASSWORD` overrides the admin password and disables Admin and CLI
password changes; the dashboard can *replace* the
camofox access key and the Firecrawl API key (masked inputs — stored in
`.env` with a `${CAMOFOX_ACCESS_KEY}` / `${FIRECRAWL_API_KEY}` reference kept
in `config.yaml`, never echoed back or logged; leaving them blank keeps the
current value) and can edit each configured LLM endpoint's definition (base URL,
model, per-endpoint timeout, API key — a typed key is stored in `.env` — in the
variable the endpoint's `api_key` already references, else
`LLM_<NAME>_API_KEY` — and `config.yaml` keeps that `${VAR}` reference). Adding, removing, or renaming LLM
endpoints — and their names — stays a `config.yaml` edit, since the names
are referenced by the per-feed and global endpoint order.

`admin` is a reserved identifier for new feeds and sections. If an existing feed
is named `admin`, or a feed `public` has a section `admin`, the dashboard stays
disabled so that feed's URLs keep working, and `rssify serve` logs a warning.

## Self-adaptive extraction (no per-site code)

Every site has a totally different layout, so RSSify **realizes on its own where the
data is** instead of requiring a hand-written template. A generic extractor
(`src/extract/`) looks in all the places a site might hide its articles and scores
what it finds by how “article-like” it is:

* **`<a href>` anchors** — headline-looking link text, URL date pattern (`/2026/08/12/`)
* **Embedded JSON** (`__NEXT_DATA__` etc.) — objects carrying a `uri`/`url` + `title` + `date`
* **JSON-LD** (`ItemList`, `NewsArticle`, …) — structured lists of articles

When you `rssify add <url>`, RSSify fetches the page, auto-detects which of these the
site uses, and writes a thin generic module + a small per-site **profile** in
`config_json` (e.g. `extract.mode = "embedded-json"`). When generic discovery
cannot cover the site (no article candidates), the add fails with an actionable
error — nothing is registered.

Extraction **quality is measured on every scrape** (fraction of parsed articles with a
real body and a real date). If it drops below threshold on a generic site, RSSify
**re-probes and updates the profile automatically** (`rssify reprofile <site>` does it
manually). The per-site profile lives in the DB `config_json`:

```jsonc
{
  "template": "generic",
  "extract": { "mode": "embedded-json", "max": 12, "enginePriority": ["plain", "camofox"] }
}
```

## Extraction-quality safeguards

The 2026-09 extraction-quality audits (150-article Camofox recheck + prior
expanded audit) identified the failure classes these safeguards address:

* **Junk-body gate** (`src/quality.ts`): marker- and structure-based detection
  of JavaScript-gate notices, playback-error stubs, consent-only bodies,
  copyright/footer plates, subscription-offer walls and nav-only fragments.
  A junk verdict (like a near-empty body) advances the fetch cascade to the
  next configured engine; when every engine is exhausted the last body is
  stored and flagged weak — content is never silently dropped. Detection is
  marker/structure only, never source-similarity (some aggregators rewrite or
  translate article text, so faithful captures can legitimately differ).
* **Sibling-story protection** (`src/clean.ts`): on multi-story pages, a
  longer unrelated article with its own headline is never published under the
  expected story's title. A story conflict rejects that extraction and lets
  the fetch cascade try the next configured engine; if none yields a matching
  story, the mismatched item is not stored.
* **Source-URL blacklist** (`defaults.url_blacklist`, default
  `[youtube.com, youtu.be]`): candidates whose URL — or canonical URL after a
  redirect — matches a host pattern are skipped BEFORE any fetch and never
  persisted. Host patterns match the host and every subdomain; an entry may
  carry a path prefix (`"youtube.com/shorts"`) to narrow the match. Every
  skip is logged with the matched entry. Per-site override:
  config_json `{"extract": {"urlBlacklist": []}}` (empty array disables
  blacklisting for that site).
* **Non-article URL-pattern filter** (`defaults.skip_url_patterns`, default
  `[]`): narrow wildcard patterns (`*` = any run of characters) matched
  against `<host><pathname>` — for quote/chart/report-landing URL shapes
  (e.g. `cnbc.com/quote/*`, `en.macromicro.me/charts/*`) without banning the
  whole host. Per-site override: config_json `extract.skipUrlPatterns`.
* **Boilerplate trimming** (`defaults.boilerplate_markers`): recurring
  consent banners, "Preferred Sources" widgets, "Advt" ad labels, app
  promos, © footer plates and related-content tails are removed from the
  cleaned article when they appear as SHORT blocks (< 600 chars, < half the
  document text) — long article text is never touched. Per-site override:
  config_json `extract.boilerplateMarkers` (empty array disables).
* **og:image hero recovery** (`withHeroImage`): when a cleaned article has no
  in-body image but the source declares og:image/JSON-LD image, the image is
  restored as a hero figure (http(s) URLs only). Text-only feeds strip it at
  serve time as usual; `rssify reprocess` applies the same rule.

## YouTube channels (transcript → LLM summary)

A YouTube channel is a first-class source type: `rssify add` recognizes a
channel URL, resolves its `UC…` id, and polls the channel's **native Atom feed**
(`https://www.youtube.com/feeds/videos.xml?channel_id=UC…`) on the normal
schedule — no YouTube Data API key.

```sh
# Channel page (URL or @handle page) — an explicit display name is required:
rssify add https://www.youtube.com/@MrBeast -n MrBeast
rssify list
```

For each new video RSSify fetches the **keyless timedtext transcript** (watch
page → `ytInitialPlayerResponse` → caption tracks → `json3`), asks a configured
**OpenAI-compatible LLM** for a full multi-paragraph summary in the video's
spoken/default audio language (an explicit language override still wins), and
falls back to the video's own `media:description` whenever the transcript or
every LLM endpoint is unavailable.

A video that is not playable yet — an upcoming premiere/stream, or one whose
transcript is still being generated — is **not indexed at all**: RSSify defers
it and retries on later scrapes, so an item never appears without its video
context (a scheduled stream's feed date is its announcement date, days before
the broadcast). When a description-only item was published before its
transcript existed (or before an LLM endpoint was configured), the summary is
written into that **same** item in place — no duplicate and no removal —
automatically on later scrapes, or on demand with
`rssify reprocess <site>`.

The result is an ordinary RSSify item: the video is the link, the summary is
the body, and the thumbnail is the article hero. Items show up in both the RSS
feed and the cleaned article view like any other article.

A single-video or otherwise unsupported YouTube URL is rejected — pass the
channel page (or its `@handle`). Re-adding the same channel reports the existing
feed instead of creating a duplicate site.

### LLM endpoints (`backends.llm` + `defaults.llm`)

Named endpoints are declared under `backends.llm` and ordered by
`defaults.llm.priority` (default: local vLLM first, OpenRouter as failover).
The first working endpoint wins; a transport error, non-2xx, non-JSON, or empty
response advances to the next one.

```yaml
backends:
  llm:
    - name: vllm
      base_url: http://127.0.0.1:8000/v1
      model: your-local-model
    - name: openrouter
      base_url: https://openrouter.ai/api/v1
      api_key: ${OPENROUTER_API_KEY}   # key lives in .env
      model: openai/gpt-4o-mini

defaults:
  llm:
    priority: [vllm, openrouter]   # endpoint order (failover)
    language: auto                 # auto = the video's spoken/default audio language; or 'de', 'en', …
    request_timeout_ms: 120000
```

`backends.llm: []` disables summarization entirely (every video then falls back
to its description).

Per feed, override the order and/or language in the site's `config_json`:

```jsonc
{ "llm": { "priority": ["openrouter", "vllm"], "language": "de" } }
```

## Politely pacing requests (`scrape_delay`)

Sites rate-limit scrapers, so RSSify can insert a **random delay** between requests
per site, within a lower/upper band (seconds). This lets you find and stay under a
site's limit.

* **Per site** (recommended):
  ```sh
  rssify delay forbes-digital-assets 15 30      # sleep a random 15–30s before each request
  rssify delay forbes-digital-assets            # show current band + where it's set
  ```
  This is stored in the site's `config_json` (`scrape_delay`), overriding the instance default.
* **Instance default** (`config.yaml`):
  ```yaml
  defaults:
    scrape_delay: { lower_sec: 0, upper_sec: 0 }   # 0 = no delay
  ```

Each request logs the applied delay, latency, and byte size (`rate-limit: ...`). If a
request looks **throttled** (403/429/503/529 or a `rate-limit`/`Retry-After` message) it
logs a **warning** advising you to raise the band — that's the signal that tells you
where the site's scraping limit is.

## Layout

```
config.yaml             # backends, defaults (secrets live in .env)
.env                    # secrets (never committed)
sites/<site>.ts         # per-site scraper modules (+ .config.json); the app ships
                       # sites/googlenews.ts + sites/youtube-channel.ts
data/state.sqlite       # registry & items (SQLite)
data/<site>/<hash>.html # cleaned main-content HTML (the content artifact)
data/<site>/<hash>.raw.html # raw page HTML saved alongside (defaults.store_raw) so
                       # `rssify reprocess <site>` can re-clean without re-scraping
data/<site>/<hash>.meta.json # optional sidecar metadata
logs/rssify.log         # structured (pino) logs
src/                    # the app (config, db, backends, scraper, scheduler, server, cli)
```

## Backends (pluggable adapter layer)

- `camofox` — stealth Firefox REST API (raw page HTML; app cleans it).
- `firecrawl` — cloud or self-hosted (article fetches — including fallbacks and `reprocess --refetch` — request raw HTML for the same local extraction as `plain`; discovery keeps its existing request shape).
- `plain` — plain `fetch` + Readability for simple/static pages.
- `llm` — named OpenAI-compatible `/chat/completions` endpoints (local vLLM,
  OpenRouter, …) used by the `youtube-channel` source type to summarize video
  transcripts; see [YouTube channels](#youtube-channels-transcript--llm-summary).

Engines are tried in priority order per article page (see the fetch cascade
above); discovery stays on the primary engine.

New engines are added by writing an adapter in `src/backends/` and exposing it
via `buildBackends`; scheduler/modules/feeds stay untouched.

## Workspace / generated files

`data/`, `logs/`, `.env`, `node_modules/`, and generated `sites/*` files are
git-ignored — scraper modules and content are environment-specific
per-installation. Only the app-shipped `sites/googlenews.ts` and
`sites/youtube-channel.ts` are tracked.

# Testing RSSify

RSSify uses the Node.js built-in `node:test` runner and `node:assert/strict`; no new test framework, coverage package, or other dependency is required. The suite runs TypeScript directly on the supported Node 25 runtime.

## Run locally

```sh
npm ci                 # first checkout or after lockfile changes
npm run typecheck
npm test
```

The refetch replacement tests require Linux with `getfacl`/`setfacl` from the
`acl` package and `getfattr` from the `attr` package (`sudo apt-get install acl
attr`), as provisioned by the CI workflow and the Docker image. Native macOS replacement is refused without that ACL
probe, so run these tests on Linux or in the container.

`npm test` sets `TZ=UTC` so cron and date assertions are deterministic and unsets any inherited `ADMIN_PASSWORD` so file-mode admin tests use their temporary fixtures. Tests use temporary directories and in-memory/mock HTTP boundaries. They do not read the repository's `.env`, `config.yaml`, `data/`, or logs, make external network calls, or leave state behind.

## Optional live article comparison

```sh
RSSIFY_TEST=1 RSSIFY_TEST_LIVE=1 TZ=UTC node --test test/paypers-live.test.ts
```

This read-only check fetches The Paypers article and its stored RSSify view once, replays the live publisher HTML through the real Firecrawl raw-HTML ingest and article-render path with a mocked provider response (no paid calls), and compares ordered normalized editorial blocks (including link and image placement) directly against the fetched RSSify reference. Separately labeled assertions also check the same output against a frozen editorial drift baseline. It is skipped in the default offline suite. Publisher changes, access failures, and extraction regressions can all make the live check fail; inspect the difference before updating the reference. The offline Firecrawl regression uses synthetic HTML and a mocked provider response.

## Extending the suite

- Add a `test/*.test.ts` file using `test()` from `node:test` and strict assertions.
- Prefer testing exported pure helpers directly. Use injected backend objects for scraper tests rather than network calls.
- For persistence and route tests, use `makeTempDir()` / `openTempDb()` from `test/helpers.ts`; close databases and remove temporary directories in `finally` blocks.
- Keep route tests at the Hono `app.request()` boundary. This exercises HTTP status, headers, and response bodies without binding a port.
- Include malformed input, missing records, empty input, Unicode, and cleanup/isolation cases where they are relevant.
- If a test needs a new seam, keep it behavior-preserving and document the reason in the source comment.

The GitHub Actions workflow runs `npm ci`, `npm run typecheck`, and `npm test` on Node 25 for pushes and pull requests.

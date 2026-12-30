/**
 * Add-time robots.txt gate for `rssify add` (politeness check; the same
 * response also supplies advertised sitemap locations, never runtime fetching).
 *
 * Before any discovery or registration side effect, `add` fetches the
 * target's `<origin>/robots.txt` with the ACTUAL crawler user agent
 * (`crawlerUserAgent`) and evaluates the requested URL's path+query against
 * it. It also follows the added URL's redirect chain and checks each origin
 * the crawler would land on (add-time only):
 *
 *  - `denied`    — an explicit applicable rule disallows the path. `add`
 *                  refuses the site unless the caller explicitly passes
 *                  `--force` (add-time override only; nothing is persisted).
 *  - `allowed`   — the file exists and no applicable rule disallows the
 *                  path (or a more specific Allow wins).
 *  - `no-file`   — 404/410: the site declares no restrictions. Distinct
 *                  from `unavailable`; both proceed, but they are logged
 *                  and typed differently so a missing file is never
 *                  confused with an unreachable one.
 *  - `unavailable` — network error, timeout, or a server/auth error status:
 *                  restrictions are UNKNOWN. A refusal cannot be concluded
 *                  from this, so the add proceeds with a warning.
 *
 * Rule evaluation honors explicit applicable rules only: a rule group
 * applies when its `User-agent` field is `*` or case-insensitively matches
 * the crawler user agent (pragmatic substring match — product tokens like
 * `rssify-bot` match a configured UA carrying that token). Among the
 * matching Allow/Disallow rules the most specific one (longest pattern)
 * wins; an exact specificity tie resolves to Allow. `*` is a wildcard for
 * any run of characters, a trailing `$` anchors the end of the path, and
 * an empty `Disallow:` value allows everything (RFC 9309 §2.2.2).
 *
 * Scope: this gate runs ONLY at add time. Runtime scraping, the fetch
 * cascade, and feed discovery never consult robots.txt (see README →
 * "robots.txt at add time"). The explicit `rssify sitemap refresh` command
 * is the only other reader: it fetches robots.txt once on demand for feeds
 * registered before the add-time capture existed (src/sitemap-refresh.ts).
 * The explicit `youtube-channel` source type is exempt: it consumes the
 * channel's official Atom feed, not scraped pages.
 *
 * The same add-time fetch also harvests the file's `Sitemap:` directives
 * (`parseSitemapDirectives` → `checkAddRobots().sitemaps`): `add` persists
 * them under the site config's `discovery.sitemaps` and discovery consumes
 * them — robots.txt itself is never re-fetched at crawl time.
 */

import type { AppConfig } from './config.ts';
import { DEFAULT_PLAIN_USER_AGENT } from './backends/plain.ts';
import { normalizeUrl } from './util.ts';

/** Bounded budget for the robots.txt fetch — a tiny file, so the politeness
 *  check never inherits the 60 s page-fetch timeout of the plain engine. */
export const ROBOTS_TIMEOUT_MS = 10_000;

/** Maximum robots.txt body bytes we fetch and parse (RFC 9309 §2.5's 500 KiB
 *  parsing limit). Anything beyond the cap is ignored. */
export const MAX_ROBOTS_BYTES = 500 * 1024;

const MAX_REDIRECT_HOPS = 20;

/** One `Allow:`/`Disallow:` line of a parsed robots.txt. */
export interface RobotsRule {
  kind: 'allow' | 'disallow';
  /** Raw path pattern (may contain `*` wildcards and a trailing `$`). */
  path: string;
}

/** A parsed rule group: the `User-agent` fields it applies to + its rules. */
export interface RobotsRuleGroup {
  agents: string[];
  rules: RobotsRule[];
}

/** Outcome of the add-time robots check for one URL. */
export type RobotsCheckResult =
  | { status: 'allowed'; robotsUrl: string; rule: RobotsRule | null }
  | { status: 'denied'; robotsUrl: string; rule: RobotsRule }
  | { status: 'no-file'; robotsUrl: string }
  | { status: 'unavailable'; robotsUrl: string; reason: string };

/**
 * The add-time robots check result PLUS the sitemap URLs every robots.txt
 * fetched during the check advertised (`Sitemap:` directives). `add`
 * persists them for discovery; runtime discovery reads the persisted list
 * and never re-fetches robots.txt.
 */
export type RobotsCheckWithSitemaps = RobotsCheckResult & {
  /** Valid http(s) `Sitemap:` URLs from every robots.txt fetched along the
   *  check (redirect-chain origins included), deduped, in document order.
   *  Empty when no file was readable or none advertised a sitemap. */
  sitemaps: string[];
};

export interface CheckAddRobotsOptions {
  /** Optional Add pacing, applied before the per-request timeout starts. */
  beforeRequest?: (url: string) => Promise<unknown>;
  /** Optional synchronous pre-dispatch guard run in the same turn as fetch. */
  beforeDispatch?: (url: string) => void;
  /** The URL being added — its origin hosts robots.txt, its path+query
   *  (and each redirect target along its chain) is matched against the
   *  rules. */
  url: string;
  /** The actual crawler user agent (see `crawlerUserAgent`). */
  userAgent: string;
  timeoutMs?: number;
  /** Injection seam for tests (defaults to the global fetch). */
  fetchImpl?: typeof globalThis.fetch;
}

/** The user agent rssify actually crawls with: the configured plain-backend
 *  UA, or the built-in default when none is set (same resolution the plain
 *  engine itself applies when sending requests). */
export function crawlerUserAgent(config: AppConfig): string {
  return config.backends.plain.user_agent || DEFAULT_PLAIN_USER_AGENT;
}

/** Strip a trailing `#` comment from one robots.txt line. */
function stripComment(line: string): string {
  const hash = line.indexOf('#');
  return hash === -1 ? line : line.slice(0, hash);
}

/**
 * Parse robots.txt text into rule groups. Comments and blank lines are
 * skipped; lines without a `:` are malformed and ignored; unknown fields
 * (`Crawl-delay`, `Sitemap`, …) are ignored for allow/deny purposes.
 * Consecutive `User-agent:` lines form ONE group; a `User-agent:` line
 * after rules starts a new group. `Allow:`/`Disallow:` lines before any
 * `User-agent:` belong to no group and are ignored. An empty `Disallow:`
 * value is normalized to an allow-all rule (RFC 9309 §2.2.2).
 */
export function parseRobotsTxt(text: string): RobotsRuleGroup[] {
  const groups: RobotsRuleGroup[] = [];
  let current: RobotsRuleGroup | null = null;
  let sawRuleInCurrent = false;
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!current || sawRuleInCurrent) {
        current = { agents: [], rules: [] };
        groups.push(current);
        sawRuleInCurrent = false;
      }
      current.agents.push(value);
    } else if (field === 'allow' || field === 'disallow') {
      if (!current) continue; // rules without a user-agent group: ignored
      sawRuleInCurrent = true;
      current.rules.push({ kind: field === 'allow' ? 'allow' : 'disallow', path: value });
    }
    // Any other field (crawl-delay, sitemap, noindex, …) is ignored.
  }
  // Empty Disallow values allow everything; empty Allow values are
  // allow-all too. Normalize both to an allow rule with the empty pattern.
  for (const group of groups) {
    for (const rule of group.rules) {
      if (rule.path === '') rule.kind = 'allow';
    }
  }
  return groups;
}

/** True when a rule group applies to the given user agent: any of its
 *  `User-agent` fields is `*` or a case-insensitive substring of the UA
 *  (so product tokens like `rssify-bot` match `rssify-bot/1.0`). */
export function groupAppliesToUserAgent(group: RobotsRuleGroup, userAgent: string): boolean {
  const ua = userAgent.toLowerCase();
  return group.agents.some((agent) => {
    const token = agent.trim().toLowerCase();
    if (!token) return false;
    if (token === '*') return true;
    return ua.includes(token);
  });
}

/**
 * Match one robots.txt path pattern against a URL path (pathname + query).
 * `*` is a wildcard for any run of characters; a trailing `$` anchors the
 * end of the target; otherwise the pattern is a prefix match (so
 * `Disallow: /admin` also covers `/admin/x`). Malformed empty patterns
 * match everything. Uses segment matching rather than a backtracking
 * regex so attacker-controlled patterns stay linear.
 */
export function patternMatchesPath(pattern: string, path: string): boolean {
  if (!pattern) return true;
  const target = path || '/';
  const anchored = pattern.endsWith('$');
  const core = anchored ? pattern.slice(0, -1) : pattern;
  const parts = core.split('*');
  if (parts.length === 1) {
    return anchored ? target === parts[0] : target.startsWith(parts[0]);
  }
  let pos = 0;
  const startsWithStar = core.startsWith('*');
  if (!startsWithStar) {
    if (!target.startsWith(parts[0])) return false;
    pos = parts[0].length;
  }
  const endsWithStar = core.endsWith('*');
  const needSuffix = anchored && !endsWithStar;
  const endIdx = needSuffix ? parts.length - 1 : parts.length;
  for (let i = 1; i < endIdx; i++) {
    const segment = parts[i];
    if (!segment) continue;
    const at = target.indexOf(segment, pos);
    if (at === -1) return false;
    pos = at + segment.length;
  }
  if (needSuffix) {
    const last = parts[parts.length - 1];
    const lastStart = target.length - last.length;
    if (lastStart < pos) return false;
    if (!target.endsWith(last)) return false;
  }
  return true;
}

/**
 * Decide one pathname against the parsed groups for one user agent.
 * Only groups applicable to the UA contribute rules; among the matching
 * Allow/Disallow rules the most specific one (longest pattern) wins, and
 * an exact tie resolves to Allow. No matching rule at all → allow.
 */
export function decideRobots(
  groups: RobotsRuleGroup[],
  userAgent: string,
  pathname: string,
): { allowed: boolean; rule: RobotsRule | null } {
  const matches: { rule: RobotsRule; specificity: number }[] = [];
  for (const group of groups) {
    if (!groupAppliesToUserAgent(group, userAgent)) continue;
    for (const rule of group.rules) {
      if (patternMatchesPath(rule.path, pathname)) {
        matches.push({ rule, specificity: rule.path.length });
      }
    }
  }
  if (!matches.length) return { allowed: true, rule: null };
  matches.sort((a, b) => b.specificity - a.specificity);
  const top = matches.filter((m) => m.specificity === matches[0].specificity);
  const winner = top.find((m) => m.rule.kind === 'allow') ?? top[0];
  return { allowed: winner.rule.kind === 'allow', rule: winner.rule };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface OriginRobots {
  status: 'rules' | 'no-file' | 'unavailable';
  robotsUrl: string;
  groups?: RobotsRuleGroup[];
  /** Valid `Sitemap:` URLs this file advertises (rules status only). */
  sitemaps?: string[];
  reason?: string;
}

async function readTextCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
      if (total >= maxBytes) {
        truncated = true;
        break;
      }
    }
  } finally {
    if (truncated) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!chunks.length) return '';
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function loadOriginRobots(
  origin: string,
  opts: CheckAddRobotsOptions,
  fetchFn: typeof globalThis.fetch,
): Promise<OriginRobots> {
  const robotsUrl = `${origin}/robots.txt`;
  if (opts.beforeRequest) await opts.beforeRequest(robotsUrl);
  opts.beforeDispatch?.(robotsUrl);
  let res: Response;
  try {
    res = await fetchFn(robotsUrl, {
      headers: {
        'user-agent': opts.userAgent,
        accept: 'text/plain,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs ?? ROBOTS_TIMEOUT_MS),
    });
  } catch (e) {
    return { status: 'unavailable', robotsUrl, reason: `fetch failed: ${errorMessage(e)}` };
  }
  if (res.status === 404 || res.status === 410) return { status: 'no-file', robotsUrl };
  if (!res.ok) return { status: 'unavailable', robotsUrl, reason: `HTTP ${res.status}` };
  let text: string;
  try {
    text = await readTextCapped(res, MAX_ROBOTS_BYTES);
  } catch (e) {
    return { status: 'unavailable', robotsUrl, reason: `body read failed: ${errorMessage(e)}` };
  }
  return { status: 'rules', robotsUrl, groups: parseRobotsTxt(text), sitemaps: parseSitemapDirectives(text) };
}

/**
 * Extract the `Sitemap:` directives of a robots.txt as valid absolute
 * http(s) URLs (normalized, deduped, document order). Each directive line
 * carries one URI (RFC 9309); the field is case-insensitive, literal commas
 * inside a URL are preserved, and comment-stripped invalid values, embedded
 * whitespace, and non-http schemes are dropped — only usable sitemap
 * locations remain. The allow/deny evaluation itself ignores these lines
 * entirely (RFC 9309 gives `Sitemap:` no rule semantics).
 */
export function parseSitemapDirectives(text: string): string[] {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of body.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    if (field !== 'sitemap') continue;
    const candidate = line.slice(colon + 1).trim();
    if (!candidate || /\s/.test(candidate)) continue;
    let u: URL;
    try {
      u = new URL(candidate);
    } catch {
      continue; // not an absolute URL — unusable as a sitemap location
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    const norm = normalizeUrl(u.href);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/**
 * Fetch robots.txt for the URL being added — with the actual crawler user
 * agent — and evaluate the URL's path+query against it. Follows the
 * added URL's redirect chain (manual redirects, bounded) and checks the
 * robots.txt of every origin/target the crawler would land on. The fetch
 * is a bounded, add-time-only HTTP request; it never goes through the
 * scraping engine cascade. Every readable robots.txt on the way also
 * contributes its `Sitemap:` directives to the result.
 */
export async function checkAddRobots(
  opts: CheckAddRobotsOptions,
): Promise<RobotsCheckWithSitemaps> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const sitemaps: string[] = [];
  const seenSitemaps = new Set<string>();
  const collectSitemaps = (list: string[] | undefined): void => {
    for (const s of list ?? []) {
      if (seenSitemaps.has(s)) continue;
      seenSitemaps.add(s);
      sitemaps.push(s);
    }
  };
  let parsed: URL;
  try {
    parsed = new URL(opts.url);
  } catch {
    return {
      status: 'unavailable',
      robotsUrl: opts.url,
      reason: 'the URL could not be parsed',
      sitemaps: [],
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      status: 'unavailable',
      robotsUrl: `${parsed.origin}/robots.txt`,
      reason: 'only http(s) URLs are checked',
      sitemaps: [],
    };
  }

  const originCache = new Map<string, OriginRobots>();
  const results: RobotsCheckResult[] = [];
  const seen = new Set<string>();
  let current = parsed;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (seen.has(current.href)) break;
    seen.add(current.href);
    let originRobots = originCache.get(current.origin);
    if (!originRobots) {
      originRobots = await loadOriginRobots(current.origin, opts, fetchFn);
      originCache.set(current.origin, originRobots);
    }
    collectSitemaps(originRobots.sitemaps);
    const target = `${current.pathname || '/'}${current.search}`;
    if (originRobots.status === 'rules') {
      const decision = decideRobots(originRobots.groups ?? [], opts.userAgent, target);
      if (!decision.allowed) {
        return { status: 'denied', robotsUrl: originRobots.robotsUrl, rule: decision.rule!, sitemaps: [...sitemaps] };
      }
      results.push({ status: 'allowed', robotsUrl: originRobots.robotsUrl, rule: decision.rule });
    } else if (originRobots.status === 'no-file') {
      results.push({ status: 'no-file', robotsUrl: originRobots.robotsUrl });
    } else {
      results.push({
        status: 'unavailable',
        robotsUrl: originRobots.robotsUrl,
        reason: originRobots.reason ?? 'unavailable',
      });
    }

    if (opts.beforeRequest) await opts.beforeRequest(current.href);
    opts.beforeDispatch?.(current.href);
    let probe: Response;
    try {
      probe = await fetchFn(current.href, {
        headers: {
          'user-agent': opts.userAgent,
          accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? ROBOTS_TIMEOUT_MS),
      });
    } catch {
      break;
    }
    const isRedirect =
      probe.status === 301 ||
      probe.status === 302 ||
      probe.status === 303 ||
      probe.status === 307 ||
      probe.status === 308;
    const location = isRedirect ? probe.headers.get('location') : null;
    await probe.body?.cancel().catch(() => {});
    if (!location) break;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      break;
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') break;
    current = next;
  }

  const unavailable = results.find((r) => r.status === 'unavailable');
  if (unavailable) return { ...unavailable, sitemaps: [...sitemaps] };
  const noFile = results.find((r) => r.status === 'no-file');
  if (noFile) return { ...noFile, sitemaps: [...sitemaps] };
  const allowed = [...results].reverse().find((r) => r.status === 'allowed');
  return {
    ...(allowed ?? { status: 'allowed' as const, robotsUrl: `${parsed.origin}/robots.txt`, rule: null }),
    sitemaps: [...sitemaps],
  };
}

export interface FetchAdvertisedSitemapsOptions {
  /** Any http(s) URL — only its origin's robots.txt is read. */
  url: string;
  /** The actual crawler user agent (see `crawlerUserAgent`). */
  userAgent: string;
  timeoutMs?: number;
  /** Injection seam for tests (defaults to the global fetch). */
  fetchImpl?: typeof globalThis.fetch;
}

/** Outcome of one on-demand robots.txt read: the same `ok`/`no-file`/
 *  `unavailable` classification the add-time gate uses, minus the rule
 *  evaluation (this reader only harvests `Sitemap:` directives). */
export interface FetchAdvertisedSitemapsResult {
  status: 'ok' | 'no-file' | 'unavailable';
  robotsUrl: string;
  /** Valid `Sitemap:` URLs (empty unless status === 'ok'). */
  sitemaps: string[];
  /** Why the file could not be read (unavailable only). */
  reason?: string;
}

/**
 * Read ONE origin's robots.txt — a single bounded fetch with the crawler
 * user agent (no redirect-chain probing of the URL itself, unlike
 * `checkAddRobots`) — and return its advertised `Sitemap:` URLs via
 * `parseSitemapDirectives`. Used by the explicit `rssify sitemap refresh`
 * command for feeds registered before the add-time capture existed; the
 * only other robots.txt reader besides the add-time gate — crawl-time
 * discovery never calls it.
 */
export async function fetchAdvertisedSitemaps(
  opts: FetchAdvertisedSitemapsOptions,
): Promise<FetchAdvertisedSitemapsResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  let parsed: URL;
  try {
    parsed = new URL(opts.url);
  } catch {
    return {
      status: 'unavailable',
      robotsUrl: opts.url,
      sitemaps: [],
      reason: 'the URL could not be parsed',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      status: 'unavailable',
      robotsUrl: opts.url,
      sitemaps: [],
      reason: 'only http(s) URLs are read',
    };
  }
  const robots = await loadOriginRobots(parsed.origin, opts, fetchFn);
  if (robots.status === 'rules') {
    return { status: 'ok', robotsUrl: robots.robotsUrl, sitemaps: robots.sitemaps ?? [] };
  }
  if (robots.status === 'no-file') {
    return { status: 'no-file', robotsUrl: robots.robotsUrl, sitemaps: [] };
  }
  return {
    status: 'unavailable',
    robotsUrl: robots.robotsUrl,
    sitemaps: [],
    reason: robots.reason,
  };
}

export interface AddRobotsGateOptions {
  /** The URL being added (for messages). */
  url: string;
  /** The explicit `--force` override — add-time only, never persisted. */
  force?: boolean;
  /** Optional progress log (the `add` live log); warnings are pushed here. */
  log?: string[];
}

/**
 * Apply the gate decision: a `denied` result refuses the add unless
 * `--force` was explicitly passed; every other status proceeds, each with
 * its own distinct log line (missing file vs. unreachable file vs. allowed).
 */
export function enforceAddRobots(result: RobotsCheckResult, opts: AddRobotsGateOptions): void {
  const push = (line: string): void => {
    opts.log?.push(line);
  };
  if (result.status === 'denied') {
    const ruleText = `${result.rule.kind === 'disallow' ? 'Disallow' : 'Allow'}: ${result.rule.path || '(empty)'}`;
    if (opts.force) {
      push(
        `robots: WARNING ${result.robotsUrl} disallows crawling ${opts.url} (${ruleText}) — ` +
          '--force was passed, proceeding anyway (the override is add-time only)',
      );
      return;
    }
    throw new Error(
      `refusing to add ${opts.url}: robots.txt at ${result.robotsUrl} disallows crawling this path ` +
        `(matching rule: ${ruleText}). Pass --force to add the site anyway — the override is add-time ` +
        'only; runtime fetching never consults robots.txt.',
    );
  }
  if (result.status === 'unavailable') {
    push(
      `robots: WARNING could not check ${result.robotsUrl} (${result.reason}) — proceeding; ` +
        `crawl restrictions for ${opts.url} are unknown`,
    );
    return;
  }
  if (result.status === 'no-file') {
    push(`robots: no robots.txt at ${result.robotsUrl} — no crawl restrictions declared, proceeding`);
    return;
  }
  const ruleNote = result.rule
    ? ` (matching rule: ${result.rule.kind === 'disallow' ? 'Disallow' : 'Allow'}: ${result.rule.path})`
    : '';
  push(`robots: ${result.robotsUrl} allows crawling ${opts.url}${ruleNote}`);
}
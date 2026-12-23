/**
 * Add-time robots.txt gate for `rssify add` (politeness check, delivered
 * separately from sitemap discovery and from runtime fetching).
 *
 * Before any discovery or registration side effect, `add` fetches the
 * target's `<origin>/robots.txt` with the ACTUAL crawler user agent
 * (`crawlerUserAgent`) and evaluates the requested URL against it:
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
 * "robots.txt at add time"). The explicit `youtube-channel` source type is
 * exempt: it consumes the channel's official Atom feed, not scraped pages.
 */

import type { AppConfig } from './config.ts';
import { DEFAULT_PLAIN_USER_AGENT } from './backends/plain.ts';

/** Bounded budget for the robots.txt fetch — a tiny file, so the politeness
 *  check never inherits the 60 s page-fetch timeout of the plain engine. */
export const ROBOTS_TIMEOUT_MS = 10_000;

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

export interface CheckAddRobotsOptions {
  /** The URL being added — its origin hosts robots.txt, its pathname is
   *  matched against the rules. */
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
  for (const rawLine of text.split(/\r?\n/)) {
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

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * Match one robots.txt path pattern against a URL pathname. `*` is a
 * wildcard for any run of characters; a trailing `$` anchors the end of
 * the path; otherwise the pattern is a prefix match (so `Disallow: /admin`
 * also covers `/admin/x`). Malformed empty patterns match everything.
 */
export function patternMatchesPath(pattern: string, pathname: string): boolean {
  if (!pattern) return true;
  const anchored = pattern.endsWith('$');
  const core = anchored ? pattern.slice(0, -1) : pattern;
  const source = `^${core.split('*').map((part) => part.replace(REGEX_SPECIAL, '\\$&')).join('.*')}${anchored ? '$' : ''}`;
  return new RegExp(source).test(pathname || '/');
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

/**
 * Fetch `<origin>/robots.txt` for the URL being added — with the actual
 * crawler user agent — and evaluate the URL's pathname against it. The
 * fetch is a bounded, add-time-only HTTP request; it never goes through
 * the scraping engine cascade.
 */
export async function checkAddRobots(opts: CheckAddRobotsOptions): Promise<RobotsCheckResult> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  let parsed: URL;
  try {
    parsed = new URL(opts.url);
  } catch {
    return { status: 'unavailable', robotsUrl: opts.url, reason: 'the URL could not be parsed' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      status: 'unavailable',
      robotsUrl: `${parsed.origin}/robots.txt`,
      reason: 'only http(s) URLs are checked',
    };
  }
  const robotsUrl = `${parsed.origin}/robots.txt`;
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
  // No robots file (404/410) = no restrictions declared — distinct from an
  // unreachable file, which leaves the restrictions UNKNOWN.
  if (res.status === 404 || res.status === 410) return { status: 'no-file', robotsUrl };
  if (!res.ok) return { status: 'unavailable', robotsUrl, reason: `HTTP ${res.status}` };
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    return { status: 'unavailable', robotsUrl, reason: `body read failed: ${errorMessage(e)}` };
  }
  const decision = decideRobots(parseRobotsTxt(text), opts.userAgent, parsed.pathname || '/');
  return decision.allowed
    ? { status: 'allowed', robotsUrl, rule: decision.rule }
    : { status: 'denied', robotsUrl, rule: decision.rule! };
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
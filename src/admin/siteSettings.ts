/**
 * Admin dashboard — per-feed (site) settings primitives.
 *
 * Every per-feed setting lives in two places: the site's `config_json`
 * column in SQLite (per-site overrides) and the instance defaults in
 * config.yaml. The read view reports, for each setting, the stored override
 * (`value`), where it comes from (`source`), and the value scraping will
 * actually use (`effective`) — the inherit/inherit-reset model.
 *
 * Write semantics mirror the CLI commands one-for-one (same keys in
 * config_json, same clear/replace rules), so a page save and the matching
 * `rssify` command produce identical state:
 *   schedule  → sites.schedule column      (rssify schedule)
 *   delay     → config_json.scrape_delay   (rssify delay)
 *   limit     → config_json.extract.max    (rssify limit, "none" clears)
 *   follow    → config_json.extract.follow / .followDepth / .followUntil404
 *               (rssify follow on|off|until404|<depth>|none)
 *   images    → config_json.ignore_images  (rssify images on|off|none)
 *
 * `null` in a patch means "reset to the global default" (remove the
 * override); providing a value sets the override. Unrelated config_json
 * keys (e.g. a youtube-channel site's `template`/`youtube` block) are
 * preserved — only the admin's own keys are touched.
 */
import { resolveBoilerplateMarkers, type AppConfig } from '../config.ts';
import { GOOGLE_ALERTS_SITE, GOOGLE_ALERTS_TITLE } from '../googleAlerts.ts';
import { resolveSkipUrlPatterns, resolveUrlBlacklist } from '../skip.ts';
import { validateCron } from '../cron.ts';
import { llmEndpointOrder, stringList, type FieldError, type LlmOrder } from './globalSettings.ts';
import { ENGINE_NAMES, isStoredEnginePriorityInvalid, resolveEnginePriority, type EngineName } from '../engines.ts';
import {
  getSite,
  listSitemapSources,
  parseSiteConfig,
  updateSiteConfig,
  updateSiteSchedule,
  updateSiteTitle,
  updateSitemapSourceSelections,
  upsertSitemapSources,
  type Db,
  type SiteRow,
} from '../db.ts';
import {
  classifySitemapSource,
  SITEMAP_PROBE_PATHS,
} from '../extract/sitemap.ts';
import type { SitemapSourceRecord } from '../contract.ts';

export type FollowMode = 'on' | 'off' | 'until404' | 'depth' | number;

/** One setting's admin view: stored value, origin, and effective value. */
export interface SiteSetting<T> {
  value: T;
  /** 'site' = a per-site override exists; 'default' = inherited from the instance. */
  source: 'site' | 'default';
  effective: T;
}

export interface SiteSettings {
  site: string;
  title: string;
  schedule: SiteSetting<string>;
  scrapeDelay: SiteSetting<{ lowerSec: number; upperSec: number }>;
  discoverMax: SiteSetting<number>;
  follow: SiteSetting<boolean>;
  followDepth: SiteSetting<number>;
  followUntil404: SiteSetting<boolean>;
  ignoreImages: SiteSetting<boolean>;
  enginePriority: SiteSetting<EngineName[]>;
  enginePriorityInvalid: boolean;
  waitMs: SiteSetting<number>;
  storeRaw: SiteSetting<boolean>;
  adMarkers: SiteSetting<string[]>;
  paywallMarkers: SiteSetting<string[]>;
  boilerplateMarkers: SiteSetting<string[]>;
  urlBlacklist: SiteSetting<string[]>;
  skipUrlPatterns: SiteSetting<string[]>;
  llmPriority: SiteSetting<string[]>;
  llmOrder: LlmOrder;
  llmLanguage: SiteSetting<string>;
  /** All advertised/discovered sitemap sources with verification state and
   *  the saved per-feed selection. */
  sitemapSources: SitemapSourceRecord[];
}

/**
 * Per-feed patch. `null` resets a setting to the global default; a value
 * sets the per-site override. Omitted keys are untouched.
 */
export interface SiteSettingsPatch {
  /** Feed display name (sites.title column); trimmed, non-empty. */
  title?: string;
  /** 5-field cron expression (sites.schedule column). */
  schedule?: string;
  scrapeDelay?: { lowerSec: number; upperSec: number } | null;
  discoverMax?: number | null;
  /** One of the `rssify follow` actions; null = clear all follow overrides. */
  follow?: FollowMode | null;
  /** Depth for the "to depth" action; applies to the CLI `rssify follow <depth>` semantics. */
  followDepth?: number | null;
  ignoreImages?: boolean | null;
  enginePriority?: EngineName[] | null;
  waitMs?: number | null;
  storeRaw?: boolean | null;
  adMarkers?: string[] | null;
  paywallMarkers?: string[] | null;
  boilerplateMarkers?: string[] | null;
  urlBlacklist?: string[] | null;
  skipUrlPatterns?: string[] | null;
  llmPriority?: string[] | null;
  llmLanguage?: string | null;
  /** Selected sitemap source URLs. `null` clears every selection (explicit
   *  listing-page fallback); omitted leaves the saved selection untouched. */
  sitemapSelected?: string[] | null;
  /** Operator checkbox delta from the rendered baseline: only toggled rows. */
  sitemapSelectionChanges?: Array<{ url: string; selected: boolean }>;
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

/**
 * Validate a per-feed patch against the current global config. Returns the
 * full error list (empty = valid). Mirrors the CLI's checks (positive
 * integer caps, 0–8 follow depth, valid cron, non-negative delay bounds)
 * and adds the list-shape checks the CLI can't express.
 */
export function validateSitePatch(
  patch: SiteSettingsPatch,
  config: AppConfig,
): FieldError[] {
  const errors: FieldError[] = [];
  const p = patch;
  if (p.title !== undefined && (typeof p.title !== 'string' || p.title.trim() === ''))
    errors.push({ field: 'title', message: 'name cannot be empty' });
  if (p.schedule !== undefined) {
    if (typeof p.schedule !== 'string' || p.schedule.trim() === '')
      errors.push({ field: 'schedule', message: 'must be a non-empty cron expression' });
    else if (!validateCron(p.schedule.trim()))
      errors.push({ field: 'schedule', message: `invalid cron expression: ${p.schedule.trim()}` });
  }
  if (p.scrapeDelay !== null && p.scrapeDelay !== undefined) {
    const d = p.scrapeDelay;
    if (
      !d ||
      typeof d !== 'object' ||
      typeof d.lowerSec !== 'number' ||
      typeof d.upperSec !== 'number' ||
      !Number.isFinite(d.lowerSec) ||
      !Number.isFinite(d.upperSec) ||
      d.lowerSec < 0 ||
      d.upperSec < 0
    )
      errors.push({ field: 'scrapeDelay', message: 'bounds must be non-negative numbers (seconds)' });
    else if (d.lowerSec > d.upperSec)
      errors.push({ field: 'scrapeDelay', message: 'lower bound must not exceed the upper bound' });
  }
  if (p.discoverMax !== null && p.discoverMax !== undefined) {
    if (!isInt(p.discoverMax) || p.discoverMax < 1)
      errors.push({ field: 'discoverMax', message: 'cap must be a positive integer (or null to reset)' });
  }
  if (p.follow !== null && p.follow !== undefined) {
    if (p.follow === 'on' || p.follow === 'off' || p.follow === 'until404' || p.follow === 'depth') {
      /* ok */
    } else if (!isInt(p.follow) || p.follow < 0 || p.follow > 8) {
      errors.push({ field: 'follow', message: "must be 'on', 'off', 'until404', 'depth', a depth 0–8, or null (inherit)" });
    }
  }
  if (p.followDepth !== null && p.followDepth !== undefined && (!isInt(p.followDepth) || p.followDepth < 0 || p.followDepth > 8))
    errors.push({ field: 'followDepth', message: 'must be an integer between 0 and 8, or null to inherit' });
  if (p.ignoreImages !== null && p.ignoreImages !== undefined && typeof p.ignoreImages !== 'boolean')
    errors.push({ field: 'ignoreImages', message: 'must be true, false, or null (inherit)' });
  if (p.enginePriority !== null && p.enginePriority !== undefined) {
    if (
      !Array.isArray(p.enginePriority) ||
      p.enginePriority.length > ENGINE_NAMES.length ||
      !p.enginePriority.every((e) => ENGINE_NAMES.includes(e))
    )
      errors.push({ field: 'enginePriority', message: `entries must be drawn from: ${ENGINE_NAMES.join(', ')}` });
    else if (new Set(p.enginePriority).size !== p.enginePriority.length)
      errors.push({ field: 'enginePriority', message: 'contains duplicate engines' });
  }
  if (p.waitMs !== null && p.waitMs !== undefined && (!isInt(p.waitMs) || p.waitMs < 0))
    errors.push({ field: 'waitMs', message: 'must be an integer ≥ 0 (ms), or null to inherit' });
  if (p.storeRaw !== null && p.storeRaw !== undefined && typeof p.storeRaw !== 'boolean')
    errors.push({ field: 'storeRaw', message: 'must be true, false, or null (inherit)' });
  // List fields validate only when the key is provided (set or reset) —
  // an omitted key is untouched, not invalid.
  if (p.adMarkers !== null && p.adMarkers !== undefined) stringList(p.adMarkers, 'adMarkers', errors);
  if (p.paywallMarkers !== null && p.paywallMarkers !== undefined)
    stringList(p.paywallMarkers, 'paywallMarkers', errors);
  if (p.boilerplateMarkers !== null && p.boilerplateMarkers !== undefined)
    stringList(p.boilerplateMarkers, 'boilerplateMarkers', errors);
  const bl =
    p.urlBlacklist !== null && p.urlBlacklist !== undefined
      ? stringList(p.urlBlacklist, 'urlBlacklist', errors)
      : undefined;
  if (bl && bl.some((s) => /\s/.test(s)))
    errors.push({ field: 'urlBlacklist', message: 'entries are host patterns — no whitespace allowed' });
  if (p.skipUrlPatterns !== null && p.skipUrlPatterns !== undefined)
    stringList(p.skipUrlPatterns, 'skipUrlPatterns', errors);
  if (p.llmPriority !== null && p.llmPriority !== undefined) {
    const names = (config.backends.llm ?? []).map((e) => e.name);
    if (!Array.isArray(p.llmPriority) || p.llmPriority.some((n) => typeof n !== 'string' || n.trim() === '')) {
      errors.push({ field: 'llmPriority', message: 'must be a list of endpoint names (or null to inherit)' });
    } else {
      for (const n of p.llmPriority) {
        if (!names.includes(n))
          errors.push({ field: 'llmPriority', message: `unknown endpoint '${n}' — configured endpoints: ${names.join(', ') || '(none)'}` });
      }
      if (new Set(p.llmPriority).size !== p.llmPriority.length)
        errors.push({ field: 'llmPriority', message: 'contains duplicate endpoint names' });
    }
  }
  if (
    p.llmLanguage !== null &&
    p.llmLanguage !== undefined &&
    (typeof p.llmLanguage !== 'string' || p.llmLanguage.trim() === '' || p.llmLanguage.length > 16)
  )
    errors.push({ field: 'llmLanguage', message: 'must be a non-empty language code (e.g. "auto", "de")' });
  if (p.sitemapSelected !== null && p.sitemapSelected !== undefined) {
    if (!Array.isArray(p.sitemapSelected) || p.sitemapSelected.some((u) => typeof u !== 'string' || u.trim() === '')) {
      errors.push({ field: 'sitemapSelected', message: 'must be a list of sitemap source URLs (or null to clear)' });
    }
  }
  if (p.sitemapSelectionChanges !== undefined) {
    if (
      !Array.isArray(p.sitemapSelectionChanges) ||
      p.sitemapSelectionChanges.some(
        (c) =>
          !c ||
          typeof c !== 'object' ||
          typeof c.url !== 'string' ||
          c.url.trim() === '' ||
          typeof c.selected !== 'boolean',
      )
    ) {
      errors.push({
        field: 'sitemapSelectionChanges',
        message: 'must be a list of {url, selected} sitemap changes',
      });
    }
  }
  return errors;
}

function pick<T>(perSite: T | undefined, def: T): SiteSetting<T> {
  return perSite === undefined
    ? { value: def, source: 'default', effective: def }
    : { value: perSite, source: 'site', effective: perSite };
}

function stringArrayField(v: unknown): string[] | undefined {
  return Array.isArray(v) ? (v as unknown[]).map(String).filter((s) => s.trim() !== '') : undefined;
}

/**
 * Admin inventory: persisted rows plus any advertised/conventional sources
 * that are not yet stored (shown as unverified/unselected, never silently
 * approved). This is how existing feeds without a saved selection are
 * covered explicitly.
 */
function sitemapInventoryForAdmin(
  db: Db | undefined,
  row: SiteSettingsRow,
  config: AppConfig,
): SitemapSourceRecord[] {
  const rows = db ? listSitemapSources(db, row.site) : [];
  const byUrl = new Map(rows.map((r) => [r.url, r]));
  const now = Date.now();
  const add = (url: string, origin: SitemapSourceRecord['origin']): void => {
    if (byUrl.has(url)) return;
    const hints = classifySitemapSource(url, null);
    byUrl.set(url, {
      url,
      origin,
      state: 'unverified',
      kind: 'unknown',
      languages: hints.languages,
      content: hints.content,
      selected: false,
      selectionSource: 'auto',
      entryCount: 0,
      sampleCount: 0,
      lastVerifiedAt: null,
      firstSeenAt: now,
      lastSeenAt: now,
    });
  };
  let siteOrigin: string | null = null;
  try {
    siteOrigin = new URL(row.url).origin;
  } catch {
    siteOrigin = null;
  }
  const addAdvertised = (url: string): void => {
    if (!siteOrigin) return;
    try {
      const u = new URL(url);
      if (!/^https?:$/i.test(u.protocol) || u.origin !== siteOrigin) return;
    } catch {
      return;
    }
    add(url, 'advertised');
  };
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(row.config_json || '{}') as Record<string, unknown>;
  } catch {
    /* malformed config: no advertised hints */
  }
  const discovery = cfg['discovery'];
  const advertised =
    discovery && typeof discovery === 'object' && !Array.isArray(discovery)
      ? (discovery as Record<string, unknown>)['sitemaps']
      : undefined;
  if (Array.isArray(advertised)) {
    for (const u of advertised) if (typeof u === 'string') addAdvertised(u);
  }
  if (siteOrigin) {
    for (const path of SITEMAP_PROBE_PATHS) add(siteOrigin + path, 'conventional');
  }
  return [...byUrl.values()].sort(
    (a, b) => Number(b.selected) - Number(a.selected) || a.url.localeCompare(b.url),
  );
}

/** Read one site's settings with full inheritance information. */
export function readSiteSettings(db: Db, site: string, config: AppConfig): SiteSettings {
  const row = getSite(db, site);
  if (!row) throw new Error(`no such site: ${site}`);
  return siteSettingsFromRow(row, config, db);
}

/** The row fields the view needs — insertSite-shaped rows work as-is. */
export type SiteSettingsRow = Pick<
  SiteRow,
  'site' | 'url' | 'title' | 'description' | 'schedule' | 'config_json' | 'module_path'
>;

export function siteSettingsFromRow(
  row: SiteSettingsRow,
  config: AppConfig,
  db?: Db,
): SiteSettings {
  const cfg = parseSiteConfig(row);
  const ext = (cfg['extract'] ?? {}) as Record<string, unknown>;
  const llm = (cfg['llm'] ?? {}) as Record<string, unknown>;
  const delayObj =
    cfg.scrape_delay && typeof cfg.scrape_delay === 'object'
      ? (cfg.scrape_delay as Record<string, unknown>)
      : undefined;
  const delayPerSite =
    delayObj && typeof delayObj.lower_sec === 'number' && typeof delayObj.upper_sec === 'number'
      ? { lowerSec: delayObj.lower_sec, upperSec: delayObj.upper_sec }
      : undefined;

  // Effective values mirror the runtime resolvers exactly (src/engines.ts
  // cascade, src/skip.ts replacement lists, src/clean.ts boilerplate).
  const effDelay = delayPerSite ?? {
    lowerSec: config.defaults.scrape_delay.lower_sec,
    upperSec: config.defaults.scrape_delay.upper_sec,
  };
  const perMax = typeof ext.max === 'number' ? ext.max : undefined;
  const perFollow = typeof ext.follow === 'boolean' ? ext.follow : undefined;
  const perDepth = typeof ext.followDepth === 'number' ? ext.followDepth : undefined;
  const perUntil404 = typeof ext.followUntil404 === 'boolean' ? ext.followUntil404 : undefined;
  const perImages = typeof cfg.ignore_images === 'boolean' ? cfg.ignore_images : undefined;
  const perWait = typeof ext.waitMs === 'number' ? ext.waitMs : undefined;
  const perRaw = typeof ext.storeRaw === 'boolean' ? ext.storeRaw : undefined;
  const rawPerEngines = ext.enginePriority;
  const enginePriorityInvalid = isStoredEnginePriorityInvalid(rawPerEngines);
  const perEngines = Array.isArray(rawPerEngines)
    ? (rawPerEngines as unknown[]).filter((e): e is EngineName => ENGINE_NAMES.includes(e as EngineName))
    : undefined;
  const perAd = stringArrayField(ext.ad_markers);
  const perPaywall = stringArrayField(ext.paywall_markers);
  const perBoiler = stringArrayField(ext.boilerplateMarkers) ?? stringArrayField(ext.boilerplate_markers);
  const perBlack = stringArrayField(ext.urlBlacklist) ?? stringArrayField(ext.url_blacklist);
  const perSkip = stringArrayField(ext.skipUrlPatterns) ?? stringArrayField(ext.skip_url_patterns);
  const perLlmPriority = stringArrayField(llm.priority);
  const perLlmLang = typeof llm.language === 'string' && llm.language.trim() !== '' ? llm.language : undefined;
  const enginesEffective = resolveEnginePriority(config, cfg);
  const llmOrder = llmEndpointOrder(config, cfg);
  // Runtime gates raw storage on the GLOBAL switch before any per-site key,
  // so a per-feed true never enables it while the global switch is off.
  const rawEffective = config.defaults.store_raw ? (perRaw ?? true) : false;

  return {
    site: row.site,
    title: row.site === GOOGLE_ALERTS_SITE ? GOOGLE_ALERTS_TITLE : row.title,
    schedule: {
      value: row.schedule,
      source: 'site',
      effective: row.schedule || config.defaults.schedule,
    },
    scrapeDelay: pick(delayPerSite, effDelay),
    discoverMax: pick(perMax, config.defaults.discover_max),
    follow: pick(perFollow, config.defaults.follow),
    followDepth: pick(perDepth, config.defaults.follow_depth),
    followUntil404: pick(perUntil404, config.defaults.follow_until_404),
    ignoreImages: pick(perImages, config.defaults.ignore_images),
    enginePriority: {
      value: enginePriorityInvalid ? [] : perEngines && perEngines.length > 0 ? perEngines : enginesEffective,
      source: enginePriorityInvalid || (perEngines && perEngines.length > 0) ? 'site' : 'default',
      effective: enginesEffective,
    },
    enginePriorityInvalid,
    waitMs: pick(perWait, config.defaults.wait_ms),
    storeRaw: {
      value: perRaw ?? config.defaults.store_raw,
      source: perRaw !== undefined ? 'site' : 'default',
      effective: rawEffective,
    },
    adMarkers: pick(perAd, []),
    paywallMarkers: pick(perPaywall, []),
    boilerplateMarkers: {
      value: perBoiler ?? [],
      source: perBoiler !== undefined ? 'site' : 'default',
      // resolveBoilerplateMarkers: a per-site array REPLACES the global list
      // (an empty array disables trimming); otherwise the global list applies.
      effective: resolveBoilerplateMarkers(config, cfg),
    },
    urlBlacklist: {
      value: perBlack ?? [],
      source: perBlack !== undefined ? 'site' : 'default',
      effective: resolveUrlBlacklist(config, cfg),
    },
    skipUrlPatterns: {
      value: perSkip ?? [],
      source: perSkip !== undefined ? 'site' : 'default',
      effective: resolveSkipUrlPatterns(config, cfg),
    },
    llmPriority: {
      value: perLlmPriority ?? [...config.defaults.llm.priority],
      source: perLlmPriority !== undefined ? 'site' : 'default',
      effective: llmOrder.tried,
    },
    llmOrder,
    llmLanguage: pick(perLlmLang, config.defaults.llm.language),
    sitemapSources:
      cfg['template'] === 'youtube-channel' ||
      row.module_path === 'sites/youtube-channel.ts' ||
      row.module_path === 'sites/googlenews.ts'
        ? []
        : sitemapInventoryForAdmin(db, row, config),
  };
}

export interface ApplySiteResult {
  /** Setting names this save changed. */
  changed: string[];
}

/**
 * Validate (all-or-nothing) then apply a per-feed patch: config_json
 * overrides for the scrape settings and the schedule column. Throws with
 * the full error list when invalid — nothing is written.
 */
export function applySiteSettings(
  db: Db,
  site: string,
  patch: SiteSettingsPatch,
  config: AppConfig,
): ApplySiteResult {
  const row = getSite(db, site);
  if (!row) throw new Error(`no such site: ${site}`);
  const normalized: SiteSettingsPatch = { ...patch };
  if ((normalized.discoverMax as unknown) === '') delete normalized.discoverMax;
  const current = siteSettingsFromRow(row, config, db);
  const errors = validateSitePatch(normalized, config);
  // Validate sitemap selections BEFORE any mutation so the save stays
  // all-or-nothing (title/schedule writes below must not leak on a bad URL).
  let sitemapInventory: SitemapSourceRecord[] | null = null;
  if (
    normalized.sitemapSelected !== undefined ||
    normalized.sitemapSelectionChanges !== undefined
  ) {
    sitemapInventory = sitemapInventoryForAdmin(db, row, config);
    const known = new Set(sitemapInventory.map((r) => r.url));
    if (normalized.sitemapSelected !== undefined) {
      const selected = normalized.sitemapSelected === null ? [] : [...new Set(normalized.sitemapSelected)];
      const unknown = selected.filter((u) => !known.has(u));
      if (unknown.length) {
        errors.push({
          field: 'sitemapSelected',
          message: `unknown sitemap source(s): ${unknown.join(', ')} — discover them first`,
        });
      }
    }
    if (Array.isArray(normalized.sitemapSelectionChanges)) {
      const unknown = [
        ...new Set(normalized.sitemapSelectionChanges.map((c) => c.url)),
      ].filter((u) => !known.has(u));
      if (unknown.length) {
        errors.push({
          field: 'sitemapSelectionChanges',
          message: `unknown sitemap source(s): ${unknown.join(', ')} — discover them first`,
        });
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(`Invalid settings: ${errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`);
  }
  const changed: string[] = [];
  const cfg = parseSiteConfig(row);
  const extOf = () => {
    const ext = cfg['extract'];
    if (!ext || typeof ext !== 'object') cfg['extract'] = {};
    return cfg['extract'] as Record<string, unknown>;
  };

  if (normalized.title !== undefined) {
    updateSiteTitle(db, site, normalized.title.trim());
    changed.push('title');
  }
  if (normalized.schedule !== undefined && normalized.schedule.trim() !== current.schedule.effective) {
    updateSiteSchedule(db, site, normalized.schedule.trim());
    changed.push('schedule');
  }
  if (normalized.scrapeDelay !== undefined) {
    const patchDelay = normalized.scrapeDelay;
    if (patchDelay === null) {
      delete cfg.scrape_delay;
      changed.push('scrapeDelay');
    } else if (
      patchDelay.lowerSec !== current.scrapeDelay.value.lowerSec ||
      patchDelay.upperSec !== current.scrapeDelay.value.upperSec
    ) {
      cfg.scrape_delay = { lower_sec: patchDelay.lowerSec, upper_sec: patchDelay.upperSec };
      changed.push('scrapeDelay');
    }
  }
  if (normalized.discoverMax !== undefined) {
    if (normalized.discoverMax === null) {
      delete extOf().max;
      changed.push('discoverMax');
    } else if (normalized.discoverMax !== current.discoverMax.value) {
      extOf().max = normalized.discoverMax;
      changed.push('discoverMax');
    }
  }
  // Exact `rssify follow` semantics: each action clears the conflicting
  // sibling keys so follow/followDepth/followUntil404 can't contradict.
  if (normalized.follow !== undefined || normalized.followDepth !== undefined) {
    const currentFollow: FollowMode = !current.follow.effective
      ? 'off'
      : current.followUntil404.effective
        ? 'until404'
        : current.followDepth.source === 'site'
          ? current.followDepth.effective
          : 'on';
    const depth = normalized.followDepth ?? current.followDepth.effective;
    const isDepth = normalized.follow === 'depth' || (normalized.follow === undefined && normalized.followDepth !== undefined);
    if (normalized.follow === null) {
      const ext = extOf();
      delete ext.follow;
      delete ext.followDepth;
      delete ext.followUntil404;
      changed.push('follow');
    } else if (normalized.followDepth === null && normalized.follow === undefined) {
      delete extOf().followDepth;
      changed.push('followDepth');
    } else if (isDepth ? currentFollow === depth : normalized.follow === currentFollow) {
      /* unchanged */
    } else if (isDepth) {
      const ext = extOf();
      ext.follow = true;
      ext.followDepth = depth;
      delete ext.followUntil404;
      changed.push('follow');
    } else if (normalized.follow === 'on') {
      const ext = extOf();
      ext.follow = true;
      delete ext.followUntil404;
      changed.push('follow');
    } else if (normalized.follow === 'off') {
      const ext = extOf();
      ext.follow = false;
      delete ext.followUntil404;
      changed.push('follow');
    } else if (normalized.follow === 'until404') {
      const ext = extOf();
      ext.follow = true;
      ext.followUntil404 = true;
      delete ext.followDepth;
      changed.push('follow');
    } else {
      const ext = extOf();
      ext.follow = true;
      ext.followDepth = normalized.follow as number;
      delete ext.followUntil404;
      changed.push('follow');
    }
  }
  if (normalized.ignoreImages !== undefined) {
    if (normalized.ignoreImages === null) {
      delete cfg.ignore_images;
      changed.push('ignoreImages');
    } else if (normalized.ignoreImages !== current.ignoreImages.value) {
      cfg.ignore_images = normalized.ignoreImages;
      changed.push('ignoreImages');
    }
  }
  if (patch.enginePriority !== undefined) {
    const ext = extOf();
    if (patch.enginePriority === null) delete ext.enginePriority;
    else ext.enginePriority = patch.enginePriority;
    changed.push('enginePriority');
  }
  if (normalized.waitMs !== undefined) {
    if (normalized.waitMs === null) {
      delete extOf().waitMs;
      changed.push('waitMs');
    } else if (normalized.waitMs !== current.waitMs.value) {
      extOf().waitMs = normalized.waitMs;
      changed.push('waitMs');
    }
  }
  if (normalized.storeRaw !== undefined) {
    if (normalized.storeRaw === null) {
      delete extOf().storeRaw;
      changed.push('storeRaw');
    } else if (normalized.storeRaw !== current.storeRaw.value) {
      extOf().storeRaw = normalized.storeRaw;
      changed.push('storeRaw');
    }
  }
  if (patch.adMarkers !== undefined) {
    const ext = extOf();
    if (patch.adMarkers === null) delete ext.ad_markers;
    else ext.ad_markers = patch.adMarkers.map((s) => s.trim());
    changed.push('adMarkers');
  }
  if (patch.paywallMarkers !== undefined) {
    const ext = extOf();
    if (patch.paywallMarkers === null) delete ext.paywall_markers;
    else ext.paywall_markers = patch.paywallMarkers.map((s) => s.trim());
    changed.push('paywallMarkers');
  }
  if (patch.boilerplateMarkers !== undefined) {
    const ext = extOf();
    if (patch.boilerplateMarkers === null) {
      delete ext.boilerplateMarkers;
      delete ext.boilerplate_markers;
    } else ext.boilerplateMarkers = patch.boilerplateMarkers.map((s) => s.trim());
    changed.push('boilerplateMarkers');
  }
  if (patch.urlBlacklist !== undefined) {
    const ext = extOf();
    if (patch.urlBlacklist === null) {
      delete ext.urlBlacklist;
      delete ext.url_blacklist;
    } else ext.urlBlacklist = patch.urlBlacklist.map((s) => s.trim());
    changed.push('urlBlacklist');
  }
  if (patch.skipUrlPatterns !== undefined) {
    const ext = extOf();
    if (patch.skipUrlPatterns === null) {
      delete ext.skipUrlPatterns;
      delete ext.skip_url_patterns;
    } else ext.skipUrlPatterns = patch.skipUrlPatterns.map((s) => s.trim());
    changed.push('skipUrlPatterns');
  }
  if (patch.llmPriority !== undefined) {
    const llm = (cfg['llm'] ?? {}) as Record<string, unknown>;
    if (patch.llmPriority === null) delete llm.priority;
    else llm.priority = patch.llmPriority;
    if (Object.keys(llm).length > 0) cfg['llm'] = llm;
    else delete cfg['llm'];
    changed.push('llmPriority');
  }
  if (normalized.llmLanguage !== undefined) {
    const llm = (cfg['llm'] ?? {}) as Record<string, unknown>;
    if (normalized.llmLanguage === null) {
      delete llm.language;
      changed.push('llmLanguage');
    } else if (normalized.llmLanguage !== current.llmLanguage.value) {
      llm.language = normalized.llmLanguage;
      changed.push('llmLanguage');
    }
    if (Object.keys(llm).length > 0) cfg['llm'] = llm;
    else delete cfg['llm'];
  }
  if (patch.sitemapSelected !== undefined && sitemapInventory) {
    const selected = patch.sitemapSelected === null ? [] : [...new Set(patch.sitemapSelected)];
    const wanted = new Set(selected);
    const persistedUrls = new Set(listSitemapSources(db, site).map((r) => r.url));
    const existingChanges: Array<{
      url: string;
      selected: boolean;
      selectionSource: 'user';
    }> = [];
    const newRows: SitemapSourceRecord[] = [];
    for (const rec of sitemapInventory) {
      const nextSelected = wanted.has(rec.url);
      if (nextSelected === rec.selected) continue;
      if (persistedUrls.has(rec.url)) {
        existingChanges.push({ url: rec.url, selected: nextSelected, selectionSource: 'user' });
      } else {
        newRows.push({ ...rec, selected: nextSelected, selectionSource: 'user' });
      }
    }
    if (existingChanges.length) updateSitemapSourceSelections(db, site, existingChanges);
    if (newRows.length) upsertSitemapSources(db, site, newRows);
    if (existingChanges.length || newRows.length) changed.push('sitemapSelected');
  }
  if (patch.sitemapSelectionChanges !== undefined && sitemapInventory) {
    const byUrl = new Map(sitemapInventory.map((r) => [r.url, r]));
    const persistedUrls = new Set(listSitemapSources(db, site).map((r) => r.url));
    const changesByUrl = new Map<string, boolean>();
    for (const change of patch.sitemapSelectionChanges) {
      changesByUrl.set(change.url, change.selected);
    }
    const existingChanges: Array<{
      url: string;
      selected: boolean;
      selectionSource: 'user';
    }> = [];
    const newRows: SitemapSourceRecord[] = [];
    for (const [url, selected] of changesByUrl) {
      const rec = byUrl.get(url);
      if (!rec) continue;
      if (persistedUrls.has(url)) {
        existingChanges.push({ url, selected, selectionSource: 'user' });
      } else if (selected) {
        newRows.push({ ...rec, selected: true, selectionSource: 'user' });
      }
    }
    if (existingChanges.length) updateSitemapSourceSelections(db, site, existingChanges);
    if (newRows.length) upsertSitemapSources(db, site, newRows);
    if (existingChanges.length || newRows.length) changed.push('sitemapSelected');
  }
  if (changed.length > 0) updateSiteConfig(db, site, JSON.stringify(cfg));
  return { changed };
}

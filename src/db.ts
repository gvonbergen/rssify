import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { ROOT } from './logger.ts';
import { normalizeUrl, sha1 } from './util.ts';
import type { AppConfig } from './config.ts';
import { SITEMAP_EMIT_RETRY_MS } from './contract.ts';
import type {
  SitemapBackoffStore,
  SitemapContentKind,
  SitemapEntryRecord,
  SitemapScanRecord,
  SitemapSelectionSource,
  SitemapSourceKind,
  SitemapSourceRecord,
  SitemapSourceState,
  SitemapStore,
} from './contract.ts';

export type Db = Database.Database;

export interface SiteRow {
  site: string;
  url: string;
  title: string;
  description: string;
  schedule: string;
  config_json: string;
  module_path: string;
  private: number;
  created_at: number;
  last_scrape_at: number | null;
  last_scrape_status: string | null;
  last_error: string | null;
}

export interface SectionRow {
  site: string;
  section: string;
  index_url: string;
  title: string;
  description: string;
  created_at: number;
}

export interface ItemRow {
  site: string;
  hash: string;
  url: string;
  title: string;
  published_at: number | null;
  published_at_explicit?: 0 | 1;
  first_seen: number;
  content_path: string;
  content_hash: string | null;
  raw_path: string | null;
}

export interface RunRow {
  id: number;
  site: string;
  started_at: number;
  finished_at: number | null;
  status: string | null;
  discovered: number | null;
  new_items: number | null;
  error: string | null;
  log_excerpt: string | null;
  quality_json: string | null;
  attempts: number | null;
  succeeded: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites (
  site TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  schedule TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  module_path TEXT NOT NULL,
  private INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_scrape_at INTEGER,
  last_scrape_status TEXT,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS sections (
  site TEXT NOT NULL REFERENCES sites(site) ON DELETE CASCADE,
  section TEXT NOT NULL,
  index_url TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (site, section)
);
CREATE TABLE IF NOT EXISTS items (
  site TEXT NOT NULL REFERENCES sites(site) ON DELETE CASCADE,
  hash TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  published_at INTEGER,
  published_at_explicit INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  content_path TEXT NOT NULL,
  content_hash TEXT,
  raw_path TEXT,
  PRIMARY KEY (site, hash)
);
CREATE INDEX IF NOT EXISTS items_site_firstseen ON items(site, first_seen DESC);
CREATE TABLE IF NOT EXISTS item_sections (
  site TEXT NOT NULL,
  section TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (site, section, hash),
  FOREIGN KEY (site, hash) REFERENCES items(site, hash) ON DELETE CASCADE,
  FOREIGN KEY (site, section) REFERENCES sections(site, section) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS scrape_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL REFERENCES sites(site) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT,
  discovered INTEGER,
  new_items INTEGER,
  error TEXT,
  log_excerpt TEXT,
  quality_json TEXT,
  attempts INTEGER,
  succeeded INTEGER
);
CREATE TABLE IF NOT EXISTS scratch_kv (
  site TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (site, key)
);
CREATE TABLE IF NOT EXISTS sitemap_backoff (
  host TEXT PRIMARY KEY,
  not_before INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sitemap_sources (
  site TEXT NOT NULL REFERENCES sites(site) ON DELETE CASCADE,
  url TEXT NOT NULL,
  origin TEXT NOT NULL,
  parent_url TEXT,
  state TEXT NOT NULL,
  kind TEXT NOT NULL,
  languages TEXT NOT NULL DEFAULT '[]',
  content TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0,
  selection_source TEXT NOT NULL DEFAULT 'auto',
  entry_count INTEGER NOT NULL DEFAULT 0,
  sample_count INTEGER NOT NULL DEFAULT 0,
  last_verified_at INTEGER,
  lastmod TEXT,
  note TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (site, url)
);
CREATE INDEX IF NOT EXISTS sitemap_sources_site_selected ON sitemap_sources(site, selected);
`;

/** Open (creating if needed) the SQLite database and apply idempotent schema. */
export function openDb(config: AppConfig): Db {
  let dbPath = config.storage.db_path;
  if (!isAbsolute(dbPath)) dbPath = resolve(ROOT, dbPath);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  // Idempotent migration for DBs created before quality tracking existed.
  const cols = db.prepare('PRAGMA table_info(scrape_runs)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'quality_json')) {
    db.exec('ALTER TABLE scrape_runs ADD COLUMN quality_json TEXT');
  }
  if (!cols.some((c) => c.name === 'attempts')) {
    db.exec('ALTER TABLE scrape_runs ADD COLUMN attempts INTEGER');
    db.exec('ALTER TABLE scrape_runs ADD COLUMN succeeded INTEGER');
  }
  const itemCols = db.prepare('PRAGMA table_info(items)').all() as { name: string }[];
  if (!itemCols.some((c) => c.name === 'raw_path')) {
    db.exec('ALTER TABLE items ADD COLUMN raw_path TEXT');
  }
  if (!itemCols.some((c) => c.name === 'published_at_explicit')) {
    db.exec('ALTER TABLE items ADD COLUMN published_at_explicit INTEGER NOT NULL DEFAULT 0');
  }
  // Remove the legacy AI-summary column once no scrape is in flight (a run
  // started under old code may still INSERT with a summary value).
  if (itemCols.some((c) => c.name === 'summary')) {
    const active = db.prepare('SELECT COUNT(*) c FROM scrape_runs WHERE finished_at IS NULL').get() as { c: number };
    if (!active.c) {
      db.exec('ALTER TABLE items DROP COLUMN summary');
    }
  }
  return db;
}

/** Extract a sub-object or empty object from a site's config_json. */
export function parseSiteConfig(row: { config_json: string }): Record<string, unknown> {
  try {
    return JSON.parse(row.config_json || '{}');
  } catch {
    return {};
  }
}

// ---- sites ----
/**
 * The scrape-engine priority is global (settings.defaults.engine_priority, or
 * settings.defaults.engine when no priority list is configured) — no per-site
 * engine, except the per-site `extract.enginePriority` override of the cascade
 * order. Strip a legacy `engine` key before persisting any site config_json.
 */
export function sanitizeSiteConfig(configJson: string): string {
  try {
    const obj = JSON.parse(configJson || '{}');
    if (obj && typeof obj === 'object' && 'engine' in obj) {
      delete obj.engine;
      return JSON.stringify(obj);
    }
  } catch {
    /* leave malformed JSON as-is */
  }
  return configJson;
}

export function insertSite(db: Db, s: Omit<SiteRow, 'last_scrape_at' | 'last_scrape_status' | 'last_error'>): void {
  const row = { ...s, config_json: sanitizeSiteConfig(s.config_json) };
  db.prepare(
    `INSERT INTO sites (site,url,title,description,schedule,config_json,module_path,private,created_at)
     VALUES (@site,@url,@title,@description,@schedule,@config_json,@module_path,@private,@created_at)`,
  ).run(row);
}
export function getSite(db: Db, site: string): SiteRow | undefined {
  return db.prepare('SELECT * FROM sites WHERE site = ?').get(site) as SiteRow | undefined;
}
export function listSites(db: Db): SiteRow[] {
  return db.prepare('SELECT * FROM sites ORDER BY site').all() as SiteRow[];
}
export function deleteSite(db: Db, site: string): void {
  db.prepare('DELETE FROM sites WHERE site = ?').run(site);
}
export function updateSiteLastScrape(
  db: Db,
  site: string,
  at: number,
  status: string,
  error: string | null,
): void {
  db.prepare('UPDATE sites SET last_scrape_at=?, last_scrape_status=?, last_error=? WHERE site=?')
    .run(at, status, error, site);
}
/** Persist a site's config_json (e.g. `scrape_delay` set via `rssify delay`). */
export function updateSiteConfig(db: Db, site: string, configJson: string): void {
  db.prepare('UPDATE sites SET config_json=? WHERE site=?').run(sanitizeSiteConfig(configJson), site);
}
export function updateSiteTitle(db: Db, site: string, title: string): void {
  db.prepare('UPDATE sites SET title=? WHERE site=?').run(title, site);
}
/** Persist a site's cron schedule (read by the Scheduler on `rssify serve`). */
export function updateSiteSchedule(db: Db, site: string, schedule: string): void {
  db.prepare('UPDATE sites SET schedule=? WHERE site=?').run(schedule, site);
}
export function countItems(db: Db, site: string): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM items WHERE site=?').get(site) as { c: number }).c;
}
export function getSectionTitle(db: Db, site: string, section: string): string | undefined {
  const r = db.prepare('SELECT title FROM sections WHERE site=? AND section=?').get(site, section) as
    | { title: string }
    | undefined;
  return r?.title;
}

// ---- sections ----
export function insertSection(db: Db, s: SectionRow): void {
  db.prepare(
    `INSERT INTO sections (site,section,index_url,title,description,created_at)
     VALUES (@site,@section,@index_url,@title,@description,@created_at)`,
  ).run(s);
}
export function getSection(db: Db, site: string, section: string): SectionRow | undefined {
  return db.prepare('SELECT * FROM sections WHERE site=? AND section=?').get(site, section) as
    | SectionRow
    | undefined;
}
export function listSections(db: Db, site: string): SectionRow[] {
  return db.prepare('SELECT * FROM sections WHERE site=? ORDER BY created_at').all(site) as SectionRow[];
}
export function deleteSection(db: Db, site: string, section: string): void {
  db.prepare('DELETE FROM sections WHERE site=? AND section=?').run(site, section);
}
/** Delete item rows for a site that no longer belong to any remaining section. */
export function deleteOrphanItems(db: Db, site: string): void {
  db.prepare(
    `DELETE FROM items WHERE site=? AND hash NOT IN (
       SELECT hash FROM item_sections WHERE site=?
     )`,
  ).run(site, site);
}

// ---- items ----
export function getItem(db: Db, site: string, hash: string): ItemRow | undefined {
  return db.prepare('SELECT * FROM items WHERE site=? AND hash=?').get(site, hash) as ItemRow | undefined;
}
export function itemSectionHashes(db: Db, site: string, section: string): Set<string> {
  const rows = db.prepare('SELECT hash FROM item_sections WHERE site=? AND section=?').all(site, section) as {
    hash: string;
  }[];
  return new Set(rows.map((r) => r.hash));
}
export function itemBelongsToSite(db: Db, site: string, hash: string): boolean {
  return !!db.prepare('SELECT 1 FROM items WHERE site=? AND hash=?').get(site, hash);
}
export function insertItem(db: Db, it: ItemRow): void {
  db.prepare(
    `INSERT INTO items (site,hash,url,title,published_at,published_at_explicit,first_seen,content_path,content_hash,raw_path)
     VALUES (@site,@hash,@url,@title,@published_at,@published_at_explicit,@first_seen,@content_path,@content_hash,@raw_path)`,
  ).run({ ...it, published_at_explicit: it.published_at_explicit ?? 0 });
}
/** Delete one exact item; item_sections rows cascade through the foreign key. */
export function deleteItem(db: Db, site: string, hash: string): number {
  return db.prepare('DELETE FROM items WHERE site=? AND hash=?').run(site, hash).changes;
}
export function updateItemPublishedAtByUrl(db: Db, site: string, url: string, publishedAt: number, eligibleWindowMs = 24 * 60 * 60 * 1000): number {
  return db.prepare(
    `UPDATE items SET published_at=?, published_at_explicit=1
     WHERE site=? AND url=?
       AND NOT (published_at_explicit=1 AND published_at IS NOT NULL AND published_at <= first_seen + ?)`,
  ).run(publishedAt, site, url, eligibleWindowMs).changes;
}
export function updateItemPublishedAtByHash(db: Db, site: string, hash: string, publishedAt: number): number {
  return db.prepare('UPDATE items SET published_at=? WHERE site=? AND hash=? AND published_at_explicit=0').run(publishedAt, site, hash).changes;
}
export function addItemSection(db: Db, site: string, section: string, hash: string): void {
  db.prepare('INSERT OR IGNORE INTO item_sections (site,section,hash) VALUES (?,?,?)').run(site, section, hash);
}
/** Recent items (optionally filtered to a section), with an optional offset. */
export function recentItems(
  db: Db,
  site: string,
  section: string | null,
  limit: number,
  offset = 0,
): ItemRow[] {
  let sql = `SELECT i.* FROM items i WHERE i.site=?`;
  const args: unknown[] = [site];
  if (section) {
    sql += ` AND i.hash IN (SELECT hash FROM item_sections WHERE site=? AND section=?)`;
    args.push(site, section);
  }
  // published_at may be null → sink undated items to the bottom instead of
  // letting their (fresher) first_seen push them to the top of the feed.
  sql += ` ORDER BY (i.published_at IS NULL) ASC, COALESCE(i.published_at, i.first_seen) DESC, i.first_seen DESC LIMIT ? OFFSET ?`;
  args.push(limit, offset);
  return db.prepare(sql).all(...args) as ItemRow[];
}

// ---- scrape_runs ----
export function insertRun(db: Db, site: string, startedAt: number): number {
  const r = db
    .prepare('INSERT INTO scrape_runs (site, started_at) VALUES (?, ?)')
    .run(site, startedAt);
  return Number(r.lastInsertRowid);
}
export interface ScrapeQuality {
  parsed: number; // article pages parsed OK
  bodyGood: number; // ...with a substantial cleaned body (>= MIN_QUALITY_BODY)
  dateGood: number; // ...with a parsed published date
}

export function finishRun(
  db: Db,
  id: number,
  finishedAt: number,
  status: string,
  opts: {
    discovered?: number;
    newItems?: number;
    error?: string;
    excerpt?: string;
    quality?: ScrapeQuality | null;
    attempts?: number;
    succeeded?: number;
  },
): void {
  db.prepare(
    `UPDATE scrape_runs SET finished_at=?, status=?, discovered=?, new_items=?, error=?, log_excerpt=?, quality_json=?, attempts=?, succeeded=?
     WHERE id=?`,
  ).run(
    finishedAt,
    status,
    opts.discovered ?? null,
    opts.newItems ?? null,
    opts.error ?? null,
    opts.excerpt ?? null,
    opts.quality ? JSON.stringify(opts.quality) : null,
    opts.attempts ?? null,
    opts.succeeded ?? null,
    id,
  );
}
export function runsForSite(db: Db, site: string, limit = 50): RunRow[] {
  return db.prepare('SELECT * FROM scrape_runs WHERE site=? ORDER BY id DESC LIMIT ?').all(site, limit) as RunRow[];
}

// ---- sitemap_backoff (per-host sitemap throttle cooldown) ----

/** Cooldown expiry (epoch ms) for a host; 0 when no cooldown is stored. */
export function sitemapBackoffGet(db: Db, host: string): number {
  const r = db.prepare('SELECT not_before FROM sitemap_backoff WHERE host=?').get(host) as
    | { not_before: number }
    | undefined;
  return r?.not_before ?? 0;
}

/** Store (or extend) a host's sitemap cooldown until an epoch-ms timestamp. */
export function sitemapBackoffSet(db: Db, host: string, notBefore: number): void {
  db.prepare(
    'INSERT INTO sitemap_backoff (host, not_before) VALUES (?,?) ' +
      'ON CONFLICT(host) DO UPDATE SET not_before=MAX(sitemap_backoff.not_before, excluded.not_before)',
  ).run(host, notBefore);
}

/** App-wired SitemapBackoffStore over the sitemap_backoff table (the
 *  per-host 429 cooldown discovery consults and persists). */
export function sitemapBackoffStore(db: Db): SitemapBackoffStore {
  return {
    async notBefore(host) {
      return sitemapBackoffGet(db, host);
    },
    async setNotBefore(host, notBeforeMs) {
      sitemapBackoffSet(db, host, notBeforeMs);
    },
  };
}

export function articleCooldownStore(
  db: Db,
): SitemapBackoffStore & { notBeforeSync(host: string): number } {
  const key = (host: string) => `article:${host}`;
  return {
    async notBefore(host) {
      return sitemapBackoffGet(db, key(host));
    },
    notBeforeSync(host) {
      return sitemapBackoffGet(db, key(host));
    },
    async setNotBefore(host, notBeforeMs) {
      sitemapBackoffSet(db, key(host), notBeforeMs);
    },
  };
}

// ---- sitemap_sources (per-feed sitemap inventory + selection) ----

interface SitemapSourceRow {
  site: string;
  url: string;
  origin: string;
  parent_url: string | null;
  state: string;
  kind: string;
  languages: string;
  content: string;
  selected: number;
  selection_source: string;
  entry_count: number;
  sample_count: number;
  last_verified_at: number | null;
  lastmod: string | null;
  note: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

function rowToSitemapSource(r: SitemapSourceRow): SitemapSourceRecord {
  let languages: string[] = [];
  try {
    const parsed = JSON.parse(r.languages);
    if (Array.isArray(parsed)) languages = parsed.map(String);
  } catch {
    /* malformed languages JSON — treat as no signal */
  }
  const rec: SitemapSourceRecord = {
    url: r.url,
    origin: r.origin as SitemapSourceRecord['origin'],
    state: r.state as SitemapSourceState,
    kind: r.kind as SitemapSourceKind,
    languages,
    content: r.content as SitemapContentKind,
    selected: r.selected !== 0,
    selectionSource: r.selection_source as SitemapSelectionSource,
    entryCount: r.entry_count,
    sampleCount: r.sample_count,
    lastVerifiedAt: r.last_verified_at,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
  };
  if (r.parent_url) rec.parentUrl = r.parent_url;
  if (r.lastmod) rec.lastmod = r.lastmod;
  if (r.note) rec.note = r.note;
  return rec;
}

/** All sitemap inventory rows for a site, selected first then URL order. */
export function listSitemapSources(db: Db, site: string): SitemapSourceRecord[] {
  const rows = db
    .prepare('SELECT * FROM sitemap_sources WHERE site=? ORDER BY selected DESC, url')
    .all(site) as SitemapSourceRow[];
  return rows.map(rowToSitemapSource);
}

/**
 * Insert or refresh inventory rows WITHOUT changing an existing selection.
 * New rows keep the caller's selected/selectionSource values; existing rows
 * keep their saved selection and first_seen_at. Bounded by the caller.
 */
export function upsertSitemapSources(db: Db, site: string, records: SitemapSourceRecord[]): void {
  const stmt = db.prepare(
    `INSERT INTO sitemap_sources (site,url,origin,parent_url,state,kind,languages,content,selected,selection_source,entry_count,sample_count,last_verified_at,lastmod,note,first_seen_at,last_seen_at)
     VALUES (@site,@url,@origin,@parent_url,@state,@kind,@languages,@content,@selected,@selection_source,@entry_count,@sample_count,@last_verified_at,@lastmod,@note,@first_seen_at,@last_seen_at)
     ON CONFLICT(site,url) DO UPDATE SET
       origin=excluded.origin,
       parent_url=excluded.parent_url,
       state=excluded.state,
       kind=excluded.kind,
       languages=excluded.languages,
       content=excluded.content,
       selected=CASE WHEN sitemap_sources.selection_source='user' THEN sitemap_sources.selected ELSE excluded.selected END,
       selection_source=CASE WHEN sitemap_sources.selection_source='user' THEN sitemap_sources.selection_source ELSE excluded.selection_source END,
       entry_count=excluded.entry_count,
       sample_count=excluded.sample_count,
       last_verified_at=excluded.last_verified_at,
       lastmod=excluded.lastmod,
       note=excluded.note,
       last_seen_at=excluded.last_seen_at`,
  );
  const tx = db.transaction((rows: SitemapSourceRecord[]) => {
    for (const r of rows) {
      stmt.run({
        site,
        url: r.url,
        origin: r.origin,
        parent_url: r.parentUrl ?? null,
        state: r.state,
        kind: r.kind,
        languages: JSON.stringify(r.languages ?? []),
        content: r.content,
        selected: r.selected ? 1 : 0,
        selection_source: r.selectionSource,
        entry_count: r.entryCount,
        sample_count: r.sampleCount,
        last_verified_at: r.lastVerifiedAt,
        lastmod: r.lastmod ?? null,
        note: r.note ?? null,
        first_seen_at: r.firstSeenAt,
        last_seen_at: r.lastSeenAt,
      });
    }
  });
  tx(records);
  // Bound only unselected auto rows; selected and explicit user rows are
  // never dropped by the bound.
  db.prepare(
    `DELETE FROM sitemap_sources
     WHERE site=? AND selected=0 AND selection_source != 'user' AND url NOT IN (
       SELECT url FROM sitemap_sources
       WHERE site=? AND selected=0 AND selection_source != 'user'
       ORDER BY last_seen_at DESC LIMIT 100
     )`,
  ).run(site, site);
}

/** Update selected/selection_source for existing rows in place. */
export function updateSitemapSourceSelections(
  db: Db,
  site: string,
  changes: Array<{ url: string; selected: boolean; selectionSource: SitemapSelectionSource }>,
): void {
  if (changes.length === 0) return;
  const stmt = db.prepare(
    'UPDATE sitemap_sources SET selected=?, selection_source=? WHERE site=? AND url=?',
  );
  const tx = db.transaction((rows: typeof changes) => {
    for (const r of rows) stmt.run(r.selected ? 1 : 0, r.selectionSource, site, r.url);
  });
  tx(changes);
}

/** Drop scan/entry cache rows whose source is no longer in the inventory. */
function pruneSitemapKvToInventory(db: Db, site: string): void {
  const keep = new Set<string>();
  for (const rec of listSitemapSources(db, site)) {
    keep.add(`sitemap_scan:${sha1(rec.url)}`);
    keep.add(`sitemap_entries:${sha1(rec.url)}`);
  }
  const rows = db
    .prepare(
      "SELECT key FROM scratch_kv WHERE site=? AND (key LIKE 'sitemap_scan:%' OR key LIKE 'sitemap_entries:%')",
    )
    .all(site) as { key: string }[];
  const del = db.prepare('DELETE FROM scratch_kv WHERE site=? AND key=?');
  for (const row of rows) if (!keep.has(row.key)) del.run(site, row.key);
}

/** Replace the whole inventory for a site (used by add/setup saves). */
export function replaceSitemapSources(db: Db, site: string, records: SitemapSourceRecord[]): void {
  db.prepare('DELETE FROM sitemap_sources WHERE site=?').run(site);
  if (records.length) upsertSitemapSources(db, site, records);
  pruneSitemapKvToInventory(db, site);
}

/**
 * App-wired SitemapStore over the sitemap_sources table plus per-site
 * scratch_kv scan/entry caches. Scan keys are hashed so arbitrary sitemap
 * URLs never become unbounded key text.
 */
export function sitemapStore(db: Db, site: string, mode: 'runtime' | 'setup' = 'runtime'): SitemapStore {
  const scanKey = (url: string) => `sitemap_scan:${sha1(url)}`;
  const entriesKey = (url: string) => `sitemap_entries:${sha1(url)}`;
  return {
    mode,
    async listSources() {
      return listSitemapSources(db, site);
    },
    async upsertSources(records) {
      const persisted = new Map(listSitemapSources(db, site).map((r) => [r.url, r]));
      const protectedRows: typeof records = [];
      const autoRows: typeof records = [];
      for (const r of records) {
        const previousSelected = persisted.get(r.url)?.selected === true;
        if (r.selected || r.selectionSource === 'user' || previousSelected) {
          protectedRows.push(r);
        } else {
          autoRows.push(r);
        }
      }
      protectedRows.sort(
        (a, b) => Number(b.selected) - Number(a.selected) || b.lastSeenAt - a.lastSeenAt,
      );
      autoRows.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
      upsertSitemapSources(db, site, [
        ...protectedRows,
        ...autoRows.slice(0, 100),
      ]);
      pruneSitemapKvToInventory(db, site);
    },
    async getScan(url) {
      const raw = kvGet(db, site, scanKey(url));
      if (!raw) return null;
      try {
        return JSON.parse(raw) as SitemapScanRecord;
      } catch {
        return null;
      }
    },
    async setScan(url, scan) {
      kvSet(db, site, scanKey(url), JSON.stringify(scan));
    },
    async getEntries(url) {
      const raw = kvGet(db, site, entriesKey(url));
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as SitemapEntryRecord[]) : [];
      } catch {
        return [];
      }
    },
    async replaceEntries(url, entries) {
      const prev = new Map((await this.getEntries(url)).map((e) => [e.url, e]));
      const merged = entries.map((e) => {
        const before = prev.get(e.url);
        const lastEmittedAt = e.lastEmittedAt ?? before?.lastEmittedAt;
        return lastEmittedAt ? { ...e, lastEmittedAt } : { ...e };
      });
      kvSet(db, site, entriesKey(url), JSON.stringify(merged));
    },
    async markEmitted(sourceUrl, urls, at) {
      if (!urls.length) return;
      const norm = (u: string): string => {
        try {
          return normalizeUrl(u);
        } catch {
          return u;
        }
      };
      const wanted = new Set(urls.map(norm));
      const entries = await this.getEntries(sourceUrl);
      let changed = false;
      for (const e of entries) {
        if (wanted.has(norm(e.url))) {
          e.lastEmittedAt = at;
          changed = true;
        }
      }
      if (changed) await this.replaceEntries(sourceUrl, entries);
    },
    async clearEmitted(urls) {
      if (!urls.length) return;
      const norm = (u: string): string => {
        try {
          return normalizeUrl(u);
        } catch {
          return u;
        }
      };
      const wanted = new Set(urls.map(norm));
      for (const source of listSitemapSources(db, site)) {
        const raw = kvGet(db, site, entriesKey(source.url));
        if (!raw) continue;
        let entries: SitemapEntryRecord[];
        try {
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) continue;
          entries = parsed as SitemapEntryRecord[];
        } catch {
          continue;
        }
        let changed = false;
        for (const e of entries) {
          if (wanted.has(norm(e.url)) && e.lastEmittedAt) {
            e.lastEmittedAt -= SITEMAP_EMIT_RETRY_MS;
            changed = true;
          }
        }
        if (changed) kvSet(db, site, entriesKey(source.url), JSON.stringify(entries));
      }
    },
  };
}

// ---- scratch_kv (per-site module persistence) ----
export function kvGet(db: Db, site: string, key: string): string | null {
  const r = db.prepare('SELECT value FROM scratch_kv WHERE site=? AND key=?').get(site, key) as
    | { value: string }
    | undefined;
  return r ? r.value : null;
}
export function kvSet(db: Db, site: string, key: string, value: string): void {
  db.prepare(
    'INSERT INTO scratch_kv (site,key,value) VALUES (?,?,?) ON CONFLICT(site,key) DO UPDATE SET value=excluded.value',
  ).run(site, key, value);
}
export function kvDel(db: Db, site: string, key: string): void {
  db.prepare('DELETE FROM scratch_kv WHERE site=? AND key=?').run(site, key);
}

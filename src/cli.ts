#!/usr/bin/env node
// Register the .js→.ts relative-import loader hook before anything loads.
import './loader.ts';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { load as cheerioLoad } from 'cheerio';
import { serve } from '@hono/node-server';
import { ensureConfig, loadConfig, configSet, resolveBoilerplateMarkers, resolveServeBind } from './config.ts';
import {
  countItems,
  deleteOrphanItems,
  deleteSection,
  deleteSite,
  getSection,
  getSite,
  insertSection,
  insertSite,
  listSections,
  listSites,
  openDb,
  runsForSite,
  updateSiteConfig,
  updateSiteSchedule,
  updateSiteTitle,
  updateItemPublishedAtByHash,
  type Db,
} from './db.ts';
import { add, RESERVED } from './add.ts';
import { refreshSiteSitemaps, type SitemapRefreshOutcome } from './sitemap-refresh.ts';
import { runSiteScrape, withRateLimit, buildBackends, delayBandMs, makeContext, looksLikePictureItem, isPaywalledText, type StoredItemRefresher } from './scraper.ts';
import { fetchRawArticle, fetchRawArticleWithObservation } from './articleFetch.ts';
import type { Backends } from './contract.ts';
import { reprofileSite, YOUTUBE_CHANNEL_TEMPLATE } from './extract/profile.ts';
import { createApp } from './server.ts';
import { Scheduler } from './scheduler.ts';
import { logger, siteLogger, type Logger, ROOT } from './logger.ts';
import { extractMetadata, textFromHtml, withHeroImage } from './clean.ts';
import { cleanHtmlAsync } from './cleanRunner.ts';
import { sha1, slugify, isEligiblePublishedDate, isValidIdentifier, normalizeUrl, nowMs } from './util.ts';
import { parseGoogleAlertsFeed } from '../sites/googlenews.ts';
import { validateCron, nextCronRun } from './cron.ts';
import type { ItemRow } from './db.ts';
import { deleteStoredArticle } from './delete-article.ts';
import { looksLikeJunkBody, looksLikeAccessWall, looksLikeFooterPlate } from './quality.ts';
import {
  commitBackfillRawCapture,
  commitItemFilesAndMetadata,
  commitLocalItemUpdate,
  rawFileVersion,
  type ExistingRawSnapshot,
  type ItemFileWrite,
  type RawSnapshot,
} from './itemCommit.ts';

function withDb<T>(fn: (db: Db, config: ReturnType<typeof loadConfig>) => Promise<T> | T): Promise<T> {
  ensureConfig();
  const config = loadConfig();
  const db = openDb(config);
  return Promise.resolve(fn(db, config)).finally(() => db.close());
}

const program = new Command();
program
  .name('rssify')
  .description('Self-hosted scraper-to-RSS service (Phase 1 MVP).')
  .version('0.1.0');

program
  .command('add')
  .description('Register a site — the app auto-discovers its layout.')
  .argument('<url>', 'index URL of the site or section area')
  .option('-n, --name <name>', 'display name for the feed (required for NEW sites; optional when adding a subcategory to an already-registered site — the existing site title is kept)')
  .option('--force', 'add the site even if its robots.txt disallows crawling the URL (add-time override only; runtime fetching never consults robots.txt)')
  .action(async (url: string, opts: { name?: string; force?: boolean }) => {
    await withDb(async (db, config) => {
      try {
        const result = await add(db, config, url, opts.name, { force: opts.force });
        // progress lines are echoed live to stderr by add(); stdout shows the result block
        console.log('\nFeed URLs:');
        console.log(`  merged feed:     http://127.0.0.1:3000/${result.site}`);
        console.log(`  section feed:    http://127.0.0.1:3000/${result.site}/${result.section}`);
        console.log(`  status:          http://127.0.0.1:3000/${result.site}/status\n`);
        const selected = (result.sitemapSources ?? []).filter((s) => s.selected);
        if (selected.length) {
          console.log('Sitemap sources selected (scrape only these):');
          for (const s of selected) console.log(`  ${s.url}`);
          console.log(
            '  complete discovered-sources inventory: Admin → feed → Extraction config.\n',
          );
        } else if (result.sitemapSources?.length) {
          console.log(
            'No sitemap source was preselected — scrapes use the registered listing page.',
          );
          console.log(
            '  complete discovered-sources inventory: Admin → feed → Extraction config.\n',
          );
        }
        console.log('Next: run `rssify scrape ' + result.site + '` for a manual scrape, or `rssify serve`.');
      } catch (e) {
        console.error(`\nadd failed: ${(e as Error).message}\n`);
        process.exitCode = 1;
      }
    });
  });

program
  .command('rename')
  .description('Set a site\'s display name (used as the feed <title>).')
  .argument('<site>', 'site identifier')
  .argument('<name>', 'new display name')
  .action(async (site: string, name: string) => {
    await withDb(async (db) => {
      if (!getSite(db, site)) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      const t = name.trim();
      if (!t) {
        console.error('name cannot be empty');
        process.exitCode = 1;
        return;
      }
      updateSiteTitle(db, site, t);
      console.log(`renamed ${site} → ${t}`);
    });
  });

program
  .command('list')
  .description('List registered sites.')
  .action(async () => {
    await withDb((db) => {
      const sites = listSites(db);
      if (!sites.length) {
        console.log('No sites registered yet. Run `rssify add <url>`.');
        return;
      }
      const header = ['site', '#sections', 'schedule', 'last_scrape', 'status', '#items'];
      const rows = sites.map((s) => {
        const sections = listSections(db, s.site).length;
        const items = countItems(db, s.site);
        return [
          s.site,
          String(sections),
          s.schedule,
          s.last_scrape_at ? new Date(s.last_scrape_at).toISOString() : '-',
          s.last_scrape_status ?? '-',
          String(items),
        ];
      });
      printTable(header, rows);
    });
  });

program
  .command('schedule')
  .description("View or set a site's cron schedule (e.g. '0 * * * *' = hourly). The scheduler reads it on `rssify serve`.")
  .argument('<site>', 'site identifier')
  .argument('[cron]', "cron expression (e.g. '0 * * * *'); omit to show the current schedule")
  .action(async (site: string, cron?: string) => {
    await withDb((db, config) => {
      const s = getSite(db, site);
      if (!s) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      const effective = s.schedule || config.defaults.schedule;
      if (cron === undefined) {
        const next = nextCronRun(effective, Date.now());
        console.log(`${site}: schedule = ${effective}  (next run ${new Date(next).toISOString()})`);
        return;
      }
      if (!validateCron(cron)) {
        console.error(`invalid cron expression: ${cron}`);
        process.exitCode = 1;
        return;
      }
      updateSiteSchedule(db, site, cron);
      const next = nextCronRun(cron, Date.now());
      console.log(`set ${site}: schedule = ${cron}  (next run ${new Date(next).toISOString()})`);
      console.log('restart `rssify serve` for the scheduler to pick it up');
    });
  });

program
  .command('delay')
  .description('View or set a site\'s random scrape-delay band in seconds (per-site).')
  .argument('<site>', 'site identifier')
  .argument('[lower]', 'lower bound in seconds (e.g. 15)')
  .argument('[upper]', 'upper bound in seconds (e.g. 30); defaults to lower')
  .action(async (site: string, lower?: string, upper?: string) => {
    await withDb(async (db, config) => {
      const s = getSite(db, site);
      if (!s) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      let cfg: Record<string, unknown> = {};
      try {
        cfg = JSON.parse(s.config_json);
      } catch {
        cfg = {};
      }
      const sc = cfg.scrape_delay && typeof cfg.scrape_delay === 'object' ? (cfg.scrape_delay as Record<string, unknown>) : undefined;
      const cur = sc ?? config.defaults.scrape_delay;
      if (lower === undefined) {
        const src = sc ? 'per-site override' : 'instance default (defaults.scrape_delay)';
        console.log(`${site}: scrape_delay = { lower_sec: ${cur.lower_sec}, upper_sec: ${cur.upper_sec} } (${src})`);
        return;
      }
      const lo = Number(lower);
      const up = Number(upper === undefined ? lower : upper);
      if (!Number.isFinite(lo) || !Number.isFinite(up) || lo < 0 || up < 0) {
        console.error('bounds must be non-negative numbers (seconds)');
        process.exitCode = 1;
        return;
      }
      cfg.scrape_delay = { lower_sec: lo, upper_sec: up };
      updateSiteConfig(db, site, JSON.stringify(cfg));
      console.log(`set ${site}: scrape_delay = { lower_sec: ${lo}, upper_sec: ${up} }`);
    });
  });

program
  .command('limit')
  .description("View or set a site's discovery candidate cap (per-site override of defaults.discover_max).")
  .argument('<site>', 'site identifier')
  .argument('[n]', 'candidate cap (e.g. 250), or "none" to clear the override')
  .action(async (site: string, n?: string) => {
    await withDb(async (db, config) => {
      const s = getSite(db, site);
      if (!s) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      let cfg: Record<string, unknown> = {};
      try {
        cfg = JSON.parse(s.config_json);
      } catch {
        cfg = {};
      }
      const ext =
        cfg.extract && typeof cfg.extract === 'object'
          ? (cfg.extract as Record<string, unknown>)
          : undefined;
      const perSite = typeof ext?.max === 'number' ? ext.max : undefined;
      if (n === undefined) {
        const eff = perSite ?? config.defaults.discover_max;
        const src =
          perSite !== undefined
            ? `per-site override (extract.max = ${perSite})`
            : `global default (defaults.discover_max = ${config.defaults.discover_max})`;
        console.log(`${site}: discover cap = ${eff} (${src})`);
        return;
      }
      if (n === 'none') {
        if (ext && 'max' in ext) {
          delete ext.max;
          updateSiteConfig(db, site, JSON.stringify(cfg));
          console.log(`cleared ${site}: per-site override removed; effective cap = ${config.defaults.discover_max} (global default)`);
        } else {
          console.log(`${site}: no per-site override to clear`);
        }
        return;
      }
      const v = Number(n);
      if (!Number.isFinite(v) || v < 1) {
        console.error('cap must be a positive integer, or "none"');
        process.exitCode = 1;
        return;
      }
      const next = { ...cfg, extract: { ...(ext ?? {}), max: Math.floor(v) } };
      updateSiteConfig(db, site, JSON.stringify(next));
      console.log(`set ${site}: discover cap = ${Math.floor(v)} (per-site override of defaults.discover_max)`);
    });
  });

program
  .command('follow')
  .description("View or set a site's pagination-follow behavior (per-site override of defaults.follow / defaults.follow_depth / defaults.follow_until_404).")
  .argument('<site>', 'site identifier')
  .argument('[action]', 'on | off | until404 | <depth> | none')
  .action(async (site: string, action?: string) => {
    await withDb(async (db, config) => {
      const s = getSite(db, site);
      if (!s) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      let cfg: Record<string, unknown> = {};
      try {
        cfg = JSON.parse(s.config_json);
      } catch {
        cfg = {};
      }
      const ext =
        cfg.extract && typeof cfg.extract === 'object'
          ? (cfg.extract as Record<string, unknown>)
          : undefined;
      const perFollow = typeof ext?.follow === 'boolean' ? ext.follow : undefined;
      const perDepth = typeof ext?.followDepth === 'number' ? ext.followDepth : undefined;
      const perUntil404 = typeof ext?.followUntil404 === 'boolean' ? ext.followUntil404 : undefined;
      if (action === undefined) {
        const until = perUntil404 ?? config.defaults.follow_until_404;
        if (until) {
          const src =
            perUntil404 !== undefined
              ? `until-404 override (extract.followUntil404 = true)`
              : `global default (defaults.follow_until_404 = true)`;
          console.log(`${site}: follow = until-404 (crawl pagination until a page returns 404) — ${src}`);
          return;
        }
        const follow = perFollow ?? config.defaults.follow;
        const depth = perDepth ?? config.defaults.follow_depth;
        const src = [
          perFollow !== undefined ? `follow override (extract.follow = ${perFollow})` : `global default (defaults.follow = ${config.defaults.follow})`,
          perDepth !== undefined ? `depth override (extract.followDepth = ${perDepth})` : `global default (defaults.follow_depth = ${config.defaults.follow_depth})`,
        ].join('; ');
        console.log(`${site}: follow = ${follow ? 'on' : 'off'}, depth = ${depth} (fetches 1 index + ${depth} follow = ${depth + 1} pages) — ${src}`);
        return;
      }
      const next = { ...cfg, extract: { ...(ext ?? {}) } };
      if (action === 'on') {
        next.extract.follow = true;
        delete next.extract.followUntil404;
        updateSiteConfig(db, site, JSON.stringify(next));
        console.log(`set ${site}: follow = on (per-site override)`);
        return;
      }
      if (action === 'off') {
        next.extract.follow = false;
        delete next.extract.followUntil404;
        updateSiteConfig(db, site, JSON.stringify(next));
        console.log(`set ${site}: follow = off (per-site override — index page only)`);
        return;
      }
      if (action === 'until404' || action === 'until-404') {
        next.extract.follow = true;
        next.extract.followUntil404 = true;
        delete next.extract.followDepth;
        updateSiteConfig(db, site, JSON.stringify(next));
        console.log(`set ${site}: follow = until-404 (crawl pagination until a page returns 404)`);
        return;
      }
      if (action === 'none') {
        if (ext && ('follow' in ext || 'followDepth' in ext || 'followUntil404' in ext)) {
          delete next.extract.follow;
          delete next.extract.followDepth;
          delete next.extract.followUntil404;
          updateSiteConfig(db, site, JSON.stringify(next));
          console.log(`cleared ${site}: follow/depth/until-404 overrides removed; effective = ${config.defaults.follow_until_404 ? 'until-404' : `${config.defaults.follow ? 'on' : 'off'}, depth ${config.defaults.follow_depth}`} (global defaults)`);
        } else {
          console.log(`${site}: no follow/depth/until-404 overrides to clear`);
        }
        return;
      }
      const v = Number(action);
      if (!Number.isFinite(v) || v < 0 || v > 8) {
        console.error('action must be on | off | until404 | none, or a depth 0-8');
        process.exitCode = 1;
        return;
      }
      // Setting a depth implies following: enable it and set the page count.
      next.extract.follow = true;
      next.extract.followDepth = Math.floor(v);
      delete next.extract.followUntil404;
      updateSiteConfig(db, site, JSON.stringify(next));
      console.log(`set ${site}: follow = on, depth = ${Math.floor(v)} (fetches 1 index + ${Math.floor(v)} follow = ${Math.floor(v) + 1} pages)`);
    });
  });

program
  .command('images')
  .description("View or set whether a site's feeds strip pictures (per-site override of defaults.ignore_images).")
  .argument('<site>', 'site identifier')
  .argument('[action]', 'on (text-only) | off (keep pictures) | none')
  .action(async (site: string, action?: string) => {
    await withDb(async (db, config) => {
      const s = getSite(db, site);
      if (!s) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      let cfg: Record<string, unknown> = {};
      try {
        cfg = JSON.parse(s.config_json);
      } catch {
        cfg = {};
      }
      const perSite = typeof cfg.ignore_images === 'boolean' ? cfg.ignore_images : undefined;
      if (action === undefined) {
        const eff = perSite ?? config.defaults.ignore_images;
        const src =
          perSite !== undefined
            ? `per-site override (config_json.ignore_images = ${perSite})`
            : `global default (defaults.ignore_images = ${config.defaults.ignore_images})`;
        console.log(`${site}: pictures = ${eff ? 'stripped (text only)' : 'kept'} — ${src}`);
        return;
      }
      if (action === 'on') {
        cfg.ignore_images = true;
        updateSiteConfig(db, site, JSON.stringify(cfg));
        console.log(`set ${site}: pictures = stripped (text only) — applies to feeds + cleaned pages`);
        return;
      }
      if (action === 'off') {
        cfg.ignore_images = false;
        updateSiteConfig(db, site, JSON.stringify(cfg));
        console.log(`set ${site}: pictures = kept`);
        return;
      }
      if (action === 'none') {
        if ('ignore_images' in cfg) {
          delete cfg.ignore_images;
          updateSiteConfig(db, site, JSON.stringify(cfg));
          console.log(`cleared ${site}: override removed; effective = ${config.defaults.ignore_images ? 'stripped' : 'kept'} (global default)`);
        } else {
          console.log(`${site}: no ignore_images override to clear`);
        }
        return;
      }
      console.error('action must be on | off | none');
      process.exitCode = 1;
    });
  });

program
  .command('sitemap')
  .description('Sitemap hint management for existing feeds.')
  .addCommand(
    new Command('refresh')
      .description(
        "Read the site's robots.txt once and add its advertised Sitemap: URLs to the feed's sitemap inventory as UNSELECTED candidates — or save explicit URLs with --sitemap-url. Select the ones you want in Admin (feed → Extraction config) before runtime scrapes use them; existing selections are not reset, and robots.txt is never fetched at crawl time.",
      )
      .argument('<site>', 'site identifier')
      .option(
        '--sitemap-url <url>',
        'save this explicit sitemap URL instead of reading robots.txt (repeatable)',
        (value: string, previous: string[]) => [...previous, value],
        [] as string[],
      )
      .option('--dry-run', 'show what would be saved without writing anything')
      .action(async (site: string, opts: { sitemapUrl?: string[]; dryRun?: boolean }) => {
        await withDb(async (db, config) => {
          try {
            const outcome = await refreshSiteSitemaps(db, config, site, {
              sitemapUrls: opts.sitemapUrl,
              dryRun: opts.dryRun,
            });
            printSitemapRefreshOutcome(outcome);
            if (outcome.status === 'unsupported' || outcome.status === 'fetch-failed') {
              process.exitCode = 1;
            }
          } catch (e) {
            console.error(`sitemap refresh failed: ${(e as Error).message}`);
            process.exitCode = 1;
          }
        });
      }),
  );

program
  .command('gnews')
  .description("Register Google News topics — each topic is backed by a Google Alerts Atom feed URL. Actions: add <topic> <feed-url> | list | rm <topic> | repair-dates")
  .argument('[action]', 'add | list | rm | repair-dates')
  .argument('[topic]', 'topic name, e.g. \"Stablecoin\" (an alert you configured on google.com/alerts)')
  .argument('[feedUrl]', "the topic's Google Alerts Atom feed URL (see below)")
  .action(async (action?: string, topic?: string, feedUrl?: string) => {
    // GNEWS_SITE is the fixed site identifier; each topic becomes a section.
    const GNEWS_SITE = 'googlenews';
    await withDb(async (db, config) => {
      const printList = () => {
        const s = getSite(db, GNEWS_SITE);
        if (!s) {
          console.log('no Google News topics registered yet — add one with `rssify gnews add <topic> <feed-url>`');
          return;
        }
        const sections = listSections(db, GNEWS_SITE);
        console.log(`${s.title} (${s.site}) — ${sections.length} topic(s)`);
        for (const sec of sections) {
          console.log(`  ${sec.title.trim() || sec.section}  ->  /${GNEWS_SITE}/${sec.section}`);
          console.log(`       ${sec.index_url}`);
        }
        console.log(`merged feed: http://127.0.0.1:3000/${GNEWS_SITE}`);
      };
      if (action === 'list') {
        printList();
        return;
      }
      if (action === 'repair-dates') {
        const sections = listSections(db, GNEWS_SITE);
        if (sections.length === 0) {
          console.log('no Google News topics registered');
          return;
        }
        const backends = buildBackends(config);
        let feedEntries = 0;
        let matched = 0;
        let changed = 0;
        let skippedTopics = 0;
        const oneDayMs = 24 * 60 * 60 * 1000;
        const isAtomFeed = (xml: string): boolean => {
          const doc = xml.replace(/^\uFEFF/, '');
          const withoutComments = doc.replace(/<!--[\s\S]*?-->/g, '').trim();
          const completeRoot =
            /^(?:<\?xml[^>]*\?>\s*)?<feed\b[^>]*\/>$/i.test(withoutComments) ||
            /<\/feed>\s*$/i.test(withoutComments);
          if (!completeRoot) return false;
          try {
            const $ = cheerioLoad(doc, { xmlMode: true });
            const roots = $.root()
              .children()
              .toArray()
              .filter((node) => typeof (node as { tagName?: unknown }).tagName === 'string');
            return roots.length === 1 && (roots[0] as { tagName?: string }).tagName?.toLowerCase() === 'feed';
          } catch {
            return false;
          }
        };
        const feedItems: { section: string; url: string; title?: string; publishedAt: number }[] = [];
        for (const sec of sections) {
          let xml: string;
          try {
            xml = await backends.plain.fetch(sec.index_url, {
              headers: { accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8' },
            });
          } catch {
            skippedTopics++;
            continue;
          }
          if (!isAtomFeed(xml)) {
            skippedTopics++;
            continue;
          }
          for (const item of parseGoogleAlertsFeed(xml)) {
            feedEntries++;
            if (!item.publishedAtOverride) continue;
            const publishedAt = Date.parse(item.publishedAtOverride);
            if (!Number.isFinite(publishedAt)) continue;
            feedItems.push({
              section: sec.section,
              url: normalizeUrl(item.url),
              title: item.hintTitle,
              publishedAt,
            });
          }
        }
        if (feedItems.length === 0) {
          console.log(`Google News date repair: ${feedEntries} feed entries, 0 stored matches, 0 stored matches updated, ${skippedTopics} skipped topics`);
          if (skippedTopics === sections.length) process.exitCode = 1;
          return;
        }
        const sectionUrls = new Map(sections.map((sec) => [sec.section, sec.index_url]));
        const applyRepair = db.transaction(() => {
          const currentSectionUrls = new Map(listSections(db, GNEWS_SITE).map((sec) => [sec.section, sec.index_url]));
          type ItemMatchRow = {
            hash: string;
            url: string;
            title: string;
            published_at: number | null;
            published_at_explicit: 0 | 1;
            first_seen: number;
            sections: Set<string>;
          };
          const feedUrls = new Set(feedItems.map((item) => item.url));
          const feedTitles = new Set<string>();
          for (const item of feedItems) if (item.title) feedTitles.add(item.title);
          const rows = db.prepare('SELECT hash, url, title, published_at, published_at_explicit, first_seen FROM items WHERE site=?');
          const retainedByHash = new Map<string, ItemMatchRow>();
          const byUrl = new Map<string, ItemMatchRow>();
          const byTitle = new Map<string, { row: ItemMatchRow; count: number }>();
          for (const entry of rows.iterate(GNEWS_SITE)) {
            const stored = entry as Omit<ItemMatchRow, 'sections'>;
            const urlWanted = feedUrls.has(stored.url);
            const titleWanted = feedTitles.has(stored.title);
            if (!urlWanted && !titleWanted) continue;
            const row: ItemMatchRow = {
              hash: stored.hash,
              url: stored.url,
              title: stored.title,
              published_at: stored.published_at,
              published_at_explicit: stored.published_at_explicit,
              first_seen: stored.first_seen,
              sections: new Set(),
            };
            retainedByHash.set(row.hash, row);
            if (urlWanted && !byUrl.has(row.url)) byUrl.set(row.url, row);
            if (titleWanted) {
              const existingTitle = byTitle.get(row.title);
              if (existingTitle) existingTitle.count++;
              else byTitle.set(row.title, { row, count: 1 });
            }
          }
          const memberships = db.prepare('SELECT hash, section FROM item_sections WHERE site=?');
          for (const entry of memberships.iterate(GNEWS_SITE)) {
            const membership = entry as { hash: string; section: string };
            const row = retainedByHash.get(membership.hash);
            if (row) row.sections.add(membership.section);
          }
          const candidates = new Map<string, {
            existing: ItemMatchRow;
            timestamps: Set<number>;
          }>();
          for (const feedItem of feedItems) {
            if (currentSectionUrls.get(feedItem.section) !== sectionUrls.get(feedItem.section)) continue;
            const byUrlMatch = byUrl.get(feedItem.url);
            const titleMatch = !byUrlMatch && feedItem.title ? byTitle.get(feedItem.title) : undefined;
            const existing = byUrlMatch ?? (titleMatch?.count === 1 ? titleMatch.row : undefined);
            if (!existing || !existing.sections.has(feedItem.section)) continue;
            if (existing.published_at_explicit !== 1 && existing.sections.size !== 1) continue;
            matched++;
            if (feedItem.publishedAt > existing.first_seen + oneDayMs) continue;
            let candidate = candidates.get(existing.hash);
            if (!candidate) {
              candidate = { existing, timestamps: new Set() };
              candidates.set(existing.hash, candidate);
            }
            candidate.timestamps.add(feedItem.publishedAt);
          }
          for (const candidate of candidates.values()) {
            const existing = candidate.existing;
            const timestamps = [...candidate.timestamps];
            if (timestamps.length !== 1) continue;
            const publishedAt = timestamps[0];
            if (existing.published_at !== publishedAt) {
              changed += updateItemPublishedAtByHash(db, GNEWS_SITE, existing.hash, publishedAt);
            }
          }
        });
        applyRepair.immediate();
        console.log(`Google News date repair: ${feedEntries} feed entries, ${matched} stored matches, ${changed} stored matches updated, ${skippedTopics} skipped topics`);
        return;
      }
      if (action === 'rm') {
        if (!topic || !topic.trim()) {
          console.error('usage: rssify gnews rm <topic>');
          process.exitCode = 1;
          return;
        }
        const section = slugify(topic);
        if (!getSection(db, GNEWS_SITE, section)) {
          console.error(`no such topic '${topic}' (section '${section}') — use \`rssify gnews list\``);
          process.exitCode = 1;
          return;
        }
        deleteSection(db, GNEWS_SITE, section);
        deleteOrphanItems(db, GNEWS_SITE);
        console.log(`removed topic '${topic}' (/${GNEWS_SITE}/${section})`);
        return;
      }
      if (action === 'add') {
        if (!topic || !topic.trim() || !feedUrl || !feedUrl.trim()) {
          console.error('usage: rssify gnews add <topic> <feed-url>');
          console.error('feed-url example: https://www.google.com/alerts/feeds/<userid>/<alertid>');
          process.exitCode = 1;
          return;
        }
        const section = slugify(topic);
        if (!isValidIdentifier(section) || section.length === 0) {
          console.error(`invalid topic name '${topic}' → section id '${section}'`);
          process.exitCode = 1;
          return;
        }
        let feedUrlOk = false;
        try {
          const u = new URL(feedUrl);
          feedUrlOk = /^https?:$/i.test(u.protocol);
        } catch {
          feedUrlOk = false;
        }
        if (!feedUrlOk) {
          console.error(`invalid feed url: ${feedUrl}`);
          process.exitCode = 1;
          return;
        }
        const existing = getSite(db, GNEWS_SITE);
        if (!existing) {
          insertSite(db, {
            site: GNEWS_SITE,
            url: 'https://news.google.com/',
            title: 'Google News',
            description: 'Google News topics (indexed via Google Alerts feeds)',
            schedule: config.defaults.schedule,
            config_json: '{}',
            module_path: 'sites/googlenews.ts',
            private: 0,
            created_at: nowMs(),
          });
          console.log(`created site '${GNEWS_SITE}' (module sites/googlenews.ts)`);
        }
        if (getSection(db, GNEWS_SITE, section)) {
          console.error(`topic '${topic}' already registered (section '${section}') — use \`rssify gnews rm ${topic}\` first`);
          process.exitCode = 1;
          return;
        }
        const title = topic.trim();
        insertSection(db, {
          site: GNEWS_SITE,
          section,
          index_url: feedUrl.trim(),
          title,
          description: '',
          created_at: nowMs(),
        });
        console.log(`registered Google News topic '${title}' → /${GNEWS_SITE}/${section}`);
        console.log('  next: `rssify scrape ' + GNEWS_SITE + '` to fetch its articles');
        return;
      }
      console.error('usage: rssify gnews <add <topic> <feed-url> | list | rm <topic> | repair-dates>');
      process.exitCode = 1;
    });
  });

program
  .command('reprofile')
  .description('Re-probe a site and update its auto-adaptive extraction profile.')
  .argument('<site>', 'site identifier')
  .action(async (site: string) => {
    await withDb(async (db, config) => {
      if (!getSite(db, site)) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      const mode = await reprofileSite(db, config, site, {
        info: (m: string) => console.log(m),
        warn: (m: string) => console.warn(m),
      });
      if (mode === 'skipped') return;
      if (mode === null) process.exitCode = 1;
    });
  });

program
  .command('reprocess')
  .description('Re-clean stored items from saved raw HTML — no re-scrape. Re-runs readability + metadata extraction on data/<site>/<hash>.raw.html and updates content, publish date, and title where they improved.')
  .argument('<site>', 'site identifier')
  .option('--refetch', 're-fetches each item through the engine and refreshes existing raw captures')
  .action(async (site: string, opts: { refetch?: boolean }) => {
    await withDb(async (db, config) => {
      const siteRow = getSite(db, site);
      if (!siteRow) {
        console.error(`no such site: ${site}`);
        process.exitCode = 1;
        return;
      }
      let siteCfg: Record<string, unknown> = {};
      try {
        siteCfg = JSON.parse(siteRow.config_json ?? '{}');
      } catch {
        siteCfg = {};
      }
      if (siteCfg['template'] === YOUTUBE_CHANNEL_TEMPLATE) {
        console.log(
          `reprocess: skipping '${site}' — explicit youtube-channel source (its stored transcript/LLM summaries are not re-cleaned from HTML)`,
        );
        // The one thing reprocess DOES do for a video source: refresh an item
        // published before its video/transcript existed, in place. Its transcript
        // summary is NOT re-cleaned from HTML — the module rebuilds it from the
        // video's transcript exactly as the live scrape path does (same shared
        // helper), so no duplicate appears and nothing is removed.
        const mod = (await import(pathToFileURL(resolve(ROOT, siteRow.module_path)).href)) as {
          default?: { refreshStoredItems?: StoredItemRefresher };
          refreshStoredItems?: StoredItemRefresher;
        };
        const refresh = mod.refreshStoredItems ?? mod.default?.refreshStoredItems;
        if (typeof refresh === 'function') {
          const log: Logger = siteLogger(site);
          const band = delayBandMs(siteCfg, config.defaults.scrape_delay);
          const backends = withRateLimit(buildBackends(config, log), band, site, log);
          const ctx = makeContext(db, site, config, 'refresh');
          const res = await refresh(ctx, backends, { db, site, config, log, explicit: true });
          console.log(
            `reprocess: ${site} — refreshed ${res.refreshed} premature video item(s) in place (${res.checked} checked)`,
          );
        }
        return;
      }
      // Without --refetch, only items saved with raw HTML can be reprocessed
      // locally. With --refetch, every stored item is re-fetched through the
      // engine, whether or not it already has a raw capture.
      const rows = (
        opts.refetch
          ? db.prepare('SELECT * FROM items WHERE site=?').all(site)
          : db.prepare('SELECT * FROM items WHERE site=? AND raw_path IS NOT NULL').all(site)
      ) as ItemRow[];
      if (rows.length === 0) {
        console.log(
          opts.refetch
            ? `no stored items for '${site}' to re-fetch`
            : `no items with saved raw HTML for '${site}' — raw is stored on scrape (defaults.store_raw)`,
        );
        return;
      }
      const log: Logger = siteLogger(site);
      const band = delayBandMs(siteCfg, config.defaults.scrape_delay);
      const backends = withRateLimit(buildBackends(config, log), band, site, log);
      let changed = 0;
      let same = 0;
      let failed = 0;
      for (const row of rows) {
        let raw: string;
        let expectedRaw: RawSnapshot | undefined;
        let localRawSnapshot: ExistingRawSnapshot | undefined;
        let observedCapture: { status: number | null; finalUrl: string | null } | null = null;
        let backfilledRaw = false;
        const recordedRawPath = row.raw_path;
        const engine = opts.refetch ? config.defaults.engine : null;
        if (opts.refetch) {
          if (recordedRawPath) {
            const rawPath = resolve(ROOT, recordedRawPath);
            try {
              expectedRaw = { path: rawPath, version: rawFileVersion(rawPath) };
            } catch (e) {
              failed++;
              console.log(`FAIL ${String(e).slice(0, 160)} ${row.url}`);
              continue;
            }
          }
          const existingCaptureFetch = Boolean(recordedRawPath && expectedRaw && expectedRaw.version !== null);
          try {
            if (existingCaptureFetch) {
              const fetched = await fetchRawArticleWithObservation(backends, engine as string, row.url);
              raw = fetched.html;
              observedCapture = { status: fetched.status, finalUrl: fetched.finalUrl };
              if (
                observedCapture.status !== null &&
                (observedCapture.status < 200 || observedCapture.status >= 300)
              ) {
                failed++;
                console.log(`FAIL refetched target status ${observedCapture.status} ${row.url}`);
                continue;
              }
            } else {
              raw = await fetchRawArticle(backends, engine as string, row.url);
            }
            if (!recordedRawPath && engine !== 'firecrawl') {
              const dataDir = resolve(ROOT, config.storage.data_dir, site);
              const rawFileName = `${row.hash}.raw.html`;
              const rawFilePath = join(dataDir, rawFileName);
              const rawStoredPath = join(config.storage.data_dir, site, rawFileName);
              const outcome = commitBackfillRawCapture(db, row, rawFilePath, rawStoredPath, raw);
              if (outcome === 'stale') {
                failed++;
                console.log(`FAIL stale item ${row.url}`);
                continue;
              }
              row.raw_path = rawStoredPath;
              expectedRaw = { path: rawFilePath, version: sha1(raw) };
              backfilledRaw = true;
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            const targetError = e instanceof Error &&
              typeof (e as Error & { status?: unknown }).status === 'number' &&
              /^firecrawl (?:target returned|returned no HTML for)/.test(msg);
            if (!targetError) throw e;
            failed++;
            console.log(`FAIL ${String(e).slice(0, 160)} ${row.url}`);
            continue;
          }
        } else {
          const rawPath = resolve(ROOT, row.raw_path as string);
          if (!existsSync(rawPath)) {
            failed++;
            console.log(`missing raw: ${row.url}`);
            continue;
          }
          raw = readFileSync(rawPath, 'utf8');
          localRawSnapshot = { path: rawPath, version: sha1(raw) };
        }
        try {
          const ext = (siteCfg['extract'] ?? {}) as Record<string, unknown>;
          const adMarkers = Array.isArray(ext['ad_markers'])
            ? (ext['ad_markers'] as unknown[]).map(String)
            : [];
          const boilerplateMarkers = resolveBoilerplateMarkers(config, siteCfg);
          const existingRaw: ExistingRawSnapshot | null =
            recordedRawPath && expectedRaw && expectedRaw.version !== null
              ? { path: expectedRaw.path, version: expectedRaw.version }
              : null;
          // Worker-threaded cleaner: jsdom 29 retains one window per parse
          // (~35–40x doc size) even after close()+GC, which is what OOM-crashed
          // whole-backlog reprocess runs. cleanHtmlAsync recycles the worker on
          // a byte/item budget so the leak dies with the worker, not the process.
          const observedDestination = (() => {
            const rawUrl = observedCapture?.finalUrl;
            if (!rawUrl) return null;
            try {
              const parsed = new URL(rawUrl);
              return parsed.protocol === 'http:' || parsed.protocol === 'https:'
                ? parsed.toString()
                : null;
            } catch {
              return null;
            }
          })();
          const guarded = opts.refetch && existingRaw !== null;
          if (guarded && !observedDestination) {
            failed++;
            console.log(`FAIL refetched HTML destination unknown ${row.url}`);
            continue;
          }
          if (guarded) {
            const documentKey = (value: string): string | null => {
              try {
                return new URL(normalizeUrl(value)).toString();
              } catch {
                return null;
              }
            };
            const observedKey = documentKey(observedDestination as string);
            if (!observedKey || observedKey !== documentKey(row.url)) {
              failed++;
              console.log(`FAIL refetched redirect changes document base ${row.url}`);
              continue;
            }
          }
          const identityUrls = (() => {
            if (!guarded || !observedDestination) return undefined;
            const urls = new Set<string>();
            for (const value of [observedDestination, row.url]) {
              try {
                const base = new URL(normalizeUrl(value));
                urls.add(base.toString());
                const alternate = new URL(base.toString());
                alternate.hostname = /^www\./i.test(alternate.hostname)
                  ? alternate.hostname.replace(/^www\./i, '')
                  : `www.${alternate.hostname}`;
                urls.add(alternate.toString());
              } catch {
                /* ignore malformed candidate */
              }
            }
            return [...urls];
          })();
          const cleaned = await cleanHtmlAsync(raw, row.url, {
            adMarkers,
            boilerplateMarkers,
            log,
            ...(identityUrls ? { identityUrls } : {}),
          });
          const meta = extractMetadata(
            raw,
            observedDestination ?? row.url,
            identityUrls ? { identityUrls } : undefined,
          );
          const newContent = cleaned ? withHeroImage(cleaned.content, meta.image, row.url) : null;
          if (guarded) {
            const identityUrl = new URL(observedDestination as string);
            const canonicalHost = (value: URL): string => value.host.replace(/^www\./i, '');
            const exactOrigin = (candidate: string | undefined): boolean => {
              if (!candidate) return false;
              try {
                return new URL(candidate).origin === identityUrl.origin;
              } catch {
                return false;
              }
            };
            const aliasOrigin = (candidate: string | undefined): boolean => {
              if (!candidate) return false;
              try {
                const parsed = new URL(candidate);
                return (
                  parsed.protocol === identityUrl.protocol &&
                  parsed.port === identityUrl.port &&
                  canonicalHost(parsed) === canonicalHost(identityUrl)
                );
              } catch {
                return false;
              }
            };
            const equivalentCanonical = (candidate: string): boolean => {
              try {
                const normalize = (value: string) => {
                  const parsed = new URL(normalizeUrl(value));
                  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
                  parsed.hostname = parsed.hostname.replace(/^www\./i, '');
                  return parsed.toString();
                };
                return normalize(candidate) === normalize(row.url);
              } catch {
                return false;
              }
            };
            const selectHint = (candidate: string | undefined): string | null => {
              if (!candidate) return null;
              if (exactOrigin(candidate)) return candidate;
              if (aliasOrigin(candidate) && equivalentCanonical(candidate)) return candidate;
              return null;
            };
            const trustedCanonical =
              selectHint(meta.canonical) ?? selectHint(meta.ogUrl) ?? observedDestination;
            if (!trustedCanonical || !equivalentCanonical(trustedCanonical)) {
              failed++;
              console.log(`FAIL refetched HTML canonical mismatch ${row.url}`);
              continue;
            }
            const finalText = cleaned ? textFromHtml(cleaned.content) : '';
            const verdict = cleaned ? looksLikeJunkBody(finalText, cleaned.content) : null;
            const picture = cleaned ? looksLikePictureItem(cleaned.content, finalText) : false;
            const accessWall = cleaned ? looksLikeAccessWall(finalText) : false;
            const footerPlate = cleaned ? looksLikeFooterPlate(finalText) : false;
            const paywalled = cleaned ? isPaywalledText(cleaned.text, siteCfg) : false;
            if (
              !cleaned ||
              paywalled ||
              accessWall ||
              footerPlate ||
              (verdict?.junk === true && !picture)
            ) {
              failed++;
              console.log(`FAIL refetched HTML could not be cleaned ${row.url}`);
              continue;
            }
          }
          const updates: Record<string, unknown> = {};
          const files: ItemFileWrite[] = [];
          let localContentFile: { path: string; content: string } | undefined;
          if (cleaned && newContent) {
            const newHash = sha1(newContent);
            if (newHash !== row.content_hash) {
              updates.content_hash = newHash;
              if (guarded) {
                files.push({ path: resolve(ROOT, row.content_path), content: newContent });
              } else {
                localContentFile = { path: resolve(ROOT, row.content_path), content: newContent };
              }
            }
          }
          if (guarded && existingRaw && sha1(raw) !== existingRaw.version) {
            files.push({ path: resolve(ROOT, recordedRawPath as string), content: raw });
          }
          // Use the original first_seen, not the time of reprocessing: a
          // future event in the raw page must not become a publication date.
          const pageDate = meta.publishedAt ? Date.parse(meta.publishedAt) : null;
          const explicitPageDate = (meta.explicitPublishedAtCandidates ?? [])
            .map((candidate) => Date.parse(candidate))
            .find((timestamp) => isEligiblePublishedDate(timestamp, row.first_seen));
          const storedEligible = isEligiblePublishedDate(row.published_at, row.first_seen);
          const eligiblePageDate = isEligiblePublishedDate(pageDate, row.first_seen);
          let dateUpdate: number | undefined;
          let dateWriteMode: 'invalid' | 'null' | 'replace' | undefined;
          if (row.published_at !== null && !storedEligible) {
            // An implausible future date is healed: to the first eligible
            // explicit publisher date on --refetch, otherwise first_seen. Any
            // stale explicit provenance is cleared because the date changed.
            dateUpdate =
              opts.refetch && explicitPageDate !== undefined ? explicitPageDate : row.first_seen;
            dateWriteMode = 'invalid';
          } else if (row.published_at === null) {
            const fill = opts.refetch && explicitPageDate !== undefined
              ? explicitPageDate
              : eligiblePageDate && pageDate !== null
                ? pageDate
                : undefined;
            if (fill !== undefined) {
              dateUpdate = fill;
              dateWriteMode = 'null';
            }
          } else if (
            opts.refetch &&
            row.published_at_explicit !== 1 &&
            explicitPageDate !== undefined &&
            explicitPageDate !== row.published_at
          ) {
            // A verified source-selected (Atom) date is never replaced by a
            // page-date refetch; only generic stored dates may be upgraded.
            dateUpdate = explicitPageDate;
            dateWriteMode = 'replace';
          }
          if ((!row.title || row.title === 'Untitled') && meta.title) {
            updates.title = meta.title;
          }
          if (dateUpdate !== undefined && dateWriteMode !== undefined) {
            updates.published_at = dateUpdate;
            if (dateWriteMode === 'invalid') updates.published_at_explicit = 0;
          }
          const keys = Object.keys(updates);
          if (guarded) {
            if (keys.length === 0 && files.length === 0) {
              same++;
              continue;
            }
            const warnings: Array<string> = [];
            const outcome = commitItemFilesAndMetadata(
              db,
              row,
              updates,
              files,
              existingRaw as ExistingRawSnapshot,
              (message) => warnings.push(message),
            );
            if (outcome === 'stale') {
              failed++;
              console.log(`FAIL stale item ${row.url}`);
              continue;
            }
            for (const warning of warnings) console.warn(`WARN ${warning} ${row.url}`);
            if (keys.length === 0) {
              changed++;
              console.log(`updated [raw] ${row.url}`);
              continue;
            }
            changed++;
          } else {
            if (keys.length === 0) {
              same++;
              continue;
            }
            let snapshot: RawSnapshot | null;
            if (!opts.refetch) snapshot = localRawSnapshot as ExistingRawSnapshot;
            else if (recordedRawPath) snapshot = { path: resolve(ROOT, recordedRawPath), version: null };
            else snapshot = backfilledRaw ? (expectedRaw as ExistingRawSnapshot) : null;
            const outcome = commitLocalItemUpdate(db, row, snapshot, updates, localContentFile);
            if (outcome === 'stale') {
              failed++;
              console.log(`FAIL stale item ${row.url}`);
              continue;
            }
            changed++;
          }
          const bits = [
            updates.content_hash ? 'content' : '',
            updates.published_at
              ? `date=${new Date(updates.published_at as number).toISOString()}`
              : '',
            updates.title ? 'title' : '',
          ].filter(Boolean);
          console.log(`updated [${bits.join(', ')}] ${row.url}`);
        } catch (e) {
          failed++;
          console.log(`FAIL ${String(e).slice(0, 160)} ${row.url}`);
        }
      }
console.log(`done: changed=${changed} same=${same} missing/failed=${failed}`);
      });
  });

program
  .command('scrape')
  .description('Run a manual scrape for a site — whole site, or one section (`scrape <site>` | `scrape <site>/<section>` | `scrape <site> <section>`).')
  .argument('<site>', 'site identifier — optionally `<site>/<section>`')
  .argument('[section]', 'only scrape this section')
  .option('--force', 're-discovers even if due time not reached (manual runs always scrape)')
  .action(async (site: string, section: string | undefined, opts: { force?: boolean }) => {
    let siteArg = site;
    let sectionArg = section;
    if (site.includes('/')) {
      const parts = site.split('/').filter((p) => p.length > 0);
      if (parts.length !== 2) {
        console.error(`invalid site/section '${site}' — expected <site>/<section>`);
        process.exitCode = 1;
        return;
      }
      siteArg = parts[0];
      if (sectionArg !== undefined && sectionArg !== parts[1]) {
        console.error(`section given twice with different values: '${site}' and '${section}'`);
        process.exitCode = 1;
        return;
      }
      sectionArg = parts[1];
    }
    await withDb(async (db, config) => {
      if (!getSite(db, siteArg)) {
        console.error(`unknown site '${siteArg}'`);
        process.exitCode = 1;
        return;
      }
      if (sectionArg !== undefined && !getSection(db, siteArg, sectionArg)) {
        console.error(`unknown section '${sectionArg}' on site '${siteArg}' — register it first: \`rssify add <section-index-url>\``);
        process.exitCode = 1;
        return;
      }
      console.log(`scraping ${siteArg}${sectionArg ? '/' + sectionArg : ''}…`);
      const result = await runSiteScrape(db, config, siteArg, sectionArg);
      if (!result) {
        console.log('skipped: another scrape already in flight for this site');
        return;
      }
      console.log(
        `done: status=${result.status} discovered=${result.discovered} new_items=${result.newItems}`,
      );
      if (result.error) console.log(`last error: ${result.error}`);
    });
  });

program
  .command('serve')
  .description('Start the HTTP server + scheduler.')
  .option('--port <port>', 'port to bind', undefined)
  .option('--host <host>', 'host to bind', undefined)
  .option('--all', 'serve every stored article in each feed (overrides defaults.feed_item_limit)')
  .option('--limit <n>', 'serve at most n articles per feed (0 = all)', undefined)
  .action(async (opts: { port?: string; host?: string; all?: boolean; limit?: string }) => {
    ensureConfig();
    const config = loadConfig();
    const { host, port } = resolveServeBind(config.server, opts);
    if (opts.all && opts.limit !== undefined) {
      console.error('pass either --all or --limit, not both');
      process.exit(1);
    }
    let feedLimit: number | undefined;
    if (opts.all) feedLimit = 0; // 0 = all, see createApp
    if (opts.limit !== undefined) {
      feedLimit = Number(opts.limit);
      if (!Number.isInteger(feedLimit) || feedLimit < 0) {
        console.error(`--limit must be a non-negative integer, got: ${opts.limit}`);
        process.exit(1);
      }
    }
    const db = openDb(config);
    // Admin dashboard is mounted at /admin (unless an existing feed owns that
    // path); it is inert until an admin password is configured
    // (rssify config set admin.password <pw>).
    const app = createApp(db, config, { ...(feedLimit !== undefined ? { feedLimit } : {}), admin: { paths: {} } });
    const scheduler = new Scheduler(db, config);
    scheduler.start();

    const feedNote = feedLimit === 0 ? 'all articles' : feedLimit !== undefined ? `${feedLimit} articles/feed` : `${config.defaults.feed_item_limit} articles/feed (default)`;
    serve({ fetch: app.fetch, port, hostname: host } as never, (info) => {
      logger.info({ host, port }, `rssify serving — feeds at http://${host}:${port}/<site> (${feedNote})`);
    });

    const shutdown = () => {
      logger.info('shutting down');
      scheduler.stop();
      try {
        db.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    // Keep the process alive (serve already does; this guards streamed pino fds).
  });

program
  .command('delete-article')
  .description('Delete exactly one stored article and its cleaned/raw/metadata artifacts.')
  .argument('<site>', 'site identifier from the article route')
  .argument('<hash>', '40-character hash from /<site>/item/<hash> on the HTML article listing')
  .action(async (site: string, hash: string) => {
    await withDb((db, config) => {
      try {
        const deleted = deleteStoredArticle(db, config, site, hash);
        console.log(`deleted article '${deleted.title}' (${deleted.hash}) from '${deleted.site}'`);
      } catch (error) {
        console.error(`delete-article failed: ${(error as Error).message}`);
        process.exitCode = 1;
      }
    });
  });

program
  .command('remove')
  .description('Unregister a site (cascades rows; keeps data/ by default) or one section.')
  .argument('<site>', 'site identifier')
  .argument('[section]', 'remove only this section')
  .option('--purge', 'additionally delete data/<site>/ from disk')
  .action(async (site: string, section: string | undefined, opts: { purge?: boolean }) => {
    await withDb((db, config) => {
      const row = getSite(db, site);
      if (!row) {
        console.error(`unknown site '${site}'`);
        process.exitCode = 1;
        return;
      }
      if (section) {
        deleteSection(db, site, section);
        deleteOrphanItems(db, site);
        console.log(`removed section '${section}' from '${site}'`);
        return;
      }
      deleteSite(db, site);
      const ownsModule = row.module_path === `sites/${site}.ts`;
      if (ownsModule) {
        rmSync(join(ROOT, 'sites', `${site}.ts`), { force: true });
        rmSync(join(ROOT, 'sites', `${site}.config.json`), { force: true });
      }
      if (opts.purge) {
        rmSync(join(ROOT, config.storage.data_dir, site), { recursive: true, force: true });
        console.log(
          `removed site '${site}' (${ownsModule ? 'module + sidecar + ' : ''}data purged)`,
        );
      } else {
        console.log(
          `removed site '${site}' (${ownsModule ? 'module + sidecar deleted; ' : ''}data/<site>/ kept on disk)`,
        );
      }
    });
  });

program
  .command('logs')
  .description('Recent scrape runs + log lines for a site.')
  .argument('<site>', 'site identifier')
  .option('--tail <n>', 'number of log lines to tail', '50')
  .action(async (site: string, opts: { tail: string }) => {
    await withDb((db) => {
      if (!getSite(db, site)) {
        console.error(`unknown site '${site}'`);
        process.exitCode = 1;
        return;
      }
      const runs = runsForSite(db, site, 20);
      if (runs.length) {
        console.log('\nRecent scrape runs:');
        printTable(
          ['id', 'started', 'status', 'discovered', 'new', 'quality', 'error'],
          runs.map((r) => {
            let q = '-';
            if (r.quality_json) {
              try {
                const qq = JSON.parse(r.quality_json) as { parsed?: number; bodyGood?: number; dateGood?: number };
                q = qq.parsed ? `${qq.bodyGood}/${qq.parsed} body, ${qq.dateGood}/${qq.parsed} date` : '-';  
              } catch {
                /* ignore */
              }
            }
            return [
              String(r.id),
              new Date(r.started_at).toISOString(),
              r.status ?? '-',
              String(r.discovered ?? '-'),
              String(r.new_items ?? '-'),
              q,
              (r.error ?? '').slice(0, 60) || '-',
            ];
          }),
        );
      }
      // Tail matching lines from the pino log file.
      const logFile = join(ROOT, 'logs', 'rssify.log');
      if (existsSync(logFile)) {
        const n = Math.max(1, parseInt(opts.tail, 10) || 50);
        const all = readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
        const lines = all
          .map((l) => {
            try {
              return JSON.parse(l) as { site?: string; time?: number; msg?: string; level?: number };
            } catch {
              return null;
            }
          })
          .filter((x): x is NonNullable<typeof x> => !!x && x.site === site)
          .slice(-n);
        if (lines.length) {
          console.log(`\nLast ${lines.length} log lines for '${site}':`);
          for (const l of lines) {
            console.log(
              `  ${new Date(l.time ?? Date.now()).toISOString()} ${lvl(l.level)} ${l.msg ?? ''}`,
            );
          }
        }
      }
      console.log('');
    });
  });

program
  .command('config')
  .description('Show or edit configuration (config.yaml + .env).')
  .argument('[action]', "show | set", 'show')
  .argument('[key]', 'dotted config path, e.g. defaults.engine_priority')
  .argument('[value]', 'value to set')
  .action(async (action: string, key?: string, value?: string) => {
    ensureConfig();
    if (action === 'show') {
      const config = loadConfig();
      const printObj = (obj: unknown, prefix = '') => {
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
            if (v && typeof v === 'object') printObj(v, prefix + k + '.');
            else {
              // Mask secrets
              const path = prefix + k;
              const redacted = /key|secret|token/i.test(path) && v ? '***' : String(v);
              console.log(`  ${path} = ${redacted}`);
            }
          }
        }
      };
      console.log('config.yaml + .env (secrets masked):');
      printObj(config);
      console.log('\n  env file: .env');
      console.log('  use `rssify config set <key> <value>` to change (api_key values go to .env)');
      return;
    }
    if (action === 'set') {
      if (!key) {
        console.error('usage: rssify config set <key> <value>');
        process.exitCode = 1;
        return;
      }
      if (value === undefined) {
        console.error('usage: rssify config set <key> <value>');
        process.exitCode = 1;
        return;
      }
      try {
        const envKey = configSet(key, value);
        if (envKey) console.log(`set ${key} → .env (${envKey})`);
        else console.log(`set ${key} → config.yaml`);
        console.log('note: a running `serve` process does not hot-reload config — restart it.');
      } catch (e) {
        console.error(`config set failed: ${(e as Error).message}`);
        process.exitCode = 1;
      }
      return;
    }
    console.error(`unknown config action '${action}' (use show or set)`);
    process.exitCode = 1;
  });

function printTable(header: string[], rows: string[][]): void {
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const fmt = (row: string[]) => row.map((c, i) => c.padEnd(widths[i])).join('  ');
  console.log(fmt(header));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(fmt(r));
}

function lvl(n: number | undefined): string {
  if (n === undefined) return '?';
  return n === 10 ? 'trace' : n === 20 ? 'debug' : n === 30 ? 'info' : n === 40 ? 'warn' : n === 50 ? 'error' : 'fatal';
}

function sitemapUrlList(urls: string[]): string {
  return urls.length ? urls.join(', ') : '(none)';
}

/** Report one `sitemap refresh` outcome: what was found/saved (or kept),
 *  the added/removed diff, and the custom-module caveat. */
function printSitemapRefreshOutcome(o: SitemapRefreshOutcome): void {
  const prefix = o.dryRun ? 'sitemap refresh (dry run)' : 'sitemap refresh';
  const kept = o.previous.length
    ? `existing hints kept: ${sitemapUrlList(o.sitemaps)}`
    : 'no hints were persisted before; none saved';
  const customNote = o.consumer.kind === 'custom' ? `note: ${o.consumer.note}` : undefined;
  switch (o.status) {
    case 'unsupported':
      console.error(`${prefix}: refusing '${o.site}' — ${o.reason}`);
      console.error('nothing was fetched or saved.');
      return;
    case 'fetch-failed':
      console.error(
        `${prefix}: could not read ${o.robotsUrl ?? 'robots.txt'} for '${o.site}' (${o.reason}) — ${kept}`,
      );
      return;
    case 'no-file':
    case 'nothing-found':
      console.log(`${prefix}: '${o.site}': ${o.reason} — ${kept}`);
      return;
    case 'unchanged':
      console.log(
        `${prefix}: '${o.site}' is already up to date — discovery.sitemaps: ${sitemapUrlList(o.sitemaps)}`,
      );
      return;
    case 'dry-run': {
      console.log(`${prefix}: would save ${o.sitemaps.length} sitemap URL(s) for '${o.site}':`);
      for (const u of o.sitemaps) console.log(`  ${u}`);
      if (o.previous.length) console.log(`  existing (would be replaced): ${sitemapUrlList(o.previous)}`);
      if (customNote) console.log(`  ${customNote}`);
      console.log('  nothing was written (dry run).');
      return;
    }
    case 'updated': {
      console.log(`${prefix}: saved ${o.sitemaps.length} sitemap URL(s) to '${o.site}' discovery.sitemaps:`);
      for (const u of o.sitemaps) console.log(`  ${u}`);
      const added = o.sitemaps.filter((u) => !o.previous.includes(u));
      const removed = o.previous.filter((u) => !o.sitemaps.includes(u));
      if (added.length) console.log(`  added: ${sitemapUrlList(added)}`);
      if (removed.length) console.log(`  removed: ${sitemapUrlList(removed)}`);
      if (customNote) console.log(`  ${customNote}`);
      console.log(
        '  these URLs are in the feed\'s sitemap inventory as UNSELECTED candidates — select them in Admin (feed → Extraction config) before runtime scrapes use them (robots.txt is never fetched at crawl time).',
      );
      return;
    }
  }
}

program.parseAsync(process.argv).catch((e) => {
  console.error('fatal:', (e as Error).stack || (e as Error).message);
  process.exit(1);
});
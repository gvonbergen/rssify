/**
 * Admin routes — mounted at /admin on the public Hono app (before the
 * public catch-all, so it wins; public routes are untouched).
 *
 * Page routes return server-rendered HTML (src/admin/views.ts); mutation
 * routes accept JSON bodies (saves {patch}; scrape {}) and return JSON. All
 * settings mutations go through the same primitives the tests pin
 * (src/admin/{globalSettings,siteSettings}.ts) — the same code paths as the
 * CLI writers, no forked logic.
 *
 * Effect labels (rendered in the views, truthful for v1):
 *   global settings      → applies after server restart
 *   per-feed scrape cfg  → applies at next scrape of that feed
 *   per-feed schedule    → stored; scheduler timers re-arm on server restart
 *   scrape now (POST)    → launches a background run immediately; the
 *                          response reports the launch state, not the outcome
 *   admin password       → file mode only (403 when process ADMIN_PASSWORD is
 *   (POST /admin/password)  defined); applies immediately (.env is read on
 *                          every sign-in); the caller's session stays, all
 *                          other sessions are revoked
 *   delete article (POST)→ removes the item row + its stored artifacts right
 *                          away; the body must carry {"confirm": "<hash>"} —
 *                          a missing or mismatched confirm is a cancel
 *   add feed (POST /add) → launches the shared `rssify add` service in the
 *                          background; the response reports the launch state,
 *                          the job (progress/result/failure) is read from
 *                          GET /add/status — never a forked discovery path
 */
import { Hono, type Context } from 'hono';
import { createAdminAuth, requireAdmin, type AdminAuth } from './auth.ts';
import {
  applyGlobalSettings,
  readGlobalSettings,
  type GlobalSettingsPatch,
} from './globalSettings.ts';
import {
  applySiteSettings,
  readSiteSettings,
  type SiteSettingsPatch,
} from './siteSettings.ts';
import { getAddJob, startAdd } from './addJobs.ts';
import { detectYouTubeChannelUrl } from '../add.ts';
import { GOOGLE_ALERTS_SITE, GoogleAlertsRegistrationError, isCanonicalGoogleAlertsFeedUrl, isGoogleAlertsPage, registerGoogleAlerts } from '../googleAlerts.ts';
import {
  ADMIN_PASSWORD_MANAGED_MESSAGE,
  configSet,
  isAdminPasswordEnvironmentManaged,
  loadConfig,
  resolveSitemapLanguages,
  type AppConfig,
  type ConfigPaths,
} from '../config.ts';
import {
  getSite,
  listSections,
  listSitemapSources,
  parseSiteConfig,
  replaceSitemapSources,
  sitemapBackoffStore,
  type Db,
} from '../db.ts';
import {
  createMemorySitemapStore,
  discoverSitemapInventory,
} from '../extract/sitemap.ts';
import { buildBackends } from '../backends/index.ts';
import { delayBandMs, withRateLimit } from '../scraper.ts';
import type { ScraperContext, SitemapProbeRecord } from '../contract.ts';
import { DeleteArticleError, deleteStoredArticle } from '../delete-article.ts';
import { isScrapeInFlight, runSiteScrape } from '../scraper.ts';
import { logger, siteLogger } from '../logger.ts';
import {
  loginPage,
  notFoundPage,
  settingsPage,
  sitePage,
  type Tab,
} from './views.ts';

/** Turn a service-layer error into the {error, fields?} JSON the UI renders. */
function settingsError(e: unknown): Record<string, unknown> {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.startsWith('Invalid settings: ')) {
    const fields: Record<string, string> = {};
    for (const part of msg.slice('Invalid settings: '.length).split('; ')) {
      const i = part.indexOf(': ');
      if (i > 0) fields[part.slice(0, i)] = part.slice(i + 2);
    }
    return { error: 'Invalid settings', fields };
  }
  return { error: msg };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) return null;
  try {
    const body: unknown = await c.req.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

/** The `patch` object of a save request, or null for any other body. */
async function readPatch(c: Context): Promise<Record<string, unknown> | null> {
  const patch = (await readJson(c))?.['patch'];
  return isRecord(patch) ? patch : null;
}

const BAD_BODY = { error: 'Invalid request body: expected JSON {"patch": {…}}' };
const BAD_PASSWORD_BODY = {
  error: 'Invalid request body: expected currentPassword, newPassword, confirmPassword',
};

const TABS: Tab[] = ['controls', 'config', 'activity'];

export function createAdminApp(
  db: Db,
  bootConfig: AppConfig,
  opts: { paths: ConfigPaths; auth?: AdminAuth },
): Hono {
  // Shared instance when the caller (server.ts) also gates the /admin
  // dashboard route outside the sub-app (see createApp) — one session store.
  const auth = opts.auth ?? createAdminAuth(opts.paths, bootConfig.server.public_url);
  // Fresh config per request for the READ views (honest: what a restart /
  // next scrape would see); mutation services loadConfig internally too.
  const cfg = (): AppConfig => loadConfig(opts.paths);

  const app = new Hono();

  // ---- public (registered BEFORE the auth middleware) -------------------
  app.get('/login', (c) => {
    const hint = auth.hasPassword()
      ? undefined
      : isAdminPasswordEnvironmentManaged()
        ? 'Admin sign-in is unavailable: no admin password is configured.'
        : 'No admin password configured yet. Set one: <code>rssify config set admin.password &lt;password&gt;</code> (stored in .env, never shown here).';
    return c.html(loginPage(undefined, hint));
  });

  app.post('/login', async (c) => {
    // admin.js posts JSON; a native form post arrives urlencoded.
    const isForm = /^application\/x-www-form-urlencoded/i.test(c.req.header('content-type') ?? '');
    const body: Record<string, unknown> | null = isForm ? await c.req.parseBody() : await readJson(c);
    const password = typeof body?.['password'] === 'string' ? (body['password'] as string) : '';
    if (!auth.checkPassword(password)) {
      // 401 + page so the JS can show the alert; browsers on manual form
      // posts see the rendered page with the error.
      return c.html(loginPage(undefined, 'Incorrect password.'), 401);
    }
    auth.signIn(c);
    return c.redirect('/admin/');
  });

  // ---- authenticated ------------------------------------------------------
  app.use('*', requireAdmin(auth));

  // POST-only by contract (a GET logout link would let CSRF end the
  // session); the route is deliberately registered for POST only.
  app.post('/logout', (c) => {
    auth.signOut(c);
    if (c.req.header('accept')?.includes('application/json')) return c.json({ ok: true });
    return c.redirect('/admin/login');
  });

  // ---- admin password change (signed-in operator) ------------------------
  // POST /admin/password — rotate the .env ADMIN_PASSWORD in file mode only
  // (403 when the process environment manages ADMIN_PASSWORD). The current
  // password is required (constant-time check through the same auth
  // primitive as login) and the new password must be confirmed; the write
  // reuses the CLI's secret writer (configSet → ADMIN_PASSWORD in .env),
  // so the value takes effect on the next sign-in with no restart. The
  // password is never rendered, echoed in a response, or logged. A failed
  // storage write (read-only .env) reports the failure — never a success.
  // On success the caller's session stays live (the middleware re-slid it)
  // and every OTHER session is revoked.
  //
  // Body shapes mirror the login route: JSON from admin.js, urlencoded from
  // a native form post (the no-JS fallback). CSRF posture is the project's
  // existing one: SameSite=Lax cookie + POST-only route + this middleware.
  app.post('/password', async (c) => {
    if (isAdminPasswordEnvironmentManaged()) {
      return c.json({ error: ADMIN_PASSWORD_MANAGED_MESSAGE }, 403);
    }
    const isForm = /^application\/x-www-form-urlencoded/i.test(c.req.header('content-type') ?? '');
    const body: Record<string, unknown> | null = isForm ? await c.req.parseBody() : await readJson(c);
    if (!body) return c.json(BAD_PASSWORD_BODY, 400);
    const field = (name: string): string =>
      typeof body[name] === 'string' ? (body[name] as string) : '';
    const current = field('currentPassword');
    const next = field('newPassword');
    const confirm = field('confirmPassword');

    // All-or-nothing field errors (the settings-route contract): the UI
    // fills .field-error spans from `fields` and the alert from `error`.
    const fields: Record<string, string> = {};
    const currentOk = auth.hasPassword() && current !== '' && auth.checkPassword(current);
    if (!auth.hasPassword()) {
      fields['currentPassword'] =
        'No admin password is configured — set the first one with rssify config set admin.password <password>.';
    } else if (current === '') {
      fields['currentPassword'] = 'Enter your current password.';
    } else if (!currentOk) {
      fields['currentPassword'] = 'The current password is incorrect.';
    }
    if (next === '') {
      fields['newPassword'] = 'Enter a new password.';
    } else if (currentOk && next === current) {
      fields['newPassword'] = 'The new password must differ from the current one.';
    }
    if (confirm === '') {
      fields['confirmPassword'] = 'Repeat the new password.';
    } else if (next !== '' && confirm !== next) {
      fields['confirmPassword'] = 'The confirmation does not match the new password.';
    }
    if (Object.keys(fields).length > 0) {
      return c.json({ error: 'Invalid password change', fields }, 400);
    }

    try {
      configSet('admin.password', next, opts.paths);
    } catch (e) {
      // Read-only or unwritable secret storage: report the failure
      // honestly — never a success. The fs error carries the path, never
      // the password value; nothing secret is logged either.
      const code = (e as NodeJS.ErrnoException).code;
      const why =
        code === 'EROFS' || code === 'EACCES' || code === 'EPERM'
          ? 'the secret storage (.env) is read-only or not writable'
          : e instanceof Error
            ? e.message
            : String(e);
      logger.error({ err: String(e) }, 'admin password change: .env write failed');
      return c.json({ error: `Could not save the new password: ${why}` }, 500);
    }
    auth.revokeOtherSessions(c);
    logger.info('admin password changed from the admin dashboard');
    return c.json({ ok: true });
  });

  // NOTE: the dashboard route itself (/admin and /admin/) is registered on
  // the MAIN app in server.ts — a sub-app root route ('/') does not match a
  // mounted base + trailing slash in this Hono version (verified by repro);
  // everything else below works normally under /admin/*.

  app.get('/settings', (c) =>
    c.html(settingsPage(readGlobalSettings(opts.paths), auth.hasPassword(), isAdminPasswordEnvironmentManaged())),
  );
  app.post('/settings', async (c) => {
    const patch = await readPatch(c);
    if (!patch) return c.json(BAD_BODY, 400);
    try {
      const result = applyGlobalSettings(patch as GlobalSettingsPatch, opts.paths);
      return c.json({ ok: true, changed: result.changed });
    } catch (e) {
      return c.json(settingsError(e), 400);
    }
  });

  app.get('/sites/:site', (c) => siteView(c, db, opts.paths, c.req.query('tab')));
  app.post('/sites/:site', async (c) => {
    const site = c.req.param('site') ?? '';
    if (!getSite(db, site)) return c.json({ error: `no such site: ${site}` }, 404);
    const patch = await readPatch(c);
    if (!patch) return c.json(BAD_BODY, 400);
    try {
      const result = applySiteSettings(db, site, patch as SiteSettingsPatch, cfg());
      return c.json({ ok: true, changed: result.changed });
    } catch (e) {
      const status = e instanceof Error && /no such site/.test(e.message) ? 404 : 400;
      return c.json(settingsError(e), status);
    }
  });

  // Bounded sitemap inventory refresh for an existing feed. It discovers
  // and verifies sources but NEVER changes saved selections (autoSelect
  // false): newly discovered sources are recorded as UNCHECKED candidates
  // and an operator must explicitly approve sources in the feed form.
  app.post('/sites/:site/sitemaps/discover', async (c) => {
    const site = c.req.param('site') ?? '';
    const row = getSite(db, site);
    if (!row) return c.json({ error: `no such site: ${site}` }, 404);
    const sections = listSections(db, site);
    if (site === GOOGLE_ALERTS_SITE) return c.json({ error: 'Google Alerts feeds do not use sitemaps.' }, 400);
    if (sections.length === 0) return c.json({ error: 'no sections registered' }, 400);
    const config = cfg();
    const siteCfg = parseSiteConfig(row);
    const store = createMemorySitemapStore(listSitemapSources(db, site), 'setup');
    const probeCache = new Map<string, SitemapProbeRecord>();
    const languages = resolveSitemapLanguages(config);
    const log = siteLogger(site);
    const backends = withRateLimit(
      buildBackends(config, log),
      delayBandMs(siteCfg, config.defaults.scrape_delay),
      site,
      log,
    );
    const ctx: ScraperContext = {
      logger: log,
      config: siteCfg,
      kv: { get: async () => null, set: async () => {}, del: async () => {} },
      sitemapStore: store,
      sitemapProbeCache: probeCache,
      sitemapLanguages: languages,
      sitemapBackoff: sitemapBackoffStore(db),
      engine: config.defaults.engine,
      discoverMax: config.defaults.discover_max,
      follow: config.defaults.follow,
      followDepth: config.defaults.follow_depth,
      followUntil404: config.defaults.follow_until_404,
      waitMs: config.defaults.wait_ms,
    };
    try {
      const inventory = await discoverSitemapInventory({
        ctx,
        backends,
        section: { section: sections[0].section, indexUrl: sections[0].index_url },
        config: siteCfg,
        store,
        languages,
        autoSelect: false,
      });
      replaceSitemapSources(db, site, inventory);
      return c.json({ ok: true, sources: inventory });
    } catch (e) {
      const partial = await store.listSources();
      if (partial.length) replaceSitemapSources(db, site, partial);
      return c.json({ error: `sitemap discovery failed: ${(e as Error).message}` }, 400);
    }
  });

  // Manual "Scrape now" — the same runSiteScrape path `rssify scrape` runs.
  // Manual runs always scrape: runSiteScrape carries no due-time gate (the
  // scheduler owns cron timing), so a launch here never waits for a feed's
  // schedule. The run is launched in the background; the response reports
  // only the launch state — started / already-running — never the scrape
  // outcome, so the browser never holds a long-running request. Duplicate
  // launches are prevented by the scrape service's own in-flight set (the
  // same one the scheduler and CLI consult); it is checked here for an
  // honest "already-running" answer and re-checked inside runSiteScrape.
  app.post('/sites/:site/scrape', async (c) => {
    const site = c.req.param('site') ?? '';
    if (!getSite(db, site)) return c.json({ error: `no such site: ${site}` }, 404);
    if (!(await readJson(c))) return c.json({ error: 'Invalid request body: expected JSON object' }, 400);
    if (isScrapeInFlight(site)) return c.json({ ok: true, status: 'already-running' });
    // Fire-and-forget: runSiteScrape records every outcome (run row, site
    // last-scrape, log lines). A rejection here is only an unexpected escape
    // before its own try (e.g. the run-row insert) — logged, never rethrown.
    void runSiteScrape(db, cfg(), site).catch((e) => {
      siteLogger(site).error({ err: String(e) }, 'admin scrape launch failed');
    });
    return c.json({ ok: true, status: 'started' });
  });

  // Per-article deletion (Activity tab) — the same deleteStoredArticle path
  // `rssify delete-article` runs: one exact item row + its own artifacts,
  // site/section state untouched. The article must belong to the chosen feed:
  // the service looks the item up site-scoped, so a hash stored under another
  // feed answers 404 here and deletes nothing anywhere. Deletion is
  // destructive and immediate, so the request carries its own explicit
  // confirmation bound to the exact article: the JSON body's `confirm` must
  // equal the hash. A missing or mismatched confirmation is a cancel — 400,
  // nothing deleted (a stray or replayed POST cannot delete).
  app.post('/sites/:site/articles/:hash/delete', async (c) => {
    const site = c.req.param('site') ?? '';
    const hash = c.req.param('hash') ?? '';
    if (!getSite(db, site)) return c.json({ error: `no such site: ${site}` }, 404);
    const body = await readJson(c);
    if (!body) return c.json({ error: 'Invalid request body: expected JSON object' }, 400);
    if (body['confirm'] !== hash) {
      return c.json(
        { error: 'Deletion not confirmed: the body must carry {"confirm":"<article hash>"}' },
        400,
      );
    }
    try {
      const deleted = deleteStoredArticle(db, cfg(), site, hash);
      return c.json({ ok: true, deleted });
    } catch (e) {
      if (e instanceof DeleteArticleError) {
        const msg = e.message;
        return c.json({ error: msg }, /unknown site|not found/.test(msg) ? 404 : 400);
      }
      throw e;
    }
  });

  // Manual "Add feed" — the registration form on the dashboard. The launch
  // runs the SAME add() service as `rssify add` (src/add.ts): robots.txt
  // gate with its explicit force override, auto-discovery, dry run, commit.
  // No discovery or registration logic is reimplemented here. The add runs
  // in the background (fetch + dry run can take a while); the response
  // reports only the launch state — started / already-running — and the
  // progress/result/failure is read from GET /add/status. Only one admin add
  // runs at a time; any submission while one is active is answered
  // already-running with the active job's URL (nothing queued or started).
  app.post('/add', async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: 'Invalid request body: expected JSON {"url": …}' }, 400);
    const url = typeof body['url'] === 'string' ? (body['url'] as string).trim() : '';
    const type = body['type'] ?? 'website';
    if (type !== 'website' && type !== 'youtube' && type !== 'google-alerts') {
      return c.json({ error: 'Choose Website, YouTube channel, or Google Alerts.' }, 400);
    }
    const invalid = (field: 'name' | 'url', message: string) =>
      c.json({ error: 'Check the feed details', fields: { [field]: message } }, 400);
    const parsed = URL.parse(url);
    if (!parsed || !/^https?:$/.test(parsed.protocol)) {
      return invalid('url', 'Enter a full http(s) URL.');
    }
    const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
    const alertsPage = isGoogleAlertsPage(parsed);
    const googleNews = /^news\.google\.com\.?$/.test(parsed.hostname);
    if (type === 'website' && (alertsPage || googleNews)) {
      return invalid('url', 'Choose Google Alerts and enter the HTTPS Atom feed URL copied after choosing RSS feed delivery (https://www.google.com/alerts/feeds/…). Google News URLs are not supported.');
    }
    if (type === 'google-alerts') {
      if (!isCanonicalGoogleAlertsFeedUrl(url)) {
        return invalid('url', 'Use the HTTPS Atom feed URL copied from Google Alerts after choosing RSS feed delivery (https://www.google.com/alerts/feeds/…). Google News URLs are not supported.');
      }
      try {
        const { site, section } = registerGoogleAlerts(db, cfg().defaults.schedule, name, url);
        return c.json({ ok: true, status: 'registered', result: { site, section } });
      } catch (e) {
        if (!(e instanceof GoogleAlertsRegistrationError)) throw e;
        return invalid(e.field, e.message);
      }
    }
    if (type === 'youtube') {
      if (!detectYouTubeChannelUrl(url)) {
        return invalid('url', 'Enter a YouTube channel page (https://www.youtube.com/@handle or https://www.youtube.com/channel/UC…). Videos, playlists, and Atom feed URLs are not supported.');
      }
      if (!name) return invalid('name', 'Enter a feed name for the YouTube channel.');
    }
    const force = body['force'] === true;
    const launch = startAdd(db, cfg(), url, name || undefined, force);
    return c.json(
      launch.status === 'already-running'
        ? { ok: true, status: launch.status, url: launch.url }
        : { ok: true, status: launch.status },
    );
  });

  // The launch state of an add: {state: running|done|failed, log, result,
  // error}. The dashboard polls it while an add runs; the job keeps its
  // outcome until the same URL is added again (or the process restarts).
  app.get('/add/status', (c) => {
    const url = c.req.query('url') ?? '';
    const job = getAddJob(url);
    if (!job) return c.json({ error: 'No add job found.' }, 404);
    return c.json({ ok: true, job });
  });

  return app;
}

function siteView(c: Context, db: Db, paths: ConfigPaths, tab: string | undefined) {
  const site = c.req.param('site') ?? '';
  if (!site || !getSite(db, site)) return c.html(notFoundPage(`No feed named "${site}".`), 404);
  const config = loadConfig(paths);
  const view = readSiteSettings(db, site, config);
  const resolved: Tab = tab && TABS.includes(tab as Tab) ? (tab as Tab) : 'controls';
  return c.html(sitePage(db, config, site, view, resolved));
}

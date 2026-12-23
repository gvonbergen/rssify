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
import { loadConfig, type AppConfig, type ConfigPaths } from '../config.ts';
import { getSite, type Db } from '../db.ts';
import { isScrapeInFlight, runSiteScrape } from '../scraper.ts';
import { siteLogger } from '../logger.ts';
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
      : 'No admin password configured yet. Set one: <code>rssify config set admin.password &lt;password&gt;</code> (stored in .env, never shown here).';
    return c.html(loginPage(undefined, hint));
  });

  app.post('/login', async (c) => {
    // admin.js posts JSON; a native form post arrives urlencoded.
    const isForm = /^application\/x-www-form-urlencoded/i.test(c.req.header('content-type') ?? '');
    const body: Record<string, unknown> | null = isForm ? await c.req.parseBody() : await readJson(c);
    const password = typeof body?.['password'] === 'string' ? (body['password'] as string) : '';
    if (!auth.hasPassword() || !auth.checkPassword(password)) {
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

  // NOTE: the dashboard route itself (/admin and /admin/) is registered on
  // the MAIN app in server.ts — a sub-app root route ('/') does not match a
  // mounted base + trailing slash in this Hono version (verified by repro);
  // everything else below works normally under /admin/*.

  app.get('/settings', (c) => c.html(settingsPage(readGlobalSettings(opts.paths))));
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

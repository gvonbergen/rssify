/**
 * Admin routes — mounted at /admin on the public Hono app (before the
 * public catch-all, so it wins; public routes are untouched).
 *
 * Page routes return server-rendered HTML (src/admin/views.ts); save routes
 * accept JSON {patch} and return JSON. All settings mutations go through
 * the same primitives the tests pin (src/admin/{globalSettings,siteSettings}.ts)
 * — the same code paths as the CLI writers, no forked logic.
 *
 * Effect labels (rendered in the views, truthful for v1):
 *   global settings      → applies after server restart
 *   per-feed scrape cfg  → applies at next scrape of that feed
 *   per-feed schedule    → stored; scheduler timers re-arm on server restart
 */
import { Hono, type Context } from 'hono';
import { ADMIN_COOKIE, createAdminAuth, requireAdmin, type AdminAuth } from './auth.ts';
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
import { getSite, updateSiteTitle, type Db } from '../db.ts';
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

async function readPatch(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return {};
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const maybe = (body as { patch?: unknown }).patch;
  if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) return maybe as Record<string, unknown>;
  return body as Record<string, unknown>;
}

const TABS: Tab[] = ['controls', 'config', 'activity'];

export function createAdminApp(
  db: Db,
  _bootConfig: AppConfig,
  opts: { paths: ConfigPaths; auth?: AdminAuth },
): Hono {
  // Shared instance when the caller (server.ts) also gates the /admin
  // dashboard route outside the sub-app (see createApp) — one session store.
  const auth = opts.auth ?? createAdminAuth(opts.paths);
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
    const body = await readPatch(c);
    const password = typeof body['password'] === 'string' ? (body['password'] as string) : '';
    if (!auth.hasPassword() || !auth.checkPassword(password)) {
      // 401 + page so the JS can show the alert; browsers on manual form
      // posts see the rendered page with the error.
      return c.html(loginPage(undefined, 'Incorrect password.'), 401);
    }
    const token = auth.issue();
    c.header('Set-Cookie', auth.cookieValue(token, c.req.url.startsWith('https:')));
    return c.redirect('/admin/');
  });

  // ---- authenticated ------------------------------------------------------
  app.use('*', requireAdmin(auth));

  // POST-only by contract (a GET logout link would let CSRF end the
  // session); the route is deliberately registered for POST only.
  app.post('/logout', (c) => {
    const token = adminTokenFromCookie(c.req.header('cookie'));
    auth.destroy(token);
    c.header('Set-Cookie', auth.clearCookieValue());
    if (c.req.header('accept')?.includes('application/json')) return c.json({ ok: true });
    return c.redirect('/admin/login');
  });

  // NOTE: the dashboard route itself (/admin and /admin/) is registered on
  // the MAIN app in server.ts — a sub-app root route ('/') does not match a
  // mounted base + trailing slash in this Hono version (verified by repro);
  // everything else below works normally under /admin/*.

  app.get('/settings', (c) => c.html(settingsPage(readGlobalSettings(opts.paths))));
  app.post('/settings', async (c) => {
    const patch = (await readPatch(c)) as unknown as GlobalSettingsPatch;
    try {
      const result = applyGlobalSettings(patch, opts.paths);
      return c.json({ ok: true, changed: result.changed });
    } catch (e) {
      return c.json(settingsError(e), 400);
    }
  });

  app.get('/sites/:site', (c) => siteView(c, db, opts.paths, c.req.query('tab')));
  app.get('/sites/:site/activity', (c) => siteView(c, db, opts.paths, 'activity'));
  app.post('/sites/:site', async (c) => {
    const site = c.req.param('site') ?? '';
    if (!getSite(db, site)) return c.json({ error: `no such site: ${site}` }, 404);
    const patch = (await readPatch(c)) as Record<string, unknown>;
    // Rename (CLI parity: trimmed, non-empty) is applied before the
    // settings patch; a bad title rejects the whole save (all-or-nothing).
    if ('title' in patch) {
      const t = typeof patch['title'] === 'string' ? (patch['title'] as string).trim() : '';
      if (!t) return c.json({ error: 'Invalid settings', fields: { title: 'name cannot be empty' } }, 400);
    }
    try {
      if (typeof patch['title'] === 'string' && (patch['title'] as string).trim() !== '') {
        updateSiteTitle(db, site, (patch['title'] as string).trim());
      }
      const sitePatch = { ...patch };
      delete sitePatch['title'];
      const result = applySiteSettings(db, site, sitePatch as unknown as SiteSettingsPatch, cfg());
      return c.json({ ok: true, changed: result.changed });
    } catch (e) {
      const status = e instanceof Error && /no such site/.test(e.message) ? 404 : 400;
      return c.json(settingsError(e), status);
    }
  });

  app.notFound((c) =>
    c.req.path.startsWith('/admin')
      ? c.html(notFoundPage(`No admin page at ${c.req.path}.`), 404)
      : c.text('not found', 404),
  );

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

export function adminTokenFromCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === ADMIN_COOKIE) return part.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

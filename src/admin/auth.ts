/**
 * Admin authentication — single-operator password sessions.
 *
 * - Password comes from .env `ADMIN_PASSWORD` (set via
 *   `rssify config set admin.password <pw>`, which the secret map in
 *   config.ts routes to .env). Read fresh from the .env file on every
 *   check, so a password change needs no restart.
 * - Sessions are an in-memory token map (single-process server, 12 h TTL,
 *   sliding on activity). No user accounts — one operator.
 * - The session cookie is HttpOnly + SameSite=Lax + Path=/admin, and
 *   Secure on https requests or when `server.public_url` is https. It is
 *   re-sent on every authenticated response so its Max-Age slides too.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { loadEnvFile, resolveConfigPaths, type ConfigPaths } from '../config.ts';
import type { Context } from 'hono';

export const ADMIN_COOKIE = 'rssify_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 h, sliding

export interface AdminAuth {
  /** True when an ADMIN_PASSWORD is configured (for login-page hints). */
  hasPassword(): boolean;
  /** Constant-time check against the current ADMIN_PASSWORD. */
  checkPassword(password: string): boolean;
  /** Issue a new session and send its cookie. */
  signIn(c: Context): void;
  /** True while the request's session is live; re-slides it and its cookie. */
  authenticate(c: Context): boolean;
  /** Drop the request's session and clear the cookie. */
  signOut(c: Context): void;
  /**
   * Drop every session EXCEPT the request's own. Used after a password
   * change: the rotating operator (who proved the current password) stays
   * signed in, but a stolen cookie from another browser must not survive
   * the rotation.
   */
  revokeOtherSessions(c: Context): void;
}

function sessionToken(c: Context): string | undefined {
  const header = c.req.header('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === ADMIN_COOKIE) return part.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

export function createAdminAuth(paths: ConfigPaths = {}, publicUrl?: string): AdminAuth {
  const envPath = resolveConfigPaths(paths).envPath;
  const sessions = new Map<string, number>();
  const publicHttps = /^https:/i.test(publicUrl?.trim() ?? '');

  const currentPassword = (): string | undefined => {
    const env = loadEnvFile(envPath);
    const pw = env['ADMIN_PASSWORD'];
    return pw && pw.length > 0 ? pw : undefined;
  };

  const checkPassword = (password: string): boolean => {
    const expected = currentPassword();
    if (!expected) return false;
    const a = Buffer.from(password);
    const b = Buffer.from(expected);
    if (a.length !== b.length) {
      // Keep the timing shape, then reject.
      timingSafeEqual(a, a);
      return false;
    }
    return timingSafeEqual(a, b);
  };

  const sendCookie = (c: Context, token: string, maxAgeMs: number): void => {
    const secure = publicHttps || c.req.url.startsWith('https:') ? '; Secure' : '';
    c.header(
      'Set-Cookie',
      `${ADMIN_COOKIE}=${token}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`,
    );
  };

  const startOrSlide = (c: Context, token: string): void => {
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    sendCookie(c, token, SESSION_TTL_MS);
  };

  return {
    hasPassword: () => currentPassword() !== undefined,
    checkPassword,
    signIn(c) {
      startOrSlide(c, randomBytes(32).toString('hex'));
    },
    authenticate(c) {
      const token = sessionToken(c);
      if (!token) return false;
      const expires = sessions.get(token);
      if (!expires) return false;
      if (Date.now() > expires) {
        sessions.delete(token);
        return false;
      }
      startOrSlide(c, token);
      return true;
    },
    signOut(c) {
      const token = sessionToken(c);
      if (token) sessions.delete(token);
      sendCookie(c, '', 0);
    },
    revokeOtherSessions(c) {
      const keep = sessionToken(c);
      if (!keep) return; // no session on this request — nothing identifiable to keep
      for (const token of sessions.keys()) {
        if (token !== keep) sessions.delete(token);
      }
    },
  };
}

/**
 * Middleware for authenticated /admin routes: live session, or a 302 to the
 * login page for HTML navigations / 401 JSON for API calls (non-GET
 * requests, i.e. the admin's own save calls).
 */
export function requireAdmin(auth: AdminAuth) {
  return async (c: Context, next: () => Promise<void>): Promise<void | Response> => {
    if (auth.authenticate(c)) {
      await next();
      return; // downstream route's response stands
    }
    if (c.req.method !== 'GET') {
      return c.json({ error: 'authentication required' }, 401);
    }
    return c.redirect('/admin/login');
  };
}

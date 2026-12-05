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
 *   Secure on https origins.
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
  /** Issue a new session; returns the token. */
  issue(): string;
  /** True while the token is live (and re-slides its expiry). */
  isLive(token: string | undefined): boolean;
  /** Drop the session. */
  destroy(token: string | undefined): void;
  /** Cookie value for a fresh session (Secure only on https origins). */
  cookieValue(token: string, secure: boolean): string;
  /** Cookie value that clears the session. */
  clearCookieValue(): string;
}

export function createAdminAuth(paths: ConfigPaths = {}): AdminAuth {
  const envPath = resolveConfigPaths(paths).envPath;
  const sessions = new Map<string, number>();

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

  const issue = (): string => {
    const token = randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    return token;
  };

  const isLive = (token: string | undefined): boolean => {
    if (!token) return false;
    const expires = sessions.get(token);
    if (!expires) return false;
    if (Date.now() > expires) {
      sessions.delete(token);
      return false;
    }
    sessions.set(token, Math.min(expires + SESSION_TTL_MS, Date.now() + SESSION_TTL_MS));
    return true;
  };

  const destroy = (token: string | undefined): void => {
    if (token) sessions.delete(token);
  };

  return {
    hasPassword: () => currentPassword() !== undefined,
    checkPassword,
    issue,
    isLive,
    destroy,
    cookieValue(token: string, secure: boolean): string {
      const secureFlag = secure ? '; Secure' : '';
      return `${ADMIN_COOKIE}=${token}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(
        SESSION_TTL_MS / 1000,
      )}${secureFlag}`;
    },
    clearCookieValue(): string {
      return `${ADMIN_COOKIE}=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0`;
    },
  };
}

function cookieToken(c: Context): string | undefined {
  const header = c.req.header('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === ADMIN_COOKIE) return part.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * Middleware for authenticated /admin routes: live session, or a 302 to the
 * login page for HTML navigations / 401 JSON for API calls (non-GET
 * requests, i.e. the admin's own save calls).
 */
export function requireAdmin(auth: AdminAuth) {
  return async (c: Context, next: () => Promise<void>): Promise<void | Response> => {
    const token = cookieToken(c);
    if (auth.isLive(token)) {
      await next();
      return; // downstream route's response stands
    }
    if (c.req.method !== 'GET') {
      return c.json({ error: 'authentication required' }, 401);
    }
    return c.redirect('/admin/login');
  };
}

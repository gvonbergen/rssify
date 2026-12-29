/**
 * Admin password change (POST /admin/password + the settings-page form).
 *
 * Parity-audit §5.1-3: the GUI gains the password change; the CLI keeps the
 * initial bootstrap and recovery (`rssify config set admin.password`).
 *
 * Pinned contracts:
 *  - the settings page renders the change form (current + new + confirm,
 *    correct autocomplete values) and NEVER renders the password value
 *  - the route sits behind the admin session middleware: unauthenticated
 *    posts are 401 (the CSRF posture is the project's existing one —
 *    SameSite=Lax cookie + POST-only route), and there is no GET action
 *  - the current password is required and checked constant-time against
 *    .env; the new password must be confirmed, non-empty, and different
 *  - a successful change writes ADMIN_PASSWORD via the CLI's secret writer
 *    (configSet), takes effect immediately (fresh .env read), revokes every
 *    OTHER session, and keeps the caller's session
 *  - an unwritable (read-only) .env reports the failure — never a success
 *  - no response, page, or error ever contains a password value
 *
 * All credentials are synthetic; no real credential is touched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, loadEnvFile, type AppConfig } from '../src/config.ts';
import { insertSite, openDb } from '../src/db.ts';
import { makeTempDir, removeTempDir, siteRow } from './helpers.ts';

const OLD_PW = 'synthetic-old-pw-0001';
const NEW_PW = 'synthetic-new-pw-0002';
const BASE = 'http://internal.test';

interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  config: AppConfig;
  db: ReturnType<typeof openDb>;
  app: ReturnType<typeof createApp>;
}

async function adminFixture(envExtra = `ADMIN_PASSWORD=${OLD_PW}\n`): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, envExtra, 'utf8');
  const db = openDb(config);
  insertSite(db, siteRow('heise'));
  const app = createApp(db, config, { admin: { paths } });
  return { dir, paths, config, db, app };
}

async function login(app: Fixture['app'], password = OLD_PW): Promise<string> {
  const res = await app.request(`${BASE}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(res.status, 302);
  return (res.headers.get('set-cookie') ?? '').split(';')[0];
}

function passwordBody(
  current: string,
  next: string,
  confirm: string,
): Record<string, string> {
  return { currentPassword: current, newPassword: next, confirmPassword: confirm };
}

async function postPassword(
  fx: Fixture,
  body: Record<string, string>,
  cookie?: string,
  contentType = 'application/json',
): Promise<Response> {
  const headers: Record<string, string> = { cookie: cookie ?? '' };
  if (contentType === 'application/json') {
    headers['Content-Type'] = 'application/json';
  } else {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }
  const payload =
    contentType === 'application/json'
      ? JSON.stringify(body)
      : new URLSearchParams(body).toString();
  return fx.app.request(`${BASE}/admin/password`, { method: 'POST', headers, body: payload });
}

test('process password works without a file and shadows blank or conflicting file values', async (t) => {
  const processPassword = 'synthetic-process-password';
  const saved = process.env.ADMIN_PASSWORD;
  t.after(() => {
    if (saved === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = saved;
  });
  process.env.ADMIN_PASSWORD = processPassword;
  const fx = await adminFixture();
  t.after(async () => {
    fx.db.close();
    await removeTempDir(fx.dir);
  });

  const postLogin = (password: string) => fx.app.request(`${BASE}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  await rm(fx.paths.envPath);
  const processOnly = await login(fx.app, processPassword);
  const loginPage = await (await fx.app.request(`${BASE}/admin/login`)).text();
  assert.doesNotMatch(loginPage, /No admin password configured/);
  assert.ok(!loginPage.includes(processPassword));

  await writeFile(fx.paths.envPath, 'ADMIN_PASSWORD=\n');
  await login(fx.app, processPassword);
  const conflictingFile = `ADMIN_PASSWORD=${OLD_PW}\n`;
  await writeFile(fx.paths.envPath, conflictingFile);
  assert.equal((await postLogin(OLD_PW)).status, 401);
  const anotherSession = await login(fx.app, processPassword);

  const settings = (cookie: string) => fx.app.request(`${BASE}/admin/settings`, { headers: { cookie } });
  const page = await settings(processOnly);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /managed by the process environment \(ADMIN_PASSWORD\)/);
  assert.doesNotMatch(html, /data-admin-password|action="\/admin\/password"/);
  assert.ok(!html.includes(processPassword));
  for (const contentType of ['application/json', 'application/x-www-form-urlencoded']) {
    const rejected = await postPassword(fx, passwordBody(processPassword, NEW_PW, NEW_PW), processOnly, contentType);
    assert.equal(rejected.status, 403);
    const body = await rejected.text();
    assert.match(body, /managed by the process environment/);
    assert.ok(!body.includes(processPassword) && !body.includes(NEW_PW));
  }
  assert.equal(await readFile(fx.paths.envPath, 'utf8'), conflictingFile);
  assert.equal((await settings(anotherSession)).status, 200);

  process.env.ADMIN_PASSWORD = '';
  const unavailable = await (await fx.app.request(`${BASE}/admin/login`)).text();
  assert.match(unavailable, /Admin sign-in is unavailable/);
  assert.doesNotMatch(unavailable, /ADMIN_PASSWORD|process environment/);
  for (const password of [OLD_PW, '']) {
    const rejected = await postLogin(password);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.get('set-cookie'), null);
  }
  assert.equal((await fx.app.request(`${BASE}/admin/settings`)).status, 302);
  assert.equal((await postPassword(fx, passwordBody('', NEW_PW, NEW_PW), processOnly)).status, 403);
  assert.equal(await readFile(fx.paths.envPath, 'utf8'), conflictingFile);

  delete process.env.ADMIN_PASSWORD;
  await login(fx.app, OLD_PW);
  assert.equal((await postLogin(processPassword)).status, 401);
});

test('CLI refuses to write the file password while a process value is defined', async (t) => {
  const fx = await adminFixture();
  t.after(async () => {
    fx.db.close();
    await removeTempDir(fx.dir);
  });
  const before = await readFile(fx.paths.envPath, 'utf8');
  for (const external of ['synthetic-cli-managed-password', '']) {
    const result = spawnSync(process.execPath, ['src/cli.ts', 'config', 'set', 'admin.password', NEW_PW], {
      encoding: 'utf8',
      env: { ...process.env, ADMIN_PASSWORD: external, RSSIFY_CONFIG_PATH: fx.paths.configPath, RSSIFY_ENV_PATH: fx.paths.envPath },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /managed by the process environment/);
    assert.ok(!result.stderr.includes(NEW_PW));
    if (external) assert.ok(!result.stderr.includes(external));
    assert.equal(await readFile(fx.paths.envPath, 'utf8'), before);
  }
});

test('settings page renders the change form with the right hints and never the password', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/settings`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();

    // The change form exists as its OWN form (never inside the settings
    // {patch} form) and carries the hook admin.js dispatches on.
    assert.match(html, /<form[^>]*action="\/admin\/password"[^>]*data-admin-password/);
    assert.match(html, /name="currentPassword"[^>]*type="password"[^>]*autocomplete="current-password"/);
    assert.match(html, /name="newPassword"[^>]*type="password"[^>]*autocomplete="new-password"/);
    assert.match(html, /name="confirmPassword"[^>]*type="password"[^>]*autocomplete="new-password"/);
    // Set-only secret UX: a set indicator on the current-password field,
    // no value anywhere.
    assert.match(html, /Current password <span class="key-state">set \(in \.env\)/);
    assert.ok(!html.includes(OLD_PW), 'the page must never render the password value');

    // The settings form stays the FIRST data-admin-form on the page (the
    // pinned admin-ui fixtures and tests address the first form).
    const firstFormTag = html.match(/<form[^>]*>/)?.[0] ?? '';
    assert.match(firstFormTag, /action="\/admin\/settings"/);
    const pwFormIdx = html.indexOf('data-admin-password');
    assert.ok(pwFormIdx > html.indexOf('action="/admin/settings"'), 'the change form follows the settings form');
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('unauthenticated posts are rejected (the CSRF posture: session + POST-only)', async () => {
  const fx = await adminFixture();
  try {
    const before = await readFile(fx.paths.envPath, 'utf8');

    const json = await postPassword(fx, passwordBody(OLD_PW, NEW_PW, NEW_PW));
    assert.equal(json.status, 401);
    assert.deepEqual(await json.json(), { error: 'authentication required' });

    const form = await postPassword(
      fx,
      passwordBody(OLD_PW, NEW_PW, NEW_PW),
      undefined,
      'application/x-www-form-urlencoded',
    );
    assert.equal(form.status, 401);

    // Nothing changed; the old password still signs in.
    assert.equal(await readFile(fx.paths.envPath, 'utf8'), before);
    const res = await fx.app.request(`${BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: OLD_PW }),
    });
    assert.equal(res.status, 302);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('the route is POST-only: an authenticated GET is not an action', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const res = await fx.app.request(`${BASE}/admin/password`, { headers: { cookie } });
    // No GET route is registered (a GET link must never change the
    // password, even with the Lax cookie riding along).
    assert.equal(res.status, 404);
    assert.equal(loadEnvFile(fx.paths.envPath)['ADMIN_PASSWORD'], OLD_PW);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('wrong current password: 400 with a field error, nothing written', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const res = await postPassword(fx, passwordBody('wrong-synth-pw', NEW_PW, NEW_PW), cookie);
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; fields: Record<string, string> };
    assert.equal(body.error, 'Invalid password change');
    assert.match(body.fields['currentPassword'] ?? '', /incorrect/i);
    const text = JSON.stringify(body);
    assert.ok(!text.includes(NEW_PW), 'the error must not echo submitted values');

    assert.equal(loadEnvFile(fx.paths.envPath)['ADMIN_PASSWORD'], OLD_PW);
    // The old password still signs in.
    assert.equal((await fx.app.request(`${BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: OLD_PW }),
    })).status, 302);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('validation matrix: confirmation, empties, same-as-current, missing fields', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const cases: [Record<string, string>, string][] = [
      [passwordBody(OLD_PW, NEW_PW, 'different-synth'), 'confirmPassword'],
      [passwordBody(OLD_PW, '', ''), 'newPassword'],
      [passwordBody(OLD_PW, NEW_PW, ''), 'confirmPassword'],
      [passwordBody(OLD_PW, OLD_PW, OLD_PW), 'newPassword'],
      [{}, 'currentPassword'],
    ];
    for (const [body, expectedField] of cases) {
      const res = await postPassword(fx, body, cookie);
      assert.equal(res.status, 400, JSON.stringify(body));
      const answer = (await res.json()) as { error: string; fields: Record<string, string> };
      assert.equal(answer.error, 'Invalid password change');
      assert.ok(answer.fields[expectedField], `expected a field error on ${expectedField}`);
      const text = JSON.stringify(answer);
      assert.ok(!text.includes(NEW_PW), 'errors must not echo the new password');
    }
    // The same-as-current rejection is the "must differ" rule.
    const same = (await postPassword(fx, passwordBody(OLD_PW, OLD_PW, OLD_PW), cookie)) as Response;
    const sameBody = (await same.json()) as { fields: Record<string, string> };
    assert.match(sameBody.fields['newPassword'] ?? '', /differ/i);
    assert.equal(loadEnvFile(fx.paths.envPath)['ADMIN_PASSWORD'], OLD_PW);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('malformed bodies are 400 (JSON-only contract outside the form path)', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    for (const [payload, type] of [
      ['currentPassword=x', 'text/plain'],
      ['[1]', 'application/json'],
      ['{"currentPassword":', 'application/json'],
    ] as const) {
      const res = await fx.app.request(`${BASE}/admin/password`, {
        method: 'POST',
        headers: { 'Content-Type': type, cookie },
        body: payload,
      });
      assert.equal(res.status, 400, `${type} ${payload}`);
    }
    assert.equal(loadEnvFile(fx.paths.envPath)['ADMIN_PASSWORD'], OLD_PW);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('successful change: new password works at once, old one fails, no echo', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const res = await postPassword(fx, passwordBody(OLD_PW, NEW_PW, NEW_PW), cookie);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean };
    assert.equal(body.ok, true);
    const text = JSON.stringify(body);
    assert.ok(!text.includes(NEW_PW) && !text.includes(OLD_PW), 'the answer must not echo secrets');

    // Written through the CLI's secret writer: .env carries the new value,
    // and the fresh-read auth accepts it immediately (no restart).
    assert.equal(loadEnvFile(fx.paths.envPath)['ADMIN_PASSWORD'], NEW_PW);

    const old = await fx.app.request(`${BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: OLD_PW }),
    });
    assert.equal(old.status, 401);

    const freshCookie = await login(fx.app, NEW_PW);
    const dash = await fx.app.request(`${BASE}/admin/`, { headers: { cookie: freshCookie } });
    assert.equal(dash.status, 200);

    // The settings page still renders no password value after the change.
    const page = await fx.app.request(`${BASE}/admin/settings`, { headers: { cookie: freshCookie } });
    const html = await page.text();
    assert.ok(!html.includes(NEW_PW) && !html.includes(OLD_PW));
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('session behavior: the changing session stays, other sessions are revoked', async () => {
  const fx = await adminFixture();
  try {
    const cookieA = await login(fx.app);
    const cookieB = await login(fx.app); // a second browser/device
    assert.notEqual(cookieA, cookieB);

    const res = await postPassword(fx, passwordBody(OLD_PW, NEW_PW, NEW_PW), cookieA);
    assert.equal(res.status, 200);

    // The operator who rotated the password stays signed in…
    const a = await fx.app.request(`${BASE}/admin/`, { headers: { cookie: cookieA } });
    assert.equal(a.status, 200);
    // …every other session is dropped (a stolen cookie must not survive).
    const b = await fx.app.request(`${BASE}/admin/`, { headers: { cookie: cookieB } });
    assert.equal(b.status, 302);
    assert.equal(b.headers.get('location'), '/admin/login');

    // The new password signs in; the old one does not.
    await login(fx.app, NEW_PW);
    const oldLogin = await fx.app.request(`${BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: OLD_PW }),
    });
    assert.equal(oldLogin.status, 401);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('a native urlencoded form post works (the no-JS fallback)', async () => {
  const fx = await adminFixture();
  try {
    const cookie = await login(fx.app);
    const res = await postPassword(
      fx,
      passwordBody(OLD_PW, NEW_PW, NEW_PW),
      cookie,
      'application/x-www-form-urlencoded',
    );
    assert.equal(res.status, 200);
    assert.equal(loadEnvFile(fx.paths.envPath)['ADMIN_PASSWORD'], NEW_PW);
    await login(fx.app, NEW_PW);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('read-only storage: the failure is reported, never a success', async () => {
  const fx = await adminFixture();
  let readonly = false;
  try {
    const cookie = await login(fx.app);
    await chmod(fx.paths.envPath, 0o444);
    readonly = true;
    const res = await postPassword(fx, passwordBody(OLD_PW, NEW_PW, NEW_PW), cookie);
    assert.equal(res.status, 500);
    const body = (await res.json()) as { ok?: boolean; error: string };
    assert.notEqual(body.ok, true, 'a failed write must never claim success');
    assert.match(body.error, /Could not save the new password/);
    assert.ok(!JSON.stringify(body).includes(NEW_PW), 'the error must not echo the new password');

    // Nothing was written; the old password still works.
    assert.equal(loadEnvFile(fx.paths.envPath)['ADMIN_PASSWORD'], OLD_PW);
    assert.equal(
      (await fx.app.request(`${BASE}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: OLD_PW }),
      })).status,
      302,
    );
  } finally {
    if (readonly) await chmod(fx.paths.envPath, 0o644).catch(() => {});
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});
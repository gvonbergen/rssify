/**
 * Behavioral tests for the admin dashboard assets (public/admin/admin.js).
 *
 * The fixtures (test/fixtures/admin-ui/*.html) mirror the REAL
 * server-rendered markup from the settings lane's src/admin/views.ts
 * (commit 1fcbfff on fm/rssify-admin-settings, the minimum settings-lane
 * dependency: admin.js requires its data-initial lists): body.admin-shell,
 * form[data-admin-form][action], .chip-list/.reorder-list with data-initial
 * and hidden JSON inputs, button[data-reset-field],
 * .field-error[data-error-for], .admin-status/.admin-alert slots,
 * button[data-admin-logout]/[data-admin-refresh]/[data-scrape-now],
 * form[data-add-feed] (the dashboard registration form), the
 * follow radio group
 * with [data-follow-depth]. admin.js is evaluated in jsdom with a mocked
 * fetch; no real endpoint is touched.
 *
 * Pinned contracts:
 *  - login posts raw {password}; 401-HTML is swapped into the document,
 *    401-JSON fills the alert; success navigates to the redirect target
 *  - only a 401-HTML answer replaces the document; other failures keep it
 *  - forms post {patch} JSON: checkboxes → bool, numbers → number
 *    (blank omitted), dotted names nest (site scrapeDelay → {lowerSec,
 *    upperSec}), chip lists send their hidden JSON verbatim, reorder lists
 *    send the li order, the follow radio maps "depth" → the
 *    [data-follow-depth] number and a blank or invalid depth blocks the save
 *  - site pages post only the fields the user changed (untouched, inherited
 *    values never become per-feed overrides); global settings post all
 *  - site pages show the server-rendered values at load, replacing any the
 *    browser restored; lists are compared against their data-initial JSON
 *  - uncommitted chip text blocks a save, explained inside that chip's field
 *    and referenced by the input's aria-describedby until resolved
 *  - logout navigates only on an ok answer; failures fill the alert
 *  - [data-scrape-now] POSTs the feed's data-scrape-url: started /
 *    already-running fill the status slot, errors the alert, a 401-HTML
 *    answer swaps in the login page; while the launch is in flight the
 *    button is aria-disabled and a second click sends nothing
 *  - [data-delete-article] opens the page's confirmation dialog (native
 *    <dialog> — jsdom 29 lacks showModal/close, so the delete tests install
 *    a minimal shim first): Cancel / Esc-style dismissal send nothing and a
 *    stale returnValue never leaks into the next opening; only the Delete
 *    answer POSTs {confirm: <hash>} to the row's data-delete-url; success
 *    removes the row + fills the status, errors fill the alert, 401-HTML
 *    swaps in the login page; while the request is in flight the row button
 *    is aria-disabled and clicking it again opens nothing
 *  - 400 {error, fields} fills .field-error spans + the alert (fields without
 *    a span are listed in the alert); success {ok} reloads
 *  - form[data-add-feed] POSTs {url, name, force} JSON and then polls
 *    /admin/add/status: progress lines fill the status slot, a committed
 *    feed is carried across the reload via sessionStorage, a failure fills
 *    the alert, a 400 {error, fields} answer fills the field span +
 *    aria-invalid (cleared on input), an empty URL is blocked client-side
 *    with focus, the button is aria-disabled while the launch/job runs (a
 *    second submit sends nothing), and a page reload resumes polling a
 *    still-running job (sessionStorage remembers the URL)
 *  - password change (form[data-admin-password]): posts the flat
 *    {currentPassword, newPassword, confirmPassword} body (never a {patch});
 *    success clears the fields and announces in the status slot without a
 *    reload; 400 {error, fields} fills the field-error spans; a 401-HTML
 *    answer swaps in the login page; while the request is in flight the
 *    submit button is aria-disabled and a second submit sends nothing
 *  - [data-reset-field] posts {patch:{field:null}}, unless the form has other
 *    unsaved edits: then nothing is sent and the edits stay
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const FIX = (name: string) => readFileSync(join(here, 'fixtures', 'admin-ui', name), 'utf8');
const ADMIN_JS = readFileSync(join(here, '..', 'public', 'admin', 'admin.js'), 'utf8');

interface Call {
  url: string;
  init?: { method?: string; body?: string; headers?: Record<string, string> };
}

function fakeRes(status: number, opts: { json?: unknown; html?: string; url?: string } = {}) {
  const isJson = opts.json !== undefined;
  return {
    ok: status >= 200 && status < 300,
    status,
    url: opts.url ?? 'http://localhost/admin/',
    headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? (isJson ? 'application/json' : 'text/html') : null) },
    json: async () => opts.json,
    text: async () => opts.html ?? '',
  };
}

function loadAdmin(
  fixture: string,
  pageUrl: string,
  opts: { fetch?: (url: string, init?: Call['init']) => Promise<unknown>; restore?: (doc: any) => void } = {},
) {
  const vc = new VirtualConsole();
  const navs: string[] = [];
  vc.on('jsdomError', (e) => {
    // jsdom cannot navigate; these "not implemented" errors are the signal
    // that admin.js asked the browser to move/reload.
    if (String(e?.message ?? '').toLowerCase().includes('not implemented')) navs.push(String(e?.message));
  });
  const dom = new JSDOM(FIX(fixture), { url: pageUrl, runScripts: 'dangerously', virtualConsole: vc });
  const calls: Call[] = [];
  dom.window.fetch = ((url: string, init?: Call['init']) => {
    calls.push({ url, init });
    if (opts.fetch) return opts.fetch(url, init);
    return Promise.resolve(fakeRes(200, { json: { ok: true, changed: [] } }));
  }) as unknown as typeof fetch;
  opts.restore?.(dom.window.document);
  dom.window.eval(ADMIN_JS);
  return { dom, win: dom.window as unknown as any, calls, navs };
}

const tick = (n = 3) =>
  new Promise<void>((resolve) => {
    let i = 0;
    const step = () => (i++ < n ? setTimeout(step, 0) : resolve());
    step();
  });

function submit(win: any, form: any) {
  form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
}
function click(win: any, el: any) {
  el.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
}
function sent(calls: Call[]): any {
  const c = calls[calls.length - 1];
  return JSON.parse(c.init!.body!);
}

/* ---------- login ---------- */

test('login posts raw {password} and swaps in the server-rendered 401 page', async () => {
  const four01 = `<!doctype html><html><head><title>Sign in — rssify admin</title></head>
<body class="admin-shell admin-login-page"><main class="admin-main admin-login"><h1>rssify admin</h1>
<p class="admin-alert" role="alert">Incorrect password.</p></main></body></html>`;
  const { win, calls } = loadAdmin('login.html', 'http://localhost/admin/login', {
    fetch: async () => fakeRes(401, { html: four01 }),
  });
  const form = win.document.querySelector('form[data-admin-form]');
  (form.querySelector('input[name="password"]') as any).value = 's3cret';
  submit(win, form);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://localhost/admin/login');
  assert.equal(calls[0].init?.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init!.body!), { password: 's3cret' });
  // document was swapped to the 401 page; its alert is visible
  const alert = win.document.querySelector('.admin-alert')!;
  assert.equal(alert.textContent, 'Incorrect password.');
  assert.equal(alert.hidden, false);
});

test('login 401 JSON fills the alert slot', async () => {
  const { win } = loadAdmin('login.html', 'http://localhost/admin/login', {
    fetch: async () => fakeRes(401, { json: { error: 'Incorrect password.' } }),
  });
  const form = win.document.querySelector('form[data-admin-form]');
  (form.querySelector('input[name="password"]') as any).value = 'nope';
  submit(win, form);
  await tick();
  const alert = win.document.querySelector('.admin-alert')!;
  assert.equal(alert.textContent, 'Incorrect password.');
  assert.equal(alert.hidden, false);
});

test('login success navigates to the redirect target', async () => {
  const { win, navs } = loadAdmin('login.html', 'http://localhost/admin/login', {
    fetch: async () => fakeRes(200, { html: '<html></html>', url: 'http://localhost/admin/' }),
  });
  const form = win.document.querySelector('form[data-admin-form]');
  (form.querySelector('input[name="password"]') as any).value = 's3cret';
  submit(win, form);
  await tick();
  assert.equal(navs.length, 1);
});

test('login non-401 error page keeps the form and reports the status', async () => {
  const { win } = loadAdmin('login.html', 'http://localhost/admin/login', {
    fetch: async () => fakeRes(502, { html: '<html><body>Bad Gateway</body></html>' }),
  });
  const form = win.document.querySelector('form[data-admin-form]');
  (form.querySelector('input[name="password"]') as any).value = 's3cret';
  submit(win, form);
  await tick();
  assert.equal(form.isConnected, true);
  assert.equal(win.document.querySelector('.admin-alert')!.textContent, 'Sign in failed (HTTP 502).');
});

/* ---------- dashboard / shared shell ---------- */

test('logout posts to /admin/logout and goes to the login page', async () => {
  const { win, calls, navs } = loadAdmin('dashboard.html', 'http://localhost/admin/');
  click(win, win.document.querySelector('[data-admin-logout]'));
  await tick();
  assert.equal(calls.length, 1);
  // relative URL — the browser resolves it against the document origin
  assert.equal(calls[0].url, '/admin/logout');
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(navs.length, 1);
});

test('logout stays on the page and reports a rejected or unreachable logout', async () => {
  const cases: [() => Promise<unknown>, string][] = [
    [async () => fakeRes(403, { json: { error: 'forbidden' } }), 'Logout failed (HTTP 403).'],
    [async () => fakeRes(502, { html: 'Bad Gateway' }), 'Logout failed (HTTP 502).'],
    [async () => Promise.reject(new Error('offline')), 'Network error: offline'],
  ];
  for (const [fetch, message] of cases) {
    const { win, navs } = loadAdmin('dashboard.html', 'http://localhost/admin/', { fetch });
    click(win, win.document.querySelector('[data-admin-logout]'));
    await tick();
    const alert = win.document.querySelector('.admin-alert')!;
    assert.equal(alert.textContent, message);
    assert.equal(alert.hidden, false);
    assert.equal(navs.length, 0, message);
  }
});

/* ---------- site controls ---------- */

const SITE_URL = 'http://localhost/admin/sites/heise';
async function saveAfter(fixture: string, edit: (doc: any, win: any) => void) {
  const { win, calls } = loadAdmin(fixture, SITE_URL);
  edit(win.document, win);
  submit(win, win.document.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SITE_URL);
  return sent(calls).patch;
}

test('site controls: an untouched save overrides nothing', async () => {
  assert.deepEqual(await saveAfter('site-controls.html', () => {}), {});
});

test('site controls: a save posts only the edited field', async () => {
  const cases: [string, (el: any) => void, unknown][] = [
    ['title', (el) => (el.value = 'Heise'), { title: 'Heise' }],
    ['schedule', (el) => (el.value = '0 6 * * *'), { schedule: '0 6 * * *' }],
    ['discoverMax', (el) => (el.value = '20'), { discoverMax: 20 }],
    ['waitMs', (el) => (el.value = '500'), { waitMs: 500 }],
    ['ignoreImages', (el) => (el.checked = true), { ignoreImages: true }],
    ['storeRaw', (el) => (el.checked = false), { storeRaw: false }],
    ['scrapeDelay.lowerSec', (el) => (el.value = '3'), { scrapeDelay: { lowerSec: 3, upperSec: 5 } }],
  ];
  for (const [name, edit, expected] of cases) {
    const patch = await saveAfter('site-controls.html', (doc) => edit(doc.querySelector(`[name="${name}"]`)));
    assert.deepEqual(patch, expected, name);
  }
});

test('site controls: browser-restored values give way to the server-rendered ones', async () => {
  const { win, calls } = loadAdmin('site-controls.html', SITE_URL, {
    restore: (doc) => {
      doc.querySelector('[name="title"]').value = 'never saved';
      doc.querySelector('[name="storeRaw"]').checked = false;
      doc.querySelector('input[name="follow"][value="depth"]').checked = true;
      doc.querySelector('input[data-follow-depth]').value = '7';
    },
  });
  const doc = win.document;
  assert.equal(doc.querySelector('[name="title"]').value, 'heise online');
  assert.equal(doc.querySelector('[name="storeRaw"]').checked, true);
  assert.equal(doc.querySelector('input[name="follow"][value="on"]').checked, true);
  assert.equal(doc.querySelector('input[data-follow-depth]').value, '3');
  assert.equal(doc.querySelector('input[data-follow-depth]').disabled, true);
  doc.querySelector('[name="waitMs"]').value = '500';
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.deepEqual(sent(calls), { patch: { waitMs: 500 } });
});

test('site controls: scalar data-initial attributes (newer server markup) do not break form setup', async () => {
  const { win, calls } = loadAdmin('site-controls.html', SITE_URL, {
    restore: (doc) => {
      // Newer settings markup also stamps data-initial on scalar inputs.
      doc.querySelector('[name="title"]').setAttribute('data-initial', '"heise online"');
      doc.querySelector('[name="discoverMax"]').setAttribute('data-initial', '""');
    },
  });
  const doc = win.document;
  // The script must have survived setup and bound the form: an edit + submit
  // posts JSON {patch} (the bug posted nothing — native urlencoded fallback).
  doc.querySelector('[name="waitMs"]').value = '500';
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init?.headers?.['Content-Type'], 'application/json');
  // The scalar data-initial is ignored entirely: no stray baseline, only the edit.
  assert.deepEqual(sent(calls), { patch: { waitMs: 500 } });
});

test('site controls: follow radio maps depth to the [data-follow-depth] number', async () => {
  for (const [radio, expected] of [
    ['depth', 3],
    ['until404', 'until404'],
    ['off', 'off'],
  ] as const) {
    const patch = await saveAfter('site-controls.html', (doc) => {
      doc.querySelector(`input[name="follow"][value="${radio}"]`).checked = true;
    });
    assert.deepEqual(patch, { follow: expected }, radio);
  }
});

test('site controls: a blank or invalid follow depth blocks the save', async () => {
  for (const value of ['', '2.5', '9', '-1']) {
    const { win, calls } = loadAdmin('site-controls.html', SITE_URL);
    const doc = win.document;
    (doc.querySelector('input[name="follow"][value="depth"]') as any).checked = true;
    (doc.querySelector('input[data-follow-depth]') as any).value = value;
    submit(win, doc.querySelector('form[data-admin-form]'));
    await tick();
    assert.equal(calls.length, 0, value);
    const span = doc.querySelector('.field-error[data-error-for="follow"]')!;
    assert.equal(span.hidden, false, value);
    assert.notEqual(span.textContent, '', value);
  }
});

test('site controls: checking the depth radio enables the depth input and back disables it', async () => {
  const { win } = loadAdmin('site-controls.html', SITE_URL);
  const doc = win.document;
  const depth = doc.querySelector('input[data-follow-depth]') as any;
  assert.equal(depth.disabled, true);
  (doc.querySelector('input[name="follow"][value="depth"]') as any).checked = true;
  doc.querySelector('input[name="follow"]')!.dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.equal(depth.disabled, false);
  (doc.querySelector('input[name="follow"][value="on"]') as any).checked = true;
  doc.querySelector('input[name="follow"]')!.dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.equal(depth.disabled, true);
});

test('site controls: reordering the cascade updates the hidden list and announces once', async () => {
  const { win, calls } = loadAdmin('site-controls.html', SITE_URL);
  const doc = win.document;
  const list = doc.querySelector('.reorder-list[data-field="enginePriority"]') as any;
  click(win, list.querySelector('li[data-name="camofox"] [data-reorder="up"]'));
  assert.deepEqual(JSON.parse(list.querySelector('input[type="hidden"]').value), ['camofox', 'plain']);
  assert.equal(doc.querySelector('.admin-status')!.textContent, 'New order: camofox, plain');
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.deepEqual(sent(calls).patch, { enginePriority: ['camofox', 'plain'] });
});

test('site controls: a cascade moved back to its rendered order is not posted', async () => {
  const patch = await saveAfter('site-controls.html', (doc, win) => {
    const up = (name: string) => click(win, doc.querySelector(`li[data-name="${name}"] [data-reorder="up"]`));
    up('camofox');
    up('plain');
  });
  assert.deepEqual(patch, {});
});

test('site controls: reset button posts {patch:{field:null}}', async () => {
  const { win, calls } = loadAdmin('site-controls.html', SITE_URL);
  click(win, win.document.querySelector('button[data-reset-field="scrapeDelay"]'));
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(sent(calls), { patch: { scrapeDelay: null } });
});

test('site config: reset on an untouched inherited field posts null', async () => {
  const { win, calls } = loadAdmin('site-config.html', SITE_URL);
  click(win, win.document.querySelector('button[data-reset-field="llmLanguage"]'));
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(sent(calls), { patch: { llmLanguage: null } });
});

test('site controls: 400 field errors fill the field-error spans and the alert', async () => {
  const { win } = loadAdmin('site-controls.html', SITE_URL, {
    fetch: async () =>
      fakeRes(400, {
        json: { error: 'Invalid settings', fields: { schedule: 'invalid cron expression: 0 */6 * *' } },
      }),
  });
  const doc = win.document;
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  const span = doc.querySelector('.field-error[data-error-for="schedule"]')!;
  assert.equal(span.hidden, false);
  assert.equal(span.textContent, 'invalid cron expression: 0 */6 * *');
  assert.ok(span.closest('.admin-field')!.classList.contains('field-invalid'));
  assert.equal(doc.querySelector('.admin-alert')!.textContent, 'Invalid settings');
  assert.equal(doc.querySelector('.admin-alert')!.hidden, false);
});

test('site controls: successful save announces and reloads', async () => {
  const { win, navs } = loadAdmin('site-controls.html', SITE_URL, {
    fetch: async () => fakeRes(200, { json: { ok: true, changed: ['sites.heise.schedule'] } }),
  });
  submit(win, win.document.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(win.document.querySelector('.admin-status')!.textContent, 'Saved.');
  assert.equal(navs.length, 1);
});

test('site controls: field errors without a span are listed in the alert', async () => {
  const { win } = loadAdmin('site-controls.html', SITE_URL, {
    fetch: async () =>
      fakeRes(400, {
        json: { error: 'Invalid settings', fields: { enginePriority: 'unknown engine', scrapeDelay: 'lower > upper' } },
      }),
  });
  const doc = win.document;
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(
    doc.querySelector('.admin-alert')!.textContent,
    'Invalid settings: enginePriority: unknown engine; scrapeDelay: lower > upper',
  );
});

test('site controls: a non-JSON save failure keeps the unsaved form', async () => {
  for (const status of [200, 403, 500]) {
    const { win, navs } = loadAdmin('site-controls.html', SITE_URL, {
      fetch: async () => fakeRes(status, { html: 'Internal Server Error' }),
    });
    const doc = win.document;
    const title = doc.querySelector('input[name="title"]') as any;
    title.value = 'unsaved edit';
    submit(win, doc.querySelector('form[data-admin-form]'));
    await tick();
    assert.equal(title.isConnected, true);
    assert.equal(title.value, 'unsaved edit');
    assert.equal(doc.querySelector('.admin-alert')!.textContent, `Save failed (HTTP ${status}).`);
    assert.equal(navs.length, 0);
  }
});

test('site controls: an expired session on save swaps in the 401 login page', async () => {
  const { win } = loadAdmin('site-controls.html', SITE_URL, {
    fetch: async () => fakeRes(401, { html: '<!doctype html><html><body><h1>Sign in</h1></body></html>' }),
  });
  submit(win, win.document.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(win.document.querySelector('h1')!.textContent, 'Sign in');
  assert.equal(win.document.querySelector('form'), null);
});

/* ---------- site config (chips + reorder) ---------- */

test('site config: an untouched save overrides nothing', async () => {
  assert.deepEqual(await saveAfter('site-config.html', () => {}), {});
});

test('site config: editing the summary language posts only that field', async () => {
  const patch = await saveAfter('site-config.html', (doc) => {
    doc.querySelector('input[name="llmLanguage"]').value = 'de';
  });
  assert.deepEqual(patch, { llmLanguage: 'de' });
});

test('site config: scalar data-initial in the same form as list editors keeps the lists working', async () => {
  const { win, calls } = loadAdmin('site-config.html', SITE_URL, {
    restore: (doc) => {
      // Newer settings markup stamps data-initial on scalar inputs as well —
      // in the same form as the real list editors carrying data-initial.
      doc.querySelector('input[name="llmLanguage"]').setAttribute('data-initial', '"auto"');
    },
  });
  const doc = win.document;
  const input = doc.querySelector('.chip-list[data-field="adMarkers"] .chip-input') as any;
  input.value = 'Paid Content';
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(calls.length, 1);
  const patch = sent(calls).patch;
  // changed list is posted from its data-initial baseline…
  assert.deepEqual(patch.adMarkers, ['Anzeige', 'ADVERTORIAL', 'Paid Content']);
  // …untouched lists stay omitted, and the scalar data-initial is ignored.
  assert.equal('urlBlacklist' in patch, false);
  assert.equal('llmLanguage' in patch, false);
});

test('site config: an edited list keeps stored markers verbatim, whitespace included', async () => {
  const patch = await saveAfter('site-config.html', (doc, win) => {
    const box = doc.querySelector('.chip-list[data-field="paywallMarkers"]');
    box.querySelector('.chip-input').value = 'Abo';
    click(win, box.querySelector('[data-chip-add]'));
  });
  assert.deepEqual(patch, { paywallMarkers: [' ad ', 'Abo'] });
});

test('site config: removing every chip posts an intentional empty list', async () => {
  const patch = await saveAfter('site-config.html', (doc, win) => {
    const box = doc.querySelector('.chip-list[data-field="adMarkers"]');
    click(win, box.querySelector('.chip-remove'));
    click(win, box.querySelector('.chip-remove'));
  });
  assert.deepEqual(patch, { adMarkers: [] });
});

test('site config: chip add (Enter) and remove keep the hidden JSON in sync; dedupe', async () => {
  const { win, calls } = loadAdmin('site-config.html', SITE_URL);
  const doc = win.document;
  const box = doc.querySelector('.chip-list[data-field="adMarkers"]') as any;
  const input = box.querySelector('.chip-input') as any;

  input.value = ' Paid Content ';
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.equal(input.value, '');
  assert.deepEqual(JSON.parse(box.querySelector('input[type="hidden"]').value), ['Anzeige', 'ADVERTORIAL', ' Paid Content ']);

  // duplicate add is a no-op
  input.value = 'Anzeige';
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(JSON.parse(box.querySelector('input[type="hidden"]').value), ['Anzeige', 'ADVERTORIAL', ' Paid Content ']);

  // a blank entry is not a marker
  input.value = '   ';
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  assert.deepEqual(JSON.parse(box.querySelector('input[type="hidden"]').value), ['Anzeige', 'ADVERTORIAL', ' Paid Content ']);

  // remove the first chip
  click(win, box.querySelector('li.chip .chip-remove'));
  assert.deepEqual(JSON.parse(box.querySelector('input[type="hidden"]').value), ['ADVERTORIAL', ' Paid Content ']);

  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.deepEqual(sent(calls).patch, { adMarkers: ['ADVERTORIAL', ' Paid Content '] });
});

test('site config: reordering the LLM list updates the transport', async () => {
  const { win, calls } = loadAdmin('site-config.html', SITE_URL);
  const doc = win.document;
  const list = doc.querySelector('.reorder-list[data-field="llmPriority"]') as any;
  click(win, list.querySelector('li[data-name="openrouter"] [data-reorder="up"]'));
  assert.deepEqual(JSON.parse(list.querySelector('input[type="hidden"]').value), ['openrouter', 'vllm']);
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.deepEqual(sent(calls).patch, { llmPriority: ['openrouter', 'vllm'] });
});

test('site config: a browser-restored hidden list gives way to the rendered chips', async () => {
  const { win, calls } = loadAdmin('site-config.html', SITE_URL, {
    restore: (doc) => {
      doc.querySelector('input[name="adMarkers"]').value = '["ADVERTORIAL"]';
      doc.querySelector('input[name="urlBlacklist"]').value = '["never.saved"]';
    },
  });
  const doc = win.document;
  const box = doc.querySelector('.chip-list[data-field="adMarkers"]');
  const labels = Array.from(box.querySelectorAll('.chip-label'), (el: any) => el.textContent);
  assert.deepEqual(labels, ['Anzeige', 'ADVERTORIAL']);
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.deepEqual(sent(calls), { patch: {} });
  click(win, box.querySelectorAll('.chip-remove')[1]);
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.deepEqual(sent(calls), { patch: { adMarkers: ['Anzeige'] } });
});

const PENDING_MESSAGE = 'Uncommitted chip text — press Enter or add, or clear it';
const describedBy = (el: any): string[] => (el.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);

test('uncommitted chip text blocks the save with a message tied to that input', async () => {
  for (const [fixture, url, field] of [
    ['site-config.html', SITE_URL, 'paywallMarkers'],
    ['settings.html', 'http://localhost/admin/settings', 'skipUrlPatterns'],
  ] as const) {
    const { win, calls } = loadAdmin(fixture, url);
    const doc = win.document;
    const form = doc.querySelector('form[data-admin-form]');
    const input = doc.querySelector(`.chip-list[data-field="${field}"] .chip-input`);
    const wrap = input.closest('.admin-field');
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
    };
    const blocked = async () => {
      submit(win, form);
      await tick();
      assert.equal(calls.length, 0, field);
      const notes = wrap.querySelectorAll('.field-error');
      assert.equal(notes.length, 1, field);
      assert.equal(notes[0].hidden, false, field);
      assert.equal(notes[0].textContent, PENDING_MESSAGE, field);
      assert.deepEqual(describedBy(input).map((id) => doc.getElementById(id)), [notes[0]], field);
      assert.equal(doc.activeElement, input, field);
      assert.equal(doc.querySelector('.admin-alert').hidden, true, field);
    };
    const resolved = (how: string) => {
      assert.equal(wrap.querySelector('.field-error').hidden, true, how);
      assert.equal(input.hasAttribute('aria-describedby'), false, how);
    };

    type('Abo');
    await blocked();
    await blocked();
    assert.equal(input.value, 'Abo', field);
    type('');
    resolved('cleared');

    type('Abo');
    await blocked();
    click(win, wrap.querySelector('[data-chip-add]'));
    resolved('added');

    type('Probe');
    await blocked();
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    resolved('entered');

    type('Test');
    await blocked();
    input.value = '  ';
    submit(win, form);
    await tick();
    assert.equal(calls.length, 1, field);
    resolved('next submit');
  }
});

test('the pending-text message reuses a rendered slot and keeps existing descriptions', async () => {
  const { win } = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    restore: (doc) => {
      const input = doc.querySelector('.chip-list[data-field="skipUrlPatterns"] .chip-input');
      input.setAttribute('aria-describedby', 'rendered-hint');
      input
        .closest('.admin-field')
        .insertAdjacentHTML('beforeend', '<p class="field-error" data-error-for="skipUrlPatterns" hidden></p>');
    },
  });
  const doc = win.document;
  const input = doc.querySelector('.chip-list[data-field="skipUrlPatterns"] .chip-input');
  const slot = doc.querySelector('.field-error[data-error-for="skipUrlPatterns"]');
  input.value = 'Abo';
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(input.closest('.admin-field').querySelectorAll('.field-error').length, 1);
  assert.equal(slot.textContent, PENDING_MESSAGE);
  assert.deepEqual(describedBy(input), ['rendered-hint', slot.id]);
  input.value = '';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.equal(slot.hidden, true);
  assert.deepEqual(describedBy(input), ['rendered-hint']);
});

test('site config: an untouched nonempty inherited list is omitted', async () => {
  const patch = await saveAfter('site-config.html', (doc, win) => {
    click(win, doc.querySelector('.chip-list[data-field="adMarkers"] .chip-remove'));
  });
  assert.deepEqual(patch, { adMarkers: ['ADVERTORIAL'] });
});

test('site config: clearing a nonempty inherited list posts an intentional []', async () => {
  const patch = await saveAfter('site-config.html', (doc, win) => {
    const box = doc.querySelector('.chip-list[data-field="urlBlacklist"]');
    assert.equal(box.querySelectorAll('.chip').length, 2);
    click(win, box.querySelector('.chip-remove'));
    click(win, box.querySelector('.chip-remove'));
  });
  assert.deepEqual(patch, { urlBlacklist: [] });
});

/* ---------- reset with unsaved edits ---------- */

test('reset is blocked, and the edits kept, while the form has other unsaved edits', async () => {
  const chips = (doc: any, field: string) => doc.querySelector(`.chip-list[data-field="${field}"]`);
  const cases: [string, string, string, (doc: any, win: any) => void, (doc: any) => unknown, unknown][] = [
    ['text', 'site-controls.html', 'scrapeDelay',
      (doc) => (doc.querySelector('[name="title"]').value = 'unsaved'),
      (doc) => doc.querySelector('[name="title"]').value, 'unsaved'],
    ['blanked number', 'site-controls.html', 'scrapeDelay',
      (doc) => (doc.querySelector('[name="waitMs"]').value = ''),
      (doc) => doc.querySelector('[name="waitMs"]').value, ''],
    ['reorder', 'site-controls.html', 'scrapeDelay',
      (doc, win) => click(win, doc.querySelector('li[data-name="camofox"] [data-reorder="up"]')),
      (doc) => doc.querySelector('.reorder-list li[data-name]').dataset.name, 'camofox'],
    ['removed chip', 'site-config.html', 'llmLanguage',
      (doc, win) => click(win, chips(doc, 'adMarkers').querySelector('.chip-remove')),
      (doc) => chips(doc, 'adMarkers').querySelectorAll('.chip').length, 1],
    ['pending chip text', 'site-config.html', 'llmLanguage',
      (doc) => (chips(doc, 'paywallMarkers').querySelector('.chip-input').value = 'Abo'),
      (doc) => chips(doc, 'paywallMarkers').querySelector('.chip-input').value, 'Abo'],
  ];
  for (const [label, fixture, field, edit, read, kept] of cases) {
    const { win, calls, navs } = loadAdmin(fixture, SITE_URL);
    const doc = win.document;
    edit(doc, win);
    const button = doc.querySelector(`button[data-reset-field="${field}"]`);
    click(win, button);
    await tick();
    assert.equal(calls.length, 0, label);
    assert.equal(navs.length, 0, label);
    assert.deepEqual(read(doc), kept, label);
    const span = button.closest('.admin-field').querySelector('.field-error');
    assert.equal(span.hidden, false, label);
    assert.equal(span.textContent, 'Save or clear your other unsaved edits before resetting this field.', label);
    assert.equal(doc.activeElement, span, label);
    const alert = doc.querySelector('.admin-alert');
    assert.equal(alert.hidden, false, label);
    assert.equal(alert.textContent, span.textContent, label);
  }
});

test('reset proceeds when the only unsaved edit is in the field being reset', async () => {
  const { win, calls } = loadAdmin('site-controls.html', SITE_URL);
  win.document.querySelector('[name="scrapeDelay.lowerSec"]').value = '4';
  click(win, win.document.querySelector('button[data-reset-field="scrapeDelay"]'));
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(sent(calls), { patch: { scrapeDelay: null } });
});

/* ---------- global settings ---------- */

const GLOBAL_BASELINE = {
  schedule: '0 */6 * * *',
  scheduleJitterSeconds: 1800,
  websiteItemLimit: 10,
  feedItemLimit: 10,
  keepContentForever: true,
  scrapeConcurrency: 2,
  scrapeDelayLowerSec: 2,
  scrapeDelayUpperSec: 5,
  waitMs: 0,
  discoverMax: 100,
  follow: true,
  followDepth: 3,
  followUntil404: false,
  ignoreImages: false,
  storeRaw: true,
  urlBlacklist: ['youtube.com', 'youtu.be'],
  skipUrlPatterns: [],
  boilerplateMarkers: ['we use cookies'],
  publicUrl: 'https://rss.example.ch',
  camofoxUserId: 'rssify',
  camofoxRequestTimeoutMs: 60000,
  firecrawlMode: 'cloud',
  firecrawlRequestTimeoutMs: 60000,
  plainUserAgent: 'rssify/0.1 (+https://rss.example.ch)',
  plainRequestTimeoutMs: 30000,
  llmPriority: ['vllm', 'openrouter'],
  llmLanguage: 'auto',
  llmRequestTimeoutMs: 120000,
};

test('global settings build the flat GlobalSettingsPatch', async () => {
  const { win, calls } = loadAdmin('settings.html', 'http://localhost/admin/settings');
  submit(win, win.document.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(calls[0].url, 'http://localhost/admin/settings');
  assert.deepEqual(sent(calls), { patch: GLOBAL_BASELINE });
});

test('global settings: preserve-untouched fields are omitted unless edited', async () => {
  const { win, calls } = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    restore: (doc) => {
      doc.querySelector('.chip-list[data-field="skipUrlPatterns"]').setAttribute('data-preserve-untouched', '');
    },
  });
  submit(win, win.document.querySelector('form[data-admin-form]'));
  await tick();
  const patch = sent(calls).patch;
  assert.equal('firecrawlBaseUrl' in patch, false);
  assert.equal('camofoxBaseUrl' in patch, false);
  assert.equal('skipUrlPatterns' in patch, false);
  assert.equal('engine' in patch, false);
  assert.equal('enginePriority' in patch, false);
  assert.equal(patch.feedItemLimit, 10);

  const edited = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    restore: (doc) => {
      doc.querySelector('.chip-list[data-field="skipUrlPatterns"]').setAttribute('data-preserve-untouched', '');
    },
  });
  const doc = edited.win.document;
  (doc.querySelector('input[name="firecrawlBaseUrl"]') as any).value = 'http://localhost:3002';
  const input = doc.querySelector('.chip-list[data-field="skipUrlPatterns"] .chip-input') as any;
  input.value = 'example.com/quote/*';
  input.dispatchEvent(new edited.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  submit(edited.win, doc.querySelector('form[data-admin-form]'));
  await tick();
  const editedPatch = sent(edited.calls).patch;
  assert.equal(editedPatch.firecrawlBaseUrl, 'http://localhost:3002');
  assert.deepEqual(editedPatch.skipUrlPatterns, ['example.com/quote/*']);
});

test('global settings: a legacy invalid Camofox URL is preserved unless edited or cleared', async () => {
  const renderLegacy = (doc: any) => {
    const input = doc.querySelector('input[name="camofoxBaseUrl"]');
    input.setAttribute('value', 'https://browser.example/proxy?route=api');
    input.value = 'https://browser.example/proxy?route=api';
  };
  const untouched = loadAdmin('settings.html', 'http://localhost/admin/settings', { restore: renderLegacy });
  submit(untouched.win, untouched.win.document.querySelector('form[data-admin-form]'));
  await tick();
  const patch = sent(untouched.calls).patch;
  assert.equal('camofoxBaseUrl' in patch, false);
  assert.equal(patch.feedItemLimit, 10);

  const edited = loadAdmin('settings.html', 'http://localhost/admin/settings', { restore: renderLegacy });
  const doc = edited.win.document;
  (doc.querySelector('input[name="camofoxBaseUrl"]') as any).value = 'https://browser.example/proxy';
  submit(edited.win, doc.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(sent(edited.calls).patch.camofoxBaseUrl, 'https://browser.example/proxy');

  const cleared = loadAdmin('settings.html', 'http://localhost/admin/settings', { restore: renderLegacy });
  const clearDoc = cleared.win.document;
  (clearDoc.querySelector('input[name="camofoxBaseUrl"]') as any).value = '';
  submit(cleared.win, clearDoc.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(sent(cleared.calls).patch.camofoxBaseUrl, '');
});

test('global settings: text baseline normalizes browser-stripped line breaks', async () => {
  const raw = 'https://browser.example/proxy?route=api\n&x=1';
  const { win, calls } = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    restore: (doc) => {
      const input = doc.querySelector('input[name="camofoxBaseUrl"]');
      input.setAttribute('value', raw);
      input.value = raw.replace(/[\r\n]/g, '');
    },
  });
  submit(win, win.document.querySelector('form[data-admin-form]'));
  await tick();
  const patch = sent(calls).patch;
  assert.equal('camofoxBaseUrl' in patch, false);
  assert.equal(patch.feedItemLimit, 10);
});

test('global settings: browser-restored preserve-marked scalars are compared to server-rendered values', async () => {
  const { win, calls } = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    restore: (doc) => {
      doc.querySelector('input[name="camofoxBaseUrl"]').value = '';
      doc.querySelector('input[name="firecrawlBaseUrl"]').value = 'http://restored.example:3002';
      doc.querySelector('select[name="engine"]').value = 'plain';
    },
  });
  submit(win, win.document.querySelector('form[data-admin-form]'));
  await tick();
  const patch = sent(calls).patch;
  assert.equal(patch.camofoxBaseUrl, '');
  assert.equal(patch.firecrawlBaseUrl, 'http://restored.example:3002');
  assert.equal(patch.engine, 'plain');
});

test('global settings: untouched engine choices are omitted while edited choices post', async () => {
  const { win, calls } = loadAdmin('settings.html', 'http://localhost/admin/settings');
  const doc = win.document;
  (doc.querySelector('select[name="engine"]') as any).value = 'firecrawl';
  const list = doc.querySelector('.reorder-list[data-field="enginePriority"]') as any;
  click(win, list.querySelector('li[data-name="plain"] [data-reorder="down"]'));
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  const patch = sent(calls).patch;
  assert.equal(patch.engine, 'firecrawl');
  assert.deepEqual(patch.enginePriority, ['camofox', 'plain', 'firecrawl']);
});

test('global settings: invalid fallback placeholder preserves untouched and repairs to plain', async () => {
  const withInvalidPlaceholder = (doc: any) => {
    const select = doc.querySelector('select[name="engine"]');
    select.innerHTML =
      '<option value="" selected>Stored value is invalid — select an engine</option>' +
      '<option value="plain">plain</option><option value="camofox">camofox</option><option value="firecrawl">firecrawl</option>';
  };
  const untouched = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    restore: withInvalidPlaceholder,
  });
  submit(untouched.win, untouched.win.document.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal('engine' in sent(untouched.calls).patch, false);

  const repaired = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    restore: withInvalidPlaceholder,
  });
  const select = repaired.win.document.querySelector('select[name="engine"]') as any;
  select.value = 'plain';
  submit(repaired.win, repaired.win.document.querySelector('form[data-admin-form]'));
  await tick();
  assert.equal(sent(repaired.calls).patch.engine, 'plain');
});

test('global settings: 400 field errors are surfaced', async () => {
  const { win } = loadAdmin('settings.html', 'http://localhost/admin/settings', {
    fetch: async () =>
      fakeRes(400, {
        json: { error: 'Invalid settings', fields: { schedule: 'invalid cron expression: */6 * * * *' } },
      }),
  });
  const doc = win.document;
  submit(win, doc.querySelector('form[data-admin-form]'));
  await tick();
  const span = doc.querySelector('.field-error[data-error-for="schedule"]')!;
  assert.equal(span.hidden, false);
  assert.equal(doc.querySelector('.admin-alert')!.hidden, false);
});

/* ---------- activity tab ---------- */

test('activity: refresh reloads the page', async () => {
  const { win, navs, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity');
  click(win, win.document.querySelector('[data-admin-refresh]'));
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(navs.length, 1);
});

/* ---------- scrape now ---------- */

const SCRAPE_URL = '/admin/sites/heise/scrape';

function scrapeBtn(win: any): any {
  return win.document.querySelector('button[data-scrape-now]');
}

test('scrape now: click POSTs the feed launch URL and reports started in the status slot', async () => {
  const { win, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    fetch: async () => fakeRes(200, { json: { ok: true, status: 'started' } }),
  });
  click(win, scrapeBtn(win));
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SCRAPE_URL);
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[0].init?.headers?.['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init!.body!), {});
  const status = win.document.querySelector('.admin-status')!;
  assert.equal(
    status.textContent,
    'Scrape started for heise — it runs in the background; use Refresh to follow progress.',
  );
  assert.equal(scrapeBtn(win).getAttribute('aria-disabled'), null);
});

test('scrape now: already-running answer is reported, not treated as an error', async () => {
  const { win } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    fetch: async () => fakeRes(200, { json: { ok: true, status: 'already-running' } }),
  });
  click(win, scrapeBtn(win));
  await tick();
  const status = win.document.querySelector('.admin-status')!;
  assert.equal(status.textContent, 'A scrape of heise is already running.');
  assert.equal(win.document.querySelector('.admin-alert')!.hidden, true);
});

test('scrape now: error answer fills the alert slot', async () => {
  const { win } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    fetch: async () => fakeRes(404, { json: { error: 'no such site: heise' } }),
  });
  click(win, scrapeBtn(win));
  await tick();
  const alert = win.document.querySelector('.admin-alert')!;
  assert.equal(alert.textContent, 'no such site: heise');
  assert.equal(alert.hidden, false);
  assert.equal(win.document.querySelector('.admin-status')!.textContent, '');
  assert.equal(scrapeBtn(win).getAttribute('aria-disabled'), null);
});

test('scrape now: 401 HTML swaps in the login page', async () => {
  const loginHtml = `<!doctype html><html><head><title>Sign in — rssify admin</title></head>
<body class="admin-shell admin-login-page"><main class="admin-main admin-login"><h1>rssify admin</h1>
<p class="admin-alert" role="alert">Incorrect password.</p></main></body></html>`;
  const { win } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    fetch: async () => fakeRes(401, { html: loginHtml }),
  });
  const before = scrapeBtn(win);
  click(win, before);
  await tick();
  // The document was swapped: the old button is gone, the login alert shows.
  assert.equal(before.isConnected, false);
  const alert = win.document.querySelector('.admin-alert')!;
  assert.equal(alert.textContent, 'Incorrect password.');
  assert.equal(alert.hidden, false);
});

test('scrape now: in flight the button is aria-disabled and a second click sends nothing', async () => {
  let resolveFetch!: (r: unknown) => void;
  const { win, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    fetch: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  });
  const btn = scrapeBtn(win);
  click(win, btn);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(btn.getAttribute('aria-disabled'), 'true');
  // Second click while the launch request is in flight: guarded, no POST.
  click(win, btn);
  await tick(1);
  assert.equal(calls.length, 1);
  resolveFetch(fakeRes(200, { json: { ok: true, status: 'started' } }));
  await tick();
  assert.equal(btn.getAttribute('aria-disabled'), null);
  assert.match(win.document.querySelector('.admin-status')!.textContent ?? '', /Scrape started/);
});

test('scrape now: network error re-enables the button and fills the alert', async () => {
  const { win } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    fetch: async () => {
      throw new Error('boom');
    },
  });
  const btn = scrapeBtn(win);
  click(win, btn);
  await tick();
  assert.equal(btn.getAttribute('aria-disabled'), null);
  const alert = win.document.querySelector('.admin-alert')!;
  assert.match(alert.textContent ?? '', /Network error: boom/);
  assert.equal(win.document.querySelector('.admin-status')!.textContent, '');
});

test('scrape now: dashboard rows POST their own feed URL', async () => {
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/');
  const btns = win.document.querySelectorAll('button[data-scrape-now]');
  assert.equal(btns.length, 2);
  click(win, btns[1]); // the cnbc row
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/admin/sites/cnbc/scrape');
  assert.equal(calls[0].init?.method, 'POST');
});

/* ---------- delete article (confirmation dialog) ---------- */

// The Activity fixture's article rows carry 40-hex hashes (as the server
// renders them); the dialog shim below stands in for the native <dialog>
// APIs jsdom 29 does not implement.
const DELETE_HASH_A = 'a'.repeat(40);
const DELETE_HASH_B = 'b'.repeat(40);

/**
 * jsdom 29 has no <dialog> support (showModal/close are missing). Install
 * the minimal slice of the native contract admin.js's delete flow depends
 * on, BEFORE admin.js runs:
 *  - showModal() opens the dialog and focuses its [autofocus] control
 *  - close(value) sets returnValue and fires exactly one close event;
 *    close() with no value is the Esc-equivalent dismissal (sets nothing)
 *  - clicking a button inside form[method="dialog"] sets the dialog's
 *    returnValue to the button's value and closes it (the native default
 *    action — admin.js adds no click handlers to those buttons)
 */
function installDialogShim(doc: any): void {
  const win = doc.defaultView as any;
  const proto = win.HTMLDialogElement && win.HTMLDialogElement.prototype;
  if (!proto) return;
  if (!('showModal' in proto)) {
    proto.showModal = function (this: any): void {
      this.open = true;
      this.setAttribute('open', '');
      const autofocus = this.querySelector('[autofocus]');
      if (autofocus && typeof autofocus.focus === 'function') autofocus.focus();
    };
    proto.close = function (this: any, value?: string): void {
      if (!this.open) return;
      if (value !== undefined) this.returnValue = value;
      this.open = false;
      this.removeAttribute('open');
      this.dispatchEvent(new win.Event('close'));
    };
  }
  doc.addEventListener('click', (e: any) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest('form[method="dialog"] button[value]');
    if (!btn) return;
    const dlg = btn.closest('form')?.closest('dialog');
    if (!dlg || !dlg.open) return;
    dlg.returnValue = btn.value;
    dlg.close();
  });
}

function deleteBtns(win: any): any[] {
  return Array.from(win.document.querySelectorAll('button[data-delete-article]'));
}
function confirmDlg(win: any): any {
  return win.document.querySelector('dialog[data-confirm-article]');
}
function dlgButton(win: any, value: string): any {
  return confirmDlg(win).querySelector(`button[value="${value}"]`);
}

test('delete article: the row button opens the confirmation dialog and sends nothing', async () => {
  const { win, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
  });
  click(win, deleteBtns(win)[0]);
  const dlg = confirmDlg(win);
  assert.equal(dlg.open, true);
  assert.equal(calls.length, 0, 'opening the dialog sends nothing');
  // The dialog names the article and warns that it cannot be undone.
  const message = win.document.querySelector('.confirm-article-message');
  assert.match(message.textContent ?? '', /Story one/);
  assert.match(message.textContent ?? '', /cannot be undone/);
  // The safe action holds the initial focus (autofocus on Cancel).
  assert.equal(win.document.activeElement, dlgButton(win, 'cancel'));
});

test('delete article: Cancel closes the dialog and sends nothing', async () => {
  const { win, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
  });
  click(win, deleteBtns(win)[0]);
  click(win, dlgButton(win, 'cancel'));
  assert.equal(confirmDlg(win).open, false);
  assert.equal(calls.length, 0);
  // The dialog stays usable for another article.
  click(win, deleteBtns(win)[1]);
  assert.equal(confirmDlg(win).open, true);
});

test('delete article: Esc-style dismissal never sends — also after a confirmed delete', async () => {
  const { win, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
    fetch: async () => fakeRes(200, { json: { ok: true, deleted: { title: 'Story one' } } }),
  });
  const dlg = confirmDlg(win);
  // Dismissal without a choice (Esc): nothing sent.
  click(win, deleteBtns(win)[0]);
  dlg.close();
  assert.equal(calls.length, 0);
  // Confirm one delete...
  click(win, deleteBtns(win)[1]);
  click(win, dlgButton(win, 'delete'));
  await tick();
  assert.equal(calls.length, 1);
  // ...then dismiss the next opening without a choice: the previous
  // returnValue must not leak into it (admin.js resets it on close).
  click(win, deleteBtns(win)[0]);
  dlg.close();
  await tick();
  assert.equal(calls.length, 1);
});

test('delete article: confirming POSTs {confirm: hash} and removes the row', async () => {
  const { win, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
    fetch: async () =>
      fakeRes(200, {
        json: {
          ok: true,
          deleted: {
            site: 'heise',
            hash: DELETE_HASH_A,
            title: 'Story one',
            url: 'https://www.heise.de/story-one',
          },
        },
      }),
  });
  click(win, deleteBtns(win)[0]);
  click(win, dlgButton(win, 'delete'));
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `/admin/sites/heise/articles/${DELETE_HASH_A}/delete`);
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[0].init?.headers?.['Content-Type'], 'application/json');
  assert.deepEqual(sent(calls), { confirm: DELETE_HASH_A });
  // Success: the deleted row is gone, the OTHER row stays, the status
  // reports it, no alert.
  const remaining = deleteBtns(win);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].getAttribute('data-delete-hash'), DELETE_HASH_B);
  const status = win.document.querySelector('.admin-status')!;
  assert.equal(status.textContent, 'Deleted "Story one".');
  assert.equal(win.document.querySelector('.admin-alert')!.hidden, true);
});

test('delete article: an error answer fills the alert and keeps the row', async () => {
  const { win } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
    fetch: async () =>
      fakeRes(400, { json: { error: 'Deletion not confirmed: the body must carry {"confirm":"<article hash>"}' } }),
  });
  const btn = deleteBtns(win)[0];
  click(win, btn);
  click(win, dlgButton(win, 'delete'));
  await tick();
  const alert = win.document.querySelector('.admin-alert')!;
  assert.match(alert.textContent ?? '', /Deletion not confirmed/);
  assert.equal(alert.hidden, false);
  assert.equal(win.document.querySelector('.admin-status')!.textContent, '');
  assert.ok(btn.isConnected, 'the row stays for retry');
  assert.equal(btn.getAttribute('aria-disabled'), null);
});

test('delete article: 401 HTML swaps in the login page', async () => {
  const loginHtml = `<!doctype html><html><head><title>Sign in — rssify admin</title></head>
<body class="admin-shell admin-login-page"><main class="admin-main admin-login"><h1>rssify admin</h1>
<p class="admin-alert" role="alert">Incorrect password.</p></main></body></html>`;
  const { win } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
    fetch: async () => fakeRes(401, { html: loginHtml }),
  });
  const btn = deleteBtns(win)[0];
  click(win, btn);
  click(win, dlgButton(win, 'delete'));
  await tick();
  // The document was swapped: the old button is gone, the login alert shows.
  assert.equal(btn.isConnected, false);
  const alert = win.document.querySelector('.admin-alert')!;
  assert.equal(alert.textContent, 'Incorrect password.');
});

test('delete article: in flight the row button is aria-disabled and re-clicking opens nothing', async () => {
  let resolveFetch!: (r: unknown) => void;
  const { win, calls } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
    fetch: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  });
  const btn = deleteBtns(win)[0];
  const dlg = confirmDlg(win);
  click(win, btn);
  click(win, dlgButton(win, 'delete'));
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(btn.getAttribute('aria-disabled'), 'true');
  assert.equal(dlg.open, false);
  // Re-clicking the row button while the delete is in flight: guarded, no
  // second dialog, no second request.
  click(win, btn);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(dlg.open, false);
  resolveFetch(fakeRes(200, { json: { ok: true, deleted: { title: 'Story one' } } }));
  await tick();
  assert.equal(btn.getAttribute('aria-disabled'), null);
  assert.match(win.document.querySelector('.admin-status')!.textContent ?? '', /Deleted "Story one"/);
});

test('delete article: network error re-enables the button and fills the alert', async () => {
  const { win } = loadAdmin('site-activity.html', SITE_URL + '?tab=activity', {
    restore: installDialogShim,
    fetch: async () => {
      throw new Error('boom');
    },
  });
  const btn = deleteBtns(win)[0];
  click(win, btn);
  click(win, dlgButton(win, 'delete'));
  await tick();
  assert.equal(btn.getAttribute('aria-disabled'), null);
  const alert = win.document.querySelector('.admin-alert')!;
  assert.match(alert.textContent ?? '', /Network error: boom/);
  assert.equal(win.document.querySelector('.admin-status')!.textContent, '');
});

/* ---------- password change ---------- */

const SETTINGS_URL = 'http://localhost/admin/settings';
const PW_URL = 'http://localhost/admin/password';
function passwordForm(win: any): any {
  return win.document.querySelector('form[data-admin-password]');
}
function fillPasswords(win: any, current: string, next: string, confirm: string): any {
  const form = passwordForm(win);
  form.querySelector('[name="currentPassword"]').value = current;
  form.querySelector('[name="newPassword"]').value = next;
  form.querySelector('[name="confirmPassword"]').value = confirm;
  return form;
}

test('password change posts the flat credential body and announces without a reload', async () => {
  const { win, calls, navs } = loadAdmin('password-form.html', SETTINGS_URL, {
    fetch: async () => fakeRes(200, { json: { ok: true } }),
  });
  const form = fillPasswords(win, 'old-synth', 'new-synth', 'new-synth');
  submit(win, form);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, PW_URL);
  assert.equal(calls[0].init?.method, 'POST');
  // A flat credential body — never the settings {patch} shape.
  assert.deepEqual(sent(calls), {
    currentPassword: 'old-synth',
    newPassword: 'new-synth',
    confirmPassword: 'new-synth',
  });
  // Success: announced in the status slot, typed secrets cleared from the
  // DOM, no reload (the confirmation must survive).
  assert.equal(win.document.querySelector('.admin-status')!.textContent, 'Password changed.');
  assert.equal(form.querySelector('[name="newPassword"]').value, '');
  assert.equal(form.querySelector('[name="confirmPassword"]').value, '');
  assert.equal(navs.length, 0);
});

test('password change: 400 field errors fill the spans and the alert', async () => {
  const { win, calls } = loadAdmin('password-form.html', SETTINGS_URL, {
    fetch: async () =>
      fakeRes(400, {
        json: {
          error: 'Invalid password change',
          fields: { currentPassword: 'The current password is incorrect.' },
        },
      }),
  });
  const form = fillPasswords(win, 'wrong-synth', 'new-synth', 'new-synth');
  submit(win, form);
  await tick();
  assert.equal(calls.length, 1);
  const span = form.querySelector('.field-error[data-error-for="currentPassword"]')!;
  assert.equal(span.hidden, false);
  assert.equal(span.textContent, 'The current password is incorrect.');
  const alert = win.document.querySelector('.admin-alert')!;
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent ?? '', /Invalid password change/);
  // The typed values stay for correction; no reload.
  assert.equal(form.querySelector('[name="currentPassword"]').value, 'wrong-synth');
});

test('password change: an expired session swaps in the 401 login page', async () => {
  const { win } = loadAdmin('password-form.html', SETTINGS_URL, {
    fetch: async () => fakeRes(401, { html: '<!doctype html><html><body><h1>Sign in</h1></body></html>' }),
  });
  submit(win, fillPasswords(win, 'a-synth', 'b-synth', 'b-synth'));
  await tick();
  assert.equal(win.document.querySelector('h1')!.textContent, 'Sign in');
  assert.equal(win.document.querySelector('form'), null);
});

test('password change: a network error fills the alert, re-enables the button, keeps the form', async () => {
  const { win, navs } = loadAdmin('password-form.html', SETTINGS_URL, {
    fetch: async () => {
      throw new Error('boom');
    },
  });
  const form = fillPasswords(win, 'a-synth', 'b-synth', 'b-synth');
  submit(win, form);
  await tick();
  const btn = form.querySelector('button[type="submit"]')!;
  assert.equal(btn.getAttribute('aria-disabled'), null);
  const alert = win.document.querySelector('.admin-alert')!;
  assert.match(alert.textContent ?? '', /Network error: boom/);
  assert.equal(win.document.querySelector('.admin-status')!.textContent, '');
  assert.equal(form.querySelector('[name="newPassword"]').value, 'b-synth');
  assert.equal(navs.length, 0);
});

test('password change: in flight the button is aria-disabled and a second submit sends nothing', async () => {
  let resolveFetch!: (r: unknown) => void;
  const { win, calls } = loadAdmin('password-form.html', SETTINGS_URL, {
    fetch: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  });
  const form = fillPasswords(win, 'a-synth', 'b-synth', 'b-synth');
  submit(win, form);
  await tick(1);
  assert.equal(calls.length, 1);
  const btn = form.querySelector('button[type="submit"]')!;
  assert.equal(btn.getAttribute('aria-disabled'), 'true');
  // Second submit while the change is in flight: guarded, nothing posted.
  submit(win, form);
  await tick(1);
  assert.equal(calls.length, 1);
  resolveFetch(fakeRes(200, { json: { ok: true } }));
  await tick();
  assert.equal(btn.getAttribute('aria-disabled'), null);
  assert.equal(win.document.querySelector('.admin-status')!.textContent, 'Password changed.');
});

test('password change: a non-JSON failure keeps the form and reports the status', async () => {
  const { win, navs } = loadAdmin('password-form.html', SETTINGS_URL, {
    fetch: async () => fakeRes(500, { html: 'Internal Server Error' }),
  });
  const form = fillPasswords(win, 'a-synth', 'b-synth', 'b-synth');
  submit(win, form);
  await tick();
  assert.equal(form.isConnected, true);
  assert.equal(
    win.document.querySelector('.admin-alert')!.textContent,
    'Password change failed (HTTP 500).',
  );
  assert.equal(navs.length, 0);
});

test('sitemap picker omits unchanged sitemapSelected and submits changed selection', async () => {
  const fx = loadAdmin('site-config.html', 'http://localhost/admin/sites/heise?tab=config', {
    restore: (doc) => {
      const form = doc.querySelector('form[data-admin-form]');
      if (!form) return;
      const field = doc.createElement('div');
      field.className = 'admin-field';
      field.setAttribute('data-sitemap-sources', '');
      field.setAttribute('data-initial', JSON.stringify(['https://x.test/a.xml']));
      field.innerHTML =
        '<input type="hidden" name="sitemapSelected" data-json-list value=\'["https://x.test/a.xml"]\'>' +
        '<input type="checkbox" data-sitemap-source value="https://x.test/a.xml" checked>' +
        '<input type="checkbox" data-sitemap-source value="https://x.test/b.xml">';
      form.insertBefore(field, form.firstChild);
    },
  });
  const form = fx.dom.window.document.querySelector('form[data-admin-form]');
  assert.ok(form);
  submit(fx.win, form);
  await tick();
  assert.equal(sent(fx.calls).patch.sitemapSelected, undefined);
  assert.equal(sent(fx.calls).patch.sitemapSelectionChanges, undefined);

  const boxB = form.querySelector('input[data-sitemap-source][value="https://x.test/b.xml"]') as HTMLInputElement | null;
  assert.ok(boxB);
  boxB.checked = true;
  boxB.dispatchEvent(new fx.win.Event('change', { bubbles: true }));
  submit(fx.win, form);
  await tick();
  assert.equal(sent(fx.calls).patch.sitemapSelected, undefined);
  assert.deepEqual(sent(fx.calls).patch.sitemapSelectionChanges, [
    { url: 'https://x.test/b.xml', selected: true },
  ]);
});


/* ---------- add a feed ---------- */

const ADD_URL = 'https://example.test/news';

function addFeedFormEl(win: any): any {
  return win.document.querySelector('form[data-add-feed]');
}
function addSubmitBtn(win: any): any {
  return win.document.querySelector('button[data-add-submit]');
}
function addFieldErrorEl(win: any, name: string): any {
  return win.document.querySelector('.field-error[data-error-for="' + name + '"]');
}

test('add feed: submit POSTs {url, name, force} and reports the launch in the status slot', async () => {
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async (url) => {
      if (url === '/admin/add') return fakeRes(200, { json: { ok: true, status: 'started' } });
      return fakeRes(200, {
        json: { ok: true, job: { state: 'running', url: ADD_URL, log: [], result: null, error: null } },
      });
    },
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  form.querySelector('input[name="name"]').value = 'Example Site';
  submit(win, form);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/admin/add');
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[0].init?.headers?.['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init!.body!), { url: ADD_URL, name: 'Example Site', force: false });
  // The launch is reported, then the job's progress is polled.
  assert.match(
    win.document.querySelector('.admin-status')!.textContent ?? '',
    /Adding https:\/\/example\.test\/news/,
  );
  assert.equal(calls[1].url, '/admin/add/status?url=' + encodeURIComponent(ADD_URL));
  // The button stays aria-disabled while the job runs (double-submit guard).
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), 'true');
  win.close();
});

test('add feed: source choices reveal relevant instructions and Alerts registration never polls by URL', async () => {
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async () => fakeRes(200, {
      json: { ok: true, status: 'registered', result: { site: 'googlenews', section: 'test-topic' } },
    }),
  });
  const form = addFeedFormEl(win);
  const name = form.querySelector('#add-name');
  const force = form.querySelector('#add-force');
  const select = (type: string) => {
    const radio = form.querySelector(`input[value="${type}"]`);
    radio.checked = true;
    radio.dispatchEvent(new win.Event('change', { bubbles: true }));
  };
  assert.equal(name.required, false);
  assert.equal(force.disabled, false);
  select('youtube');
  assert.equal(name.required, true);
  assert.equal(force.disabled, true);
  assert.equal(form.querySelector('[data-add-help="youtube"]').hidden, false);
  assert.match(form.querySelector('[data-add-help="youtube"]').textContent, /@handle.*\/channel\/UC/);
  select('google-alerts');
  assert.equal(form.querySelector('[data-add-help="youtube"]').hidden, true);
  assert.match(form.querySelector('[data-add-help="google-alerts"]').textContent, /RSS feed/);
  assert.equal(form.querySelector('[data-add-name-label]').textContent, 'Topic name');
  const url = 'https://www.google.com/alerts/feeds/synthetic-account/synthetic-private-token';
  name.value = 'Test Topic';
  form.querySelector('#add-url').value = url;
  submit(win, form);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/admin/add');
  assert.deepEqual(JSON.parse(calls[0].init!.body!), { url, name: 'Test Topic', force: false, type: 'google-alerts' });
  const result = win.sessionStorage.getItem('rssify-admin-add-result');
  assert.match(result ?? '', /\/googlenews\/test-topic\.xml/);
  assert.ok(!result?.includes(url));
  win.close();
});

test('add feed: malformed success replies never poll or store the submitted URL', async () => {
  const malformed = {
    ok: true,
    status: 200,
    url: 'http://localhost/admin/',
    headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => { throw new SyntaxError('truncated JSON'); },
    text: async () => '',
  };
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async () => malformed,
  });
  const form = addFeedFormEl(win);
  const url = 'https://www.google.com/alerts/feeds/synthetic-account/synthetic-private-token';
  const alerts = form.querySelector('input[value="google-alerts"]');
  alerts.checked = true;
  alerts.dispatchEvent(new win.Event('change', { bubbles: true }));
  form.querySelector('#add-name').value = 'Test Topic';
  form.querySelector('#add-url').value = url;
  submit(win, form);
  await tick();
  assert.deepEqual(calls.map((c: Call) => c.url), ['/admin/add']);
  assert.equal(win.sessionStorage.getItem('rssify-admin-add-url'), null);
  assert.equal(win.sessionStorage.getItem('rssify-admin-add-result'), null);
  assert.match(win.document.querySelector('.admin-alert')!.textContent ?? '', /Could not confirm the Google Alerts registration/);
  win.close();
});

test('add feed: Alerts URL variants under Website never enter polling or session storage', async () => {
  for (const url of [
    'https://www.google.com./alerts/feeds/synthetic-account/synthetic-private-token',
    'https://www.google.com/%61lerts/feeds/synthetic-account/synthetic-private-token',
    'https://www.google.com/%61lerts/feeds/synthetic-account/synthetic-private-%',
    'https://www.google.com/alerts%2Ffeeds/synthetic-account/synthetic-private-token',
    'https://www.google.com/%61lerts%2Ffeeds/synthetic-account/synthetic-private-%',
    'https://www.google.com//alerts/feeds/synthetic-account/synthetic-private-token',
    'https://www.google.com/%2Falerts/feeds/synthetic-account/synthetic-private-token',
  ]) {
    const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
      fetch: async (requestUrl) => requestUrl === '/admin/add'
        ? fakeRes(200, { json: { ok: true, status: 'started' } })
        : fakeRes(200, { json: { ok: true, job: { state: 'running', log: [] } } }),
    });
    const form = addFeedFormEl(win);
    form.querySelector('input[name="url"]').value = url;
    form.querySelector('input[name="name"]').value = 'Alerts';
    submit(win, form);
    await tick();
    assert.deepEqual(calls.map((c: Call) => c.url), ['/admin/add']);
    assert.equal(win.sessionStorage.getItem('rssify-admin-add-url'), null);
    assert.equal(win.sessionStorage.getItem('rssify-admin-add-result'), null);
    win.close();
  }
});

test('add feed: a response-derived Alerts polling URL is rejected before display or storage', async () => {
  const privateUrl = 'https://www.google.com/alerts/feeds/synthetic-account/synthetic-private-token';
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async (url) => url === '/admin/add'
      ? fakeRes(200, { json: { ok: true, status: 'already-running', url: privateUrl } })
      : fakeRes(200, { json: { ok: true, job: { state: 'running', log: [] } } }),
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  form.querySelector('input[name="name"]').value = 'Example Site';
  submit(win, form);
  await tick();
  assert.deepEqual(calls.map((c: Call) => c.url), ['/admin/add']);
  assert.equal(win.sessionStorage.getItem('rssify-admin-add-url'), null);
  assert.ok(!(win.document.querySelector('.admin-status')!.textContent ?? '').includes(privateUrl));
  assert.ok(!(win.document.querySelector('.admin-alert')!.textContent ?? '').includes(privateUrl));
  win.close();
});

test('add feed: incomplete Alerts registration responses do not confirm or reload', async () => {
  for (const json of [
    { ok: true, status: 'registered', result: {} },
    { ok: true, status: 'registered', result: { site: 'googlenews', section: '../bad' } },
    { ok: true, status: 'registered', result: { site: 'googlenews', section: '-' } },
    { ok: true, status: 'registered', result: { site: 'googlenews', section: 'a--b' } },
    { ok: true, status: 'registered', result: { site: 'other', section: 'topic' } },
    { ok: false, status: 'registered', result: { site: 'googlenews', section: 'topic' } },
  ]) {
    const { win, calls, navs } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
      fetch: async () => fakeRes(200, { json }),
    });
    const form = addFeedFormEl(win);
    const alerts = form.querySelector('input[value="google-alerts"]');
    alerts.checked = true;
    alerts.dispatchEvent(new win.Event('change', { bubbles: true }));
    form.querySelector('#add-name').value = 'Test Topic';
    form.querySelector('#add-url').value = 'https://www.google.com/alerts/feeds/synthetic-account/synthetic-private-token';
    submit(win, form);
    await tick();
    assert.deepEqual(calls.map((c: Call) => c.url), ['/admin/add']);
    assert.equal(win.sessionStorage.getItem('rssify-admin-add-result'), null);
    assert.equal(navs.length, 0);
    assert.match(win.document.querySelector('.admin-alert')!.textContent ?? '', /Could not confirm/);
    win.close();
  }
});

test('add feed: the submitted type is snapshotted for the background-job decision', async () => {
  let release: (res: unknown) => void = () => {};
  const pending = new Promise((resolve) => { release = resolve; });
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async (url) => {
      if (url === '/admin/add') return pending;
      return fakeRes(200, { json: { ok: true, job: { state: 'running', log: [] } } });
    },
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  form.querySelector('input[name="name"]').value = 'Example Site';
  submit(win, form);
  await tick();
  const alerts = form.querySelector('input[value="google-alerts"]');
  alerts.checked = true;
  alerts.dispatchEvent(new win.Event('change', { bubbles: true }));
  release(fakeRes(200, { json: { ok: true, status: 'started' } }));
  await tick();
  assert.deepEqual(calls.map((c: Call) => c.url), [
    '/admin/add',
    '/admin/add/status?url=' + encodeURIComponent(ADD_URL),
  ]);
  win.close();
});

test('add feed: a JSON success without a recognized job status is not polled', async () => {
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async () => fakeRes(200, { json: { ok: true } }),
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  form.querySelector('input[name="name"]').value = 'Example Site';
  submit(win, form);
  await tick();
  assert.deepEqual(calls.map((c: Call) => c.url), ['/admin/add']);
  assert.equal(win.sessionStorage.getItem('rssify-admin-add-url'), null);
  assert.match(win.document.querySelector('.admin-alert')!.textContent ?? '', /Add failed/);
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), null);
  win.close();
});

test('add feed: progress lines from the job fill the status slot', async () => {
  const { win } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async (url) => {
      if (url === '/admin/add') return fakeRes(200, { json: { ok: true, status: 'started' } });
      return fakeRes(200, {
        json: {
          ok: true,
          job: {
            state: 'running',
            url: ADD_URL,
            log: [
              'robots: no robots.txt at https://example.test/robots.txt — proceeding',
              'add: fetching index page…',
            ],
            result: null,
            error: null,
          },
        },
      });
    },
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  submit(win, form);
  await tick();
  const status = win.document.querySelector('.admin-status')!;
  assert.match(status.textContent ?? '', /Adding https:\/\/example\.test\/news/);
  assert.match(status.textContent ?? '', /add: fetching index page…/);
  win.close();
});

test('add feed: already-running is reported and followed, not treated as an error', async () => {
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async (url) => {
      if (url === '/admin/add')
        return fakeRes(200, { json: { ok: true, status: 'already-running', url: ADD_URL } });
      return fakeRes(200, {
        json: { ok: true, job: { state: 'running', url: ADD_URL, log: [], result: null, error: null } },
      });
    },
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  submit(win, form);
  await tick();
  // The follow-up poll reports the running job's progress (the honest
  // state behind "already running"); it is never treated as an error.
  assert.match(
    win.document.querySelector('.admin-status')!.textContent ?? '',
    /Adding https:\/\/example\.test\/news/,
  );
  assert.equal(win.document.querySelector('.admin-alert')!.hidden, true);
  assert.equal(calls[1].url, '/admin/add/status?url=' + encodeURIComponent(ADD_URL));
  win.close();
});

test('add feed: a committed feed is carried across the reload via sessionStorage', async () => {
  const { win, navs } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async (url) => {
      if (url === '/admin/add') return fakeRes(200, { json: { ok: true, status: 'started' } });
      return fakeRes(200, {
        json: {
          ok: true,
          job: {
            state: 'done',
            url: ADD_URL,
            log: ['Registered site'],
            result: { site: 'example', section: 'news', newDomain: true },
            error: null,
          },
        },
      });
    },
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  submit(win, form);
  await tick();
  // The reload is what surfaces the new feed in the table; the message and
  // the poll key travel with it (the key is consumed on the terminal state).
  assert.equal(navs.length, 1);
  assert.equal(
    win.sessionStorage.getItem('rssify-admin-add-result'),
    'Registered feed "example" (section: news) — live at /example',
  );
  assert.equal(win.sessionStorage.getItem('rssify-admin-add-url'), null);
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), null);
  win.close();
});

test('add feed: a carried result message is shown on load and consumed', async () => {
  const { win } = loadAdmin(
    'dashboard.html',
    'http://localhost/admin/',
    {
      restore: (doc: any) => {
        doc.defaultView.sessionStorage.setItem('rssify-admin-add-result', 'Registered feed "example" (section: news) — live at /example');
      },
    },
  );
  // No submit needed: the message survived a previous page's success reload.
  assert.equal(
    win.document.querySelector('.admin-status')!.textContent,
    'Registered feed "example" (section: news) — live at /example',
  );
  assert.equal(win.sessionStorage.getItem('rssify-admin-add-result'), null);
  assert.equal(win.document.querySelector('.admin-alert')!.hidden, true);
  win.close();
});

test('add feed: a failed add fills the alert slot with the service failure report', async () => {
  const { win } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async (url) => {
      if (url === '/admin/add') return fakeRes(200, { json: { ok: true, status: 'started' } });
      return fakeRes(200, {
        json: {
          ok: true,
          job: {
            state: 'failed',
            url: ADD_URL,
            log: ['robots: … disallows'],
            result: null,
            error: 'refusing to add https://example.test/news: robots.txt disallows crawling this path',
          },
        },
      });
    },
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  submit(win, form);
  await tick();
  const alert = win.document.querySelector('.admin-alert')!;
  assert.match(alert.textContent ?? '', /Add failed: refusing to add https:\/\/example\.test\/news/);
  assert.equal(alert.hidden, false);
  assert.equal(win.document.querySelector('.admin-status')!.textContent, '');
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), null);
  win.close();
});

test('add feed: a 400 field answer fills the field span, aria-invalid and the alert', async () => {
  const { win } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: async () =>
      fakeRes(400, {
        json: {
          error: 'Invalid feed URL',
          fields: { url: 'Enter a full http(s) URL, e.g. https://example.com/news.' },
        },
      }),
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = 'ftp://example.test/news';
  submit(win, form);
  await tick();
  const span = addFieldErrorEl(win, 'url');
  assert.equal(span.hidden, false);
  assert.match(span.textContent ?? '', /http\(s\)/);
  assert.equal(form.querySelector('input[name="url"]').getAttribute('aria-invalid'), 'true');
  assert.match(win.document.querySelector('.admin-alert')!.textContent ?? '', /Invalid feed URL/);
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), null);
  // Editing the field clears its error state (validate-on-submit stays).
  const input = form.querySelector('input[name="url"]');
  input.value = 'https://example.test/news';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  assert.equal(span.hidden, true);
  assert.equal(input.getAttribute('aria-invalid'), null);
});

test('add feed: an empty URL is blocked client-side with a field error and focus', async () => {
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/');
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = '';
  submit(win, form);
  await tick();
  assert.equal(calls.length, 0, 'nothing may be POSTed for an empty URL');
  const span = addFieldErrorEl(win, 'url');
  assert.equal(span.hidden, false);
  assert.equal(win.document.activeElement, form.querySelector('input[name="url"]'));
  win.close();
});

test('add feed: while the launch is in flight the button is aria-disabled and a second submit sends nothing', async () => {
  let resolveFetch!: (r: unknown) => void;
  const { win, calls } = loadAdmin('dashboard.html', 'http://localhost/admin/', {
    fetch: () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  });
  const form = addFeedFormEl(win);
  form.querySelector('input[name="url"]').value = ADD_URL;
  submit(win, form);
  await tick(1);
  assert.equal(calls.length, 1);
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), 'true');
  // Second submit while the launch request is in flight: guarded, no POST.
  submit(win, form);
  await tick(1);
  assert.equal(calls.length, 1);
  resolveFetch(fakeRes(200, { json: { ok: true, status: 'started' } }));
  await tick();
  // The job now runs: polling continues and the button stays guarded.
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), 'true');
  win.close();
});

test('add feed: a page reload resumes polling a still-running job', async () => {
  const { win, calls } = loadAdmin(
    'dashboard.html',
    'http://localhost/admin/',
    {
      fetch: async () =>
        fakeRes(200, {
          json: {
            ok: true,
            job: { state: 'running', url: ADD_URL, log: ['add: fetching index page…'], result: null, error: null },
          },
        }),
      restore: (doc: any) => {
        doc.defaultView.sessionStorage.setItem('rssify-admin-add-url', ADD_URL);
      },
    },
  );
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/admin/add/status?url=' + encodeURIComponent(ADD_URL));
  assert.match(win.document.querySelector('.admin-status')!.textContent ?? '', /Adding https:\/\/example\.test\/news/);
  assert.equal(addSubmitBtn(win).getAttribute('aria-disabled'), 'true');
  win.close();
});

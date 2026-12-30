/**
 * Admin dashboard — server-rendered HTML (the project's existing stack:
 * Hono + template strings, same approach as the public pages in
 * src/server.ts). One shell for all pages; browser behavior lives in
 * public/admin/admin.js (owned by the asset lane — see the hook contract
 * in the status file), styling in public/admin/admin.css.
 *
 * Hook contract (what admin.js/admin.css rely on):
 * - page: <body class="admin-shell">, <nav class="admin-nav"> with
 *   a.admin-nav-current (aria-current=page in HTML), <main class="admin-main">,
 *   one .admin-status[role=status] + one .admin-alert[role=alert] slot
 * - forms: form[data-admin-form][action] — admin.js serializes named
 *   fields (dotted names nest; checkboxes → bool; numbers → number),
 *   POSTs {patch} JSON, reloads on success, fills .admin-alert +
 *   .field-error spans on 400
 * - lists: .chip-list[data-field] with a hidden <input name=field> holding
 *   a JSON array; .reorder-list[data-field] with a hidden JSON input and
 *   li rows carrying button[data-reorder=up|down]. BOTH editors carry an
 *   immutable data-initial (JSON array as rendered) — the client includes a
 *   list in the save patch ONLY when its current value differs from
 *   data-initial (user edited it); an untouched inherited list must be
 *   omitted from the patch so a plain save never creates an override.
 *   data-initial is EXCLUSIVE to list editors (chip-list, reorder-list, and
 *   the sitemap source picker): the pinned admin.js expects a list container
 *   with a hidden input, so scalar/checkbox/radio controls must NOT carry
 *   it. Per-feed forms filter CLIENT-side (a list is sent only when it
 *   differs from data-initial; scalar/checkbox fields are compared against
 *   their rendered values); GLOBAL settings send every field; the SERVER
 *   skips values equal to the current setting, so unchanged scalars never
 *   become overrides.
 * - per-field reset: button[data-reset-field] (POSTs {patch:{field:null}}),
 *   in label-without-`for` fields (lists, link-following radiogroup) it is a
 *   SIBLING of the <label>, never inside it (such a label activates its
 *   first labelable descendant, so a nested reset button would fire when
 *   the heading text is clicked);
 *   rendered for every per-feed field that currently holds an explicit
 *   site-level value (lists included: an explicit [] IS an override)
 * - logout: button[data-admin-logout]
 * - password change: form[data-admin-form][data-admin-password] (file mode
 *   only; process-managed passwords render an explanatory note instead) — its
 *   OWN form (never part of the settings {patch} form), posting a flat
 *   {currentPassword, newPassword, confirmPassword} body to its action
 *   (/admin/password). Success clears the fields and announces in the
 *   status slot (no reload); 400 fills .field-error spans + the alert; a
 *   401-HTML answer swaps in the login page; the submit button is
 *   aria-disabled while the request is in flight (double-submit guard).
 * - scrape launch: button[data-scrape-now] with data-scrape-url (the
 *   percent-encoded POST target) and data-scrape-site (the key used in the
 *   status message); admin.js POSTs it, reports started / already-running /
 *   error in the status/alert slots, and marks the button aria-disabled
 *   (activation guarded in JS, focus kept) while the launch request is in
 *   flight. Rendered per feed row (dashboard) and on the Activity tab.
 * - delete article: button[data-delete-article] per article row with
 *   data-delete-url (the percent-encoded POST target), data-delete-hash and
 *   data-delete-title (the identity the dialog shows); admin.js opens the
 *   Activity page's single dialog[data-confirm-article] — a native <dialog>
 *   with a <form method="dialog"> Cancel (autofocus) / Delete answer — and
 *   only on the Delete answer POSTs {confirm: <hash>} to data-delete-url.
 *   Success removes the row and fills the status slot, errors the alert
 *   slot, a 401-HTML answer swaps in the login page; the row button is
 *   aria-disabled (focus kept) while its delete request is in flight. The
 *   server treats a missing or mismatched confirm field as a cancel (400,
 *   nothing deleted), so the dialog answer is backed by the request itself.
 * - add feed: form[data-add-feed][action] on the dashboard (named url,
 *   name, force fields; submit button[data-add-submit]). admin.js POSTs
 *   {url, name, force, type?} JSON, then polls GET /admin/add/status?url=… while
 *   the job runs (the shared `rssify add` service runs in the background);
 *   progress fills the status slot, the registered feed is carried across
 *   a reload via sessionStorage, a failure fills the alert slot. The
 *   submit button is aria-disabled (activation guarded in JS) while the
 *   launch request is in flight or the job runs; the server's job registry
 *   allows only one active add and is the real guard.
 * - tables: .admin-table-wrap (scroll container, tabindex=0, role=region)
 *   + .admin-table; badges: .inherit-badge, .effect-chip, .key-state
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { countItems, listSites, recentItems, runsForSite, type Db } from '../db.ts';
import { ENGINE_NAMES } from '../engines.ts';
import { LOG_FILE } from '../logger.ts';
import { siteItemHref } from '../server.ts';
import { GOOGLE_ALERTS_SITE, GOOGLE_ALERTS_TITLE } from '../googleAlerts.ts';
import { ADMIN_PASSWORD_MANAGED_MESSAGE, type AppConfig } from '../config.ts';
import type { GlobalSettings, LlmEndpointView } from './globalSettings.ts';
import type { SiteSetting, SiteSettings } from './siteSettings.ts';

const esc = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const fmtTime = (ts: number | null): string =>
  ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—';

function head(title: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — rssify admin</title>
<link rel="stylesheet" href="/public/admin/admin.css">
</head>`;
}

function statusSlots(): string {
  return `
<p class="admin-status" role="status"></p>
<p class="admin-alert" role="alert" hidden></p>`;
}

export function loginPage(error?: string, hint?: string): string {
  const banner = error
    ? `<p class="admin-alert" role="alert">${esc(error)}</p>`
    : '';
  const hintHtml = hint ? `<p class="muted">${hint}</p>` : '';
  return `${head('Sign in')}
<body class="admin-shell admin-login-page">
<main class="admin-main admin-login">
<h1>rssify admin</h1>
${banner}
${hintHtml}
<form class="admin-form" method="post" action="/admin/login" data-admin-form>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<p class="field-error" data-error-for="password" hidden></p>
<button type="submit">Sign in</button>
</form>
${statusSlots()}
</main>
<script src="/public/admin/admin.js" defer></script>
</body>
</html>`;
}

function shell(opts: { title: string; h1: string; current: string; content: string }): string {
  const nav = (id: string, label: string, href: string) =>
    `<a href="${href}"${id === opts.current ? ' class="admin-nav-current" aria-current="page"' : ''}>${esc(label)}</a>`;
  return `${head(opts.title)}
<body class="admin-shell">
<nav class="admin-nav">
<span class="admin-nav-brand"><a href="/admin/"${opts.current === 'dashboard' ? ' aria-current="page"' : ''}>rssify</a></span>
${nav('dashboard', 'Feeds', '/admin/')}
${nav('settings', 'Settings', '/admin/settings')}
<span class="admin-nav-right">
<button type="button" data-admin-logout>Log out</button>
</span>
</nav>
<main class="admin-main">
<h1>${esc(opts.h1)}</h1>
${opts.content}
${statusSlots()}
</main>
<script src="/public/admin/admin.js" defer></script>
</body>
</html>`;
}

function tableWrap(ariaLabel: string, table: string): string {
  return `<div class="admin-table-wrap" tabindex="0" role="region" aria-label="${esc(ariaLabel)}">
<table class="admin-table">
${table}
</table>
</div>`;
}

function inheritBadge(source: 'site' | 'default'): string {
  return source === 'default' ? '<span class="inherit-badge">inherited</span>' : '';
}

function resetButton(field: string): string {
  return `<button type="button" class="reset-btn" data-reset-field="${esc(field)}" aria-label="Reset ${esc(field)} to global default">reset</button>`;
}

function fieldHeading(label: string, badge: string, reset: string): string {
  return `<label>${esc(label)} ${badge}</label>${reset}`;
}

function effectChip(text: string): string {
  return `<span class="effect-chip">${esc(text)}</span>`;
}

function chipList(
  field: string,
  label: string,
  items: string[],
  note?: string,
  opts: { inherited?: boolean; reset?: boolean; preserveUntouched?: boolean } = {},
): string {
  const chips = items
    .map(
      (c) =>
        `<li class="chip">${esc(c)}<button type="button" class="chip-remove" data-chip-remove aria-label="Remove ${esc(c)}">&times;</button></li>`,
    )
    .join('');
  const hint = note ? `<p class="muted">${esc(note)}</p>` : '';
  // Inherited editors stay ENABLED (editing one is how an override is
  // created); reset appears only for explicit site-level values. The
  // editor is never disabled in either state.
  const badge = opts.inherited ? inheritBadge('default') : '';
  const reset = opts.reset ? resetButton(field) : '';
  return `<div class="admin-field${opts.inherited ? ' is-inherited' : ''}">
${fieldHeading(label, badge, reset)}
<div class="chip-list" data-field="${esc(field)}" data-initial='${esc(JSON.stringify(items))}'${opts.preserveUntouched ? ' data-preserve-untouched' : ''}>
<input type="hidden" name="${esc(field)}" value='${esc(JSON.stringify(items))}'>
<ul class="chip-list-items">${chips}</ul>
<span class="chip-add-row">
<input type="text" class="chip-input" placeholder="add ${esc(label.toLowerCase())}" aria-label="Add to ${esc(label)}">
<button type="button" class="chip-add" data-chip-add aria-label="Add to ${esc(label)}">add</button>
</span>
</div>
${hint}
</div>`;
}

function reorderList(
  field: string,
  label: string,
  items: string[],
  note?: string,
  opts: { inherited?: boolean; reset?: boolean; preserveUntouched?: boolean } = {},
): string {
  const badge = opts.inherited ? inheritBadge('default') : '';
  const reset = opts.reset ? resetButton(field) : '';
  const rows = items
    .map(
      (name, i) =>
        `<li class="reorder-item" data-name="${esc(name)}">
<span class="reorder-name">${esc(name)}</span>
<span class="reorder-btns">
<button type="button" data-reorder="up" aria-label="Move ${esc(name)} up"${i === 0 ? ' disabled' : ''}>↑</button>
<button type="button" data-reorder="down" aria-label="Move ${esc(name)} down"${i === items.length - 1 ? ' disabled' : ''}>↓</button>
</span>
</li>`,
    )
    .join('');
  const hint = note ? `<p class="muted">${esc(note)}</p>` : '';
  return `<div class="admin-field${opts.inherited ? ' is-inherited' : ''}">
${fieldHeading(label, badge, reset)}
<ul class="reorder-list" data-field="${esc(field)}" data-initial='${esc(JSON.stringify(items))}'${opts.preserveUntouched ? ' data-preserve-untouched' : ''}>
<input type="hidden" name="${esc(field)}" value='${esc(JSON.stringify(items))}'>
${rows}
</ul>
${hint}
</div>`;
}

function textField(
  opts: {
    id: string;
    name: string;
    label: string;
    value: string;
    min?: number;
    max?: number;
    step?: string;
    type?: string;
    placeholder?: string;
    list?: string;
    inherited?: boolean;
    reset?: boolean;
    preserveUntouched?: boolean;
    /** Patch key the reset button clears, when it differs from `name`. */
    resetField?: string;
    /** Plain-language “what it controls” help line rendered under the input. */
    help?: string;
  },
): string {
  const badge = opts.inherited ? inheritBadge('default') : '';
  const reset = opts.reset ? resetButton(opts.resetField ?? opts.name) : '';
  const help = opts.help ? `<p class="field-help" id="${opts.id}-help">${esc(opts.help)}</p>` : '';
  const describedBy = opts.help ? ` aria-describedby="${opts.id}-help"` : '';
  const attrs = [
    opts.min !== undefined ? `min="${opts.min}"` : '',
    opts.max !== undefined ? `max="${opts.max}"` : '',
    opts.step ? `step="${opts.step}"` : '',
    opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : '',
    opts.list ? `list="${opts.list}"` : '',
    opts.preserveUntouched ? 'data-preserve-untouched' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `<div class="admin-field${opts.inherited ? ' is-inherited' : ''}">
<label for="${opts.id}">${esc(opts.label)} ${badge}${reset}</label>
<input id="${opts.id}" name="${opts.name}" type="${opts.type ?? 'text'}" value="${esc(opts.value)}"${describedBy} ${attrs}>
${help}
<p class="field-error" data-error-for="${opts.name}" hidden></p>
</div>`;
}

function checkField(opts: { id: string; name: string; label: string; checked: boolean; inherited?: boolean; reset?: boolean; help?: string }): string {
  const badge = opts.inherited ? inheritBadge('default') : '';
  const reset = opts.reset ? resetButton(opts.name) : '';
  const help = opts.help ? `<p class="field-help" id="${opts.id}-help">${esc(opts.help)}</p>` : '';
  const describedBy = opts.help ? ` aria-describedby="${opts.id}-help"` : '';
  return `<div class="admin-field admin-field-check${opts.inherited ? ' is-inherited' : ''}">
<label for="${opts.id}">${esc(opts.label)} ${badge}${reset}</label>
<input id="${opts.id}" name="${opts.name}" type="checkbox"${opts.checked ? ' checked' : ''}${describedBy}>
${help}
<p class="field-error" data-error-for="${opts.name}" hidden></p>
</div>`;
}

function selectField(opts: { id: string; name: string; label: string; value: string; options: string[]; help?: string; inherited?: boolean; preserveUntouched?: boolean; placeholder?: string }): string {
  const options = [
    ...(opts.placeholder && !opts.options.includes(opts.value)
      ? [`<option value="" selected>${esc(opts.placeholder)}</option>`]
      : []),
    ...opts.options.map((o) => `<option value="${esc(o)}"${o === opts.value ? ' selected' : ''}>${esc(o)}</option>`),
  ].join('');
  const help = opts.help ? `<p class="field-help" id="${opts.id}-help">${esc(opts.help)}</p>` : '';
  const describedBy = opts.help ? ` aria-describedby="${opts.id}-help"` : '';
  return `<div class="admin-field${opts.inherited ? ' is-inherited' : ''}">
<label for="${opts.id}">${esc(opts.label)}</label>
<select id="${opts.id}" name="${opts.name}"${describedBy}${opts.preserveUntouched ? ' data-preserve-untouched' : ''}>${options}</select>
${help}
<p class="field-error" data-error-for="${opts.name}" hidden></p>
</div>`;
}

function group(title: string, chip: string, fields: string): string {
  return `<fieldset class="admin-group">
<legend>${esc(title)} ${effectChip(chip)}</legend>
${fields}
</fieldset>`;
}

/**
 * The registration form (dashboard): launches the shared `rssify add`
 * service in the background. The robots override is an explicit, unchecked
 * checkbox — the add-time robots.txt gate runs either way (see §20b of
 * FUNCTIONS.md); checking it only proceeds past a denial, add-time only.
 * Google Alerts registers a topic directly; its URL must not be polled.
 * This is not a data-admin-form settings form; admin.js owns submission.
 */
function addFeedForm(): string {
  return `<form class="admin-form add-feed-form" method="post" action="/admin/add" data-add-feed>
<fieldset class="admin-group">
<legend>Add a feed</legend>
<fieldset class="feed-type-options">
<legend>Feed type</legend>
<label><input type="radio" name="type" value="website" checked> Website</label>
<label><input type="radio" name="type" value="youtube"> YouTube channel</label>
<label><input type="radio" name="type" value="google-alerts"> Google Alerts</label>
</fieldset>
<div class="admin-field">
<label for="add-url"><span data-add-url-label>Site or section URL</span> <span aria-hidden="true">*</span></label>
<p class="field-help" id="add-url-help">
<span data-add-help="website">Enter a listing page, such as https://example.com/news. Discovery and a dry run run in the background.</span>
<span data-add-help="youtube" hidden>Use https://www.youtube.com/@handle or https://www.youtube.com/channel/UC…. Individual videos, playlists and raw Atom URLs are not channel inputs.</span>
<span data-add-help="google-alerts" hidden>In Google Alerts, create or edit an alert, open Show options, and choose RSS feed under Deliver to. Save the alert and copy the URL of its RSS icon (https://www.google.com/alerts/feeds/…). Keep that URL private.</span>
</p>
<input id="add-url" name="url" type="url" required autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" aria-describedby="add-url-help">
<p class="field-error" id="add-url-error" data-error-for="url" hidden></p>
</div>
<div class="admin-field">
<label for="add-name"><span data-add-name-label>Feed name</span> <span data-add-name-required aria-hidden="true" hidden>*</span></label>
<p class="field-help" id="add-name-help" data-add-help="website">Required for a new site. A section added to an existing site keeps that site's name.</p>
<input id="add-name" name="name" type="text" autocomplete="off" aria-describedby="add-name-help">
<p class="field-error" id="add-name-error" data-error-for="name" hidden></p>
</div>
<div data-add-help="website">
<div class="admin-field admin-field-check">
<label for="add-force">Override a robots.txt denial</label>
<input id="add-force" name="force" type="checkbox" aria-describedby="add-force-help">
<p class="field-help" id="add-force-help">Unchecked (default): a robots.txt that disallows the URL refuses the add. Checking it proceeds anyway — the override is add-time only, never stored, and runtime fetching never consults robots.txt.</p>
</div>
</div>
<button type="submit" class="save-btn" data-add-submit>Add feed</button>
</fieldset>
</form>`;
}

export function dashboardPage(db: Db, config: AppConfig): string {
  const sites = listSites(db);
  const rows = sites
    .map((s) => {
      const effSchedule = s.schedule || config.defaults.schedule;
      const inherited = !s.schedule;
      const count = countItems(db, s.site);
      const status = s.last_scrape_status ?? 'never';
      // One line per site: status + a run summary (e.g. "partial: 4 out of
      // 5 successfully retrieved or parsed"). Individual article URLs and
      // parse errors stay out of the overview — they belong to the site's
      // Activity tab.
      const lastRun = runsForSite(db, s.site, 1)[0];
      const summary =
        lastRun && (lastRun.attempts ?? 0) > 0
          ? `${(lastRun.succeeded ?? 0)} out of ${lastRun.attempts} successfully retrieved or parsed`
          : '';
      return `<tr>
<th scope="row"><a href="/admin/sites/${encodeURIComponent(s.site)}">${esc(s.site === GOOGLE_ALERTS_SITE ? GOOGLE_ALERTS_TITLE : (s.title || s.site))}</a>
<span class="muted">${esc(s.site)}</span></th>
<td>${esc(effSchedule)}${inheritBadge(inherited ? 'default' : 'site')}</td>
<td>${esc(status)}${summary ? `<span class="muted">: ${esc(summary)}</span>` : ''}<span class="muted"> · ${esc(fmtTime(s.last_scrape_at))}</span></td>
<td>${count}</td>
<td class="row-actions"><a href="/${encodeURIComponent(s.site)}" target="_blank" rel="noopener">feed</a>
<a href="/feed/${encodeURIComponent(s.site)}/articles" target="_blank" rel="noopener">articles</a>
<a href="/admin/sites/${encodeURIComponent(s.site)}">manage</a>
<button type="button" class="scrape-now-btn" data-scrape-now data-scrape-url="/admin/sites/${encodeURIComponent(s.site)}/scrape" data-scrape-site="${esc(s.site)}" aria-label="Scrape now: ${esc(s.site)}">Scrape now</button></td>
</tr>`;
    })
    .join('\n');
  const content = `
${addFeedForm()}
${tableWrap(
    'Feeds',
    `<thead><tr><th scope="col">Feed</th><th scope="col">Schedule</th><th scope="col">Last scrape</th><th scope="col">Items</th><th scope="col">Links</th></tr></thead>
<tbody>
${rows || '<tr><td colspan="5" class="muted">No feeds yet.</td></tr>'}
</tbody>`,
  )}`;
  return shell({ title: 'Feeds', h1: 'Feeds', current: 'dashboard', content });
}

export function settingsPage(view: GlobalSettings, passwordSet: boolean, passwordManaged: boolean): string {
  const groups = [
    group(
      'Schedule & storage',
      'applies after server restart',
      [
        textField({ id: 'g-schedule', name: 'schedule', label: 'Default schedule (cron)', value: view.schedule, placeholder: '0 */6 * * *', help: 'Default cron schedule for new sites (every six hours, on the hour by default). Changing it does not rewrite existing site schedules.' }),
        textField({ id: 'g-jitter', name: 'scheduleJitterSeconds', label: 'Random delay', type: 'number', value: String(view.scheduleJitterSeconds), min: 0, help: 'Random delay of up to this many seconds (default 1800) after each scheduled cron time, independently per site. Set to 0 to disable it.' }),
        `<div class="infobox" role="note">
<p><strong>Item limits &amp; content retention</strong></p>
<p><strong>Website item limit</strong> — articles shown per feed on the HTML homepage and the default page size for a feed's article history. The website caps page size at 1,000.</p>
<p><strong>Feed item limit</strong> — articles included per RSS feed. Neither this nor the website limit caps how many articles are stored.</p>
<p><strong>Keep article content forever</strong> — declared but unused: setting it to false does not enable automatic cleanup.</p>
</div>`,
        textField({ id: 'g-wlimit', name: 'websiteItemLimit', label: 'Website item limit', type: 'number', value: String(view.websiteItemLimit), min: 1, max: 1000 }),
        textField({ id: 'g-flimit', name: 'feedItemLimit', label: 'Feed item limit', type: 'number', value: String(view.feedItemLimit), min: 1 }),
        checkField({ id: 'g-keep', name: 'keepContentForever', label: 'Keep article content forever', checked: view.keepContentForever }),
      ].join('\n'),
    ),
    group(
      'Scraping',
      'applies after server restart',
      [
        selectField({ id: 'g-engine', name: 'engine', label: 'Fallback engine (legacy single-engine)', value: view.engine, options: [...ENGINE_NAMES], preserveUntouched: true, placeholder: view.engineInvalid ? 'Stored value is invalid — select an engine' : undefined, help: 'Default discovery engine, and the article engine when the cascade is disabled.' }),
        view.enginePriorityInvalid
          ? chipList(
              'enginePriority',
              'Fetch cascade order (first tries first)',
              [],
              'Stored engine priority is invalid — add engines in order to replace it; leaving this empty preserves the current setting.',
              { preserveUntouched: true },
            )
          : reorderList(
              'enginePriority',
              'Fetch cascade order (first tries first)',
              view.enginePriority,
              view.enginePriority.length === 0
                ? view.engineInvalid
                  ? 'Empty — runtime also requires a valid fallback engine.'
                  : `Empty — runtime falls back to the single-engine setting '${view.engine}'.`
                : 'Unconfigured engines are skipped automatically.',
              { preserveUntouched: true },
            ),
        textField({ id: 'g-conc', name: 'scrapeConcurrency', label: 'Scrape concurrency', type: 'number', value: String(view.scrapeConcurrency), min: 1, help: 'Number of article-fetch tasks processed in parallel within a scrape.' }),
        // FLAT names: GlobalSettingsPatch accepts scrapeDelayLowerSec / scrapeDelayUpperSec
        // (unlike the per-feed patch, where scrapeDelay is a nested object). Dotted names
        // here would be silently dropped on save.
        textField({ id: 'g-delaylo', name: 'scrapeDelayLowerSec', label: 'Scrape delay lower (s)', type: 'number', value: String(view.scrapeDelayLowerSec), min: 0, step: 'any', help: 'Lower bound of the random delay between requests to a site.' }),
        textField({ id: 'g-delayhi', name: 'scrapeDelayUpperSec', label: 'Scrape delay upper (s)', type: 'number', value: String(view.scrapeDelayUpperSec), min: 0, step: 'any', help: 'Upper bound of that delay. Set both bounds to 0 to disable it.' }),
        textField({ id: 'g-wait', name: 'waitMs', label: 'Page wait (ms)', type: 'number', value: String(view.waitMs), min: 0, help: 'Extra render wait before capturing HTML, for pages that load article content after the initial page load.' }),
        textField({ id: 'g-dmax', name: 'discoverMax', label: 'Max links per discovery pass', type: 'number', value: String(view.discoverMax), min: 1, help: 'Maximum candidate articles collected in one discovery run; not a storage or display limit.' }),
        checkField({ id: 'g-follow', name: 'follow', label: 'Follow on-page links', checked: view.follow, help: 'Follow listing-page pagination during discovery.' }),
        textField({ id: 'g-fdepth', name: 'followDepth', label: 'Follow depth', type: 'number', value: String(view.followDepth), min: 0, max: 8, help: 'Number of additional listing pages to follow beyond the first page when using a fixed depth.' }),
        checkField({ id: 'g-f404', name: 'followUntil404', label: 'Follow until 404', checked: view.followUntil404, help: 'Follow listing pagination until a page returns HTTP 404 instead of using a fixed depth.' }),
        checkField({ id: 'g-img', name: 'ignoreImages', label: 'Ignore images (text-only feeds)', checked: view.ignoreImages, help: 'Set to true to strip images from served article content.' }),
        checkField({ id: 'g-raw', name: 'storeRaw', label: 'Store raw HTML', checked: view.storeRaw, help: 'Save raw fetched HTML alongside cleaned content where available, so articles can be reprocessed locally.' }),
      ].join('\n'),
    ),
    group(
      'Sitemaps',
      'applies after server restart',
      [
        chipList(
          'sitemapLanguages',
          'Preferred sitemap languages',
          view.sitemapLanguages,
          'At least one language is required (defaults to en, de when unset). Languages preselected for newly discovered sitemap sources at add time. Changing this affects future recommendations only — saved per-feed selections are never rewritten.',
        ),
      ].join('\n'),
    ),
    group(
      'URL rules & markers',
      'applies after server restart',
      [
        chipList('urlBlacklist', 'URL blacklist (skip before fetch)', view.urlBlacklist, 'Skip article URLs matching a hostname (incl. subdomains), optionally narrowed by a path prefix. Set to [] to clear the global list.'),
        chipList('skipUrlPatterns', 'Skip URL patterns', view.skipUrlPatterns, 'Skip non-article URLs using * wildcards against the hostname and path, e.g. example.com/quote/*.'),
        chipList('boilerplateMarkers', 'Boilerplate markers (global)', view.boilerplateMarkers, 'Remove matching short blocks during cleaning (cookie notices, app promos, copyright footers). A list replaces the built-in; [] disables phrase-based trimming.'),
      ].join('\n'),
    ),
    group(
      'Server',
      'applies after server restart',
      [textField({ id: 'g-public', name: 'publicUrl', label: 'Public base URL (feed self-links)', value: view.publicUrl, placeholder: 'https://rss.example.com', help: 'Public base URL for feed self-links, e.g. behind a reverse proxy. If unset, RSSify uses the incoming request host.' })].join('\n'),
    ),
    group(
      'Camoufox browser',
      'applies after server restart',
      [
        textField({ id: 'g-cb', name: 'camofoxBaseUrl', label: 'Base URL', value: view.camofox.baseUrl, preserveUntouched: true, help: 'Camofox server URL reachable from RSSify. Leave empty to disable Camofox.' }),
        textField({ id: 'g-cu', name: 'camofoxUserId', label: 'User ID', value: view.camofox.userId, help: 'User identifier RSSify sends to Camofox.' }),
        textField({ id: 'g-ct', name: 'camofoxRequestTimeoutMs', label: 'Timeout (ms)', type: 'number', value: String(view.camofox.requestTimeoutMs), min: 1 }),
        `<div class="admin-field">
<label for="g-ck">Access key <span class="key-state">${view.camofox.accessKeySet ? 'set (in .env)' : 'not set'}</span></label>
<input id="g-ck" name="camofoxAccessKey" type="password" value="" autocomplete="new-password" placeholder="blank = keep current">
<p class="field-help" id="g-ck-help">Optional authentication key. Stored in .env (config.yaml keeps the ${'{CAMOFOX_ACCESS_KEY}'} reference), never displayed. Leave blank to keep the current key; enter a value to replace it.</p>
<p class="field-error" data-error-for="camofoxAccessKey" hidden></p>
</div>`,
      ].join('\n'),
    ),
    group(
      'Firecrawl',
      'applies after server restart',
      [
        selectField({ id: 'g-fm', name: 'firecrawlMode', label: 'Mode', value: view.firecrawl.mode, options: ['cloud', 'selfhosted'], help: 'Declared values are cloud and selfhosted, but the adapter uses the base URL — changing mode alone does not redirect requests.' }),
        textField({ id: 'g-fb', name: 'firecrawlBaseUrl', label: 'Base URL', value: view.firecrawl.baseUrl, preserveUntouched: true, help: 'Firecrawl API address. Set this to your own endpoint for a self-hosted instance.' }),
        textField({ id: 'g-ft', name: 'firecrawlRequestTimeoutMs', label: 'Timeout (ms)', type: 'number', value: String(view.firecrawl.requestTimeoutMs), min: 1 }),
        `<div class="admin-field">
<label for="g-fk">API key <span class="key-state">${view.firecrawl.apiKeySet ? 'set (in .env)' : 'not set'}</span></label>
<input id="g-fk" name="firecrawlApiKey" type="password" value="" autocomplete="new-password" placeholder="blank = keep current">
<p class="field-help" id="g-fk-help">Firecrawl API key. Stored in .env (config.yaml keeps the ${'{FIRECRAWL_API_KEY}'} reference), never displayed. Leave blank to keep the current key; enter a value to replace it.</p>
<p class="field-error" data-error-for="firecrawlApiKey" hidden></p>
</div>`,
      ].join('\n'),
    ),
    group(
      'Plain HTTP',
      'applies after server restart',
      [
        textField({ id: 'g-pua', name: 'plainUserAgent', label: 'User agent', value: view.plain.userAgent, help: 'Optional custom User-Agent. An empty string uses RSSify’s built-in value.' }),
        textField({ id: 'g-pt', name: 'plainRequestTimeoutMs', label: 'Timeout (ms)', type: 'number', value: String(view.plain.requestTimeoutMs), min: 1, help: 'Timeout for plain HTTP requests.' }),
      ].join('\n'),
    ),
    group(
      'LLM endpoints',
      'applies after server restart',
      [
        view.llmOrder.order.length > 0
          ? reorderList(
              'llmPriority',
              'Summarization endpoint order',
              view.llmOrder.order,
              `Currently tried: ${view.llmOrder.tried.join(', ')}. Available but not tried: ${view.llmOrder.order.filter((n) => !view.llmOrder.tried.includes(n)).join(', ') || '(none)'} — the order defines which endpoints are tried, so moving a configured endpoint into or out of the order changes the tried set. New endpoints are added in config.yaml.`,
            )
          : '<p class="muted">No usable LLM endpoints configured in backends.llm — summarization disabled.</p>',
        textField({ id: 'g-llang', name: 'llmLanguage', label: 'Summary language', value: view.llmLanguage, placeholder: 'auto', help: 'Follow the video’s spoken/default audio language, or use an explicit language code such as en or de.' }),
        textField({ id: 'g-lt', name: 'llmRequestTimeoutMs', label: 'Request timeout (ms)', type: 'number', value: String(view.llmRequestTimeoutMs), min: 1, help: 'Default LLM request timeout. An endpoint-specific timeout takes precedence.' }),
        llmEndpointEditor(view.llmEndpoints),
      ].join('\n'),
    ),
  ].join('\n');

  const content = `
<form class="admin-form" method="post" action="/admin/settings" data-admin-form>
${groups}
<button type="submit" class="save-btn">Save settings</button>
</form>
${passwordManaged ? `<section class="admin-group">
<h2>Admin password</h2>
<p>${ADMIN_PASSWORD_MANAGED_MESSAGE}</p>
</section>` : passwordGroup(passwordSet)}`;
  return shell({ title: 'Settings', h1: 'Global settings', current: 'settings', content });
}

/**
 * The admin password change form (parity audit §5.1-3): a SEPARATE form —
 * never part of the settings {patch} form — posting flat credentials to
 * /admin/password (admin.js hook data-admin-password). The current password
 * is never rendered: only the set/not-set indicator, like the other secrets.
 * autocomplete current-password/new-password lets password managers fill
 * the fields; `required` gives native pre-submit validation (the browser
 * focuses the first empty field); the server validation stays authoritative.
 * The page now carries two forms, so this one gets an accessible name via
 * aria-labelledby → its legend.
 */
function passwordGroup(passwordSet: boolean): string {
  const state = passwordSet ? 'set (in .env)' : 'not set';
  return `<form class="admin-form" method="post" action="/admin/password" data-admin-form data-admin-password aria-labelledby="admin-password-legend">
<fieldset class="admin-group">
<legend id="admin-password-legend">Admin password ${effectChip('applies immediately')}</legend>
<div class="admin-field">
<label for="p-current">Current password <span class="key-state">${state}</span></label>
<input id="p-current" name="currentPassword" type="password" value="" autocomplete="current-password" aria-describedby="p-current-help" required>
<p class="field-help" id="p-current-help">The password you signed in with. Required to change it.</p>
<p class="field-error" data-error-for="currentPassword" hidden></p>
</div>
<div class="admin-field">
<label for="p-new">New password</label>
<input id="p-new" name="newPassword" type="password" value="" autocomplete="new-password" aria-describedby="p-new-help" required>
<p class="field-help" id="p-new-help">Stored in .env (ADMIN_PASSWORD) and read fresh on every sign-in — the new password works immediately, no restart. Never displayed or logged.</p>
<p class="field-error" data-error-for="newPassword" hidden></p>
</div>
<div class="admin-field">
<label for="p-confirm">Confirm new password</label>
<input id="p-confirm" name="confirmPassword" type="password" value="" autocomplete="new-password" aria-describedby="p-confirm-help" required>
<p class="field-help" id="p-confirm-help">Repeat the new password.</p>
<p class="field-error" data-error-for="confirmPassword" hidden></p>
</div>
<p class="muted">Changing the password here signs out every other browser; this sign-in stays active. The first password is set from the CLI: <code>rssify config set admin.password &lt;password&gt;</code>.</p>
</fieldset>
<button type="submit" class="save-btn">Change password</button>
</form>`;
}

/**
 * Editable endpoint definitions (v1: the existing endpoints — their base URL,
 * model, per-endpoint timeout and API key). Names are identity (referenced by
 * the priority lists) and stay a config.yaml edit, as do add/remove.
 * Field names serialize as `llmEndpoints.<i>.<field>`; the pinned admin.js
 * nests dotted names, producing the numeric-keyed object the server
 * normalizes back to an array (globalSettings.normalizeLlmEndpoints).
 * API keys render masked like the backend keys: value never echoed, blank
 * keeps the current one, non-empty replaces it.
 */
function llmEndpointEditor(endpoints: LlmEndpointView[]): string {
  if (endpoints.length === 0)
    return '<p class="muted">No LLM endpoints configured in backends.llm — add them there (name, base URL, model), then edit their definitions here.</p>';
  const blocks = endpoints
    .map((e, i) => {
      const key = (f: string) => `llmEndpoints.${i}.${f}`;
      return `<fieldset class="admin-group llm-endpoint">
<legend>Endpoint: <strong>${esc(e.name)}</strong> <span class="muted">(name is fixed — rename/add/remove in config.yaml)</span></legend>
${textField({ id: `g-le${i}b`, name: key('baseUrl'), label: 'Base URL', value: e.baseUrl, help: 'OpenAI-compatible API base URL, e.g. http://127.0.0.1:8000/v1.' })}
${textField({ id: `g-le${i}m`, name: key('model'), label: 'Model', value: e.model, help: 'Model identifier sent to the endpoint.' })}
${textField({ id: `g-le${i}t`, name: key('requestTimeoutMs'), label: 'Timeout (ms)', type: 'number', value: e.requestTimeoutMs !== null ? String(e.requestTimeoutMs) : '', min: 1, help: 'Optional per-endpoint timeout. A blank field keeps the current value; setting or removing a per-endpoint timeout from scratch is a config.yaml edit (request_timeout_ms on the endpoint, or defaults.llm.request_timeout_ms).' })}
<div class="admin-field">
<label for="g-le${i}k">API key <span class="key-state">${e.hasKey ? 'set' : 'not set'}</span></label>
<input id="g-le${i}k" name="${key('apiKey')}" type="password" value="" autocomplete="new-password" placeholder="blank = keep current">
<p class="field-help" id="g-le${i}k-help">Optional bearer key. A typed key is stored in .env — in the variable this endpoint's api_key already references, else LLM_&lt;NAME&gt;_API_KEY — and config.yaml keeps the ${'{VARIABLE_NAME}'} reference; the value is never displayed. Blank keeps the current one.</p>
<p class="field-error" data-error-for="${key('apiKey')}" hidden></p>
</div>
</fieldset>`;
    })
    .join('\n');
  return blocks;
}

export type Tab = 'controls' | 'config' | 'activity';

export function sitePage(
  db: Db,
  config: AppConfig,
  site: string,
  view: SiteSettings,
  tab: Tab,
): string {
  const tabs = (t: Tab, label: string) =>
    `<a class="admin-tab${tab === t ? ' admin-tab-current' : ''}"${tab === t ? ' aria-current="page"' : ''} href="/admin/sites/${encodeURIComponent(site)}?tab=${t}">${esc(label)}</a>`;

  let content = '';
  if (tab === 'controls') content = siteControls(view);
  else if (tab === 'config') content = siteConfig(view);
  else content = siteActivity(db, site);

  const displayTitle = site === GOOGLE_ALERTS_SITE ? GOOGLE_ALERTS_TITLE : (view.title || site);
  return shell({
    title: `${displayTitle} — feed`,
    h1: displayTitle,
    current: 'dashboard',
    content: `<p class="muted">${esc(site)} · <a href="/${encodeURIComponent(site)}" target="_blank" rel="noopener">public feed</a></p>
<nav class="admin-tabs" aria-label="Feed sections">
${tabs('activity', 'Activity')}
${tabs('controls', 'Controls')}
${tabs('config', 'Extraction config')}
</nav>
${content}`,
  });
}

function siteControls(view: SiteSettings): string {
  // Which "follow" radio matches the stored state?
  const eff = view.follow;
  const depth = view.followDepth;
  const until = view.followUntil404;
  const followState: 'off' | 'on' | 'depth' | 'until404' = !eff.effective
    ? 'off'
    : until.effective
      ? 'until404'
      : depth.source === 'site'
        ? 'depth'
        : 'on';
  const followOverridden = [eff, depth, until].some((s) => s.source === 'site');

  const radio = (val: 'off' | 'on' | 'depth' | 'until404', label: string) =>
    `<label class="radio-option"><input type="radio" name="follow" value="${val}"${followState === val ? ' checked' : ''}> ${esc(label)}</label>`;

  const fields = [
    textField({
      id: 's-title',
      name: 'title',
      label: 'Feed name (display title)',
      value: view.title,
      help: 'Display name for the feed. The site key itself stays unchanged.',
    }),
    textField({
      id: 's-schedule',
      name: 'schedule',
      label: 'Schedule (cron)',
      value: view.schedule.value || view.schedule.effective,
      list: 'cron-presets',
      inherited: view.schedule.effective !== view.schedule.value,
      help: 'When this site is scraped. The cron expression is validated on save (an empty or malformed schedule is rejected and nothing is written); a new schedule takes effect after a server restart.',
    }),
    '<datalist id="cron-presets"><option value="* * * * *"><option value="*/5 * * * *"><option value="*/15 * * * *"><option value="*/30 * * * *"><option value="0 * * * *"><option value="0 */6 * * *"><option value="0 6 * * *"></datalist>',
    textField({
      id: 's-delaylo',
      name: 'scrapeDelay.lowerSec',
      label: 'Scrape delay lower (s)',
      type: 'number',
      value: String(view.scrapeDelay.value.lowerSec),
      min: 0,
      step: 'any',
      inherited: view.scrapeDelay.source === 'default',
      reset: view.scrapeDelay.source === 'site',
      resetField: 'scrapeDelay',
      help: 'Lower bound of the random delay between requests to this site.',
    }),
    textField({
      id: 's-delayhi',
      name: 'scrapeDelay.upperSec',
      label: 'Scrape delay upper (s)',
      type: 'number',
      value: String(view.scrapeDelay.value.upperSec),
      min: 0,
      step: 'any',
      inherited: view.scrapeDelay.source === 'default',
      reset: view.scrapeDelay.source === 'site',
      resetField: 'scrapeDelay',
      help: 'Upper bound of that delay. Set both bounds to 0 to disable it.',
    }),
    textField({
      id: 's-limit',
      name: 'discoverMax',
      label: 'Discovery limit (max new links; use Reset to return to the global default)',
      type: 'number',
      value: view.discoverMax.source === 'site' ? String(view.discoverMax.value) : '',
      min: 1,
      inherited: view.discoverMax.source === 'default',
      reset: view.discoverMax.source === 'site',
      help: 'Maximum candidate articles collected in one discovery run; not a storage or display limit.',
    }),
    `<div class="admin-field${followOverridden ? '' : ' is-inherited'}">
${fieldHeading('Link following', followOverridden ? '' : inheritBadge('default'), followOverridden ? resetButton('follow') : '')}
<div class="radio-group" role="radiogroup" aria-label="Link following">
${radio('off', 'off')}
${radio('on', 'on (depth below)')}
${radio('depth', 'to depth')}
${radio('until404', 'until 404')}
</div>
<input id="s-fdepth" name="followDepth" type="number" min="0" max="8" value="${view.followDepth.value}" data-follow-depth${followState !== 'depth' ? ' disabled' : ''}>
<p class="field-error" data-error-for="follow" hidden></p>
</div>`,
    checkField({
      id: 's-images',
      name: 'ignoreImages',
      label: 'Ignore images (text-only feed)',
      checked: view.ignoreImages.effective,
      inherited: view.ignoreImages.source === 'default',
      reset: view.ignoreImages.source === 'site',
      help: 'Set to true to strip images from the feed’s served article content.',
    }),
    textField({
      id: 's-wait',
      name: 'waitMs',
      label: 'Page wait (ms)',
      type: 'number',
      value: String(view.waitMs.value),
      min: 0,
      inherited: view.waitMs.source === 'default',
      reset: view.waitMs.source === 'site',
      help: 'Extra render wait before capturing HTML, for pages that load article content after the initial page load.',
    }),
    checkField({
      id: 's-raw',
      name: 'storeRaw',
      label:
        view.storeRaw.value !== view.storeRaw.effective
          ? 'Store raw HTML — disabled globally right now'
          : 'Store raw HTML',
      checked: view.storeRaw.value,
      inherited: view.storeRaw.source === 'default',
      reset: view.storeRaw.source === 'site',
      help: 'Save raw fetched HTML alongside cleaned content where available, so articles can be reprocessed locally. A site override cannot enable it while the global switch is off.',
    }),
    reorderList(
      'enginePriority',
      'Fetch cascade (per-feed order)',
      view.enginePriority.value,
      view.enginePriorityInvalid
        ? 'Stored per-feed priority is invalid — reset to inherit the global cascade.'
        : view.enginePriority.source === 'default' ? 'Inherited from global settings.' : 'Replaces the global cascade order for this feed.',
      { inherited: view.enginePriority.source === 'default', reset: view.enginePriority.source === 'site' },
    ),
  ].join('\n');

  return `<form class="admin-form" method="post" action="/admin/sites/${encodeURIComponent(view.site)}" data-admin-form>
${fields}
<p>${effectChip('applies at next scrape of this feed')}${effectChip('schedule: after server restart')}</p>
<button type="submit" class="save-btn">Save feed settings</button>
</form>`;
}

function sitemapSourcePicker(view: SiteSettings): string {
  if (view.sitemapSources.length === 0) {
    return `<div class="admin-field">
<label>Sitemap sources</label>
<p class="muted">This feed does not use sitemap discovery.</p>
</div>`;
  }
  const selected = view.sitemapSources.filter((s) => s.selected).map((s) => s.url);
  const rows = view.sitemapSources
    .map((s, i) => {
      const id = `s-sitemap-${i}`;
      const languages = s.languages.length ? s.languages.join(', ') : 'unknown';
      const verified = s.lastVerifiedAt ? fmtTime(s.lastVerifiedAt) : '—';
      return `<tr>
<td><input type="checkbox" id="${id}" data-sitemap-source value="${esc(s.url)}"${s.selected ? ' checked' : ''} aria-describedby="sitemap-sources-help"> <label for="${id}">${esc(s.url)}</label></td>
<td>${esc(s.state)}</td>
<td>${esc(s.kind)}</td>
<td>${esc(languages)}</td>
<td>${esc(s.content)}</td>
<td>${esc(verified)}</td>
</tr>`;
    })
    .join('\n');
  return `<div class="admin-field" data-sitemap-sources data-initial='${esc(JSON.stringify(selected))}'>
<label>Sitemap sources</label>
<p class="field-help" id="sitemap-sources-help">Only checked sources are crawled. Newly discovered sources appear here as unchecked candidates — a scrape never crawls them, and the crawl list is never expanded, until you check them; unchecking a source removes it from future crawls when you save. If no checked source is usable, the registered listing page is the fallback. Changing the global languages never rewrites these saved selections.</p>
<input type="hidden" name="sitemapSelected" data-json-list value='${esc(JSON.stringify(selected))}' aria-describedby="sitemap-sources-help">
<div class="admin-table-wrap" tabindex="0" role="region" aria-label="Sitemap sources">
<table class="admin-table">
<thead><tr><th scope="col">Selected source</th><th scope="col">State</th><th scope="col">Kind</th><th scope="col">Language</th><th scope="col">Type</th><th scope="col">Verified</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
</div>
<p><button type="button" data-sitemap-discover data-sitemap-url="/admin/sites/${encodeURIComponent(view.site)}/sitemaps/discover">Discover / verify sources</button> <span class="muted">bounded inventory refresh; new sources are recorded as unchecked candidates — saved selections never change</span></p>
<p class="field-error" data-error-for="sitemapSelected" hidden></p>
</div>`;
}

function siteConfig(view: SiteSettings): string {
  // Replacement lists (urlBlacklist/skipUrlPatterns/boilerplateMarkers): an
  // explicit override shows exactly the stored value; the inherited state
  // shows the ACTUAL inherited effective list (the global baseline), never
  // an empty placeholder — that is also the data-initial the client uses to
  // detect edits. adMarkers/paywallMarkers/enginePriority keep .value: pick()
  // already puts the inherited baseline there. llmPriority renders llmOrder.
  const inheritedList = (s: SiteSetting<string[]>): string[] =>
    s.source === 'site' ? s.value : s.effective;
  const fields = [
    sitemapSourcePicker(view),
    reorderList(
      'llmPriority',
      'LLM endpoint order (per-feed)',
      view.llmOrder.order,
      view.llmOrder.order.length === 0
        ? 'No usable LLM endpoints configured in backends.llm.'
        : `${view.llmPriority.source === 'site' ? 'Replaces the global order for this feed.' : 'Inherited from global settings — reorder to set a per-feed order.'} Currently tried: ${view.llmOrder.tried.join(', ')}. Available but not tried: ${view.llmOrder.order.filter((n) => !view.llmOrder.tried.includes(n)).join(', ') || '(none)'} — the order defines which endpoints are tried, so moving a configured endpoint into or out of the order changes the tried set.`,
      { inherited: view.llmPriority.source === 'default', reset: view.llmPriority.source === 'site' },
    ),
    textField({
      id: 's-llang',
      name: 'llmLanguage',
      label: 'Summary language',
      value: view.llmLanguage.value,
      placeholder: 'auto',
      inherited: view.llmLanguage.source === 'default',
      reset: view.llmLanguage.source === 'site',
      help: 'Follow the video’s spoken/default audio language, or use an explicit language code such as en or de.',
    }),
    chipList('paywallMarkers', 'Paywall markers', view.paywallMarkers.value, 'Articles containing these are skipped as paywalled.', {
      inherited: view.paywallMarkers.source === 'default',
      reset: view.paywallMarkers.source === 'site',
    }),
    chipList('adMarkers', 'Ad markers', view.adMarkers.value, 'Blocks containing these are dropped before cleaning.', {
      inherited: view.adMarkers.source === 'default',
      reset: view.adMarkers.source === 'site',
    }),
    chipList(
      'boilerplateMarkers',
      'Boilerplate markers (per-feed)',
      inheritedList(view.boilerplateMarkers),
      view.boilerplateMarkers.source === 'site'
        ? 'This list REPLACES the global list for this feed.'
        : 'Inherited from global settings — the inherited list is shown below; edit it to replace this list for this feed.',
      { inherited: view.boilerplateMarkers.source === 'default', reset: view.boilerplateMarkers.source === 'site' },
    ),
    chipList(
      'urlBlacklist',
      'URL blacklist (per-feed)',
      inheritedList(view.urlBlacklist),
      view.urlBlacklist.source === 'site'
        ? 'This list REPLACES the global blacklist for this feed.'
        : 'Inherited from global settings — the inherited list is shown below; edit it to replace this list for this feed.',
      { inherited: view.urlBlacklist.source === 'default', reset: view.urlBlacklist.source === 'site' },
    ),
    chipList(
      'skipUrlPatterns',
      'Skip URL patterns (per-feed)',
      inheritedList(view.skipUrlPatterns),
      view.skipUrlPatterns.source === 'site'
        ? 'This list REPLACES the global list for this feed.'
        : 'Inherited from global settings — the inherited list is shown below; edit it to replace this list for this feed.',
      { inherited: view.skipUrlPatterns.source === 'default', reset: view.skipUrlPatterns.source === 'site' },
    ),
  ].join('\n');
  return `<form class="admin-form" method="post" action="/admin/sites/${encodeURIComponent(view.site)}" data-admin-form>
${fields}
<p>${effectChip('applies at next scrape of this feed')}</p>
<button type="submit" class="save-btn">Save extraction config</button>
</form>`;
}

function siteActivity(db: Db, site: string): string {
  const runs = runsForSite(db, site, 20);
  const runRows = runs
    .map((r) => {
      let quality = '—';
      if (r.quality_json) {
        try {
          const q = JSON.parse(r.quality_json) as { parsed?: number; bodyGood?: number; dateGood?: number };
          if (typeof q.parsed === 'number' && q.parsed > 0) quality = `body ${q.bodyGood}/${q.parsed}, date ${q.dateGood}/${q.parsed}`;
        } catch {
          /* keep — */
        }
      }
      return `<tr>
<td>${fmtTime(r.started_at)}</td>
<td>${esc(r.status ?? '—')}</td>
<td>${r.discovered ?? '—'}</td>
<td>${r.new_items ?? '—'}</td>
<td>${esc(quality)}</td>
<td class="run-error">${esc(r.error ?? '')}</td>
</tr>`;
    })
    .join('\n');
  const runsTable = tableWrap(
    'Recent scrape runs',
    `<thead><tr><th scope="col">Started</th><th scope="col">Status</th><th scope="col">Found</th><th scope="col">New</th><th scope="col">Quality</th><th scope="col">Error</th></tr></thead>
<tbody>
${runRows || '<tr><td colspan="6" class="muted">No runs recorded.</td></tr>'}
</tbody>`,
  );

  const items = recentItems(db, site, null, 20);
  const itemRows = items
    .map((it) => {
      const date = it.published_at ?? it.first_seen;
      const label = it.title || it.hash;
      const deleteUrl = `/admin/sites/${encodeURIComponent(site)}/articles/${encodeURIComponent(it.hash)}/delete`;
      return `<tr>
<td>${fmtTime(date)}</td>
<td><a href="${siteItemHref(it.site, it.hash)}">${esc(label)}</a>
<a href="${esc(it.url)}" target="_blank" rel="noopener" class="muted">original</a></td>
<td><button type="button" class="delete-article-btn" data-delete-article data-delete-url="${esc(deleteUrl)}" data-delete-hash="${esc(it.hash)}" data-delete-title="${esc(label)}" aria-label="Delete article: ${esc(label)}">Delete</button></td>
</tr>`;
    })
    .join('\n');
  const itemsTable = tableWrap(
    'Recent articles',
    `<thead><tr><th scope="col">Date</th><th scope="col">Title</th><th scope="col">Actions</th></tr></thead>
<tbody>
${itemRows || '<tr><td colspan="3" class="muted">No articles stored.</td></tr>'}
</tbody>`,
  );

  // The Activity page's single confirmation dialog for the per-row delete
  // buttons (native <dialog>, opened by admin.js with showModal). Level-1
  // heading per the dialog guidance: with the modal open the page behind is
  // inert, so this is the first heading in scope. Cancel carries autofocus
  // (the safe action of a destructive confirmation); the <form
  // method="dialog"> answers become the dialog's returnValue on close.
  const confirmDialog = `<dialog class="admin-confirm" data-confirm-article aria-labelledby="confirm-article-title" aria-describedby="confirm-article-message">
<h1 id="confirm-article-title">Delete article?</h1>
<p class="confirm-article-message" id="confirm-article-message" data-confirm-article-message></p>
<form method="dialog">
<button value="cancel" autofocus>Cancel</button>
<button value="delete" class="danger-btn">Delete article</button>
</form>
</dialog>`;

  const log = logTail(site, 120);
  const logBlock = `<div class="admin-field">
<label>Recent log lines (this feed)</label>
<div class="admin-table-wrap log-tail" tabindex="0" role="region" aria-label="Log tail">
<pre class="log-pre">${esc(log)}</pre>
</div>
</div>`;

  // Manual launch (POST /admin/sites/:site/scrape): starts a background run;
  // the started run shows up in the table below after a Refresh. Single
  // button on this page — no aria-label disambiguation needed.
  const scrapeBlock = `<p class="activity-actions">
<button type="button" class="scrape-now-btn" data-scrape-now data-scrape-url="/admin/sites/${encodeURIComponent(site)}/scrape" data-scrape-site="${esc(site)}">Scrape now</button>
<span class="muted">starts a scrape in the background — the run appears below after it starts</span>
</p>`;

  return `${scrapeBlock}<h2>Runs</h2>${runsTable}
<h2>Articles</h2>${itemsTable}
${confirmDialog}
<h2>Log</h2>${logBlock}
<p class="muted">Use Refresh to reload — a started run appears in the runs table. Delete permanently removes one article and its stored files — every delete asks for confirmation first.</p>
<button type="button" class="save-btn" data-admin-refresh>Refresh</button>`;
}

const LOG_TAIL_BYTES = 256 * 1024;

function readFileEnd(file: string, maxBytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, maxBytes));
    const read = readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8', 0, read);
  } finally {
    closeSync(fd);
  }
}

function loggedSite(line: string): unknown {
  try {
    return (JSON.parse(line) as { site?: unknown } | null)?.site;
  } catch {
    return undefined;
  }
}

/** The newest log lines attributed to exactly this site, from a bounded read of the log's end. */
export function logTail(site: string, maxLines: number, file: string = LOG_FILE): string {
  if (!existsSync(file)) return '(no log file yet)';
  let raw: string;
  try {
    raw = readFileEnd(file, LOG_TAIL_BYTES);
  } catch {
    return '(log file unreadable)';
  }
  const lines = raw.split('\n').filter((l) => loggedSite(l) === site);
  if (lines.length === 0) return `(no recent log lines for "${site}")`;
  return lines.slice(-maxLines).join('\n');
}

export function notFoundPage(msg: string): string {
  return shell({ title: 'Not found', h1: 'Not found', current: 'dashboard', content: `<p>${esc(msg)}</p>` });
}

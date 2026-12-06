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
 *   data-initial is EXCLUSIVE to these list editors: the pinned admin.js
 *   iterates every [data-initial] in a form and expects a list container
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
 * - tables: .admin-table-wrap (scroll container, tabindex=0, role=region)
 *   + .admin-table; badges: .inherit-badge, .effect-chip, .key-state
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { countItems, listSites, recentItems, runsForSite, type Db } from '../db.ts';
import { ENGINE_NAMES } from '../engines.ts';
import { LOG_FILE } from '../logger.ts';
import { siteItemHref } from '../server.ts';
import type { AppConfig } from '../config.ts';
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
  opts: { inherited?: boolean; reset?: boolean } = {},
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
  return `<div class="admin-field">
${fieldHeading(label, badge, reset)}
<div class="chip-list" data-field="${esc(field)}" data-initial='${esc(JSON.stringify(items))}'>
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
  opts: { inherited?: boolean; reset?: boolean } = {},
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
  return `<div class="admin-field">
${fieldHeading(label, badge, reset)}
<ul class="reorder-list" data-field="${esc(field)}" data-initial='${esc(JSON.stringify(items))}'>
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
    /** Patch key the reset button clears, when it differs from `name`. */
    resetField?: string;
  },
): string {
  const badge = opts.inherited ? inheritBadge('default') : '';
  const reset = opts.reset ? resetButton(opts.resetField ?? opts.name) : '';
  const attrs = [
    opts.min !== undefined ? `min="${opts.min}"` : '',
    opts.max !== undefined ? `max="${opts.max}"` : '',
    opts.step ? `step="${opts.step}"` : '',
    opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : '',
    opts.list ? `list="${opts.list}"` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `<div class="admin-field">
<label for="${opts.id}">${esc(opts.label)} ${badge}${reset}</label>
<input id="${opts.id}" name="${opts.name}" type="${opts.type ?? 'text'}" value="${esc(opts.value)}" ${attrs}>
<p class="field-error" data-error-for="${opts.name}" hidden></p>
</div>`;
}

function checkField(opts: { id: string; name: string; label: string; checked: boolean; inherited?: boolean; reset?: boolean }): string {
  const badge = opts.inherited ? inheritBadge('default') : '';
  const reset = opts.reset ? resetButton(opts.name) : '';
  return `<div class="admin-field admin-field-check">
<label for="${opts.id}">${esc(opts.label)} ${badge}${reset}</label>
<input id="${opts.id}" name="${opts.name}" type="checkbox"${opts.checked ? ' checked' : ''}>
<p class="field-error" data-error-for="${opts.name}" hidden></p>
</div>`;
}

function selectField(opts: { id: string; name: string; label: string; value: string; options: string[] }): string {
  const options = opts.options
    .map((o) => `<option value="${esc(o)}"${o === opts.value ? ' selected' : ''}>${esc(o)}</option>`)
    .join('');
  return `<div class="admin-field">
<label for="${opts.id}">${esc(opts.label)}</label>
<select id="${opts.id}" name="${opts.name}">${options}</select>
<p class="field-error" data-error-for="${opts.name}" hidden></p>
</div>`;
}

function group(title: string, chip: string, fields: string): string {
  return `<fieldset class="admin-group">
<legend>${esc(title)} ${effectChip(chip)}</legend>
${fields}
</fieldset>`;
}

export function dashboardPage(db: Db, config: AppConfig): string {
  const sites = listSites(db);
  const rows = sites
    .map((s) => {
      const effSchedule = s.schedule || config.defaults.schedule;
      const inherited = !s.schedule;
      const count = countItems(db, s.site);
      const status = s.last_scrape_status ?? 'never';
      return `<tr>
<th scope="row"><a href="/admin/sites/${encodeURIComponent(s.site)}">${esc(s.title || s.site)}</a>
<span class="muted">${esc(s.site)}</span></th>
<td>${esc(effSchedule)}${inheritBadge(inherited ? 'default' : 'site')}</td>
<td>${esc(status)}<span class="muted">${esc(fmtTime(s.last_scrape_at))}</span>${s.last_error ? `<span class="run-error">${esc(s.last_error)}</span>` : ''}</td>
<td>${count}</td>
<td class="row-actions"><a href="/${encodeURIComponent(s.site)}" target="_blank" rel="noopener">feed</a>
<a href="/feed/${encodeURIComponent(s.site)}/articles" target="_blank" rel="noopener">articles</a>
<a href="/admin/sites/${encodeURIComponent(s.site)}">manage</a></td>
</tr>`;
    })
    .join('\n');
  const content = tableWrap(
    'Feeds',
    `<thead><tr><th scope="col">Feed</th><th scope="col">Schedule</th><th scope="col">Last scrape</th><th scope="col">Items</th><th scope="col">Links</th></tr></thead>
<tbody>
${rows || '<tr><td colspan="5" class="muted">No feeds yet.</td></tr>'}
</tbody>`,
  );
  return shell({ title: 'Feeds', h1: 'Feeds', current: 'dashboard', content });
}

export function settingsPage(view: GlobalSettings): string {
  const groups = [
    group(
      'Schedule & storage',
      'applies after server restart',
      [
        textField({ id: 'g-schedule', name: 'schedule', label: 'Default schedule (cron)', value: view.schedule, placeholder: '0 */6 * * *' }),
        textField({ id: 'g-jitter', name: 'scheduleJitterSeconds', label: 'Schedule jitter (s)', type: 'number', value: String(view.scheduleJitterSeconds), min: 0 }),
        textField({ id: 'g-wlimit', name: 'websiteItemLimit', label: 'Website item limit', type: 'number', value: String(view.websiteItemLimit), min: 1, max: 1000 }),
        textField({ id: 'g-flimit', name: 'feedItemLimit', label: 'Feed item limit', type: 'number', value: String(view.feedItemLimit), min: 1 }),
        checkField({ id: 'g-keep', name: 'keepContentForever', label: 'Keep article content forever', checked: view.keepContentForever }),
      ].join('\n'),
    ),
    group(
      'Scraping',
      'applies after server restart',
      [
        selectField({ id: 'g-engine', name: 'engine', label: 'Fallback engine (legacy single-engine)', value: view.engine, options: [...ENGINE_NAMES] }),
        reorderList(
          'enginePriority',
          'Fetch cascade order (first tries first)',
          view.enginePriority,
          view.enginePriority.length === 0
            ? `Empty — runtime falls back to the single-engine setting '${view.engine}'.`
            : 'Unconfigured engines are skipped automatically.',
        ),
        textField({ id: 'g-conc', name: 'scrapeConcurrency', label: 'Scrape concurrency', type: 'number', value: String(view.scrapeConcurrency), min: 1 }),
        // FLAT names: GlobalSettingsPatch accepts scrapeDelayLowerSec / scrapeDelayUpperSec
        // (unlike the per-feed patch, where scrapeDelay is a nested object). Dotted names
        // here would be silently dropped on save.
        textField({ id: 'g-delaylo', name: 'scrapeDelayLowerSec', label: 'Scrape delay lower (s)', type: 'number', value: String(view.scrapeDelayLowerSec), min: 0, step: 'any' }),
        textField({ id: 'g-delayhi', name: 'scrapeDelayUpperSec', label: 'Scrape delay upper (s)', type: 'number', value: String(view.scrapeDelayUpperSec), min: 0, step: 'any' }),
        textField({ id: 'g-wait', name: 'waitMs', label: 'Page wait (ms)', type: 'number', value: String(view.waitMs), min: 0 }),
        textField({ id: 'g-dmax', name: 'discoverMax', label: 'Max links per discovery pass', type: 'number', value: String(view.discoverMax), min: 1 }),
        checkField({ id: 'g-follow', name: 'follow', label: 'Follow on-page links', checked: view.follow }),
        textField({ id: 'g-fdepth', name: 'followDepth', label: 'Follow depth', type: 'number', value: String(view.followDepth), min: 0, max: 8 }),
        checkField({ id: 'g-f404', name: 'followUntil404', label: 'Follow until 404', checked: view.followUntil404 }),
        checkField({ id: 'g-img', name: 'ignoreImages', label: 'Ignore images (text-only feeds)', checked: view.ignoreImages }),
        checkField({ id: 'g-raw', name: 'storeRaw', label: 'Store raw HTML', checked: view.storeRaw }),
      ].join('\n'),
    ),
    group(
      'URL rules & markers',
      'applies after server restart',
      [
        chipList('urlBlacklist', 'URL blacklist (skip before fetch)', view.urlBlacklist, 'Host patterns incl. subdomains, optional path prefix.'),
        chipList('skipUrlPatterns', 'Skip URL patterns', view.skipUrlPatterns, 'Narrow non-article URL shapes.'),
        chipList('boilerplateMarkers', 'Boilerplate markers (global)', view.boilerplateMarkers, 'Short blocks matching these are trimmed. Per-feed lists replace this list.'),
      ].join('\n'),
    ),
    group(
      'Server',
      'applies after server restart',
      [textField({ id: 'g-public', name: 'publicUrl', label: 'Public base URL (feed self-links)', value: view.publicUrl, placeholder: 'https://rss.example.com' })].join('\n'),
    ),
    group(
      'Camoufox browser',
      'applies after server restart',
      [
        textField({ id: 'g-cb', name: 'camofoxBaseUrl', label: 'Base URL', value: view.camofox.baseUrl }),
        textField({ id: 'g-cu', name: 'camofoxUserId', label: 'User ID', value: view.camofox.userId }),
        textField({ id: 'g-ct', name: 'camofoxRequestTimeoutMs', label: 'Timeout (ms)', type: 'number', value: String(view.camofox.requestTimeoutMs), min: 1 }),
        `<p class="muted">Access key: <span class="key-state">${view.camofox.accessKeySet ? 'set (in .env)' : 'not set'}</span> — managed via <code>rssify config set backends.camofox.access_key</code>, never shown here.</p>`,
      ].join('\n'),
    ),
    group(
      'Firecrawl',
      'applies after server restart',
      [
        selectField({ id: 'g-fm', name: 'firecrawlMode', label: 'Mode', value: view.firecrawl.mode, options: ['cloud', 'selfhosted'] }),
        textField({ id: 'g-fb', name: 'firecrawlBaseUrl', label: 'Base URL', value: view.firecrawl.baseUrl }),
        textField({ id: 'g-ft', name: 'firecrawlRequestTimeoutMs', label: 'Timeout (ms)', type: 'number', value: String(view.firecrawl.requestTimeoutMs), min: 1 }),
        `<p class="muted">API key: <span class="key-state">${view.firecrawl.apiKeySet ? 'set (in .env)' : 'not set'}</span> — managed via <code>rssify config set backends.firecrawl.api_key</code>, never shown here.</p>`,
      ].join('\n'),
    ),
    group(
      'Plain HTTP',
      'applies after server restart',
      [
        textField({ id: 'g-pua', name: 'plainUserAgent', label: 'User agent', value: view.plain.userAgent }),
        textField({ id: 'g-pt', name: 'plainRequestTimeoutMs', label: 'Timeout (ms)', type: 'number', value: String(view.plain.requestTimeoutMs), min: 1 }),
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
        textField({ id: 'g-llang', name: 'llmLanguage', label: 'Summary language', value: view.llmLanguage, placeholder: 'auto' }),
        textField({ id: 'g-lt', name: 'llmRequestTimeoutMs', label: 'Request timeout (ms)', type: 'number', value: String(view.llmRequestTimeoutMs), min: 1 }),
        llmEndpointTable(view.llmEndpoints),
      ].join('\n'),
    ),
  ].join('\n');

  const content = `
<form class="admin-form" method="post" action="/admin/settings" data-admin-form>
${groups}
<button type="submit" class="save-btn">Save settings</button>
</form>`;
  return shell({ title: 'Settings', h1: 'Global settings', current: 'settings', content });
}

function llmEndpointTable(endpoints: LlmEndpointView[]): string {
  if (endpoints.length === 0) return '';
  const rows = endpoints
    .map(
      (e) =>
        `<tr><th scope="row">${esc(e.name)}</th><td><code>${esc(e.baseUrl)}</code></td><td>${esc(e.model)}</td><td>${e.requestTimeoutMs ?? 'default'}</td><td><span class="key-state">${e.hasKey ? 'key set' : 'no key'}</span></td></tr>`,
    )
    .join('\n');
  return tableWrap(
    'LLM endpoint definitions (read-only — reorder above, edit in config.yaml)',
    `<thead><tr><th scope="col">Name</th><th scope="col">Base URL</th><th scope="col">Model</th><th scope="col">Timeout</th><th scope="col">Key</th></tr></thead>
<tbody>${rows}</tbody>`,
  );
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

  return shell({
    title: `${view.title || site} — feed`,
    h1: view.title || site,
    current: 'dashboard',
    content: `<p class="muted">${esc(site)} · <a href="/${encodeURIComponent(site)}" target="_blank" rel="noopener">public feed</a></p>
<nav class="admin-tabs" aria-label="Feed sections">
${tabs('controls', 'Controls')}
${tabs('config', 'Extraction config')}
${tabs('activity', 'Activity')}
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
    }),
    textField({
      id: 's-schedule',
      name: 'schedule',
      label: 'Schedule (cron)',
      value: view.schedule.value || view.schedule.effective,
      list: 'cron-presets',
      inherited: view.schedule.effective !== view.schedule.value,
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
    }),
    `<div class="admin-field">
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
    }),
    reorderList(
      'enginePriority',
      'Fetch cascade (per-feed order)',
      view.enginePriority.value,
      view.enginePriority.source === 'default' ? 'Inherited from global settings.' : 'Replaces the global cascade order for this feed.',
      { inherited: view.enginePriority.source === 'default', reset: view.enginePriority.source === 'site' },
    ),
  ].join('\n');

  return `<form class="admin-form" method="post" action="/admin/sites/${encodeURIComponent(view.site)}" data-admin-form>
${fields}
<p>${effectChip('applies at next scrape of this feed')}${effectChip('schedule: after server restart')}</p>
<button type="submit" class="save-btn">Save feed settings</button>
</form>`;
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
      return `<tr>
<td>${fmtTime(date)}</td>
<td><a href="${siteItemHref(it.site, it.hash)}">${esc(it.title || it.hash)}</a>
<a href="${esc(it.url)}" target="_blank" rel="noopener" class="muted">original</a></td>
</tr>`;
    })
    .join('\n');
  const itemsTable = tableWrap(
    'Recent articles',
    `<thead><tr><th scope="col">Date</th><th scope="col">Title</th></tr></thead>
<tbody>
${itemRows || '<tr><td colspan="2" class="muted">No articles stored.</td></tr>'}
</tbody>`,
  );

  const log = logTail(site, 120);
  const logBlock = `<div class="admin-field">
<label>Recent log lines (this feed)</label>
<div class="admin-table-wrap log-tail" tabindex="0" role="region" aria-label="Log tail">
<pre class="log-pre">${esc(log)}</pre>
</div>
</div>`;

  return `<h2>Runs</h2>${runsTable}
<h2>Articles</h2>${itemsTable}
<h2>Log</h2>${logBlock}
<p class="muted">This page is read-only; use Refresh to reload. (Deleting articles or re-scraping is CLI-only in v1.)</p>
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

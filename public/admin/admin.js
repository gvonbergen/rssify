/* rssify admin — dashboard behavior (vanilla ES, one classic script).
 *
 * The pages are server-rendered (src/admin/views.ts); this file owns the
 * browser-side behavior of the agreed hook contract:
 *
 * - form[data-admin-form]  → serialize named controls into a {patch} JSON
 *   POST to the form's action; on success reload, on 400 fill the
 *   .field-error[data-error-for] spans and the .admin-alert slot (which also
 *   lists errors that have no span).
 *   Serialization rules:
 *     · per-feed forms (action under /admin/sites/) send only fields that
 *       differ from the server-rendered value (for lists, their
 *       data-initial JSON); a dotted group and follow + depth each count as
 *       one field. Global settings send all
 *     · disabled controls are omitted
 *     · checkboxes → booleans
 *     · number inputs → numbers; an EMPTY number input is omitted from the
 *       patch (blank = "no per-site override" on the site pages)
 *     · dotted names nest: "scrapeDelay.lowerSec" → {scrapeDelay:{lowerSec}}
 *     · .chip-list hidden inputs hold the JSON array that is sent; the
 *       reorder list's value is always taken from the visible li order
 *     · radio groups: the checked value; the site page's name="follow"
 *       group maps value "depth" to the numeric [data-follow-depth] value
 *       (FollowMode) — the depth input itself is never sent, and a blank or
 *       invalid depth blocks the save
 * - button[data-reset-field]  → POST {patch:{field:null}} to the form action;
 *   blocked while the form has other unsaved edits
 * - button[data-admin-logout] → POST /admin/logout; go to the login page on an
 *   ok answer, otherwise stay and report the failure in the alert slot
 * - button[data-admin-refresh]→ reload
 * - button[data-scrape-now]   → POST the feed's data-scrape-url (empty JSON
 *   body); started / already-running answers fill the status slot, errors
 *   the alert slot, a 401-HTML answer swaps in the login page. While the
 *   launch request is in flight the button is aria-disabled (kept focusable;
 *   activation is guarded here), so a double click never sends twice — the
 *   server's in-flight guard is the real duplicate prevention.
 * - button[data-delete-article] → opens the page's single confirmation
 *   dialog (native <dialog>, showModal from script) filled with the article
 *   identity; only the dialog's Delete answer POSTs {confirm: <hash>} to
 *   data-delete-url — Cancel / Esc send nothing. Success removes the article
 *   row and fills the status slot, errors the alert slot, a 401-HTML answer
 *   swaps in the login page; the row button is aria-disabled while its
 *   delete request is in flight. The server rejects a missing or mismatched
 *   confirm field (400), so the confirmation is backed by the request.
 * - form[data-add-feed]   → POST {url, name, force} JSON to the form action
 *   (the shared `rssify add` service launches in the background); then polls
 *   GET /admin/add/status?url=… — progress lines fill the status slot, a
 *   committed feed is carried across a reload via sessionStorage, a failure
 *   fills the alert slot. The submit button is aria-disabled (activation
 *   guarded here) while the launch is in flight or the job runs; the server
 *   job registry allows only one active add and is the real guard. A page reload
 *   resumes polling a still-running job (sessionStorage remembers the URL).
 * - chip lists: start from the list's data-initial JSON; the hidden JSON input
 *   is rewritten from that state at load and on add (Enter / button) and
 *   remove. Uncommitted .chip-input text blocks a save, with a .field-error in
 *   that field referenced by the input's aria-describedby until resolved
 *
 * Login: the form with a name="password" field posts {password}; a JSON
 * answer fills the slots.
 *
 * Password change: form[data-admin-password] (its own form, never a
 * {patch} post) posts the flat {currentPassword, newPassword,
 * confirmPassword} body to its action (/admin/password). Success clears
 * the fields (the typed secrets must not stay in the DOM) and announces in
 * the status slot — no reload, so the confirmation survives; 400 {error,
 * fields} fills the .field-error spans + the alert; a 401-HTML answer
 * swaps in the login page. The submit button is aria-disabled while the
 * request is in flight, so a double submit sends nothing the second time.
 *
 * A 401 text/html answer (login or save) is the server-rendered login page
 * and is swapped into the document.
 */
(function () {
  'use strict';
  if (!document.body.classList.contains('admin-shell')) return;

  const doc = document;
  const qs = (sel, root) => (root || doc).querySelector(sel);
  const qsa = (sel, root) => Array.from((root || doc).querySelectorAll(sel));
  const escAttr = (s) => window.CSS && CSS.escape ? CSS.escape(String(s)) : String(s).replace(/"/g, '\\"');

  const status = qs('.admin-status');
  const alertSlot = qs('.admin-alert');

  function setStatus(msg) {
    if (status) status.textContent = msg || '';
  }
  function showAlert(msg) {
    if (!alertSlot) return;
    alertSlot.textContent = msg || '';
    alertSlot.hidden = !msg;
    if (msg && alertSlot.scrollIntoView) alertSlot.scrollIntoView({ block: 'center' });
  }

  /* ---------- patch building ---------- */

  function setKey(target, dottedName, value) {
    if (dottedName.indexOf('.') === -1) {
      target[dottedName] = value;
      return;
    }
    const i = dottedName.indexOf('.');
    const head = dottedName.slice(0, i);
    if (target[head] === undefined || typeof target[head] !== 'object' || target[head] === null) {
      target[head] = {};
    }
    setKey(target[head], dottedName.slice(i + 1), value);
  }

  function collectPatch(form) {
    const patch = {};

    // 0) explicit JSON list transports (the sitemap source picker).
    for (const input of qsa('input[type="hidden"][data-json-list]', form)) {
      if (input.disabled) continue;
      try {
        setKey(patch, input.name, JSON.parse(input.value || '[]'));
      } catch (e) {
        setKey(patch, input.name, []);
      }
    }

    // 1) chip lists: the hidden JSON input is the transport.
    for (const list of qsa('.chip-list[data-field]', form)) {
      const input = qs('input[type="hidden"][name]', list);
      if (!input || input.disabled) continue;
      setKey(patch, input.name, JSON.parse(input.value));
    }

    // 2) reorder lists: the visible order is the source of truth.
    for (const list of qsa('.reorder-list[data-field]', form)) {
      const input = qs('input[type="hidden"][name]', list);
      if (!input || input.disabled) continue;
      setKey(patch, input.name, qsa('li[data-name]', list).map((li) => li.dataset.name));
    }

    // 3) plain named controls.
    for (const el of qsa('input[name], select[name], textarea[name]', form)) {
      if (el.type === 'hidden') continue; // only the list inputs carry names
      if (el.disabled) continue;
      if (el.type === 'submit' || el.type === 'button') continue;
      if (el.type === 'radio') continue; // handled per group below
      if (el.hasAttribute('data-follow-depth')) continue; // feeds the composite only
      if (el.type === 'checkbox') {
        setKey(patch, el.name, el.checked);
        continue;
      }
      if (el.type === 'number') {
        const raw = el.value.trim();
        if (raw === '') continue; // blank number = omit (no override)
        const n = Number(raw);
        if (Number.isFinite(n)) setKey(patch, el.name, n);
        continue;
      }
      setKey(patch, el.name, el.value);
    }

    // 4) radio groups (the site page's follow modes).
    const radioNames = new Set();
    for (const el of qsa('input[type="radio"][name]', form)) radioNames.add(el.name);
    for (const name of radioNames) {
      const checked = qs('input[type="radio"][name="' + escAttr(name) + '"]:checked', form);
      if (!checked || checked.disabled) continue;
      let value = checked.value;
      if (name === 'follow' && value === 'depth') {
        const depth = qs('[data-follow-depth]', form);
        const raw = depth ? depth.value.trim() : '';
        const n = Number(raw);
        value = raw !== '' && Number.isInteger(n) && n >= 0 && n <= 8 ? n : NaN;
      }
      patch[name] = value;
    }
    return patch;
  }

  /* ---------- field errors / status ---------- */

  function showErrors(message, fields) {
    let first = null;
    const unmatched = [];
    for (const name of Object.keys(fields || {})) {
      const el = qs('.field-error[data-error-for="' + escAttr(name) + '"]');
      if (!el) {
        unmatched.push(name + ': ' + String(fields[name]));
        continue;
      }
      el.textContent = String(fields[name]);
      el.hidden = false;
      const wrap = el.closest('.admin-field');
      if (wrap) wrap.classList.add('field-invalid');
      if (!first) first = wrap || el;
    }
    showAlert([message, unmatched.join('; ')].filter(Boolean).join(': '));
    if (first && first.scrollIntoView) first.scrollIntoView({ block: 'center' });
  }
  const pendingNotes = new Map();
  function showPendingNote(input) {
    const list = input.closest('.chip-list');
    const wrap = input.closest('.admin-field');
    let slot = qs('.field-error', wrap);
    if (!slot) {
      slot = doc.createElement('p');
      slot.className = 'field-error';
      list.after(slot);
    }
    if (!slot.id) slot.id = 'pending-error-' + list.dataset.field;
    slot.textContent = 'Uncommitted chip text — press Enter or add, or clear it';
    slot.hidden = false;
    wrap.classList.add('field-invalid');
    const before = input.getAttribute('aria-describedby');
    const ids = (before || '').split(/\s+/).filter(Boolean);
    if (!ids.includes(slot.id)) input.setAttribute('aria-describedby', ids.concat(slot.id).join(' '));
    pendingNotes.set(input, () => {
      slot.textContent = '';
      slot.hidden = true;
      wrap.classList.remove('field-invalid');
      if (before === null) input.removeAttribute('aria-describedby');
      else input.setAttribute('aria-describedby', before);
    });
    return slot;
  }
  function dismissPendingNote(input) {
    const dismiss = pendingNotes.get(input);
    if (!dismiss) return;
    pendingNotes.delete(input);
    dismiss();
  }
  function clearFieldErrors(root) {
    for (const input of qsa('.chip-input', root)) dismissPendingNote(input);
    for (const el of qsa('.field-error', root)) {
      el.textContent = '';
      el.hidden = true;
      const wrap = el.closest('.admin-field');
      if (wrap) wrap.classList.remove('field-invalid');
    }
  }

  /* ---------- transport ---------- */

  function renderPage(html) {
    doc.open('text/html');
    doc.write(html);
    doc.close();
  }

  async function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
  }

  function isJson(res) {
    return ((res.headers.get('content-type') || '').indexOf('application/json') !== -1);
  }

  async function swapLoginPage(res) {
    if (res.status !== 401 || (res.headers.get('content-type') || '').indexOf('text/html') === -1) return false;
    const html = await res.text().catch(() => '');
    if (!html) return false;
    renderPage(html);
    return true;
  }

  async function savePatch(form, body) {
    setStatus('Saving…');
    try {
      const res = await postJson(form.action, body);
      if (res.ok && isJson(res)) {
        setStatus('Saved.');
        location.reload();
        return;
      }
      setStatus('');
      const failed = 'Save failed (HTTP ' + res.status + ').';
      if (isJson(res)) {
        const data = await res.json().catch(() => ({}));
        showErrors(typeof data.error === 'string' ? data.error : failed, data.fields);
        return;
      }
      if (await swapLoginPage(res)) return;
      showAlert(failed);
    } catch (e) {
      setStatus('');
      showAlert('Network error: ' + (e && e.message ? e.message : String(e)));
    }
  }

  /* ---------- chip lists ---------- */

  for (const list of qsa('.chip-list[data-field]')) {
    const input = qs('input[type="hidden"][name]', list);
    const ul = qs('.chip-list-items', list);
    const text = qs('.chip-input', list);
    const addBtn = qs('[data-chip-add]', list);
    if (!input || input.disabled || !ul) continue;

    const items = JSON.parse(list.dataset.initial);
    const sync = () => {
      input.value = JSON.stringify(items);
    };
    const chip = (v) => {
      const li = doc.createElement('li');
      li.className = 'chip';
      const label = doc.createElement('span');
      label.className = 'chip-label';
      label.textContent = v;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'chip-remove';
      btn.setAttribute('data-chip-remove', '');
      btn.setAttribute('aria-label', 'Remove ' + v);
      btn.textContent = '\u00d7';
      li.appendChild(label);
      li.appendChild(btn);
      return li;
    };
    ul.replaceChildren(...items.map(chip));
    sync();

    const add = (v) => {
      if (!v.trim()) return;
      if (!items.includes(v)) {
        items.push(v);
        ul.appendChild(chip(v));
        sync();
      }
      if (text) {
        text.value = '';
        dismissPendingNote(text);
      }
    };

    if (addBtn) addBtn.addEventListener('click', () => add(text ? text.value : ''));
    if (text) {
      text.addEventListener('input', () => {
        if (text.value.trim() === '') dismissPendingNote(text);
      });
      text.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          add(text.value);
          text.focus();
        }
      });
    }
    ul.addEventListener('click', (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      const btn = t.closest('.chip-remove');
      if (!btn) return;
      const li = btn.closest('li');
      if (!li) return;
      items.splice(Array.prototype.indexOf.call(ul.children, li), 1);
      li.remove();
      sync();
    });
  }

  /* ---------- reorder lists ---------- */

  for (const list of qsa('.reorder-list[data-field]')) {
    const input = qs('input[type="hidden"][name]', list);
    const sync = () => {
      if (!input) return;
      input.value = JSON.stringify(qsa('li[data-name]', list).map((li) => li.dataset.name));
    };
    for (const btn of qsa('button[data-reorder]', list)) {
      btn.addEventListener('click', () => {
        const li = btn.closest('li[data-name]');
        if (!li || !li.parentNode) return;
        const up = btn.dataset.reorder === 'up';
        const sib = up ? li.previousElementSibling : li.nextElementSibling;
        if (!sib || !sib.hasAttribute('data-name')) return;
        li.parentNode.insertBefore(up ? li : sib, up ? sib : li);
        for (const b of qsa('button[data-reorder]', list)) {
          const l = b.closest('li[data-name]');
          const s = b.dataset.reorder === 'up' ? l.previousElementSibling : l.nextElementSibling;
          b.disabled = !s || !s.hasAttribute('data-name');
        }
        sync();
        setStatus('New order: ' + qsa('li[data-name]', list).map((li) => li.dataset.name).join(', '));
      });
    }
    sync();
  }

  /* ---------- sitemap source picker ---------- */

  for (const picker of qsa('[data-sitemap-sources]')) {
    const hidden = qs('input[type="hidden"][data-json-list]', picker);
    const boxes = qsa('input[type="checkbox"][data-sitemap-source]', picker);
    if (!hidden || boxes.length === 0) continue;
    const initial = JSON.stringify(boxes.filter((b) => b.checked).map((b) => b.value));
    const sync = () => {
      const current = JSON.stringify(boxes.filter((b) => b.checked).map((b) => b.value));
      hidden.value = current;
      hidden.disabled = current === initial;
    };
    for (const box of boxes) box.addEventListener('change', sync);
    sync();
  }

  /* ---------- sitemap inventory refresh ---------- */

  for (const btn of qsa('button[data-sitemap-discover]')) {
    btn.addEventListener('click', async () => {
      if (btn.getAttribute('aria-disabled') === 'true') return;
      const url = btn.dataset.sitemapUrl;
      if (!url) return;
      btn.setAttribute('aria-disabled', 'true');
      setStatus('Discovering sitemap sources…');
      showAlert('');
      try {
        const res = await postJson(url, {});
        if (res.ok && isJson(res)) {
          setStatus('Sitemap sources updated.');
          location.reload();
          return;
        }
        setStatus('');
        if (isJson(res)) {
          const data = await res.json().catch(() => ({}));
          showErrors(typeof data.error === 'string' ? data.error : 'Sitemap discovery failed.', data.fields);
          return;
        }
        if (await swapLoginPage(res)) return;
        showAlert('Sitemap discovery failed (HTTP ' + res.status + ').');
      } catch (e) {
        setStatus('');
        showAlert('Network error: ' + (e && e.message ? e.message : String(e)));
      } finally {
        btn.removeAttribute('aria-disabled');
      }
    });
  }

  /* ---------- forms ---------- */

  for (const form of qsa('form[data-admin-form]')) {
    const perFeed = new URL(form.action).pathname.startsWith('/admin/sites/');
    if (perFeed) {
      form.setAttribute('autocomplete', 'off');
      form.reset();
    }
    const rendered = collectPatch(form);
    // Only real list editors (chip/reorder containers) own a data-initial baseline;
    // newer server markup also stamps scalar inputs with data-initial, which must be
    // ignored here (no hidden transport, no list behavior).
    for (const list of qsa('.chip-list[data-initial][data-field], .reorder-list[data-initial][data-field]', form)) {
      const input = qs('input[type="hidden"][name]', list);
      if (!input || input.disabled) continue;
      setKey(rendered, input.name, JSON.parse(list.dataset.initial));
    }
    for (const el of qsa('input[data-preserve-untouched][name], select[data-preserve-untouched][name]', form)) {
      const field = el.name;
      if (!field || el.disabled) continue;
      if (el.tagName === 'SELECT') {
        if (el.multiple) continue;
        const opt = Array.from(el.options).find((o) => o.defaultSelected) || el.options[0];
        setKey(rendered, field, opt ? opt.value : '');
      } else if (el.type === 'text') {
        setKey(rendered, field, String(el.defaultValue).replace(/[\r\n]/g, ''));
      }
    }
    const differs = (patch, key) => JSON.stringify(patch[key]) !== JSON.stringify(rendered[key]);
    const pendingChipInputs = () =>
      qsa('.chip-list[data-field] .chip-input', form).filter((el) => el.value.trim() !== '');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();

      if (form.hasAttribute('data-admin-password')) {
        // Password change: a flat credential body (never a {patch}).
        // aria-disabled keeps the button focusable while the request is in
        // flight (activation guarded here, like the scrape launch).
        const btn = qs('button[type="submit"]', form);
        if (btn && btn.getAttribute('aria-disabled') === 'true') return;
        clearFieldErrors(form);
        showAlert('');
        if (btn) btn.setAttribute('aria-disabled', 'true');
        const val = (name) => {
          const el = qs('input[name="' + name + '"]', form);
          return el ? el.value : '';
        };
        setStatus('Changing password…');
        let res;
        try {
          res = await postJson(form.action, {
            currentPassword: val('currentPassword'),
            newPassword: val('newPassword'),
            confirmPassword: val('confirmPassword'),
          });
        } catch (err) {
          if (btn) btn.removeAttribute('aria-disabled');
          setStatus('');
          showAlert('Network error: ' + (err && err.message ? err.message : String(err)));
          return;
        }
        if (btn) btn.removeAttribute('aria-disabled');
        setStatus('');
        if (res.ok && isJson(res)) {
          // The server-rendered values are empty — reset() must not keep the
          // typed secrets in the DOM after a successful change.
          form.reset();
          setStatus('Password changed.');
          return;
        }
        if (isJson(res)) {
          const data = await res.json().catch(() => ({}));
          showErrors(
            typeof data.error === 'string' ? data.error : 'Password change failed (HTTP ' + res.status + ').',
            data.fields,
          );
          return;
        }
        if (await swapLoginPage(res)) return;
        showAlert('Password change failed (HTTP ' + res.status + ').');
        return;
      }

      const pw = qs('input[name="password"]', form);
      if (pw) {
        // Login
        clearFieldErrors(form);
        showAlert('');
        let res;
        try {
          res = await postJson(form.action, { password: pw.value });
        } catch (err) {
          showAlert('Network error: ' + (err && err.message ? err.message : String(err)));
          return;
        }
        if (res.ok) {
          // 302 is followed by fetch; land where the server pointed.
          location.assign(res.url || form.action || '/admin/');
          return;
        }
        if (isJson(res)) {
          const data = await res.json().catch(() => ({}));
          showErrors(typeof data.error === 'string' ? data.error : 'Incorrect password.', data.fields);
          return;
        }
        if (await swapLoginPage(res)) return;
        showAlert('Sign in failed (HTTP ' + res.status + ').');
        return;
      }

      clearFieldErrors(form);
      showAlert('');
      const pending = pendingChipInputs();
      if (pending.length) {
        const slots = pending.map(showPendingNote);
        pending[0].focus();
        if (slots[0].scrollIntoView) slots[0].scrollIntoView({ block: 'center' });
        return;
      }
      const patch = collectPatch(form);
      for (const list of qsa('.chip-list[data-preserve-untouched][data-field], .reorder-list[data-preserve-untouched][data-field]', form)) {
        const field = list.dataset.field;
        if (field && field in patch && !differs(patch, field)) delete patch[field];
      }
      for (const el of qsa('input[data-preserve-untouched][name], select[data-preserve-untouched][name]', form)) {
        const field = el.name;
        if (field && field in patch && !differs(patch, field)) delete patch[field];
      }
      if (perFeed) {
        for (const key of Object.keys(patch)) {
          if (!differs(patch, key)) delete patch[key];
        }
      }
      if (Array.isArray(patch.sitemapLanguages) && patch.sitemapLanguages.length === 0) {
        showErrors('', { sitemapLanguages: 'At least one language is required.' });
        return;
      }
      for (const picker of qsa('[data-sitemap-sources][data-initial]', form)) {
        const hidden = qs('input[type="hidden"][data-json-list]', picker);
        if (!hidden || hidden.disabled) continue;
        const initial = JSON.parse(picker.dataset.initial || '[]');
        const current = JSON.parse(hidden.value || '[]');
        const initialSet = new Set(initial);
        const currentSet = new Set(current);
        const changes = [];
        for (const url of initial) {
          if (!currentSet.has(url)) changes.push({ url, selected: false });
        }
        for (const url of current) {
          if (!initialSet.has(url)) changes.push({ url, selected: true });
        }
        delete patch.sitemapSelected;
        if (changes.length) patch.sitemapSelectionChanges = changes;
      }
      if (Number.isNaN(patch.follow)) {
        showErrors('', { follow: 'Follow depth must be a whole number from 0 to 8.' });
        return;
      }
      await savePatch(form, { patch });
    });

    for (const btn of qsa('button[data-reset-field]', form)) {
      btn.addEventListener('click', () => {
        const field = btn.dataset.resetField;
        clearFieldErrors(form);
        showAlert('');
        const current = collectPatch(form);
        const unsaved =
          Object.keys({ ...rendered, ...current }).some((key) => key !== field && differs(current, key)) ||
          pendingChipInputs().some((el) => el.closest('.chip-list').dataset.field !== field);
        if (unsaved) {
          const message = 'Save or clear your other unsaved edits before resetting this field.';
          const span = qs('.field-error', btn.closest('.admin-field'));
          showAlert(message);
          if (span) {
            span.textContent = message;
            span.hidden = false;
            span.tabIndex = -1;
            span.focus();
          }
          return;
        }
        savePatch(form, { patch: { [field]: null } });
      });
    }
  }

  /* ---------- follow-depth enable/disable (site controls) ---------- */

  const depth = qs('input[data-follow-depth]');
  if (depth) {
    const scope = depth.closest('form') || doc;
    const refreshEnabled = () => {
      const checked = qs('input[type="radio"][name="follow"]:checked', scope);
      depth.disabled = !(checked && checked.value === 'depth');
    };
    for (const r of qsa('input[type="radio"][name="follow"]', scope)) {
      r.addEventListener('change', refreshEnabled);
    }
    refreshEnabled();
  }

  /* ---------- logout / refresh ---------- */

  const logout = qs('button[data-admin-logout]');
  if (logout) {
    logout.addEventListener('click', async () => {
      showAlert('');
      try {
        const res = await fetch('/admin/logout', {
          method: 'POST',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
        });
        if (res.ok) location.assign('/admin/login');
        else showAlert('Logout failed (HTTP ' + res.status + ').');
      } catch (e) {
        showAlert('Network error: ' + (e && e.message ? e.message : String(e)));
      }
    });
  }

  const refresh = qs('button[data-admin-refresh]');
  if (refresh) refresh.addEventListener('click', () => location.reload());

  /* ---------- scrape now ---------- */

  for (const btn of qsa('button[data-scrape-now]')) {
    btn.addEventListener('click', async () => {
      // aria-disabled keeps the button focusable while a launch is in flight
      // (it stays reachable and announced as unavailable); activation is
      // guarded here instead of using disabled, which would drop focus.
      if (btn.getAttribute('aria-disabled') === 'true') return;
      const url = btn.getAttribute('data-scrape-url');
      if (!url) return;
      const site = btn.getAttribute('data-scrape-site') || 'this feed';
      showAlert('');
      btn.setAttribute('aria-disabled', 'true');
      setStatus('Starting scrape…');
      let res;
      try {
        res = await postJson(url, {});
      } catch (e) {
        btn.removeAttribute('aria-disabled');
        setStatus('');
        showAlert('Network error: ' + (e && e.message ? e.message : String(e)));
        return;
      }
      btn.removeAttribute('aria-disabled');
      if (res.ok && isJson(res)) {
        const data = await res.json().catch(() => ({}));
        if (data.status === 'already-running') {
          setStatus('A scrape of ' + site + ' is already running.');
        } else {
          setStatus(
            'Scrape started for ' + site + ' — it runs in the background; use Refresh to follow progress.',
          );
        }
        return;
      }
      setStatus('');
      if (isJson(res)) {
        const data = await res.json().catch(() => ({}));
        showAlert(
          typeof data.error === 'string' ? data.error : 'Scrape launch failed (HTTP ' + res.status + ').',
        );
        return;
      }
      if (await swapLoginPage(res)) return;
      showAlert('Scrape launch failed (HTTP ' + res.status + ').');
    });
  }

  /* ---------- delete article (confirmation dialog) ---------- */

  // The Activity page's single destructive-confirmation dialog: a native
  // <dialog> opened with showModal() from script (the browser provides the
  // inert page, focus containment, Esc dismissal and focus return). The
  // row buttons carry the POST target and the article identity; the dialog's
  // <form method="dialog"> answers become its returnValue on close, and only
  // "delete" sends anything — Cancel and Esc (no value) are cancels. The
  // server independently requires {confirm: <hash>} in the body, so a stray
  // or replayed request deletes nothing.
  const deleteDlg = qs('dialog[data-confirm-article]');
  if (deleteDlg) {
    const messageEl = qs('[data-confirm-article-message]', deleteDlg);
    /** The row whose dialog is open: {url, hash, title, btn} | null. */
    let pendingDelete = null;

    const sendDelete = async (target) => {
      showAlert('');
      // aria-disabled keeps the button focusable while the request is in
      // flight (same contract as the scrape launch buttons); activation is
      // guarded in the click handler.
      target.btn.setAttribute('aria-disabled', 'true');
      setStatus('Deleting article…');
      let res;
      try {
        res = await postJson(target.url, { confirm: target.hash });
      } catch (e) {
        target.btn.removeAttribute('aria-disabled');
        setStatus('');
        showAlert('Network error: ' + (e && e.message ? e.message : String(e)));
        return;
      }
      target.btn.removeAttribute('aria-disabled');
      if (res.ok && isJson(res)) {
        const data = await res.json().catch(() => ({}));
        const deleted = data.deleted || {};
        setStatus('Deleted "' + (deleted.title || target.title || target.hash) + '".');
        const row = target.btn.closest('tr');
        if (row) row.remove();
        return;
      }
      setStatus('');
      if (isJson(res)) {
        const data = await res.json().catch(() => ({}));
        showAlert(
          typeof data.error === 'string' ? data.error : 'Delete failed (HTTP ' + res.status + ').',
        );
        return;
      }
      if (await swapLoginPage(res)) return;
      showAlert('Delete failed (HTTP ' + res.status + ').');
    };

    for (const btn of qsa('button[data-delete-article]')) {
      btn.addEventListener('click', () => {
        if (btn.getAttribute('aria-disabled') === 'true') return;
        const url = btn.getAttribute('data-delete-url');
        if (!url) return;
        const hash = btn.getAttribute('data-delete-hash') || '';
        const title = btn.getAttribute('data-delete-title') || hash;
        pendingDelete = { url, hash, title, btn };
        if (messageEl) {
          messageEl.textContent =
            'Permanently delete "' + title + '" from this feed? The article and its stored files are removed. This cannot be undone.';
        }
        deleteDlg.showModal();
      });
    }

    deleteDlg.addEventListener('close', () => {
      const choice = deleteDlg.returnValue;
      // Reset right after reading: Esc and other dismissals set no value,
      // and browsers differ on whether they clear the previous one, so a
      // stale value must never leak into the next opening.
      deleteDlg.returnValue = '';
      const target = pendingDelete;
      pendingDelete = null;
      if (choice !== 'delete' || !target) return;
      void sendDelete(target);
    });
  }

  /* ---------- add a feed ---------- */

  const addForm = qs('form[data-add-feed]');
  if (addForm) {
    const urlInput = qs('input[name="url"]', addForm);
    const nameInput = qs('input[name="name"]', addForm);
    const forceInput = qs('input[name="force"]', addForm);
    const submitBtn = qs('button[data-add-submit]', addForm);
    // The registered-feed message survives the success reload; the submitted
    // URL lets a page reload resume polling a still-running job.
    const RESULT_KEY = 'rssify-admin-add-result';
    const URL_KEY = 'rssify-admin-add-url';
    const store = {
      get: (k) => { try { return window.sessionStorage.getItem(k); } catch { return null; } },
      set: (k, v) => { try { window.sessionStorage.setItem(k, v); } catch { /* ignore */ } },
      remove: (k) => { try { window.sessionStorage.removeItem(k); } catch { /* ignore */ } },
    };
    let pollTimer = null;
    const feedType = () => qs('input[name="type"]:checked', addForm)?.value || 'website';
    const decodeValidEscapes = (value) => value.replace(/%([0-9a-f]{2})/gi, (match, hex) => {
      const code = parseInt(hex, 16);
      return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : match;
    });
    const looksLikeGoogleAlertsUrl = (value) => {
      try {
        const u = new URL(value);
        const hostname = u.hostname.replace(/\.+$/, '').toLowerCase();
        if (hostname !== 'google.com' && hostname !== 'www.google.com') return false;
        const normalized = decodeValidEscapes(u.pathname).replace(/\/{2,}/g, '/');
        return /^\/alerts(?:\/|$)/i.test(normalized);
      } catch {
        return false;
      }
    };

    function updateFeedType() {
      const type = feedType();
      const website = type === 'website';
      const alerts = type === 'google-alerts';
      for (const el of qsa('[data-add-help]', addForm)) el.hidden = el.dataset.addHelp !== type;
      qs('[data-add-url-label]', addForm).textContent = website ? 'Site or section URL' : alerts ? 'Google Alerts Atom feed URL' : 'YouTube channel URL';
      qs('[data-add-name-label]', addForm).textContent = alerts ? 'Topic name' : 'Feed name';
      qs('[data-add-name-required]', addForm).hidden = website;
      nameInput.required = !website;
      if (website) nameInput.setAttribute('aria-describedby', 'add-name-help');
      else nameInput.removeAttribute('aria-describedby');
      forceInput.disabled = !website;
    }
    const applyFeedTypeChange = () => {
      clearAddFieldErrors();
      showAlert('');
      updateFeedType();
    };
    const typeRadios = qsa('input[name="type"]', addForm);
    if (typeRadios.length) {
      updateFeedType();
      for (const radio of typeRadios) radio.addEventListener('change', applyFeedTypeChange);
    }
    urlInput?.addEventListener('input', () => {
      if (feedType() === 'website' && looksLikeGoogleAlertsUrl(urlInput.value.trim())) {
        const alertsRadio = qs('input[name="type"][value="google-alerts"]', addForm);
        if (alertsRadio) {
          alertsRadio.checked = true;
          applyFeedTypeChange();
        }
      }
    });

    const carried = store.get(RESULT_KEY);
    if (carried) {
      store.remove(RESULT_KEY);
      setStatus(carried);
    }

    function addFieldError(name, msg) {
      const el = qs('.field-error[data-error-for="' + escAttr(name) + '"]', addForm);
      const input = qs('[name="' + escAttr(name) + '"]', addForm);
      if (el) {
        el.textContent = msg;
        el.hidden = false;
      }
      if (input) {
        // aria-invalid tracks the visible error state (forms guidance: sync
        // the programmatic state with it, clear once resolved).
        input.setAttribute('aria-invalid', 'true');
        if (el?.id) input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), el.id].filter(Boolean).join(' '));
        const wrap = input.closest('.admin-field');
        if (wrap) wrap.classList.add('field-invalid');
      }
    }
    function clearAddFieldError(input) {
      const el = qs('.field-error[data-error-for="' + escAttr(input.name) + '"]', addForm);
      if (el) {
        el.textContent = '';
        el.hidden = true;
        const ids = (input.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== el.id);
        if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
        else input.removeAttribute('aria-describedby');
      }
      input.removeAttribute('aria-invalid');
      input.closest('.admin-field')?.classList.remove('field-invalid');
    }
    function clearAddFieldErrors() {
      for (const input of [urlInput, nameInput]) clearAddFieldError(input);
    }
    for (const input of [urlInput, nameInput]) {
      input.addEventListener('input', () => clearAddFieldError(input));
    }

    function reportRegistered(result, fallback, alerts = false) {
      const r = result || {};
      const link = r.site && alerts && r.section
        ? '/' + [r.site, r.section + '.xml'].map(encodeURIComponent).join('/')
        : r.site ? '/' + encodeURIComponent(r.site) : '';
      let msg = alerts ? 'Registered Google Alerts topic' : 'Registered feed "' + (r.site || fallback) + '"';
      if (r.section) msg += ' (section: ' + r.section + ')';
      if (link) msg += ' — live at ' + link;
      if (alerts) msg += ' — use Scrape now for the first fetch; restart to pick up scheduling for a newly created feed.';
      store.set(RESULT_KEY, msg);
      location.reload();
    }

    function stopPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    function pollAddStatus(url) {
      stopPolling();
      if (looksLikeGoogleAlertsUrl(url)) {
        store.remove(URL_KEY);
        if (submitBtn) submitBtn.removeAttribute('aria-disabled');
        return;
      }
      const tick = async () => {
        let res;
        try {
          res = await fetch('/admin/add/status?url=' + encodeURIComponent(url), {
            credentials: 'same-origin',
          });
        } catch (e) {
          return; // a transient network error — the next tick retries
        }
        if (!isJson(res)) {
          // The admin redirects unauthenticated GETs to the login page.
          stopPolling();
          if (submitBtn) submitBtn.removeAttribute('aria-disabled');
          setStatus('');
          showAlert('Add status unavailable — the admin session may have expired; sign in again to check the result.');
          return;
        }
        const data = await res.json().catch(() => ({}));
        const job = data.job;
        if (!job) {
          // The job is gone (e.g. the server restarted mid-add): say so.
          stopPolling();
          store.remove(URL_KEY);
          if (submitBtn) submitBtn.removeAttribute('aria-disabled');
          setStatus('');
          showAlert('The add of ' + url + ' is no longer tracked — the server may have restarted. Check the feed list before adding it again.');
          return;
        }
        if (job.state === 'running') {
          const lines = Array.isArray(job.log) ? job.log : [];
          setStatus('Adding ' + url + '…' + (lines.length ? ' — ' + lines[lines.length - 1] : ''));
          return;
        }
        stopPolling();
        store.remove(URL_KEY);
        if (submitBtn) submitBtn.removeAttribute('aria-disabled');
        if (job.state === 'done') {
          reportRegistered(job.result, url);
        } else {
          setStatus('');
          showAlert('Add failed: ' + (job.error || 'unknown error'));
        }
      };
      // First tick immediately (the launch already happened), then poll.
      void tick();
      pollTimer = setInterval(tick, 1500);
    }

    addForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      clearAddFieldErrors();
      showAlert('');
      // Double-submission guard: aria-disabled keeps the button focusable
      // while the launch is in flight or the job runs; activation is guarded
      // here (the server job registry is the real duplicate prevention).
      if (submitBtn && submitBtn.getAttribute('aria-disabled') === 'true') return;
      const url = urlInput && urlInput.value ? urlInput.value.trim() : '';
      if (!url) {
        addFieldError('url', 'Enter the site or section URL to register.');
        if (urlInput) urlInput.focus();
        return;
      }
      if (submitBtn) submitBtn.setAttribute('aria-disabled', 'true');
      setStatus('Submitting…');
      const selectedType = feedType();
      const submittedName = nameInput && nameInput.value ? nameInput.value.trim() : '';
      let res;
      try {
        res = await postJson(addForm.getAttribute('action') || '/admin/add', {
          url: url,
          name: submittedName,
          force: selectedType === 'website' && !!(forceInput && forceInput.checked),
          ...(selectedType === 'website' ? {} : { type: selectedType }),
        });
      } catch (err) {
        if (submitBtn) submitBtn.removeAttribute('aria-disabled');
        setStatus('');
        showAlert('Network error: ' + (err && err.message ? err.message : String(err)));
        return;
      }
      const alertsSubmission = selectedType === 'google-alerts' || looksLikeGoogleAlertsUrl(url);
      if (res.ok && isJson(res)) {
        const data = await res.json().catch(() => null);
        if (alertsSubmission) {
          const result = data && data.ok === true && data.status === 'registered' ? data.result : null;
          const section = result && typeof result.section === 'string' ? result.section : '';
          if (result && result.site === 'googlenews' && section.length <= 40 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(section)) {
            reportRegistered({ site: 'googlenews', section }, 'Google Alerts', true);
            return;
          }
          if (submitBtn) submitBtn.removeAttribute('aria-disabled');
          setStatus('');
          showAlert('Could not confirm the Google Alerts registration — check the Feeds list before submitting again.');
          return;
        }
        const recognizedJob = data && (data.status === 'started' || data.status === 'already-running');
        if (!recognizedJob) {
          if (submitBtn) submitBtn.removeAttribute('aria-disabled');
          setStatus('');
          showAlert(data && typeof data.error === 'string' ? data.error : 'Add failed (HTTP ' + res.status + ').');
          return;
        }
        const jobUrl = typeof data.url === 'string' && data.url ? data.url : url;
        if (looksLikeGoogleAlertsUrl(jobUrl)) {
          if (submitBtn) submitBtn.removeAttribute('aria-disabled');
          setStatus('');
          showAlert('Could not follow the add job — check the Feeds list before submitting again.');
          return;
        }
        store.set(URL_KEY, jobUrl);
        if (data.status === 'already-running') {
          setStatus('An add of ' + jobUrl + ' is already running — following its progress.');
        } else {
          setStatus('Adding ' + url + ' — discovery runs in the background.');
        }
        // The button stays aria-disabled: the job runs in the background and
        // the poll re-enables it on the outcome.
        pollAddStatus(jobUrl);
        return;
      }
      if (submitBtn) submitBtn.removeAttribute('aria-disabled');
      setStatus('');
      if (isJson(res)) {
        const data = (await res.json().catch(() => null)) || {};
        const fields = data.fields || {};
        const message = typeof data.error === 'string' ? data.error : 'Add failed (HTTP ' + res.status + ').';
        const sameSubmission = feedType() === selectedType &&
          (urlInput?.value.trim() ?? '') === url &&
          (nameInput?.value.trim() ?? '') === submittedName;
        if (!sameSubmission) {
          showAlert(message);
          return;
        }
        showErrors(message, fields);
        const names = Object.keys(fields);
        for (const name of names) addFieldError(name, String(fields[name]));
        if (names.length) qs('[name="' + escAttr(names[0]) + '"]', addForm)?.focus();
        return;
      }
      if (await swapLoginPage(res)) return;
      showAlert('Add failed (HTTP ' + res.status + ').');
    });

    // Resume after a page reload: a job still running keeps its progress
    // reported; a finished one was already carried via RESULT_KEY.
    const resumeUrl = store.get(URL_KEY);
    if (resumeUrl) {
      if (looksLikeGoogleAlertsUrl(resumeUrl)) {
        store.remove(URL_KEY);
      } else {
        if (submitBtn) submitBtn.setAttribute('aria-disabled', 'true');
        setStatus('Checking the add of ' + resumeUrl + '…');
        pollAddStatus(resumeUrl);
      }
    }
  }
})();

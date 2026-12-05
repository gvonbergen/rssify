/* rssify admin — dashboard behavior (vanilla ES, one classic script).
 *
 * The pages are server-rendered (src/admin/views.ts); this file owns the
 * browser-side behavior of the agreed hook contract:
 *
 * - form[data-admin-form]  → serialize named controls into a {patch} JSON
 *   POST to the form's action; on success reload, on 400 fill the
 *   .field-error[data-error-for] spans and the .admin-alert slot.
 *   Serialization rules:
 *     · checkboxes → booleans (always sent)
 *     · number inputs → numbers; an EMPTY number input is omitted from the
 *       patch (blank = "no per-site override" on the site pages)
 *     · dotted names nest: "scrapeDelay.lowerSec" → {scrapeDelay:{lowerSec}}
 *     · .chip-list / .reorder-list hidden inputs hold JSON arrays; the
 *       reorder list's value is always taken from the visible li order
 *     · radio groups: the checked value; the site page's name="follow"
 *       group maps value "depth" to the numeric [data-follow-depth] value
 *       (FollowMode) — the depth input itself is never sent
 * - button[data-reset-field]  → POST {patch:{field:null}} to the form action
 * - button[data-admin-logout] → POST /admin/logout, then go to the login page
 * - button[data-admin-refresh]→ reload
 * - chip lists: add (Enter / button), remove, keep the hidden JSON input in sync
 *
 * Login: the form with a name="password" field posts {password}; a 401
 * answer is the server-rendered page (with the alert baked in) and is
 * swapped into the document; a JSON answer fills the slots.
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

  function chipValue(li) {
    if (li.dataset && li.dataset.value !== undefined) return li.dataset.value;
    // Server-rendered chips: the leading text node (before the × button).
    if (li.firstChild && li.firstChild.nodeType === 3) return li.firstChild.textContent.trim();
    return li.textContent.replace(/\u00d7\s*$/, '').trim();
  }

  function collectPatch(form) {
    const patch = {};

    // 1) chip lists: hidden JSON input is the transport; rebuild from the
    //    visible chips so the two can never drift apart.
    for (const list of qsa('.chip-list[data-field]', form)) {
      const input = qs('input[type="hidden"][name]', list);
      if (!input) continue;
      const ul = qs('.chip-list-items', list);
      const items = ul
        ? qsa('li.chip', ul).map((li) => {
            const v = chipValue(li);
            if (li.dataset) li.dataset.value = v;
            return v;
          })
        : [];
      setKey(patch, input.name, items);
    }

    // 2) reorder lists: the visible order is the source of truth.
    for (const list of qsa('.reorder-list[data-field]', form)) {
      const input = qs('input[type="hidden"][name]', list);
      if (!input) continue;
      setKey(patch, input.name, qsa('li[data-name]', list).map((li) => li.dataset.name));
    }

    // 3) plain named controls.
    for (const el of qsa('input[name], select[name], textarea[name]', form)) {
      if (el.type === 'hidden') continue; // only the list inputs carry names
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
      if (!checked) continue;
      let value = checked.value;
      if (name === 'follow' && value === 'depth') {
        const depth = qs('[data-follow-depth]', form);
        const n = depth ? Number(depth.value) : NaN;
        if (!Number.isInteger(n) || n < 0 || n > 8) continue; // invalid → omit; server validates
        value = n;
      }
      patch[name] = value;
    }
    return patch;
  }

  /* ---------- field errors / status ---------- */

  function showFieldErrors(fields) {
    let first = null;
    for (const name of Object.keys(fields || {})) {
      const el = qs('.field-error[data-error-for="' + escAttr(name) + '"]');
      if (!el) continue;
      el.textContent = String(fields[name]);
      el.hidden = false;
      const wrap = el.closest('.admin-field');
      if (wrap) wrap.classList.add('field-invalid');
      if (!first) first = wrap || el;
    }
    if (first && first.scrollIntoView) first.scrollIntoView({ block: 'center' });
  }
  function clearFieldErrors(root) {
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

  async function savePatch(form, body) {
    setStatus('Saving…');
    try {
      const res = await postJson(form.action, body);
      if (res.ok && isJson(res)) {
        setStatus('Saved.');
        location.reload();
        return;
      }
      if (isJson(res)) {
        setStatus('');
        const data = await res.json().catch(() => ({}));
        showAlert(typeof data.error === 'string' ? data.error : 'Save failed.');
        showFieldErrors(data.fields);
        return;
      }
      // Non-JSON answer (e.g. an expired session bounced to the login page):
      // show the server-rendered page rather than a cryptic message.
      setStatus('');
      const html = await res.text().catch(() => '');
      if (html) renderPage(html);
      else showAlert('Save failed (HTTP ' + res.status + ').');
    } catch (e) {
      setStatus('');
      showAlert('Network error: ' + (e && e.message ? e.message : String(e)));
    }
  }

  /* ---------- forms ---------- */

  for (const form of qsa('form[data-admin-form]')) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();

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
          showAlert(typeof data.error === 'string' ? data.error : 'Incorrect password.');
          if (data.fields && data.fields.password) showFieldErrors({ password: data.fields.password });
          return;
        }
        const html = await res.text().catch(() => '');
        if (html) renderPage(html);
        return;
      }

      clearFieldErrors(form);
      showAlert('');
      await savePatch(form, { patch: collectPatch(form) });
    });
  }

  /* ---------- per-field reset (POST {patch:{field:null}}) ---------- */

  for (const btn of qsa('button[data-reset-field]')) {
    btn.addEventListener('click', () => {
      const form = btn.closest('form[data-admin-form]');
      if (!form) return;
      clearFieldErrors(form);
      showAlert('');
      savePatch(form, { patch: { [btn.dataset.resetField]: null } });
    });
  }

  /* ---------- chip lists ---------- */

  for (const list of qsa('.chip-list[data-field]')) {
    const input = qs('input[type="hidden"][name]', list);
    const ul = qs('.chip-list-items', list);
    const text = qs('.chip-input', list);
    const addBtn = qs('[data-chip-add]', list);
    if (!ul) continue;

    const sync = () => {
      if (!input) return;
      input.value = JSON.stringify(
        qsa('li.chip', ul).map((li) => {
          const v = chipValue(li);
          if (li.dataset) li.dataset.value = v;
          return v;
        }),
      );
    };

    const add = (raw) => {
      const v = String(raw == null ? '' : raw).trim();
      if (!v) return;
      if (qsa('li.chip', ul).some((li) => chipValue(li) === v)) {
        if (text) text.value = '';
        return;
      }
      const li = doc.createElement('li');
      li.className = 'chip';
      li.dataset.value = v;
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
      ul.appendChild(li);
      sync();
      if (text) text.value = '';
    };

    if (addBtn) addBtn.addEventListener('click', () => add(text ? text.value : ''));
    if (text) {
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
      if (li) li.remove();
      sync();
    });
    sync();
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
      try {
        await fetch('/admin/logout', {
          method: 'POST',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
        });
      } catch (e) {
        /* fall through to the redirect either way */
      }
      location.assign('/admin/login');
    });
  }

  const refresh = qs('button[data-admin-refresh]');
  if (refresh) refresh.addEventListener('click', () => location.reload());
})();

/* Lodestar report-broken snippet. Embed in any app page:
     <script src="http://localhost:4677/snippet.js" data-app="harborbikes"></script>
   or inline this file with window.LODESTAR_APP = "harborbikes" set first.
   It keeps the last 20 clicks and every console error. Alt+Shift+B (or the small "Broken?" tab) opens a one-line box;
   Send posts {app, route, element, note, state, console, actions} to Lodestar's /intake, which opens an incident and a
   draft regression check. Where the page can't reach the intake server, `transport` can be swapped for any function
   (window.__lodestarReport.transport = async payload => ...).
   No network call happens until the user presses Send. */
(function () {
  'use strict';
  if (window.__lodestarReport) return;
  const me = document.currentScript, APP = (me && me.dataset.app) || window.LODESTAR_APP || location.hostname;
  const URL_ = (me && me.src ? new URL('/intake', me.src).href : (window.LODESTAR_INTAKE || 'http://localhost:4677/intake'));
  const acts = [], errs = [];
  const sel = el => { if (!el || !el.closest) return null; const a = el.closest('[data-a],[data-ui],button,a,[role=button]'); if (!a) return null;
    if (a.dataset.a) return `[data-a="${a.dataset.a}"]${a.dataset.v ? `[data-v="${a.dataset.v}"]` : ''}`;
    if (a.id) return '#' + a.id; return a.tagName.toLowerCase() + (a.className && typeof a.className === 'string' ? '.' + a.className.trim().split(/\s+/).slice(0, 2).join('.') : ''); };
  let last = null;
  document.addEventListener('click', e => { const s = sel(e.target); if (!s || (e.target.closest && e.target.closest('#lodestar-rb'))) return;
    const el = e.target.closest('[data-a],[data-ui],button,a,[role=button]'); last = { selector: s, text: (el.innerText || '').trim().slice(0, 80), dataA: el.dataset.a || null, dataV: el.dataset.v || null };
    acts.push({ t: new Date().toISOString(), kind: 'click', sel: s, text: last.text, route: location.hash || location.pathname }); if (acts.length > 20) acts.shift(); }, true);
  const ce = console.error; console.error = function () { try { errs.push({ t: new Date().toISOString(), msg: [...arguments].map(String).join(' ').slice(0, 400) }); if (errs.length > 30) errs.shift(); } catch (x) {} return ce.apply(this, arguments); };
  window.addEventListener('error', e => errs.push({ t: new Date().toISOString(), msg: String(e.message || e).slice(0, 400) }));
  window.addEventListener('unhandledrejection', e => errs.push({ t: new Date().toISOString(), msg: 'unhandled: ' + String(e.reason && e.reason.message || e.reason).slice(0, 400) }));

  async function transport(payload) {
    const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    if (!r.ok) throw new Error('intake ' + r.status); return r.json();
  }
  const api = window.__lodestarReport = { transport, payload(note) {
    const st = typeof window.LODESTAR_STATE === 'function' ? (() => { try { return window.LODESTAR_STATE(); } catch (x) { return { error: String(x) }; } })() : null;
    return { app: APP, route: location.hash || location.pathname, url: location.href.split('?')[0], element: last, note, state: st, console: errs.slice(-15), actions: acts.slice(-12), ua: navigator.userAgent, at: new Date().toISOString() }; } };

  function box() {
    let b = document.getElementById('lodestar-rb'); if (b) { b.remove(); return; }
    b = document.createElement('div'); b.id = 'lodestar-rb';
    b.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#16181d;color:#fff;padding:10px;border-radius:8px;font:13px system-ui;box-shadow:0 6px 24px rgba(0,0,0,.3);display:flex;gap:6px;max-width:calc(100vw - 32px)';
    b.innerHTML = '<input placeholder="What did you expect?" style="flex:1;min-width:180px;font:inherit;padding:5px 8px;border-radius:5px;border:0"><button style="font:inherit;padding:5px 10px;border-radius:5px;border:0;background:#7d93ff;color:#fff">Send</button>';
    document.body.appendChild(b); const i = b.querySelector('input'); i.focus();
    const go = async () => { const p = api.payload(i.value.trim()); b.querySelector('button').disabled = true;
      try { const r = await (api.transport)(p); b.textContent = 'Reported: ' + (r.incident || 'sent') + '. A draft check was made.'; } catch (x) { b.textContent = 'Could not send (' + x.message + ').'; }
      setTimeout(() => b.remove(), 4000); };
    b.querySelector('button').onclick = go; i.onkeydown = e => { if (e.key === 'Enter') go(); if (e.key === 'Escape') b.remove(); };
  }
  document.addEventListener('keydown', e => { if (e.altKey && e.shiftKey && (e.key === 'B' || e.key === 'b' || e.code === 'KeyB')) { e.preventDefault(); box(); } });
  const tab = document.createElement('button'); tab.textContent = 'Broken?'; tab.title = 'Report something that did not work (Alt+Shift+B)';
  tab.style.cssText = 'position:fixed;right:0;bottom:84px;z-index:2147483646;writing-mode:vertical-rl;font:11px system-ui;padding:8px 3px;border:0;border-radius:6px 0 0 6px;background:#16181d;color:#fff;opacity:.35;cursor:pointer';
  tab.onmouseenter = () => tab.style.opacity = '1'; tab.onmouseleave = () => tab.style.opacity = '.35'; tab.onclick = box;
  (document.body ? Promise.resolve() : new Promise(r => document.addEventListener('DOMContentLoaded', r))).then(() => document.body.appendChild(tab));
})();

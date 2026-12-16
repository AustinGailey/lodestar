/*
 * <lodestar-course>: the course panel. One self-contained custom element (shadow DOM, no
 * dependencies, no external assets) where a human sees and sets the heading, the automation level
 * with its per-check modes, and the hold windows. Contract: docs/course-panel.md.
 *
 *   <lodestar-course inline></lodestar-course>      in the page flow
 *   window.LodestarCourse.open()                    slide-over drawer on any host page
 *
 * Attributes: `token` (else window.__WAR__.token), `api` (base URL, default ''), `inline`.
 * Methods: open(), close(), refresh().
 *
 * Everything shown comes from /api/settings, and item titles and notes are text other agents
 * wrote: nothing here builds markup from strings. Nodes are created one by one and text goes in as
 * text. The page CSP is nonce-based, so there are no inline handlers either.
 */
(() => {
  'use strict';
  if (typeof customElements === 'undefined' || customElements.get('lodestar-course')) return;

  const SVGNS = 'http://www.w3.org/2000/svg';
  const SNAPS = [0.5, 1, 2, 4, 8, 12, 24, 48, 72, 168, 336];
  const HOLD_KEYS = ['plan', 'merge', 'publish'];
  const HEADING_LISTS = ['pillars', 'theaters', 'types', 'milestones', 'include', 'exclude'];
  const PILLAR_COLORS = {
    'existing-systems': '#e2574c',
    'agility-accessibility': '#e8c14a',
    'risks-opportunities': '#35b56a',
    'golden-path': '#338ced',
    'security-stability': '#9887ef',
    governance: '#8fa3b8',
  };
  const THEATER_COLORS = {
    business: 'var(--t-business,#e76624)',
    platform: 'var(--t-platform,#338ced)',
    communities: 'var(--t-communities,#00a888)',
    social: 'var(--t-social,#e24d8b)',
  };
  const SPARE = ['#d9b45a', '#5fb0c9', '#c98a5f', '#8fc95f', '#c95fa8', '#7f8cf0'];
  const MODE_WORD = { human: 'human', hold: 'hold', auto: 'auto' };
  const MODE_LONG = { human: 'a human passes it', hold: 'agents wait out a hold window', auto: 'agents pass it' };

  /** Build an element. Text only ever goes in as text. */
  function make(ns, tag, attrs, kids) {
    const el = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v === null || v === undefined) continue;
      if (k === 'class') el.setAttribute('class', v);
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'on') for (const [evt, fn] of Object.entries(v)) el.addEventListener(evt, fn);
      else if (k === 'css') for (const [p, val] of Object.entries(v)) el.style.setProperty(p, val);
      else if (k === 'value' && !ns) el.value = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const h = (tag, attrs, ...kids) => make(null, tag, attrs, kids);
  const s = (tag, attrs, ...kids) => make(SVGNS, tag, attrs, kids);

  const colorOf = (group, name, i) =>
    group === 'pillars' ? PILLAR_COLORS[name] || SPARE[i % SPARE.length]
    : group === 'theaters' ? THEATER_COLORS[name] || SPARE[i % SPARE.length]
    : group === 'types' ? 'var(--gold,#d9b45a)'
    : 'var(--oracle,#9887ef)';

  function ago(iso) {
    const t = Date.parse(iso || '');
    if (Number.isNaN(t)) return '';
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    if (m < 60 * 36) return `${Math.round(m / 60)}h ago`;
    return `${Math.round(m / 1440)} days ago`;
  }
  function span(hours) {
    if (hours < 1) return `${Math.round(hours * 60)} min`;
    if (hours < 24) return `${+hours.toFixed(1)} h`;
    if (hours % 168 === 0) return hours === 168 ? '1 week' : `${hours / 168} weeks`;
    return hours === 24 ? '1 day' : `${+(hours / 24).toFixed(1)} days`;
  }
  const tick = (hours) => (hours < 1 ? `${hours * 60}m` : hours < 24 ? `${hours}h` : hours < 168 ? `${hours / 24}d` : `${hours / 168}w`);

  /** The editable copy of a heading: every list present, so the editor never checks for undefined. */
  function draftOf(heading) {
    const d = { note: heading?.note || '', max_effort: heading?.max_effort ?? null };
    for (const k of HEADING_LISTS) d[k] = [...(heading?.[k] || [])];
    return d;
  }
  /** What goes on the wire: a group with nothing chosen is left out (no filter on it). */
  function wireOf(d) {
    const out = {};
    if (d.note.trim()) out.note = d.note.trim();
    for (const k of HEADING_LISTS) if (d[k].length) out[k] = [...d[k]];
    if (d.max_effort !== null) out.max_effort = d.max_effort;
    return out;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const ICONS = {
    human: () => [s('circle', { cx: 12, cy: 8, r: 3.6 }), s('path', { d: 'M4.5 20c0-4.2 3.3-6.8 7.5-6.8s7.5 2.6 7.5 6.8' })],
    hold: () => [s('circle', { cx: 12, cy: 12, r: 8 }), s('path', { d: 'M12 7.5V12l3.2 2' })],
    auto: () => [s('path', { d: 'M13.2 2.5 5.5 13.6h5.6L10 21.5l8.5-11.6h-5.8z' })],
  };
  const icon = (mode) => s('svg', { viewBox: '0 0 24 24', class: 'ico', 'aria-hidden': 'true' }, (ICONS[mode] || ICONS.human)());

  const CSS = `
:host{
  --_bg:var(--bg,#0a0d12);--_surface:var(--surface,#11161e);--_surface2:var(--surface-2,#161c26);
  --_line:var(--line,#232b38);--_line2:var(--line-2,#2f3a4a);
  --_ink:var(--ink,#e8ecf2);--_mute:var(--mute,#97a1b0);--_faint:var(--faint,#5f6a7a);
  --_gold:var(--gold,#d9b45a);--_oracle:var(--oracle,#9887ef);
  --_good:var(--good,#0aac23);--_warning:var(--warning,#fbb315);--_serious:var(--serious,#f18a59);--_critical:var(--critical,#dc3c3d);
  --_font:var(--font,ui-sans-serif,-apple-system,"Inter","Segoe UI",system-ui,sans-serif);
  --_mono:var(--mono,ui-monospace,"SF Mono","JetBrains Mono",Menlo,monospace);
  --_serif:var(--serif,"Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif);
  --m-human:var(--_gold);--m-hold:var(--_serious);--m-auto:#35c46a;
  color-scheme:dark;color:var(--_ink);font:14px/1.45 var(--_font);text-align:left;
}
:host(:not([inline])){position:fixed;inset:0;z-index:1000;display:none}
:host(:not([inline])[open]){display:block}
:host([inline]){display:block;container-type:inline-size}
*{box-sizing:border-box}
button,input{font:inherit;color:inherit}
button{cursor:pointer}
button:disabled,input:disabled{cursor:not-allowed}
:focus{outline:none}
:focus-visible{outline:2px solid var(--_gold);outline-offset:2px;border-radius:6px}
.scrim{position:absolute;inset:0;background:#000a;opacity:0;transition:opacity .2s ease}
.panel{background:var(--_surface);display:flex;flex-direction:column;min-width:0}
:host(:not([inline])) .panel{position:absolute;top:0;right:0;bottom:0;width:min(520px,100vw);border-left:1px solid var(--_line2);box-shadow:-24px 0 60px #000a;transform:translateX(100%);transition:transform .22s cubic-bezier(.2,.8,.2,1)}
:host(.in) .scrim{opacity:1}
:host(.in) .panel{transform:none}
:host([inline]) .panel{border:1px solid var(--_line);border-radius:14px;overflow:clip}
:host([inline]) .scrim,:host([inline]) .x{display:none}

.hd{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid var(--_line);background:linear-gradient(180deg,#ffffff06,transparent)}
.hd .rose{width:34px;height:34px;flex:none}
.hd h2{margin:0;font:400 20px/1.1 var(--_serif);letter-spacing:.04em}
.hd .sub{font-size:12.5px;color:var(--_mute);margin-top:2px;overflow-wrap:anywhere}
.hd .grow{flex:1;min-width:0}
.badge{font:600 10.5px/1 var(--_mono);letter-spacing:.1em;padding:5px 7px;border-radius:4px;border:1px solid var(--_line2);text-transform:uppercase;white-space:nowrap;color:var(--_mute)}
.badge.demo{border-color:var(--_warning);color:var(--_warning)}
.x{border:1px solid var(--_line2);background:var(--_surface2);border-radius:7px;width:30px;height:30px;line-height:1;flex:none}
.x:hover{border-color:var(--_gold)}
.notice{display:flex;gap:9px;align-items:flex-start;margin:12px 18px 0;padding:9px 12px;border:1px solid #6b5a1a;background:#261f0c;border-radius:8px;color:#ffe2a0;font-size:12.5px;overflow-wrap:anywhere}
.notice.in{margin:0 0 12px}
.notice svg{width:15px;height:15px;flex:none;margin-top:1px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}

.body{min-height:0;flex:1}
:host(:not([inline])) .body{overflow:auto;overscroll-behavior:contain}
.sec{padding:16px 18px 18px;border-top:1px solid var(--_line)}
.col>.sec:first-child{border-top:0}
.sh{display:flex;align-items:baseline;gap:10px;margin:0 0 12px}
.sh h3{margin:0;font:600 12px/1 var(--_font);letter-spacing:.14em;text-transform:uppercase;color:var(--_mute)}
.sh .meta{margin-left:auto;font-size:12px;color:var(--_faint);text-align:right;overflow-wrap:anywhere}
.dirty{font:600 10.5px/1 var(--_mono);letter-spacing:.08em;text-transform:uppercase;color:#16120a;background:var(--_gold);padding:4px 6px;border-radius:3px;white-space:nowrap}
.state{display:grid;place-items:center;gap:12px;padding:56px 24px;text-align:center;color:var(--_mute)}
.state b{color:var(--_ink);font:400 17px var(--_serif)}
.spin{width:26px;height:26px;border-radius:50%;border:2px solid var(--_line2);border-top-color:var(--_gold);animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}

/* compass */
.course{display:grid;grid-template-columns:168px minmax(0,1fr);gap:16px;align-items:center;padding:12px;border:1px solid var(--_line);border-radius:12px;background:radial-gradient(120% 140% at 0% 50%,#16202e 0%,var(--_bg) 62%)}
.compass{width:168px;height:168px;display:block}
.compass .seg{stroke:var(--_bg);stroke-width:1.2;transition:fill-opacity .2s,fill .2s}
.compass .seg.off{fill:#1a212c!important;fill-opacity:1}
.compass .seg.on{fill-opacity:.92}
.compass .seg.loose{fill-opacity:.42}
.compass .tk{stroke:var(--_line2);stroke-width:1}
.compass .tk.major{stroke:var(--_mute);stroke-width:1.4}
.compass text{font-family:var(--_font);fill:var(--_ink);text-anchor:middle}
.compass .cap{font:600 6.5px var(--_font);letter-spacing:.14em;fill:var(--_faint)}
.compass .big{font:600 17px var(--_serif)}
.readout{display:grid;grid-template-columns:auto minmax(0,1fr);gap:5px 10px;font-size:12.5px;align-content:center}
.readout dt{font:600 10px/1.7 var(--_font);letter-spacing:.1em;text-transform:uppercase;color:var(--_faint);white-space:nowrap}
.readout dd{margin:0;display:flex;flex-wrap:wrap;gap:2px 9px;min-width:0}
.readout .all{color:var(--_mute)}
.tok{display:inline-flex;align-items:center;gap:5px;min-width:0;overflow-wrap:anywhere}
.dot{width:8px;height:8px;border-radius:50%;background:var(--c,var(--_gold));flex:none;display:inline-block}
.line{margin:10px 2px 0;font:italic 13.5px/1.45 var(--_serif);color:#d8d2f4;overflow-wrap:anywhere}

/* editor */
.field{margin-top:14px}
.lab{display:flex;align-items:baseline;gap:8px;margin:0 0 6px;font:600 11px/1.2 var(--_font);letter-spacing:.08em;text-transform:uppercase;color:var(--_mute)}
.lab .hint{font:400 12px/1.2 var(--_font);letter-spacing:0;text-transform:none;color:var(--_faint);margin-left:auto;text-align:right}
.txt{width:100%;background:var(--_bg);border:1px solid var(--_line2);border-radius:8px;padding:8px 11px}
.txt:focus{border-color:var(--_gold)}
.txt::placeholder{color:var(--_faint)}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--_line2);background:transparent;color:var(--_mute);border-radius:999px;padding:4px 10px 4px 8px;font-size:12.5px;max-width:100%;transition:background .15s,border-color .15s,color .15s}
.chip .dot{opacity:.35}
.chip:hover:not(:disabled){border-color:var(--_mute)}
.chip[aria-pressed="true"]{background:color-mix(in srgb,var(--c,var(--_gold)) 16%,transparent);border-color:var(--c,var(--_gold));color:var(--_ink)}
.chip[aria-pressed="true"] .dot{opacity:1}
.chip:disabled{opacity:.6}
.segc{display:inline-flex;border:1px solid var(--_line2);border-radius:8px;overflow:hidden;max-width:100%}
.segc button{border:0;border-left:1px solid var(--_line2);background:transparent;color:var(--_mute);padding:5px 0;min-width:40px;font:12.5px var(--_mono)}
.segc button:first-child{border-left:0}
.segc button:hover:not(:disabled){color:var(--_ink)}
.segc button[aria-checked="true"]{background:var(--_gold);color:#16120a;font-weight:600}
.segc button:focus-visible{outline-offset:-2px}
.segc button:disabled{opacity:.6}
.pick{position:relative}
.picked{display:flex;flex-direction:column;gap:5px;margin-bottom:6px}
.pc{display:flex;align-items:center;gap:8px;border:1px solid var(--_line);background:var(--_surface2);border-radius:8px;padding:5px 6px 5px 9px;min-width:0}
.pc .n{font:600 10.5px var(--_mono);color:var(--_gold);width:14px;flex:none}
.pc.never .n{color:var(--_critical)}
.id{font:12px var(--_mono);color:var(--_mute);white-space:nowrap;flex:none}
.ttl{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13px}
.pc .bad{font:600 10px var(--_mono);color:#ffc09e;white-space:nowrap}
.mini{border:1px solid transparent;background:none;color:var(--_mute);border-radius:5px;width:22px;height:22px;line-height:1;padding:0;flex:none;font-size:12px}
.mini:hover:not(:disabled){border-color:var(--_line2);color:var(--_ink)}
.mini:disabled{opacity:.35}
.opts{position:absolute;z-index:5;left:0;right:0;top:calc(100% + 4px);margin:0;padding:4px;list-style:none;background:#0d1219;border:1px solid var(--_line2);border-radius:9px;box-shadow:0 14px 34px #000c;max-height:248px;overflow:auto}
.opts li{display:flex;gap:9px;align-items:baseline;padding:6px 8px;border-radius:6px;cursor:pointer;min-width:0}
.opts li[aria-selected="true"]{background:var(--_surface2);box-shadow:inset 2px 0 0 var(--_gold)}
.opts .st{font:10px var(--_mono);color:var(--_faint);white-space:nowrap}
.opts .none{color:var(--_faint);cursor:default;font-style:italic}

/* picks */
.next{margin-top:16px;border:1px solid var(--_line);border-radius:12px;overflow:hidden;background:var(--_bg)}
.next .nh{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid var(--_line);font:600 11px/1 var(--_font);letter-spacing:.1em;text-transform:uppercase;color:var(--_mute)}
.next .nh .live{margin-left:auto;font:400 11.5px var(--_font);letter-spacing:0;text-transform:none;color:var(--_faint)}
.next ol{margin:0;padding:0;list-style:none}
.next li{display:grid;grid-template-columns:16px 72px minmax(0,1fr) auto 34px 38px;gap:8px;align-items:baseline;padding:6px 12px;border-top:1px solid #ffffff08}
.next li:first-child{border-top:0}
.next .rk{font:11px var(--_mono);color:var(--_faint)}
.next .num{font:11.5px var(--_mono);color:var(--_mute);text-align:right;white-space:nowrap}
.next .num b{color:var(--_ink);font-weight:500}
.via{font:600 9.5px/1 var(--_mono);letter-spacing:.06em;text-transform:uppercase;padding:3px 5px;border-radius:3px;white-space:nowrap}
.via.selected{background:#3a2e10;color:#ffd77a}.via.pinned{background:#261f4a;color:#c5baff}.via.heading{background:#10301a;color:#8fe3a0}.via.any{background:#1b2330;color:var(--_mute)}
.next .cols{display:grid;grid-template-columns:16px 72px minmax(0,1fr) auto 34px 38px;gap:8px;padding:5px 12px 0;font:600 9.5px var(--_font);letter-spacing:.1em;text-transform:uppercase;color:var(--_faint)}
.next .cols span:nth-child(n+5){text-align:right}
.next .foot{padding:8px 12px;border-top:1px solid var(--_line);font-size:12.5px;color:var(--_mute);display:flex;gap:8px;align-items:center}
.next .foot b{color:var(--_ink);font-variant-numeric:tabular-nums}
.next .empty{padding:16px 12px;color:var(--_faint);font:italic 13.5px var(--_serif);text-align:center}
.next.stale ol{opacity:.55}

.acts{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:14px}
.acts .sp{flex:1}
.btn{border:1px solid var(--_line2);background:var(--_surface2);border-radius:7px;padding:6px 12px;font-size:12.5px;white-space:nowrap}
.btn:hover:not(:disabled){border-color:var(--_gold)}
.btn.primary{background:var(--_gold);border-color:var(--_gold);color:#16120a;font-weight:600}
.btn:disabled{opacity:.45}

/* dial */
.dial{position:relative;display:grid;grid-auto-flow:column;grid-auto-columns:1fr;padding:22px 0 0}
.dial .ends{position:absolute;top:0;left:0;right:0;display:flex;justify-content:space-between;font:600 9.5px var(--_font);letter-spacing:.12em;text-transform:uppercase;color:var(--_faint)}
.stop{position:relative;border:0;background:none;padding:0 2px;display:flex;flex-direction:column;align-items:center;gap:7px;color:var(--_mute);min-width:0}
.stop::before{content:"";position:absolute;top:12px;right:50%;width:100%;height:4px;background:var(--_line2);border-radius:2px}
.stop:first-of-type::before{display:none}
.stop.lit::before{background:linear-gradient(90deg,color-mix(in srgb,var(--_gold) 55%,transparent),var(--_gold))}
.stop .knob{position:relative;z-index:1;width:28px;height:28px;border-radius:50%;border:2px solid var(--_line2);background:var(--_surface);display:grid;place-items:center;font:600 11px var(--_mono);color:var(--_faint);transition:transform .15s,box-shadow .15s}
.stop.lit .knob{border-color:var(--_gold);color:var(--_gold)}
.stop[aria-checked="true"] .knob{background:var(--_gold);color:#16120a;transform:scale(1.18);box-shadow:0 0 0 5px color-mix(in srgb,var(--_gold) 22%,transparent),0 0 22px -2px var(--_gold)}
.stop .nm{font-size:12.5px;white-space:nowrap}
.stop[aria-checked="true"] .nm{color:var(--_ink);font-weight:600}
.stop .tag{font:600 9px/1 var(--_mono);letter-spacing:.08em;text-transform:uppercase;color:var(--_faint);height:9px;white-space:nowrap}
.stop:hover:not(:disabled) .knob{border-color:var(--_gold)}
.stop:disabled .nm{color:var(--_faint)}.stop:disabled[aria-checked="true"] .nm{color:var(--_ink)}
.info{margin:10px 0 0;padding:9px 12px;border-left:2px solid var(--_gold);background:var(--_bg);border-radius:0 8px 8px 0;font-size:13px;color:var(--_ink);overflow-wrap:anywhere}
.info b{font-weight:600;color:var(--_gold);text-transform:capitalize}

/* pipeline */
.pipe{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;margin-top:18px}
.node{position:relative;border:0;background:none;padding:0 1px;display:flex;flex-direction:column;align-items:center;gap:5px;min-width:0;--mc:var(--m-human)}
.node[data-mode="hold"]{--mc:var(--m-hold)}.node[data-mode="auto"]{--mc:var(--m-auto)}
.node::before{content:"";position:absolute;top:21px;right:calc(50% + 24px);width:calc(100% - 48px);height:2px;background:var(--_line2)}
.node::after{content:"";position:absolute;top:17px;right:calc(50% + 23px);border:5px solid transparent;border-left-color:var(--_line2);border-right:0}
.node:first-of-type::before,.node:first-of-type::after{display:none}
.node .ring{width:44px;height:44px;border-radius:50%;border:2px solid var(--mc);background:color-mix(in srgb,var(--mc) 14%,var(--_surface));display:grid;place-items:center;transition:transform .15s,background .2s,border-color .2s}
.node:hover:not(:disabled) .ring{transform:scale(1.07)}
.ico{width:21px;height:21px;fill:none;stroke:var(--mc,currentColor);stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.node[data-mode="auto"] .ico{fill:var(--mc);stroke-width:1}
.node .nm{font-size:12.5px;font-weight:600;color:var(--_ink)}
.node .md{font:600 10px/1 var(--_mono);letter-spacing:.08em;text-transform:uppercase;color:var(--mc)}
.node .ov{font:600 8.5px/1 var(--_mono);letter-spacing:.06em;text-transform:uppercase;color:#16120a;background:var(--_ink);padding:2px 4px;border-radius:3px;visibility:hidden}
.node.over .ov{visibility:visible}
.node.over .ring{box-shadow:0 0 0 3px var(--_surface),0 0 0 4px var(--_ink)}
.node:disabled{opacity:.8}
.legend{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:12px;font-size:12px;color:var(--_mute)}
.legend span{display:inline-flex;align-items:center;gap:5px}
.legend .ico{width:14px;height:14px}
.why{margin:8px 0 0;font-size:12.5px;color:var(--_mute);min-height:2.9em;overflow-wrap:anywhere}
.why b{color:var(--_ink)}

/* hold windows */
.holds{display:grid;gap:14px}
.hold{display:grid;grid-template-columns:74px minmax(0,1fr) 108px;gap:12px;align-items:start;--hc:var(--m-hold)}
.hold.idle{--hc:var(--_faint)}
.hold .who b{display:block;font-size:13px;font-weight:600}
.hold .who span{font:600 9.5px/1 var(--_mono);letter-spacing:.06em;text-transform:uppercase;color:var(--hc);white-space:nowrap}
.hold.idle .who b{color:var(--_mute)}
.rng{position:relative;padding-bottom:15px}
input[type=range]{-webkit-appearance:none;appearance:none;display:block;width:100%;height:18px;margin:0;background:none}
input[type=range]::-webkit-slider-runnable-track{height:8px;border-radius:4px;background:linear-gradient(90deg,var(--hc) var(--p,0%),var(--_line2) var(--p,0%))}
input[type=range]::-moz-range-track{height:8px;border-radius:4px;background:linear-gradient(90deg,var(--hc) var(--p,0%),var(--_line2) var(--p,0%))}
input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;margin-top:-4px;border-radius:50%;background:var(--_ink);border:3px solid var(--hc)}
input[type=range]::-moz-range-thumb{width:10px;height:10px;border-radius:50%;background:var(--_ink);border:3px solid var(--hc)}
.hold.idle input[type=range]{opacity:.7}
.ticks{position:absolute;left:8px;right:8px;bottom:0;height:12px;font:9.5px var(--_mono);color:var(--_faint)}
.ticks span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.ticks span.at{color:var(--_ink)}
.hrs{display:flex;align-items:center;gap:6px}
.hrs input{width:62px;background:var(--_bg);border:1px solid var(--_line2);border-radius:7px;padding:4px 6px;font:13px var(--_mono);text-align:right}
.hrs input:focus{border-color:var(--_gold)}
.hrs span{font-size:12px;color:var(--_mute)}
.hold .hum{grid-column:3;margin-top:-22px;min-height:0;font-size:11.5px;color:var(--_faint);white-space:nowrap}

.toast{position:sticky;bottom:0;z-index:6;margin:0;padding:0 14px 14px;pointer-events:none}
:host(:not([inline])) .toast{position:static;padding-top:10px;border-top:1px solid var(--_line)}
.toast:empty,.hum:empty{display:none}
.notice.top{margin-bottom:12px}
.toast>div{pointer-events:auto;display:flex;gap:10px;align-items:flex-start;background:#10161f;border:1px solid var(--_line2);border-left:3px solid var(--_good);border-radius:8px;padding:9px 8px 9px 13px;font-size:13px;box-shadow:0 10px 30px #000c;white-space:pre-wrap;overflow-wrap:anywhere;animation:rise .18s ease}
.toast>div.bad{border-left-color:var(--_critical)}
.toast p{margin:0;flex:1;min-width:0}
@keyframes rise{from{transform:translateY(8px);opacity:0}}

@container (min-width:900px){
  .body{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
  .col+.col{border-left:1px solid var(--_line)}
  .sec{padding:20px 22px 22px}
  .hd{padding:16px 22px}
}
@media (max-width:420px){
  .course{grid-template-columns:minmax(0,1fr);justify-items:center}
  .hold{grid-template-columns:minmax(0,1fr) 108px}.hold .who{grid-column:1/-1}.hold .hum{grid-column:2}
  .next li,.next .cols{grid-template-columns:16px 64px minmax(0,1fr) auto}
  .next li .num,.next .cols span:nth-child(n+5){display:none}
}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;animation:none!important}}
`;

  class LodestarCourse extends HTMLElement {
    static get observedAttributes() { return ['inline']; }

    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this.view = null;          // last SettingsView from the server
      this.h = null;             // heading being edited
      this.a = null;             // automation being edited: { level, checks, hold }
      this.preview = null;       // { picks, offCourse, line, unknown } for the heading being edited
      this.status = 'idle';      // idle | loading | ready | error
      this.error = '';
      this.busy = null;          // 'heading' | 'autonomy' while saving
      this.toast = null;
      this.focusNode = null;     // which pipeline node's explanation is showing
      this._seq = 0;
      this._onKey = (e) => this.onKey(e);
    }

    get inline() { return this.hasAttribute('inline'); }
    get token() { return this.getAttribute('token') || window.__WAR__?.token || null; }
    get canSet() { return !!this.view?.canSet && !this.busy; }

    connectedCallback() {
      if (!this.shadowRoot.firstChild) {
        this.shadowRoot.append(h('style', { text: CSS }));
        this.$scrim = h('div', { class: 'scrim', on: { click: () => this.close() } });
        this.$panel = h('aside', { class: 'panel' });
        this.shadowRoot.append(this.$scrim, this.$panel);
        this.shadowRoot.addEventListener('keydown', (e) => this.trap(e));
      }
      this.paint();
      if (this.inline) this.refresh();
    }
    disconnectedCallback() { document.removeEventListener('keydown', this._onKey); }
    attributeChangedCallback() { if (this.$panel) { this.paint(); if (this.inline && this.status === 'idle') this.refresh(); } }

    // ── public API ──
    open() {
      if (this.inline) { this.scrollIntoView({ block: 'start' }); return; }
      if (this.hasAttribute('open')) return;
      this._return = document.activeElement;
      this.setAttribute('open', '');
      document.addEventListener('keydown', this._onKey);
      this.paint();
      // Next frame, so the slide-in has a starting position to move from.
      requestAnimationFrame(() => { this.classList.add('in'); this.shadowRoot.querySelector('.x')?.focus(); });
      if (!this.headingDirty() && !this.autonomyDirty()) this.refresh();
    }
    close() {
      if (this.inline || !this.hasAttribute('open')) return;
      this.classList.remove('in');
      this.removeAttribute('open');
      document.removeEventListener('keydown', this._onKey);
      const back = this._return;
      this._return = null;
      if (back && back.isConnected && typeof back.focus === 'function') back.focus();
    }
    async refresh() {
      if (!this.view) { this.status = 'loading'; this.paint(); }
      try {
        const view = await this.call('GET', '/api/settings');
        this.adopt(view, { keepEdits: this.status === 'ready' && (this.headingDirty() || this.autonomyDirty()) });
        this.status = 'ready';
      } catch (e) {
        if (this.view) this.say(`Could not refresh: ${e.message}`, true);
        else { this.status = 'error'; this.error = e.message; }
      }
      this.paint();
    }

    // ── data ──
    async call(method, path, body) {
      const headers = { accept: 'application/json' };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (this.token) headers['x-war-token'] = this.token;
      let res;
      try {
        res = await fetch((this.getAttribute('api') || '') + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      } catch {
        throw new Error('the Observatory server did not answer');
      }
      let data = null;
      try { data = await res.json(); } catch { /* not JSON: reported below */ }
      if (!res.ok || !data || data.ok === false) throw new Error(data?.message || `the server answered ${res.status}`);
      return data;
    }
    adopt(view, { keepEdits = false } = {}) {
      this.view = view;
      if (keepEdits) return;
      this.h = draftOf(view.heading.heading);
      this.a = { level: view.autonomy.level, checks: { ...view.autonomy.checks }, hold: { ...view.autonomy.hold } };
      this.preview = null;
    }
    headingDirty() { return !!this.view && !same(wireOf(this.h), wireOf(draftOf(this.view.heading.heading))); }
    autonomyDirty() {
      if (!this.view) return false;
      const now = this.view.autonomy;
      return this.a.level !== now.level || !same(this.a.checks, { ...this.a.checks, ...now.checks }) || HOLD_KEYS.some((k) => this.a.hold[k] !== now.hold[k]);
    }
    presetOf(level) { return this.view.options.levels.find((l) => l.id === level)?.preset || {}; }
    overrides() {
      const preset = this.presetOf(this.a.level);
      return Object.fromEntries(Object.entries(this.a.checks).filter(([c, m]) => preset[c] !== m));
    }

    schedulePreview() {
      clearTimeout(this._previewTimer);
      this._pending = true;
      this.paintPicks();
      this._previewTimer = setTimeout(() => this.runPreview(), 250);
    }
    async runPreview() {
      const seq = ++this._seq;
      try {
        const out = await this.call('POST', '/api/settings/preview', { heading: wireOf(this.h) });
        if (seq !== this._seq) return;
        this.preview = out;
        this.previewError = '';
      } catch (e) {
        if (seq !== this._seq) return;
        this.previewError = e.message;
      }
      this._pending = false;
      this.paintPicks();
      this.paintCourse();
    }
    async save(kind, path, body) {
      if (this.busy) return;
      this.busy = kind;
      this.paint();
      try {
        const out = await this.call('POST', path, body);
        this.busy = null;
        if (out.settings) {
          // Keep the other section's unsaved edits: saving the heading must not drop a half-set dial.
          const keepH = kind === 'autonomy' && this.headingDirty() ? this.h : null;
          const keepA = kind === 'heading' && this.autonomyDirty() ? this.a : null;
          this.adopt(out.settings);
          if (keepH) { this.h = keepH; this.schedulePreview(); }
          if (keepA) this.a = keepA;
        }
        this.say(out.message || 'Saved.', false);
        this.dispatchEvent(new CustomEvent('lodestar-course-change', { bubbles: true, composed: true, detail: { kind } }));
      } catch (e) {
        this.busy = null;
        this.say(e.message, true);
      }
      this.paint();
    }
    say(text, bad) {
      clearTimeout(this._toastTimer);
      this.toast = { text, bad };
      if (!bad) this._toastTimer = setTimeout(() => { this.toast = null; this.paintToast(); }, 6000);
      this.paintToast();
    }

    // ── keyboard ──
    onKey(e) {
      if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); this.close(); }
    }
    trap(e) {
      if (e.key !== 'Tab' || this.inline) return;
      const all = [...this.$panel.querySelectorAll('button:not([disabled]),input:not([disabled]),[tabindex="0"]')].filter((el) => el.tabIndex >= 0);
      if (!all.length) return;
      const at = all.indexOf(this.shadowRoot.activeElement);
      if (e.shiftKey && at <= 0) { e.preventDefault(); all.at(-1).focus(); }
      else if (!e.shiftKey && at === all.length - 1) { e.preventDefault(); all[0].focus(); }
    }
    /** Arrow keys inside a radio group; `pick(i)` selects and repaints. */
    roving(e, i, n, pick) {
      const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      const to = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : step ? Math.min(n - 1, Math.max(0, i + step)) : null;
      if (to === null) return;
      e.preventDefault();
      if (to !== i) pick(to);
    }

    // ── painting ──
    /** Repaint everything, keeping focus (by `data-k`), the caret and the scroll position. */
    paint() {
      if (!this.$panel) return;
      const active = this.shadowRoot.activeElement;
      const key = active?.dataset?.k;
      const caret = key && active.tagName === 'INPUT' && active.type === 'text' ? [active.selectionStart, active.selectionEnd] : null;
      const scroll = this.$body?.scrollTop || 0;

      const drawer = !this.inline;
      this.$panel.setAttribute('aria-label', 'Course: heading, automation level and hold windows');
      if (drawer) { this.$panel.setAttribute('role', 'dialog'); this.$panel.setAttribute('aria-modal', 'true'); }
      else { this.$panel.setAttribute('role', 'region'); this.$panel.removeAttribute('aria-modal'); }

      this.$body = h('div', { class: 'body' });
      this.$toast = h('div', { class: 'toast', 'aria-live': 'polite' });
      const reason = this.view?.canSetReason;
      this.$panel.replaceChildren(...[
        this.header(),
        reason ? h('div', { class: 'notice top', role: 'note' }, warnIcon(), h('span', { text: reason })) : null,
        this.$body,
        this.$toast,
      ].filter(Boolean));
      if (this.status === 'ready' || this.view) {
        this.$body.append(h('div', { class: 'col' }, this.headingSection()), h('div', { class: 'col' }, this.automationSection(), this.holdSection()));
      } else if (this.status === 'error') {
        this.$body.append(h('div', { class: 'state', role: 'alert' },
          h('b', { text: 'The course is out of reach' }),
          h('span', { text: this.error }),
          h('button', { class: 'btn', 'data-k': 'retry', on: { click: () => { this.status = 'loading'; this.paint(); this.refresh(); } } }, 'Try again')));
      } else {
        this.$body.append(h('div', { class: 'state', role: 'status' }, h('div', { class: 'spin' }), h('span', { text: 'Reading the course…' })));
      }
      this.paintToast();
      this.$body.scrollTop = scroll;
      if (key) {
        const again = this.$panel.querySelector(`[data-k="${CSS_ESCAPE(key)}"]`);
        if (again && !again.disabled) {
          again.focus({ preventScroll: true });
          if (caret) try { again.setSelectionRange(caret[0], caret[1]); } catch { /* not a text field any more */ }
        }
      }
    }

    header() {
      const v = this.view;
      let sub = '';
      if (v) {
        const hd = v.heading;
        sub = hd.source === 'bus' ? `Heading set by ${hd.setBy || 'a human'}${hd.setAt ? ` · ${ago(hd.setAt)}` : ''}`
          : hd.source === 'file' ? 'Heading from lodestar.yaml'
          : 'Open water: no heading set';
      }
      return h('header', { class: 'hd' },
        rose(),
        h('div', { class: 'grow' }, h('h2', { text: 'Course' }), sub ? h('div', { class: 'sub', text: sub }) : null),
        v?.demo ? h('span', { class: 'badge demo', title: 'Demo mode: changes are kept in memory only', text: 'demo' }) : null,
        v && !v.canSet ? h('span', { class: 'badge', text: 'read-only' }) : null,
        h('button', { class: 'x', 'data-k': 'close', 'aria-label': 'Close the course panel', on: { click: () => this.close() } }, '✕'),
      );
    }

    // ── heading ──
    headingSection() {
      const v = this.view, d = this.h, off = !this.canSet;
      const groups = [
        ['pillars', 'Pillars', v.options.pillars],
        ['theaters', 'Theaters', v.options.theaters],
        ['types', 'Types', v.options.types],
        ['milestones', 'Milestones', [...new Set([...v.options.milestones, ...d.milestones])]],
      ];
      const efforts = [...new Set([...v.options.efforts, ...(d.max_effort !== null ? [d.max_effort] : [])])].sort((x, y) => x - y);
      const effortChoices = [...efforts, null];
      const setEffort = (i) => { d.max_effort = effortChoices[i]; this.edited('effort-' + (effortChoices[i] ?? 'any')); };

      this.$course = h('div', {});
      this.$picks = h('div', {});
      this.$headState = h('span', {});
      this.$headActs = h('div', { class: 'acts' });
      const sec = h('section', { class: 'sec', 'aria-labelledby': 'h-heading' },
        h('div', { class: 'sh' }, h('h3', { id: 'h-heading', text: 'Heading' }), this.$headState,
          h('span', { class: 'meta', text: v.heading.source === 'bus' ? 'set on the bus' : v.heading.source === 'file' ? 'lodestar.yaml' : 'open water' })),
        !v.heading.selectAuto ? h('div', { class: 'notice in', role: 'note' }, warnIcon(),
          h('span', { text: 'At this automation level a human selects work. The heading only takes over at autopilot or full; until then this list is what it would pick.' })) : null,
        this.$course,
        h('div', { class: 'field' },
          h('label', { class: 'lab', for: 'note' }, 'Note', h('span', { class: 'hint', text: 'the direction in your words' })),
          h('input', { class: 'txt', id: 'note', 'data-k': 'note', type: 'text', maxlength: 400, autocomplete: 'off', placeholder: 'e.g. Ship the client pilot before anything else', value: d.note, disabled: off,
            on: { input: (e) => { d.note = e.target.value; this.paintHeadState(); this.schedulePreview(); } } })),
        groups.map(([key, label, names]) => names.length ? h('div', { class: 'field' },
          h('div', { class: 'lab', id: `l-${key}` }, label, h('span', { class: 'hint', text: d[key].length ? `${d[key].length} of ${names.length} on course` : 'none chosen = no filter' })),
          h('div', { class: 'chips', role: 'group', 'aria-labelledby': `l-${key}` }, names.map((name, i) =>
            h('button', { class: 'chip', type: 'button', 'data-k': `${key}:${name}`, 'aria-pressed': d[key].includes(name) ? 'true' : 'false', disabled: off, css: { '--c': colorOf(key, name, i) },
              on: { click: () => { d[key] = d[key].includes(name) ? d[key].filter((x) => x !== name) : names.filter((x) => x === name || d[key].includes(x)); this.edited(); } } },
              h('span', { class: 'dot' }), h('span', { text: name }))))) : null),
        h('div', { class: 'field' },
          h('div', { class: 'lab', id: 'l-effort' }, 'Effort cap', h('span', { class: 'hint', text: d.max_effort === null ? 'any size of job' : `jobs up to ${d.max_effort} points` })),
          h('div', { class: 'segc', role: 'radiogroup', 'aria-labelledby': 'l-effort' }, effortChoices.map((p, i) => {
            const on = d.max_effort === p;
            return h('button', { type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false', tabindex: on ? 0 : -1, 'data-k': `effort-${p ?? 'any'}`, disabled: off, text: p === null ? 'any' : `≤${p}`,
              on: { click: () => setEffort(i), keydown: (e) => this.roving(e, i, effortChoices.length, setEffort) } });
          }))),
        this.picker('include', 'Pick first', 'pinned, in this order'),
        this.picker('exclude', 'Never pick', 'the heading skips these'),
        this.$picks,
        this.$headActs,
      );
      this.paintCourse();
      this.paintPicks();
      this.paintHeadState();
      return sec;
    }
    /** A heading edit that changes structure: repaint, then ask the server what agents would pick. */
    edited(focusKey) {
      this.paint();
      if (focusKey) this.$panel.querySelector(`[data-k="${CSS_ESCAPE(focusKey)}"]`)?.focus({ preventScroll: true });
      this.schedulePreview();
    }

    picker(key, label, hint) {
      const v = this.view, d = this.h, off = !this.canSet;
      const items = v.options.items;
      const unknown = new Set([...(v.heading.unknown || []), ...(this.preview?.unknown || [])]);
      const never = key === 'exclude';
      const listId = `opts-${key}`;
      let matches = [], at = 0;
      const input = h('input', { class: 'txt', type: 'text', 'data-k': `add-${key}`, role: 'combobox', 'aria-expanded': 'false', 'aria-controls': listId, 'aria-autocomplete': 'list', 'aria-label': `${label}: find an item by id or title`,
        autocomplete: 'off', spellcheck: 'false', placeholder: 'Find an item by id or title…', disabled: off });
      const list = h('ul', { class: 'opts', id: listId, role: 'listbox', hidden: true });
      const add = (id) => {
        d[key] = [...d[key], id];
        // An item is pinned or skipped, never both: the newer choice wins.
        const other = never ? 'include' : 'exclude';
        d[other] = d[other].filter((x) => x !== id);
        this.edited(`add-${key}`);
      };
      const show = () => {
        const q = input.value.trim().toLowerCase();
        const open = this.shadowRoot.activeElement === input;
        matches = items.filter((it) => !d[key].includes(it.id) && (!q || it.id.toLowerCase().includes(q) || it.title.toLowerCase().includes(q))).slice(0, 8);
        at = Math.min(at, Math.max(0, matches.length - 1));
        list.replaceChildren(...(matches.length
          ? matches.map((it, i) => h('li', { role: 'option', id: `${listId}-${i}`, 'aria-selected': i === at ? 'true' : 'false',
              on: { mousedown: (e) => { e.preventDefault(); add(it.id); }, mousemove: () => { if (at !== i) { at = i; show(); } } } },
              h('span', { class: 'id', text: it.id }), h('span', { class: 'ttl', text: it.title }), h('span', { class: 'st', text: it.status })))
          : [h('li', { class: 'none', text: q ? 'No open item matches' : 'Every open item is already listed' })]));
        list.hidden = !open;
        input.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open && matches.length) input.setAttribute('aria-activedescendant', `${listId}-${at}`); else input.removeAttribute('aria-activedescendant');
      };
      const hide = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
      input.addEventListener('input', () => { at = 0; show(); });
      input.addEventListener('focus', show);
      input.addEventListener('blur', hide);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { if (!list.hidden) { e.preventDefault(); e.stopPropagation(); hide(); } return; }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (list.hidden) { show(); return; }
          at = (at + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % Math.max(1, matches.length);
          show();
          list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter' && !list.hidden && matches[at]) { e.preventDefault(); add(matches[at].id); }
      });
      const move = (i, by) => { const arr = [...d[key]]; const [x] = arr.splice(i, 1); arr.splice(i + by, 0, x); d[key] = arr; this.edited(`${key}-up-${Math.max(1, i + by)}`); };
      return h('div', { class: 'field' },
        h('div', { class: 'lab' }, label, h('span', { class: 'hint', text: hint })),
        d[key].length ? h('div', { class: 'picked', role: 'list', 'aria-label': label }, d[key].map((id, i) => {
          const it = items.find((x) => x.id === id);
          return h('div', { class: `pc${never ? ' never' : ''}`, role: 'listitem' },
            h('span', { class: 'n', text: never ? '✕' : String(i + 1) }),
            h('span', { class: 'id', text: id }),
            h('span', { class: 'ttl', text: it ? it.title : '' , title: it ? it.title : null }),
            !it || unknown.has(id) ? h('span', { class: 'bad', text: it ? 'check id' : 'not an open item' }) : null,
            !never && d[key].length > 1 ? h('button', { class: 'mini', type: 'button', 'data-k': `${key}-up-${i}`, disabled: off || i === 0, 'aria-label': `Move ${id} up`, title: 'Pick earlier', on: { click: () => move(i, -1) } }, '↑') : null,
            h('button', { class: 'mini', type: 'button', 'data-k': `${key}-rm-${id}`, disabled: off, 'aria-label': `Remove ${id}`, title: 'Remove', on: { click: () => { d[key] = d[key].filter((x) => x !== id); this.edited(`add-${key}`); } } }, '✕'));
        })) : null,
        h('div', { class: 'pick' }, input, list));
    }

    paintCourse() {
      if (!this.$course) return;
      const v = this.view, d = this.h;
      const rings = [['pillars', v.options.pillars, 74, 92], ['theaters', v.options.theaters, 52, 70], ['types', v.options.types, 30, 48]];
      const pol = (r, a) => [100 + r * Math.sin(a), 100 - r * Math.cos(a)];
      const f = (n) => n.toFixed(2);
      const sector = (r0, r1, a0, a1) => {
        const [x0, y0] = pol(r1, a0), [x1, y1] = pol(r1, a1), [x2, y2] = pol(r0, a1), [x3, y3] = pol(r0, a0);
        const big = a1 - a0 > Math.PI ? 1 : 0;
        return `M${f(x0)} ${f(y0)}A${r1} ${r1} 0 ${big} 1 ${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}A${r0} ${r0} 0 ${big} 0 ${f(x3)} ${f(y3)}Z`;
      };
      const say = [];
      const svg = s('svg', { class: 'compass', viewBox: '0 0 200 200', role: 'img' });
      for (let i = 0; i < 72; i++) {
        const a = (i / 72) * 2 * Math.PI, major = i % 18 === 0;
        const [x0, y0] = pol(major ? 93.5 : 95.5, a), [x1, y1] = pol(99, a);
        svg.append(s('line', { class: `tk${major ? ' major' : ''}`, x1: f(x0), y1: f(y0), x2: f(x1), y2: f(y1) }));
      }
      for (const [key, names, r0, r1] of rings) {
        const n = names.length;
        if (!n) continue;
        const gap = n > 1 ? 0.035 : 0.0001, stepA = (2 * Math.PI) / n;
        names.forEach((name, i) => {
          const on = d[key].includes(name), loose = !d[key].length;
          svg.append(s('path', { class: `seg ${on ? 'on' : loose ? 'loose' : 'off'}`, d: sector(r0, r1, i * stepA + gap / 2, (i + 1) * stepA - gap / 2), css: { fill: colorOf(key, name, i) } },
            s('title', { text: `${name}: ${on ? 'on course' : loose ? 'no filter' : 'off course'}` })));
        });
        say.push(`${key} ${d[key].length ? d[key].join(', ') : 'all'}`);
      }
      svg.append(
        s('circle', { cx: 100, cy: 100, r: 25, fill: 'var(--_bg)', stroke: 'var(--_line2)' }),
        s('text', { class: 'big', x: 100, y: 104, text: d.max_effort === null ? 'any' : `≤${d.max_effort}` }),
        s('text', { class: 'cap', x: 100, y: 114, text: 'EFFORT' }),
        s('path', { d: 'M100 -1 L104 7 L96 7 Z', fill: 'var(--_gold)', transform: 'translate(0 2)' }),
      );
      say.push(`effort ${d.max_effort === null ? 'any' : `up to ${d.max_effort}`}`);
      svg.setAttribute('aria-label', `Course compass. On course: ${say.join('; ')}.`);

      const row = (label, key, names) => {
        const chosen = names.filter((nm) => d[key].includes(nm));
        return [h('dt', { text: label }), h('dd', {}, chosen.length
          ? chosen.map((nm) => h('span', { class: 'tok' }, h('span', { class: 'dot', css: { '--c': colorOf(key, nm, names.indexOf(nm)) } }), nm))
          : h('span', { class: 'all', text: `all ${names.length}` }))];
      };
      const pins = [d.include.length ? `${d.include.length} first` : '', d.exclude.length ? `${d.exclude.length} never` : ''].filter(Boolean).join(' · ');
      const readout = h('dl', { class: 'readout' },
        row('Pillars', 'pillars', v.options.pillars), row('Theaters', 'theaters', v.options.theaters), row('Types', 'types', v.options.types),
        d.milestones.length ? [h('dt', { text: 'Milestones' }), h('dd', {}, d.milestones.map((m) => h('span', { class: 'tok' }, h('span', { class: 'dot', css: { '--c': 'var(--_oracle)' } }), m)))] : null,
        h('dt', { text: 'Effort' }), h('dd', {}, h('span', { class: d.max_effort === null ? 'all' : '', text: d.max_effort === null ? 'any size' : `up to ${d.max_effort} points` })),
        pins ? [h('dt', { text: 'Pins' }), h('dd', { text: pins })] : null);
      const line = this.headingDirty() ? this.preview?.line : v.heading.line;
      this.$course.replaceChildren(h('div', { class: 'course' }, svg, readout), line ? h('p', { class: 'line', text: line }) : null);
    }

    paintPicks() {
      if (!this.$picks) return;
      const v = this.view;
      const src = this.preview && this.headingDirty() ? this.preview : v;
      const picks = (src.picks || []).slice(0, 8);
      const offCourse = src.offCourse ?? 0;
      const box = h('div', { class: `next${this._pending ? ' stale' : ''}`, role: 'group', 'aria-label': 'Agents pick next' },
        h('div', { class: 'nh' }, 'Agents pick next',
          h('span', { class: 'live', text: this._pending ? 'working it out…' : this.previewError ? `preview failed: ${this.previewError}` : this.headingDirty() ? 'with your unsaved heading' : 'on the current heading' })),
        picks.length ? [
          h('div', { class: 'cols', 'aria-hidden': 'true' }, h('span'), h('span', { text: 'Item' }), h('span'), h('span', { text: 'Via' }), h('span', { text: 'Pts' }), h('span', { text: 'WSJF' })),
          h('ol', {}, picks.map((p, i) => h('li', {},
            h('span', { class: 'rk', text: String(i + 1) }),
            h('span', { class: 'id', text: p.id }),
            h('span', { class: 'ttl', text: p.title, title: p.title }),
            h('span', { class: `via ${['selected', 'pinned', 'heading'].includes(p.via) ? p.via : 'any'}`, text: p.via }),
            h('span', { class: 'num', title: 'effort, in points' }, p.effort !== undefined && p.effort !== null ? h('b', { text: String(p.effort) }) : '–'),
            h('span', { class: 'num', title: 'WSJF score' }, typeof p.wsjf === 'number' ? h('b', { text: p.wsjf.toFixed(1) }) : '–'))))]
          : h('div', { class: 'empty', text: 'Nothing ready fits this heading.' }),
        h('div', { class: 'foot' }, h('span', { class: 'dot', css: { '--c': offCourse ? 'var(--_serious)' : 'var(--_good)' } }),
          h('span', {}, h('b', { text: String(offCourse) }), ` ready ${offCourse === 1 ? 'item is' : 'items are'} off course`)));
      this.$picks.replaceChildren(box);
    }

    paintHeadState() {
      if (!this.$headActs) return;
      const v = this.view, dirty = this.headingDirty(), off = !this.canSet;
      this.$headState.replaceChildren(...(dirty ? [h('span', { class: 'dirty', text: 'unsaved' })] : []));
      const hasFile = !!v.heading.file;
      const active = this.shadowRoot.activeElement?.dataset?.k;
      this.$headActs.replaceChildren(
        h('button', { class: 'btn primary', type: 'button', 'data-k': 'set-heading', disabled: off || !dirty, on: { click: () => this.save('heading', '/api/settings/heading', { heading: wireOf(this.h) }) } }, this.busy === 'heading' ? 'Setting…' : 'Set heading'),
        h('button', { class: 'btn', type: 'button', 'data-k': 'reset-heading', disabled: off || !dirty, title: 'Discard unsaved edits', on: { click: () => { this.h = draftOf(v.heading.heading); this.preview = null; this._seq++; this._pending = false; clearTimeout(this._previewTimer); this.paint(); } } }, 'Reset'),
        h('span', { class: 'sp' }),
        h('button', { class: 'btn', type: 'button', 'data-k': 'clear-heading', disabled: off || v.heading.source !== 'bus',
          title: v.heading.source !== 'bus' ? 'No heading is set on the bus, so there is nothing to clear' : hasFile ? 'Drop the heading set here and follow lodestar.yaml again' : 'Drop the heading: every ready item fits',
          on: { click: () => this.save('heading', '/api/settings/heading', { heading: null }) } }, hasFile ? 'Back to lodestar.yaml' : 'Open water'));
      if (active && ['set-heading', 'reset-heading', 'clear-heading'].includes(active)) this.$headActs.querySelector(`[data-k="${active}"]:not(:disabled)`)?.focus({ preventScroll: true });
    }

    // ── automation ──
    automationSection() {
      const v = this.view, a = this.a, off = !this.canSet;
      const levels = v.options.levels, checks = v.options.checks;
      const at = Math.max(0, levels.findIndex((l) => l.id === a.level));
      const preset = this.presetOf(a.level);
      const dirty = this.autonomyDirty();
      const setLevel = (i) => { a.level = levels[i].id; a.checks = { ...levels[i].preset }; this.focusNode = null; this.paint(); this.$panel.querySelector(`[data-k="level-${levels[i].id}"]`)?.focus({ preventScroll: true }); };
      const now = v.autonomy;
      const meta = now.source === 'bus' ? `set by ${now.setBy || 'a human'}${now.setAt ? ` · ${ago(now.setAt)}` : ''}` : now.source === 'file' ? 'lodestar.yaml' : 'built-in default';
      const overrides = Object.keys(this.overrides());
      const why = checks.find((c) => c.id === this.focusNode);

      return h('section', { class: 'sec', 'aria-labelledby': 'h-auto' },
        h('div', { class: 'sh' }, h('h3', { id: 'h-auto', text: 'Automation' }), dirty ? h('span', { class: 'dirty', text: 'unsaved' }) : null, h('span', { class: 'meta', text: meta })),
        h('div', { class: 'dial', role: 'radiogroup', 'aria-label': 'Automation level' },
          h('div', { class: 'ends', 'aria-hidden': 'true' }, h('span', { text: 'humans decide' }), h('span', { text: 'agents decide' })),
          levels.map((l, i) => h('button', { class: `stop${i <= at ? ' lit' : ''}`, type: 'button', role: 'radio', 'aria-checked': i === at ? 'true' : 'false', tabindex: i === at ? 0 : -1, 'data-k': `level-${l.id}`, disabled: off, title: l.info,
            'aria-label': `${l.id}: ${l.info}`,
            on: { click: () => setLevel(i), keydown: (e) => this.roving(e, i, levels.length, setLevel) } },
            h('span', { class: 'knob', text: String(i + 1) }), h('span', { class: 'nm', text: l.id }),
            h('span', { class: 'tag', text: l.id === now.level && a.level !== now.level ? 'now' : l.id === now.fileLevel && now.source !== 'file' ? 'yaml' : '' })))),
        h('p', { class: 'info' }, h('b', { text: levels[at]?.id || a.level }), ' · ', levels[at]?.info || ''),
        h('div', { class: 'pipe', role: 'group', 'aria-label': 'The six checks, in order, and who passes each' }, checks.map((c) => {
          const mode = a.checks[c.id] || 'human';
          const choices = v.options.modes.filter((m) => m !== 'hold' || c.holdable);
          const over = preset[c.id] !== mode;
          return h('button', { class: `node${over ? ' over' : ''}`, type: 'button', 'data-k': `check-${c.id}`, 'data-mode': mode, disabled: off, title: `${c.id}: ${c.info}\nClick to change (${choices.join(' → ')})`,
            'aria-label': `${c.id}: ${MODE_WORD[mode] || mode}, ${MODE_LONG[mode] || ''}${over ? `, override of the ${a.level} preset` : ''}. ${c.info}. Press to change.`,
            on: {
              click: () => { a.checks[c.id] = choices[(choices.indexOf(mode) + 1) % choices.length]; this.focusNode = c.id; this.paint(); },
              focus: () => this.showWhy(c), mouseenter: () => this.showWhy(c),
            } },
            h('span', { class: 'ring' }, icon(mode)), h('span', { class: 'nm', text: c.id }), h('span', { class: 'md', text: MODE_WORD[mode] || mode }), h('span', { class: 'ov', text: 'override' }));
        })),
        this.$why = h('p', { class: 'why', 'aria-live': 'polite' }, ...whyText(why, overrides, a.level)),
        h('div', { class: 'legend', 'aria-hidden': 'true' }, v.options.modes.map((m) => h('span', { css: { '--mc': `var(--m-${m})` } }, icon(m), `${m}: ${MODE_LONG[m] || ''}`))),
      );
    }
    showWhy(c) {
      if (this.focusNode === c.id || !this.$why) return;
      this.focusNode = c.id;
      this.$why.replaceChildren(...whyText(c, Object.keys(this.overrides()), this.a.level));
    }

    holdSection() {
      const v = this.view, a = this.a, off = !this.canSet;
      const max = v.options.maxHoldHours || 336;
      const snaps = [...new Set([...SNAPS.filter((x) => x <= max), max])].sort((x, y) => x - y);
      const nearest = (hours) => snaps.reduce((best, x, i) => (Math.abs(Math.log(x) - Math.log(hours)) < Math.abs(Math.log(snaps[best]) - Math.log(hours)) ? i : best), 0);
      const labelled = new Set([0.5, 1, 4, 12, 24, 72, 168, 336].filter((x) => snaps.includes(x)));
      const dirty = this.autonomyDirty();

      const rows = HOLD_KEYS.filter((k) => k in a.hold).map((k) => {
        const onHold = a.checks[k] === 'hold';
        const row = h('div', { class: `hold${onHold ? '' : ' idle'}` });
        const fill = (i) => `calc(8px + ${(i / (snaps.length - 1)).toFixed(4)} * (100% - 16px))`;
        const range = h('input', { type: 'range', min: 0, max: snaps.length - 1, step: 1, 'data-k': `hold-${k}`, disabled: off, 'aria-label': `${k} hold window` });
        const num = h('input', { type: 'number', min: 0.5, max, step: 0.5, 'data-k': `hold-n-${k}`, disabled: off, 'aria-label': `${k} hold window in hours` });
        const hum = h('div', { class: 'hum' });
        const ticks = h('div', { class: 'ticks', 'aria-hidden': 'true' });
        const sync = () => {
          const i = nearest(a.hold[k]);
          range.value = String(i);
          range.style.setProperty('--p', fill(i));
          range.setAttribute('aria-valuetext', span(a.hold[k]));
          if (this.shadowRoot.activeElement !== num) num.value = String(a.hold[k]);
          hum.textContent = a.hold[k] >= 24 ? `= ${span(a.hold[k])}` : a.hold[k] < 1 ? `= ${span(a.hold[k])}` : '';
          ticks.replaceChildren(...snaps.map((x, j) => (labelled.has(x) ? h('span', { class: snaps[i] === x && a.hold[k] === x ? 'at' : '', css: { left: `${((j / (snaps.length - 1)) * 100).toFixed(2)}%` }, text: tick(x) }) : null)).filter(Boolean));
        };
        const mark = () => { const d2 = this.autonomyDirty(); this.$autoActs?.querySelectorAll('button').forEach((b) => { b.disabled = off || !d2; }); this.$holdState?.replaceChildren(...(d2 ? [h('span', { class: 'dirty', text: 'unsaved' })] : [])); };
        range.addEventListener('input', () => { a.hold[k] = snaps[Number(range.value)]; sync(); mark(); });
        range.addEventListener('change', () => this.paint());
        num.addEventListener('input', () => {
          const x = Number(num.value);
          if (Number.isFinite(x) && x >= 0.5 && x <= max) { a.hold[k] = x; sync(); mark(); }
        });
        num.addEventListener('change', () => {
          const x = Number(num.value);
          a.hold[k] = Number.isFinite(x) && num.value !== '' ? Math.min(max, Math.max(0.5, Math.round(x * 100) / 100)) : a.hold[k];
          num.value = String(a.hold[k]);
          this.paint();
        });
        sync();
        row.append(
          h('div', { class: 'who' }, h('b', { text: k }), h('span', { text: onHold ? 'on hold' : 'not on hold' })),
          h('div', { class: 'rng' }, range, ticks),
          h('div', { class: 'hrs' }, num, h('span', { text: 'hours' })),
          hum);
        return row;
      });

      this.$holdState = h('span', {}, dirty ? h('span', { class: 'dirty', text: 'unsaved' }) : null);
      this.$autoActs = h('div', { class: 'acts' },
        h('button', { class: 'btn primary', type: 'button', 'data-k': 'apply-auto', disabled: off || !dirty,
          on: { click: () => this.save('autonomy', '/api/settings/autonomy', { level: a.level, checks: this.overrides(), hold_hours: Object.fromEntries(HOLD_KEYS.filter((k) => k in a.hold).map((k) => [k, a.hold[k]])) }) } },
          this.busy === 'autonomy' ? 'Applying…' : 'Apply automation'),
        h('button', { class: 'btn', type: 'button', 'data-k': 'reset-auto', disabled: off || !dirty, title: 'Discard unsaved edits',
          on: { click: () => { const now = v.autonomy; this.a = { level: now.level, checks: { ...now.checks }, hold: { ...now.hold } }; this.focusNode = null; this.paint(); } } }, 'Reset'));
      return h('section', { class: 'sec', 'aria-labelledby': 'h-hold' },
        h('div', { class: 'sh' }, h('h3', { id: 'h-hold', text: 'Hold windows' }), this.$holdState, h('span', { class: 'meta', text: 'how long agents wait for a human to object' })),
        h('div', { class: 'holds' }, rows),
        this.$autoActs);
    }

    paintToast() {
      if (!this.$toast) return;
      const t = this.toast;
      this.$toast.replaceChildren(...(t ? [h('div', { class: t.bad ? 'bad' : '', role: t.bad ? 'alert' : 'status' },
        h('p', { text: t.text }),
        h('button', { class: 'mini', type: 'button', 'aria-label': 'Dismiss', on: { click: () => { this.toast = null; this.paintToast(); } } }, '✕'))] : []));
    }
  }

  function whyText(check, overrides, level) {
    if (check) return [h('b', { text: check.id }), ` · ${check.info}`];
    if (overrides.length) return [h('b', { text: `${overrides.length} override${overrides.length === 1 ? '' : 's'}` }), ` of the ${level} preset: ${overrides.join(', ')}. Pick a level to go back to its preset.`];
    return ['Each check follows the level. Click one to hand it over or take it back on its own.'];
  }
  function warnIcon() {
    return s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: 'M12 3.5 22 20H2z' }), s('path', { d: 'M12 10v4.5M12 17.4v.2' }));
  }
  function rose() {
    return s('svg', { class: 'rose', viewBox: '0 0 34 34', 'aria-hidden': 'true' },
      s('circle', { cx: 17, cy: 17, r: 15, fill: 'none', stroke: 'var(--_line2)', 'stroke-width': 1.5 }),
      s('path', { d: 'M17 4 20.2 17 17 30 13.8 17Z', fill: 'var(--_gold)' }),
      s('path', { d: 'M4 17 17 13.8 30 17 17 20.2Z', fill: 'var(--_gold)', 'fill-opacity': 0.35 }),
      s('circle', { cx: 17, cy: 17, r: 2, fill: 'var(--_bg)' }));
  }
  const CSS_ESCAPE = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&'));

  customElements.define('lodestar-course', LodestarCourse);

  /** One call for any host page: makes (or reuses) a drawer on the body and opens it. */
  window.LodestarCourse = {
    open() {
      let el = document.querySelector('lodestar-course:not([inline])');
      if (!el) { el = document.createElement('lodestar-course'); document.body.append(el); }
      el.open();
      return el;
    },
  };
})();

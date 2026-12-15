/**
 * The Matrix dashboard page: one self-contained static HTML file, `lodestar dashboard --out FILE`.
 * A planning report (ranked matrix, dependency map, burndown, velocity, agents and claims), not
 * the Observatory: nothing here is live, and nothing is shared with src/warroom.
 *
 * No script, no event handler, no `style=` attribute, no link other than `#anchors`, no request of
 * any kind: the page is inline CSS, HTML and SVG, under a Content-Security-Policy that allows
 * nothing else. Every value is written through the `html` tag (text.ts): cleaned, then escaped.
 */
import { PILLARS, STATUSES } from '../matrix/schema.ts';
import type { AgentRow, Dashboard, Holder, Pillar, Row } from './model.ts';
import { burndownSvg, mapSvg, oneDecimal, shortDay, velocitySvg } from './svg.ts';
import { anchorId, html, Safe } from './text.ts';
import { CSS } from './theme.ts';

export const CSP = `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;

const PILLAR_NAME: Record<Pillar, string> = {
  'existing-systems': 'Existing systems',
  'agility-accessibility': 'Agility and accessibility',
  'risks-opportunities': 'Risks and opportunities',
  'golden-path': 'Golden path',
  'security-stability': 'Security and stability',
  governance: 'Governance',
};

/** Ranked rows shown before the rest are folded away, and how many more it takes to fold at all. */
export const TOP_ROWS = 15;
const FOLD_MIN = 4;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const oppLink = (id: string) => html`<a href="#opp-${anchorId(id)}">${id}</a>`;
const list = (items: Safe[]) => items.map((item, i) => (i ? html`, ${item}` : item));
const pillar = (p: Pillar) => html`<span class="pillar p-${p}"><span class="sw"></span>${PILLAR_NAME[p]}</span>`;
const chip = (status: string) => html`<span class="chip s-${status}">${status}</span>`;
const age = (h: { age: string; stale: boolean }) => html`${h.age}${h.stale ? html` · <span class="flag">stale</span>` : null}`;
/** In a table cell: the label, with the age on its own small line. */
const holder = (h: Holder) => html`<span class="agent">${h.label}</span><span class="under">${age(h)}</span>`;

function tile(label: string, value: Safe | string | number, note: string): Safe {
  return html`<div class="tile"><p class="tile-label">${label}</p><p class="tile-value">${value}</p><p class="tile-note">${note}</p></div>`;
}

function tiles(d: Dashboard): Safe {
  const s = d.stats;
  const stale = d.rows.filter((r) => r.holder?.stale).length;
  return html`<section class="tiles" aria-label="Key numbers">${[
    tile('Open items', s.open, `${s.blocked} blocked · ${s.done} done`),
    tile('Ready', s.ready, 'scored and unblocked'),
    tile('Claimed', s.claimed ?? '–', s.claimed === null ? 'bus not read' : stale ? `${stale} stale` : 'none stale'),
    tile('Estimated velocity', html`<span>${oneDecimal(s.pointsPerWeek)}</span><span class="tile-unit">points/week</span>`, `last ${plural(s.weeks, 'week')}`),
    s.sprint ? tile('Sprint remaining', html`<span>${s.sprint.remaining}</span><span class="tile-unit">of ${s.sprint.scope} points</span>`, s.sprint.id) : tile('Sprint remaining', '–', 'no sprint to show'),
  ]}</section>`;
}

/** Pillars and statuses: what the swatches and chips of the table and the map mean. */
function legend(): Safe {
  return html`<div class="legend" role="group" aria-label="Legend: pillars and statuses">
<h3>Pillar</h3><ul>${PILLARS.map((p) => html`<li>${pillar(p)}</li>`)}</ul>
<h3>Status</h3><ul>${STATUSES.filter((s) => s !== 'rejected').map((s) => html`<li><span class="box s-${s}"></span>${s}</li>`)}</ul>
</div>`;
}

function state(r: Row): Safe {
  if (r.ready) return html`Ready`;
  const waits = [...r.blockedBy.map(oppLink), ...(r.blockedElsewhere ? [html`${plural(r.blockedElsewhere, 'item')} in another project`] : [])];
  if (waits.length) return html`Blocked by ${list(waits)}`;
  return html`${r.reason ? r.reason.charAt(0).toUpperCase() + r.reason.slice(1) : 'Not ready'}`;
}

function matrix(d: Dashboard): Safe {
  const row = (r: Row) => html`<tr id="opp-${anchorId(r.id)}"><td class="num">${r.rank}</td><th scope="row" class="item"><span class="id">${r.id}</span> <span class="title">${r.title ?? '(title withheld)'}</span><span class="under c2">${pillar(r.pillar)}${r.milestone ? html` · ${r.milestone}` : null}</span><span class="detail">${pillar(r.pillar)} · ${r.status} · ${r.effort === null ? 'no estimate' : plural(r.effort, 'point')}${r.milestone ? html` · ${r.milestone}` : null}<br>${state(r)}${r.holder ? html` · claimed by ${r.holder.label}, ${age(r.holder)}` : null}</span></th><td class="c2">${chip(r.status)}</td><td class="num">${r.wsjf === null ? '–' : r.wsjf.toFixed(2)}</td><td class="num c2">${r.effort ?? '–'}</td><td class="c2">${state(r)}</td><td class="c2">${r.holder ? holder(r.holder) : '–'}</td></tr>`;
  // Both tables share one set of column widths, so the second reads as the first one going on.
  const table = (rows: Row[], caption: Safe) => html`<table class="matrix"><caption>${caption}</caption><colgroup><col class="k-rank"><col class="k-item"><col class="k-status c2"><col class="k-wsjf"><col class="k-est c2"><col class="k-ready c2"><col class="k-who c2"></colgroup><thead><tr><th scope="col" class="num">Rank</th><th scope="col">Item</th><th scope="col" class="c2">Status</th><th scope="col" class="num">WSJF</th><th scope="col" class="num c2">Estimate</th><th scope="col" class="c2">Readiness</th><th scope="col" class="c2">Claimed by</th></tr></thead><tbody>${rows.map(row)}</tbody></table>`;
  const fold = d.rows.length >= TOP_ROWS + FOLD_MIN;
  const first = fold ? d.rows.slice(0, TOP_ROWS) : d.rows;
  const rest = fold ? d.rows.slice(TOP_ROWS) : [];
  const about = html`Open items, highest WSJF first. WSJF is the cost of delay divided by the job size; the estimate is in points.${d.busRead ? null : ' The bus was not read, so claims are not shown.'}`;
  const more = rest.length
    ? html`<details class="more"><summary>Show the other ${plural(rest.length, 'item')}, ranks ${TOP_ROWS + 1} to ${d.rows.length}</summary><div class="scroll" tabindex="0" role="region" aria-label="Ranked matrix table, ranks ${TOP_ROWS + 1} to ${d.rows.length}">${table(rest, html`Ranks ${TOP_ROWS + 1} to ${d.rows.length}, in the same columns.`)}</div></details>`
    : null;
  const body = d.rows.length
    ? html`${legend()}<div class="scroll" tabindex="0" role="region" aria-label="Ranked matrix table">${table(first, fold ? html`${about} The first ${TOP_ROWS} of ${d.rows.length}.` : about)}</div>${more}`
    : html`<p class="empty">No open items.</p>`;
  return html`<section class="card" id="matrix" aria-labelledby="matrix-h"><h2 id="matrix-h">Ranked matrix</h2>${body}</section>`;
}

function map(d: Dashboard): Safe {
  const svg = mapSvg(d.map);
  const rest = d.map.unconnected
    ? html`<p class="note">${plural(d.map.unconnected, 'open item has', 'open items have')} no dependency arrow and ${d.map.unconnected === 1 ? 'is' : 'are'} not drawn: see the <a href="#matrix">ranked matrix</a>.</p>`
    : null;
  const keys = html`<ul class="keys"><li><span class="arrow"></span>A → B: B depends on A</li><li><span class="key blocks"></span>blocking: A is not done yet</li><li><span class="key dep"></span>A is already done</li><li><span class="tagkey">claimed</span>an agent holds it</li><li><span class="tagkey stale">stale</span>its claim has gone stale</li></ul>`;
  return html`<section class="card" id="map" aria-labelledby="map-h"><h2 id="map-h">Dependency map</h2><p class="note">An arrow runs from a dependency to the item that needs it. Each open item links to its row in the ranked matrix. A map too wide for the screen scrolls sideways inside its frame.</p>${rest}${svg ? html`<div class="scroll" tabindex="0" role="region" aria-label="Dependency map, scrolls sideways when it is wider than the screen">${svg}</div>${keys}` : html`<p class="empty">No open item has a dependency to draw.</p>`}</section>`;
}

/** The burndown card, or null when there is no sprint to chart (the page then carries a one-line note instead). */
function burndown(d: Dashboard): Safe | null {
  const b = d.burndown;
  if ('note' in b) return null;
  return html`<section class="card" id="burndown" aria-labelledby="burndown-h"><h2 id="burndown-h">Sprint burndown</h2><p class="note">${b.id} · ${shortDay(b.start)} to ${shortDay(b.end)} · ${b.status}${b.goal ? html` · Goal: ${b.goal}` : null}</p>
<p class="axis-title">Points remaining</p>${burndownSvg(b)}<p class="axis-title x">Day of the sprint</p>
<ul class="keys"><li><span class="key"></span>Remaining</li><li><span class="key ideal"></span>Ideal</li></ul>
${b.notes.map((n) => html`<p class="note">Note: ${n}.</p>`)}
<details class="data"><summary>Burndown as a table</summary><table><thead><tr><th scope="col">Day</th><th scope="col" class="num">Remaining</th><th scope="col" class="num">Ideal</th></tr></thead><tbody>${b.days.map((day) => html`<tr><th scope="row">${day.day}</th><td class="num">${day.remaining ?? '–'}</td><td class="num">${day.ideal}</td></tr>`)}</tbody></table></details></section>`;
}

/** With no sprint to chart: one line saying why, in place of an empty chart. */
function noBurndown(d: Dashboard): Safe | null {
  return 'note' in d.burndown ? html`<section class="card slim" id="burndown" aria-labelledby="burndown-h"><h2 id="burndown-h">Sprint burndown</h2><p class="note">${d.burndown.note}</p></section>` : null;
}

/** `solo`: the card has the full width to itself, so the weekly table stands open beside the chart. */
function velocity(d: Dashboard, solo: boolean): Safe {
  const v = d.velocity;
  const open = solo && v.buckets.length <= 12;
  const table = html`<table><thead><tr><th scope="col">Week starting</th><th scope="col" class="num">Items</th><th scope="col" class="num">Points</th></tr></thead><tbody>${v.buckets.map((b) => html`<tr><th scope="row">${b.from}</th><td class="num">${b.items}</td><td class="num">${b.points}</td></tr>`)}</tbody></table>`;
  return html`<section class="card${solo ? html` solo` : null}" id="velocity" aria-labelledby="velocity-h"><h2 id="velocity-h">Velocity trend</h2><p class="note">${v.points} points from ${plural(v.items, 'finished item')} in the last ${plural(v.weeks, 'week')}. An estimate of pace, not a promise.</p>
<div class="split"><div class="figure"><p class="axis-title">Points finished</p>${velocitySvg(v)}<p class="axis-title x">Week starting</p>
<ul class="keys"><li><span class="key bar"></span>Points finished in the week</li><li><span class="key avg"></span>Average, ${oneDecimal(v.pointsPerWeek)} points/week</li></ul></div>
<details class="data"${open ? html` open` : null}><summary>Velocity as a table</summary>${table}</details></div></section>`;
}

function agents(d: Dashboard): Safe {
  const head = html`<h2 id="agents-h">Agents and claims</h2>`;
  if (!d.busRead) return html`<section class="card" id="agents" aria-labelledby="agents-h">${head}<p class="empty">Bus not read; claims and agents not shown.</p></section>`;
  const holds = (a: AgentRow) => (a.holds.length ? a.holds.map((h) => html`<span class="hold">${oppLink(h.id)}<span class="under">${age(h)}</span></span>`) : html`<span class="muted">nothing</span>`);
  const row = (a: AgentRow) => html`<tr><th scope="row"><span class="agent">${a.label}</span><span class="detail">${a.role} · ${a.live ? 'live' : 'not seen lately'} · seen ${a.lastSeen} ago</span></th><td class="c2">${a.role}</td><td class="c2">${a.live ? 'Live' : html`<span class="muted">Not seen lately</span>`}</td><td class="c2">${a.lastSeen} ago</td><td>${holds(a)}</td></tr>`;
  const live = d.agents.filter((a) => a.live).length;
  const body = d.agents.length
    ? html`<div class="scroll" tabindex="0" role="region" aria-label="Agents and claims table"><table><caption>${live} of ${plural(d.agents.length, 'agent')} live: seen within the last ${d.claimTtlHours} hours, the time after which a claim goes stale. Each claim shows the time since its last heartbeat.</caption><thead><tr><th scope="col">Agent</th><th scope="col" class="c2">Role</th><th scope="col" class="c2">State</th><th scope="col" class="c2">Last seen</th><th scope="col">Holding</th></tr></thead><tbody>${d.agents.map(row)}</tbody></table></div>`
    : html`<p class="empty">No agent has registered on the bus.</p>`;
  return html`<section class="card" id="agents" aria-labelledby="agents-h">${head}${body}</section>`;
}

/** The whole page. The same model always gives the same bytes. */
export function renderDashboard(d: Dashboard): string {
  // The stylesheet is this module's own constant text: the one place markup is not built by the tag.
  const css = new Safe(CSS);
  const chart = burndown(d);
  const page = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${new Safe(CSP)}">
<meta name="color-scheme" content="light dark">
<title>Matrix dashboard · ${d.day}</title>
<style>${css}</style>
</head>
<body>
<div class="page">
<header class="top"><div><h1>Matrix dashboard</h1><p class="sub">Static planning report · generated ${d.day}</p></div>
<nav aria-label="Sections"><a href="#matrix">Ranked matrix</a><a href="#map">Dependency map</a><a href="#burndown">Burndown</a><a href="#velocity">Velocity</a><a href="#agents">Agents and claims</a></nav></header>
<main>
${tiles(d)}
${matrix(d)}
${map(d)}
${chart ? html`<div class="two">${chart}${velocity(d, false)}</div>` : html`${velocity(d, true)}${noBurndown(d)}`}
${agents(d)}
</main>
<footer><p>Made by <code>lodestar dashboard</code> from the Opportunity Matrix, the sprint files and the coordination bus as they stood on ${d.day}. A static page: no script and no network request. It does not update itself.</p><p>Times are coarse, in hours or days. Notes, decisions, summaries, branches and paths are never included.</p></footer>
</div>
</body>
</html>
`;
  return page.markup;
}

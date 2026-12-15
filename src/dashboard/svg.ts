/**
 * Inline SVG for the Matrix dashboard: the dependency map, the burndown and the velocity chart.
 * Pure, and built only with the `html` tag (text.ts), so every value is cleaned and escaped.
 *
 * The two charts are drawn in percentages across and pixels down: they stretch to the width they
 * are given while their text keeps its size, on a phone as on a desktop, with no script. The map
 * keeps its natural size and scrolls inside its own region instead.
 */
import { layoutGraph, type Box } from './layout.ts';
import type { Dashboard, MapNode } from './model.ts';
import { anchorId, html, type Safe } from './text.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-12-03" as "Dec 3". */
export const shortDay = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1] ?? ''} ${Number(day.slice(8, 10))}`;

const cut = (s: string, max: number) => {
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '…' : s;
};
const fixed = (n: number, places: number) => String(Math.round(n * 10 ** places) / 10 ** places);

// ── The dependency map ─────────────────────────────────────────────────────────────────────────

function node(n: MapNode, b: Box): Safe {
  const state = n.holder ? (n.holder.stale ? 'stale' : 'claimed') : 'free';
  // Top right: the status, or the claim when there is one (a claimed item is in progress).
  const top = n.holder ? (n.holder.stale ? 'stale claim' : 'claimed') : n.status;
  const score = n.wsjf === null ? null : `WSJF ${n.wsjf.toFixed(2)}`;
  const facts = (n.holder && n.blocked ? ['blocked'] : [score, n.blocked ? 'blocked' : null]).filter((f) => f !== null).join(' · ');
  const who = n.holder ? cut(n.holder.label, 13) : '';
  const said = [n.id, n.title ?? '', n.status, n.blocked ? 'blocked' : '', n.holder ? `claimed by ${n.holder.label}${n.holder.stale ? ', stale' : ''}` : ''].filter(Boolean).join(', ');
  const box = html`<g class="node p-${n.pillar} s-${n.status} ${state}"><title>${said}</title><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"/><svg x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}"><text class="n-id" x="12" y="23">${n.id}</text><text x="${b.w - 12}" y="23" text-anchor="end">${top}</text><text x="12" y="43">${cut(n.title ?? '(title withheld)', 27)}</text><text x="12" y="62">${facts}</text><text x="${b.w - 12}" y="62" text-anchor="end">${who}</text></svg></g>`;
  return n.open ? html`<a href="#opp-${anchorId(n.id)}">${box}</a>` : box;
}

/** The map of items that have at least one dependency arrow. Null when there is none to draw. */
export function mapSvg(map: Dashboard['map']): Safe | null {
  if (!map.nodes.length) return null;
  const layout = layoutGraph(map.nodes.map((n) => n.id), map.edges);
  const boxes = new Map(layout.boxes.map((b) => [b.id, b]));
  const blocking = new Map(map.edges.map((e) => [`${e.from}>${e.to}`, e.blocking]));
  const edges = layout.paths.map((p) => {
    const cls = blocking.get(`${p.from}>${p.to}`) ? 'blocking' : 'met';
    const to = boxes.get(p.to)!;
    const y = to.y + to.h / 2;
    return html`<path class="edge ${cls}" d="${p.d}"/><path class="head ${cls}" d="M${to.x} ${y} l-9 -5 v10 z"/>`;
  });
  const blocks = map.edges.filter((e) => e.blocking).length;
  return html`<svg class="map" role="img" aria-labelledby="map-title map-desc" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}"><title id="map-title">Dependency map</title><desc id="map-desc">${map.nodes.length} items and ${map.edges.length} dependency arrows, drawn left to right from each dependency to the item that needs it. ${blocks} of the arrows are blocking: the dependency is not done yet. Every open item shown is also a row of the ranked matrix table.</desc>${edges}${map.nodes.map((n) => node(n, boxes.get(n.id)!))}</svg>`;
}

// ── Charts ─────────────────────────────────────────────────────────────────────────────────────

const H = 224;
const TOP = 16;
const BOTTOM = H - 28;
const AXIS_W = 36;

/** Round tick values from 0 up to at least `max`: at most six of them. */
export function ticks(max: number): number[] {
  if (!(max > 0)) return [0, 1];
  const rough = max / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= rough)!;
  const out: number[] = [];
  for (let v = 0; v < max + step - 1e-9; v += step) out.push(Math.round(v * 1000) / 1000);
  return out;
}

function frame(tickValues: number[], y: (v: number) => number): { axis: Safe; grid: Safe } {
  return {
    axis: html`<svg aria-hidden="true" width="${AXIS_W}" height="${H}">${tickValues.map((t) => html`<text x="${AXIS_W - 8}" y="${fixed(y(t) + 4, 1)}" text-anchor="end">${t}</text>`)}</svg>`,
    grid: html`${tickValues.slice(1).map((t) => html`<line class="grid" x1="0" x2="100%" y1="${fixed(y(t), 1)}" y2="${fixed(y(t), 1)}"/>`)}<line class="base" x1="0" x2="100%" y1="${BOTTOM}" y2="${BOTTOM}"/>`,
  };
}

type Burndown = Exclude<Dashboard['burndown'], { note: string }>;

/** Points remaining at the end of each day against the straight ideal line. */
export function burndownSvg(b: Burndown): Safe {
  const n = b.days.length;
  const tickValues = ticks(b.scope);
  const top = tickValues.at(-1)!;
  const y = (v: number) => BOTTOM - (v / top) * (BOTTOM - TOP);
  const x = (i: number) => fixed(1.5 + (97 * i) / n, 2);
  const { axis, grid } = frame(tickValues, y);

  // Position 0 is the whole scope before the first day; position i is the end of day i.
  const points: [number, number][] = [[0, b.scope]];
  b.days.forEach((d, i) => {
    if (d.remaining !== null) points.push([i + 1, d.remaining]);
  });
  const segments = points.slice(1).map(([i, v], k) => {
    const [i0, v0] = points[k]!;
    return html`<line class="line" x1="${x(i0)}%" y1="${fixed(y(v0), 1)}" x2="${x(i)}%" y2="${fixed(y(v), 1)}"/>`;
  });
  const [lastAt, lastValue] = points.at(-1)!;
  const right = lastAt / n > 0.7;
  const labelled = [...new Set(n >= 12 ? [1, Math.ceil(n / 3), Math.ceil((2 * n) / 3), n] : n >= 3 ? [1, Math.ceil(n / 2), n] : n === 2 ? [1, 2] : [1])];
  const xLabels = labelled.map((i, k) => html`<text x="${x(i)}%" y="${H - 8}" text-anchor="${k === labelled.length - 1 ? 'end' : k === 0 ? 'start' : 'middle'}">${shortDay(b.days[i - 1]!.day)}</text>`);

  return html`<div class="chart">${axis}<svg class="plot" role="img" aria-labelledby="burndown-title burndown-desc" height="${H}"><title id="burndown-title">Burndown of ${b.id}</title><desc id="burndown-desc">Points remaining at the end of each day from ${b.start} to ${b.end}, against a straight ideal line from ${b.scope} points to 0. ${b.remaining} of ${b.scope} points remain on ${b.asOf}. The table under the chart has every day.</desc>${grid}<line class="ref" x1="${x(0)}%" y1="${fixed(y(b.scope), 1)}" x2="${x(n)}%" y2="${BOTTOM}"/>${segments}<circle class="dot" cx="${x(lastAt)}%" cy="${fixed(y(lastValue), 1)}" r="5"/><text class="val" x="${x(lastAt)}%" y="${fixed(y(lastValue) - 12, 1)}" dx="${right ? -2 : 8}" text-anchor="${right ? 'end' : 'start'}">${lastValue} left</text>${xLabels}</svg></div>`;
}

/** Points finished in each 7-day bucket, with the average as a reference line. */
export function velocitySvg(v: Dashboard['velocity']): Safe {
  const n = v.buckets.length;
  const tickValues = ticks(Math.max(v.pointsPerWeek, ...v.buckets.map((b) => b.points)));
  const top = tickValues.at(-1)!;
  const y = (value: number) => BOTTOM - (value / top) * (BOTTOM - TOP);
  const { axis, grid } = frame(tickValues, y);
  const barW = n <= 12 ? 20 : n <= 26 ? 8 : 2;
  const every = Math.ceil(n / 8);
  const center = (i: number) => fixed(((i + 0.5) / n) * 100, 2);
  // Bars sit in their own clipped layer and run 4px past the baseline, so only the data end is rounded.
  const bars = v.buckets.map((b, i) => (b.points > 0 ? html`<rect class="bar" x="${center(i)}%" y="${fixed(y(b.points), 1)}" width="${barW}" height="${fixed(BOTTOM - y(b.points) + 4, 1)}" rx="${Math.min(4, barW / 2)}" transform="translate(${-barW / 2} 0)"/>` : null));
  const values = n <= 12 ? v.buckets.map((b, i) => (b.points > 0 ? html`<text class="val" x="${center(i)}%" y="${fixed(y(b.points) - 6, 1)}" text-anchor="middle">${b.points}</text>` : null)) : [];
  const xLabels = v.buckets.map((b, i) => (i % every === 0 ? html`<text${(i / every) % 2 === 1 ? html` class="x-alt"` : null} x="${center(i)}%" y="${H - 8}" text-anchor="middle">${shortDay(b.from)}</text>` : null));
  const avgY = fixed(y(v.pointsPerWeek), 1);
  return html`<div class="chart">${axis}<svg class="plot" role="img" aria-labelledby="velocity-title velocity-desc" height="${H}"><title id="velocity-title">Velocity over the last ${n} weeks</title><desc id="velocity-desc">Actual points finished in each 7-day period. ${v.points} points over ${n} weeks, an average of ${v.pointsPerWeek} points per week. The table under the chart has every week.</desc>${grid}<svg x="0" y="0" width="100%" height="${BOTTOM}">${bars}</svg>${v.pointsPerWeek > 0 ? html`<line class="ref" x1="0" x2="100%" y1="${avgY}" y2="${avgY}"/>` : null}${values}${xLabels}</svg></div>`;
}

/**
 * Inline SVG for the Matrix dashboard: the dependency map, the burndown and the velocity chart.
 * Pure, and built only with the `html` tag (text.ts), so every value is cleaned and escaped.
 *
 * The two charts are drawn in percentages across and pixels down: they stretch to the width they
 * are given while their text keeps its size, on a phone as on a desktop, with no script. The map
 * keeps its natural size: it is laid out to fit its card where it can, and otherwise scrolls
 * inside its own region.
 */
import { fitLayout, type Box, type Layout } from './layout.ts';
import type { Dashboard, MapNode } from './model.ts';
import { anchorId, clean, html, pathData, type Safe } from './text.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-12-03" as "Dec 3". */
export const shortDay = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1] ?? ''} ${Number(day.slice(8, 10))}`;

const fixed = (n: number, places: number) => String(Math.round(n * 10 ** places) / 10 ** places);
/** A rate as the page shows it: one decimal at most ("24.9", "5"). */
export const oneDecimal = (n: number) => fixed(n, 1);

// ── The dependency map ─────────────────────────────────────────────────────────────────────────

/** Room a character is given in a box: wider than the average 13px letter, so a line stays inside. Wide scripts count double. */
const CHAR_W = 6.8;
const units = (ch: string) => (ch.codePointAt(0)! >= 0x1100 ? 2 : 1);
const measure = (s: string) => [...s].reduce((sum, ch) => sum + units(ch), 0);

/**
 * Text on at most `lines` lines of `perLine` characters, broken at spaces and after hyphens (a
 * longer word is cut).
 * What does not fit ends in an ellipsis. Text is never measured, only counted.
 */
export function wrap(text: string, perLine: number, lines = 2): string[] {
  const out: string[] = [];
  let rest = clean(text);
  while (rest && out.length < lines) {
    if (measure(rest) <= perLine) {
      out.push(rest);
      rest = '';
      break;
    }
    const last = out.length === lines - 1;
    const room = last ? perLine - 1 : perLine;
    let used = 0;
    let end = 0;
    // The last place the line may end: at a space, or just after a hyphen or slash.
    let gap = -1;
    const chars = [...rest];
    while (end < chars.length && used + units(chars[end]!) <= room) {
      if (chars[end] === ' ') gap = end;
      used += units(chars[end]!);
      end++;
      if (/[-/]/.test(chars[end - 1]!) && end < chars.length) gap = end;
    }
    // Break there unless that would leave the line less than a third full; then the word is cut.
    const at = chars[end] === ' ' || end === chars.length ? end : gap > room / 3 ? gap : end;
    const head = chars.slice(0, at).join('').trimEnd();
    out.push(last ? `${head}…` : head);
    rest = chars.slice(at).join('').trimStart();
  }
  return out;
}

const TAG_W = { claimed: 64, stale: 50 } as const;

function node(n: MapNode, b: Box): Safe {
  const state = n.holder ? (n.holder.stale ? 'stale' : 'claimed') : 'free';
  const score = n.wsjf === null ? 'not scored' : `WSJF ${n.wsjf.toFixed(2)}`;
  const title = wrap(n.title ?? '(title withheld)', Math.floor((b.w - 24) / CHAR_W));
  const said = [n.id, n.title ?? '', n.status, n.blocked ? 'blocked' : '', n.holder ? `claimed by ${n.holder.label}${n.holder.stale ? ', claim gone stale' : ''}` : ''].filter(Boolean).join(', ');
  // The claim is a tag on the top edge, so the status and the score both stay in the box.
  const tagW = n.holder ? TAG_W[n.holder.stale ? 'stale' : 'claimed'] : 0;
  const tag = n.holder ? html`<g class="tag"><rect x="${b.x + b.w - 12 - tagW}" y="${b.y - 11}" width="${tagW}" height="18" rx="9"/><text x="${b.x + b.w - 12 - tagW / 2}" y="${b.y + 2.5}" text-anchor="middle">${n.holder.stale ? 'stale' : 'claimed'}</text></g>` : null;
  const box = html`<g class="node p-${n.pillar} s-${n.status} ${state}"><title>${said}</title><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8"/><svg x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}"><text class="n-id" x="12" y="25">${n.id}</text><text x="${b.w - 12}" y="25" text-anchor="end">${n.status}</text>${title.map((t, i) => html`<text class="n-title" x="12" y="${45 + i * 17}">${t}</text>`)}<text x="12" y="81">${score}</text>${n.blocked ? html`<text class="n-flag" x="${b.w - 12}" y="81" text-anchor="end">blocked</text>` : null}</svg>${tag}</g>`;
  return n.open ? html`<a href="#opp-${anchorId(n.id)}">${box}</a>` : box;
}

/** The map's layout: the first direction and box width that fit the card, else one that scrolls. */
export const mapLayout = (map: Dashboard['map']): Layout => fitLayout(map.nodes.map((n) => n.id), map.edges);

/** The map of items that have at least one dependency arrow. Null when there is none to draw. */
export function mapSvg(map: Dashboard['map']): Safe | null {
  if (!map.nodes.length) return null;
  const layout = mapLayout(map);
  const boxes = new Map(layout.boxes.map((b) => [b.id, b]));
  const blocking = new Map(map.edges.map((e) => [`${e.from}>${e.to}`, e.blocking]));
  const drawn = layout.paths.map((p) => ({ ...p, cls: blocking.get(`${p.from}>${p.to}`) ? 'blocking' : 'met' })).sort((a, b) => Number(a.cls === 'blocking') - Number(b.cls === 'blocking'));
  // Arrows first, so every box lies on top of them; blocking arrows over the others where they share a trunk.
  const edges = drawn.map((p) => html`<path class="edge ${p.cls}" d="${pathData(p.d)}"/>`);
  const heads = [...new Map(drawn.map((p) => [p.head, p.cls])).entries()].map(([d, cls]) => html`<path class="head ${cls}" d="${pathData(d)}"/>`);
  const blocks = map.edges.filter((e) => e.blocking).length;
  const way = layout.orientation === 'lr' ? 'left to right' : 'top to bottom';
  return html`<svg class="map" role="img" aria-labelledby="map-title map-desc" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}"><title id="map-title">Dependency map</title><desc id="map-desc">${map.nodes.length} items and ${map.edges.length} dependency arrows, drawn ${way} from each dependency to the item that needs it. ${blocks} of the arrows are blocking: the dependency is not done yet. Every open item shown is also a row of the ranked matrix table.</desc>${edges}${heads}${map.nodes.map((n) => node(n, boxes.get(n.id)!))}</svg>`;
}

// ── Charts ─────────────────────────────────────────────────────────────────────────────────────

const H = 236;
const TOP = 28;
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

/**
 * Where the velocity axis stops. Normally at the tallest week. When one week (or, over a long
 * span, about one in eight) towers over the rest, the axis stops at the tallest of the others or
 * the average, whichever is higher, and the tall weeks are drawn cut off with their value written
 * on them: one big week must not flatten every other bar.
 */
export function velocityCap(points: number[], average: number): number {
  const sorted = [...points].sort((a, b) => b - a);
  const max = sorted[0] ?? 0;
  // Never cut every bar: over a long, mostly empty span the average is below any week that has points.
  const smallest = sorted.filter((p) => p > 0).at(-1) ?? 0;
  const base = Math.max(average, sorted[Math.max(1, Math.floor(points.length / 8))] ?? 0, smallest);
  return base > 0 && max > 2 * base ? base : max;
}

const AVG_W = 58;
/**
 * Least distance between the centres of two value labels, in percent of the plot width. The plot
 * is only 160px wide on a 320px phone, where a digit takes about 4.4% of it; the centres must be
 * half of each label apart, plus a gap.
 */
export const labelGap = (digitsA: number, digitsB: number) => 2.6 * (digitsA + digitsB) + 2;

/** Points finished in each 7-day bucket, with the average as a reference line. */
export function velocitySvg(v: Dashboard['velocity']): Safe {
  const n = v.buckets.length;
  const tickValues = ticks(velocityCap(v.buckets.map((b) => b.points), v.pointsPerWeek));
  const top = tickValues.at(-1)!;
  const y = (value: number) => BOTTOM - (Math.min(value, top) / top) * (BOTTOM - TOP);
  const { axis, grid } = frame(tickValues, y);
  const barW = n <= 12 ? 18 : n <= 26 ? 8 : 2;
  const every = Math.ceil(n / 8);
  const center = (i: number) => fixed(((i + 0.5) / n) * 100, 2);
  const cut = v.buckets.filter((b) => b.points > top).length;
  const avgY = y(v.pointsPerWeek);
  // Bars sit in their own clipped layer and run 4px past the baseline, so only the data end is rounded.
  const bars = v.buckets.map((b, i) => (b.points > 0 ? html`<rect class="bar" x="${center(i)}%" y="${fixed(y(b.points), 1)}" width="${barW}" height="${fixed(BOTTOM - y(b.points) + 4, 1)}" rx="${Math.min(4, barW / 2)}" transform="translate(${-barW / 2} 0)"/>` : null));
  // A bar taller than the axis is cut: two slanted gaps near its top say that it goes on.
  const breaks = v.buckets.map((b, i) => (b.points > top ? html`<svg class="brk" aria-hidden="true" x="${center(i)}%" y="${TOP + 12}" width="1" height="1"><path d="M${-barW / 2 - 3} 5 l${barW + 6} -8"/><path d="M${-barW / 2 - 3} 12 l${barW + 6} -8"/></svg>` : null));
  // Each value stands above its bar, and above the average line too where the two would meet.
  const labelY = (points: number) => {
    const at = y(points) - 6;
    return v.pointsPerWeek > 0 && avgY > at - 14 && avgY < at + 4 ? avgY - 6 : at;
  };
  // A value is written above a bar only where it has room, tallest first: two labels that touch read
  // as a number that is not in the data. Up to 12 weeks every week is a candidate; past that only cut
  // bars are. A week left without a label is in the table under the chart.
  const placed: { at: number; digits: number }[] = [];
  const labelled = new Set<number>();
  const wanted = v.buckets.map((b, i) => ({ i, points: b.points })).filter((b) => b.points > 0 && (n <= 12 || b.points > top)).sort((a, b) => b.points - a.points || a.i - b.i);
  for (const b of wanted) {
    const at = ((b.i + 0.5) / n) * 100;
    const digits = String(b.points).length;
    if (placed.every((x) => Math.abs(x.at - at) >= labelGap(x.digits, digits))) {
      placed.push({ at, digits });
      labelled.add(b.i);
    }
  }
  const cutLabelled = v.buckets.filter((b, i) => b.points > top && labelled.has(i)).length;
  const values = v.buckets.map((b, i) => (labelled.has(i) ? html`<text class="val" x="${center(i)}%" y="${fixed(labelY(b.points), 1)}" text-anchor="middle">${b.points}</text>` : null));
  const xLabels = v.buckets.map((b, i) => (i % every === 0 ? html`<text${(i / every) % 2 === 1 ? html` class="x-alt"` : null} x="${center(i)}%" y="${H - 8}" text-anchor="middle">${shortDay(b.from)}</text>` : null));
  const avg = v.pointsPerWeek > 0;
  // The average is named in the margin at the right, clear of the bars and their values.
  const margin = avg ? html`<svg aria-hidden="true" width="${AVG_W}" height="${H}"><text x="6" y="${fixed(avgY + 4, 1)}">avg ${oneDecimal(v.pointsPerWeek)}</text></svg>` : null;
  return html`<div class="chart">${axis}<svg class="plot" role="img" aria-labelledby="velocity-title velocity-desc" height="${H}"><title id="velocity-title">Velocity over the last ${n} weeks</title><desc id="velocity-desc">Actual points finished in each 7-day period. ${v.points} points over ${n} weeks, an average of ${oneDecimal(v.pointsPerWeek)} points per week.${cut ? html` The axis stops at ${top}: ${cut === 1 ? 'one taller week is' : `${cut} taller weeks are`} drawn cut off${cutLabelled === cut ? ', with the value written above' : `; the ${cutLabelled === 1 ? 'tallest has its' : `${cutLabelled} tallest that have room have their`} value written above`}.` : null}${labelled.size < v.buckets.filter((b) => b.points > 0).length ? ' Values are written above the bars where there is room.' : null} The table under the chart has every week.</desc>${grid}<svg x="0" y="0" width="100%" height="${BOTTOM}">${bars}</svg>${breaks}${avg ? html`<line class="ref" x1="0" x2="100%" y1="${fixed(avgY, 1)}" y2="${fixed(avgY, 1)}"/>` : null}${values}${xLabels}</svg>${margin}</div>`;
}

/**
 * A layered layout for the dependency map. Pure and deterministic: the same nodes and edges always
 * give the same boxes and paths, with no randomness and no measuring of text.
 *
 * It is the standard layered recipe, kept small:
 *  1. Layers by longest path, so every arrow points the same way.
 *  2. An arrow that spans several layers gets a waypoint in each layer between, which takes a slot
 *     among the boxes there. Arrows out of one item share their waypoints, so they leave as one
 *     trunk and split where they must.
 *  3. Barycenter sweeps order each layer to cut crossings; the order with the fewest is kept.
 *  4. Each layer is placed as close to its neighbours as the order allows.
 *  5. Arrows are drawn with right angles: they run only in the gutters between layers, each trunk
 *     in a lane of its own, and in the slots their waypoints hold. No arrow passes behind a box.
 *
 * Layers run left to right or top to bottom; `fitLayout` picks the first that fits a given width.
 */

export type Orientation = 'lr' | 'tb';

/** Box widths `fitLayout` tries, widest first. Every box of one map has the same size. */
export const NODE_WIDTHS = [208, 184, 168] as const;
export const NODE_W = NODE_WIDTHS[0];
export const NODE_H = 92;
/** The room the map has inside its card on a 1280px screen. */
export const MAP_FIT = 1102;
export const PAD = 14;

/** Between two boxes of one layer, across the layer. */
const GAP_BOXES: Record<Orientation, number> = { lr: 20, tb: 16 };
/** Between a box and an arrow passing through its layer, and between two such arrows. */
const GAP_BOX_LINE = 20;
/** How far from the middle of a box's side an arrow may leave or arrive, so that it need not turn. */
const PORT_INSET = 16;
/** Between two separate groups of items on the map. */
const GAP_GROUPS = 28;
const GAP_LINES = 10;
/** From a layer to the first lane of the gutter beside it, and between lanes. */
const LEAD = 14;
const LANE = 8;
const RADIUS = 6;
/** Arrowhead: length and half width. */
const HEAD = 8;
const HEAD_HALF = 4.5;
/** Past this many arrow segments between two layers, crossings are not counted (the last order is kept). */
const COUNT_LIMIT = 400;
/** Past this many boxes and waypoints in one group, the layout does less polishing. */
const HEAVY = 3000;

export interface Box {
  id: string;
  layer: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface EdgePath {
  from: string;
  to: string;
  /** SVG path data: the arrow's line, from the side of `from` to just short of `to`. */
  d: string;
  /** SVG path data: the arrowhead, touching the box of `to`. */
  head: string;
}

export interface Layout {
  width: number;
  height: number;
  orientation: Orientation;
  nodeW: number;
  nodeH: number;
  boxes: Box[];
  paths: EdgePath[];
}

interface Item {
  /** The item's id, or for a waypoint the trunk it belongs to. */
  key: string;
  real: boolean;
  layer: number;
  order: number;
  /** Centre, across the layer. */
  pos: number;
  /** Neighbours in the layer before and the layer after. */
  up: Item[];
  down: Item[];
}

interface Chain {
  from: string;
  to: string;
  /** Items from the lower layer to the higher one. */
  items: Item[];
  /** The arrow points against the layers (an edge that closes a cycle). */
  reversed: boolean;
}

interface Prepared {
  layers: Item[][];
  chains: Chain[];
  /** Edges between two items of one layer. Only a broken matrix can give one. */
  flat: { from: Item; to: Item }[];
}

const byKey = (a: Item, b: Item) => Number(b.real) - Number(a.real) || a.key.localeCompare(b.key);
const mean = (items: Item[], of: (i: Item) => number) => items.reduce((sum, i) => sum + of(i), 0) / items.length;

/** Steps 1 to 3: layers, waypoints and the order within each layer. The same for every size and direction. */
function prepare(ids: string[], edges: { from: string; to: string }[]): Prepared {
  const nodes = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  const known = new Set(nodes);
  const used = edges.filter((e) => known.has(e.from) && known.has(e.to) && e.from !== e.to);
  const preds = new Map<string, string[]>(nodes.map((n) => [n, []]));
  const succs = new Map<string, string[]>(nodes.map((n) => [n, []]));

  // Depth-first, so that an edge back into the path being walked (a cycle) is left out of the layering.
  const layer = new Map<string, number>();
  const walking = new Set<string>();
  const incoming = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const e of used) incoming.get(e.to)!.push(e.from);
  const depth = (n: string): number => {
    const done = layer.get(n);
    if (done !== undefined) return done;
    walking.add(n);
    let d = 0;
    for (const p of [...incoming.get(n)!].sort((a, b) => a.localeCompare(b))) {
      if (walking.has(p)) continue;
      d = Math.max(d, depth(p) + 1);
      preds.get(n)!.push(p);
      succs.get(p)!.push(n);
    }
    walking.delete(n);
    layer.set(n, d);
    return d;
  };
  for (const n of nodes) depth(n);
  // A source moves next to the first item that needs it.
  for (const n of nodes) {
    if (preds.get(n)!.length || !succs.get(n)!.length) continue;
    layer.set(n, Math.min(...succs.get(n)!.map((s) => layer.get(s)!)) - 1);
  }

  const count = nodes.length ? Math.max(...nodes.map((n) => layer.get(n)!)) + 1 : 0;
  const layers: Item[][] = Array.from({ length: count }, () => []);
  const real = new Map<string, Item>();
  for (const n of nodes) {
    const item: Item = { key: n, real: true, layer: layer.get(n)!, order: 0, pos: 0, up: [], down: [] };
    real.set(n, item);
    layers[item.layer]!.push(item);
  }

  // Waypoints. Arrows out of one item share them; an arrow against the layers has its own.
  const waypoints = new Map<string, Item>();
  const waypoint = (trunk: string, l: number): Item => {
    const k = `${l} ${trunk}`;
    let item = waypoints.get(k);
    if (!item) {
      item = { key: trunk, real: false, layer: l, order: 0, pos: 0, up: [], down: [] };
      waypoints.set(k, item);
      layers[l]!.push(item);
    }
    return item;
  };
  const link = (a: Item, b: Item) => {
    if (!a.down.includes(b)) a.down.push(b);
    if (!b.up.includes(a)) b.up.push(a);
  };
  const chains: Chain[] = [];
  const flat: Prepared['flat'] = [];
  for (const e of used) {
    const a = real.get(e.from)!;
    const b = real.get(e.to)!;
    if (a.layer === b.layer) {
      flat.push({ from: a, to: b });
      continue;
    }
    const reversed = a.layer > b.layer;
    const [lo, hi] = reversed ? [b, a] : [a, b];
    const trunk = reversed ? `back ${e.from} ${e.to}` : `from ${e.from}`;
    const items = [lo];
    for (let l = lo.layer + 1; l < hi.layer; l++) items.push(waypoint(trunk, l));
    items.push(hi);
    for (let i = 1; i < items.length; i++) link(items[i - 1]!, items[i]!);
    chains.push({ from: e.from, to: e.to, items, reversed });
  }

  // Order: start by id, then pull each layer toward its neighbours, down and up, keeping the best.
  const number = (row: Item[]) => row.forEach((item, i) => (item.order = i));
  for (const row of layers) number(row.sort(byKey));
  const crossings = (): number => {
    let total = 0;
    for (const row of layers) {
      const segments = row.flatMap((a) => a.down.map((b) => [a.order, b.order] as const)).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
      if (segments.length > COUNT_LIMIT) continue;
      for (let i = 0; i < segments.length; i++) for (let j = i + 1; j < segments.length; j++) if (segments[i]![0] < segments[j]![0] && segments[i]![1] > segments[j]![1]) total++;
    }
    return total;
  };
  const pull = (row: Item[], near: (i: Item) => Item[]) => {
    const want = new Map(row.map((item) => [item, near(item).length ? mean(near(item), (n) => n.order) : item.order]));
    number(row.sort((a, b) => want.get(a)! - want.get(b)! || a.order - b.order));
  };
  let best = layers.map((row) => [...row]);
  let fewest = crossings();
  const size = layers.reduce((sum, row) => sum + row.length, 0);
  for (let round = 0; round < (size > HEAVY ? 1 : 6) && fewest > 0; round++) {
    for (let l = 1; l < count; l++) pull(layers[l]!, (i) => i.up);
    for (let l = count - 2; l >= 0; l--) pull(layers[l]!, (i) => i.down);
    const now = crossings();
    if (now < fewest) {
      fewest = now;
      best = layers.map((row) => [...row]);
    }
  }
  best.forEach((row, l) => {
    layers[l] = row;
    number(row);
  });
  return { layers, chains, flat };
}

/**
 * The closest each value can stay to what it wants while the values never decrease: weighted
 * isotonic regression by pooling neighbours that are out of order.
 */
function nonDecreasing(want: number[], weight: number[]): number[] {
  const blocks: { sum: number; weight: number; size: number }[] = [];
  want.forEach((v, i) => {
    blocks.push({ sum: v * weight[i]!, weight: weight[i]!, size: 1 });
    while (blocks.length > 1) {
      const b = blocks.at(-1)!;
      const a = blocks.at(-2)!;
      if (a.sum / a.weight <= b.sum / b.weight) break;
      blocks.pop();
      a.sum += b.sum;
      a.weight += b.weight;
      a.size += b.size;
    }
  });
  return blocks.flatMap((b) => Array.from({ length: b.size }, () => b.sum / b.weight));
}

interface Piece {
  width: number;
  height: number;
  /** The piece's boxes and arrows with its top left corner at (x, y). */
  draw(x: number, y: number): { boxes: Box[]; paths: EdgePath[] };
}

/** Steps 4 and 5 for one group of connected items, one direction and one box width. Sizes are without the outer padding. */
function place(p: Prepared, orientation: Orientation, nodeW: number): Piece {
  const { layers, chains, flat } = p;
  const lr = orientation === 'lr';
  /** A box's size along the layers, and across them. */
  const thick = lr ? nodeW : NODE_H;
  const wide = lr ? NODE_H : nodeW;
  const size = (i: Item) => (i.real ? wide : 0);
  const gap = (a: Item, b: Item) => size(a) / 2 + size(b) / 2 + (a.real && b.real ? GAP_BOXES[orientation] : a.real || b.real ? GAP_BOX_LINE : GAP_LINES);

  // Across the layers: packed in order first, then each layer moved toward its neighbours.
  const offsets = layers.map((row) => {
    const at = [0];
    for (let i = 1; i < row.length; i++) at.push(at[i - 1]! + gap(row[i - 1]!, row[i]!));
    return at;
  });
  layers.forEach((row, l) => row.forEach((item, i) => (item.pos = offsets[l]![i]! - offsets[l]!.at(-1)! / 2)));
  const settle = (l: number, near: (i: Item) => Item[]) => {
    const row = layers[l]!;
    const at = offsets[l]!;
    const want = row.map((item, i) => (near(item).length ? mean(near(item), (n) => n.pos) : item.pos) - at[i]!);
    // A waypoint holds its line straight harder than a box holds its place; an item with nobody near just follows.
    const weight = row.map((item) => (near(item).length ? (item.real ? 1 : 200) : 0.01));
    nonDecreasing(want, weight).forEach((v, i) => (row[i]!.pos = v + at[i]!));
  };
  // In the last rounds a waypoint lines up with the waypoints before and after it, so a long arrow runs straight.
  const all = layers.flat();
  const both = (i: Item) => {
    const near = [...i.up, ...i.down];
    const line = i.real ? [] : near.filter((m) => !m.real);
    return line.length ? line : near;
  };
  for (let l = 1; l < layers.length; l++) settle(l, (i) => i.up);
  for (let l = layers.length - 2; l >= 0; l--) settle(l, (i) => i.down);
  // A map with thousands of waypoints is past reading anyway: it gets one round, so it stays quick.
  for (let round = 0; round < (all.length > HEAVY ? 1 : 8); round++) {
    for (let l = 0; l < layers.length; l++) settle(l, both);
    for (let l = layers.length - 1; l >= 0; l--) settle(l, both);
  }
  const reach = (i: Item) => (i.real ? wide / 2 : GAP_LINES);
  const low = all.reduce((min, i) => Math.min(min, i.pos - reach(i)), 0);
  for (const item of all) item.pos = Math.round(item.pos - low);
  const across = all.reduce((max, i) => Math.max(max, i.pos + reach(i)), 0);

  /**
   * Where the arrow from `a` to `b` in the next layer runs when it can run straight, else null. Two
   * waypoints must be level. A box lets the arrow in or out anywhere along the middle of its side.
   */
  const slack = wide / 2 - PORT_INSET;
  const straight = (a: Item, b: Item): number | null => {
    if (a.real && b.real) return Math.abs(a.pos - b.pos) <= slack ? Math.round((a.pos + b.pos) / 2) : null;
    if (!a.real && !b.real) return a.pos === b.pos ? a.pos : null;
    const [box, point] = a.real ? [a, b] : [b, a];
    return Math.abs(box.pos - point.pos) <= slack ? point.pos : null;
  };

  // Along the layers: each gutter is as wide as the lanes it needs. A trunk that turns in a gutter takes one lane.
  const lanes: Map<Item, number>[] = [];
  const starts: number[] = [];
  let along = 0;
  layers.forEach((row, l) => {
    starts.push(along);
    const turning = row.filter((a) => a.down.some((b) => straight(a, b) === null));
    // A trunk heading down turns later the higher it starts, one heading up the lower: this keeps trunks from crossing each other.
    const heading = new Map(turning.map((a) => [a, Math.sign(mean(a.down, (b) => b.pos) - a.pos) || 1]));
    turning.sort((a, b) => heading.get(b)! - heading.get(a)! || heading.get(a)! * (b.pos - a.pos) || byKey(a, b));
    const first = along + thick + LEAD;
    lanes.push(new Map(turning.map((a, k) => [a, first + k * LANE])));
    along += thick + (l < layers.length - 1 ? 2 * LEAD + Math.max(0, turning.length - 1) * LANE : 0);
  });
  const [width, height] = lr ? [along, across] : [across, along];
  // Everything drawn reads positions that the next piece laid out will overwrite, so they are fixed here.
  const posOf = new Map(all.map((i) => [i, i.pos]));
  const fixedLanes = lanes;

  const draw = (ox: number, oy: number) => {
  for (const [item, pos] of posOf) item.pos = pos;
  const xy = (m: number, c: number): [number, number] => (lr ? [m + ox, c + oy] : [c + ox, m + oy]);
  const n = (v: number) => String(Math.round(v * 10) / 10);
  /** A line through the points, each corner rounded. */
  const line = (points: [number, number][]): string => {
    const pts = points.filter((q, i) => i === 0 || q[0] !== points[i - 1]![0] || q[1] !== points[i - 1]![1]);
    let d = `M${n(pts[0]![0])} ${n(pts[0]![1])}`;
    for (let i = 1; i < pts.length; i++) {
      const [x, y] = pts[i]!;
      const next = pts[i + 1];
      if (!next) {
        d += ` L${n(x)} ${n(y)}`;
        continue;
      }
      const [px, py] = pts[i - 1]!;
      const before = Math.hypot(x - px, y - py);
      const after = Math.hypot(next[0] - x, next[1] - y);
      const r = Math.min(RADIUS, before / 2, after / 2);
      d += ` L${n(x - ((x - px) / before) * r)} ${n(y - ((y - py) / before) * r)} Q${n(x)} ${n(y)} ${n(x + ((next[0] - x) / after) * r)} ${n(y + ((next[1] - y) / after) * r)}`;
    }
    return d;
  };
  /** An arrowhead with its tip at (m, c), pointing along the layers (+1) or against them (-1). */
  const head = (m: number, c: number, way: 1 | -1): string => {
    const [tx, ty] = xy(m, c);
    const [ax, ay] = xy(m - way * HEAD, c - HEAD_HALF);
    const [bx, by] = xy(m - way * HEAD, c + HEAD_HALF);
    return `M${n(tx)} ${n(ty)} L${n(ax)} ${n(ay)} L${n(bx)} ${n(by)} z`;
  };

  const paths: EdgePath[] = chains.map((chain) => {
    const items = chain.items;
    const first = items[0]!;
    const last = items.at(-1)!;
    const from = starts[first.layer]! + thick;
    const to = starts[last.layer]!;
    // Each step runs straight where it can; otherwise it leaves level with `a`, turns in the trunk's lane and arrives level with `b`.
    const steps = items.slice(1).map((b, i) => {
      const a = items[i]!;
      const level = straight(a, b);
      return level === null ? { out: a.pos, lane: fixedLanes[a.layer]!.get(a)!, in: b.pos } : { out: level, lane: null, in: level };
    });
    const start = steps[0]!.out;
    const end = steps.at(-1)!.in;
    // The line stops inside the arrowhead, wherever the head is.
    const points: [number, number][] = [xy(chain.reversed ? from + HEAD / 2 : from, start)];
    for (const step of steps) if (step.lane !== null) points.push(xy(step.lane, step.out), xy(step.lane, step.in));
    points.push(xy(chain.reversed ? to : to - HEAD / 2, end));
    return { from: chain.from, to: chain.to, d: line(points), head: chain.reversed ? head(from, start, -1) : head(to, end, 1) };
  });
  // Two items of one layer: out of the side, along the gutter, and back in.
  for (const f of flat) {
    const side = starts[f.from.layer]! + thick;
    paths.push({ from: f.from.key, to: f.to.key, d: line([xy(side, f.from.pos), xy(side + LEAD - 4, f.from.pos), xy(side + LEAD - 4, f.to.pos), xy(side + HEAD / 2, f.to.pos)]), head: head(side, f.to.pos, -1) });
  }

  const boxes: Box[] = all
    .filter((i) => i.real)
    .map((i) => {
      const [x, y] = xy(starts[i.layer]!, i.pos - wide / 2);
      return { id: i.key, layer: i.layer, x, y, w: nodeW, h: NODE_H };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  return { boxes, paths };
  };
  return { width, height, draw };
}

/** The groups of items joined by arrows, each prepared on its own: the one with most items first, then by id. */
function groups(ids: string[], edges: { from: string; to: string }[]): Prepared[] {
  const nodes = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  const root = new Map(nodes.map((n) => [n, n]));
  const find = (n: string): string => {
    let r = n;
    while (root.get(r) !== r) r = root.get(r)!;
    // Shorten the path walked, so long chains stay cheap.
    for (let at = n; at !== r; ) {
      const next = root.get(at)!;
      root.set(at, r);
      at = next;
    }
    return r;
  };
  // In a fixed order, so the result never depends on the order the edges came in.
  const used = edges.filter((e) => root.has(e.from) && root.has(e.to)).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  for (const e of used) root.set(find(e.from), find(e.to));
  const members = new Map<string, string[]>();
  for (const n of nodes) {
    const r = find(n);
    if (!members.has(r)) members.set(r, []);
    members.get(r)!.push(n);
  }
  return [...members.values()]
    .sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!))
    .map((group) => {
      const r = find(group[0]!);
      return prepare(group, used.filter((e) => find(e.from) === r));
    });
}

/** The groups set out like words on a page: side by side while they fit in `fit`, then on the next row. */
function arrange(parts: Prepared[], orientation: Orientation, nodeW: number, fit: number): Layout {
  const boxes: Box[] = [];
  const paths: EdgePath[] = [];
  let x = PAD;
  let y = PAD;
  let rowHeight = 0;
  let width = 0;
  for (const part of parts) {
    const piece = place(part, orientation, nodeW);
    if (x > PAD && x + piece.width + PAD > fit) {
      x = PAD;
      y += rowHeight + GAP_GROUPS;
      rowHeight = 0;
    }
    const drawn = piece.draw(x, y);
    boxes.push(...drawn.boxes);
    paths.push(...drawn.paths);
    width = Math.max(width, x + piece.width + PAD);
    rowHeight = Math.max(rowHeight, piece.height);
    x += piece.width + GAP_GROUPS;
  }
  boxes.sort((a, b) => a.id.localeCompare(b.id));
  return { width, height: parts.length ? y + rowHeight + PAD : 0, orientation, nodeW, nodeH: NODE_H, boxes, paths };
}

/** The map with layers left to right (or top to bottom) and boxes of one width. Separate groups share rows no wider than `fit`. */
export function layoutGraph(ids: string[], edges: { from: string; to: string }[], options: { orientation?: Orientation; nodeW?: number; fit?: number } = {}): Layout {
  return arrange(groups(ids, edges), options.orientation ?? 'lr', options.nodeW ?? NODE_W, options.fit ?? MAP_FIT);
}

/**
 * The first layout that is no wider than `fit`: left to right with the widest boxes, then narrower
 * ones, then top to bottom the same way. When none fits, the narrower of the two directions at the
 * middle box width, which then scrolls sideways inside its frame.
 */
export function fitLayout(ids: string[], edges: { from: string; to: string }[], fit = MAP_FIT): Layout {
  const parts = groups(ids, edges);
  // The least a direction can need: every layer side by side, or the fullest layer's boxes side by side.
  const layers = parts.reduce((max, p) => Math.max(max, p.layers.length), 0);
  const fullest = parts.reduce((max, p) => p.layers.reduce((m, row) => Math.max(m, row.filter((i) => i.real).length), max), 0);
  for (const orientation of ['lr', 'tb'] as const) {
    for (const nodeW of NODE_WIDTHS) {
      if ((orientation === 'lr' ? layers : fullest) * nodeW > fit) continue;
      const layout = arrange(parts, orientation, nodeW, fit);
      if (layout.width <= fit) return layout;
    }
  }
  const across = arrange(parts, 'lr', NODE_WIDTHS[1], fit);
  const down = arrange(parts, 'tb', NODE_WIDTHS[1], fit);
  return down.width < across.width ? down : across;
}

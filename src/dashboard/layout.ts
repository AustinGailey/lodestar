/**
 * A layered left-to-right layout for the dependency map. Pure and deterministic: the same nodes
 * and edges always give the same boxes and paths, with no randomness and no measuring of text.
 * Every box has the same fixed size, so the map keeps its natural size whatever the screen.
 */

export const NODE_W = 212;
export const NODE_H = 74;
export const GAP_X = 44;
export const GAP_Y = 18;
export const PAD = 12;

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
  /** SVG path data: a curve from the right edge of `from` to the left edge of `to`. */
  d: string;
}

export interface Layout {
  width: number;
  height: number;
  boxes: Box[];
  paths: EdgePath[];
}

/**
 * Layers by longest path from the items that depend on nothing, so every arrow points right. An
 * item with nothing before it sits just left of the first item that needs it. Within a layer the
 * order follows the neighbours' positions (ties by id), which keeps most arrows short. An edge
 * that would close a cycle is drawn but does not move anything, so a bad matrix cannot hang this.
 */
export function layoutGraph(ids: string[], edges: { from: string; to: string }[]): Layout {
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
  // A source moves right, next to the first item that needs it.
  for (const n of nodes) {
    if (preds.get(n)!.length || !succs.get(n)!.length) continue;
    layer.set(n, Math.min(...succs.get(n)!.map((s) => layer.get(s)!)) - 1);
  }

  const count = nodes.length ? Math.max(...nodes.map((n) => layer.get(n)!)) + 1 : 0;
  const columns: string[][] = Array.from({ length: count }, () => []);
  for (const n of nodes) columns[layer.get(n)!]!.push(n);

  const slot = new Map<string, number>();
  const place = (col: string[]) => col.forEach((n, i) => slot.set(n, i - (col.length - 1) / 2));
  columns.forEach(place);
  const sweep = (neighbours: Map<string, string[]>, order: number[]) => {
    for (const c of order) {
      const col = columns[c]!;
      const pull = new Map(
        col.map((n) => {
          const near = neighbours.get(n)!;
          return [n, near.length ? near.reduce((sum, m) => sum + slot.get(m)!, 0) / near.length : slot.get(n)!];
        }),
      );
      col.sort((a, b) => pull.get(a)! - pull.get(b)! || a.localeCompare(b));
      place(col);
    }
  };
  const forward = columns.map((_, i) => i);
  sweep(preds, forward);
  sweep(succs, [...forward].reverse());
  sweep(preds, forward);

  const tallest = Math.max(0, ...columns.map((c) => c.length));
  const height = tallest ? PAD * 2 + tallest * NODE_H + (tallest - 1) * GAP_Y : 0;
  const width = count ? PAD * 2 + count * NODE_W + (count - 1) * GAP_X : 0;
  const boxes: Box[] = [];
  const at = new Map<string, Box>();
  columns.forEach((col, c) => {
    const colHeight = col.length * NODE_H + (col.length - 1) * GAP_Y;
    col.forEach((id, i) => {
      const box = { id, layer: c, x: PAD + c * (NODE_W + GAP_X), y: Math.round((height - colHeight) / 2) + i * (NODE_H + GAP_Y), w: NODE_W, h: NODE_H };
      boxes.push(box);
      at.set(id, box);
    });
  });
  boxes.sort((a, b) => a.id.localeCompare(b.id));

  const paths = used.map((e): EdgePath => {
    const a = at.get(e.from)!;
    const b = at.get(e.to)!;
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    // The arrowhead ends just short of the box it points at.
    const x2 = b.x - 3;
    const y2 = b.y + b.h / 2;
    const bend = Math.max(24, Math.abs(x2 - x1) / 2);
    return { from: e.from, to: e.to, d: `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}` };
  });
  return { width, height, boxes, paths };
}

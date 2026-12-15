import { isStaleFor, type Claim } from '../bus/claims.ts';
import { readiness, wsjf } from './score.ts';
import { PILLARS, type Opportunity } from './schema.ts';

type Pillar = (typeof PILLARS)[number];

/** Fill per pillar, in the colors the pillars carry on the project map. The Matrix dashboard draws with the same ones. */
export const PILLAR_FILL: Record<Pillar, string> = {
  'existing-systems': '#f8d0cc',
  'agility-accessibility': '#fbeeb0',
  'risks-opportunities': '#cfead0',
  'golden-path': '#cfe0f7',
  'security-stability': '#e1d3f3',
  governance: '#e3e3e3',
};
const pillarStyle = (p: Pillar) => `fill:${PILLAR_FILL[p]},color:#1a1a1a`;

/** Border per status. A claim's border is declared last, so it wins over the status one. */
const STATUS_STYLE: Record<string, string> = {
  candidate: 'stroke:#8a8a8a,stroke-width:1px,stroke-dasharray:4 3',
  scored: 'stroke:#555555,stroke-width:1px',
  selected: 'stroke:#1a1a1a,stroke-width:3px',
  done: 'stroke:#8a8a8a,stroke-width:1px,color:#6b6b6b',
  rejected: 'stroke:#8a8a8a,stroke-width:1px,stroke-dasharray:2 2,color:#6b6b6b',
};
const CLAIMED_STYLE = 'stroke:#d9480f,stroke-width:4px';
const STALE_STYLE = 'stroke:#d9480f,stroke-width:4px,stroke-dasharray:6 4';
const BLOCKED_EDGE_STYLE = 'stroke:#c92a2a,stroke-width:3px';

export interface GraphOptions {
  /** Draw every item, finished and rejected ones too. Default: open items, plus the items they depend on. */
  includeClosed?: boolean;
  now?: number;
  /** The human identities (`humansOf`): a claim one of them holds is never drawn stale (decision 0043). */
  humans?: ReadonlySet<string>;
}

const nodeId = (id: string) => id.replace(/[^A-Za-z0-9]/g, '_');
/** Text safe inside a quoted Mermaid label: no quotes, backticks, brackets or line breaks. */
const labelText = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .replace(/["`]/g, "'")
    .replace(/[<>]/g, (c) => (c === '<' ? '#lt;' : '#gt;'))
    .trim();

export interface GraphNode {
  opp: Opportunity;
  /** The claim on an open item; a leftover claim on a closed one is ignored. */
  claim?: Claim;
  /** The claim's heartbeat is older than the claim TTL at `now`. */
  stale: boolean;
  /** Open, with a dependency that is not done. */
  blocked: boolean;
  wsjf: number | null;
}

export interface GraphEdge {
  /** The dependency. */
  from: string;
  /** The item that needs it. */
  to: string;
  /** The item is open and the dependency is not done. */
  blocking: boolean;
}

export interface Graph {
  /** Sorted by id. */
  nodes: GraphNode[];
  /** In node order, then in each item's `depends_on` order. Both ends are always nodes. */
  edges: GraphEdge[];
}

/**
 * What the dependency map shows, as data: the open items (every item with `includeClosed`), plus
 * the closed items they depend on so that every arrow has both ends. Pure; `renderGraph` and the
 * Matrix dashboard both draw from it.
 */
export function buildGraph(opps: Opportunity[], claims: Claim[] = [], { includeClosed = false, now = Date.now(), humans = new Set<string>() }: GraphOptions = {}): Graph {
  const all = new Map(opps.map((o) => [o.id, o]));
  const held = new Map(claims.map((c) => [c.opp, c]));
  const isOpen = (o: Opportunity) => o.status !== 'done' && o.status !== 'rejected';
  const open = opps.filter((o) => includeClosed || isOpen(o));
  // A closed dependency of a shown item is drawn too, so every arrow has both ends.
  const shown = new Map(open.map((o) => [o.id, o]));
  for (const o of open) for (const d of o.depends_on) if (all.has(d)) shown.set(d, all.get(d)!);
  const sorted = [...shown.values()].sort((a, b) => a.id.localeCompare(b.id));

  const nodes = sorted.map((o): GraphNode => {
    const claim = isOpen(o) ? held.get(o.id) : undefined;
    return { opp: o, ...(claim ? { claim } : {}), stale: claim ? isStaleFor(claim, humans, now) : false, blocked: isOpen(o) && readiness(o, all).blockedBy.length > 0, wsjf: wsjf(o) };
  });
  const edges: GraphEdge[] = [];
  for (const o of sorted) {
    for (const d of o.depends_on) {
      const dep = shown.get(d);
      if (dep) edges.push({ from: d, to: o.id, blocking: isOpen(o) && dep.status !== 'done' });
    }
  }
  return { nodes, edges };
}

/**
 * The dependency map as a Mermaid flowchart: one node per open opportunity, an arrow from each
 * dependency to the item that needs it. Nodes are filled by pillar and bordered by status; a
 * claimed node is a rounded box with a thick orange border and its holder's id (dashed when the
 * claim is stale). An edge whose source is not done is blocking: thick, red and labelled.
 */
export function renderGraph(opps: Opportunity[], claims: Claim[] = [], options: GraphOptions = {}): string {
  const graph = buildGraph(opps, claims, options);
  const nodes = graph.nodes.map((n) => n.opp);

  const lines = ['flowchart LR'];
  if (!nodes.length) lines.push('  empty["No open opportunities"]');
  for (const { opp: o, claim, stale, blocked, wsjf: score } of graph.nodes) {
    const facts = [blocked ? `${o.status}, blocked` : o.status, ...(score === null ? [] : [`WSJF ${score.toFixed(2)}`])].join(' · ');
    const label = [`${o.id} ${labelText(o.title)}`, facts, ...(claim ? [`claimed: ${labelText(claim.agent)}${stale ? ' (stale)' : ''}`] : [])].join('<br/>');
    lines.push(`  ${nodeId(o.id)}${claim ? `(["${label}"])` : `["${label}"]`}`);
  }

  const blockedEdges: number[] = [];
  graph.edges.forEach((e, i) => {
    if (e.blocking) blockedEdges.push(i);
    lines.push(`  ${nodeId(e.from)} ${e.blocking ? '==>|blocks|' : '-->'} ${nodeId(e.to)}`);
  });

  const classOf = (names: string[], cls: string) => (names.length ? [`  class ${names.join(',')} ${cls}`] : []);
  for (const p of PILLARS) {
    const members = nodes.filter((o) => o.pillar === p).map((o) => nodeId(o.id));
    if (members.length) lines.push(`  classDef ${p} ${pillarStyle(p)}`, ...classOf(members, p));
  }
  for (const [status, style] of Object.entries(STATUS_STYLE)) {
    const members = nodes.filter((o) => o.status === status).map((o) => nodeId(o.id));
    if (members.length) lines.push(`  classDef ${status} ${style}`, ...classOf(members, status));
  }
  const claimed = graph.nodes.filter((n) => n.claim);
  const stale = claimed.filter((n) => n.stale).map((n) => nodeId(n.opp.id));
  const live = claimed.filter((n) => !n.stale).map((n) => nodeId(n.opp.id));
  if (live.length) lines.push(`  classDef claimed ${CLAIMED_STYLE}`, ...classOf(live, 'claimed'));
  if (stale.length) lines.push(`  classDef staleClaim ${STALE_STYLE}`, ...classOf(stale, 'staleClaim'));
  if (blockedEdges.length) lines.push(`  linkStyle ${blockedEdges.join(',')} ${BLOCKED_EDGE_STYLE}`);
  return lines.join('\n') + '\n';
}

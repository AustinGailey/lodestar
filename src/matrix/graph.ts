import { isStale, type Claim } from '../bus/claims.ts';
import { readiness, wsjf } from './score.ts';
import { PILLARS, type Opportunity } from './schema.ts';

type Pillar = (typeof PILLARS)[number];

/** Fill per pillar, in the colors the pillars carry on the project map. */
const PILLAR_STYLE: Record<Pillar, string> = {
  'existing-systems': 'fill:#f8d0cc,color:#1a1a1a',
  'agility-accessibility': 'fill:#fbeeb0,color:#1a1a1a',
  'risks-opportunities': 'fill:#cfead0,color:#1a1a1a',
  'golden-path': 'fill:#cfe0f7,color:#1a1a1a',
  'security-stability': 'fill:#e1d3f3,color:#1a1a1a',
  governance: 'fill:#e3e3e3,color:#1a1a1a',
};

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
}

const nodeId = (id: string) => id.replace(/[^A-Za-z0-9]/g, '_');
/** Text safe inside a quoted Mermaid label: no quotes, backticks, brackets or line breaks. */
const labelText = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .replace(/["`]/g, "'")
    .replace(/[<>]/g, (c) => (c === '<' ? '#lt;' : '#gt;'))
    .trim();

/**
 * The dependency map as a Mermaid flowchart: one node per open opportunity, an arrow from each
 * dependency to the item that needs it. Nodes are filled by pillar and bordered by status; a
 * claimed node is a rounded box with a thick orange border and its holder's id (dashed when the
 * claim is stale). An edge whose source is not done is blocking: thick, red and labelled.
 */
export function renderGraph(opps: Opportunity[], claims: Claim[] = [], { includeClosed = false, now = Date.now() }: GraphOptions = {}): string {
  const all = new Map(opps.map((o) => [o.id, o]));
  const held = new Map(claims.map((c) => [c.opp, c]));
  const isOpen = (o: Opportunity) => o.status !== 'done' && o.status !== 'rejected';
  const open = opps.filter((o) => includeClosed || isOpen(o));
  // A closed dependency of a shown item is drawn too, so every arrow has both ends.
  const shown = new Map(open.map((o) => [o.id, o]));
  for (const o of open) for (const d of o.depends_on) if (all.has(d)) shown.set(d, all.get(d)!);
  const nodes = [...shown.values()].sort((a, b) => a.id.localeCompare(b.id));

  const lines = ['flowchart LR'];
  if (!nodes.length) lines.push('  empty["No open opportunities"]');
  for (const o of nodes) {
    const claim = isOpen(o) ? held.get(o.id) : undefined;
    const score = wsjf(o);
    const blocked = isOpen(o) && readiness(o, all).blockedBy.length > 0;
    const facts = [blocked ? `${o.status}, blocked` : o.status, ...(score === null ? [] : [`WSJF ${score.toFixed(2)}`])].join(' · ');
    const label = [`${o.id} ${labelText(o.title)}`, facts, ...(claim ? [`claimed: ${labelText(claim.agent)}${isStale(claim, now) ? ' (stale)' : ''}`] : [])].join('<br/>');
    lines.push(`  ${nodeId(o.id)}${claim ? `(["${label}"])` : `["${label}"]`}`);
  }

  const blockedEdges: number[] = [];
  let edge = 0;
  for (const o of nodes) {
    for (const d of o.depends_on) {
      const dep = shown.get(d);
      if (!dep) continue;
      const blocking = isOpen(o) && dep.status !== 'done';
      if (blocking) blockedEdges.push(edge);
      lines.push(`  ${nodeId(d)} ${blocking ? '==>|blocks|' : '-->'} ${nodeId(o.id)}`);
      edge++;
    }
  }

  const classOf = (names: string[], cls: string) => (names.length ? [`  class ${names.join(',')} ${cls}`] : []);
  for (const p of PILLARS) {
    const members = nodes.filter((o) => o.pillar === p).map((o) => nodeId(o.id));
    if (members.length) lines.push(`  classDef ${p} ${PILLAR_STYLE[p]}`, ...classOf(members, p));
  }
  for (const [status, style] of Object.entries(STATUS_STYLE)) {
    const members = nodes.filter((o) => o.status === status).map((o) => nodeId(o.id));
    if (members.length) lines.push(`  classDef ${status} ${style}`, ...classOf(members, status));
  }
  const claimed = nodes.filter((o) => isOpen(o) && held.has(o.id));
  const stale = claimed.filter((o) => isStale(held.get(o.id)!, now)).map((o) => nodeId(o.id));
  const live = claimed.filter((o) => !isStale(held.get(o.id)!, now)).map((o) => nodeId(o.id));
  if (live.length) lines.push(`  classDef claimed ${CLAIMED_STYLE}`, ...classOf(live, 'claimed'));
  if (stale.length) lines.push(`  classDef staleClaim ${STALE_STYLE}`, ...classOf(stale, 'staleClaim'));
  if (blockedEdges.length) lines.push(`  linkStyle ${blockedEdges.join(',')} ${BLOCKED_EDGE_STYLE}`);
  return lines.join('\n') + '\n';
}

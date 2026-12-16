/**
 * The Matrix dashboard as plain data. Pure: the same matrix, bus view, sprint history and `now`
 * give the same model, and one `now` drives every time-relative value (claim age, stale, last
 * seen, live). Nothing here reads a file, the bus or the clock.
 *
 * What may leave the repo is decided here, not in the renderer: only item id, title, pillar, type,
 * status, estimate, WSJF, dependencies and milestone; the sprint's id, days, goal and points; and
 * for each agent a label, role, what it holds and coarse ages. Never a note, a decision, a summary,
 * a source, a branch, a path, a commit or an address.
 */
import type { AgentRecord } from '../bus/agents.ts';
import { CLAIM_TTL_HOURS, isStaleFor, type Claim } from '../bus/claims.ts';
import { buildGraph } from '../matrix/graph.ts';
import { isQualified } from '../matrix/ids.ts';
import { PILLARS, STATUSES, type Opportunity } from '../matrix/schema.ts';
import { rank } from '../matrix/score.ts';
import type { Burndown, Sprint } from '../matrix/sprint.ts';
import { buildVelocity, DEFAULT_WEEKS } from '../matrix/velocity.ts';
import { mask } from '../privacy/privacy.ts';
import { clean } from './text.ts';

export type Pillar = (typeof PILLARS)[number];
export type Status = (typeof STATUSES)[number];

/**
 * The private-names list (docs/privacy.md): a matcher when one is configured, null when none is,
 * and `unreadable` when it could not be read, in which case free text is left out altogether.
 */
export type Privacy = RegExp | null | 'unreadable';

export interface DashboardInputs {
  opps: Opportunity[];
  /**
   * Null when the bus was not read (unreachable, or `--no-bus`). `humans` is the human identities
   * (`humansOf`): a claim one of them holds is never stale (decision 0043). `unreadable` when the
   * presence records could not be read at all, in which case no claim is marked stale.
   */
  bus: { claims: Claim[]; agents: AgentRecord[]; humans: ReadonlySet<string> | 'unreadable' } | null;
  /** The sprint to show and its burndown, or why there is no chart. */
  sprint: { sprint: Sprint; burndown: Burndown } | { note: string };
  weeks?: number;
  privacy?: Privacy;
}

export interface Holder {
  label: string;
  /** Coarse time since the claim's last heartbeat. */
  age: string;
  stale: boolean;
}

export interface Row {
  rank: number;
  id: string;
  /** Null when the title is withheld (the private-names list could not be read). */
  title: string | null;
  pillar: Pillar;
  type: string;
  status: Status;
  wsjf: number | null;
  effort: number | null;
  milestone: string | null;
  ready: boolean;
  /** Ids in this matrix the item waits for. */
  blockedBy: string[];
  /** How many of its unmet dependencies are items of another project (never named here). */
  blockedElsewhere: number;
  /** Why it is not ready, when it is neither ready nor blocked. */
  reason: string | null;
  holder: Holder | null;
}

export interface MapNode {
  id: string;
  title: string | null;
  pillar: Pillar;
  status: Status;
  wsjf: number | null;
  blocked: boolean;
  /** Open, so it has a row in the ranked matrix to link to. A finished dependency has none. */
  open: boolean;
  holder: Holder | null;
}

export interface AgentRow {
  label: string;
  role: string;
  /** Seen within the claim TTL. */
  live: boolean;
  lastSeen: string;
  holds: { id: string; age: string; stale: boolean }[];
}

export interface Dashboard {
  /** The UTC day the page is for. */
  day: string;
  busRead: boolean;
  claimTtlHours: number;
  stats: {
    open: number;
    ready: number;
    blocked: number;
    done: number;
    /** Null when the bus was not read. */
    claimed: number | null;
    pointsPerWeek: number;
    weeks: number;
    sprint: { id: string; remaining: number; scope: number } | null;
  };
  rows: Row[];
  map: { nodes: MapNode[]; edges: { from: string; to: string; blocking: boolean }[]; unconnected: number };
  burndown:
    | { id: string; status: Sprint['status']; start: string; end: string; asOf: string; goal: string | null; scope: number; remaining: number; days: Burndown['days']; items: Burndown['items']; notes: string[] }
    | { note: string };
  velocity: { weeks: number; pointsPerWeek: number; points: number; items: number; buckets: { from: string; items: number; points: number }[] };
  agents: AgentRow[];
}

const HOUR = 3600_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** "under 1 hour", "5 hours", "3 days": never finer, so the page does not change by the minute. */
export function coarseAge(sinceIso: string, now: number): string {
  const at = Date.parse(sinceIso);
  if (Number.isNaN(at)) return 'unknown';
  const hours = Math.floor(Math.max(0, now - at) / HOUR);
  if (hours < 1) return 'under 1 hour';
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${Math.floor(hours / 24)} days`;
}

/**
 * How each agent id is shown. A human is "human" ("human 1", "human 2" when there are several),
 * never an id. An id with an `@` in it is shown by its role. Any other id is shown as it is.
 */
export function agentLabels(agents: Pick<AgentRecord, 'id' | 'role'>[], extraIds: string[] = []): Map<string, string> {
  const labels = new Map<string, string>();
  const humans = agents.filter((a) => a.role === 'human').map((a) => a.id).sort((a, b) => a.localeCompare(b));
  humans.forEach((id, i) => labels.set(id, humans.length > 1 ? `human ${i + 1}` : 'human'));
  for (const a of agents) if (!labels.has(a.id)) labels.set(a.id, a.id.includes('@') ? a.role : a.id);
  // A claim can name an id that never registered: its role is not known.
  for (const id of extraIds) if (!labels.has(id)) labels.set(id, id.includes('@') ? 'agent' : id);
  return labels;
}

/**
 * "Might this id be a person?", as a set that never throws. `humansOf` gives a `RoleSet` whose
 * `has` throws `RoleUnknown` for an id whose presence record has an unreadable role; the page must
 * still build, so such an id counts as possibly a person, and its claim is not marked stale (as
 * `claim` refuses to steal from a possible human). With no readable roles at all, everyone is.
 * Only `has` is ever asked (by `isStaleFor`), so the other members are never read.
 */
function personCheck(humans: ReadonlySet<string> | 'unreadable'): ReadonlySet<string> {
  const has = (id: string): boolean => {
    if (humans === 'unreadable') return true;
    try {
      return humans.has(id);
    } catch {
      return true;
    }
  };
  return { has } as Pick<ReadonlySet<string>, 'has'> as ReadonlySet<string>;
}

export function buildDashboard(inputs: DashboardInputs, now: number): Dashboard {
  const { opps, bus, privacy = null } = inputs;
  const weeks = inputs.weeks ?? DEFAULT_WEEKS;
  /** Free text on its way out: cleaned, then masked; withheld when the list could not be read. */
  const pub = (text: string): string | null => {
    if (privacy === 'unreadable') return null;
    const s = clean(text);
    return privacy ? mask(privacy, s) : s;
  };

  const claims = bus?.claims ?? [];
  const agents = bus?.agents ?? [];
  const labels = agentLabels(agents, claims.map((c) => c.agent));
  const roleOf = new Map(agents.map((a) => [a.id, a.role as string]));
  /** An id that is shown as an id still passes the privacy path; with no readable list, the role stands in. */
  const labelOf = (id: string): string => {
    const label = labels.get(id) ?? 'agent';
    if (label !== id) return label;
    return pub(id) ?? roleOf.get(id) ?? 'agent';
  };
  const humans = personCheck(bus?.humans ?? new Set<string>());
  const stale = (c: Claim): boolean => isStaleFor(c, humans, now);
  const holderOf = (c: Claim | undefined): Holder | null => (c ? { label: labelOf(c.agent), age: coarseAge(c.heartbeatAt, now), stale: stale(c) } : null);

  const open = new Set(opps.filter((o) => o.status !== 'done' && o.status !== 'rejected').map((o) => o.id));
  const held = new Map(claims.filter((c) => open.has(c.opp)).map((c) => [c.opp, c]));

  const rows = rank(opps).map((r, i): Row => {
    const local = r.readiness.blockedBy.filter((d) => !isQualified(d));
    const blocked = r.readiness.blockedBy.length > 0;
    return {
      rank: i + 1,
      id: r.opp.id,
      title: pub(r.opp.title),
      pillar: r.opp.pillar,
      type: r.opp.type,
      status: r.opp.status,
      wsjf: r.wsjf,
      effort: r.opp.scores?.effort ?? null,
      milestone: r.opp.milestone ? pub(r.opp.milestone) : null,
      ready: r.readiness.ready,
      blockedBy: local,
      blockedElsewhere: r.readiness.blockedBy.length - local.length,
      reason: r.readiness.ready || blocked ? null : r.readiness.reason === 'candidate' ? 'not scored' : r.readiness.reason === 'feasibility' ? 'low feasibility' : (r.readiness.reason ?? null),
      holder: holderOf(held.get(r.opp.id)),
    };
  });

  const graph = buildGraph(opps, claims, { now, humans });
  const connected = new Set(graph.edges.flatMap((e) => [e.from, e.to]));
  const mapNodes = graph.nodes
    .filter((n) => connected.has(n.opp.id))
    .map((n): MapNode => ({ id: n.opp.id, title: pub(n.opp.title), pillar: n.opp.pillar, status: n.opp.status, wsjf: n.wsjf, blocked: n.blocked, open: open.has(n.opp.id), holder: holderOf(n.claim) }));

  const velocity = buildVelocity(opps, now, { weeks });
  const day = dayOf(now);

  let burndown: Dashboard['burndown'];
  if ('note' in inputs.sprint) {
    burndown = { note: inputs.sprint.note };
  } else {
    const { sprint, burndown: b } = inputs.sprint;
    burndown = { id: b.id, status: b.status, start: b.start, end: b.end, asOf: b.as_of, goal: sprint.goal ? pub(sprint.goal) : null, scope: b.scope_points, remaining: b.remaining_points, days: b.days, items: b.items, notes: b.notes };
  }

  const agentRows = agents
    .map((a): AgentRow & { key: string } => ({
      key: a.id,
      label: labelOf(a.id),
      role: a.role,
      live: now - Date.parse(a.lastSeenAt) <= CLAIM_TTL_HOURS * HOUR,
      lastSeen: coarseAge(a.lastSeenAt, now),
      holds: claims
        .filter((c) => c.agent === a.id && open.has(c.opp))
        .sort((x, y) => x.opp.localeCompare(y.opp))
        .map((c) => ({ id: c.opp, age: coarseAge(c.heartbeatAt, now), stale: stale(c) })),
    }))
    .sort((a, b) => Number(b.live) - Number(a.live) || b.holds.length - a.holds.length || a.label.localeCompare(b.label) || a.key.localeCompare(b.key))
    .map(({ key: _key, ...row }) => row);

  return {
    day,
    busRead: bus !== null,
    claimTtlHours: CLAIM_TTL_HOURS,
    stats: {
      open: rows.length,
      ready: rows.filter((r) => r.ready).length,
      blocked: rows.filter((r) => r.blockedBy.length + r.blockedElsewhere > 0).length,
      done: opps.filter((o) => o.status === 'done').length,
      claimed: bus ? held.size : null,
      pointsPerWeek: velocity.pointsPerWeek,
      weeks,
      sprint: 'note' in burndown ? null : { id: burndown.id, remaining: burndown.remaining, scope: burndown.scope },
    },
    rows,
    map: { nodes: mapNodes, edges: graph.edges, unconnected: graph.nodes.filter((n) => open.has(n.opp.id) && !connected.has(n.opp.id)).length },
    burndown,
    velocity: { weeks, pointsPerWeek: velocity.pointsPerWeek, points: velocity.points, items: velocity.items, buckets: velocity.buckets },
    agents: agentRows,
  };
}

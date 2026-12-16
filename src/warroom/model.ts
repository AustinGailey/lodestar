/**
 * Pure model: WarInput -> Snapshot. No I/O, so the same code serves the live repo, the demo
 * world, the static export and the tests.
 */
import { withoutClosedIncidentAsks } from '../bus/incidents.ts';
import { THEATERS, theaterOf, type Theater } from '../matrix/schema.ts';
import { rank } from '../matrix/score.ts';
import { DAY_MS, daysUntil, describeDays, dueItems, undatedHumanLed } from '../matrix/due.ts';
import { CLAIM_TTL_HOURS, isStaleFor, type Claim } from '../bus/claims.ts';
import { evaluate, unreadableRequestGate, withUnreadable } from '../review/review.ts';
import type { Message } from '../bus/messages.ts';
import type { Agent } from '../bus/agents.ts';
import { kindOf, type QueuedPost } from '../bus/posts.ts';
import { oneLine } from '../matrix/pi.ts';
import type { PublishConfig } from '../publish/config.ts';
import { isHumanActor, legalCleared, legalGateFor, legalState } from '../publish/rules.ts';
import { categorize, slugify, type SkyProject, type StarState } from './project.ts';
import type {
  Action,
  AiStar,
  CategoryView,
  SkyVenture,
  Courier,
  Gate,
  GateEntry,
  ItemPin,
  LedgerEntry,
  OracleItem,
  PostGateInfo,
  Snapshot,
  TheaterView,
  Unit,
  UnitState,
  WarInput,
} from './types.ts';

const HOUR = 3600_000;

export const THEATER_INFO: Record<Theater, { name: string; motto: string }> = {
  business: { name: 'Business', motto: 'revenue, clients, operations' },
  platform: { name: 'Platform', motto: 'the Lodestar product itself' },
  communities: { name: 'Communities', motto: 'members, forums, events' },
  social: { name: 'Social', motto: 'posts, campaigns, audience' },
};

const short = (s: string, n = 140) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

function firstLine(body: string): string {
  return short(body.split('\n').find((l) => l.trim())?.replace(/^[#>*\-\s]+/, '') ?? '', 160);
}

/** For each item, how many open items depend on it, directly or transitively. */
function unblockCounts(items: { id: string; dependsOn: string[]; open: boolean }[]): Map<string, number> {
  const dependents = new Map<string, string[]>();
  for (const it of items) for (const d of it.dependsOn) dependents.set(d, [...(dependents.get(d) ?? []), it.id]);
  const open = new Set(items.filter((i) => i.open).map((i) => i.id));
  const out = new Map<string, number>();
  for (const it of items) {
    const seen = new Set<string>();
    const stack = [...(dependents.get(it.id) ?? [])];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(dependents.get(id) ?? []));
    }
    out.set(it.id, [...seen].filter((id) => open.has(id)).length);
  }
  return out;
}

/**
 * decision-requests, questions and blockers to the human that are still open.
 *  - A question or blocker closes when someone *other than the asker* replies to it with an
 *    `answer` or a `decision` (a "+1" fyi doesn't answer anything).
 *  - A decision-request closes only on a `decision` from a human identity (`humans`): one that
 *    replies to it, or a later one about the same opp. Follow-ups, +1s and an agent's own
 *    "decision" keep it open, so self-approval shows up instead of hiding the ask.
 */
export function openAsks(messages: Message[], closedOpps: Set<string>, humans: Set<string> = new Set(['human'])): Message[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const closedBy = new Set<string>();
  const decidedAt = new Map<string, string>();
  for (const m of messages) {
    const human = humans.has(m.from);
    if (m.kind === 'decision' && human && m.opp && (decidedAt.get(m.opp) ?? '') < m.at) decidedAt.set(m.opp, m.at);
    if (!m.replyTo) continue;
    const ask = byId.get(m.replyTo);
    if (!ask || ask.from === m.from) continue;
    if (ask.kind === 'decision-request' ? m.kind === 'decision' && human : m.kind === 'answer' || m.kind === 'decision') closedBy.add(ask.id);
  }
  return messages.filter(
    (m) =>
      (m.kind === 'decision-request' || m.kind === 'question' || m.kind === 'blocker') &&
      m.to.some((t) => t === 'human' || t === 'all' || humans.has(t)) &&
      !closedBy.has(m.id) &&
      !(m.opp && closedOpps.has(m.opp)) &&
      !(m.opp && m.kind === 'decision-request' && (decidedAt.get(m.opp) ?? '') > m.at),
  );
}

/** Bounds for agent-written post fields shown on the page (one line each, control characters stripped). */
export const POST_TEXT_MAX = { kind: 24, by: 40, note: 160 } as const;

/**
 * What the publish gate shows about a post: its kind and where it stands at the legal gate, with one
 * line on what holds it. `config` undefined means the defaults (gate off); `configError` means the
 * settings could not be read, so the legal state is unknown (never shown as off). Kind, the legal
 * verdict's author and note are written by agents: each is made one bounded line here.
 */
export function postGateInfo(p: QueuedPost, config: PublishConfig | undefined, configError?: string, humans?: Set<string>): PostGateInfo {
  const kind = oneLine(kindOf(p), POST_TEXT_MAX.kind) || 'post';
  const legalBy = p.legal ? oneLine(String(p.legal.by), POST_TEXT_MAX.by) : null;
  const legalNote = p.legal?.note ? oneLine(String(p.legal.note), POST_TEXT_MAX.note) || null : null;
  const hold = p.state === 'approved' ? ' Approved; it is not sent until legal passes.' : ' Approving records your OK; it is not sent until legal passes.';
  if (configError !== undefined) {
    return { kind, legal: 'unknown', cleared: false, legalBy, legalNote, note: `Legal: unknown, the publish settings in lodestar.yaml can't be read.${hold}` };
  }
  const cfg = config ?? { legal: { gate: 'off' as const, humanKinds: [] }, holdHours: {}, adapters: {} };
  const legal = legalState(cfg, p);
  const cleared = legalCleared(cfg, p, humans).ok;
  let note: string | null = null;
  if (!cleared) {
    const who = legalGateFor(cfg, p) === 'human' ? 'a human' : 'an agent other than its author';
    if (legal === 'pending') note = `Legal: waiting for a pass from ${who}.${hold}`;
    else if (legal === 'fail') note = `Legal: fail by ${legalBy}${legalNote ? `: "${legalNote}"` : ''}.${hold}`;
    else if (legal === 'pass') note = `Legal: the pass ${p.legal?.by === p.author ? 'was recorded by its author' : `from ${legalBy} is not from a human`}, so it does not count.${hold}`;
  }
  return { kind, legal, cleared, legalBy, legalNote, note };
}

/**
 * Why `me` cannot give commands from the page, or undefined when it can: the identity must be
 * registered as a human on the bus. `verb` words the reason ("decide" for posts, "act" otherwise).
 * Advisory: LiveCommander checks the same rule against a fresh bus read on every command.
 */
export function humanBlock(me: Agent | null, humans: string[] | undefined, humansError: string | undefined, verb = 'act'): string | undefined {
  if (!me) return undefined;
  if (humansError !== undefined) return `Can't ${verb} here: who is a registered human can't be read (${oneLine(humansError, 160)})`;
  if (!humans || isHumanActor(me, new Set(humans))) return undefined;
  const id = oneLine(me.id, POST_TEXT_MAX.by);
  return me.role === 'human'
    ? verb === 'decide'
      ? `Can't decide here: ${id} declares the human role but is not registered as a human on the bus (lodestar hello --role human).`
      : `Can't act here: ${id} declares the human role but is not registered as a human on the bus. The human registers with: lodestar hello --role human --id ${id}`
    : `Can't ${verb} here: ${id} is not a human identity.`;
}

/**
 * Why `me` cannot decide posts from the page, or undefined when it can. The same rule as
 * `posts approve|reject` (a registered human identity); the server checks again on every command.
 */
export function publishBlock(me: Agent | null, humans: string[] | undefined, humansError: string | undefined): string | undefined {
  return humanBlock(me, humans, humansError, 'decide');
}

export function buildSnapshot(input: WarInput): Snapshot {
  const now = input.now;
  const iso = new Date(now).toISOString();
  const canCommand = input.mode !== 'snapshot' && input.me?.role === 'human';
  // Every command needs a registered human identity (OPP-0100). The reason comes first, over an
  // action's own; the post decisions keep their own wording (publishBlock, below).
  const commandBlock = canCommand ? humanBlock(input.me, input.humans, input.humansError) : undefined;
  const act = (a: Action): Action =>
    !canCommand
      ? { ...a, disabled: a.disabled ?? 'read-only view' }
      : commandBlock && a.cmd !== 'approve-post' && a.cmd !== 'reject-post'
        ? { ...a, disabled: commandBlock }
        : a;

  // ── items ────────────────────────────────────────────────────────────────
  const claimByOpp = new Map(input.claims.map((c) => [c.opp, c]));
  const ranked = new Map(rank(input.opportunities, { includeClosed: true }).map((r) => [r.opp.id, r]));
  const isOpen = (s: string) => s !== 'done' && s !== 'rejected';
  const unblocks = unblockCounts(input.opportunities.map((o) => ({ id: o.id, dependsOn: o.depends_on, open: isOpen(o.status) })));
  // Who is a person: humansOf (input.humans), the set `posts approve` and the command check use.
  // When it can't be read (bus unreadable, demo or snapshot input), the role-based set the model
  // can see: display only, never used to decide an action.
  const humans: Set<string> = input.humans
    ? new Set(input.humans)
    : new Set(['human', ...input.agents.filter((a) => a.role === 'human').map((a) => a.id), ...(input.me?.role === 'human' ? [input.me.id] : [])]);
  // A claim held by a person never goes stale (decision 0043); an agent's does after the TTL.
  const stale = (c: Claim) => isStaleFor(c, humans, now);

  const cats = categorize(input.project ?? {}, input.opportunities);
  const inReview = new Set(input.prs.map((p) => p.request?.opp).filter(Boolean));
  const stageOf = (status: string, id: string) =>
    status === 'rejected' ? -1 : status === 'done' ? 5 : status === 'in-progress' ? (inReview.has(id) ? 4 : 3) : status === 'selected' ? 2 : status === 'scored' ? 1 : 0;
  const items: ItemPin[] = input.opportunities.map((o) => {
    const r = ranked.get(o.id)!;
    const c = claimByOpp.get(o.id);
    const status = c && isOpen(o.status) ? 'in-progress' : o.status;
    return {
      id: o.id,
      title: o.title,
      theater: theaterOf(o),
      category: cats.of.get(o.id)!,
      stage: stageOf(status, o.id),
      status,
      wsjf: r.wsjf,
      ready: r.readiness.ready,
      blockedBy: r.readiness.blockedBy,
      mode: o.agent_mode,
      holder: c?.agent ?? null,
      stale: c ? stale(c) : false,
      effort: o.scores?.effort ?? null,
      summary: short(o.summary.replace(/\s+/g, ' '), 400),
      dependsOn: o.depends_on,
      unblocks: unblocks.get(o.id) ?? 0,
      due: o.due ?? null,
      owner: o.owner ?? null,
      daysLeft: o.due && isOpen(o.status) ? daysUntil(o.due, now) : null,
    };
  });
  const itemById = new Map(items.map((i) => [i.id, i]));
  const theaterOfOpp = (opp?: string | null): Theater | null => (opp ? (itemById.get(opp)?.theater ?? null) : null);
  const closedOpps = new Set(items.filter((i) => !isOpen(i.status) && i.status !== 'in-progress').map((i) => i.id));

  // ── units ────────────────────────────────────────────────────────────────
  const sent24 = new Map<string, number>();
  for (const m of input.messages) if (now - Date.parse(m.at) < 24 * HOUR) sent24.set(m.from, (sent24.get(m.from) ?? 0) + 1);
  const knownAgents = new Map(input.agents.map((a) => [a.id, a]));
  // Claim holders that never said hello still appear, so nobody is invisible on the map.
  for (const c of input.claims) {
    if (!knownAgents.has(c.agent)) {
      knownAgents.set(c.agent, { id: c.agent, role: humans.has(c.agent) ? 'human' : 'builder', startedAt: c.claimedAt, lastSeenAt: c.heartbeatAt, readCursor: null });
    }
  }
  // The person at the table is always on the map, at HQ.
  if (input.me && !knownAgents.has(input.me.id)) {
    knownAgents.set(input.me.id, { id: input.me.id, role: input.me.role, startedAt: iso, lastSeenAt: iso, readCursor: null, note: 'at the Observatory' });
  }
  const units: Unit[] = [...knownAgents.values()].map((a) => {
    const holds = input.claims.filter((c) => c.agent === a.id);
    const lastSeen = [a.lastSeenAt, ...holds.map((c) => c.heartbeatAt)].sort().at(-1)!;
    const age = now - Date.parse(lastSeen);
    const state: UnitState = holds.some(stale)
      ? 'stale'
      : holds.length && age < CLAIM_TTL_HOURS * HOUR
        ? 'active'
        : age < 2 * HOUR
          ? 'active'
          : age < 7 * 24 * HOUR
            ? 'idle'
            : 'offline';
    const primary = holds.sort((x, y) => y.heartbeatAt.localeCompare(x.heartbeatAt))[0];
    return {
      id: a.id,
      role: a.role,
      theater: theaterOfOpp(primary?.opp),
      opp: primary?.opp ?? null,
      holds: holds.map((c) => c.opp),
      lastSeenAt: lastSeen,
      state,
      note: a.note ?? holds[0]?.note ?? null,
      sent24h: sent24.get(a.id) ?? 0,
    };
  });
  units.sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id));

  // ── gates ────────────────────────────────────────────────────────────────
  // A closed incident's blocker is closed with it, as in the log (docs/incidents.md).
  const asks = withoutClosedIncidentAsks(openAsks(input.messages, closedOpps, humans), input.incidents ?? []);
  const planEntries: GateEntry[] = asks
    .filter((m) => m.kind === 'decision-request')
    .map((m) => ({
      ref: m.id,
      label: `${m.opp ?? 'scope call'} · plan from ${m.from}`,
      detail: firstLine(m.body),
      theater: theaterOfOpp(m.opp) ?? 'platform',
      opp: m.opp ?? null,
      since: m.at,
      state: 'waiting' as const,
      actions: [
        act({ cmd: 'decide', label: 'Approve plan', args: { replyTo: m.id, to: m.from, opp: m.opp ?? '', verdict: 'approve' } }),
        act({ cmd: 'decide', label: 'Send back', args: { replyTo: m.id, to: m.from, opp: m.opp ?? '', verdict: 'revise' } }),
      ],
    }));

  const reviewEntries: GateEntry[] = input.prs.map((p) => {
    if (!p.request) {
      // The request cannot be read (gateOf: pending until a human repairs it). No author, branch or
      // item to show, and no action: merge would be refused and there is no item to send a reviewer to.
      const gate = unreadableRequestGate(p.pr);
      return { ref: `pr-${p.pr}`, label: `PR #${p.pr} · review request unreadable`, detail: gate.description, theater: 'platform' as const, opp: null, since: null, state: 'waiting' as const, actions: [] };
    }
    const authors = p.request.opp ? [p.request.author, ...(claimByOpp.get(p.request.opp)?.agent ? [claimByOpp.get(p.request.opp)!.agent] : [])] : [p.request.author];
    // As `review status` decides (gateOf): an unreadable review record keeps an approval pending.
    const gate = p.head ? withUnreadable(evaluate(p.request, p.reviews, p.head, authors), p.request.pr, p.unreadable ?? []) : { state: 'pending' as const, description: 'PR head unknown (is it still open?)' };
    const theater = theaterOfOpp(p.request.opp) ?? 'platform';
    return {
      ref: `pr-${p.request.pr}`,
      label: `PR #${p.request.pr} · ${p.request.opp ?? ''} by ${p.request.author}`,
      detail: gate.description,
      theater,
      opp: p.request.opp ?? null,
      since: p.request.at,
      state: gate.state === 'success' ? 'clear' : gate.state === 'failure' ? 'refused' : 'waiting',
      actions: [
        act({
          cmd: 'merge',
          label: 'Squash-merge',
          args: { pr: String(p.request.pr) },
          danger: true,
          confirm: `Squash-merge PR #${p.request.pr} into main? This rechecks the review gate, human vetoes and CI on the current head first.`,
          ...(gate.state === 'success' ? {} : { disabled: `review gate: ${gate.state}` }),
        }),
        act({ cmd: 'dispatch', label: 'Send a reviewer', args: { opp: p.request.opp ?? '', to: 'reviewer', note: `Review PR #${p.request.pr} with the lodestar-review skill.` } }),
      ],
    };
  });

  const releaseEntries: GateEntry[] = input.apps.map((a) => ({
    ref: `app-${a.app}`,
    label: a.name,
    detail: a.blocking.length
      ? `${a.blocking.length} release-critical journey(s) not green: ${a.blocking.map((b) => b.id).join(', ')}`
      : a.lockedBy
        ? `release in progress (lock held by ${a.lockedBy})`
        : `all release-critical journeys green${a.lastRelease ? ` · last release ${a.lastRelease.verdict}` : ''}`,
    theater: 'platform' as const,
    opp: null,
    since: a.lastRelease?.at ?? null,
    state: a.blocking.length ? 'blocked' : a.lockedBy ? 'waiting' : 'clear',
    actions: [
      act({ cmd: 'check-app', label: 'Run checks', args: { app: a.app } }),
      act({
        cmd: 'ship',
        label: 'Ship',
        args: { app: a.app },
        danger: true,
        confirm: `Release ${a.name}? The release gate reruns its critical journeys and refuses on red.`,
        ...(a.canShip ? {} : { disabled: 'no release.command in app.json' }),
      }),
    ],
  }));

  // Advisory only: LiveCommander checks the same rule against a fresh bus read on every command.
  const humansSet = input.humans ? new Set(input.humans) : undefined;
  const blocked = canCommand ? publishBlock(input.me, input.humans, input.humansError) : undefined;
  const configBlock = canCommand && input.publishError !== undefined ? `Can't approve here: the publish settings in lodestar.yaml can't be read (${oneLine(input.publishError, 160)})` : undefined;
  const publishEntries: GateEntry[] = input.posts
    .filter((p) => p.state === 'queued' || p.state === 'approved')
    .map((p) => {
      const approveBlock = blocked ?? (canCommand && input.me?.id === p.author ? 'You wrote this post: the author never approves it.' : undefined) ?? configBlock;
      return {
        ref: p.id,
        label: `${p.channel} · from ${p.author}`,
        detail: short(p.body.replace(/\s+/g, ' '), 200),
        theater: p.theater,
        opp: p.opp ?? null,
        since: p.queuedAt,
        state: p.state === 'approved' ? 'clear' : 'waiting',
        actions:
          p.state === 'queued'
            ? [
                act({ cmd: 'approve-post', label: 'Approve', args: { id: p.id }, confirm: `Approve this ${p.channel} post for publishing? Once a publisher sends it, it is public.`, ...(approveBlock ? { disabled: approveBlock } : {}) }),
                act({ cmd: 'reject-post', label: 'Reject', args: { id: p.id }, ...(blocked ? { disabled: blocked } : {}) }),
              ]
            : [],
        post: postGateInfo(p, input.publish, input.publishError, humansSet),
      };
    });

  const gates: Gate[] = [
    { id: 'plan', name: 'Plan gate', rule: 'plans sent to the human stay here until a human answers; at hold or auto the plan check may clear the agent sooner', entries: planEntries, waiting: planEntries.length },
    { id: 'review', name: 'Review gate', rule: 'a different agent must approve the exact head commit before merge', entries: reviewEntries, waiting: reviewEntries.filter((e) => e.state !== 'clear').length },
    { id: 'release', name: 'Release gate', rule: 'release-critical journeys must be green on the real path', entries: releaseEntries, waiting: releaseEntries.filter((e) => e.state !== 'clear').length },
    { id: 'publish', name: 'Publish gate', rule: 'nothing goes out until approved; the publish check says who may approve, never the author', entries: publishEntries, waiting: publishEntries.filter((e) => e.state === 'waiting').length },
  ];

  // ── oracle: what needs you ───────────────────────────────────────────────
  const needsYou: OracleItem[] = [];
  for (const m of asks) {
    needsYou.push({
      id: m.id,
      severity: m.kind === 'blocker' ? 'serious' : 'warning',
      kind: m.kind,
      title: `${m.kind === 'decision-request' ? 'Decision' : m.kind === 'blocker' ? 'Blocker' : 'Question'} from ${m.from}${m.opp ? ` on ${m.opp}` : ''}`,
      detail: short(m.body, 600),
      theater: theaterOfOpp(m.opp),
      opp: m.opp ?? null,
      since: m.at,
      actions:
        m.kind === 'decision-request'
          ? [
              act({ cmd: 'decide', label: 'Approve', args: { replyTo: m.id, to: m.from, opp: m.opp ?? '', verdict: 'approve' } }),
              act({ cmd: 'decide', label: 'Send back', args: { replyTo: m.id, to: m.from, opp: m.opp ?? '', verdict: 'revise' } }),
            ]
          : [act({ cmd: 'message', label: 'Answer', args: { to: m.from, kind: 'answer', replyTo: m.id, opp: m.opp ?? '' } })],
    });
  }
  for (const p of input.posts.filter((p) => p.state === 'queued')) {
    needsYou.push({
      id: p.id,
      severity: 'warning',
      kind: 'post',
      title: `Post for ${p.channel} waiting at the publish gate`,
      detail: short(p.body, 600),
      theater: p.theater,
      opp: p.opp ?? null,
      since: p.queuedAt,
      actions: publishEntries.find((e) => e.ref === p.id)?.actions ?? [],
    });
  }
  for (const a of input.apps.filter((a) => a.blocking.length)) {
    needsYou.push({
      id: `app-${a.app}`,
      severity: 'critical',
      kind: 'release',
      title: `${a.name}: release blocked`,
      detail: a.blocking.map((b) => `${b.id} [${b.status}] ${b.why}`).join('\n'),
      theater: 'platform',
      opp: null,
      since: null,
      actions: releaseEntries.find((e) => e.ref === `app-${a.app}`)!.actions.slice(0, 1),
    });
  }
  for (const c of input.claims.filter(stale)) {
    needsYou.push({
      id: `stale-${c.opp}`,
      severity: 'serious',
      kind: 'stale-claim',
      title: `${c.opp} held by ${c.agent} has gone quiet`,
      detail: `No heartbeat since ${c.heartbeatAt}. Release it or hand it to someone else.`,
      theater: theaterOfOpp(c.opp),
      opp: c.opp,
      since: c.heartbeatAt,
      actions: [
        act({ cmd: 'release-claim', label: 'Release claim', args: { opp: c.opp, holder: c.agent }, confirm: `Take ${c.opp} away from ${c.agent}?` }),
        act({ cmd: 'dispatch', label: 'Send someone else', args: { opp: c.opp, to: 'builder' } }),
      ],
    });
  }
  for (const r of reviewEntries.filter((e) => e.state === 'clear')) {
    needsYou.push({ id: `merge-${r.ref}`, severity: 'info', kind: 'merge', title: `${r.label}: approved, ready to merge`, detail: r.detail, theater: r.theater, opp: r.opp, since: r.since, actions: r.actions.slice(0, 1) });
  }
  for (const e of input.events.filter((e) => e.severity === 'incident' && now - Date.parse(e.at) < 24 * HOUR)) {
    needsYou.push({ id: e.id, severity: 'critical', kind: 'incident', title: e.title, detail: e.detail ?? `reported by ${e.from}`, theater: e.theater, opp: e.opp ?? null, since: e.at, actions: [act({ cmd: 'message', label: 'Reply', args: { to: e.from, kind: 'answer', opp: e.opp ?? '' } })] });
  }
  // Due dates: an open item past its day, and a selected human-led item nobody has dated.
  for (const d of dueItems(input.opportunities, now).filter((d) => d.state === 'overdue')) {
    const to = d.owner === 'human' ? 'human' : itemById.get(d.id)?.holder;
    needsYou.push({
      id: `due-${d.id}`,
      severity: 'serious',
      kind: 'due',
      title: `${d.id} is ${describeDays(d.daysLeft)}`,
      detail: `Due ${d.due}${d.owner ? `, owner ${d.owner}` : ''}. ${d.title}`,
      theater: theaterOfOpp(d.id),
      opp: d.id,
      since: new Date(Date.parse(`${d.due}T00:00:00Z`) + DAY_MS).toISOString(),
      actions: to ? [act({ cmd: 'message', label: 'Ask about it', args: { to, kind: 'question', opp: d.id } })] : [],
    });
  }
  for (const o of undatedHumanLed(input.opportunities)) {
    needsYou.push({ id: `undated-${o.id}`, severity: 'info', kind: 'undated', title: `${o.id} has no due date`, detail: `Human-led and selected${o.owner ? `, owner ${o.owner}` : ''}: agents can't pick it up, so without a date nothing says it is late. ${o.title}`, theater: theaterOfOpp(o.id), opp: o.id, since: null, actions: [] });
  }
  const sevRank = { critical: 0, serious: 1, warning: 2, info: 3 };
  needsYou.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || (a.since ?? '').localeCompare(b.since ?? ''));

  // ── oracle: prophecy ─────────────────────────────────────────────────────
  const openItems = items.filter((i) => isOpen(i.status) || i.status === 'in-progress');
  const nextUp = items
    .filter((i) => i.ready && !i.holder && i.mode !== 'human-led')
    .sort((a, b) => (b.wsjf ?? -1) - (a.wsjf ?? -1))
    .slice(0, 5);
  const prophecy: string[] = [];
  if (nextUp[0]) prophecy.push(`${nextUp[0].id} is the best next move: WSJF ${nextUp[0].wsjf?.toFixed(2)}, ready and unclaimed. "${short(nextUp[0].title, 70)}"`);
  const keystone = [...openItems].sort((a, b) => b.unblocks - a.unblocks)[0];
  if (keystone && keystone.unblocks > 1) prophecy.push(`${keystone.id} is the keystone: ${keystone.unblocks} open items wait behind it.`);
  const soon = input.claims.filter((c) => {
    if (humans.has(c.agent)) return false; // a person's claim never goes stale
    const left = Date.parse(c.heartbeatAt) + CLAIM_TTL_HOURS * HOUR - now;
    return left > 0 && left < 6 * HOUR;
  });
  if (soon.length) prophecy.push(`${soon.map((c) => c.opp).join(', ')} will go stale within 6 hours without a heartbeat.`);
  const waitingReview = reviewEntries.filter((e) => e.state === 'waiting').length;
  const reviewers = units.filter((u) => u.role === 'reviewer' && u.state === 'active').length;
  if (waitingReview && !reviewers) prophecy.push(`${waitingReview} PR(s) await review and no reviewer is active. Dispatch one or work stalls at the review gate.`);
  const idle = units.filter((u) => u.role === 'builder' && u.state !== 'offline' && !u.holds.length);
  if (idle.length && nextUp.length) prophecy.push(`${idle.length} builder(s) idle while ${nextUp.length} item(s) are ready: ${idle.map((u) => u.id).join(', ')}.`);
  const quietTheaters = THEATERS.filter((t) => !openItems.some((i) => i.theater === t) && !input.events.some((e) => e.theater === t));
  if (quietTheaters.length) prophecy.push(`No stars yet in ${quietTheaters.map((t) => THEATER_INFO[t].name).join(', ')}. Nothing in the matrix targets ${quietTheaters.length > 1 ? 'them' : 'it'} yet.`);
  const points = (xs: ItemPin[]) => xs.reduce((s, i) => s + (i.effort ?? 0), 0);
  const doneItems = items.filter((i) => i.status === 'done');
  const burndown = { doneItems: doneItems.length, openItems: openItems.length, donePoints: points(doneItems), openPoints: points(openItems) };
  if (burndown.doneItems + burndown.openItems) {
    prophecy.push(`${burndown.doneItems} of ${burndown.doneItems + burndown.openItems} items done; ${burndown.openPoints} points of scored work remain.`);
  }

  // ── couriers & ledger ────────────────────────────────────────────────────
  const couriers: Courier[] = input.messages.slice(-60).map((m) => ({
    id: m.id,
    from: m.from,
    to: m.to,
    kind: m.kind,
    opp: m.opp ?? null,
    theater: theaterOfOpp(m.opp ?? m.to.find((t) => /^OPP-\d{4}$/.test(t))),
    at: m.at,
    body: short(m.body, 400),
    replyTo: m.replyTo ?? null,
  }));
  const ledger: LedgerEntry[] = [
    ...input.messages.map((m) => ({
      id: m.id,
      type: 'message' as const,
      at: m.at,
      from: m.from,
      to: m.to,
      kind: m.kind,
      theater: theaterOfOpp(m.opp ?? m.to.find((t) => /^OPP-\d{4}$/.test(t))),
      opp: m.opp ?? null,
      title: firstLine(m.body),
      body: m.body,
    })),
    ...input.events.map((e) => ({
      id: e.id,
      type: 'event' as const,
      at: e.at,
      from: e.from,
      to: [],
      kind: e.severity,
      theater: e.theater,
      opp: e.opp ?? null,
      title: e.title,
      body: e.detail ?? '',
    })),
    ...input.posts.map((p) => ({
      id: `post-${p.id}`,
      type: 'post' as const,
      at: p.decidedAt ?? p.queuedAt,
      from: p.decidedBy ?? p.author,
      to: [p.channel],
      kind: p.state,
      theater: p.theater,
      opp: p.opp ?? null,
      title: `${p.state} · ${p.channel}`,
      body: p.body,
    })),
    // A PR whose request is unreadable has no known author to address its reviews to: left out.
    ...input.prs.flatMap((p) => {
      const q = p.request;
      if (!q) return [];
      return p.reviews.map((r) => ({
        id: `review-${q.pr}-${r.at}-${r.reviewer}`,
        type: 'review' as const,
        at: r.at,
        from: r.reviewer,
        to: [q.author],
        kind: r.verdict,
        theater: theaterOfOpp(q.opp),
        opp: q.opp ?? null,
        title: `PR #${q.pr} @ ${r.sha.slice(0, 7)}: ${r.verdict}`,
        body: r.body,
      }));
    }),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

  // ── theaters ─────────────────────────────────────────────────────────────
  const theaters: TheaterView[] = THEATERS.map((t) => {
    const its = items.filter((i) => i.theater === t);
    const waitingAtGates = gates.flatMap((g) => g.entries).filter((e) => e.theater === t && e.state !== 'clear').length;
    const incidents24h = input.events.filter((e) => e.theater === t && e.severity === 'incident' && now - Date.parse(e.at) < 24 * HOUR).length;
    const burning = incidents24h > 0 || its.some((i) => i.stale) || (t === 'platform' && input.apps.some((a) => a.blocking.length));
    return {
      id: t,
      ...THEATER_INFO[t],
      condition: burning ? 'burning' : waitingAtGates ? 'contested' : 'calm',
      items: its.filter((i) => isOpen(i.status) || i.status === 'in-progress').map((i) => i.id),
      units: units.filter((u) => u.theater === t).map((u) => u.id),
      open: its.filter((i) => isOpen(i.status) || i.status === 'in-progress').length,
      done: its.filter((i) => i.status === 'done').length,
      waitingAtGates,
      incidents24h,
    };
  });

  // ── the project as a star system ─────────────────────────────────────────
  const gateEntries = gates.flatMap((g) => g.entries);
  const categories: CategoryView[] = cats.categories.map((c) => {
    const its = items.filter((i) => i.category === c.id);
    const ids = new Set(its.map((i) => i.id));
    const waitingAtGates = gateEntries.filter((e) => e.state !== 'clear' && e.opp && ids.has(e.opp)).length;
    const burning = its.some((i) => i.stale) || input.events.some((e) => e.severity === 'incident' && now - Date.parse(e.at) < 24 * HOUR && ((e.opp && ids.has(e.opp)) || (!e.opp && c.theater === e.theater)));
    return {
      id: c.id,
      name: c.name,
      color: c.color,
      items: its.map((i) => i.id),
      open: its.filter((i) => i.stage >= 0 && i.stage < 5).length,
      done: its.filter((i) => i.stage === 5).length,
      inFlight: its.filter((i) => i.stage === 3 || i.stage === 4).length,
      waitingAtGates,
      condition: burning ? 'burning' : waitingAtGates ? 'contested' : 'calm',
    };
  });

  const crew = units.filter((u) => u.role !== 'human');
  const agentCounts = { active: crew.filter((u) => u.state === 'active').length, idle: crew.filter((u) => u.state === 'idle').length, stale: crew.filter((u) => u.state === 'stale').length };
  const reasons: string[] = [];
  let score = 100;
  const take = (n: number, why: string) => {
    score -= n;
    reasons.push(why);
  };
  if (agentCounts.stale) take(Math.min(40, agentCounts.stale * 20), `${agentCounts.stale} agent(s) hold a claim that has gone quiet`);
  const incidents = input.events.filter((e) => e.severity === 'incident' && now - Date.parse(e.at) < 24 * HOUR).length;
  if (incidents) take(Math.min(30, incidents * 15), `${incidents} incident(s) in the last 24 hours`);
  const blockedApps = input.apps.filter((a) => a.blocking.length).length;
  if (blockedApps) take(15, `${blockedApps} release(s) blocked at the release gate`);
  const asksOpen = needsYou.filter((n) => n.kind === 'decision-request' || n.kind === 'question' || n.kind === 'blocker').length;
  if (asksOpen) take(Math.min(20, asksOpen * 5), `${asksOpen} ask(s) wait on a person`);
  if (waitingReview && !reviewers) take(10, `${waitingReview} PR(s) await review with no reviewer active`);
  if (idle.length && nextUp.length) take(5, `${idle.length} builder(s) idle while work is ready`);
  score = Math.max(0, Math.round(score));
  const lastActivity = Math.max(0, ...crew.map((u) => Date.parse(u.lastSeenAt)).filter(Number.isFinite));
  const dormant = !agentCounts.active && !agentCounts.stale && now - lastActivity > 48 * HOUR;
  const starState: StarState = dormant ? 'dormant' : score >= 80 ? 'steady' : score >= 55 ? 'busy' : 'strained';
  if (dormant) reasons.unshift(crew.length ? 'no agent has been seen for two days' : 'no agents have joined yet');
  const shipped7d = input.opportunities.filter((o) => o.status === 'done' && o.actuals && now - Date.parse(o.actuals.completed_at) < 7 * 24 * HOUR).length;
  const star: AiStar = { state: starState, score, agents: agentCounts, shipped7d, reasons };

  const name = input.project?.name ?? input.projectName ?? input.source;
  const projectId = slugify(name);
  const ventureName = input.project?.venture ?? name;
  const mine: SkyProject & { current: boolean } = {
    id: projectId,
    name: name.slice(0, 60),
    state: starState,
    score,
    open: burndown.openItems,
    done: burndown.doneItems,
    needsYou: needsYou.length,
    agents: agentCounts.active,
    at: iso,
    categories: categories.slice(0, 12).map((c) => ({ id: c.id, name: c.name, color: c.color, open: c.open, done: c.done })),
    current: true,
  };
  const ventures: SkyVenture[] = (input.portfolio?.ventures ?? []).map((v) => ({ id: v.id, name: v.name, projects: v.projects.map((p) => ({ ...p, current: false })) }));
  const home = ventures.find((v) => v.id === slugify(ventureName) || v.name === ventureName);
  // The live project replaces the file's copy of itself, in its own venture only: another venture may
  // have a different project with the same short name.
  if (home) home.projects = [mine, ...home.projects.filter((p) => p.id !== projectId)];
  else ventures.unshift({ id: slugify(ventureName), name: ventureName, projects: [mine] });
  // Every view looks a project up by id alone, so ids are made unique across the whole sky. The live
  // project keeps its own; any other project that collides is renamed after its venture.
  const taken = new Set<string>([projectId]);
  for (const v of ventures) {
    for (const p of v.projects) {
      if (p.current) continue;
      let id = p.id;
      if (taken.has(id)) id = `${v.id}-${p.id}`;
      for (let n = 2; taken.has(id); n++) id = `${v.id}-${p.id}-${n}`;
      p.id = id;
      taken.add(id);
    }
  }

  return {
    at: iso,
    mode: input.mode,
    source: input.source,
    me: input.me,
    canCommand,
    ...(commandBlock ? { commandBlock } : {}),
    project: { id: projectId, name, venture: ventureName, categories, star },
    sky: { ventures: ventures.filter((v) => v.projects.length) },
    theaters,
    items,
    units,
    gates,
    couriers,
    ledger,
    oracle: { needsYou, prophecy, burndown, nextUp: nextUp.map((i) => i.id) },
    apps: input.apps,
    posts: input.posts,
    channels: input.channels ?? [],
    warnings: input.warnings,
  };
}

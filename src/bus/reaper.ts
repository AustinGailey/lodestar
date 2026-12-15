/**
 * Bus hygiene (`lodestar reap`): stale claims get a warning, then are released after a grace
 * period; old messages about finished work move to `archive/messages/`. Any registered agent may
 * run it. Every decision is made inside the transaction that writes it, so a heartbeat, a
 * re-claim or another reaper running at the same time makes the push retry against the new tip
 * and the decision is taken again.
 */
import { fetchBus, transact, type BusView, type Change } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';
import { claimPath, isStale, listClaims, type Claim } from './claims.ts';
import { listIncidents, type Incident } from './incidents.ts';
import { listMessages, newMessage, type Message } from './messages.ts';
import { newEvent } from './events.ts';
import { openAsks } from '../warroom/model.ts';

/** Marks the reaper's warnings, whoever ran it, so a later run can find them. */
export const REAP_TAG = '[lodestar reap]';
export const DEFAULT_GRACE_HOURS = 24;
export const DEFAULT_ARCHIVE_DAYS = 30;
export const ARCHIVE_DIR = 'archive/messages';

export interface ReapPlan {
  warn: Claim[];
  release: { claim: Claim; warnedAt: string }[];
  /** Stale claims carrying a human's decision: warned, never released. */
  keptForHuman: Claim[];
  archive: string[];
}

const hours = (from: string, now: number) => (now - Date.parse(from)) / 3600_000;

/** The reaper's latest warning to this claim's holder since its last heartbeat, if any. */
export function lastWarning(messages: Message[], claim: Claim): Message | undefined {
  return messages
    .filter((m) => m.kind === 'blocker' && m.body.startsWith(REAP_TAG) && m.opp === claim.opp && m.to.includes(claim.agent) && m.at > claim.heartbeatAt)
    .at(-1);
}

/**
 * What to do about claims. Claims held by a human identity are left alone. Claims a human
 * assigned to an agent are treated like any other: a holder who stops heartbeating loses it. Claims carrying a human's decision (`--for-human`) only
 * ever get the warning, since releasing them would drop the record of that decision.
 */
export function planClaims(
  claims: Claim[],
  messages: Message[],
  { graceHours = DEFAULT_GRACE_HOURS, now = Date.now(), humans = new Set<string>() }: { graceHours?: number; now?: number; humans?: Set<string> } = {},
): Omit<ReapPlan, 'archive'> {
  const plan: Omit<ReapPlan, 'archive'> = { warn: [], release: [], keptForHuman: [] };
  for (const c of claims) {
    // People don't heartbeat; a claim a human holds is theirs until they release it.
    if (!isStale(c, now) || humans.has(c.agent)) continue;
    const warned = lastWarning(messages, c);
    if (!warned) plan.warn.push(c);
    else if (c.humanDecision) plan.keptForHuman.push(c);
    else if (hours(warned.at, now) >= graceHours) plan.release.push({ claim: c, warnedAt: warned.at });
  }
  return plan;
}

/**
 * Messages that can move to the archive: older than `archiveDays`, and in a conversation (a
 * message plus everything linked to it by replies) where every message is old, about no item or
 * an item closed on main, and not an ask a human still has open. Conversations move whole, so an
 * archived reply can never reopen an ask that stays, and a plan check gives the same answer.
 * `keep` names messages that must stay whatever their age; their whole conversation stays with them.
 */
export function planArchive(
  messages: Message[],
  closed: Set<string>,
  humans: Set<string>,
  { archiveDays = DEFAULT_ARCHIVE_DAYS, now = Date.now(), keep }: { archiveDays?: number; now?: number; keep?: (m: Message) => boolean } = {},
): string[] {
  const open = new Set(openAsks(messages, closed, humans).map((m) => m.id));
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const m of messages) parent.set(m.id, m.id);
  for (const m of messages) if (m.replyTo && parent.has(m.replyTo)) parent.set(find(m.id), find(m.replyTo));
  const eligible = (m: Message) => hours(m.at, now) >= archiveDays * 24 && !keep?.(m) && !open.has(m.id) && (!m.opp || closed.has(m.opp)) && !m.to.some((t) => /^OPP-\d+$/.test(t) && !closed.has(t));
  const groupOk = new Map<string, boolean>();
  for (const m of messages) groupOk.set(find(m.id), (groupOk.get(find(m.id)) ?? true) && eligible(m));
  return messages.filter((m) => groupOk.get(find(m.id))).map((m) => m.id);
}

/**
 * Fix items of false alarms: the incident is closed, the item has no file on main and nobody holds
 * a claim on it, live or stale. Such an item never reaches main, so "closed on main" would never
 * let its conversation go. An id counts only when every incident naming it is closed. Without
 * `onMain` (main could not be read) there are none: an unread main is not an empty one.
 */
export function falseAlarmItems(incidents: Incident[], claims: Claim[], onMain: Set<string> | undefined): Set<string> {
  const out = new Set<string>();
  if (!onMain) return out;
  const claimed = new Set(claims.map((c) => c.opp));
  const stillOpen = new Set(incidents.filter((i) => i.state !== 'closed').map((i) => i.item.id));
  for (const i of incidents) {
    const id = i.item.id;
    if (i.state === 'closed' && !stillOpen.has(id) && !onMain.has(id) && !claimed.has(id)) out.add(id);
  }
  return out;
}

/** What an `autonomy check` reads from the bus about an item: plans, decisions and orders. */
const readByChecks = (m: Message, ids: Set<string>) =>
  (m.kind === 'decision-request' || m.kind === 'decision' || m.kind === 'order') && ((m.opp !== undefined && ids.has(m.opp)) || m.to.some((t) => ids.has(t)));

export interface ArchiveInput {
  /** Items done or rejected on main. */
  closed: Set<string>;
  humans: Set<string>;
  incidents?: Incident[];
  claims?: Claim[];
  /** Every item with a file on main. Absent: main could not be read, and nothing is widened. */
  onMain?: Set<string>;
  archiveDays?: number;
  now?: number;
}

/**
 * The archive rule with its second source of closed items: the fix item of a false alarm counts as
 * closed too (`falseAlarmItems`). The age, whole-conversation and open-ask rules are `planArchive`'s,
 * unchanged. One thing stays behind: a conversation holding a plan, a decision or an order about
 * such an item, since those are what `autonomy check` reads and its answer must not change.
 */
export function planArchiveWithFalseAlarms(messages: Message[], { closed, humans, incidents = [], claims = [], onMain, archiveDays, now }: ArchiveInput): string[] {
  const falseAlarms = falseAlarmItems(incidents, claims, onMain);
  if (!falseAlarms.size) return planArchive(messages, closed, humans, { archiveDays, now });
  return planArchive(messages, new Set([...closed, ...falseAlarms]), humans, { archiveDays, now, keep: (m) => readByChecks(m, falseAlarms) });
}

function warningBody(c: Claim, graceHours: number): string {
  return `${REAP_TAG} Your claim on ${c.opp} is stale: no heartbeat since ${c.heartbeatAt}. Run \`lodestar heartbeat ${c.opp}\` if you are still on it, or \`lodestar release ${c.opp}\`. ${
    c.humanDecision ? 'It carries a human decision, so it will not be released automatically.' : `Otherwise it is released in ${graceHours}h.`
  }`;
}

function claimChanges(view: BusView, agent: Agent, graceHours: number, now: number, humans: Set<string>): { plan: Omit<ReapPlan, 'archive'>; changes: Change[] } {
  const at = new Date(now).toISOString();
  const plan = planClaims(listClaims(view), listMessages(view), { graceHours, now, humans });
  const changes: Change[] = [];
  for (const c of plan.warn) {
    const m = newMessage(agent.id, { to: [c.agent], kind: 'blocker', opp: c.opp, body: warningBody(c, graceHours) }, at);
    changes.push({ path: m.path, content: m.content });
  }
  for (const { claim: c, warnedAt } of plan.release) {
    changes.push({ path: claimPath(c.opp), delete: true });
    const e = newEvent(
      agent.id,
      {
        theater: 'platform',
        severity: 'warning',
        title: `Released stale claim on ${c.opp} (was ${c.agent})`,
        detail: `Last heartbeat ${c.heartbeatAt}; warned ${warnedAt}; released by ${agent.id}.`,
        opp: c.opp,
      },
      at,
    );
    changes.push({ path: e.path, content: e.content });
  }
  return { plan, changes };
}

/** Incidents and claims are read from the same view as the messages, so the decision is retaken when either changes under it. */
function archiveChanges(view: BusView, opts: Pick<ReapOptions, 'closed' | 'humans' | 'onMain'>, archiveDays: number, now: number): { ids: string[]; changes: Change[] } {
  const ids = planArchiveWithFalseAlarms(listMessages(view), { closed: opts.closed, humans: opts.humans, incidents: listIncidents(view), claims: listClaims(view), onMain: opts.onMain, archiveDays, now });
  const changes: Change[] = [];
  for (const id of ids) {
    const from = `messages/${id}.md`;
    changes.push({ path: `${ARCHIVE_DIR}/${id}.md`, content: view.read(from)! }, { path: from, delete: true });
  }
  return { ids, changes };
}

export interface ReapOptions {
  graceHours?: number;
  archiveDays?: number;
  dryRun?: boolean;
  /** Items done or rejected on main; their old messages may be archived. */
  closed: Set<string>;
  /**
   * Every item with a file on main. With it, the fix item of a closed incident that is not on main
   * and has no claim counts as closed too (a false alarm). Without it nothing is widened.
   */
  onMain?: Set<string>;
  humans: Set<string>;
  now?: () => number;
  /** Read-only view for dry runs (defaults to a fresh fetch). */
  view?: BusView;
}

/** Warn and release stale claims (one commit), then archive old messages (one commit). */
export function reap(repo: string, agent: Agent, opts: ReapOptions): ReapPlan {
  const graceHours = opts.graceHours ?? DEFAULT_GRACE_HOURS;
  const archiveDays = opts.archiveDays ?? DEFAULT_ARCHIVE_DAYS;
  const now = opts.now ?? Date.now;
  if (opts.dryRun) {
    const view = opts.view ?? fetchBus(repo);
    const t = now();
    return { ...claimChanges(view, agent, graceHours, t, opts.humans).plan, archive: archiveChanges(view, opts, archiveDays, t).ids };
  }
  let claims!: Omit<ReapPlan, 'archive'>;
  transact(repo, `reap: claims by ${agent.id}`, identityOf(agent), (view) => {
    const r = claimChanges(view, agent, graceHours, now(), opts.humans);
    claims = r.plan;
    return r.changes;
  });
  let archive: string[] = [];
  transact(repo, `reap: archive by ${agent.id}`, identityOf(agent), (view) => {
    const r = archiveChanges(view, opts, archiveDays, now());
    archive = r.ids;
    return r.changes;
  });
  return { ...claims, archive };
}

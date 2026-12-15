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
 */
export function planArchive(messages: Message[], closed: Set<string>, humans: Set<string>, { archiveDays = DEFAULT_ARCHIVE_DAYS, now = Date.now() } = {}): string[] {
  const open = new Set(openAsks(messages, closed, humans).map((m) => m.id));
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const m of messages) parent.set(m.id, m.id);
  for (const m of messages) if (m.replyTo && parent.has(m.replyTo)) parent.set(find(m.id), find(m.replyTo));
  const eligible = (m: Message) => hours(m.at, now) >= archiveDays * 24 && !open.has(m.id) && (!m.opp || closed.has(m.opp)) && !m.to.some((t) => /^OPP-\d+$/.test(t) && !closed.has(t));
  const groupOk = new Map<string, boolean>();
  for (const m of messages) groupOk.set(find(m.id), (groupOk.get(find(m.id)) ?? true) && eligible(m));
  return messages.filter((m) => groupOk.get(find(m.id))).map((m) => m.id);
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

function archiveChanges(view: BusView, closed: Set<string>, humans: Set<string>, archiveDays: number, now: number): { ids: string[]; changes: Change[] } {
  const ids = planArchive(listMessages(view), closed, humans, { archiveDays, now });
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
    return { ...claimChanges(view, agent, graceHours, t, opts.humans).plan, archive: archiveChanges(view, opts.closed, opts.humans, archiveDays, t).ids };
  }
  let claims!: Omit<ReapPlan, 'archive'>;
  transact(repo, `reap: claims by ${agent.id}`, identityOf(agent), (view) => {
    const r = claimChanges(view, agent, graceHours, now(), opts.humans);
    claims = r.plan;
    return r.changes;
  });
  let archive: string[] = [];
  transact(repo, `reap: archive by ${agent.id}`, identityOf(agent), (view) => {
    const r = archiveChanges(view, opts.closed, opts.humans, archiveDays, now());
    archive = r.ids;
    return r.changes;
  });
  return { ...claims, archive };
}

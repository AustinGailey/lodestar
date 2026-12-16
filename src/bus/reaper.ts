/**
 * Bus hygiene (`lodestar reap`): stale claims get a warning, then are released after a grace
 * period; old messages about finished work move to `archive/messages/`; old signal records move
 * to `archive/signals/` while each name keeps its latest periods. Any registered agent may
 * run it. Every decision is made inside the transaction that writes it, so a heartbeat, a
 * re-claim or another reaper running at the same time makes the push retry against the new tip
 * and the decision is taken again.
 */
import { fetchBus, transact, type BusView, type Change } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';
import { claimPath, isStaleFor, listClaims, skippedClaimItems, UNREADABLE_HOLDER, type Claim } from './claims.ts';
import { listIncidents, type Incident } from './incidents.ts';
import { listMessages, newMessage, parseMessage, type Message } from './messages.ts';
import { newEvent } from './events.ts';
import { listPosts } from './posts.ts';
import { heldPosts, type HeldPost } from '../publish/rules.ts';
import type { Skipped } from './malformed.ts';
import { openAsks } from '../warroom/model.ts';
import { assessSignal, granularityOf, granularityOfName, maxValueOf, readSignals, signalPath, written, type SignalRecord, type SignalsConfig } from '../signals/signals.ts';

/** Marks the reaper's warnings, whoever ran it, so a later run can find them. */
export const REAP_TAG = '[lodestar reap]';
export const DEFAULT_GRACE_HOURS = 24;
export const DEFAULT_ARCHIVE_DAYS = 30;
export const ARCHIVE_DIR = 'archive/messages';
/** Signal records older than this many days may move to the archive. */
export const DEFAULT_SIGNAL_DAYS = 180;
/** The least `--signal-days` may be: the intake reads the last 30 days of records by default. */
export const MIN_SIGNAL_DAYS = 30;
/** The latest periods of each name that never move, however old. */
export const KEEP_PERIODS = 12;
export const SIGNAL_ARCHIVE_DIR = 'archive/signals';

export interface ReapPlan {
  warn: Claim[];
  release: { claim: Claim; warnedAt: string }[];
  /** Stale claims carrying a human's decision: warned, never released. */
  keptForHuman: Claim[];
  archive: string[];
  /** Paths of the signal records moved to `archive/signals/`. */
  signals: string[];
  /** Set when the signal step failed; the claims and messages steps were already done and stand. */
  signalsError?: string;
  /**
   * Unreadable message records. While there is one, no message moves: nobody can tell which
   * conversation it belongs to, or whether it is an ask a human still has open.
   */
  archiveHeldBy?: string[];
  /**
   * Approved posts a human must settle: a send lock nobody finished, or a send hold. Listed only:
   * reap writes nothing about posts, and never touches a lock or a hold.
   */
  heldPosts: HeldPost[];
  /** Set when the posts could not be read; `heldPosts` is then empty and nothing else changes. */
  heldPostsNote?: string;
}
type ClaimPlan = Pick<ReapPlan, 'warn' | 'release' | 'keptForHuman'>;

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
): ClaimPlan {
  const plan: ClaimPlan = { warn: [], release: [], keptForHuman: [] };
  for (const c of claims) {
    // People don't heartbeat; a claim a human holds is theirs until they release it (decision 0043).
    if (!isStaleFor(c, humans, now)) continue;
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

/**
 * Signal records that can move to the archive. A record moves only when both hold: it was
 * recorded more than `signalDays` ago, and its period is not among its name's latest KEEP_PERIODS
 * periods. Periods are counted in the granularity the name keeps, by period: every write of a
 * kept period stays, corrections included, so a later `signal record` still sees them.
 *
 * A reap never changes what a name shows. A name takes its granularity from its first record, so
 * when the oldest record left would be of another granularity (a record that got onto the bus by
 * hand), the name's first record stays. Then the plan for a name is checked: its granularity, and
 * with `config` its view (latest value, previous period, change), must be the same with and
 * without the records to move, or nothing of that name moves.
 *
 * Takes well-formed records only (`readSignals`): a file that does not parse is never seen here,
 * so it is never moved or counted. Declared or not makes no difference.
 */
export function planSignalArchive(records: SignalRecord[], { signalDays = DEFAULT_SIGNAL_DAYS, now = Date.now(), config }: { signalDays?: number; now?: number; config?: SignalsConfig } = {}): string[] {
  const cutoff = now - signalDays * 24 * 3600_000;
  const byName = new Map<string, SignalRecord[]>();
  for (const r of records) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
  const out: string[] = [];
  for (const [name, unsorted] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    const own = [...unsorted].sort(written);
    const granularity = granularityOfName(own);
    const inKept = (r: SignalRecord) => granularityOf(r.period) === granularity;
    // Zero-padded and of one granularity, so text order is time order.
    const kept = new Set([...new Set(own.filter(inKept).map((r) => r.period))].sort().slice(-KEEP_PERIODS));
    const move = new Set(own.filter((r) => Date.parse(r.at) < cutoff && !(inKept(r) && kept.has(r.period))));
    const left = () => own.filter((r) => !move.has(r));
    if (granularityOfName(left()) !== granularity) move.delete(own[0]!);
    if (!move.size) continue;
    const after = left();
    const shown = (rs: SignalRecord[]) => {
      if (!config) return '';
      const visible = rs.filter((r) => r.value <= maxValueOf(config, name));
      return JSON.stringify([granularityOfName(visible), assessSignal(name, visible, config.get(name))]);
    };
    if (granularityOfName(after) !== granularity || shown(after) !== shown(own)) continue;
    out.push(...own.filter((r) => move.has(r)).map(signalPath));
  }
  return out;
}

function warningBody(c: Claim, graceHours: number): string {
  return `${REAP_TAG} Your claim on ${c.opp} is stale: no heartbeat since ${c.heartbeatAt}. Run \`lodestar heartbeat ${c.opp}\` if you are still on it, or \`lodestar release ${c.opp}\`. ${
    c.humanDecision ? 'It carries a human decision, so it will not be released automatically.' : `Otherwise it is released in ${graceHours}h.`
  }`;
}

function claimChanges(view: BusView, agent: Agent, graceHours: number, now: number, humans: Set<string>): { plan: ClaimPlan; changes: Change[] } {
  const at = new Date(now).toISOString();
  const claims = listClaims(view);
  const messages = listMessages(view);
  // Decision 0048: reap refuses before writing anything while a claim holder or a message author
  // is an id whose role cannot be read. Each question throws `RoleUnknown` for such an id.
  for (const c of claims) humans.has(c.agent);
  for (const m of messages) humans.has(m.from);
  const plan = planClaims(claims, messages, { graceHours, now, humans });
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

/**
 * Incidents and claims are read from the same view as the messages, so the decision is retaken when
 * either changes under it. `pending` is for a dry run: the claims step's changes that are not on the
 * view yet. The real run archives after that step is written, so the dry run plans against what it
 * would leave (released claims gone, its warnings posted) and both give the same list.
 */
function archiveChanges(view: BusView, opts: Pick<ReapOptions, 'closed' | 'humans' | 'onMain'>, archiveDays: number, now: number, pending: Change[] = []): { ids: string[]; changes: Change[]; heldBy: string[] } {
  const gone = new Set(pending.filter((c) => 'delete' in c).map((c) => c.path));
  const posted = pending.flatMap((c) => ('content' in c && c.path.startsWith('messages/') ? [parseMessage(c.path, c.content)] : []));
  const badMessages: Skipped[] = [];
  const read = listMessages(view, badMessages);
  // A skipped message may be a reply in any conversation, or a human's open ask: none can be judged whole.
  if (badMessages.length) return { ids: [], changes: [], heldBy: badMessages.map((s) => s.path) };
  const messages = posted.length ? [...read, ...posted].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)) : read;
  // A claim that cannot be read still holds its item, so its fix is no false alarm; a claim file
  // whose item cannot even be named, or an incident that cannot be read (it may be an open one
  // naming the item), leaves no false alarm at all.
  const badClaims: Skipped[] = [];
  const claims: Claim[] = listClaims(view, badClaims).filter((c) => !gone.has(claimPath(c.opp)));
  const stand = skippedClaimItems(badClaims);
  for (const opp of stand.opps) claims.push({ opp, agent: UNREADABLE_HOLDER, branch: '', claimedAt: '', heartbeatAt: '' });
  const badIncidents: string[] = [];
  const incidents = listIncidents(view, badIncidents);
  const onMain = stand.unnamed.length || badIncidents.length ? undefined : opts.onMain;
  const ids = planArchiveWithFalseAlarms(messages, { closed: opts.closed, humans: opts.humans, incidents, claims, onMain, archiveDays, now });
  const changes: Change[] = [];
  for (const id of ids) {
    const from = `messages/${id}.md`;
    changes.push({ path: `${ARCHIVE_DIR}/${id}.md`, content: view.read(from)! }, { path: from, delete: true });
  }
  return { ids, changes, heldBy: [] };
}

/** The same move as messages: the file's bytes land under the archive and the source is deleted. */
function signalChanges(view: BusView, signalDays: number, now: number, config?: SignalsConfig): { paths: string[]; changes: Change[] } {
  const paths = planSignalArchive(readSignals(view).records, { signalDays, now, config });
  const changes: Change[] = [];
  for (const from of paths) changes.push({ path: `archive/${from}`, content: view.read(from)! }, { path: from, delete: true });
  return { paths, changes };
}

/**
 * Held posts, read from a view and written nowhere. Reading them can never fail a reap: a posts
 * directory that cannot be read gives an empty list and a note.
 */
function postsStep(view: BusView, now: number): Pick<ReapPlan, 'heldPosts' | 'heldPostsNote'> {
  try {
    return { heldPosts: heldPosts(listPosts(view), now) };
  } catch (e) {
    return { heldPosts: [], heldPostsNote: `the posts could not be read, so no held post is listed (${String((e as Error)?.message ?? e).split('\n')[0]})` };
  }
}

/** `archiveHeldBy` is on a plan only when something held the archive back. */
const held = (paths: string[]) => (paths.length ? { archiveHeldBy: paths } : {});

export interface ReapOptions {
  graceHours?: number;
  archiveDays?: number;
  signalDays?: number;
  /** The declared signals: with them the signal step also checks that no name's view changes. */
  signals?: SignalsConfig;
  /** Leave signal records alone (the declarations could not be read). */
  skipSignals?: boolean;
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

/**
 * Warn and release stale claims (one commit), archive old messages (one commit), then archive old
 * signal records (one commit). Each step is its own transaction and decides inside it. The signal
 * step comes last: if it fails, the first two are already on the bus and stay, and the failure is
 * returned in `signalsError` so the caller can still say what was done.
 */
export function reap(repo: string, agent: Agent, opts: ReapOptions): ReapPlan {
  const graceHours = opts.graceHours ?? DEFAULT_GRACE_HOURS;
  const archiveDays = opts.archiveDays ?? DEFAULT_ARCHIVE_DAYS;
  const signalDays = opts.signalDays ?? DEFAULT_SIGNAL_DAYS;
  const now = opts.now ?? Date.now;
  if (opts.dryRun) {
    const view = opts.view ?? fetchBus(repo);
    const t = now();
    const claims = claimChanges(view, agent, graceHours, t, opts.humans);
    const archived = archiveChanges(view, opts, archiveDays, t, claims.changes);
    return {
      ...claims.plan,
      ...postsStep(view, t),
      archive: archived.ids,
      ...held(archived.heldBy),
      signals: opts.skipSignals ? [] : signalChanges(view, signalDays, t, opts.signals).paths,
    };
  }
  let claims!: ClaimPlan & Pick<ReapPlan, 'heldPosts' | 'heldPostsNote'>;
  transact(repo, `reap: claims by ${agent.id}`, identityOf(agent), (view) => {
    const t = now();
    const r = claimChanges(view, agent, graceHours, t, opts.humans);
    // The posts come from the same view; they add no change to this or any commit.
    claims = { ...r.plan, ...postsStep(view, t) };
    return r.changes;
  });
  let archive: string[] = [];
  let archiveHeldBy: string[] = [];
  transact(repo, `reap: archive by ${agent.id}`, identityOf(agent), (view) => {
    const r = archiveChanges(view, opts, archiveDays, now());
    archive = r.ids;
    archiveHeldBy = r.heldBy;
    return r.changes;
  });
  let signals: string[] = [];
  if (opts.skipSignals) return { ...claims, archive, ...held(archiveHeldBy), signals };
  try {
    transact(repo, `reap: signals by ${agent.id}`, identityOf(agent), (view) => {
      const r = signalChanges(view, signalDays, now(), opts.signals);
      signals = r.paths;
      return r.changes;
    });
  } catch (e) {
    return { ...claims, archive, ...held(archiveHeldBy), signals: [], signalsError: (e as Error).message.split('\n')[0]! };
  }
  return { ...claims, archive, ...held(archiveHeldBy), signals };
}

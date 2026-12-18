/**
 * The publishing rules, as pure functions (docs/publishing.md). A post goes out only when three
 * separate parties agree: its author wrote it, someone else passed the legal gate, and a third
 * approved it. A human can stand in for either of the last two.
 */
import type { Agent } from '../bus/agents.ts';
import { heldSince, isSendLocked, kindOf, publishedCommand, recordText, type QueuedPost } from '../bus/posts.ts';
import { holdVerdict, publishVerdict, type Policy, type Verdict } from '../autonomy/policy.ts';
import { holdHoursFor, needsHumanLegal, type LegalGate, type PublishConfig } from './config.ts';

/**
 * Which legal gate applies to this post: the project's, raised to `human` when its kind or its
 * channel is listed in `human_kinds`. The author picks the kind, so listing a channel is how a
 * project makes sure nothing reaches it without a human pass.
 */
export function legalGateFor(config: PublishConfig, post: { kind?: string; channel?: string }): LegalGate {
  const gate = config.legal.gate;
  if (gate === 'agent' && needsHumanLegal(config, post)) return 'human';
  return gate;
}

/**
 * Is `agent` acting as a human here? It must declare the human role and, when the registered
 * human identities are known (`humans`), be one of them. Identities are declared, not
 * authenticated (decision 0002): this stops an agent borrowing the role under its own id.
 */
export function isHumanActor(agent: Agent, humans?: Set<string>): boolean {
  return agent.role === 'human' && (humans === undefined || humans.has(agent.id));
}
/** The longest record-written name, id, state or time put into a reason; a legal note gets `NOTE_MAX`. */
const FIELD_MAX = 100;
const NOTE_MAX = 200;
/**
 * A record-written field, safe inside a reason a person reads before acting on a post (OPP-0138,
 * docs/decisions/0072-record-text-in-post-reasons.md): `recordText`, so one bounded line with no
 * backticks, quotes or command characters, or this code's own words when nothing printable is left.
 * For printing only: every rule above and below compares the raw fields.
 */
const shown = (v: unknown, fallback: string, max = FIELD_MAX) => recordText(v, max) || fallback;
const who = (id: unknown) => shown(id, 'an identity that cannot be shown');
const stateOf = (state: unknown) => shown(state, 'in a state that cannot be shown');
const NOT_REGISTERED = (id: string) => `${who(id)} declares the human role but is not registered as a human on the bus (\`lodestar hello --role human\`); it is treated as an agent`;

const kindShown = (post: { kind?: string }) => shown(kindOf(post), 'post');
const channelShown = (channel: unknown) => shown(channel, 'a channel that cannot be shown');

export type LegalState = 'off' | 'pending' | 'pass' | 'fail';

/** Where a post stands at the legal gate. With the gate off, a recorded verdict is shown but not required. */
export function legalState(config: PublishConfig, post: Pick<QueuedPost, 'kind' | 'legal'> & { channel?: string }): LegalState {
  if (post.legal) return post.legal.verdict;
  return legalGateFor(config, post) === 'off' ? 'off' : 'pending';
}

/** A legal note in brackets, as cleaned data; nothing when there is none or none of it can be shown. */
const legalNote = (note: unknown) => {
  const text = recordText(note, NOTE_MAX);
  return text ? ` (${text})` : '';
};

/** Has the post cleared the legal gate? Give `humans` (the human identities) to hold `gate: human` to a human's pass. */
export function legalCleared(config: PublishConfig, post: Pick<QueuedPost, 'kind' | 'legal' | 'author'> & { channel?: string }, humans?: Set<string>): Verdict {
  const gate = legalGateFor(config, post);
  if (gate === 'off') return { ok: true, reason: 'the legal gate is off' };
  const passer = gate === 'human' ? 'a human' : 'an agent other than its author';
  if (!post.legal) return { ok: false, reason: `waiting at the legal gate: ${passer} must record a pass (\`lodestar posts legal ID --pass\`)` };
  if (post.legal.verdict === 'fail') return { ok: false, reason: `legal: fail by ${who(post.legal.by)}${legalNote(post.legal.note)}; ${passer} must record a pass to clear it` };
  // Records are written by agents: a pass only counts if it came from someone allowed to give it.
  if (post.legal.by === post.author) return { ok: false, reason: 'the legal pass was recorded by the author; it does not count' };
  if (gate === 'human' && humans && !humans.has(post.legal.by)) return { ok: false, reason: `the legal pass is from ${who(post.legal.by)}, not a human; a human must record a pass` };
  return { ok: true, reason: `legal pass by ${who(post.legal.by)}` };
}

/**
 * May `by` record this legal verdict? Never the author. A fail can come from anyone else. A pass
 * under `gate: human` (or for a kind or channel in `human_kinds`) only from a human (a registered
 * one, when `humans` is given); and never from the agent that approved the post.
 */
export function legalRecordVerdict(
  config: PublishConfig,
  by: Agent,
  post: Pick<QueuedPost, 'author' | 'kind' | 'decidedBy'> & { channel?: string },
  verdict: 'pass' | 'fail',
  humans?: Set<string>,
): Verdict {
  if (by.id === post.author) return { ok: false, reason: 'the author of a post cannot record its legal verdict' };
  if (verdict === 'fail') return { ok: true, reason: 'anyone but the author can fail a post at the legal gate' };
  if (isHumanActor(by, humans)) return { ok: true, reason: 'a human is passing the legal gate' };
  if (legalGateFor(config, post) === 'human') return { ok: false, reason: by.role === 'human' ? NOT_REGISTERED(by.id) : `only a human can pass the legal gate for a ${kindShown(post)} on ${post.channel === undefined ? 'this channel' : channelShown(post.channel)} here` };
  if (post.decidedBy === by.id) return { ok: false, reason: 'the agent that approved the post cannot also pass its legal gate' };
  return { ok: true, reason: 'legal gate: an agent other than the author' };
}

/**
 * May `agent` approve this queued post? The publish check's rule (`publishVerdict`) plus:
 *  - the legal gate: an agent approves only after a legal pass, and not the agent that gave it;
 *  - a per-post hold window (`publish.hold_hours`: the longest of kind and channel, else
 *    default): above 0 an agent waits that long from queueing even when the check is auto; 0
 *    means no hold even when the check is hold. With none configured, the check's own window applies.
 * A human can always decide at once, except on a post it wrote: the author never approves,
 * whatever role it declares. Give `humans` (the registered human identities) so an agent that
 * declares the human role under its own id is held to the agent rules.
 */
export function approveVerdict(policy: Policy, config: PublishConfig, agent: Agent, post: QueuedPost, now = Date.now(), humans?: Set<string>): Verdict {
  if (post.state !== 'queued') return { ok: false, reason: `the post is already ${stateOf(post.state)}` };
  if (agent.id === post.author) return { ok: false, reason: 'the author of a post never approves it, whatever role it declares' };
  if (isHumanActor(agent, humans)) return { ok: true, reason: 'a human is deciding' };
  if (agent.role === 'human') return { ok: false, reason: NOT_REGISTERED(agent.id) };
  const legal = legalCleared(config, post, humans);
  if (!legal.ok) return legal;
  if (post.legal?.verdict === 'pass' && post.legal.by === agent.id) return { ok: false, reason: 'the agent that passed the legal gate cannot also approve the post' };
  const window = holdHoursFor(config, post);
  const mode = policy.checks.publish;
  if (window === undefined || mode === 'human') return publishVerdict(policy, agent, post, now);
  if (window === 0) return { ok: true, reason: `no hold window for this ${kindShown(post)} on ${channelShown(post.channel)}` };
  return holdVerdict(post.queuedAt, window, now);
}

/** An approved post is due when it has no schedule, or its time has come. */
export function isDue(post: Pick<QueuedPost, 'state' | 'scheduledFor'>, now = Date.now()): boolean {
  if (post.state !== 'approved') return false;
  if (post.scheduledFor === undefined) return true;
  const at = Date.parse(post.scheduledFor);
  return !Number.isNaN(at) && at <= now;
}

/** Why an approved post can never come due on its own: its schedule is not a time. Undefined when it is fine. */
export function scheduleProblem(post: Pick<QueuedPost, 'state' | 'scheduledFor'>): string | undefined {
  if (post.state !== 'approved' || post.scheduledFor === undefined || !Number.isNaN(Date.parse(post.scheduledFor))) return undefined;
  return `its schedule "${recordText(String(post.scheduledFor), 40)}" is not a readable time, so it will never come due; a human should reject it so it can be queued again`;
}

/** Approved posts stuck on an unreadable schedule: shown as blocked instead of silently never sent. */
export function stuckPosts(posts: QueuedPost[]): QueuedPost[] {
  return posts.filter((p) => scheduleProblem(p) !== undefined);
}

export function duePosts(posts: QueuedPost[], now = Date.now()): QueuedPost[] {
  return posts.filter((p) => isDue(p, now)).sort((a, b) => (a.scheduledFor ?? a.queuedAt).localeCompare(b.scheduledFor ?? b.queuedAt));
}

/**
 * May this post be sent now? Approved, due, and (re-checked at send time, since records are
 * written by agents) approved by someone allowed to and past the legal gate.
 */
export function sendVerdict(config: PublishConfig, post: QueuedPost, now = Date.now(), humans?: Set<string>): Verdict {
  if (post.state !== 'approved') return { ok: false, reason: `post ${shown(post.id, 'with an id that cannot be shown')} is ${stateOf(post.state)}; only approved posts can be sent` };
  const stuck = scheduleProblem(post);
  if (stuck) return { ok: false, reason: stuck };
  if (!isDue(post, now)) return { ok: false, reason: `scheduled for ${shown(post.scheduledFor, 'a time that cannot be shown')}` };
  if (!post.decidedBy) return { ok: false, reason: 'the post is marked approved but records no approver; it does not count' };
  if (post.decidedBy === post.author) return { ok: false, reason: 'the post was approved by its author; that does not count' };
  const legal = legalCleared(config, post, humans);
  if (!legal.ok) return legal;
  // One identity in both roles is only ever a human: an agent's record like that was written around the API.
  if (humans && post.legal?.verdict === 'pass' && post.legal.by === post.decidedBy && !humans.has(post.decidedBy)) {
    return { ok: false, reason: `${who(post.decidedBy)} both passed the legal gate and approved the post, and is not a human; that does not count` };
  }
  return { ok: true, reason: 'approved, due and past the legal gate' };
}

/** How long a send lock reads as "being sent" before it reads as "held". Wording only: a lock never expires. */
export const LOCK_FRESH_MS = 10 * 60_000;
/** The longest any one part of a lock (who, when, the post id) may be in a message. */
const LOCK_PART_MAX = 100;

export interface LockView {
  /** Who took the post, safe to print inside double quotes: `recordText`, so no backticks, quotes or command characters. */
  by: string;
  /** When, as an ISO time, or words saying it cannot be read. Safe to print. */
  at: string;
  /** Taken less than `LOCK_FRESH_MS` ago, by the lock's own time. False for an unreadable or future time. */
  fresh: boolean;
}

/**
 * The send lock of a post, made safe to show: undefined when there is none. The record is written
 * by agents, so `by` is cut to one bounded line without control or direction-changing characters
 * and without backticks, quotes or other markdown and command characters (`recordText`), and the
 * lines below show it in double quotes, as data: it can never fake the command a held line
 * suggests. `at` is shown only as a time this code formatted itself. A lock of any other shape still
 * counts (`isSendLocked`); it is shown without a name or a time.
 */
export function lockView(post: { sending?: unknown }, now = Date.now()): LockView | undefined {
  if (!isSendLocked(post)) return undefined;
  const lock = (post.sending !== null && typeof post.sending === 'object' ? post.sending : {}) as { by?: unknown; at?: unknown };
  const by = recordText(lock.by, LOCK_PART_MAX) || 'an agent that is not named';
  const ms = typeof lock.at === 'string' && lock.at.length <= LOCK_PART_MAX ? Date.parse(lock.at) : NaN;
  const readable = !Number.isNaN(ms) && Math.abs(ms) < 8.64e15;
  const age = now - ms;
  return { by, at: readable ? new Date(ms).toISOString() : 'a time that cannot be read', fresh: readable && age >= 0 && age < LOCK_FRESH_MS };
}

/** Who holds a lock, as quoted data; the fallback words are this code's own and are not quoted. */
const holder = (lock: LockView) => (lock.by === 'an agent that is not named' ? lock.by : `"${lock.by}"`);

/**
 * Why a post that a run took is not sent, in one line: undefined when no run holds it. A young lock
 * is "being sent"; an older one, or one whose time is unreadable or in the future, is "held" and
 * says what a human does about it. The difference is words only: no run sends either.
 */
export function lockNote(post: { id: string; sending?: unknown }, now = Date.now()): string | undefined {
  const lock = lockView(post, now);
  if (!lock) return undefined;
  if (lock.fresh) return `another run is sending it (by ${holder(lock)}, since ${lock.at})`;
  return `held: a run by ${holder(lock)} took this post at ${lock.at} and recorded no result. Check the channel, then record it with ${publishedCommand(post.id)}, or reject it and queue it again`;
}

/** The one line a human sees after rejecting a post a run had taken: undefined when no run had. */
export function rejectedLockNote(post: { sending?: unknown }, now = Date.now()): string | undefined {
  const lock = lockView(post, now);
  if (!lock) return undefined;
  return `note: a run by ${holder(lock)} took this post at ${lock.at} and recorded no result, so it may already be out: check the channel. No run will send it now.`;
}

/**
 * Why a send hold stops a post, in one line: an earlier send may have gone out and nobody knows.
 * Callers pass a time (`heldSince`) or words of their own, never a raw record field; `since` still
 * goes through `recordText`, so it can never fake the command this line suggests.
 */
export function heldNote(id: unknown, since: string): string {
  return `held: an earlier send may have gone out (${recordText(since) || 'time not recorded'}). Check the channel, then record it with ${publishedCommand(id)}, or reject it and queue it again`;
}

/** A post that a human must settle: a run took it and recorded no result, or a send may have gone out. */
export interface HeldPost {
  id: string;
  channel: string;
  /** The same words `posts run` shows for it (`lockNote` or `heldNote`). Bounded parts, but print it through `oneLine`. */
  note: string;
}

/**
 * Approved posts that no run will send until a human settles them: a send lock older than
 * `LOCK_FRESH_MS` (or one whose time cannot be read or is in the future), or a send hold. A fresh
 * lock is a run at work and is not listed. Pure: it reads records and changes nothing, so nothing
 * here expires, clears or frees a lock (docs/decisions/0025-publish-send-lock.md).
 */
export function heldPosts(posts: QueuedPost[], now = Date.now()): HeldPost[] {
  const out: HeldPost[] = [];
  for (const p of posts) {
    if (p.state !== 'approved') continue;
    const lock = lockView(p, now);
    let note: string | undefined;
    if (lock && !lock.fresh) note = lockNote(p, now);
    else if (p.sendHeld !== undefined) {
      note = heldNote(p.id, heldSince(p.sendHeld));
    }
    if (note) out.push({ id: p.id, channel: p.channel, note });
  }
  return out;
}

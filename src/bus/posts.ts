/**
 * The publish gate. Anything an agent wants to say in public (a social post, a community
 * announcement, a newsletter) is queued here first and goes out only once it is approved: by a
 * human, or by another agent when the project's automation level allows it (docs/autonomy.md).
 * `markPublished` refuses anything that isn't approved, so a publisher agent physically can't
 * skip the gate through this API.
 *
 * One file per post at posts/<id>.json. Decisions rewrite the file inside a bus transaction,
 * so two people deciding the same post at once can't both win.
 *
 * The send lock (`sending`, docs/decisions/0025-publish-send-lock.md) is a field of the same
 * record: a run takes it in a bus transaction before it calls a sending adapter, so of two runs
 * only one sends. It is not an approval and it never expires.
 */
import { randomBytes } from 'node:crypto';
import { BusConflict, transact, type BusView } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';
import { stampOf } from './events.ts';
import type { Theater } from '../matrix/schema.ts';

export const POST_STATES = ['queued', 'approved', 'rejected', 'published'] as const;
export type PostState = (typeof POST_STATES)[number];

export interface LegalVerdict {
  verdict: 'pass' | 'fail';
  by: string;
  at: string;
  note?: string;
}

export interface SendAttempt {
  at: string;
  error: string;
}

/** Thrown when `ref` is already queued: the caller's job ran twice, which is not an error for it. */
export class DuplicateRef extends BusConflict {
  constructor(public existing: QueuedPost) {
    super(`already queued ${existing.id}`);
  }
}

/** Thrown when a run tries to take a post another run already took. `existing` is the record as the bus has it. */
export class SendLocked extends BusConflict {
  constructor(public existing: QueuedPost) {
    super(`post ${existing.id} is already taken by a run`);
  }
}

/** Which run is sending a post. Ownership is `run` alone: two runners may share an agent id. */
export interface SendLock {
  /** Random, made once per `posts run` (`newSendRun`). */
  run: string;
  by: string;
  at: string;
}

/** A run id: 8 random bytes, as hex. */
export const newSendRun = () => randomBytes(8).toString('hex');
const isSendRun = (run: unknown): run is string => typeof run === 'string' && /^[0-9a-f]{16,64}$/.test(run);

/**
 * Is the post taken by a run? Any `sending` value locks, whatever its shape (null, a string, an
 * object without `run`): records are written by agents, and a lock that cannot be read is still
 * a lock.
 */
export const isSendLocked = (p: { sending?: unknown }): boolean => p.sending !== undefined;

export const DEFAULT_KIND = 'post';
export const kindOf = (p: { kind?: string }) => p.kind ?? DEFAULT_KIND;
const MAX_ATTEMPTS_KEPT = 5;

export interface QueuedPost {
  id: string;
  author: string;
  theater: Extract<Theater, 'social' | 'communities' | 'business'>;
  /** Where it would go: "x", "linkedin", "discord:#general", "newsletter"... free text. */
  channel: string;
  body: string;
  /** What it is: "post", "carousel", "email"... free text. Hold windows and the legal gate can key on it. */
  kind?: string;
  /** The caller's own id for this post. Queueing the same ref twice returns the first one. */
  ref?: string;
  opp?: string;
  /** When it should go out (ISO time). Absent: as soon as it is approved. */
  scheduledFor?: string;
  /** The legal gate's verdict (docs/publishing.md). Recorded by someone other than the author. */
  legal?: LegalVerdict;
  /** The last few failed sends, newest last. */
  attempts?: SendAttempt[];
  /** Set when a send may have gone out and nobody knows: `posts run` never sends such a post again. */
  sendHeld?: { at: string; reason: string };
  /**
   * The send lock: the run that took this post to send it. Set just before the adapter is called and
   * removed in the commit that records the result. Read it with `isSendLocked`: any value locks.
   */
  sending?: SendLock;
  state: PostState;
  queuedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
  publishedAt?: string;
  url?: string;
}

export const POST_THEATERS = ['social', 'communities', 'business'] as const;
const isHttpUrl = (u: string) => /^https?:\/\/[^\s"'<>]+$/i.test(u);

const isIsoTime = (t: string) => /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(t) && !Number.isNaN(Date.parse(t));
const isLegal = (l: LegalVerdict) => !!l && (l.verdict === 'pass' || l.verdict === 'fail') && typeof l.by === 'string' && typeof l.at === 'string' && (l.note === undefined || typeof l.note === 'string');

export const postPath = (id: string) => `posts/${id}.json`;
const json = (p: QueuedPost) => JSON.stringify(p, null, 2) + '\n';

export function queuePost(
  repo: string,
  agent: Agent,
  p: { theater?: QueuedPost['theater']; channel: string; body: string; opp?: string; scheduledFor?: string; kind?: string; ref?: string },
): QueuedPost {
  if (!p.channel.trim()) throw new Error('post needs a channel');
  if (p.theater !== undefined && !(POST_THEATERS as readonly string[]).includes(p.theater)) {
    throw new Error(`post theater must be one of: ${POST_THEATERS.join(', ')}`);
  }
  if (!p.body.trim()) throw new Error('post needs a body');
  if (p.scheduledFor !== undefined && !isIsoTime(p.scheduledFor)) throw new Error(`post schedule must be an ISO time like 2030-01-31T09:00:00Z, not "${p.scheduledFor}"`);
  const kind = p.kind?.trim() || DEFAULT_KIND;
  const ref = p.ref?.trim();
  const at = new Date().toISOString();
  const post: QueuedPost = {
    id: `${stampOf(at)}-${agent.id}-${randomBytes(2).toString('hex')}`,
    author: agent.id,
    theater: p.theater ?? 'social',
    channel: p.channel.trim(),
    body: p.body.trim(),
    kind,
    ...(ref ? { ref } : {}),
    ...(p.opp ? { opp: p.opp } : {}),
    ...(p.scheduledFor ? { scheduledFor: new Date(p.scheduledFor).toISOString() } : {}),
    state: 'queued',
    queuedAt: at,
  };
  transact(repo, `post queued: ${post.channel} by ${agent.id}`, identityOf(agent), (view) => {
    // Checked inside the transaction, so two runs of the same job can't both queue it.
    const existing = ref ? listPosts(view).find((x) => x.ref === ref && x.state !== 'rejected') : undefined;
    if (existing) throw new DuplicateRef(existing);
    return [{ path: postPath(post.id), content: json(post) }];
  });
  return post;
}

export function listPosts(view: BusView): QueuedPost[] {
  const out: QueuedPost[] = [];
  for (const path of view.list('posts')) {
    try {
      const p = view.readJson<QueuedPost>(path);
      // Records are written by agents; anything that doesn't match the shape is dropped, not rendered.
      if (
        p &&
        typeof p.id === 'string' &&
        typeof p.author === 'string' &&
        typeof p.queuedAt === 'string' &&
        (p.decidedAt === undefined || typeof p.decidedAt === 'string') &&
        POST_STATES.includes(p.state) &&
        (POST_THEATERS as readonly string[]).includes(p.theater) &&
        typeof p.channel === 'string' &&
        typeof p.body === 'string' &&
        (p.url === undefined || (typeof p.url === 'string' && isHttpUrl(p.url))) &&
        (p.kind === undefined || typeof p.kind === 'string') &&
        (p.ref === undefined || typeof p.ref === 'string') &&
        (p.scheduledFor === undefined || typeof p.scheduledFor === 'string') &&
        (p.legal === undefined || isLegal(p.legal)) &&
        (p.attempts === undefined || (Array.isArray(p.attempts) && p.attempts.every((a) => a && typeof a.at === 'string' && typeof a.error === 'string')))
      ) {
        // `sending` is not checked for shape on purpose: any value is a lock (`isSendLocked`), and
        // dropping or repairing a malformed one here would turn a locked post into an unlocked one.
        out.push(p);
      }
    } catch {
      // skip malformed records
    }
  }
  return out.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt));
}

/**
 * Pure transition rules, shared by the bus and the Observatory's demo world. Humans decide any post
 * but their own: the author never approves, whatever role it declares. An agent may approve
 * (never reject) only when `allow` says the automation level lets it (`approveVerdict` in
 * src/publish/rules.ts). When `allow` is given it is asked about a human's approval too, so the
 * caller can hold "human" to the registered human identities.
 */
export function decideTransition(
  post: QueuedPost,
  by: Agent,
  verdict: 'approve' | 'reject',
  reason: string | undefined,
  at: string,
  allow?: (post: QueuedPost) => { ok: boolean; reason: string },
): QueuedPost {
  if (by.role !== 'human' && (verdict !== 'approve' || !allow)) throw new BusConflict('only a human can pass a post through the publish gate');
  if (verdict === 'approve' && by.id === post.author) throw new BusConflict('the author of a post never approves it, whatever role it declares');
  if (verdict === 'approve' && allow && post.state === 'queued') {
    const v = allow(post);
    if (!v.ok) throw new BusConflict(v.reason);
  }
  // A human can still stop an approved post that has not been sent: the last chance to pull it.
  const humanStop = by.role === 'human' && verdict === 'reject' && post.state === 'approved';
  if (post.state !== 'queued' && !humanStop) throw new BusConflict(`post ${post.id} is already ${post.state}`);
  // Three separate parties: whoever passed the legal gate doesn't also approve, unless a human decides.
  if (by.role !== 'human' && verdict === 'approve' && post.legal?.verdict === 'pass' && post.legal.by === by.id) {
    throw new BusConflict('the agent that passed the legal gate cannot also approve the post');
  }
  return { ...post, state: verdict === 'approve' ? 'approved' : 'rejected', decidedBy: by.id, decidedAt: at, ...(reason ? { reason } : {}) };
}

/** `allow` is the project's last word (the legal gate, from `legalCleared` in src/publish/rules.ts), asked about the record as it is now. */
export function publishTransition(post: QueuedPost, url: string | undefined, at: string, allow?: (post: QueuedPost) => { ok: boolean; reason: string }): QueuedPost {
  if (post.state !== 'approved') throw new BusConflict(`post ${shownPost(post.id)} is ${shownState(post.state)}; only approved posts can be published`);
  const v = allow?.(post);
  if (v && !v.ok) throw new BusConflict(v.reason);
  if (url !== undefined && !isHttpUrl(url)) throw new BusConflict('published link must be an http(s) URL');
  // The result and the end of the send lock are one record, so one commit.
  const { sending: _lock, ...rest } = post;
  return { ...rest, state: 'published', publishedAt: at, ...(url ? { url } : {}) };
}

/** A post id that is safe to use as a file name. Ids come from bus records, which agents write. */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The longest id put into a command a human may paste. */
const COMMAND_ID_MAX = 100;

/**
 * The `lodestar posts published` command for a post, for a human to paste. The id comes from a
 * record agents write, so it goes into the command only when it is a plain post id; any other id
 * is left out and the text says to add it, so no record can put a ready-to-paste command on screen.
 */
export function publishedCommand(id: unknown): string {
  return typeof id === 'string' && id.length <= COMMAND_ID_MAX && SAFE_ID.test(id) ? `\`lodestar posts published ${id}\`` : "`lodestar posts published` and this post's id";
}

/** The longest piece of record-written text (a lock holder, a time) put into a held or lock line. */
const RECORD_TEXT_MAX = 100;

/**
 * Text an agent wrote into a record (who holds a send lock, a post's id or channel, when a send was
 * held), made safe to sit on a line with an instruction: one bounded line that keeps only letters,
 * digits, spaces and `. - _ : / @ + ,`. Everything else becomes a space: control and
 * direction-changing characters, and every character that could make a code span, a quote, markdown
 * or a shell command, look-alikes included (a fullwidth or modifier grave, other quotes, primes),
 * and letters that show as nothing.
 * A list of characters to keep, not to drop, so no look-alike gets through. So it cannot fake the
 * command a held line suggests, or close the quotes it is shown in; only `publishedCommand` puts a
 * command on screen.
 */
export function recordText(text: unknown, max = RECORD_TEXT_MAX): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[^A-Za-z0-9\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{Nd} .\-_:/@+,]+/gu, ' ')
    // Letters that show as nothing (Hangul fillers) could pass for spaces.
    .replace(/[\u115f\u1160\u3164\uffa0]+/g, ' ')
    .replace(/ +/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

/**
 * A post's id and state as `posts run` prints them in a refusal (OPP-0138): the record inside a
 * transaction is not shape-checked, so both are free text and go through `recordText`.
 */
const shownPost = (id: unknown) => recordText(id) || 'with an id that cannot be shown';
const shownState = (state: unknown) => recordText(state) || 'in a state that cannot be shown';

/**
 * The post id for a `post ID: ...` comment line a reason shows as a code span: the id itself only
 * when it is a plain post id (as in `publishedCommand`), else the word ID, so no record can put
 * text of its own inside a code span.
 */
export const commentId = (id: unknown): string => (typeof id === 'string' && id.length <= COMMAND_ID_MAX && SAFE_ID.test(id) ? id : 'ID');

/**
 * When a send was held, for a held line: the record's time as this code formats it, or words saying
 * it is not recorded. Never the record's own text.
 */
export function heldSince(sendHeld: unknown): string {
  const at: unknown = sendHeld !== null && typeof sendHeld === 'object' ? (sendHeld as { at?: unknown }).at : undefined;
  const ms = typeof at === 'string' && at.length <= RECORD_TEXT_MAX ? Date.parse(at) : NaN;
  return !Number.isNaN(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString() : 'time not recorded';
}

/**
 * Take the send lock for `run`. `allow` is required: it is the whole send gate (`sendVerdict` in
 * src/publish/rules.ts: approval, approver, legal, schedule), asked about the record as it is in
 * this transaction. Refused when the post is not approved, the gate says no, a send is held, or
 * any run (this one included) already took it. The lock is not an approval and changes no state.
 */
export function lockTransition(post: QueuedPost, run: string, by: string, at: string, allow: (post: QueuedPost) => { ok: boolean; reason: string }): QueuedPost {
  if (!isSendRun(run)) throw new BusConflict('a send lock needs a run id of at least 8 random bytes, as hex');
  if (post.state !== 'approved') throw new BusConflict(`post ${shownPost(post.id)} is ${shownState(post.state)}; only approved posts can be sent`);
  const v = allow(post);
  if (!v.ok) throw new BusConflict(v.reason);
  if (post.sendHeld !== undefined) {
    throw new BusConflict(`held: an earlier send may have gone out (${heldSince(post.sendHeld)}). Check the channel, then record it with ${publishedCommand(post.id)}, or reject it and queue it again`);
  }
  if (isSendLocked(post)) throw new SendLocked(post);
  return { ...post, sending: { run, by, at } };
}

/**
 * Record the legal gate's verdict. The author never judges its own post, and the agent that
 * approved it doesn't either; who else may is the project's call (`allow`, from
 * `legalRecordVerdict` in src/publish/rules.ts).
 */
export function legalTransition(
  post: QueuedPost,
  by: Agent,
  verdict: 'pass' | 'fail',
  note: string | undefined,
  at: string,
  allow?: (post: QueuedPost) => { ok: boolean; reason: string },
): QueuedPost {
  if (post.state !== 'queued' && post.state !== 'approved') throw new BusConflict(`post ${post.id} is already ${post.state}`);
  if (by.id === post.author) throw new BusConflict('the author of a post cannot record its legal verdict');
  if (by.role !== 'human' && verdict === 'pass' && post.decidedBy === by.id) throw new BusConflict('the agent that approved the post cannot also pass its legal gate');
  const v = allow?.(post);
  if (v && !v.ok) throw new BusConflict(v.reason);
  return { ...post, legal: { verdict, by: by.id, at, ...(note ? { note } : {}) } };
}

/**
 * A failed send: kept on the post (last few only) so the next run and the humans can see why.
 * `run` is given only by the run whose own adapter call failed: the send lock is removed in the
 * same record when, and only when, that run holds it. A failure from any other run (one that never
 * took the post, or took nothing at all) leaves the lock alone.
 */
export function attemptTransition(post: QueuedPost, error: string, at: string, uncertain = false, run?: string): QueuedPost {
  const line = error.replace(/\s+/g, ' ').trim().slice(0, 300) || 'unknown error';
  const next: QueuedPost = { ...post, attempts: [...(post.attempts ?? []), { at, error: line }].slice(-MAX_ATTEMPTS_KEPT) };
  // The hold is a field of its own: later failures add attempts but never clear it.
  if (uncertain && !next.sendHeld) next.sendHeld = { at, reason: line };
  const lock: unknown = post.sending;
  const mine = isSendRun(run) && !!lock && typeof lock === 'object' && (lock as { run?: unknown }).run === run;
  if (mine) delete next.sending;
  return next;
}

function update(repo: string, agent: Agent, id: string, label: string, fn: (p: QueuedPost) => QueuedPost): QueuedPost {
  let result!: QueuedPost;
  transact(repo, `post ${label}: ${id} by ${agent.id}`, identityOf(agent), (view) => {
    const current = view.readJson<QueuedPost>(postPath(id));
    if (!current) throw new BusConflict(`no queued post ${id}`);
    result = fn(current);
    return [{ path: postPath(id), content: json(result) }];
  });
  return result;
}

export function decidePost(
  repo: string,
  human: Agent,
  id: string,
  verdict: 'approve' | 'reject',
  reason?: string,
  allow?: (post: QueuedPost) => { ok: boolean; reason: string },
): QueuedPost {
  return update(repo, human, id, verdict, (p) => decideTransition(p, human, verdict, reason, new Date().toISOString(), allow));
}

export function markPublished(repo: string, agent: Agent, id: string, url?: string, allow?: (post: QueuedPost) => { ok: boolean; reason: string }): QueuedPost {
  return update(repo, agent, id, 'published', (p) => publishTransition(p, url, new Date().toISOString(), allow));
}

export function recordLegal(
  repo: string,
  agent: Agent,
  id: string,
  verdict: 'pass' | 'fail',
  note?: string,
  allow?: (post: QueuedPost) => { ok: boolean; reason: string },
): QueuedPost {
  return update(repo, agent, id, `legal ${verdict}`, (p) => legalTransition(p, agent, verdict, note, new Date().toISOString(), allow));
}

/** `run`: only when this run's own adapter call failed (see `attemptTransition`). */
export function recordAttempt(repo: string, agent: Agent, id: string, error: string, uncertain = false, run?: string): QueuedPost {
  return update(repo, agent, id, uncertain ? 'send held' : 'send failed', (p) => attemptTransition(p, error, new Date().toISOString(), uncertain, run));
}

/**
 * Compare-and-set: record `run` as the sender of this post. The bus pushes without force and runs
 * the rule again on a fresh view after a rejected push, so of two runs holding the same old view
 * exactly one gets the lock; the other gets `SendLocked`. Any throw means the lock was not taken
 * as far as this caller can tell: the caller must not send.
 */
export function takeSendLock(repo: string, agent: Agent, id: string, run: string, allow: (post: QueuedPost) => { ok: boolean; reason: string }): QueuedPost {
  return update(repo, agent, id, 'sending', (p) => lockTransition(p, run, agent.id, new Date().toISOString(), allow));
}

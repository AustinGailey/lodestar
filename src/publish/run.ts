/**
 * The sender: takes every approved post whose time has come, takes that post's send lock on the
 * bus (checking approval and the legal gate in the same transaction), and only then hands it to
 * its channel's adapter and records the result. One failing post never stops the rest.
 *
 * The send lock (docs/decisions/0025-publish-send-lock.md): a run calls a sending adapter for a
 * post only after a compare-and-set on the bus recorded that run as its sender, so two runs
 * started at the same moment send it once. The lock goes away in the commit that records the
 * result. Only a failure of the adapter call itself frees it for another try; anything that goes
 * wrong after the adapter returned leaves it in place. It never expires: a lock without a result
 * means the post may be out, and a human settles it. Adapters should still be safe to repeat
 * (docs/publishing.md).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BusConflict, fetchBus } from '../bus/bus.ts';
import { RoleUnknown, type Agent } from '../bus/agents.ts';
import type { CredentialSource } from '../vault/credential.ts';
import { heldSince, listPosts, markPublished, newSendRun, publishedCommand, recordAttempt, recordText, SendLocked, takeSendLock, type QueuedPost } from '../bus/posts.ts';
import { oneLine } from '../matrix/pi.ts';
import { adapterFor, type PublishConfig } from './config.ts';
import type { PostingAdapter } from '../channels/types.ts';
import { dryRunAdapter, isUncertain, loadAdapter, SAFE_ID, UNCERTAIN_PREFIX } from './adapters.ts';
import { duePosts, heldNote, legalCleared, lockNote, lockView, scheduleProblem, sendVerdict, stuckPosts } from './rules.ts';

export type RunOutcome = 'published' | 'dry-run' | 'blocked' | 'failed';

export interface RunResult {
  id: string;
  channel: string;
  outcome: RunOutcome;
  adapter?: string;
  url?: string;
  detail?: string;
  /**
   * Set on a blocked post that a human must settle: a send lock older than the fresh window (or
   * unreadable), or a send hold. Never on a fresh lock. `posts run` exits 3 on it; decided by this
   * field, never by the words in `detail`.
   */
  held?: true;
}

/** Is this lock one a human settles (old or unreadable), as opposed to a run at work? */
const heldLock = (post: { sending?: unknown }, now: number) => lockView(post, now)?.fresh === false;

export interface RunOptions {
  config: PublishConfig;
  /** Send nothing, whatever the adapters say. */
  dryRun?: boolean;
  limit?: number;
  now?: number;
  env?: NodeJS.ProcessEnv;
  /** The audited credential path (docs/vault.md). Absent: adapters read the environment, unaudited. */
  credentials?: CredentialSource;
  humans?: Set<string>;
  /** Tests: stand in for the configured adapters. */
  adapterOf?: (post: QueuedPost) => Promise<PostingAdapter> | PostingAdapter;
  /**
   * Steering by reply at the send step (decision 0069). Given only when verified mode on main is on
   * or unknown; absent, the run behaves exactly as without it. Each call reads the decisions issue
   * (and the post ids) once and returns a pure check over that read, AND-ed with `sendVerdict`. It
   * may throw: that post is then blocked, nothing is written, and the next run tries again.
   */
  steer?: () => Promise<SendCheck>;
}

/** A check over one steering read: a refusal, or undefined when it has nothing to say. Pure: no I/O. */
export type SendCheck = (post: QueuedPost) => { ok: boolean; reason: string } | undefined;

/** A local note that a post was sent, in case recording it on the bus fails: it is never sent twice from here. */
const sentMarker = (repo: string, id: string) => join(repo, '.lodestar', 'sent', `${id}.json`);
/** A local note that a send may have gone out: the post is not sent again from here until a human settles it. */
const heldMarker = (repo: string, id: string) => join(repo, '.lodestar', 'held', `${id}.json`);
/**
 * Since when a post is held, if it is: the hold on its bus record, else this machine's held marker.
 * A real run and a dry run ask the same question, so they say the same thing.
 */
const heldAtOf = (repo: string, post: QueuedPost): string | undefined =>
  post.sendHeld ? heldSince(post.sendHeld) : (existsSync(heldMarker(repo, post.id)) ? 'recorded on this machine only' : undefined);


export async function runDue(repo: string, agent: Agent, opts: RunOptions): Promise<RunResult[]> {
  const now = opts.now ?? Date.now();
  const env = opts.env ?? process.env;
  // Who holds a send lock is this id, never the agent id: two runners may share one identity.
  const run = newSendRun();
  const all = listPosts(fetchBus(repo));
  const due = duePosts(all, now).slice(0, opts.limit ?? Infinity);
  // An approved post whose schedule cannot be read would otherwise wait forever, unseen.
  const out: RunResult[] = stuckPosts(all).map((p) => ({ id: p.id, channel: p.channel, outcome: 'blocked' as const, detail: scheduleProblem(p)! }));
  // The latest steering read (decision 0069): undefined without `steer`; an Error when it failed.
  let check: SendCheck | Error | undefined;
  const refresh = async () => {
    if (!opts.steer) return;
    try {
      check = await opts.steer();
    } catch (e) {
      check = e instanceof Error ? e : new Error(String(e));
    }
  };
  const unread = (e: Error) => `not sent: the decisions issue could not be read (${firstLine(e)}). The next run tries again`;
  // The send gate on one record: `sendVerdict`, then the steering hold. Synchronous over the last read.
  const gate = (p: QueuedPost): { ok: boolean; reason: string } => {
    const v = sendVerdict(opts.config, p, now, opts.humans);
    if (!v.ok || check === undefined) return v;
    if (check instanceof Error) return { ok: false, reason: unread(check) };
    const h = check(p);
    return h && !h.ok ? h : v;
  };
  if (due.length) await refresh();
  for (const listed of due) {
    const base = { id: listed.id, channel: listed.channel };
    // The id becomes a file name (the sent marker, the outbox) and it comes from a record agents write.
    if (!SAFE_ID.test(listed.id)) {
      out.push({ ...base, outcome: 'blocked', detail: 'the post id is not safe to use as a file name' });
      continue;
    }
    let early: { ok: boolean; reason: string };
    try {
      // A post with a sent marker is already out and is only recorded: the steering hold is not checked for it.
      early = existsSync(sentMarker(repo, listed.id)) ? sendVerdict(opts.config, listed, now, opts.humans) : gate(listed);
    } catch (e) {
      // A role nobody can read (decision 0048): this post is blocked; the others are judged as usual.
      if (!(e instanceof RoleUnknown)) throw e;
      early = { ok: false, reason: firstLine(e) };
    }
    if (!early.ok) {
      out.push({ ...base, outcome: 'blocked', detail: early.reason });
      continue;
    }
    let adapter: PostingAdapter | undefined;
    try {
      adapter = opts.dryRun ? dryRunAdapter : opts.adapterOf ? await opts.adapterOf(listed) : await loadAdapter(repo, adapterFor(opts.config, listed.channel), listed.channel);
      const marker = sentMarker(repo, listed.id);
      const sentHere = existsSync(marker);
      if (adapter.dryRun || sentHere) {
        // Nothing is sent on these two paths, so no lock is taken. The list above is a snapshot, and
        // earlier sends took time: a human may have pulled this post, or legal failed it, since.
        // Read it again and decide on what the bus says now.
        // A dry run says what a real run would, so it reads steering again first; the sent-marker
        // path does not: that post is already out and is only recorded.
        if (adapter.dryRun) await refresh();
        const post = listPosts(fetchBus(repo)).find((p) => p.id === listed.id);
        const verdict = !post ? { ok: false, reason: `post ${listed.id} is no longer on the bus` } : adapter.dryRun ? gate(post) : sendVerdict(opts.config, post, now, opts.humans);
        if (!post || !verdict.ok) {
          out.push({ ...base, outcome: 'blocked', adapter: adapter.name, detail: verdict.reason });
          continue;
        }
        if (adapter.dryRun) {
          // A dry run writes nothing to the bus, but it says what a real run would: a held post and a
          // taken post are blocked, in the order a real run checks them. The re-read record decides.
          const heldAt = heldAtOf(repo, post);
          if (heldAt) {
            out.push({ ...base, outcome: 'blocked', adapter: adapter.name, detail: heldNote(post.id, heldAt), held: true });
            continue;
          }
          const taken = lockNote(post, now);
          if (taken) {
            out.push({ ...base, outcome: 'blocked', adapter: adapter.name, detail: taken, ...(heldLock(post, now) ? { held: true as const } : {}) });
            continue;
          }
          await adapter.publish(post, { env, repo, credentials: opts.credentials });
          out.push({ ...base, outcome: 'dry-run', adapter: adapter.name });
          continue;
        }
        // The marker means an earlier run on this machine sent the post but could not record it:
        // record it now, send nothing. Recording it also ends that run's lock.
        out.push(recordSent(repo, agent, opts, base, adapter.name, post.id, undefined));
        continue;
      }
      // An earlier send that may have gone out: sending again could put the post up twice. The
      // hold is on the bus record and in a local marker, in case the bus could not be reached then.
      const heldAt = heldAtOf(repo, listed);
      if (heldAt) {
        out.push({ ...base, outcome: 'blocked', adapter: adapter.name, detail: heldNote(listed.id, heldAt), held: true });
        continue;
      }
    } catch (e) {
      // A role nobody can read (decision 0048): this post is not sent, and nothing is recorded.
      if (e instanceof RoleUnknown) {
        out.push({ ...base, outcome: 'blocked', adapter: adapter?.name, detail: firstLine(e) });
        continue;
      }
      // Nothing was sent and this run holds no lock: the attempt is recorded without a run id, so
      // it can never remove a lock another run holds.
      const detail = firstLine(e);
      try {
        recordAttempt(repo, agent, listed.id, detail);
      } catch {
        // the failure is still reported below
      }
      out.push({ ...base, outcome: 'failed', adapter: adapter?.name, detail });
      continue;
    }
    const via = adapter.name;

    // Read steering again as late as it can be (decision 0069): GitHub can't be part of the bus
    // transaction, so the take judges this read. A hold written after this read and before the take
    // (seconds) is missed, and the post ids it resolves handles against may be stale by as much.
    if (opts.steer) {
      await refresh();
      if (check instanceof Error) {
        out.push({ ...base, outcome: 'blocked', adapter: via, detail: unread(check) });
        continue;
      }
    }

    // The take. It replaces "read again and check": the whole send gate, the hold and the lock are
    // decided on the record as it is inside one bus transaction, and the write is a compare-and-set.
    let post: QueuedPost;
    try {
      // `gate` is pure over the read above: no network while the take runs, and safe to run again on a retry.
      post = takeSendLock(repo, agent, listed.id, run, gate);
    } catch (e) {
      // No take, no send: whatever went wrong, the adapter is not called.
      if (e instanceof SendLocked) {
        out.push({ ...base, outcome: 'blocked', adapter: via, detail: lockNote(e.existing, now) ?? 'another run took it', ...(heldLock(e.existing, now) ? { held: true as const } : {}) });
      } else if (e instanceof BusConflict) {
        out.push({ ...base, outcome: 'blocked', adapter: via, detail: e.message });
      } else {
        // The bus could not be reached, or the push failed. It may still have landed, so this says
        // only what this run did, and promises nothing about the next one.
        try {
          recordAttempt(repo, agent, listed.id, 'the send lock could not be taken on the bus; nothing was sent by this run');
        } catch {
          // the failure is still reported below
        }
        out.push({ ...base, outcome: 'failed', adapter: via, detail: `the send lock could not be taken on the bus (${firstLine(e)}); nothing was sent by this run. If \`lodestar posts list\` now shows a run holding this post, settle it as a held post` });
      }
      continue;
    }

    // The send. Only a throw from this one call can free the lock for another try.
    let sent: { url?: string } | undefined;
    try {
      sent = await adapter.publish(post, { env, repo, credentials: opts.credentials });
    } catch (e) {
      const uncertain = isUncertain(e);
      let detail = firstLine(e);
      if (uncertain) {
        // The local marker first: it must exist even if the bus cannot be reached right now.
        try {
          mkdirSync(join(repo, '.lodestar', 'held'), { recursive: true });
          writeFileSync(heldMarker(repo, listed.id), JSON.stringify({ id: listed.id, at: new Date().toISOString() }) + '\n');
        } catch {
          detail += ' (the hold could not be written on this machine)';
        }
      }
      try {
        // With this run's id: a definite failure frees the lock so that a later run tries again; an
        // uncertain one swaps the lock for the hold. Both in the commit that records the attempt.
        recordAttempt(repo, agent, listed.id, detail, uncertain, run);
      } catch {
        // The lock stays on the bus: no run sends this post until a human settles it.
        detail += uncertain
          ? ' (the hold could not be recorded on the bus: it is kept on this machine only, so do not run `posts run` elsewhere until it is settled)'
          : ' (the failure could not be recorded on the bus, so this run still holds the post there: once the bus is back, a human rejects it and queues it again)';
      }
      if (uncertain) detail = `${UNCERTAIN_PREFIX}${detail}`;
      out.push({ ...base, outcome: 'failed', adapter: via, detail });
      continue;
    }

    // The adapter returned: the post is out. Nothing below frees the lock or sends again; if the
    // result cannot be recorded the lock stays, and with it the post stays blocked for every run.
    let url: string | undefined;
    try {
      if (typeof sent?.url === 'string') url = sent.url;
    } catch {
      // an answer that cannot be read is still a sent post
    }
    let noMarker = false;
    try {
      mkdirSync(join(repo, '.lodestar', 'sent'), { recursive: true });
      writeFileSync(sentMarker(repo, post.id), JSON.stringify({ id: post.id, at: new Date().toISOString(), ...(url ? { url } : {}) }) + '\n');
    } catch {
      noMarker = true;
    }
    const result = recordSent(repo, agent, opts, base, via, post.id, url);
    if (noMarker && result.outcome === 'failed') result.detail += ' (the sent marker could not be written on this machine either: the post stays held on the bus by this run until it is recorded)';
    out.push(result);
  }
  return out;
}

/** Record a post that went out. On failure the send lock, if any, is left where it is. */
function recordSent(repo: string, agent: Agent, opts: RunOptions, base: { id: string; channel: string }, adapter: string, id: string, url: string | undefined): RunResult {
  try {
    // The same legal check once more, inside the bus transaction, on the record as it is then.
    markPublished(repo, agent, id, url, (p) => legalCleared(opts.config, p, opts.humans));
  } catch (e) {
    return { ...base, outcome: 'failed', adapter, url, detail: `sent, but not recorded (${firstLine(e)}); run ${publishedCommand(id)}` };
  }
  return { ...base, outcome: 'published', adapter, url };
}

const firstLine = (e: unknown) => ((e as Error)?.message ?? String(e)).split('\n')[0]!.slice(0, 300);

/** The longest one part (id, channel, adapter, link) and the longest reason in a printed line. */
const PART_MAX = 100;
const DETAIL_MAX = 700;
const LINK_MAX = 500;

/**
 * One line per result. Ids, channels, adapter names and reasons come from records agents write
 * and from errors: each part is cut to one bounded line without control or direction-changing
 * characters, on its own, so a long part cannot push the instruction at the end out of the line.
 */
/** A post's id or channel, for a line that may carry an instruction: `recordText`, or words of this code's own. */
export const shownId = (id: unknown) => recordText(id, PART_MAX) || 'a post whose id cannot be shown';
export const shownChannel = (channel: unknown) => recordText(channel, PART_MAX) || 'a channel that cannot be shown';

export function describeResult(r: RunResult): string {
  const id = oneLine(r.id, PART_MAX);
  const channel = oneLine(r.channel, PART_MAX);
  const adapter = r.adapter ? oneLine(r.adapter, PART_MAX) : '';
  const via = adapter ? ` via ${adapter}` : '';
  const detail = oneLine(r.detail ?? '', DETAIL_MAX);
  // A link is printed whole or not at all: a cut or cleaned link could look valid and point elsewhere.
  const url = !r.url ? '' : oneLine(r.url, LINK_MAX) === r.url ? r.url : `(link not shown: longer than ${LINK_MAX} characters or not printable as is)`;
  switch (r.outcome) {
    case 'published':
      return `published ${id} to ${channel}${via}${url ? `: ${url}` : ''}`;
    case 'dry-run':
      // Only the built-in dry run writes the outbox file; another adapter that sends nothing (mock) just says so.
      return adapter && adapter !== 'dry-run' ? `dry run   ${id} to ${channel}${via}: nothing sent` : `dry run   ${id} to ${channel}: nothing sent, written to .lodestar/outbox/${id}.json`;
    // These lines can carry an instruction (a held post, a lock that could not be taken), so the
    // record-written id and channel in front of it go through `recordText`: no code span, quote or
    // command characters, so they cannot fake the command the instruction gives.
    case 'blocked':
      return `blocked   ${shownId(r.id)} to ${shownChannel(r.channel)}: ${detail}`;
    case 'failed':
      return `failed    ${shownId(r.id)} to ${shownChannel(r.channel)}${via}: ${detail}`;
  }
}

/** Where the docs say how a human settles a held post. */
export const HELD_DOCS = 'docs/publishing.md#the-send-lock';

/**
 * The exit code of `posts run`: 1 when anything failed, 3 when nothing failed but at least one
 * post is held and needs a human (`held`), 0 otherwise. A fresh lock and every other blocked post
 * keep 0. Exit 3 sends nothing and frees nothing: it only makes a held post visible to a scheduler.
 */
export function runExitCode(results: RunResult[]): 0 | 1 | 3 {
  if (results.some((r) => r.outcome === 'failed')) return 1;
  return results.some((r) => r.held) ? 3 : 0;
}

/** The summary line under the results when posts are held, or undefined when none is. */
export function heldSummary(results: RunResult[]): string | undefined {
  const n = results.filter((r) => r.held).length;
  return n ? `${n} post(s) held: a human settles each (${HELD_DOCS})` : undefined;
}

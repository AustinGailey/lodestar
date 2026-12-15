/**
 * The sender: takes every approved post whose time has come, reads it again from the bus and
 * checks approval and the legal gate just before sending, hands it to its channel's adapter and
 * records the result. One failing post never stops the rest.
 *
 * Delivery is at least once: a crash between the send and the local marker, or a second runner,
 * can repeat a post. Receivers drop repeats by `id` (docs/publishing.md).
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchBus } from '../bus/bus.ts';
import type { Agent } from '../bus/agents.ts';
import { listPosts, markPublished, recordAttempt, type QueuedPost } from '../bus/posts.ts';
import { adapterFor, type PublishConfig } from './config.ts';
import type { PostingAdapter } from '../channels/types.ts';
import { dryRunAdapter, isUncertain, loadAdapter, SAFE_ID, UNCERTAIN_PREFIX } from './adapters.ts';
import { duePosts, legalCleared, scheduleProblem, sendVerdict, stuckPosts } from './rules.ts';

export type RunOutcome = 'published' | 'dry-run' | 'blocked' | 'failed';

export interface RunResult {
  id: string;
  channel: string;
  outcome: RunOutcome;
  adapter?: string;
  url?: string;
  detail?: string;
}

export interface RunOptions {
  config: PublishConfig;
  /** Send nothing, whatever the adapters say. */
  dryRun?: boolean;
  limit?: number;
  now?: number;
  env?: NodeJS.ProcessEnv;
  humans?: Set<string>;
  /** Tests: stand in for the configured adapters. */
  adapterOf?: (post: QueuedPost) => Promise<PostingAdapter> | PostingAdapter;
}

/** A local note that a post was sent, in case recording it on the bus fails: it is never sent twice from here. */
const sentMarker = (repo: string, id: string) => join(repo, '.lodestar', 'sent', `${id}.json`);
/** A local note that a send may have gone out: the post is not sent again from here until a human settles it. */
const heldMarker = (repo: string, id: string) => join(repo, '.lodestar', 'held', `${id}.json`);

export async function runDue(repo: string, agent: Agent, opts: RunOptions): Promise<RunResult[]> {
  const now = opts.now ?? Date.now();
  const env = opts.env ?? process.env;
  const all = listPosts(fetchBus(repo));
  const due = duePosts(all, now).slice(0, opts.limit ?? Infinity);
  // An approved post whose schedule cannot be read would otherwise wait forever, unseen.
  const out: RunResult[] = stuckPosts(all).map((p) => ({ id: p.id, channel: p.channel, outcome: 'blocked' as const, detail: scheduleProblem(p)! }));
  for (const listed of due) {
    const base = { id: listed.id, channel: listed.channel };
    // The id becomes a file name (the sent marker, the outbox) and it comes from a record agents write.
    if (!SAFE_ID.test(listed.id)) {
      out.push({ ...base, outcome: 'blocked', detail: 'the post id is not safe to use as a file name' });
      continue;
    }
    const early = sendVerdict(opts.config, listed, now, opts.humans);
    if (!early.ok) {
      out.push({ ...base, outcome: 'blocked', detail: early.reason });
      continue;
    }
    let adapter: PostingAdapter | undefined;
    try {
      adapter = opts.dryRun ? dryRunAdapter : opts.adapterOf ? await opts.adapterOf(listed) : await loadAdapter(repo, adapterFor(opts.config, listed.channel), listed.channel);
      // The list above is a snapshot, and earlier sends took time: a human may have pulled this
      // post, or legal failed it, since. Read it again and decide on what the bus says now.
      const post = listPosts(fetchBus(repo)).find((p) => p.id === listed.id);
      const gate = post ? sendVerdict(opts.config, post, now, opts.humans) : { ok: false, reason: `post ${listed.id} is no longer on the bus` };
      if (!post || !gate.ok) {
        out.push({ ...base, outcome: 'blocked', adapter: adapter.name, detail: gate.reason });
        continue;
      }
      const marker = sentMarker(repo, post.id);
      if (adapter.dryRun) {
        await adapter.publish(post, { env, repo });
        out.push({ ...base, outcome: 'dry-run', adapter: adapter.name });
        continue;
      }
      // An earlier send that may have gone out: sending again could put the post up twice. The
      // hold is on the bus record and in a local marker, in case the bus could not be reached then.
      const heldAt = post.sendHeld ? String(post.sendHeld.at ?? 'time not recorded') : (existsSync(heldMarker(repo, post.id)) ? 'recorded on this machine only' : undefined);
      if (!existsSync(marker) && heldAt) {
        out.push({ ...base, outcome: 'blocked', adapter: adapter.name, detail: `held: an earlier send may have gone out (${heldAt}). Check the channel, then record it with \`lodestar posts published ${post.id}\`, or reject it and queue it again` });
        continue;
      }
      let url: string | undefined;
      // A marker means an earlier run sent it but could not record it: record it now, don't send again.
      if (!existsSync(marker)) {
        url = (await adapter.publish(post, { env, repo })).url;
        mkdirSync(join(repo, '.lodestar', 'sent'), { recursive: true });
        writeFileSync(marker, JSON.stringify({ id: post.id, at: new Date().toISOString(), ...(url ? { url } : {}) }) + '\n');
      }
      try {
        // The same legal check once more, inside the bus transaction, on the record as it is then.
        markPublished(repo, agent, post.id, url, (p) => legalCleared(opts.config, p, opts.humans));
      } catch (e) {
        out.push({ ...base, outcome: 'failed', adapter: adapter.name, url, detail: `sent, but not recorded (${firstLine(e)}); run \`lodestar posts published ${post.id}\`` });
        continue;
      }
      out.push({ ...base, outcome: 'published', adapter: adapter.name, url });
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
        recordAttempt(repo, agent, listed.id, detail, uncertain);
      } catch {
        // the failure is still reported below
        if (uncertain) detail += ' (the hold could not be recorded on the bus: it is kept on this machine only, so do not run `posts run` elsewhere until it is settled)';
      }
      if (uncertain) detail = `${UNCERTAIN_PREFIX}${detail}`;
      out.push({ ...base, outcome: 'failed', adapter: adapter?.name, detail });
    }
  }
  return out;
}

const firstLine = (e: unknown) => ((e as Error)?.message ?? String(e)).split('\n')[0]!.slice(0, 300);

export function describeResult(r: RunResult): string {
  const via = r.adapter ? ` via ${r.adapter}` : '';
  switch (r.outcome) {
    case 'published':
      return `published ${r.id} to ${r.channel}${via}${r.url ? `: ${r.url}` : ''}`;
    case 'dry-run':
      // Only the built-in dry run writes the outbox file; another adapter that sends nothing (mock) just says so.
      return r.adapter && r.adapter !== 'dry-run' ? `dry run   ${r.id} to ${r.channel}${via}: nothing sent` : `dry run   ${r.id} to ${r.channel}: nothing sent, written to .lodestar/outbox/${r.id}.json`;
    case 'blocked':
      return `blocked   ${r.id} to ${r.channel}: ${r.detail}`;
    case 'failed':
      return `failed    ${r.id} to ${r.channel}${via}: ${r.detail}`;
  }
}

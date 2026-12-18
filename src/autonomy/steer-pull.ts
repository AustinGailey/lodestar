/**
 * `lodestar steer pull` (decision 0050): answer the steering comments on the decisions issue once.
 *
 * It reads the issue, judges each comment that has a command-shaped line and no receipt yet, and
 * writes one receipt per comment on the bus (`steer/<stamp>-<comment id>.json`) before it posts any
 * answer, so a rerun never answers twice. A receipt is never evidence: every check reads GitHub
 * itself (src/autonomy/steer.ts). Answers go out only while evidence is `ok` (a token whose login is
 * not listed), use fixed words only (`answerText`), and are capped per run. A failed answer is
 * recorded on its receipt and not retried.
 */
import { identityOf, type Agent } from '../bus/agents.ts';
import { fetchBus, transact } from '../bus/bus.ts';
import { stampOf } from '../bus/events.ts';
import { listMessages } from '../bus/messages.ts';
import { listPosts } from '../bus/posts.ts';
import { fieldText, visible } from '../bus/render.ts';
import { answeredIds, busPostIds, planPull, receiptPath, RECEIPT_DIR, type PullPlan, type Receipt, type Steering } from './steer.ts';
import { oneLineText } from './routes.ts';

/** POST a JSON body to a REST path (relative to api.github.com). Throws on any failure. */
export type Poster = (path: string, body: unknown) => Promise<unknown>;

export interface PullResult extends PullPlan {
  dryRun: boolean;
  issue: number;
  state: 'ok' | 'shared';
}

/** Why `steer pull` can't run, or null when it can. Nothing is read or written when it can't. */
export function pullRefusal(s: Steering): string | null {
  switch (s.setup.state) {
    case 'off':
      return 'steering by reply is off: verified mode is off in lodestar.yaml on main (humans.verified), so nothing is read and nothing is written';
    case 'inert':
      return `${s.setup.reason}; nothing is read and nothing is written`;
  }
  if (!s.read || s.read.state === 'missing') return `the decisions issue can't be read (${s.read?.reason ?? 'unknown'}); nothing is written`;
  return null;
}

export async function steerPull(
  repo: string,
  agent: Agent,
  s: Steering,
  opts: { dryRun?: boolean; poster?: Poster; plans: Set<string>; now?: number },
): Promise<PullResult> {
  const why = pullRefusal(s);
  if (why) throw new Error(why);
  const read = s.read as NonNullable<Steering['read']> & { state: 'ok' | 'shared' };
  const at = new Date(opts.now ?? Date.now()).toISOString();
  const stamp = stampOf(at);
  const view = fetchBus(repo);
  const live = { posts: listPosts(view), ids: busPostIds(view), plans: opts.plans };
  const plan = planPull(read, live, answeredIds(view.list(RECEIPT_DIR)), at);
  const result: PullResult = { ...plan, dryRun: !!opts.dryRun, issue: read.issue, state: read.state };
  if (opts.dryRun || !plan.receipts.length) return result;

  const json = (r: Receipt) => JSON.stringify(r, null, 2) + '\n';
  // The receipts first: a comment that has one is never answered again, even if the answer fails.
  // Checked inside the transaction, so two runs at once never both answer a comment.
  let mine: Receipt[] = [];
  transact(repo, `steer: receipts by ${agent.id}`, identityOf(agent), (v) => {
    const done = answeredIds(v.list(RECEIPT_DIR));
    mine = plan.receipts.filter((r) => !done.has(r.comment));
    return mine.map((r) => ({ path: receiptPath(stamp, r.comment), content: json(r) }));
  });
  result.receipts = mine;

  const pending = mine.filter((r) => r.answer?.result === 'pending');
  if (!pending.length) return result;
  const updated: Receipt[] = [];
  for (const r of pending) {
    let answer: Receipt['answer'];
    if (read.state !== 'ok' || !opts.poster || !read.slug) answer = { ...r.answer!, result: 'skipped', why: 'no answer is posted without a token for an account that is not listed' };
    else {
      try {
        await opts.poster(`/repos/${read.slug}/issues/${read.issue}/comments`, { body: r.answer!.text });
        answer = { ...r.answer!, result: 'posted' };
      } catch (e) {
        answer = { ...r.answer!, result: 'failed', why: oneLineText((e as Error).message, 160) };
      }
    }
    const next = { ...r, answer };
    updated.push(next);
    Object.assign(r, next);
  }
  transact(repo, `steer: ${updated.length} answer(s) recorded by ${agent.id}`, identityOf(agent), () => updated.map((r) => ({ path: receiptPath(stamp, r.comment), content: json(r) })));
  return result;
}

/**
 * One line per receipt for the terminal. The comment id and the answer come from GitHub's answer
 * (the id is never checked as a number), so the id is shown as a field and the answer as a foreign
 * line (decision 0074): no receipt starts a second row.
 */
export function describePull(r: PullResult): string {
  const head = `${r.dryRun ? 'would record' : 'recorded'} ${r.receipts.length} comment(s) from issue #${r.issue}${r.deferred ? `; ${r.deferred} left for the next run` : ''}${r.state === 'shared' ? ' (shared credentials: no answers are posted)' : ''}`;
  const rows = r.receipts.map((x) => `  comment ${fieldText(x.comment, 20)}: ${x.answer ? `${visible(x.answer.text)} [answer ${x.answer.result}]` : x.outcome === 'not listed' ? 'not a listed login' : (x.lines ?? []).map((l) => `${l.outcome} ${l.command ?? 'a line'}`).join('; ')}`);
  return [head, ...rows].join('\n');
}

/** Items with a plan waiting for a decision on the bus, for the `plan` lines' id check. */
export function plansWaiting(repo: string, closed: Set<string>): Set<string> {
  const msgs = listMessages(fetchBus(repo));
  return new Set(msgs.filter((m) => m.kind === 'decision-request' && m.opp && !closed.has(m.opp)).map((m) => m.opp!));
}

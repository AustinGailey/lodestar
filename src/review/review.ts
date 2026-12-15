/**
 * Review gate. A PR may merge only when a *different* agent than its author has
 * approved its *current* head commit. Records live on the bus under
 * reviews/pr-<n>/ and are append-only, so the history of a review is kept and
 * any new push (new head sha) automatically invalidates earlier approvals.
 */
import { git } from '../git.ts';
import { BusConflict, transact, type BusView } from '../bus/bus.ts';
import { identityOf, type Agent } from '../bus/agents.ts';
import { post } from '../bus/messages.ts';
import { claimPath, type Claim } from '../bus/claims.ts';

export const VERDICTS = ['approve', 'request-changes', 'comment'] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface ReviewRequest {
  pr: number;
  author: string;
  branch: string;
  opp?: string;
  at: string;
}

export interface Review {
  pr: number;
  sha: string;
  reviewer: string;
  verdict: Verdict;
  blocking: number;
  at: string;
  body: string;
}

export type GateState = 'success' | 'pending' | 'failure';
export interface Gate {
  state: GateState;
  description: string;
}

const dir = (pr: number) => `reviews/pr-${pr}`;
const requestPath = (pr: number) => `${dir(pr)}/request.json`;

/** Current head commit of a PR, read straight from git (no API needed). */
export function prHead(repo: string, pr: number): string {
  const out = git(repo, ['ls-remote', process.env.LODESTAR_REMOTE ?? 'origin', `refs/pull/${pr}/head`]);
  const sha = out.split('\t')[0];
  if (!sha) throw new Error(`PR #${pr} not found on the remote`);
  return sha;
}

export function readRequest(view: BusView, pr: number): ReviewRequest | null {
  return view.readJson<ReviewRequest>(requestPath(pr));
}

export function listReviews(view: BusView, pr: number): Review[] {
  return view
    .list(dir(pr))
    .filter((p) => !p.endsWith('/request.json'))
    .map((p) => view.readJson<Review>(p)!)
    .sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * Everyone who counts as an author of the PR, and so can't review it: whoever requested
 * review, plus the current holder of the opportunity's claim.
 */
export function authorsOf(view: BusView, request: ReviewRequest | null): string[] {
  if (!request) return [];
  const holder = request.opp ? view.readJson<Claim>(claimPath(request.opp))?.agent : undefined;
  return [request.author, ...(holder && holder !== request.author ? [holder] : [])];
}

/**
 * Pure gate logic: only reviews of `sha` by someone other than the author(s) count. `counts`
 * (src/review/issue.ts) narrows whose approval passes the gate; it never widens it, and a
 * `request-changes` blocks whoever it is from. Without it nothing changes.
 */
export function evaluate(request: ReviewRequest | null, reviews: Review[], sha: string, authors: string[] = [], counts?: (r: Review) => boolean): Gate {
  const short = sha.slice(0, 7);
  if (!request) return { state: 'pending', description: 'No review requested (lodestar review request)' };
  const excluded = new Set([request.author, ...authors]);
  const latest = new Map<string, Review>();
  for (const r of reviews) {
    if (r.sha === sha && !excluded.has(r.reviewer) && r.verdict !== 'comment') latest.set(r.reviewer, r);
  }
  const verdicts = [...latest.values()];
  const blockers = verdicts.filter((r) => r.verdict === 'request-changes');
  if (blockers.length) {
    return { state: 'failure', description: `Changes requested by ${blockers.map((r) => r.reviewer).join(', ')} on ${short}` };
  }
  const approvals = verdicts.filter((r) => r.verdict === 'approve' && (!counts || counts(r)));
  if (approvals.length) {
    return { state: 'success', description: `Approved by ${approvals.map((r) => r.reviewer).join(', ')} on ${short}` };
  }
  return { state: 'pending', description: `Awaiting independent review of ${short}` };
}

export function requestReview(
  repo: string,
  agent: Agent,
  req: { pr: number; branch: string; opp: string; url?: string },
): ReviewRequest {
  let record!: ReviewRequest;
  transact(repo, `review request: PR #${req.pr} by ${agent.id}`, identityOf(agent), (view) => {
    const existing = readRequest(view, req.pr);
    if (existing && existing.author !== agent.id) {
      throw new BusConflict(`PR #${req.pr} review was requested by ${existing.author}; only the author re-requests`);
    }
    const holder = view.readJson<Claim>(claimPath(req.opp))?.agent;
    if (!holder) throw new BusConflict(`${req.opp} isn't claimed; claim it before requesting review`);
    if (holder !== agent.id) {
      throw new BusConflict(`${req.opp} is claimed by ${holder}; only the claim holder requests review`);
    }
    record = {
      pr: req.pr,
      author: agent.id,
      branch: req.branch,
      opp: req.opp,
      at: new Date().toISOString(),
    };
    return [{ path: requestPath(req.pr), content: JSON.stringify(record, null, 2) + '\n' }];
  });
  post(repo, agent, {
    to: ['reviewer'],
    kind: 'review',
    opp: req.opp,
    body: `Review requested for PR #${req.pr}${req.url ? ` (${req.url})` : ''} on ${req.branch}. Use the lodestar-review skill.`,
  });
  return record;
}

export function submitReview(
  repo: string,
  agent: Agent,
  rev: { pr: number; sha: string; verdict: Verdict; blocking: number; body: string },
): Review {
  if (!VERDICTS.includes(rev.verdict)) throw new Error(`verdict must be one of: ${VERDICTS.join(', ')}`);
  if (rev.verdict === 'approve' && rev.blocking > 0) {
    throw new Error('cannot approve with blocking findings; use --verdict request-changes');
  }
  if (rev.verdict === 'request-changes' && rev.blocking === 0) {
    throw new Error('request-changes needs at least one blocking finding (--blocking N)');
  }
  if (!rev.body.trim()) throw new Error('a review needs a body (the findings, or why there are none)');
  const at = new Date().toISOString();
  const review: Review = { ...rev, reviewer: agent.id, at };
  let author = '';
  transact(repo, `review: PR #${rev.pr} ${rev.verdict} by ${agent.id}`, identityOf(agent), (view) => {
    const request = readRequest(view, rev.pr);
    if (!request) throw new BusConflict(`no review request for PR #${rev.pr}`);
    if (authorsOf(view, request).includes(agent.id)) throw new BusConflict('you cannot review your own PR');
    author = request.author;
    const stamp = at.replace(/[-:.]/g, '');
    return [{ path: `${dir(rev.pr)}/${stamp}-${agent.id}-${rev.sha.slice(0, 12)}.json`, content: JSON.stringify(review, null, 2) + '\n' }];
  });
  post(repo, agent, {
    to: [author, 'human'],
    kind: 'review',
    body: `PR #${rev.pr} @ ${rev.sha.slice(0, 7)}: **${rev.verdict}** (${rev.blocking} blocking)\n\n${rev.body}`,
  });
  return review;
}

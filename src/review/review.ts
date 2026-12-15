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
import { missingString, parseJson, readRecords, type Skipped } from '../bus/malformed.ts';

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

/** The PR's review request; a malformed one is skipped and reported, and reads as no request. */
export function readRequest(view: BusView, pr: number, skipped?: Skipped[]): ReviewRequest | null {
  return readRecords<ReviewRequest>(view, [requestPath(pr)], parseJson, (r) => missingString(r, ['author', 'branch', 'at']), skipped)[0] ?? null;
}

/** Every readable verdict on the PR, oldest first; a malformed file is skipped and reported. */
export function listReviews(view: BusView, pr: number, skipped?: Skipped[]): Review[] {
  return readRecords<Review>(
    view,
    view.list(dir(pr)).filter((p) => !p.endsWith('/request.json')),
    parseJson,
    (r) => missingString(r, ['sha', 'reviewer', 'at']) ?? (VERDICTS.includes(r.verdict) ? null : '"verdict" is not a known verdict'),
    skipped,
  ).sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * Could the skipped review file at `path` be a verdict on `sha`? When the file parses, its content
 * decides, as it does for a readable verdict: only a `sha` that is a string other than `sha` makes
 * it outdated, anything else (the head, or no usable sha) could be on the head. When it does not
 * parse, the file name is all there is: review files are named
 * `<stamp>-<agent>-<first 12 of the sha>.json`, so one that names another commit is taken as
 * outdated, and a name that does not follow the pattern as if it could be on the head. (A file
 * that neither parses nor keeps the name the CLI gave it is not covered.)
 */
function mayJudge(view: BusView, path: string, sha: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(view.read(path) ?? '');
  } catch {
    const named = /-([0-9a-f]{12})\.json$/.exec(path)?.[1];
    return named === undefined || sha.startsWith(named);
  }
  const said = raw !== null && typeof raw === 'object' ? (raw as { sha?: unknown }).sha : undefined;
  return typeof said !== 'string' || said === sha;
}

export interface PrGate {
  request: ReviewRequest | null;
  reviews: Review[];
  gate: Gate;
  /** Review records of this PR that could not be read. */
  skipped: Skipped[];
}

/**
 * The gate for one PR at `sha`, read from the bus. Malformed records elsewhere on the bus no longer
 * stop it, but an unreadable verdict on this very head might be a `request-changes`, so it never
 * lets the gate say success: the gate stays pending until that file is repaired or removed, or a
 * new push makes it outdated.
 */
export function gateOf(view: BusView, pr: number, sha: string): PrGate {
  const skipped: Skipped[] = [];
  const request = readRequest(view, pr, skipped);
  const reviews = listReviews(view, pr, skipped);
  let gate = evaluate(request, reviews, sha, authorsOf(view, request));
  const unread = skipped.filter((s) => !s.path.endsWith('/request.json') && mayJudge(view, s.path, sha));
  if (gate.state === 'success' && unread.length) {
    gate = { state: 'pending', description: `${unread.length} unreadable review record(s) on ${sha.slice(0, 7)}: ${unread.map((s) => s.path).join(', ')}` };
  } else if (!request && skipped.some((s) => s.path.endsWith('/request.json'))) {
    gate = { state: 'pending', description: `The review request is unreadable (${requestPath(pr)}); a human must repair or remove it on the bus` };
  }
  return { request, reviews, gate, skipped };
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

/** Pure gate logic: only reviews of `sha` by someone other than the author(s) count. */
export function evaluate(request: ReviewRequest | null, reviews: Review[], sha: string, authors: string[] = []): Gate {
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
  const approvals = verdicts.filter((r) => r.verdict === 'approve');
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
    const unreadable: Skipped[] = [];
    const existing = readRequest(view, req.pr, unreadable);
    // Its author cannot be read, so writing over it could hand the request to someone else.
    if (unreadable.length) {
      throw new BusConflict(`the review request for PR #${req.pr} is unreadable (${requestPath(req.pr)}); a human must repair or remove it on the bus before review is requested again`);
    }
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

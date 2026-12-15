/**
 * Issued reviewers (docs/dispatch.md, decision 0018). When `lodestar dispatch` starts a reviewer
 * session it first writes an issuance record on the bus: which identity it minted, who issued it,
 * and for which pull request or plan. Under `review.reviewers: issued` the review gate and the
 * plan check count an agent's verdict only when such a record stands behind it.
 *
 *   issued/pr-<n>/<reviewer-id>.json
 *   issued/plan-<OPP>/<request-message-id>/<reviewer-id>.json
 *   { reviewer, by, for: { pr, request } | { opp, request }, at }
 *
 * `request` ties the record to one request: the `at` of the PR's review request, or the id of the
 * plan's decision-request. A re-request or a revised plan is a new request and needs a new record.
 *
 * This only ever narrows who counts. Human reviews and decisions count as before, and anyone's
 * `request-changes` still blocks. Bus identities are declared, not authenticated (decision 0002):
 * the rules below stop mistakes and well-behaved agents, not someone with push access to the bus
 * who posts as a listed issuer or edits a record by hand.
 */
import { git } from '../git.ts';
import type { BusView } from '../bus/bus.ts';
import { listAgents } from '../bus/agents.ts';
import { claimPath, type Claim } from '../bus/claims.ts';
import { listMessages, type Message } from '../bus/messages.ts';
import { HUMAN_EXITS, cannotIssue, type ReviewSettings } from './config.ts';
import { authorsOf, evaluate, listReviews, readRequest, type Gate, type Review, type ReviewRequest } from './review.ts';

export const ISSUED_DIR = 'issued';

export type IssuedFor = { pr: number; request: string } | { opp: string; request: string };

export interface Issuance {
  /** The identity minted for the reviewer session. */
  reviewer: string;
  /** Who issued it: the identity that ran `lodestar dispatch`. */
  by: string;
  for: IssuedFor;
  at: string;
}

/** What a reviewer is issued for: one review request on a PR, or one plan request on an item. */
export type Target =
  | { kind: 'pr'; pr: number; opp?: string; request: string; authors: string[] }
  | { kind: 'plan'; opp: string; request: string; authors: string[] };

export const targetKey = (t: Target) => (t.kind === 'pr' ? `pr-${t.pr}` : `plan-${t.opp}`);
export const targetLabel = (t: Target) => (t.kind === 'pr' ? `PR #${t.pr}` : `the plan for ${t.opp}`);
const targetDir = (t: Target) => (t.kind === 'pr' ? `${ISSUED_DIR}/pr-${t.pr}` : `${ISSUED_DIR}/plan-${t.opp}/${t.request}`);
export const issuancePath = (t: Target, reviewer: string) => `${targetDir(t)}/${reviewer}.json`;

export function newIssuance(t: Target, reviewer: string, by: string, at: string): { issuance: Issuance; path: string; content: string } {
  const issuance: Issuance = { reviewer, by, for: t.kind === 'pr' ? { pr: t.pr, request: t.request } : { opp: t.opp, request: t.request }, at };
  return { issuance, path: issuancePath(t, reviewer), content: JSON.stringify(issuance, null, 2) + '\n' };
}

const idOfPath = (path: string) => path.replace(/^.*\//, '').replace(/\.json$/, '');

function readIssuance(view: BusView, path: string): Issuance | null {
  try {
    const r = view.readJson<Issuance>(path);
    if (!r || typeof r.reviewer !== 'string' || typeof r.by !== 'string' || typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at))) return null;
    if (!r.for || typeof r.for !== 'object' || typeof r.for.request !== 'string') return null;
    const pr = 'pr' in r.for && Number.isInteger(r.for.pr);
    const opp = 'opp' in r.for && typeof r.for.opp === 'string';
    return pr !== opp ? r : null;
  } catch {
    return null; // unreadable: not issued
  }
}

const matches = (f: IssuedFor, t: Target) => (t.kind === 'pr' ? 'pr' in f && f.pr === t.pr && f.request === t.request : 'opp' in f && f.opp === t.opp && f.request === t.request);

/** What the whole bus says about identities: every issuance record, and when each id was first seen. */
export interface IssueIndex {
  /** Every record under `issued/` by the reviewer id in its file name (`at` is '' when unreadable). */
  records: Map<string, { path: string; at: string }[]>;
  /** The earliest registration, message or review of each identity. */
  firstSeen: Map<string, string>;
}

export function issueIndex(view: BusView, messages: Message[] = listMessages(view)): IssueIndex {
  const records: IssueIndex['records'] = new Map();
  for (const path of view.list(ISSUED_DIR)) {
    const id = idOfPath(path);
    records.set(id, [...(records.get(id) ?? []), { path, at: readIssuance(view, path)?.at ?? '' }]);
  }
  const firstSeen = new Map<string, string>();
  const seen = (id: unknown, at: unknown) => {
    if (typeof id !== 'string') return;
    // A record with no usable date counts as seen long ago: it can only refuse an identity.
    const when = typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : '';
    const before = firstSeen.get(id);
    if (before === undefined || when < before) firstSeen.set(id, when);
  };
  for (const a of listAgents(view)) seen(a.id, a.startedAt);
  for (const m of messages) seen(m.from, m.at);
  for (const path of view.list('reviews')) {
    if (path.endsWith('/request.json')) continue;
    try {
      const r = view.readJson<Review>(path);
      seen(r?.reviewer, r?.at);
    } catch {
      seen(/-([a-z0-9][a-z0-9-]*)-[0-9a-f]+\.json$/.exec(path)?.[1], '');
    }
  }
  return { records, firstSeen };
}

/** Was the file written once and never touched again? The bus keeps every change as a commit. */
function writtenOnce(view: BusView, path: string): boolean {
  if (!view.commit) return false;
  try {
    return git(view.repo, ['log', '--format=%H', view.commit, '--', path]).split('\n').filter(Boolean).length === 1;
  } catch {
    return false;
  }
}

/**
 * Why the record at `path` does not count for `target`, or null when it does. Every rule must
 * hold; anything unreadable or out of place is "not issued".
 */
export function issuanceProblem(view: BusView, path: string, target: Target, settings: ReviewSettings, index: IssueIndex): string | null {
  const rec = readIssuance(view, path);
  if (!rec) return 'the record cannot be read';
  if (path !== issuancePath(target, rec.reviewer)) return 'the record is not at the path its content names';
  if (!matches(rec.for, target)) return 'it was issued for another request';
  if (!settings.issuers.includes(rec.by)) return `${rec.by} is not listed in dispatch.issuers`;
  if (target.authors.includes(rec.by)) return `${rec.by} is an author of ${targetLabel(target)}`;
  if (rec.by === rec.reviewer) return 'an identity cannot issue itself';
  if (target.authors.includes(rec.reviewer)) return 'the reviewer is an author';
  const seen = index.firstSeen.get(rec.reviewer);
  if (seen !== undefined && seen <= rec.at) return `${rec.reviewer} was on the bus before it was issued`;
  const all = index.records.get(rec.reviewer) ?? [];
  if (all.some((o) => o.path !== path && o.at <= rec.at)) return `${rec.reviewer} has an earlier record: one identity, one target`;
  if (!writtenOnce(view, path)) return 'the record was changed after it was written';
  return null;
}

export interface Issued {
  /** Records that count for the target. */
  valid: Issuance[];
  /** Records under the target that do not, and why. */
  refused: { path: string; reason: string }[];
}

/** The issuance records under one target, split into those that count and those that do not. */
export function issuedFor(view: BusView, target: Target, settings: ReviewSettings, index: IssueIndex = issueIndex(view)): Issued {
  const out: Issued = { valid: [], refused: [] };
  for (const path of view.list(targetDir(target))) {
    const reason = issuanceProblem(view, path, target, settings, index);
    if (reason) out.refused.push({ path, reason });
    else out.valid.push(readIssuance(view, path)!);
  }
  return out;
}

/** Every readable record written for this target's current request, valid or not (dispatch counts starts with it). */
export function recordsFor(view: BusView, target: Target): Issuance[] {
  return view
    .list(targetDir(target))
    .map((p) => readIssuance(view, p))
    .filter((r): r is Issuance => r !== null && matches(r.for, target));
}

export function prTarget(view: BusView, request: ReviewRequest): Target {
  return { kind: 'pr', pr: request.pr, ...(request.opp ? { opp: request.opp } : {}), request: request.at, authors: authorsOf(view, request) };
}

/** The plan `requester` last asked about on `opp`, as a target; null when there is no plan yet. */
export function planTarget(view: BusView, messages: Message[], opp: string, requester: string): Target | null {
  const ask = messages
    .filter((m) => m.opp === opp && m.kind === 'decision-request' && m.from === requester)
    .sort((a, b) => a.at.localeCompare(b.at))
    .at(-1);
  if (!ask) return null;
  const holder = view.readJson<Claim>(claimPath(opp))?.agent;
  return { kind: 'plan', opp, request: ask.id, authors: [requester, ...(holder && holder !== requester ? [holder] : [])] };
}

const waitingNote = (settings: ReviewSettings, maxAgents: number) => {
  const stuck = cannotIssue(settings, maxAgents);
  return `${stuck ? `no reviewer can be issued: ${stuck}` : 'the next `lodestar dispatch` pass by a listed issuer starts one'}. ${HUMAN_EXITS}`;
};

/**
 * The review gate for one PR under the repo's reviewer mode. With `any` this is `evaluate`,
 * unchanged. With `issued` an agent's approval counts only from a reviewer issued for this PR's
 * current request; humans count as before and anyone's `request-changes` still blocks.
 */
export function gateFor(view: BusView, pr: number, sha: string, settings: ReviewSettings, humans: Set<string>, maxAgents = 0): Gate {
  const request = readRequest(view, pr);
  const reviews = listReviews(view, pr);
  const authors = authorsOf(view, request);
  if (settings.mode !== 'issued') return evaluate(request, reviews, sha, authors);
  const issued = new Set(request ? issuedFor(view, prTarget(view, request), settings).valid.map((i) => i.reviewer) : []);
  const gate = evaluate(request, reviews, sha, authors, (r) => humans.has(r.reviewer) || issued.has(r.reviewer));
  if (gate.state !== 'pending' || !request) return gate;
  return { state: 'pending', description: `Awaiting a dispatcher-issued reviewer of ${sha.slice(0, 7)} (review.reviewers: issued; a self-declared reviewer does not count): ${waitingNote(settings, maxAgents)}` };
}

/**
 * Who may approve the plan `requester` last posted on `opp`. With `any`: every reviewer-role
 * agent, as before. With `issued`: those of them issued for that plan request, and no one else.
 */
export function planApprovers(view: BusView, messages: Message[], opp: string, requester: string, settings: ReviewSettings, reviewers: Set<string>): Set<string> {
  if (settings.mode !== 'issued') return reviewers;
  const target = planTarget(view, messages, opp, requester);
  if (!target) return new Set();
  return new Set(issuedFor(view, target, settings, issueIndex(view)).valid.map((i) => i.reviewer).filter((id) => reviewers.has(id)));
}

/** Added to a waiting plan verdict under `issued`: why, and what a human can do. */
export function planWaitNote(settings: ReviewSettings, maxAgents: number): string {
  return `Plans are approved by dispatcher-issued reviewers here (review.reviewers: issued): ${waitingNote(settings, maxAgents)}`;
}

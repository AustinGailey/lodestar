/**
 * Issued reviewers (docs/dispatch.md, decision 0067). When `lodestar dispatch` starts a reviewer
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
 * This only ever narrows whose APPROVAL counts, never whose objection does. Human reviews and
 * decisions count as before; anyone's `request-changes` still blocks the gate, and a reviewer's
 * "not yet" on a plan still blocks the plan, issued or not. Whatever passes under `issued` would
 * also pass under `any` (test/issued-reviewers.test.ts checks this over generated histories). Bus identities are declared, not authenticated (decision 0002):
 * the rules below stop mistakes and well-behaved agents, not someone with push access to the bus
 * who posts as a listed issuer or edits a record by hand.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { git } from '../git.ts';
import { planVerdict, type Policy, type Verdict } from '../autonomy/policy.ts';
import type { BusView } from '../bus/bus.ts';
import { listAgents } from '../bus/agents.ts';
import { readClaim } from '../bus/claims.ts';
import { listMessages, type Message } from '../bus/messages.ts';
import { cannotIssue, humanExits, type ReviewSettings } from './config.ts';
import { authorsOf, evaluate, gateOf, type Gate, type PrGate, type Review, type ReviewRequest } from './review.ts';
import { MalformedRecord } from '../bus/malformed.ts';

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
  /** The bus history is whole (not a shallow clone), so a record's single commit means it never changed. */
  complete: boolean;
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
  return { records, firstSeen, complete: !!view.commit && !shallowHistory(view.repo, view.commit) };
}

/**
 * Does the bus history at `commit` stop at a shallow boundary? Then earlier changes to a file may
 * be cut off and "one commit" proves nothing. The CLI's own fetch of the bus is never shallow, so
 * this only refuses hand-made shallow clones.
 */
function shallowHistory(repo: string, commit: string): boolean {
  try {
    const file = git(repo, ['rev-parse', '--git-path', 'shallow']);
    const path = isAbsolute(file) ? file : join(repo, file);
    if (!existsSync(path)) return false;
    const cut = new Set(readFileSync(path, 'utf8').split('\n').filter(Boolean));
    if (!cut.size) return false;
    return git(repo, ['rev-list', commit]).split('\n').some((c) => cut.has(c));
  } catch {
    return true; // cannot tell: not proven complete
  }
}

/** Was the file written once and never touched again? The bus keeps every change as a commit. */
function writtenOnce(view: BusView, path: string, complete: boolean): boolean {
  if (!view.commit || !complete) return false;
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
  if (!writtenOnce(view, path, index.complete)) return index.complete ? 'the record was changed after it was written' : 'the bus history here is shallow, so the record cannot be shown to be unchanged';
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
  // A malformed claim throws MalformedRecord: its holder is unknown (callers fail closed).
  const holder = readClaim(view, opp)?.agent;
  return { kind: 'plan', opp, request: ask.id, authors: [requester, ...(holder && holder !== requester ? [holder] : [])] };
}

const waitingNote = (settings: ReviewSettings, maxAgents: number) => {
  const stuck = cannotIssue(settings, maxAgents);
  return `${stuck ? `no reviewer can be issued: ${stuck}` : 'the next `lodestar dispatch` pass by a listed issuer starts one'}. ${humanExits(settings)}`;
};

/**
 * The review gate for one PR under the repo's reviewer mode, with the request and reviews it read
 * (the shape of `gateOf`). With `any` this is `gateOf`, unchanged. With `issued` it starts from
 * `gateOf` too, so whatever holds the gate there (an unreadable review record, an unreadable claim
 * whose holder might be the reviewer, a `request-changes` from anyone) holds it here; a `success`
 * then has to pass again counting only approvals from humans and from a reviewer issued for this
 * PR's current request. `issued` is never the more permissive of the two.
 *
 * `githubApproval` is a listed GitHub login whose newest verdict on this head approves, read by
 * the caller in verified mode only (decision 0049), where it is the human's approval: a gate that
 * waits only for an approval (no blocker, nothing unreadable) passes on it, in either mode.
 */
export function judgeFor(view: BusView, pr: number, sha: string, settings: ReviewSettings, humans: Set<string> | (() => Set<string>), maxAgents = 0, githubApproval?: string): PrGate {
  const judged = judgeOnBus(view, pr, sha, settings, humans, maxAgents);
  if (!githubApproval || judged.gate.state !== 'pending' || !judged.request || judged.skipped.length) return judged;
  if (readableAuthors(view, judged.request) === null) return judged;
  return { ...judged, gate: { state: 'success', description: `Approved on GitHub by github:${githubApproval.toLowerCase()} on ${sha.slice(0, 7)}` } };
}

function judgeOnBus(view: BusView, pr: number, sha: string, settings: ReviewSettings, humans: Set<string> | (() => Set<string>), maxAgents: number): PrGate {
  const judged = gateOf(view, pr, sha);
  if (settings.mode !== 'issued' || !judged.request) return judged;
  const { request, reviews } = judged;
  const waiting = { state: 'pending' as const, description: `Awaiting a dispatcher-issued reviewer of ${sha.slice(0, 7)} (review.reviewers: issued; a self-declared reviewer does not count): ${waitingNote(settings, maxAgents)}` };
  if (judged.gate.state !== 'success') {
    // Only a plain "no approval yet" is explained as waiting for an issued reviewer; every other hold keeps its own reason.
    const plain = judged.gate.state === 'pending' && !judged.skipped.length && readableAuthors(view, request) !== null;
    return plain ? { ...judged, gate: waiting } : judged;
  }
  // gateOf only passes with the claim readable, so the authors are known here.
  const authors = authorsOf(view, request);
  const issued = new Set(issuedFor(view, prTarget(view, request), settings).valid.map((i) => i.reviewer));
  // Who is human is read only here, so under `any` an unreadable presence record never touches the gate.
  const gate = issuedGate(request, reviews, sha, authors, typeof humans === 'function' ? humans() : humans, issued);
  return { ...judged, gate: gate.state === 'pending' ? waiting : gate };
}

/** `judgeFor`'s gate alone. */
export function gateFor(view: BusView, pr: number, sha: string, settings: ReviewSettings, humans: Set<string> | (() => Set<string>), maxAgents = 0): Gate {
  return judgeFor(view, pr, sha, settings, humans, maxAgents).gate;
}

/** The PR's authors, or null when the claim cannot be read (its holder is unknown). */
function readableAuthors(view: BusView, request: ReviewRequest): string[] | null {
  try {
    return authorsOf(view, request);
  } catch (e) {
    if (e instanceof MalformedRecord) return null;
    throw e;
  }
}

/**
 * The gate under `issued`, pure: first exactly as `any` judges it, so whatever blocks or holds
 * there does so here, whoever it is from; then again counting only approvals from humans and
 * from `issued`. It is `success` only when both are.
 */
export function issuedGate(request: ReviewRequest | null, reviews: Review[], sha: string, authors: string[], humans: Set<string>, issued: Set<string>): Gate {
  const asAny = evaluate(request, reviews, sha, authors);
  if (asAny.state !== 'success') return asAny;
  return evaluate(request, reviews, sha, authors, (r) => humans.has(r.reviewer) || issued.has(r.reviewer));
}

/**
 * Who may approve the plan `requester` last posted on `opp`. With `any`: every reviewer-role
 * agent, as before. With `issued`: those of them issued for that plan request, and no one else.
 * This is whose APPROVAL counts. Whose objection counts is never narrowed: see `planVerdictFor`.
 */
export function planApprovers(view: BusView, messages: Message[], opp: string, requester: string, settings: ReviewSettings, reviewers: Set<string>): Set<string> {
  if (settings.mode !== 'issued') return reviewers;
  let target: Target | null;
  try {
    target = planTarget(view, messages, opp, requester);
  } catch (e) {
    // The claim cannot be read, so its holder (an author) might be the reviewer: no issued approval counts.
    if (e instanceof MalformedRecord) return new Set();
    throw e;
  }
  if (!target) return new Set();
  return new Set(issuedFor(view, target, settings, issueIndex(view)).valid.map((i) => i.reviewer).filter((id) => reviewers.has(id)));
}

/** Added to a waiting plan verdict under `issued`: why, and what a human can do. */
export function planWaitNote(settings: ReviewSettings, maxAgents: number): string {
  return `Plans are approved by dispatcher-issued reviewers here (review.reviewers: issued): ${waitingNote(settings, maxAgents)}`;
}

/**
 * The plan check under the repo's reviewer mode. With `any` this is `planVerdict` with every
 * reviewer-role agent, unchanged. With `issued` the plan must pass twice: once exactly as `any`
 * judges it (so an objection from any reviewer, issued or not, blocks as it always did), and once
 * counting only reviewers issued for this plan request. `issued` can therefore never pass a plan
 * that `any` would not: it narrows whose approval counts, never whose objection does.
 */
export function planVerdictFor(
  policy: Policy,
  view: BusView,
  messages: Message[],
  opp: string,
  requester: string,
  humans: Set<string>,
  settings: ReviewSettings,
  reviewers: Set<string>,
  now = Date.now(),
  maxAgents = 0,
): Verdict {
  if (settings.mode !== 'issued') return planVerdict(policy, messages, opp, requester, humans, now, reviewers);
  const v = issuedPlanVerdict(policy, messages, opp, requester, humans, reviewers, planApprovers(view, messages, opp, requester, settings, reviewers), now);
  return !v.ok && policy.checks.plan === 'auto' && /^waiting for another agent/.test(v.reason) ? { ok: false, reason: `${v.reason}. ${planWaitNote(settings, maxAgents)}` } : v;
}

/**
 * The plan check under `issued`, pure: the plan must pass as `any` judges it with every reviewer
 * (`reviewers`), and again counting only those issued for it (`issued`).
 */
export function issuedPlanVerdict(policy: Policy, messages: Message[], opp: string, requester: string, humans: Set<string>, reviewers: Set<string>, issued: Set<string>, now = Date.now()): Verdict {
  const asAny = planVerdict(policy, messages, opp, requester, humans, now, reviewers);
  if (!asAny.ok) return asAny;
  return planVerdict(policy, messages, opp, requester, humans, now, new Set([...issued].filter((id) => reviewers.has(id))));
}

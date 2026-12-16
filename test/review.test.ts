import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import { fetchBus } from '../src/bus/bus.ts';
import type { Agent } from '../src/bus/agents.ts';
import { claim } from '../src/bus/claims.ts';
import { authorsOf, evaluate, listReviews, prHead, readRequest, requestReview, submitReview, unreadableRequestGate, withUnreadable, type Review, type ReviewRequest } from '../src/review/review.ts';
import { makeRemote } from './helpers.ts';

const author: Agent = { id: 'builder-a', role: 'builder' };
const reviewer: Agent = { id: 'reviewer-r', role: 'reviewer' };
const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const req: ReviewRequest = { pr: 1, author: 'builder-a', branch: 'opp/x', at: '2026-01-01T00:00:00Z' };
const rev = (over: Partial<Review>): Review => ({
  pr: 1, sha: SHA, reviewer: 'reviewer-r', verdict: 'approve', blocking: 0, at: '2026-01-02T00:00:00Z', body: 'ok', ...over,
});

test('gate: needs a request and an approval of the exact head from someone else', () => {
  assert.equal(evaluate(null, [rev({})], SHA).state, 'pending');
  assert.equal(evaluate(req, [], SHA).state, 'pending');
  assert.equal(evaluate(req, [rev({})], SHA).state, 'success');
  assert.equal(evaluate(req, [rev({ sha: OLD })], SHA).state, 'pending', 'a new push invalidates old approvals');
  assert.equal(evaluate(req, [rev({ reviewer: 'builder-a' })], SHA).state, 'pending', 'self-approval never counts');
  assert.equal(evaluate(req, [rev({ verdict: 'comment' })], SHA).state, 'pending');
});

test('gate: request-changes blocks until that reviewer approves the same head', () => {
  const changes = rev({ verdict: 'request-changes', blocking: 1, at: '2026-01-02T00:00:00Z' });
  const other = rev({ reviewer: 'reviewer-s', at: '2026-01-03T00:00:00Z' });
  assert.equal(evaluate(req, [changes, other], SHA).state, 'failure', 'one approval does not override another reviewer');
  const fixed = rev({ at: '2026-01-04T00:00:00Z' });
  assert.equal(evaluate(req, [changes, other, fixed], SHA).state, 'success');
});

test('request/submit round trip on the bus, with head read from refs/pull', () => {
  const { origin, clones: [a, r] } = makeRemote(2);
  writeFileSync(join(a!, 'change.txt'), 'x');
  git(a!, ['checkout', '-q', '-b', 'opp/OPP-0001-x']);
  git(a!, ['add', '.']);
  git(a!, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'change']);
  const head = git(a!, ['rev-parse', 'HEAD']);
  git(a!, ['push', '-q', origin, 'HEAD:refs/pull/7/head']); // what GitHub does for PR #7
  assert.equal(prHead(r!, 7), head);

  assert.throws(() => submitReview(r!, reviewer, { pr: 7, sha: head, verdict: 'approve', blocking: 0, body: 'lgtm' }), /no review request/);
  assert.throws(() => requestReview(a!, author, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' }), /isn't claimed/);
  claim(a!, author, 'OPP-0001', 'opp/OPP-0001-x');
  requestReview(a!, author, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' });
  assert.throws(() => submitReview(a!, author, { pr: 7, sha: head, verdict: 'approve', blocking: 0, body: 'mine' }), /own PR/);
  assert.throws(() => submitReview(r!, reviewer, { pr: 7, sha: head, verdict: 'approve', blocking: 2, body: 'x' }), /blocking/);
  submitReview(r!, reviewer, { pr: 7, sha: head, verdict: 'approve', blocking: 0, body: 'Checked acceptance criteria.' });

  const view = fetchBus(a!);
  assert.equal(evaluate(readRequest(view, 7), listReviews(view, 7), head).state, 'success');
});

test('the claim holder counts as an author even if someone else filed the request', () => {
  assert.equal(evaluate(req, [rev({ reviewer: 'builder-z' })], SHA, ['builder-z']).state, 'pending');

  const { clones: [a, r] } = makeRemote(2);
  claim(a!, author, 'OPP-0001', 'opp/OPP-0001-x');
  assert.throws(() => requestReview(r!, reviewer, { pr: 9, branch: 'x', opp: 'OPP-0001' }), /only the claim holder/);
  requestReview(a!, author, { pr: 9, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' });
  const view = fetchBus(r!);
  assert.deepEqual(authorsOf(view, readRequest(view, 9)), ['builder-a']);
});

test('withUnreadable: only a success with unreadable review records turns pending, naming every file', () => {
  const ok = { state: 'success' as const, description: 'Approved by r on abcdef1' };
  assert.equal(withUnreadable(ok, 7, []), ok);
  for (const other of [{ state: 'pending' as const, description: 'Awaiting' }, { state: 'failure' as const, description: 'Changes requested' }]) {
    assert.equal(withUnreadable(other, 7, ['reviews/pr-7/x.json']), other);
  }
  assert.deepEqual(withUnreadable(ok, 7, ['reviews/pr-7/a.json', 'reviews/pr-7/b.json']), {
    state: 'pending',
    description: '2 unreadable review record(s) of PR #7: reviews/pr-7/a.json, reviews/pr-7/b.json; a human must repair or remove them on the bus',
  });
});

test('unreadableRequestGate: pending, naming request.json, in the wording `review status` prints', () => {
  assert.deepEqual(unreadableRequestGate(9), {
    state: 'pending',
    description: 'The review request is unreadable (reviews/pr-9/request.json); a human must repair or remove it on the bus',
  });
});

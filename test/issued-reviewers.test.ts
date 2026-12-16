/**
 * Dispatcher-issued reviewers (OPP-0045, decision 0067). Every launcher here is a stub that only
 * records what it was asked for: no agent session is ever started. The only child process is the
 * Lodestar CLI itself, run against a temp clone to read its output.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../src/git.ts';
import { fetchBus, transact, type BusView } from '../src/bus/bus.ts';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { claim } from '../src/bus/claims.ts';
import { listEvents } from '../src/bus/events.ts';
import { listMessages, post, thread, type Message } from '../src/bus/messages.ts';
import { Settings, currentPolicy, planVerdict, resolve, setLevel } from '../src/autonomy/policy.ts';
import { DEFAULT_DISPATCH, loadDispatchConfig, parseDispatch, type DispatchConfig } from '../src/dispatch/config.ts';
import { dispatchPass, passLine } from '../src/dispatch/dispatch.ts';
import { DryRunLauncher, type LaunchRequest, type Launcher } from '../src/dispatch/launcher.ts';
import { LAUNCH_EVENT, MAX_FAILED_STARTS } from '../src/dispatch/plan.ts';
import { REVIEW_WINDOWS, reviewerPrompt } from '../src/dispatch/reviewers.ts';
import { DEFAULT_REVIEW, HUMAN_EXITS, NO_MAIN_PROBLEM, VERIFIED_HUMAN_EXITS, humanExits, cannotIssue, describeReviewers, loadReviewConfig, parseReviewSettings, reviewSettings, stricter, type ReviewSettings } from '../src/review/config.ts';
import { ISSUED_DIR, gateFor, issuancePath, issuedFor, issuedGate, issuedPlanVerdict, newIssuance, planApprovers, planTarget, planVerdictFor, planWaitNote, prTarget, type Issuance, type Target } from '../src/review/issue.ts';
import { authorsOf, evaluate, listReviews, readRequest, requestReview, submitReview, type Review, type ReviewRequest } from '../src/review/review.ts';
import { humansOf } from '../src/warroom/settings.ts';
import { makeRemote } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

const author: Agent = { id: 'builder-a', role: 'builder' };
const issuer: Agent = { id: 'buddy-d', role: 'buddy' };
const human: Agent = { id: 'human', role: 'human' };
const selfMade: Agent = { id: 'reviewer-self', role: 'reviewer' };
const SHA = 'a'.repeat(40);
const OPP = 'OPP-0001';
const BRANCH = 'opp/OPP-0001-x';
const SECRET = 'PLAN-BODY-THAT-MUST-NOT-TRAVEL';

const on = (maxAgents: number, over: Partial<DispatchConfig> = {}): DispatchConfig => ({ ...DEFAULT_DISPATCH, maxAgents, ...over });
const issued = (issuers: string[] = [issuer.id], maxReviewers = 2): ReviewSettings => ({ mode: 'issued', issuers, maxReviewers, problems: [] });
const any = (issuers: string[] = [issuer.id], maxReviewers = 2): ReviewSettings => ({ mode: 'any', issuers, maxReviewers, problems: [] });

/** Starts nothing: it only records what dispatch asked for. */
class StubLauncher implements Launcher {
  readonly dryRun = false;
  readonly requests: LaunchRequest[] = [];
  constructor(readonly onLaunch: (req: LaunchRequest) => void = () => {}) {}
  async launch(req: LaunchRequest) {
    this.requests.push(req);
    this.onLaunch(req);
    return { sessionRef: `stub:${this.requests.length}` };
  }
}

/** An author holding OPP-0001 at a level where an agent may approve plans; clones for the author, the dispatcher and reviewers. */
function scene() {
  const { clones } = makeRemote(4);
  const [a, d, r, x] = clones as [string, string, string, string];
  claim(a, author, OPP, BRANCH);
  // Only a registered human counts as one (decision 0061).
  hello(d, 'human', human.id);
  setLevel(d, human, { level: 'autopilot' });
  return { a, d, r, x };
}
const askPlan = (a: string, body = `## Plan\n${SECRET}`) => post(a, author, { to: ['reviewer', 'human'], kind: 'decision-request', opp: OPP, body });
const askReview = (a: string, pr = 7) => requestReview(a, author, { pr, branch: BRANCH, opp: OPP });
const pass = (d: string, launcher: Launcher, review: ReviewSettings, config = on(1), by = issuer) => dispatchPass(d, by, launcher, { config, opps: [], review });
const reviewOf = (reqs: LaunchRequest[], key: string) => reqs.find((q) => q.env.LODESTAR_DISPATCH_REVIEW === key);

/** The plan check exactly as `lodestar autonomy check plan` runs it. */
function planCheck(repo: string, settings: ReviewSettings) {
  const view = fetchBus(repo);
  const humans = humansOf(view);
  const messages = thread(view, OPP);
  const reviewers = new Set(view.list('agents').map((p) => view.readJson<{ id: string; role: string }>(p)!).filter((x) => x.role === 'reviewer').map((x) => x.id));
  return planVerdictFor(currentPolicy(repo, view, humans), view, messages, OPP, author.id, humans, settings, reviewers, Date.now(), 1);
}
const gate = (repo: string, settings: ReviewSettings, pr = 7) => {
  const view = fetchBus(repo);
  return gateFor(view, pr, SHA, settings, humansOf(view), 1);
};
/** What a hand-edit of the bus looks like: a record written outside `lodestar dispatch`. */
function writeRecord(repo: string, as: Agent, path: string, content: string) {
  transact(repo, `by hand: ${path}`, identityOf(as), () => [{ path, content }]);
}
const prT = (view: BusView, pr = 7): Target => prTarget(view, readRequest(view, pr)!);
const approve = (repo: string, who: Agent, pr = 7) => submitReview(repo, who, { pr, sha: SHA, verdict: 'approve', blocking: 0, body: 'Checked the acceptance criteria.' });
const decide = (repo: string, who: Agent, replyTo: string, body = 'Approved.') => post(repo, who, { to: [author.id], kind: 'decision', opp: OPP, replyTo, body });

// ── settings ──────────────────────────────────────────────────────────────────────────────────

test('settings: `any` by default, strict keys, and nothing is turned on in this repo', () => {
  assert.deepEqual(parseReviewSettings(null), DEFAULT_REVIEW);
  assert.deepEqual(parseReviewSettings('autonomy:\n  level: guided\n'), DEFAULT_REVIEW);
  assert.equal(DEFAULT_REVIEW.mode, 'any');
  assert.equal(DEFAULT_REVIEW.maxReviewers, 0, 'reviewer launches are their own opt-in, off by default');
  assert.deepEqual(parseReviewSettings('review:\n  reviewers: issued\ndispatch:\n  max_agents: 2\n  issuers: [buddy-d, buddy-d]\n  max_reviewers: 1\n'), { mode: 'issued', issuers: ['buddy-d'], maxReviewers: 1, problems: [] });
  assert.throws(() => parseReviewSettings('review:\n  reviewers: sometimes\n'), /review is invalid/);
  assert.throws(() => parseReviewSettings('review:\n  reviewers: issued\n  issuers: [x]\n'), /review is invalid/, 'unknown keys are refused');
  assert.throws(() => parseReviewSettings('dispatch:\n  issuers: "buddy-d"\n'), /dispatch is invalid/);
  assert.throws(() => parseReviewSettings('dispatch:\n  max_reviewers: -1\n'), /dispatch is invalid/);
  // The dispatch section accepts the two new keys and reads exactly as before.
  assert.deepEqual(parseDispatch({ max_agents: 2, issuers: ['buddy-d'], max_reviewers: 1 }), { maxAgents: 2, maxPerDay: 20, startMinutes: 30 });
  assert.throws(() => parseDispatch({ issuers: ['Not An Id'] }), /dispatch is invalid/);

  // Condition 9: this PR turns nothing on.
  const here = loadReviewConfig(root);
  assert.deepEqual([here.mode, here.issuers, here.maxReviewers], ['any', [], 0]);
  assert.equal(loadDispatchConfig(root).maxAgents, 0);
  assert.doesNotMatch(read('lodestar.yaml'), /^review:/m);
});

test('settings: the stricter of the working tree and main, key by key, and unreadable means issued with nobody', () => {
  const s = (mode: 'any' | 'issued', issuers: string[], maxReviewers: number): ReviewSettings => ({ mode, issuers, maxReviewers, problems: [] });
  assert.deepEqual(stricter(s('any', ['a', 'b'], 3), s('issued', ['b', 'c'], 1)), s('issued', ['b'], 1));
  assert.deepEqual(stricter(s('issued', ['a'], 1), s('any', [], 0)), s('issued', [], 0), 'an issuer main does not list is no issuer');
  assert.deepEqual(stricter(s('any', ['a'], 2), s('any', ['a'], 2)), s('any', ['a'], 2));

  const { clones: [a, b] } = makeRemote(2);
  const commit = (dir: string, yaml: string, push: boolean) => {
    writeFileSync(join(dir, 'lodestar.yaml'), yaml);
    if (!push) return;
    git(dir, ['add', '.']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'settings']);
    git(dir, ['push', '-q', 'origin', 'HEAD:main']);
  };
  assert.deepEqual(reviewSettings(a!), DEFAULT_REVIEW, 'no file anywhere: any, as before');
  commit(b!, 'review:\n  reviewers: issued\ndispatch:\n  max_agents: 1\n  issuers: [buddy-d]\n  max_reviewers: 2\n', true);
  // Condition 3: a branch under judgement cannot read itself as `any`, add an issuer or raise the cap.
  commit(a!, 'review:\n  reviewers: any\ndispatch:\n  max_agents: 1\n  issuers: [buddy-d, builder-a]\n  max_reviewers: 9\n', false);
  assert.deepEqual(reviewSettings(a!), { mode: 'issued', issuers: ['buddy-d'], maxReviewers: 2, problems: [] });
  commit(a!, 'autonomy:\n  level: guided\n', false);
  assert.equal(reviewSettings(a!).mode, 'issued', 'deleting the key on a branch changes nothing');
  assert.deepEqual(reviewSettings(a!).issuers, [], 'and it cannot issue either');

  // Condition 4: a key that does not parse is never read as `any`.
  commit(a!, 'review:\n  reviewers: whoever\n', false);
  const broken = reviewSettings(a!);
  assert.deepEqual([broken.mode, broken.issuers, broken.maxReviewers], ['issued', [], 0]);
  assert.match(broken.problems.join(' '), /this checkout: .*review is invalid/);
  commit(a!, 'review: [not: {closed\n', false);
  assert.equal(reviewSettings(a!).mode, 'issued', 'nor is a file that is not YAML');
});

test('settings: the mode is not an autonomy setting, so no bus override can switch it', () => {
  assert.equal(Settings.safeParse({ level: 'full', review: { reviewers: 'any' } }).success, false);
  assert.equal(Settings.safeParse({ level: 'full', reviewers: 'any' }).success, false);
  const { a, d, x } = scene();
  askReview(a);
  hello(x, 'reviewer', selfMade.id);
  approve(x, selfMade);
  // A human turns the dial all the way up, and someone writes an "override" by hand: still issued.
  setLevel(d, human, { level: 'full' });
  writeRecord(a, author, 'autonomy/29991231T000000000Z-human-ffff.json', JSON.stringify({ level: 'full', review: { reviewers: 'any' }, by: 'human', at: '2999-12-31T00:00:00.000Z' }));
  writeRecord(a, author, 'review/settings.json', JSON.stringify({ reviewers: 'any' }));
  assert.equal(gate(a, issued()).state, 'pending');
});

test('validate and autonomy: an invalid key is an error, the mode is printed, and `issued` with nothing able to issue warns', () => {
  const { clones: [a] } = makeRemote(1);
  const env = { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd: a!, env, encoding: 'utf8' });

  const plain = run('validate');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stderr, '', 'with no `review:` key validate says nothing new');
  assert.match(run('autonomy').stdout, /^reviewers: any \(/m, 'the mode is printed (AC4)');

  writeFileSync(join(a!, 'lodestar.yaml'), 'review:\n  reviewers: whoever\n');
  const bad = run('validate');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /review is invalid/);

  writeFileSync(join(a!, 'lodestar.yaml'), 'review:\n  reviewers: issued\n');
  const stuck = run('validate');
  assert.equal(stuck.status, 0, 'a warning, not an error');
  assert.match(stuck.stderr, /warning: review\.reviewers is issued and no reviewer can be issued: .*max_agents.*dispatch\.issuers.*max_reviewers/);
  const shown = run('autonomy').stdout;
  assert.match(shown, /^reviewers: issued \(/m);
  assert.match(shown, /NEEDS YOU: no reviewer can be issued/);
  assert.match(shown, /a human approves the head/);
  const status = run('status').stdout;
  assert.match(status, /REVIEWERS\nreviewers: issued/);
  assert.match(status, /NEEDS YOU/, 'condition 6: `status` says why and names the human exits');

  // Condition 6, the checks an author runs: each says why it waits and what a human can do.
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: autopilot\nreview:\n  reviewers: issued\n');
  claim(a!, author, OPP, BRANCH);
  askReview(a!);
  askPlan(a!);
  git(a!, ['push', '-q', 'origin', 'HEAD:refs/pull/7/head']);
  const gateOut = run('review', 'status', '--pr', '7');
  assert.equal(gateOut.status, 1);
  assert.match(gateOut.stdout, /^reviewers: issued/m);
  assert.match(gateOut.stdout, /PENDING: Awaiting a dispatcher-issued reviewer .*no reviewer can be issued: .*a human approves the head/);
  const merge = run('autonomy', 'check', 'merge', '--pr', '7');
  assert.equal(merge.status, 1);
  assert.match(merge.stdout, /^WAIT .*no reviewer can be issued: .*a human approves the head/);
  const planOut = run('autonomy', 'check', 'plan', '--opp', OPP);
  assert.equal(planOut.status, 1);
  assert.match(planOut.stdout, /^WAIT .*dispatcher-issued reviewers here .*no reviewer can be issued: .*decision starting "Approved"/);
  // The human exit, through the CLI: a human approves the head and the plan.
  const asHuman = (...args: string[]) => spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd: a!, env: { ...env, LODESTAR_AGENT: 'human', LODESTAR_ROLE: 'human' }, encoding: 'utf8' });
  const head = git(a!, ['rev-parse', 'HEAD']);
  hello(a!, 'human', 'human'); // registered: a bare `human` is no human (decision 0061)
  assert.equal(asHuman('review', 'submit', '--pr', '7', '--sha', head, '--verdict', 'approve', 'Read it myself.').status, 0);
  assert.equal(asHuman('post', '--to', author.id, '--kind', 'decision', '--opp', OPP, 'Approved.').status, 0);
  assert.match(run('review', 'status', '--pr', '7').stdout, /SUCCESS: Approved by human/);
  assert.match(run('autonomy', 'check', 'merge', '--pr', '7').stdout, /^GO /);
  assert.match(run('autonomy', 'check', 'plan', '--opp', OPP).stdout, /^GO .*approved by human/);
});

// ── AC1 and AC2: the dispatcher starts the reviewer and records who issued it ─────────────────

test('AC1+AC2: a review request and a plan request each get a reviewer in one pass, recorded on the bus, with the author doing nothing', async () => {
  const { a, d } = scene();
  const plan = askPlan(a);
  askReview(a);
  const before = fetchBus(d).commit!;

  // Dry run first: it shows both launches and leaves the bus exactly as it was.
  const dry = new DryRunLauncher();
  const rehearsal = await pass(d, dry, any());
  assert.equal(rehearsal.reviewers!.launched.length, 2);
  assert.equal(fetchBus(d).commit, before, 'a dry run writes nothing');
  assert.deepEqual(fetchBus(d).list(ISSUED_DIR), []);

  // Condition 2: the only builder slot is held by the author's claim, and the reviewers still launch.
  const stub = new StubLauncher();
  const r = await pass(d, stub, any(), on(1));
  assert.equal(r.plan.room, 0, 'no room for a builder: the author holds the one slot');
  assert.equal(stub.requests.length, 2);
  assert.ok(stub.requests.every((q) => q.role === 'reviewer' && /^reviewer-[0-9a-f]{4}$/.test(q.agentId) && q.env.LODESTAR_ROLE === 'reviewer'));
  const forPr = reviewOf(stub.requests, 'pr-7')!;
  const forPlan = reviewOf(stub.requests, `plan-${OPP}`)!;
  assert.ok(forPr && forPlan, 'one for the PR, one for the plan');
  assert.notEqual(forPr.agentId, forPlan.agentId, 'one identity, one target');

  const view = fetchBus(d);
  const prRecord = view.readJson<Issuance>(`${ISSUED_DIR}/pr-7/${forPr.agentId}.json`)!;
  assert.deepEqual([prRecord.reviewer, prRecord.by, prRecord.for], [forPr.agentId, issuer.id, { pr: 7, request: readRequest(view, 7)!.at }]);
  const planRecord = view.readJson<Issuance>(`${ISSUED_DIR}/plan-${OPP}/${plan.id}/${forPlan.agentId}.json`)!;
  assert.deepEqual([planRecord.reviewer, planRecord.by, planRecord.for], [forPlan.agentId, issuer.id, { opp: OPP, request: plan.id }]);
  assert.equal(listEvents(view).filter((e) => e.kind === LAUNCH_EVENT).length, 2, 'both count toward the shared daily ceiling');

  // The author did nothing: every bus commit since the requests is the dispatcher's.
  const writers = new Set(git(d, ['log', '--format=%an', `${before}..${view.commit}`]).split('\n'));
  assert.deepEqual([...writers], [`lodestar:${issuer.id}`]);

  // A live issuance: the next pass starts no second reviewer for the same request.
  const again = new StubLauncher();
  const second = await pass(d, again, any());
  assert.equal(again.requests.length, 0);
  assert.match(second.reviewers!.plan.waiting.map((w) => w.reason).join(' '), /already starting on it/);
});

test('project-qualified ids: a claim or request on `project/OPP-NNNN` gets no reviewer and never matches the local item', async () => {
  const { a, d } = scene();
  const QUALIFIED = `other/${OPP}`;
  const stranger: Agent = { id: 'builder-q', role: 'builder' };
  // By hand (the CLI refuses it): a claim, a plan and a review request that name another project's item.
  claim(a, stranger, QUALIFIED, 'opp/q');
  post(a, stranger, { to: ['reviewer', 'human'], kind: 'decision-request', opp: QUALIFIED, body: 'plan' });
  requestReview(a, stranger, { pr: 8, branch: 'opp/q', opp: QUALIFIED });

  const none = new StubLauncher();
  const first = await pass(d, none, any());
  assert.equal(none.requests.length, 0, 'an item of another project is not reviewed from here');
  assert.deepEqual(first.reviewers!.plan.launches, []);
  assert.deepEqual(fetchBus(d).list(ISSUED_DIR), []);

  // The local item with the same number is matched on its own id, exactly.
  const plan = askPlan(a);
  const stub = new StubLauncher();
  await pass(d, stub, any());
  assert.deepEqual(stub.requests.map((q) => q.env.LODESTAR_DISPATCH_REVIEW), [`plan-${OPP}`]);
  const view = fetchBus(d);
  const local = planTarget(view, listMessages(view), OPP, author.id)!;
  assert.deepEqual([local.opp, local.request, local.authors], [OPP, plan.id, [author.id]]);
  const rec = view.readJson<Issuance>(issuancePath(local, stub.requests[0]!.agentId))!;
  assert.deepEqual(rec.for, { opp: OPP, request: plan.id });
  // A record for the local plan never counts for the qualified reference, nor the other way round.
  const foreign: Target = { kind: 'plan', opp: QUALIFIED, request: plan.id, authors: [stranger.id] };
  assert.notEqual(issuancePath(foreign, rec.reviewer), issuancePath(local, rec.reviewer));
  assert.deepEqual(issuedFor(view, foreign, any()).valid, []);
  assert.deepEqual(issuedFor(view, local, any()).valid.map((r) => r.reviewer), [rec.reviewer]);
});

test('reviewer launches keep every dispatch opt-in: off, not listed, capped, and the daily ceiling', async () => {
  const { a, d } = scene();
  askPlan(a);
  askReview(a);
  const before = fetchBus(d).commit;
  const stub = new StubLauncher();

  const off = await pass(d, stub, any(), on(0));
  assert.equal(off.reviewers, undefined, 'max_agents 0: dispatch is off, reviewers included');
  const noCap = await pass(d, stub, any([issuer.id], 0));
  assert.equal(noCap.reviewers, undefined, 'max_reviewers 0, the default: no reviewer step at all');
  const stranger = await pass(d, stub, any(['buddy-other']));
  assert.match(stranger.reviewers!.plan.blocked!, /not listed in dispatch\.issuers/);
  const nobody = await pass(d, stub, issued([]));
  assert.match(nobody.reviewers!.plan.blocked!, /not listed in dispatch\.issuers/, 'an empty list never falls back to "any dispatcher"');
  const byAuthor = await dispatchPass(a, author, stub, { config: on(1), opps: [], review: any([author.id]) });
  assert.match(byAuthor.reviewers!.plan.waiting.map((w) => w.reason).join(' '), /is an author .* cannot issue its reviewer/);
  const ceiling = await pass(d, stub, any(), on(1, { maxPerDay: 0 }));
  assert.match(ceiling.reviewers!.plan.waiting.map((w) => w.reason).join(' '), /daily ceiling/);
  assert.equal(stub.requests.length, 0);
  assert.equal(fetchBus(d).commit, before, 'and none of those passes wrote anything');

  const one = await pass(d, stub, any([issuer.id], 1));
  assert.equal(stub.requests.length, 1, 'max_reviewers 1: one at a time');
  assert.match(one.reviewers!.plan.waiting.map((w) => w.reason).join(' '), /reviewer limit is reached/);
});

test('reviewer prompts carry ids only: no title, no plan text', async () => {
  const { a, d } = scene();
  const plan = askPlan(a);
  askReview(a);
  const stub = new StubLauncher();
  await pass(d, stub, any());
  for (const q of stub.requests) {
    assert.doesNotMatch(JSON.stringify(q), new RegExp(SECRET));
    assert.doesNotMatch(q.prompt, /Example opportunity/, 'not even the item title');
    assert.match(q.prompt, new RegExp(`hello --role reviewer --id ${q.agentId}`));
    assert.equal(q.env.LODESTAR_DISPATCH_PROMPT, q.prompt);
  }
  assert.match(reviewOf(stub.requests, 'pr-7')!.prompt, /Review PR #7 \(OPP-0001\) with the `lodestar-review` skill/);
  assert.match(reviewOf(stub.requests, `plan-${OPP}`)!.prompt, new RegExp(`--kind decision --opp ${OPP} --reply-to ${plan.id}`));
  assert.match(reviewerPrompt({ kind: 'pr', pr: 3, request: 'x', authors: [] }, 'reviewer-0000'), /Review PR #3 with/);
});

// ── AC3 and AC4: what the gate and the plan check count ───────────────────────────────────────

test('AC3: under `issued` a self-declared reviewer leaves the gate pending and the plan waiting; the issued one passes both', async () => {
  const { a, d, r, x } = scene();
  const plan = askPlan(a);
  askReview(a);
  hello(x, 'reviewer', selfMade.id);
  approve(x, selfMade);
  decide(x, selfMade, plan.id);

  const pending = gate(a, issued());
  assert.equal(pending.state, 'pending');
  assert.match(pending.description, /dispatcher-issued reviewer/);
  assert.match(pending.description, /a human approves the head/, 'the human exits are named');
  const waiting = planCheck(a, issued());
  assert.equal(waiting.ok, false);
  assert.match(waiting.reason, /waiting for another agent/);

  // AC4, and "without it, behaviour is unchanged": the same bus under `any` passes, exactly as `evaluate` and `planVerdict` say.
  const view = fetchBus(a);
  const request = readRequest(view, 7);
  assert.deepEqual(gate(a, any()), evaluate(request, listReviews(view, 7), SHA, authorsOf(view, request)));
  assert.deepEqual(gate(a, any()), { state: 'success', description: `Approved by ${selfMade.id} on ${SHA.slice(0, 7)}` });
  assert.deepEqual(planCheck(a, any()), { ok: true, reason: `approved by ${selfMade.id} (plan check is auto)` });
  assert.deepEqual(gate(a, DEFAULT_REVIEW), gate(a, any()), 'and with no dispatcher configured at all');

  // The dispatcher issues reviewers; each registers under the identity it was given and answers.
  const stub = new StubLauncher();
  await pass(d, stub, issued());
  const prReviewer: Agent = { id: reviewOf(stub.requests, 'pr-7')!.agentId, role: 'reviewer' };
  const planReviewer: Agent = { id: reviewOf(stub.requests, `plan-${OPP}`)!.agentId, role: 'reviewer' };
  hello(r, 'reviewer', prReviewer.id);
  approve(r, prReviewer);
  hello(r, 'reviewer', planReviewer.id);
  decide(r, planReviewer, plan.id);

  assert.equal(gate(a, issued()).state, 'success');
  assert.match(gate(a, issued()).description, new RegExp(`Approved by ${prReviewer.id} on`), 'only the issued reviewer is named as the approver');
  assert.deepEqual(planCheck(a, issued()), { ok: true, reason: `approved by ${planReviewer.id} (plan check is auto)` });

  // Abuse: an identity issued for one target counts for nothing else.
  approve(r, planReviewer);
  assert.doesNotMatch(gate(a, issued()).description, new RegExp(planReviewer.id), 'the plan reviewer is not a PR reviewer');
  askReview(a, 8);
  approve(r, prReviewer, 8);
  assert.equal(gate(a, issued(), 8).state, 'pending', 'issued for PR 7, approving PR 8: not counted');
  assert.equal(gate(a, any(), 8).state, 'success', 'which `any` would have passed');

  // With the request answered, the next pass has nothing to do for PR 7 or the plan.
  const later = new StubLauncher();
  await pass(d, later, issued());
  assert.deepEqual(later.requests.map((q) => q.env.LODESTAR_DISPATCH_REVIEW), ['pr-8']);
});

test('`issued` builds on the gate as it stands: unreadable records hold it with their own reason, and the summary line counts reviewers', async () => {
  const { a, d, r } = scene();
  const plan = askPlan(a);
  askReview(a);
  const stub = new StubLauncher();
  const result = await pass(d, stub, issued());
  assert.match(passLine(result), /; reviewers issued 2 \(pr-7, plan-OPP-0001\), failed 0$/, 'targets are ids only');
  const prReviewer: Agent = { id: reviewOf(stub.requests, 'pr-7')!.agentId, role: 'reviewer' };
  const planReviewer: Agent = { id: reviewOf(stub.requests, `plan-${OPP}`)!.agentId, role: 'reviewer' };
  hello(r, 'reviewer', prReviewer.id);
  approve(r, prReviewer);
  hello(r, 'reviewer', planReviewer.id);
  decide(r, planReviewer, plan.id);
  assert.equal(gate(a, issued()).state, 'success');
  assert.equal(planCheck(a, issued()).ok, true);

  // An unreadable review record of the PR might be a request-changes: it holds the gate in both modes, naming the file.
  writeRecord(a, human, 'reviews/pr-7/broken.json', '{ not json');
  const held = gate(a, issued());
  assert.equal(held.state, 'pending');
  assert.match(held.description, /unreadable review record.*reviews\/pr-7\/broken\.json/);
  assert.deepEqual(held, gate(a, any()), 'the same hold and reason as under `any`, not "awaiting an issued reviewer"');

  // An unreadable claim: its holder is an author nobody can name, so no approval counts, issued or not.
  const { a: a2, d: d2, r: r2 } = scene();
  const plan2 = askPlan(a2);
  askReview(a2);
  const stub2 = new StubLauncher();
  await pass(d2, stub2, issued());
  const pr2: Agent = { id: reviewOf(stub2.requests, 'pr-7')!.agentId, role: 'reviewer' };
  const plan2Reviewer: Agent = { id: reviewOf(stub2.requests, `plan-${OPP}`)!.agentId, role: 'reviewer' };
  hello(r2, 'reviewer', pr2.id);
  approve(r2, pr2);
  hello(r2, 'reviewer', plan2Reviewer.id);
  decide(r2, plan2Reviewer, plan2.id);
  writeRecord(a2, human, `claims/${OPP}.json`, '{ not json');
  const unknown = gate(a2, issued());
  assert.equal(unknown.state, 'pending');
  assert.match(unknown.description, /claim on OPP-0001 is unreadable/);
  assert.deepEqual(unknown, gate(a2, any()));
  const view = fetchBus(a2);
  assert.deepEqual([...planApprovers(view, listMessages(view), OPP, author.id, issued(), new Set([plan2Reviewer.id]))], [], 'no issued approval counts for the plan');
  assert.equal(planCheck(a2, issued()).ok, false);
});

test('a human always wins under `issued`: a veto blocks an issued approval, and a human approval is the way out when nothing can issue', async () => {
  const { a, d, r } = scene();
  const plan = askPlan(a);
  askReview(a);
  const stub = new StubLauncher();
  await pass(d, stub, issued());
  const prReviewer: Agent = { id: reviewOf(stub.requests, 'pr-7')!.agentId, role: 'reviewer' };
  const planReviewer: Agent = { id: reviewOf(stub.requests, `plan-${OPP}`)!.agentId, role: 'reviewer' };
  hello(r, 'reviewer', prReviewer.id);
  approve(r, prReviewer);
  hello(r, 'reviewer', planReviewer.id);
  decide(r, planReviewer, plan.id);
  assert.equal(gate(a, issued()).state, 'success');
  assert.equal(planCheck(a, issued()).ok, true);

  // A human "Not yet" and a human request-changes both stop it, issued approval or not.
  decide(d, human, plan.id, 'Not yet: split it in two.');
  assert.deepEqual(planCheck(a, issued()), { ok: false, reason: 'human did not approve: revise the plan and ask again' });
  submitReview(d, human, { pr: 7, sha: SHA, verdict: 'request-changes', blocking: 1, body: 'One thing to fix.' });
  assert.equal(gate(a, issued()).state, 'failure');
  // So does a request-changes from a self-declared reviewer: only approvals are narrowed.
  const { a: a2, x: x2 } = scene();
  askReview(a2);
  hello(x2, 'reviewer', selfMade.id);
  submitReview(x2, selfMade, { pr: 7, sha: SHA, verdict: 'request-changes', blocking: 1, body: 'Broken.' });
  assert.deepEqual(gate(a2, issued()), gate(a2, any()));
  assert.equal(gate(a2, issued()).state, 'failure');

  // Condition 6: no dispatcher, no issuers, max_reviewers 0. The human exits work for a PR and for a plan.
  const { a: a3, d: d3 } = scene();
  const plan3 = askPlan(a3);
  askReview(a3);
  const closed = issued([], 0);
  assert.match(cannotIssue(closed, 0)!, /dispatch is off.*dispatch\.issuers.*max_reviewers/);
  assert.match(gate(a3, closed).description, /no reviewer can be issued/);
  assert.match(planWaitNote(closed, 0), /no reviewer can be issued: .*a human answers the plan with a decision starting "Approved".*back to `any`/);
  assert.match(describeReviewers(closed, 0).join('\n'), /NEEDS YOU/);
  assert.ok(HUMAN_EXITS.includes('review submit') && HUMAN_EXITS.includes('"Approved"') && HUMAN_EXITS.includes('`any`'));
  assert.equal(planCheck(a3, closed).ok, false);
  approve(d3, human);
  decide(d3, human, plan3.id, 'Approved, go ahead.');
  assert.deepEqual(gate(a3, closed), { state: 'success', description: `Approved by human on ${SHA.slice(0, 7)}` });
  assert.deepEqual(planCheck(a3, closed), { ok: true, reason: 'approved by human' });
});

// ── abuse: records an author writes for itself never count ────────────────────────────────────

test('abuse: hand-written issuance records fail every way an author could try', () => {
  const { a, d, x } = scene();
  askReview(a);
  askReview(a, 8);
  const view0 = fetchBus(a);
  const t7 = prT(view0, 7);
  const t8 = prT(view0, 8);
  const at = new Date().toISOString();
  const refusal = (reviewer: string, settings: ReviewSettings, t = t7) => {
    const view = fetchBus(a);
    const got = issuedFor(view, t, settings);
    assert.ok(!got.valid.some((i) => i.reviewer === reviewer), `${reviewer} must not count`);
    return got.refused.find((f) => f.path === issuancePath(t, reviewer))?.reason ?? '';
  };
  const counts = (reviewer: string, settings: ReviewSettings, t = t7) => issuedFor(fetchBus(a), t, settings).valid.some((i) => i.reviewer === reviewer);
  const forge = (t: Target, reviewer: string, by: string, when = at) => {
    const rec = newIssuance(t, reviewer, by, when);
    writeRecord(a, author, rec.path, rec.content);
    return rec;
  };

  // The author issues its own reviewer, even when someone listed the author as an issuer.
  forge(t7, 'reviewer-a001', author.id);
  assert.match(refusal('reviewer-a001', issued([issuer.id, author.id])), /is an author/);
  assert.match(refusal('reviewer-a001', issued()), /not listed in dispatch\.issuers/);
  // An issuer nobody listed, and an empty list.
  forge(t7, 'reviewer-a002', 'buddy-zz');
  assert.match(refusal('reviewer-a002', issued()), /not listed in dispatch\.issuers/);
  forge(t7, 'reviewer-a003', issuer.id);
  assert.match(refusal('reviewer-a003', issued([])), /not listed in dispatch\.issuers/, 'empty list: nothing counts');
  assert.ok(counts('reviewer-a003', issued()), 'the same record under a listed issuer is what a valid one looks like');
  // Issued to itself, and to the author.
  forge(t7, issuer.id, issuer.id);
  assert.match(refusal(issuer.id, issued()), /cannot issue itself/);
  forge(t7, author.id, issuer.id);
  assert.match(refusal(author.id, issued()), /reviewer is an author/);
  // An identity that was already on the bus: registered, or merely heard from.
  hello(x, 'reviewer', selfMade.id);
  forge(t7, selfMade.id, issuer.id, new Date().toISOString());
  assert.match(refusal(selfMade.id, issued()), /was on the bus before it was issued/);
  post(x, { id: 'reviewer-chatty', role: 'reviewer' }, { to: ['all'], kind: 'fyi', body: 'hello' });
  forge(t7, 'reviewer-chatty', issuer.id, new Date().toISOString());
  assert.match(refusal('reviewer-chatty', issued()), /was on the bus before it was issued/);
  // Path and content disagree: PR 7's record copied under PR 8, and a file named for another id.
  const good = newIssuance(t7, 'reviewer-a004', issuer.id, at);
  writeRecord(a, author, good.path.replace('pr-7', 'pr-8'), good.content);
  assert.match(refusal('reviewer-a004', issued(), t8), /not at the path its content names|issued for another request/);
  writeRecord(a, author, issuancePath(t7, 'reviewer-a005'), newIssuance(t7, 'reviewer-a006', issuer.id, at).content);
  assert.match(refusal('reviewer-a005', issued()), /not at the path its content names/);
  // One id, one target: the valid reviewer of PR 7 gets a second record for PR 8.
  forge(t8, 'reviewer-a003', issuer.id, new Date(Date.now() + 1000).toISOString());
  assert.match(refusal('reviewer-a003', issued(), t8), /earlier record: one identity, one target/);
  assert.ok(counts('reviewer-a003', issued()), 'the first still stands');
  // Overwriting a record: the first version was for another issuer; the rewrite names a listed one.
  forge(t7, 'reviewer-a007', 'buddy-zz');
  forge(t7, 'reviewer-a007', issuer.id);
  assert.match(refusal('reviewer-a007', issued()), /changed after it was written/);
  // Unreadable, and unreadable-but-JSON.
  writeRecord(a, author, issuancePath(t7, 'reviewer-a008'), '{ not json');
  assert.match(refusal('reviewer-a008', issued()), /cannot be read/);
  writeRecord(a, author, issuancePath(t7, 'reviewer-a009'), JSON.stringify({ reviewer: 'reviewer-a009', by: issuer.id, for: { pr: 7, opp: OPP, request: t7.request }, at }));
  assert.match(refusal('reviewer-a009', issued()), /cannot be read/);

  // None of it moves the gate: every forged identity approves, and only the one well-formed record counts.
  for (const id of ['reviewer-a001', 'reviewer-a002', 'reviewer-a004', 'reviewer-a005', 'reviewer-a007', 'reviewer-a008', 'reviewer-a009', selfMade.id, 'reviewer-chatty']) {
    approve(d, { id, role: 'reviewer' });
    approve(d, { id, role: 'reviewer' }, 8);
  }
  assert.equal(gate(a, issued()).state, 'pending');
  assert.equal(gate(a, issued(), 8).state, 'pending');
  assert.equal(gate(a, any()).state, 'success', 'all of which `any` counts, as it always has');
  // A review dated before the issuance puts the id on the bus before it was issued (condition 5).
  const late = newIssuance(t7, 'reviewer-a010', issuer.id, new Date(Date.now() + 60_000).toISOString());
  approve(d, { id: 'reviewer-a010', role: 'reviewer' });
  writeRecord(a, author, late.path, late.content);
  assert.match(refusal('reviewer-a010', issued()), /was on the bus before it was issued/);
  assert.equal(gate(a, issued()).state, 'pending');
});

// ── condition 7: live issuance, re-requests, revised plans, failed starts ─────────────────────

test('a re-request after a push and a revised plan are new requests: the old reviewer no longer counts and a new one is issued', async () => {
  const { a, d, r } = scene();
  const plan1 = askPlan(a);
  askReview(a);
  const stub = new StubLauncher();
  await pass(d, stub, issued());
  const pr1: Agent = { id: reviewOf(stub.requests, 'pr-7')!.agentId, role: 'reviewer' };
  const planR1: Agent = { id: reviewOf(stub.requests, `plan-${OPP}`)!.agentId, role: 'reviewer' };
  hello(r, 'reviewer', pr1.id);
  hello(r, 'reviewer', planR1.id);
  approve(r, pr1);
  decide(r, planR1, plan1.id);
  assert.equal(gate(a, issued()).state, 'success');
  assert.equal(planCheck(a, issued()).ok, true);

  // The author pushes, asks again, and posts a revised plan.
  askReview(a);
  const plan2 = askPlan(a, '## Plan, revised');
  approve(r, pr1);
  decide(r, planR1, plan2.id);
  assert.equal(gate(a, issued()).state, 'pending', 'the first reviewer was issued for the first request');
  assert.equal(planCheck(a, issued()).ok, false, 'and the first plan reviewer for the first plan');
  const view = fetchBus(a);
  assert.equal(planTarget(view, listMessages(view), OPP, author.id)!.request, plan2.id);

  const next = new StubLauncher();
  await pass(d, next, issued());
  assert.deepEqual(next.requests.map((q) => q.env.LODESTAR_DISPATCH_REVIEW).sort(), ['plan-OPP-0001', 'pr-7']);
  const pr2: Agent = { id: reviewOf(next.requests, 'pr-7')!.agentId, role: 'reviewer' };
  const planR2: Agent = { id: reviewOf(next.requests, `plan-${OPP}`)!.agentId, role: 'reviewer' };
  assert.ok(pr2.id !== pr1.id && planR2.id !== planR1.id, 'fresh identities');
  hello(r, 'reviewer', pr2.id);
  hello(r, 'reviewer', planR2.id);
  approve(r, pr2);
  decide(r, planR2, plan2.id);
  assert.equal(gate(a, issued()).state, 'success');
  assert.equal(planCheck(a, issued()).ok, true);
});

test('at most 2 failed reviewer starts per request, then one blocker to the human', async () => {
  const { a, d } = scene();
  askReview(a);
  const broken: Launcher = { dryRun: false, launch: async () => Promise.reject(new Error('launch command exited 1')) };
  const blockers = () => listMessages(fetchBus(d)).filter((m) => m.kind === 'blocker');

  const first = await pass(d, broken, issued());
  assert.deepEqual(first.reviewers!.failed.map((f) => f.target), ['pr-7']);
  assert.equal(blockers().length, 0);
  const second = await pass(d, broken, issued());
  assert.equal(second.reviewers!.failed.length, 1, 'tried once more');
  assert.equal(fetchBus(d).list(`${ISSUED_DIR}/pr-7`).length, MAX_FAILED_STARTS);

  const stub = new StubLauncher();
  const third = await pass(d, stub, issued());
  assert.equal(stub.requests.length, 0, 'no third launch');
  assert.match(third.reviewers!.plan.waiting[0]!.reason, /2 reviewers did not answer/);
  await pass(d, stub, issued());
  const sent = blockers();
  assert.equal(sent.length, 1, 'the human is asked once, not on every pass');
  assert.deepEqual(sent[0]!.to, ['human']);
  assert.match(sent[0]!.body, /stopped issuing reviewers for PR #7.*a human review or decision always counts/);

  // A reviewer that never answers inside the start window is a failed start too.
  const { a: a2, d: d2 } = scene();
  askReview(a2);
  const quiet = new StubLauncher();
  const t0 = Date.now();
  const at = (minutes: number) => dispatchPass(d2, issuer, quiet, { config: on(1), opps: [], review: issued(), now: t0 + minutes * 60_000 });
  await at(0);
  await at(10);
  assert.equal(quiet.requests.length, 1, 'inside the 30 minute window the issuance is live');
  await at(31);
  assert.equal(quiet.requests.length, 2, 'the window ran out: one more');
  await at(62);
  await at(93);
  assert.equal(quiet.requests.length, 2, 'and then it stops');

  // A reviewer that registered is working, not failing to start: no second session while it runs the check.
  const { a: a3, d: d3, r: r3 } = scene();
  askReview(a3);
  const busy = new StubLauncher();
  const t1 = Date.now();
  const later = (minutes: number) => dispatchPass(d3, issuer, busy, { config: on(1), opps: [], review: issued(), now: t1 + minutes * 60_000 });
  await later(0);
  hello(r3, 'reviewer', busy.requests[0]!.agentId);
  await later(31);
  const working = await later(62);
  assert.equal(busy.requests.length, 1, 'still the one reviewer after two start windows');
  assert.match(working.reviewers!.plan.waiting[0]!.reason, /already working on it/);
  await later(30 * REVIEW_WINDOWS + 1);
  assert.equal(busy.requests.length, 2, 'silent for the whole review window: then one more');
});

// ── never looser than `any` ───────────────────────────────────────────────────────────────────

test('settings fail closed when main can be neither fetched nor found: the branch never decides its own mode', () => {
  const { clones: [a, b] } = makeRemote(2);
  writeFileSync(join(b!, 'lodestar.yaml'), 'review:\n  reviewers: issued\ndispatch:\n  max_agents: 1\n  issuers: [buddy-d]\n  max_reviewers: 2\n');
  git(b!, ['add', '.']);
  git(b!, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'settings']);
  git(b!, ['push', '-q', 'origin', 'HEAD:main']);
  // The branch under judgement says `any`, lists its own author as an issuer and raises the cap.
  const loose = 'review:\n  reviewers: any\ndispatch:\n  max_agents: 1\n  issuers: [builder-a]\n  max_reviewers: 5\n';
  writeFileSync(join(a!, 'lodestar.yaml'), loose);
  const origin = git(a!, ['remote', 'get-url', 'origin']);

  // The remote cannot be reached and main was never fetched here: no comparison, so closed.
  git(a!, ['remote', 'set-url', 'origin', join(a!, 'no-such-remote.git')]);
  assert.throws(() => git(a!, ['rev-parse', '--verify', '--quiet', 'refs/lodestar/main^{commit}']), 'nothing cached yet');
  const closed = reviewSettings(a!);
  assert.deepEqual([closed.mode, closed.issuers, closed.maxReviewers], ['issued', [], 0], 'not `any`, no issuers, no reviewers');
  assert.deepEqual(closed.problems, [NO_MAIN_PROBLEM]);
  assert.match(NO_MAIN_PROBLEM, /main could not be fetched/, 'the cause is named');
  assert.match(NO_MAIN_PROBLEM, /restore access to the remote.*or a human approves/, 'and the ways out');
  const stuck = cannotIssue(closed, 1)!;
  assert.match(stuck, /main could not be fetched and no earlier copy is cached/);
  const line = describeReviewers(closed, 1).join('\n');
  assert.match(line, /reviewers: issued/);
  assert.match(line, /NEEDS YOU: no reviewer can be issued: .*main could not be fetched/);
  assert.ok(line.includes(HUMAN_EXITS), 'the human exits are printed with it');

  // The gate under those settings does not pass on an agent approval, and says why; a human's approval still passes.
  git(a!, ['remote', 'set-url', 'origin', origin]);
  claim(a!, author, OPP, BRANCH);
  askReview(a!);
  hello(b!, 'reviewer', selfMade.id);
  approve(b!, selfMade);
  assert.equal(gate(a!, DEFAULT_REVIEW).state, 'success', 'what the branch alone would have allowed');
  const held = gate(a!, closed);
  assert.equal(held.state, 'pending');
  assert.match(held.description, /main could not be fetched/);
  assert.ok(held.description.includes(HUMAN_EXITS));
  hello(b!, 'human', human.id);
  approve(b!, human);
  assert.equal(gate(a!, closed).state, 'success', 'a human approval is the way out');

  // Reachable again: main is read (and cached), and the stricter of the two applies.
  assert.deepEqual(reviewSettings(a!), { mode: 'issued', issuers: [], maxReviewers: 2, problems: [] });
  // Unreachable with a cached main: the cached copy is compared with, still never the branch alone.
  git(a!, ['remote', 'set-url', 'origin', join(a!, 'no-such-remote.git')]);
  assert.deepEqual(reviewSettings(a!), { mode: 'issued', issuers: [], maxReviewers: 2, problems: [] });

  // Only a remote that answers "there is no main" leaves the checkout to speak alone.
  const root2 = mkdtempSync(join(tmpdir(), 'lodestar-nomain-'));
  git(root2, ['init', '--quiet', '--bare', '-b', 'main', 'origin.git']);
  git(root2, ['init', '--quiet', '-b', 'main', 'work']);
  const work = join(root2, 'work');
  git(work, ['remote', 'add', 'origin', join(root2, 'origin.git')]);
  writeFileSync(join(work, 'lodestar.yaml'), loose);
  assert.deepEqual(reviewSettings(work), { mode: 'any', issuers: ['builder-a'], maxReviewers: 5, problems: [] });
  // And a checkout with no remote at all could not ask: closed.
  git(work, ['remote', 'remove', 'origin']);
  assert.equal(reviewSettings(work).mode, 'issued');
  assert.deepEqual(reviewSettings(work).problems, [NO_MAIN_PROBLEM]);
});

test('`issued` narrows whose approval counts, never whose objection counts: plan check and gate', async () => {
  const { a, d, r, x } = scene();
  const plan = askPlan(a);
  askReview(a);
  const stub = new StubLauncher();
  await pass(d, stub, issued());
  const prReviewer: Agent = { id: reviewOf(stub.requests, 'pr-7')!.agentId, role: 'reviewer' };
  const planReviewer: Agent = { id: reviewOf(stub.requests, `plan-${OPP}`)!.agentId, role: 'reviewer' };
  hello(r, 'reviewer', prReviewer.id);
  hello(r, 'reviewer', planReviewer.id);
  hello(x, 'reviewer', selfMade.id);
  approve(r, prReviewer);
  decide(r, planReviewer, plan.id);
  assert.equal(planCheck(a, issued()).ok, true);
  assert.equal(gate(a, issued()).state, 'success');

  // Plan: a later "not yet" from a self-declared reviewer blocks under `any`, so it blocks under `issued`, in the same words.
  decide(x, selfMade, plan.id, 'Not yet: this breaks X.');
  const blocked = { ok: false, reason: `${selfMade.id} did not approve: revise the plan and ask again` };
  assert.deepEqual(planCheck(a, any()), blocked);
  assert.deepEqual(planCheck(a, issued()), blocked, 'the objection is not dropped with the approval');
  // Its own later approval lifts its objection in both: the issued reviewer's approval still stands behind the plan.
  decide(x, selfMade, plan.id, 'Approved now.');
  assert.equal(planCheck(a, any()).ok, true);
  assert.deepEqual(planCheck(a, issued()), { ok: true, reason: `approved by ${planReviewer.id} (plan check is auto)` }, 'and the approver named is the issued one');
  // And an objection from the issued reviewer after a self-declared approval blocks both.
  decide(r, planReviewer, plan.id, 'No: hold off.');
  assert.equal(planCheck(a, any()).ok, false);
  assert.equal(planCheck(a, issued()).ok, false);

  // Gate: a self-declared reviewer's request-changes blocks an issued approval, exactly as under `any`.
  submitReview(x, selfMade, { pr: 7, sha: SHA, verdict: 'request-changes', blocking: 1, body: 'This breaks X.' });
  assert.equal(gate(a, any()).state, 'failure');
  assert.deepEqual(gate(a, issued()), gate(a, any()), 'same state, same words');
  assert.match(gate(a, issued()).description, new RegExp(`Changes requested by ${selfMade.id}`));
  // Lifting it with its own approval leaves the issued approval standing.
  approve(x, selfMade);
  assert.equal(gate(a, issued()).state, 'success');
  assert.equal(gate(a, any()).state, 'success');
});

test('property: over generated histories, whatever passes under `issued` passes under `any`, never the other way round', () => {
  // A small seeded generator: the same histories on every run.
  let seed = 0x0045;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const subset = <T>(xs: readonly T[]): T[] => xs.filter(() => rnd() < 0.5);
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
  const actors = ['builder-a', 'builder-b', 'human', 'reviewer-i1', 'reviewer-i2', 'reviewer-s1', 'reviewer-s2'] as const;
  const roleReviewers = actors.filter((id) => id.startsWith('reviewer-'));

  // The review gate.
  const seenGate = { both: 0, anyOnly: 0, neither: 0, failure: 0 };
  for (let n = 0; n < 4000; n++) {
    const request: ReviewRequest | null = rnd() < 0.05 ? null : { pr: 7, author: 'builder-a', branch: BRANCH, opp: OPP, at: at(0) };
    const authors = rnd() < 0.2 ? ['builder-a', 'builder-b'] : ['builder-a'];
    const reviews: Review[] = Array.from({ length: Math.floor(rnd() * 7) }, (_, i) => ({
      pr: 7,
      sha: rnd() < 0.8 ? SHA : 'b'.repeat(40),
      reviewer: pick(actors),
      verdict: pick(['approve', 'approve', 'request-changes', 'comment'] as const),
      blocking: 0,
      at: at(i + 1),
      body: 'x',
    }));
    const humans = new Set(rnd() < 0.9 ? ['human'] : []);
    // Any identity may hold an issuance here, even an author: the rule must hold whatever the records say.
    const issuedIds = new Set<string>(subset(actors));
    const asAny = evaluate(request, reviews, SHA, authors);
    const asIssued = issuedGate(request, reviews, SHA, authors, humans, issuedIds);
    const where = `gate case ${n}: ${JSON.stringify({ request: !!request, authors, reviews: reviews.map((r) => [r.reviewer, r.verdict, r.sha[0]]), humans: [...humans], issued: [...issuedIds] })}`;
    if (asIssued.state === 'success') assert.equal(asAny.state, 'success', where);
    if (asAny.state !== 'success') assert.deepEqual(asIssued, asAny, `${where}: what blocks or holds under any does so under issued, in the same words`);
    if (asAny.state === 'failure') seenGate.failure++;
    else if (asIssued.state === 'success') seenGate.both++;
    else if (asAny.state === 'success') seenGate.anyOnly++;
    else seenGate.neither++;
  }
  for (const [k, v] of Object.entries(seenGate)) assert.ok(v > 50, `the gate histories cover "${k}" (${v})`);

  // The plan check, at every mode a level can give it.
  const seenPlan = { both: 0, anyOnly: 0, neither: 0 };
  const bodies = ['Approved.', 'approved with notes', 'Not yet: this breaks X.', 'No.', 'Hold off', ' Approved'];
  for (let n = 0; n < 4000; n++) {
    const mode = pick(['auto', 'auto', 'auto', 'hold', 'human'] as const);
    const policy = resolve({ level: 'guided', checks: { plan: mode } }, 'default');
    const messages: Message[] = [];
    const asks: string[] = [];
    const steps = 1 + Math.floor(rnd() * 7);
    for (let i = 0; i < steps; i++) {
      if (rnd() < (i === 0 ? 0.9 : 0.15)) {
        const id = `ask-${i}`;
        asks.push(id);
        messages.push({ id, from: rnd() < 0.9 ? 'builder-a' : 'builder-b', to: ['reviewer', 'human'], kind: 'decision-request', opp: OPP, at: at(i), body: 'plan' });
      } else {
        const tie = rnd();
        messages.push({
          id: `d-${i}`,
          from: pick(actors),
          to: ['builder-a'],
          kind: 'decision',
          ...(tie < 0.7 ? { opp: OPP } : tie < 0.8 ? { opp: 'OPP-0002' } : {}),
          ...(asks.length && rnd() < 0.6 ? { replyTo: pick(asks) } : {}),
          at: at(i),
          body: pick(bodies),
        });
      }
    }
    const humans = new Set(rnd() < 0.9 ? ['human'] : []);
    const reviewers = new Set<string>(rnd() < 0.9 ? roleReviewers : subset(actors));
    const issuedIds = new Set<string>(subset(actors));
    const now = Date.parse(at(pick([2, 60, 600, 6000])));
    const asAny = planVerdict(policy, messages, OPP, 'builder-a', humans, now, reviewers);
    const asIssued = issuedPlanVerdict(policy, messages, OPP, 'builder-a', humans, reviewers, issuedIds, now);
    const where = `plan case ${n} (${mode}): ${JSON.stringify({ messages: messages.map((m) => [m.id, m.from, m.kind, m.opp, m.replyTo, m.body]), humans: [...humans], reviewers: [...reviewers], issued: [...issuedIds] })}`;
    if (asIssued.ok) assert.equal(asAny.ok, true, where);
    if (!asAny.ok) assert.deepEqual(asIssued, asAny, `${where}: a plan any refuses is refused under issued, in the same words`);
    if (mode !== 'auto') assert.deepEqual(asIssued, asAny, `${where}: outside auto the mode changes nothing`);
    if (asIssued.ok) seenPlan.both++;
    else if (asAny.ok) seenPlan.anyOnly++;
    else seenPlan.neither++;
  }
  for (const [k, v] of Object.entries(seenPlan)) assert.ok(v > 50, `the plan histories cover "${k}" (${v})`);
});

// ── docs: honest, and they say which mode a repo is in ────────────────────────────────────────

// ── verified mode × `issued` (decision 0049 with 0067) ─────────────────────────────────────────

/** A clone whose main has verified mode on, `issued` reviewers with nothing able to issue, at level full. */
function verifiedIssuedRepo() {
  const { origin, clones } = makeRemote(2);
  const [a, d] = clones as [string, string];
  writeFileSync(join(a, 'lodestar.yaml'), 'autonomy:\n  level: full\nreview:\n  reviewers: issued\nhumans:\n  github: [octocat]\n  verified: true\n');
  git(a, ['add', 'lodestar.yaml']);
  git(a, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'verified and issued']);
  git(a, ['push', '--quiet', 'origin', 'HEAD:main']);
  return { origin, a, d };
}

/** A fetch stub for GitHub: fixed answers by path, 404 for anything else. */
function githubStub(routes: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-ghstub-'));
  const file = join(dir, 'github.mjs');
  writeFileSync(
    file,
    `const routes = ${JSON.stringify(routes)};\n` +
      `globalThis.fetch = async (u) => { const p = new URL(String(u)); const key = (p.pathname + p.search).replace(/[?&]per_page=100&page=\\d+$/, ''); ` +
      `return key in routes ? new Response(JSON.stringify(routes[key]), { status: 200 }) : new Response('not found', { status: 404 }); };\n`,
  );
  return file;
}

test('verified × issued: `review status` and `autonomy check merge` agree; a bus "human" passes neither, a listed login\'s GitHub approval passes both', () => {
  const { a } = verifiedIssuedRepo();
  claim(a, author, OPP, BRANCH);
  askReview(a);
  git(a, ['push', '-q', 'origin', 'HEAD:refs/pull/7/head']);
  const head = git(a, ['rev-parse', 'HEAD']);
  const yaml = readFileSync(join(a, 'lodestar.yaml'), 'utf8');
  const b64 = { encoding: 'base64', content: Buffer.from(yaml).toString('base64') };
  // lodestar.yaml on main is proven (decision 0071): its newest commit is the squash merge of PR #40, which octocat approved.
  git(a, ['fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  const onMain = git(a, ['log', '-1', '--format=%H', 'refs/remotes/origin/main', '--', 'lodestar.yaml']);
  const prHead = '4'.repeat(40);
  const routes = (reviews: unknown[]) => ({
    [`/repos/o/r/commits?path=lodestar.yaml&sha=main&per_page=1`]: [{ sha: onMain }],
    [`/repos/o/r/commits/${onMain}/pulls`]: [{ number: 40, merged_at: '2026-12-01T00:00:00Z', merge_commit_sha: onMain, head: { sha: prHead } }],
    '/repos/o/r/pulls/40/reviews': [{ id: 40, user: { login: 'octocat' }, state: 'APPROVED', commit_id: prHead, submitted_at: '2026-12-01T00:00:00Z' }],
    '/repos/o/r/issues/40/comments': [],
    '/repos/o/r/issues/40/events': [],
    [`/repos/o/r/compare/main...${prHead}`]: { merge_base_commit: { sha: 'base40' } },
    '/user': { login: 'lodestar-bot' },
    '/repos/o/r/pulls/7/reviews': reviews,
    '/repos/o/r/issues/7/comments': [],
    // No dismissed review and no deleted comment (decision 0049's veto reads, since OPP-0132).
    '/repos/o/r/issues/7/events': [],
    '/graphql': { data: { repository: { issueOrPullRequest: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } },
    [`/repos/o/r/compare/main...${head}`]: { merge_base_commit: { sha: 'base1' } },
    '/repos/o/r/contents/lodestar.yaml?ref=base1': b64,
    [`/repos/o/r/contents/lodestar.yaml?ref=${head}`]: b64,
  });
  const env = { ...process.env, LODESTAR_AGENT: author.id, LODESTAR_ROLE: 'builder', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  const run = (stub: string, as: Record<string, string>, ...args: string[]) =>
    spawnSync(process.execPath, ['--import', tsx, '--import', stub, cli, ...args], { cwd: a, env: { ...env, ...as }, encoding: 'utf8' });

  // A bus identity registered as human approves the head: in verified mode it is an agent, and not an issued one.
  const none = githubStub(routes([]));
  hello(a, 'human', 'austin');
  assert.equal(run(none, { LODESTAR_AGENT: 'austin', LODESTAR_ROLE: 'human' }, 'review', 'submit', '--pr', '7', '--sha', head, '--verdict', 'approve', 'Looks fine.').status, 0);
  const status = run(none, {}, 'review', 'status', '--pr', '7');
  assert.equal(status.status, 1, status.stdout + status.stderr);
  assert.match(status.stdout, /^PENDING: Awaiting a dispatcher-issued reviewer/m);
  assert.match(status.stdout, /only from a listed GitHub login/, 'the exits named are the ones verified mode honours');
  assert.doesNotMatch(status.stdout, /review submit/, 'and not the bus route verified mode ignores');
  const merge = run(none, {}, 'autonomy', 'check', 'merge', '--pr', '7');
  assert.equal(merge.status, 1);
  assert.match(merge.stdout, /^WAIT .*Awaiting a dispatcher-issued reviewer.*only from a listed GitHub login/);

  // A listed login approves the head on GitHub: the human's way out, and both computations say so.
  const approved = githubStub(routes([{ user: { login: 'octocat' }, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-16T10:00:00Z' }]));
  const passed = run(approved, {}, 'review', 'status', '--pr', '7');
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /^SUCCESS: Approved on GitHub by github:octocat on /m);
  assert.match(run(approved, {}, 'autonomy', 'check', 'merge', '--pr', '7').stdout, /^GO \(merge: auto, level full\)/);

  // An approval of another commit, an unlisted login, or shared credentials count for nothing.
  const elsewhere = githubStub(routes([
    { user: { login: 'octocat' }, state: 'APPROVED', commit_id: 'b'.repeat(40), submitted_at: '2026-12-16T10:00:00Z' },
    { user: { login: 'stranger' }, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-16T10:00:00Z' },
  ]));
  assert.equal(run(elsewhere, {}, 'review', 'status', '--pr', '7').status, 1);
  assert.equal(run(elsewhere, {}, 'autonomy', 'check', 'merge', '--pr', '7').status, 1);
  const shared = githubStub({ ...routes([{ user: { login: 'octocat' }, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-16T10:00:00Z' }]), '/user': { login: 'octocat' } });
  assert.equal(run(shared, {}, 'review', 'status', '--pr', '7').status, 1, 'a token of a listed login proves nothing');
  // A listed login's newest verdict objects: no approval at the gate, and the merge waits.
  const vetoed = githubStub(routes([
    { user: { login: 'octocat' }, state: 'APPROVED', commit_id: head, submitted_at: '2026-12-16T10:00:00Z' },
    { user: { login: 'octocat' }, state: 'CHANGES_REQUESTED', commit_id: head, submitted_at: '2026-12-16T11:00:00Z' },
  ]));
  assert.equal(run(vetoed, {}, 'review', 'status', '--pr', '7').status, 1);
  assert.equal(run(vetoed, {}, 'autonomy', 'check', 'merge', '--pr', '7').status, 1);
});

test('verified × issued: the human exits text names the GitHub route; a bus "human" answer does not stop a reviewer being issued', async () => {
  const verifiedSettings: ReviewSettings = { ...issued([], 0), verified: true };
  assert.equal(humanExits(issued()), HUMAN_EXITS);
  assert.equal(humanExits(verifiedSettings), VERIFIED_HUMAN_EXITS);
  for (const needle of ['listed GitHub login', 'merge #N <head sha>: Approved', 'plan OPP-XXXX: Approved', '`any`']) assert.ok(VERIFIED_HUMAN_EXITS.includes(needle), needle);
  assert.ok(describeReviewers(verifiedSettings, 0).join('\n').includes(VERIFIED_HUMAN_EXITS));
  assert.ok(!describeReviewers(verifiedSettings, 0).join('\n').includes(HUMAN_EXITS));

  const { a, d } = verifiedIssuedRepo();
  hello(d, 'human', human.id);
  setLevel(d, human, { level: 'autopilot' });
  claim(a, author, OPP, BRANCH);
  askReview(a);
  // A self-registered bus "human" approves: under verified mode that settles nothing, so a reviewer is still issued.
  hello(d, 'human', 'austin');
  approve(d, { id: 'austin', role: 'human' });
  const stub = new StubLauncher();
  await pass(d, stub, issued());
  assert.ok(reviewOf(stub.requests, 'pr-7'), 'the request stays open for an issued reviewer');
});

test('docs: the mode, the three settings, the human exits and the limits of bus identity are written down', () => {
  const dispatch = read('docs/dispatch.md');
  for (const needle of ['review.reviewers', '`issued`', '`any`', 'dispatch.issuers', 'max_reviewers', 'issued/pr-<n>/<reviewer-id>.json', 'live issuance', 'npx lodestar autonomy']) {
    assert.ok(dispatch.includes(needle), `docs/dispatch.md mentions ${needle}`);
  }
  const decision = read('docs/decisions/0067-issued-reviewers.md');
  for (const doc of [dispatch, decision]) {
    assert.match(doc, /declared, not authenticated/);
    assert.match(doc, /push access/);
    assert.match(doc, /not (a |an )?(authentication|proof of independence)/i);
    assert.match(doc, /enforced by the CLI/i);
  }
  assert.match(read('docs/autonomy.md'), /review\.reviewers/);
  assert.match(read('docs/autonomy.md'), /quotes the human's decision/);
  assert.match(read('docs/collaboration.md'), /issued\/pr-<n>/);
  assert.match(read('.github/workflows/review-gate.yml'), /review\.reviewers/);
});

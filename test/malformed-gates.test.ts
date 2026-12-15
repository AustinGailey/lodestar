/**
 * Skipping a malformed bus record must never make a check answer more permissively than refusing
 * would: it never changes who counts as a human or which automation level applies, and never opens
 * a gate. The fixtures are the ones the review of OPP-0025 found open.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../src/git.ts';
import { BusConflict, fetchBus, transact, type Change } from '../src/bus/bus.ts';
import { humansOf, identityOf, type Agent } from '../src/bus/agents.ts';
import { claim } from '../src/bus/claims.ts';
import { post, thread } from '../src/bus/messages.ts';
import { recordSpend, setCap, spendStatus } from '../src/bus/spend.ts';
import { currentPolicy, planVerdict, setLevel } from '../src/autonomy/policy.ts';
import { currentHeading, setHeading } from '../src/matrix/heading.ts';
import { isHumanActor } from '../src/publish/rules.ts';
import { humansOf as panelHumansOf } from '../src/warroom/settings.ts';
import { gateOf, requestReview, submitReview } from '../src/review/review.ts';
import { makeRemote } from './helpers.ts';

const alice: Agent = { id: 'builder-a', role: 'builder' };
const rita: Agent = { id: 'reviewer-r', role: 'reviewer' };
const hank: Agent = { id: 'hank', role: 'human' };
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');

function plant(repo: string, files: Record<string, string>): void {
  transact(repo, 'hand edit', identityOf(alice), () => Object.entries(files).map(([path, content]): Change => ({ path, content })));
}
const run = (cwd: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: '', ...env } });
const AS_ALICE = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };

const presence = (a: Agent) => ({ id: a.id, role: a.role, startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', readCursor: null });
const register = (repo: string, ...agents: Agent[]) => plant(repo, Object.fromEntries(agents.map((a) => [`agents/${a.id}.json`, JSON.stringify(presence(a))])));
/** The two ways a presence record breaks: a field is lost (it still parses), or the file is cut short. */
const wrongShape = (a: Agent) => JSON.stringify({ id: a.id, role: a.role, startedAt: '2026-01-01T00:00:00Z', readCursor: null });
const truncated = (a: Agent) => JSON.stringify(presence(a)).slice(0, 12);

/** A clone with PR #7 open on OPP-0001, claimed and requested by alice, approved on its head by rita. */
function approvedPr(): { repo: string; head: string } {
  const { origin, clones: [a] } = makeRemote(1);
  writeFileSync(join(a!, 'change.txt'), 'x');
  git(a!, ['add', '.']);
  git(a!, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'change']);
  const head = git(a!, ['rev-parse', 'HEAD']);
  git(a!, ['push', '-q', origin, 'HEAD:refs/pull/7/head']);
  claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x');
  requestReview(a!, alice, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' });
  submitReview(a!, rita, { pr: 7, sha: head, verdict: 'approve', blocking: 0, body: 'fine' });
  return { repo: a!, head };
}

test('review gate: a skipped verdict that parses is judged by its content, not its file name', () => {
  const { repo, head } = approvedPr();
  assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
  assert.match(run(repo, AS_ALICE, 'autonomy', 'check', 'merge', '--pr', '7').stdout, /^GO /);

  // A request-changes on the head, in a file named for another commit, that fails the shape check.
  const misnamed = 'reviews/pr-7/20270101T000000000Z-reviewer-s-bbbbbbbbbbbb.json';
  const verdict = { pr: 7, sha: head, reviewer: 'reviewer-s', verdict: 'request-changes', blocking: 1, body: 'x', at: '2027-01-01T00:00:00Z' };
  const { reviewer: _r, ...noReviewer } = verdict;
  const { at: _a, ...noAt } = verdict;
  for (const [what, record] of Object.entries({ 'no reviewer': noReviewer, 'no at': noAt, 'at is a number': { ...verdict, at: 5 }, 'no sha at all': { verdict: 'request-changes' }, 'not an object': null })) {
    plant(repo, { [misnamed]: JSON.stringify(record) });
    const judged = gateOf(fetchBus(repo), 7, head);
    assert.equal(judged.gate.state, 'pending', what);
    assert.ok(judged.gate.description.includes(misnamed), what);
    const status = run(repo, AS_ALICE, 'review', 'status', '--pr', '7');
    assert.equal(status.status, 1, `${what}: ${status.stdout}`);
    assert.match(status.stdout, /PENDING: 1 unreadable review record/, what);
    const merge = run(repo, AS_ALICE, 'autonomy', 'check', 'merge', '--pr', '7');
    assert.equal(merge.status, 1, what);
    assert.match(merge.stdout, /^WAIT /, what);
  }

  // The content decides the other way too: a file named for the head whose record is about another commit is outdated.
  plant(repo, { [misnamed]: JSON.stringify({ ...noReviewer, sha: 'c'.repeat(40) }) });
  assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
  const onHeadName = `reviews/pr-7/20270102T000000000Z-reviewer-s-${head.slice(0, 12)}.json`;
  plant(repo, { [onHeadName]: JSON.stringify({ ...noReviewer, sha: 'c'.repeat(40) }) });
  assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
  // Only a file that does not parse falls back to its name.
  plant(repo, { [onHeadName]: '{ "verdict": "request-changes"' });
  assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'pending');
});

test('review request: an unreadable request.json is not written over, so its author cannot change', () => {
  const { repo, head } = approvedPr();
  const bob: Agent = { id: 'builder-b', role: 'builder' };
  for (const broken of ['{ "pr": 7', JSON.stringify({ pr: 7, branch: 'opp/OPP-0001-x', at: '2026-01-01T00:00:00Z' })]) {
    plant(repo, { 'reviews/pr-7/request.json': broken, 'claims/OPP-0001.json': JSON.stringify({ ...fetchBus(repo).readJson<object>('claims/OPP-0001.json'), agent: 'builder-b' }) });
    // bob now holds the claim: with the author unreadable he could have taken the request over.
    for (const who of [bob, alice]) {
      assert.throws(() => requestReview(repo, who, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' }), (e: unknown) => e instanceof BusConflict && /unreadable.*a human must repair or remove/.test(e.message));
    }
    assert.equal(fetchBus(repo).read('reviews/pr-7/request.json'), broken);
    const gate = gateOf(fetchBus(repo), 7, head).gate;
    assert.equal(gate.state, 'pending');
    assert.doesNotMatch(gate.description, /re-run/);
  }
});

test('humans: a skipped presence record that still shows id and role keeps them; one that does not refuses', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, hank);
  assert.deepEqual([...humansOf(fetchBus(a!))].sort(), ['hank', 'human']);

  plant(a!, { 'agents/hank.json': wrongShape(hank) });
  assert.deepEqual([...humansOf(fetchBus(a!))].sort(), ['hank', 'human'], 'still a human');
  assert.deepEqual([...panelHumansOf(fetchBus(a!))].sort(), ['hank', 'human'], 'the Observatory and dispatch use the same rule');

  for (const broken of [truncated(hank), 'null', '[]', JSON.stringify({ id: 'hank' }), JSON.stringify({ id: 'hank', role: 'admin' }), JSON.stringify({ role: 'human' })]) {
    plant(a!, { 'agents/hank.json': broken });
    for (const read of [humansOf, panelHumansOf]) {
      assert.throws(() => read(fetchBus(a!)), (e: unknown) => e instanceof BusConflict && e.message.includes('agents/hank.json') && /cannot tell who is a human/.test(e.message), broken);
    }
  }
  assert.deepEqual([...humansOf(null)], ['human'], 'no bus: unchanged');
});

test('automation level: a skipped human presence record never lowers the level that human set', () => {
  const { repo } = approvedPr();
  register(repo, alice, rita, hank);
  setLevel(repo, hank, { level: 'manual' });
  const merge = () => run(repo, AS_ALICE, 'autonomy', 'check', 'merge', '--pr', '7');
  assert.match(merge().stdout, /^WAIT \(merge: human, level manual\)/);

  plant(repo, { 'agents/hank.json': wrongShape(hank) });
  assert.equal(currentPolicy(repo, fetchBus(repo), humansOf(fetchBus(repo))).level, 'manual');
  let r = merge();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^WAIT \(merge: human, level manual\)/);
  assert.match(run(repo, AS_ALICE, 'autonomy').stdout, /automation level: manual \(set by hank/);

  plant(repo, { 'agents/hank.json': truncated(hank) });
  for (const args of [['autonomy', 'check', 'merge', '--pr', '7'], ['autonomy'], ['autonomy', 'check', 'work'], ['next'], ['claim', 'OPP-0001'], ['spend'], ['heading']]) {
    r = run(repo, AS_ALICE, ...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /GO |guided/, args.join(' '));
    assert.match(r.stderr, /error: cannot tell who is a human: .*agents\/hank\.json/, args.join(' '));
  }
  // What does not depend on who is human still answers: the review gate, and the lists.
  assert.equal(run(repo, AS_ALICE, 'review', 'status', '--pr', '7').status, 0);
  assert.equal(run(repo, AS_ALICE, 'status').status, 0);
});

test('the bare id "human" stays out of the humans when a skipped record sits under agents/human.json', () => {
  const { repo, head } = approvedPr();
  const imposter: Agent = { id: 'human', role: 'builder' };
  register(repo, alice, rita, imposter);
  writeFileSync(join(repo, 'lodestar.yaml'), 'autonomy:\n  level: manual\n');
  submitReview(repo, imposter, { pr: 7, sha: head, verdict: 'approve', blocking: 0, body: 'me too' });
  const merge = () => run(repo, AS_ALICE, 'autonomy', 'check', 'merge', '--pr', '7');
  assert.match(merge().stdout, /^WAIT .*waiting for a human to approve the merge/);

  plant(repo, { 'agents/human.json': wrongShape(imposter) });
  assert.deepEqual([...humansOf(fetchBus(repo))], []);
  let r = merge();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^WAIT .*waiting for a human to approve the merge/);

  plant(repo, { 'agents/human.json': truncated(imposter) });
  assert.throws(() => humansOf(fetchBus(repo)), /agents\/human\.json/);
  r = merge();
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout, /GO /);
  assert.match(r.stderr, /agents\/human\.json/);
});

test('spend cap, heading, plan approval and publish: a skipped human record changes none of them', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, rita, hank);
  setCap(a!, hank, { weekly_cap: 10, unit: 'usd' });
  recordSpend(a!, alice, { amount: 25, unit: 'usd' });
  setHeading(a!, hank, { pillars: ['security-stability'] });
  setLevel(a!, hank, { level: 'assisted', checks: { plan: 'hold' }, hold_hours: 1 });
  const ask = post(a!, alice, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
  post(a!, hank, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.id, body: 'Not yet: split it first' });
  const later = Date.now() + 48 * 3600_000; // long past the hold window

  const answers = () => {
    const view = fetchBus(a!);
    const humans = humansOf(view);
    const policy = currentPolicy(a!, view, humans);
    return {
      paused: spendStatus(a!, view, humans).paused,
      heading: currentHeading(a!, view, humans).heading,
      plan: planVerdict(policy, thread(view, 'OPP-0001'), 'OPP-0001', 'builder-a', humans, later).ok,
      publish: isHumanActor(hank, humans),
    };
  };
  const expected = { paused: true, heading: { pillars: ['security-stability'] }, plan: false, publish: true };
  assert.deepEqual(answers(), expected);

  plant(a!, { 'agents/hank.json': wrongShape(hank) });
  assert.deepEqual(answers(), expected, 'a record that still shows the role changes nothing');
  let next = run(a!, AS_ALICE, 'next');
  assert.match(next.stdout, /PAUSED/);
  let plan = run(a!, AS_ALICE, 'autonomy', 'check', 'plan', '--opp', 'OPP-0001');
  assert.match(plan.stdout, /^WAIT .*hank did not approve/);

  // Without hank the cap, the heading and his "Not yet" would all be ignored (no pause, any item, a
  // plan that passes on its hold window): nothing is answered instead.
  plant(a!, { 'agents/hank.json': truncated(hank) });
  assert.throws(answers, /cannot tell who is a human: .*agents\/hank\.json/);
  for (const args of [['next'], ['spend'], ['heading'], ['autonomy', 'check', 'plan', '--opp', 'OPP-0001'], ['autonomy', 'check', 'select']]) {
    const r = run(a!, AS_ALICE, ...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /GO /, args.join(' '));
    assert.match(r.stderr, /agents\/hank\.json/, args.join(' '));
  }
  next = run(a!, AS_ALICE, 'next');
  plan = run(a!, AS_ALICE, 'autonomy', 'check', 'plan', '--opp', 'OPP-0001');
  assert.equal(next.stdout, '');
  assert.equal(plan.stdout, '');
});

test('plan check: a skipped message never lets a plan pass', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, rita, hank);
  const ask = post(a!, alice, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
  post(a!, hank, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.id, body: 'Approved' });
  const check = () => run(a!, AS_ALICE, 'autonomy', 'check', 'plan', '--opp', 'OPP-0001');
  assert.match(check().stdout, /^GO .*approved by hank/);

  // It might be hank's later "Not yet", or a newer plan nobody approved.
  const junk = 'messages/20990101T000000000Z-hank-0001.md';
  plant(a!, { [junk]: '---\nfrom: hank\nkind: decision\nopp: OPP-0001\n---\n\nNot yet\n' });
  const r = check();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^WAIT .*unreadable message/);
  assert.ok(r.stdout.includes(junk));
});

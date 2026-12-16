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
import { humansOf, identityOf, reviewersOf, type Agent } from '../src/bus/agents.ts';
import { claim, claimsHeld, isStale, UNREADABLE_HOLDER } from '../src/bus/claims.ts';
import { post, thread } from '../src/bus/messages.ts';
import { recordSpend, setCap, spendStatus } from '../src/bus/spend.ts';
import { currentPolicy, planVerdict, setLevel } from '../src/autonomy/policy.ts';
import { currentHeading, setHeading } from '../src/matrix/heading.ts';
import { isHumanActor } from '../src/publish/rules.ts';
import { humansOf as panelHumansOf } from '../src/warroom/settings.ts';
import { gateOf, requestReview, submitReview } from '../src/review/review.ts';
import { listMessages } from '../src/bus/messages.ts';
import { closeIncident, fixItem, openIncident, type Incident } from '../src/bus/incidents.ts';
import { reap } from '../src/bus/reaper.ts';
import { resolve } from '../src/autonomy/policy.ts';
import { buildReport } from '../src/report/report.ts';
import type { WarInput } from '../src/warroom/types.ts';
import { readLive } from '../src/warroom/sources.ts';
import { buildSnapshot } from '../src/warroom/model.ts';
import { OPP_YAML, makeRemote } from './helpers.ts';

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

test('review gate: any skipped review record of the PR keeps it from success, whatever the record or its name says', () => {
  const { repo, head } = approvedPr();
  assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
  assert.match(run(repo, AS_ALICE, 'autonomy', 'check', 'merge', '--pr', '7').stdout, /^GO /);

  // A request-changes in a file named for another commit, that fails the shape check or does not parse.
  const misnamed = 'reviews/pr-7/20270101T000000000Z-reviewer-s-bbbbbbbbbbbb.json';
  const verdict = { pr: 7, sha: head, reviewer: 'reviewer-s', verdict: 'request-changes', blocking: 1, body: 'x', at: '2027-01-01T00:00:00Z' };
  const { reviewer: _r, ...noReviewer } = verdict;
  const { at: _a, ...noAt } = verdict;
  const cases: Record<string, string> = {
    'no reviewer': JSON.stringify(noReviewer),
    'no at': JSON.stringify(noAt),
    'at is a number': JSON.stringify({ ...verdict, at: 5 }),
    'no sha at all': JSON.stringify({ verdict: 'request-changes' }),
    'not an object': 'null',
    // The second review's fixtures: a damaged record does not get to say it is about another commit.
    'sha is the first 12 of the head, no reviewer': JSON.stringify({ ...noReviewer, sha: head.slice(0, 12) }),
    'sha is the head in upper case, at is a number': JSON.stringify({ ...verdict, sha: head.toUpperCase(), at: 1 }),
    'sha is the head plus a space, no at': JSON.stringify({ ...noAt, sha: `${head} ` }),
    'sha is "HEAD", no at': JSON.stringify({ ...noAt, sha: 'HEAD' }),
    'a full sha of another commit, no reviewer': JSON.stringify({ ...noReviewer, sha: 'c'.repeat(40) }),
    'cut short, file named for another commit': JSON.stringify(verdict).slice(0, 60),
  };
  for (const [what, text] of Object.entries(cases)) {
    plant(repo, { [misnamed]: text });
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

  // A record that is readable and about another commit is outdated as always; only repair or removal clears a skipped one.
  plant(repo, { [misnamed]: JSON.stringify({ ...verdict, sha: head.slice(0, 12) }) });
  assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
});

test('Observatory and report: an unreadable review record shows the gate as gateOf computes it, naming the file', async () => {
  const { repo, head } = approvedPr();
  const bad = 'reviews/pr-7/20270101T000000000Z-reviewer-s-bbbbbbbbbbbb.json';
  register(repo, hank); // only a registered human sees the Observatory's actions enabled (OPP-0100)
  plant(repo, { [bad]: JSON.stringify({ verdict: 'request-changes' }) });
  const policy = resolve({ level: 'autopilot' }, 'file');

  const live = await readLive(repo, hank, { reliability: false });
  assert.deepEqual(live.prs.map((p) => [p.request.pr, p.head, p.unreadable]), [[7, head, [bad]]]);
  assert.ok(live.warnings.includes('review records for PR #7 are malformed; skipped'), 'the warning stays');
  const cli = gateOf(fetchBus(repo), 7, head).gate;
  assert.equal(cli.state, 'pending');
  const entry = buildSnapshot(live).gates.find((g) => g.id === 'review')!.entries[0]!;
  assert.deepEqual([entry.state, entry.detail], ['waiting', cli.description]);
  assert.equal(entry.actions.find((x) => x.cmd === 'merge')!.disabled, 'review gate: pending');
  const state = buildReport(live, policy, new Set(['hank'])).openPrs[0]!.state;
  assert.equal(state, 'waiting for review (1 review record(s) unreadable)');
  assert.ok(!state.includes('reviews/'), 'the report names no path');

  // Repaired: every display agrees with the CLI again.
  plant(repo, { [bad]: JSON.stringify({ pr: 7, sha: 'c'.repeat(40), reviewer: 'reviewer-s', verdict: 'request-changes', blocking: 1, body: 'x', at: '2027-01-01T00:00:00Z' }) });
  const fixed = await readLive(repo, hank, { reliability: false });
  assert.equal(fixed.prs[0]!.unreadable, undefined);
  assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
  const clear = buildSnapshot(fixed).gates.find((g) => g.id === 'review')!.entries[0]!;
  assert.equal(clear.state, 'clear');
  assert.equal(clear.actions.find((x) => x.cmd === 'merge')!.disabled, undefined);
  assert.equal(buildReport(fixed, policy, new Set(['hank'])).openPrs[0]!.state, 'approved, ready to merge');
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
  assert.deepEqual([...humansOf(fetchBus(a!))].sort(), ['hank'], 'the bare id "human" is not registered, so it is not a human (decision 0061)');

  plant(a!, { 'agents/hank.json': wrongShape(hank) });
  assert.deepEqual([...humansOf(fetchBus(a!))].sort(), ['hank'], 'still a human');
  assert.deepEqual([...panelHumansOf(fetchBus(a!))].sort(), ['hank'], 'the Observatory and dispatch use the same rule');

  for (const broken of [truncated(hank), 'null', '[]', JSON.stringify({ id: 'hank' }), JSON.stringify({ id: 'hank', role: 'admin' }), JSON.stringify({ role: 'human' })]) {
    plant(a!, { 'agents/hank.json': broken });
    for (const read of [humansOf, panelHumansOf]) {
      // The whole set is never read while a role is unknown (decision 0048: a role-only problem refuses per id).
      assert.throws(() => [...read(fetchBus(a!))], (e: unknown) => e instanceof BusConflict && e.message.includes('agents/hank.json') && /cannot tell who is a human or a reviewer/.test(e.message), broken);
    }
  }
  assert.deepEqual([...humansOf(null)], [], 'no bus: no humans');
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
    assert.match(r.stderr, /error: cannot tell who is a human or a reviewer: .*agents\/hank\.json/, args.join(' '));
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
  assert.throws(answers, /cannot tell who is a human or a reviewer: .*agents\/hank\.json/);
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

test('plan check: a reviewer whose presence record was skipped still counts, so their "Not yet" stands', async () => {
  const { clones: [a] } = makeRemote(1);
  const rob: Agent = { id: 'reviewer-b', role: 'reviewer' };
  register(a!, alice, rita, rob, hank);
  setLevel(a!, hank, { level: 'autopilot' });
  const ask = post(a!, alice, { to: ['reviewer'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
  await new Promise((r) => setTimeout(r, 20));
  post(a!, rita, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.id, body: 'Approved' });
  await new Promise((r) => setTimeout(r, 20));
  post(a!, rob, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.id, body: 'Not yet' });
  const check = () => run(a!, AS_ALICE, 'autonomy', 'check', 'plan', '--opp', 'OPP-0001');
  const refused = /^WAIT \(plan: auto, level autopilot\): reviewer-b did not approve/;
  assert.match(check().stdout, refused);

  // Every message is readable; only the presence record of the reviewer who said no is damaged.
  for (const [what, record] of Object.entries({ 'lastSeenAt lost': wrongShape(rob), 'startedAt a number': JSON.stringify({ ...presence(rob), startedAt: 5 }) })) {
    plant(a!, { 'agents/reviewer-b.json': record });
    assert.deepEqual([...reviewersOf(fetchBus(a!))].sort(), ['reviewer-b', 'reviewer-r'], what);
    const r = check();
    assert.equal(r.status, 1, what);
    assert.match(r.stdout, refused, what);
  }

  // The role itself unreadable: no check that depends on roles answers.
  for (const broken of [truncated(rob), JSON.stringify({ id: 'reviewer-b' }), JSON.stringify({ id: 'reviewer-b', role: 'Reviewer' })]) {
    plant(a!, { 'agents/reviewer-b.json': broken });
    assert.throws(() => [...reviewersOf(fetchBus(a!))], (e: unknown) => e instanceof BusConflict && e.message.includes('agents/reviewer-b.json'), broken);
    const r = check();
    assert.equal(r.status, 1, broken);
    assert.doesNotMatch(r.stdout, /^GO /m, broken);
    assert.match(r.stderr, /cannot tell who is a human or a reviewer/, broken);
  }
});

test('claims: a skipped claim still counts as held where work is handed out', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, rita, hank);
  const next = () => run(a!, AS_ALICE, 'next', '--any');
  assert.match(next().stdout, /OPP-0001/);
  const good = { opp: 'OPP-0001', agent: 'builder-z', branch: 'opp/OPP-0001-x', claimedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() };
  const { heartbeatAt: _h, ...noBeat } = good;
  for (const [what, text] of Object.entries({ 'no heartbeatAt': JSON.stringify(noBeat), 'agent a number': JSON.stringify({ ...good, agent: 7 }), 'cut short': JSON.stringify(good).slice(0, 20), null: 'null' })) {
    plant(a!, { 'claims/OPP-0001.json': text });
    const held = claimsHeld(fetchBus(a!));
    assert.deepEqual(held.claims.map((c) => [c.opp, c.agent, isStale(c)]), [['OPP-0001', UNREADABLE_HOLDER, false]], what);
    assert.deepEqual([held.unreadable, held.unnamed], [['claims/OPP-0001.json'], []], what);
    const r = next();
    assert.doesNotMatch(r.stdout, /OPP-0001/, `${what}: next must not offer an item whose claim is unreadable`);
    assert.match(r.stderr, /skipped malformed bus record claims\/OPP-0001\.json/, what);
  }
});

test('claims: a skipped claim holds the item of its file name and of its content; one naming no item holds everything', () => {
  const now = new Date().toISOString();
  const good = { opp: 'OPP-0001', agent: 'builder-z', branch: 'opp/OPP-0001-x', claimedAt: now, heartbeatAt: now };
  const { heartbeatAt: _h, ...noBeat } = good;
  // Each shape with what it holds, and the files among it that name no item.
  const shapes: [string, Record<string, string>, string[], string[]][] = [
    ['content names another item than the file name', { 'claims/OPP-0099.json': JSON.stringify(noBeat) }, ['OPP-0099', 'OPP-0001'], []],
    ['not named .json, content names the item', { 'claims/OPP-0001.json.bak': JSON.stringify(noBeat) }, ['OPP-0001'], []],
    ['in a sub-directory, content names the item', { 'claims/old/OPP-0001.json': JSON.stringify({ ...good, agent: 7 }) }, ['OPP-0001'], []],
    ['not named .json and cut short', { 'claims/OPP-0001.tmp': JSON.stringify(good).slice(0, 20) }, [], ['claims/OPP-0001.tmp']],
    ['in a sub-directory and cut short', { 'claims/old/OPP-0001.json': JSON.stringify(good).slice(0, 20) }, [], ['claims/old/OPP-0001.json']],
    ['not named .json, content names no item', { 'claims/notes.json.bak': JSON.stringify({ ...noBeat, opp: 'the first one' }) }, [], ['claims/notes.json.bak']],
  ];
  for (const [what, files, holds, unnamed] of shapes) {
    const { repo } = approvedPr();
    register(repo, alice, rita, hank);
    writeFileSync(join(repo, 'lodestar.yaml'), 'dispatch:\n  max_agents: 3\n');
    transact(repo, 'hand edit', identityOf(alice), () => [{ path: 'claims/OPP-0001.json', delete: true }]);
    const next = () => run(repo, AS_ALICE, 'next', '--any');
    const dispatch = () => run(repo, { LODESTAR_AGENT: 'hank', LODESTAR_ROLE: 'human' }, 'dispatch', '--dry-run');
    if (what === shapes[0]![0]) {
      assert.match(next().stdout, /^OPP-0001 /m, 'the control: with its claim gone the item is offered');
      assert.match(dispatch().stdout, /would launch builder-[0-9a-f]+ for OPP-0001/, 'and launched for');
    }
    plant(repo, files);
    const held = claimsHeld(fetchBus(repo));
    assert.deepEqual(held.claims.map((c) => [c.opp, c.agent]), holds.map((opp) => [opp, UNREADABLE_HOLDER]), what);
    assert.deepEqual([held.unreadable, held.unnamed], [Object.keys(files), unnamed], what);

    const n = next();
    assert.equal(n.status, 0, what);
    assert.doesNotMatch(n.stdout, /^OPP-0001 /m, `${what}: next offers nothing whose claim may be the unreadable one`);
    const d = dispatch();
    assert.equal(d.status, 0, what);
    assert.doesNotMatch(d.stdout, /launch builder/, `${what}: dispatch launches nothing for it`);
    if (unnamed.length) {
      assert.match(n.stdout, new RegExp(`^HELD: nothing is offered\\. ${unnamed[0]!.replace(/\./g, '\\.')} cannot be read and names no item`), what);
      assert.match(d.stdout, new RegExp(`${unnamed[0]!.replace(/\./g, '\\.')} cannot be read and names no item.*Nothing launched\\.`), what);
    } else {
      assert.match(n.stdout, /Nothing ready and unclaimed\./, what);
      assert.match(d.stdout, /Nothing ready and unclaimed to launch for\./, what);
    }
  }
});

test('score: the holder of a claim the list skipped is still seen as holding the item', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, rita, hank);
  writeFileSync(join(a!, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML.replace('status: selected', 'status: candidate'));
  writeFileSync(join(a!, 'proposal.yaml'), '{}');
  const score = () => run(a!, AS_ALICE, 'score', 'OPP-0001', '--from', 'proposal.yaml');
  // alice holds it, in a record without heartbeatAt: the claim read by path has the list's shape
  // check (OPP-0088), so it refuses naming the file rather than trusting the damaged record's holder.
  plant(a!, { 'claims/OPP-0001.json': JSON.stringify({ opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: '2026-01-01T00:00:00Z' }) });
  let r = score();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /malformed bus record claims\/OPP-0001\.json: "heartbeatAt" is missing.*Nobody can tell whether you hold OPP-0001/);
  plant(a!, { 'claims/OPP-0001.json': '{ "opp": "OPP-0001", "agent": "builder-a"' });
  r = score();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /malformed bus record claims\/OPP-0001\.json: .*Nobody can tell whether you hold OPP-0001/);
});

test('branches prune deletes nothing while a claim is unreadable; inbox --mark-read does not move past a skipped message', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, rita, hank);
  plant(a!, { 'claims/OPP-0002.json': '{' });
  const prune = run(a!, { ...AS_ALICE, GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'o/r' }, 'branches', 'prune');
  assert.equal(prune.status, 1);
  assert.match(prune.stderr, /unreadable claim record\(s\) on the bus: claims\/OPP-0002\.json.*nothing is deleted/);

  post(a!, rita, { to: ['builder-a'], kind: 'question', body: 'a question' });
  plant(a!, { 'messages/20990101T000000000Z-hank-0001.md': 'junk' });
  const cursor = () => fetchBus(a!).readJson<{ readCursor: string | null }>('agents/builder-a.json')!.readCursor;
  let r = run(a!, AS_ALICE, 'inbox', '--mark-read');
  assert.match(r.stdout, /a question/);
  assert.match(r.stdout, /not marked read: 1 message/);
  assert.equal(cursor(), null);
  transact(a!, 'repair', identityOf(alice), (): Change[] => [{ path: 'messages/20990101T000000000Z-hank-0001.md', delete: true }]);
  r = run(a!, AS_ALICE, 'inbox', '--mark-read');
  assert.match(r.stdout, /marked 1 read/);
  assert.notEqual(cursor(), null);
});

// What came in with the reaper's false-alarm archive and the report's holder wording: a skipped
// record must not make either answer as if the record were not there.

const REAP_RUN = 'https://example.invalid/acme/app/actions/runs/1';
const ci: Agent = { id: 'ci-uptime', role: 'builder' };

/** A clone with a false alarm closed a day ago: its fix item is not on main and nobody claims it. */
function falseAlarm(): { repo: string; fix: string; incident: string; later: () => number; onMain: Set<string> } {
  const { clones: [a] } = makeRemote(1);
  const t0 = Date.now();
  const r = openIncident(a!, ci, { check: 'uptime', url: REAP_RUN, knownIds: ['OPP-0001'] }, new Date(t0 - 3600_000).toISOString());
  closeIncident(a!, ci, { id: r.incident.id }, { resolution: 'false alarm' }, new Date(t0).toISOString());
  return { repo: a!, fix: r.incident.opp, incident: r.incident.id, later: () => t0 + 31 * 24 * 3600_000, onMain: new Set(['OPP-0001']) };
}

test('reap: an unreadable claim on a false alarm\'s fix item keeps its conversation, as a readable claim does', () => {
  const base = falseAlarm();
  const opts = { closed: new Set<string>(), humans: new Set(['human']), onMain: base.onMain, now: base.later, dryRun: true };
  assert.equal(reap(base.repo, rita, opts).archive.length, 2, 'the control: with no claim it would go');

  for (const content of ['{"opp": "OPP-', JSON.stringify({ opp: 'x' }), 'null']) {
    const s = falseAlarm();
    plant(s.repo, { [`claims/${s.fix}.json`]: content });
    assert.deepEqual(reap(s.repo, rita, { ...opts, onMain: s.onMain, now: s.later }).archive, [], content);
    assert.deepEqual(reap(s.repo, rita, { ...opts, onMain: s.onMain, now: s.later, dryRun: false }).archive, [], content);
    assert.equal(listMessages(fetchBus(s.repo)).length, 2, content);
  }

  // A claim whose content names the fix item holds it, whatever its file name says.
  for (const path of ['claims/OPP-0005.json', 'claims/OPP-0009.json.bak', 'claims/old/claim.json']) {
    const s = falseAlarm();
    plant(s.repo, { [path]: JSON.stringify({ opp: s.fix, agent: 'builder-z', branch: 'b', claimedAt: new Date().toISOString() }) });
    assert.deepEqual(reap(s.repo, rita, { ...opts, onMain: s.onMain, now: s.later }).archive, [], path);
    assert.deepEqual(reap(s.repo, rita, { ...opts, onMain: s.onMain, now: s.later, dryRun: false }).archive, [], path);
    assert.equal(listMessages(fetchBus(s.repo)).length, 2, path);
  }

  // A claim file that names no item, or an incident record that cannot be read, leaves no false alarm at all.
  for (const [path, content] of [['claims/notes.txt', 'x'], ['claims/OPP-0001.tmp', '{"opp": "OPP-'], ['claims/x.json.bak', JSON.stringify({ opp: 'the fix' })]]) {
    const odd = falseAlarm();
    plant(odd.repo, { [path!]: content! });
    assert.deepEqual(reap(odd.repo, rita, { ...opts, onMain: odd.onMain, now: odd.later }).archive, [], path);
  }
  const inc = falseAlarm();
  plant(inc.repo, { 'incidents/INC-20990101-other.json': '{"id": "INC-2099' });
  assert.deepEqual(reap(inc.repo, rita, { ...opts, onMain: inc.onMain, now: inc.later }).archive, []);
});

test('reap: no message moves while a message record is unreadable, and the CLI says which', () => {
  const s = falseAlarm();
  const opts = { closed: new Set<string>(), humans: new Set(['human']), onMain: s.onMain, now: s.later };
  plant(s.repo, { 'messages/20200101T000000000Z-human-broken.md': '---\nfrom: [human\n---\nNot yet' });
  const dry = reap(s.repo, rita, { ...opts, dryRun: true });
  assert.deepEqual(dry.archive, []);
  assert.deepEqual(dry.archiveHeldBy, ['messages/20200101T000000000Z-human-broken.md']);
  const real = reap(s.repo, rita, opts);
  assert.deepEqual(real.archive, []);
  assert.deepEqual(real.archiveHeldBy, dry.archiveHeldBy);
  assert.equal(listMessages(fetchBus(s.repo)).length, 2);

  register(s.repo, rita);
  const out = run(s.repo, { LODESTAR_AGENT: rita.id, LODESTAR_ROLE: 'reviewer' }, 'reap', '--dry-run');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /would archive no message: unreadable message record\(s\) messages\/20200101T000000000Z-human-broken\.md/);
});

test('report: an unreadable claim on an incident\'s fix is not called free, and the item is not listed next', () => {
  const NOW = Date.parse('2026-12-15T12:00:00Z');
  const at = new Date(NOW - 48 * 3600_000).toISOString();
  const item = fixItem('OPP-0009', { id: 'INC-20261213-uptime', check: 'uptime', url: REAP_RUN });
  const incident: Incident = { id: 'INC-20261213-uptime', check: 'uptime', url: REAP_RUN, urls: [REAP_RUN], opp: 'OPP-0009', item, state: 'open', openedAt: at, openedBy: 'ci-uptime' };
  const input = (over: Partial<WarInput> = {}): WarInput => ({ mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [], prs: [], apps: [], warnings: [], incidents: [incident], ...over });
  const policy = resolve({ level: 'autopilot' }, 'file');

  const free = buildReport(input(), policy, new Set(['human']));
  assert.match(free.trouble[0]!.title, /\(fix OPP-0009 unclaimed\)$/, 'the control');
  assert.deepEqual(free.nextUp.map((n) => n.id), ['OPP-0009']);

  const r = buildReport(input({ unreadableClaims: ['OPP-0009'] }), policy, new Set(['human']));
  assert.match(r.trouble[0]!.title, /\(fix OPP-0009: its claim record cannot be read, a human repairs or removes claims\/OPP-0009\.json\)$/);
  assert.doesNotMatch(r.trouble[0]!.title, /unclaimed|--steal/);
  assert.deepEqual(r.nextUp, [], 'as `next` sees it: held');
});

/**
 * Names git C-quotes without `-z` (a non-ASCII byte, `"`, tab, newline) are listed as they are and
 * read; a listed entry that cannot be read (a gitlink whose object is missing) is skipped and
 * reported, never dropped as if absent. The fourth review of OPP-0025 found both dropped.
 */
const ODD_NAMES = ['é', '"q"', 'tab\there', 'new\nline'];

/** Put a gitlink at `path` on the bus: an entry `ls-tree` lists and `cat-file` cannot open. */
function plantGitlink(repo: string, path: string): void {
  const bus = fetchBus(repo).commit!;
  const env = { GIT_INDEX_FILE: join(repo, '.git', `gitlink-index-${process.hrtime.bigint()}`) };
  git(repo, ['read-tree', bus], { env });
  git(repo, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${path}`], { env });
  const tree = git(repo, ['write-tree'], { env });
  const commit = git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, '-p', bus, '-m', 'gitlink']);
  git(repo, ['push', '-q', 'origin', `${commit}:refs/heads/lodestar-bus`]);
}

test('bus list and addedSince return names git would quote as they are, so each reads back', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice);
  const before = fetchBus(a!).commit!;
  const paths = ODD_NAMES.map((n) => `messages/x-${n}.md`);
  plant(a!, Object.fromEntries(paths.map((p) => [p, p])));
  const view = fetchBus(a!);
  assert.deepEqual(view.list('messages'), [...paths].sort());
  for (const p of paths) assert.equal(view.read(p), p);
  assert.deepEqual([...view.addedSince(before, 'messages')!].sort(), [...paths].sort());
});

test('review gate and validate --bus: a request-changes under a name git quotes is read; a gitlink is skipped and named', () => {
  for (const name of [...ODD_NAMES.map((n) => `20270101T000000000Z-reviewer-s-${n}.json`), 'gitlink']) {
    const { repo, head } = approvedPr();
    register(repo, alice, rita);
    const path = `reviews/pr-7/${name}`;
    if (name === 'gitlink') plantGitlink(repo, path);
    else plant(repo, { [path]: JSON.stringify({ pr: 7, sha: head, reviewer: 'reviewer-s', verdict: 'request-changes', blocking: 1, body: 'x', at: '2027-01-01T00:00:00Z' }) });

    const { gate, skipped } = gateOf(fetchBus(repo), 7, head);
    assert.notEqual(gate.state, 'success', name);
    const status = run(repo, AS_ALICE, 'review', 'status', '--pr', '7');
    assert.notEqual(status.status, 0, name);
    assert.doesNotMatch(status.stdout, /SUCCESS/, name);
    const merge = run(repo, AS_ALICE, 'autonomy', 'check', 'merge', '--pr', '7');
    assert.notEqual(merge.status, 0, name);
    assert.doesNotMatch(merge.stdout, /^GO /m, name);
    const validate = run(repo, AS_ALICE, 'validate', '--bus');
    if (name === 'gitlink') {
      assert.deepEqual(skipped.map((s) => [s.path, s.why]), [[path, 'cannot be read']]);
      assert.match(status.stdout + status.stderr, /zz|gitlink/);
      assert.equal(validate.status, 1);
      assert.ok(validate.stderr.includes(`bus: ${path} is malformed (cannot be read)`), validate.stderr);
    } else {
      assert.deepEqual(skipped, [], name);
      assert.match(status.stdout, /reviewer-s/, name);
      assert.equal(validate.status, 0, validate.stderr);
    }
  }
});

test('review request: a gitlink at request.json is unreadable, not absent', () => {
  const { repo, head } = approvedPr();
  register(repo, alice, rita);
  transact(repo, 'drop request', identityOf(alice), () => [{ path: 'reviews/pr-7/request.json', delete: true }]);
  plantGitlink(repo, 'reviews/pr-7/request.json');
  assert.notEqual(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
  assert.throws(() => requestReview(repo, alice, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' }), BusConflict);
  const validate = run(repo, AS_ALICE, 'validate', '--bus');
  assert.equal(validate.status, 1);
  assert.ok(validate.stderr.includes('bus: reviews/pr-7/request.json is malformed (cannot be read)'), validate.stderr);
});

test('plan check: a human\'s "Not yet" under a name git quotes stands; as a gitlink it refuses', () => {
  for (const name of [...ODD_NAMES, 'gitlink']) {
    const { clones: [a] } = makeRemote(1);
    register(a!, alice, rita, hank);
    const ask = post(a!, alice, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
    post(a!, hank, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.id, body: 'Approved' });
    const check = () => run(a!, AS_ALICE, 'autonomy', 'check', 'plan', '--opp', 'OPP-0001');
    assert.match(check().stdout, /^GO .*approved by hank/, name);

    const path = `messages/20990101T000000000Z-hank-${name}.md`;
    if (name === 'gitlink') plantGitlink(a!, path);
    else plant(a!, { [path]: `---\nfrom: hank\nto:\n  - builder-a\nkind: decision\nopp: OPP-0001\nreplyTo: ${ask.id}\nat: "2099-01-01T00:00:00.000Z"\n---\n\nNot yet\n` });
    const r = check();
    assert.equal(r.status, 1, name);
    assert.doesNotMatch(r.stdout, /^GO /m, name);
    if (name === 'gitlink') assert.match(r.stdout, /unreadable message/);
    const validate = run(a!, AS_ALICE, 'validate', '--bus');
    assert.equal(validate.status, name === 'gitlink' ? 1 : 0, validate.stderr);
  }
});

test('reap: a message gitlink holds the archive; a message under a name git quotes is archived whole', () => {
  for (const name of ['gitlink', ...ODD_NAMES]) {
    const s = falseAlarm();
    const opts = { closed: new Set<string>(), humans: new Set(['human']), onMain: s.onMain, now: s.later };
    const path = `messages/20200101T000000000Z-ci-${name}.md`;
    const content = `---\nfrom: ci\nto:\n  - all\nkind: info\nopp: ${s.fix}\nat: "2020-01-01T00:00:00.000Z"\n---\n\nodd name\n`;
    if (name === 'gitlink') plantGitlink(s.repo, path);
    else plant(s.repo, { [path]: content });
    const dry = reap(s.repo, rita, { ...opts, dryRun: true });
    if (name === 'gitlink') {
      assert.deepEqual(dry.archive, []);
      assert.deepEqual(dry.archiveHeldBy, [path]);
      assert.deepEqual(reap(s.repo, rita, opts).archive, []);
    } else {
      assert.equal(dry.archiveHeldBy, undefined, name);
      const real = reap(s.repo, rita, opts);
      assert.ok(dry.archive.includes(`20200101T000000000Z-ci-${name}`), name);
      assert.deepEqual(real.archive, dry.archive, name);
      const view = fetchBus(s.repo);
      assert.equal(view.read(path), null, name);
      assert.equal(view.read(`archive/${path}`), content, name);
    }
  }
});

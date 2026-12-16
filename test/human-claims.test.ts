import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../src/git.ts';
import { BusConflict, fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, type Agent } from '../src/bus/agents.ts';
import { claim, claimPath, isStale, isStaleFor, listClaims, release, type Claim } from '../src/bus/claims.ts';
import { planClaims } from '../src/bus/reaper.ts';
import { resolve } from '../src/autonomy/policy.ts';
import { DEFAULT_DISPATCH, type DispatchConfig } from '../src/dispatch/config.ts';
import { dispatchPass } from '../src/dispatch/dispatch.ts';
import type { Launcher, LaunchRequest } from '../src/dispatch/launcher.ts';
import { listSlots, planDispatch, type DispatchInput } from '../src/dispatch/plan.ts';
import { buildGraph } from '../src/matrix/graph.ts';
import { nextReady } from '../src/matrix/next.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { buildReport } from '../src/report/report.ts';
import { readSettings } from '../src/warroom/settings.ts';
import type { WarInput } from '../src/warroom/types.ts';
import { makeRemote, OPP_YAML } from './helpers.ts';

// Decision 0043: a claim held by a human identity is never stale, to every reader.

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');
const NOW = Date.parse('2026-12-15T12:00:00Z');
const hoursAgo = (h: number, from = NOW) => new Date(from - h * 3600_000).toISOString();
const HUMANS = new Set(['human', 'human-x']);
const quiet = (opp: string, agent: string, from = NOW): Claim => ({ opp, agent, branch: `opp/${opp}-x`, claimedAt: hoursAgo(40, from), heartbeatAt: hoursAgo(30, from) });
const builder: Agent = { id: 'builder-a', role: 'builder' };
const opp = (n: number) =>
  Opportunity.parse({
    id: `OPP-${String(n).padStart(4, '0')}`,
    title: `Example item ${n}`,
    type: 'build',
    pillar: 'risks-opportunities',
    status: 'selected',
    summary: 'An example.',
    source: ['test'],
    scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 },
    agent_mode: 'autonomous',
    acceptance: ['it works'],
  });
const ids = (xs: { opp: { id: string } }[]) => xs.map((x) => x.opp.id);

/**
 * Writes claims straight onto the bus, heartbeat and all, as if their holders had gone quiet, and
 * registers `humans` as human identities (the bare id "human" counts only once registered, decision 0061).
 */
function plant(repo: string, claims: Claim[], humans: string[] = ['human']): void {
  transact(repo, 'plant claims', identityOf(builder), () => [
    ...humans.map((id) => ({ path: `agents/${id}.json`, content: JSON.stringify({ id, role: 'human', startedAt: hoursAgo(50), lastSeenAt: hoursAgo(50), readCursor: null }) })),
    ...claims.map((c) => ({ path: claimPath(c.opp), content: JSON.stringify(c, null, 2) + '\n' })),
  ]);
}

const busTip = (repo: string) => {
  git(repo, ['fetch', '--quiet', 'origin', 'lodestar-bus']);
  return git(repo, ['rev-parse', 'FETCH_HEAD']).trim();
};

test('isStaleFor: a human identity never goes stale; an agent goes stale as before', () => {
  assert.equal(isStaleFor(quiet('OPP-0001', 'human'), HUMANS, NOW), false);
  assert.equal(isStaleFor(quiet('OPP-0001', 'human-x'), HUMANS, NOW), false);
  assert.equal(isStaleFor(quiet('OPP-0001', 'builder-a'), HUMANS, NOW), true);
  assert.equal(isStaleFor(quiet('OPP-0001', 'builder-a'), HUMANS, NOW), isStale(quiet('OPP-0001', 'builder-a'), NOW));
  const fresh: Claim = { ...quiet('OPP-0001', 'builder-a'), heartbeatAt: hoursAgo(1) };
  assert.equal(isStaleFor(fresh, HUMANS, NOW), false);
});

test('next: an item a human holds is never offered, however quiet the claim; an agent\'s quiet claim frees it', () => {
  const opps = [opp(1), opp(2), opp(3)];
  const claims = [quiet('OPP-0001', 'human'), quiet('OPP-0002', 'builder-a')];
  assert.deepEqual(ids(nextReady(opps, claims, { now: NOW, humans: HUMANS })), ['OPP-0002', 'OPP-0003']);
  // A caller without a bus has no humans to pass: every quiet claim is stale to it, as before.
  assert.deepEqual(ids(nextReady(opps, claims, { now: NOW })), ['OPP-0001', 'OPP-0002', 'OPP-0003']);
});

test('claim: a human\'s claim is never taken, with or without --steal; the bus is left as it was', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, [quiet('OPP-0001', 'human', Date.now()), quiet('OPP-0002', 'human-x', Date.now()), quiet('OPP-0003', 'builder-z', Date.now())], ['human', 'human-x']);
  const tip = busTip(a!);
  for (const [item, holder] of [['OPP-0001', 'human'], ['OPP-0002', 'human-x']] as const) {
    for (const steal of [false, true]) {
      assert.throws(
        () => claim(a!, builder, item, `opp/${item}-y`, { steal }),
        (e: unknown) => {
          assert.ok(e instanceof BusConflict);
          assert.match(e.message, new RegExp(`${item} is claimed by ${holder}, a person`));
          assert.match(e.message, /never go stale; ask them, or another human, to release it/);
          assert.doesNotMatch(e.message, /--steal|--force/, 'it never points at a way around the person');
          return true;
        },
      );
    }
  }
  assert.equal(busTip(a!), tip, 'nothing was written');
  // An agent's quiet claim still goes to --steal, as before.
  assert.throws(() => claim(a!, builder, 'OPP-0003', 'opp/OPP-0003-y'), /stale claim by builder-z/);
  claim(a!, builder, 'OPP-0003', 'opp/OPP-0003-y', { steal: true });
  assert.deepEqual(listClaims(fetchBus(a!)).map((c) => [c.opp, c.agent]), [['OPP-0001', 'human'], ['OPP-0002', 'human-x'], ['OPP-0003', 'builder-a']]);
});

test('cli: claim --steal of a human\'s claim exits non-zero and changes nothing; status and rank show no STALE for it', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, [quiet('OPP-0001', 'human', Date.now())]);
  const tip = busTip(a!);
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd: a!, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' } });
  for (const args of [['claim', 'OPP-0001'], ['claim', 'OPP-0001', '--steal']]) {
    const r = run(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr + r.stdout, /OPP-0001 is claimed by human, a person/);
    assert.doesNotMatch(r.stderr + r.stdout, /--steal|--force/);
  }
  assert.equal(busTip(a!), tip, 'the bus tip is unchanged');
  const status = run('status');
  assert.match(status.stdout, /OPP-0001\s+human\s+/);
  assert.doesNotMatch(status.stdout, /STALE/);
  assert.doesNotMatch(run('rank').stdout, /\(stale\)/);
  const next = run('next');
  assert.doesNotMatch(next.stdout, /OPP-0001/, 'next does not offer it');
});

const config = (maxAgents: number): DispatchConfig => ({ ...DEFAULT_DISPATCH, maxAgents });
const dispatchInput = (over: Partial<DispatchInput> = {}): DispatchInput => ({
  opps: [opp(1), opp(2), opp(3)],
  claims: [],
  slots: [],
  events: [],
  messages: [],
  policy: resolve({ level: 'guided' }, 'file'),
  heading: {},
  humans: HUMANS,
  spend: { capSource: 'none', weekStart: hoursAgo(24), weekEnd: hoursAgo(-144), spent: {}, paused: false, liftable: false, reason: 'nothing spent' },
  config: config(2),
  now: NOW,
  ...over,
});

test('dispatch plan: a human\'s quiet claim holds its item and its session slot', () => {
  const p = planDispatch(dispatchInput({ claims: [quiet('OPP-0001', 'human')] }));
  assert.deepEqual(ids(p.launches), ['OPP-0002'], 'the item is not launched, and the claim takes one of two slots');
  assert.equal(p.live.claims, 1);
  const agent = planDispatch(dispatchInput({ claims: [quiet('OPP-0001', 'builder-a')] }));
  assert.deepEqual(ids(agent.launches), ['OPP-0001', 'OPP-0002'], 'an agent\'s quiet claim holds nothing, as before');
});

class StubLauncher implements Launcher {
  readonly dryRun = false;
  readonly requests: LaunchRequest[] = [];
  async launch(req: LaunchRequest) {
    this.requests.push(req);
    return { sessionRef: `stub:${this.requests.length}` };
  }
}

test('dispatch pass: a slot whose item a human now holds, however quietly, is cleared as claimed, not a failed start', async () => {
  const { clones: [a] } = makeRemote(1);
  const dispatcher: Agent = { id: 'buddy-d', role: 'buddy' };
  const t0 = Date.now();
  const stub = new StubLauncher();
  const cfg = { ...config(2), startMinutes: 30 };
  assert.deepEqual((await dispatchPass(a!, dispatcher, stub, { config: cfg, opps: [opp(1)], now: t0 })).launched.map((l) => l.opp), ['OPP-0001']);
  plant(a!, [quiet('OPP-0001', 'human', t0)]);
  const r = await dispatchPass(a!, dispatcher, stub, { config: cfg, opps: [opp(1)], now: t0 + 31 * 60_000 });
  assert.deepEqual([r.freed, r.launched, r.failed], [[], [], []]);
  assert.deepEqual(listSlots(fetchBus(a!)), [], 'the slot is cleared as claimed');
});

const report = (claims: Claim[], opportunities = [opp(1), opp(2)]): ReturnType<typeof buildReport> =>
  buildReport(
    { mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities, agents: [], claims, messages: [], events: [], posts: [], prs: [], apps: [], warnings: [] } as WarInput,
    resolve({ level: 'guided' }, 'file'),
    HUMANS,
  );

test('report: no stale warning and no stale mark for a human\'s quiet claim, and its item is not next up', () => {
  const r = report([quiet('OPP-0001', 'human'), quiet('OPP-0002', 'builder-a')]);
  assert.deepEqual(r.inProgress.map((c) => [c.opp, c.stale]), [['OPP-0001', false], ['OPP-0002', true]]);
  const stale = r.trouble.filter((t) => /is stale/.test(t.title)).map((t) => t.title);
  assert.deepEqual(stale, ['claim on OPP-0002 by builder-a is stale (no heartbeat for 30h)']);
  assert.deepEqual(r.nextUp.map((n) => n.id), ['OPP-0002']);
});

test('graph: a human\'s quiet claim is not drawn stale when the humans are passed', () => {
  const claims = [quiet('OPP-0001', 'human'), quiet('OPP-0002', 'builder-a')];
  const g = buildGraph([opp(1), opp(2)], claims, { now: NOW, humans: HUMANS });
  assert.deepEqual(g.nodes.map((n) => [n.opp.id, n.stale]), [['OPP-0001', false], ['OPP-0002', true]]);
});

test('reaper: the same rule; a human\'s claim is never warned or released', () => {
  const plan = planClaims([quiet('OPP-0001', 'human'), quiet('OPP-0002', 'builder-a')], [], { now: NOW, humans: HUMANS });
  assert.deepEqual(plan.warn.map((c) => c.opp), ['OPP-0002']);
  assert.deepEqual(plan.release, []);
});

test('Course panel: "what agents pick next" never lists an item a human holds', () => {
  const { clones: [repo] } = makeRemote(1);
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0002.yaml'), OPP_YAML.replace(/^id: .*$/m, 'id: OPP-0002'));
  const live = { repo: repo!, me: builder, demo: false, token: 't' };
  assert.deepEqual(readSettings(live).picks.map((p) => p.id), ['OPP-0001', 'OPP-0002'], 'the control');
  plant(repo!, [quiet('OPP-0001', 'human', Date.now()), quiet('OPP-0002', 'builder-z', Date.now())]);
  assert.deepEqual(readSettings(live).picks.map((p) => p.id), ['OPP-0002']);
});

// Decision 0052: release --force of a person's claim needs a registered human.

const hank: Agent = { id: 'human-x', role: 'human' };
const holders = (repo: string) => listClaims(fetchBus(repo)).map((c) => [c.opp, c.agent]);
const personRefusal = (item: string, holder: string) => (e: unknown) => {
  assert.ok(e instanceof BusConflict);
  assert.match(e.message, new RegExp(`${item} is claimed by ${holder}, a person`));
  assert.match(e.message, /release --force cannot remove a person's claim; ask them, or another human/);
  assert.doesNotMatch(e.message, /--steal/);
  return true;
};

test('release --force: an agent cannot drop a person\'s claim; the bus is left as it was', () => {
  const { clones: [a] } = makeRemote(1);
  // Both holders are registered humans: the bare id "human" is a person only once registered (decision 0061).
  plant(a!, [quiet('OPP-0001', 'human', Date.now()), quiet('OPP-0002', 'human-x', Date.now())], ['human', 'human-x']);
  const tip = busTip(a!);
  for (const [item, holder] of [['OPP-0001', 'human'], ['OPP-0002', 'human-x']] as const) {
    assert.throws(() => release(a!, builder, item, { force: true }), personRefusal(item, holder));
  }
  // A builder that declares the human role but is not registered as one is still an agent here.
  assert.throws(() => release(a!, { id: 'builder-h', role: 'human' }, 'OPP-0001', { force: true }), personRefusal('OPP-0001', 'human'));
  assert.equal(busTip(a!), tip, 'nothing was written');
  assert.deepEqual(holders(a!), [['OPP-0001', 'human'], ['OPP-0002', 'human-x']]);
});

test('release --force: a claim held by an unregistered bare "human" id is an agent\'s claim (decision 0061)', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, [quiet('OPP-0001', 'human', Date.now())], ['human-x']);
  release(a!, builder, 'OPP-0001', { force: true });
  assert.deepEqual(holders(a!), []);
});

test('release --force: a registered human drops a person\'s claim; agents\' own and others\' claims behave as before', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, [quiet('OPP-0001', 'human', Date.now()), quiet('OPP-0002', 'builder-z', Date.now()), quiet('OPP-0003', 'builder-a', Date.now()), quiet('OPP-0004', 'human-x', Date.now())], ['human-x']);
  release(a!, hank, 'OPP-0001', { force: true });
  assert.throws(() => release(a!, builder, 'OPP-0002'), /claimed by builder-z, not you \(use --force to override\)/);
  release(a!, builder, 'OPP-0002', { force: true });
  release(a!, builder, 'OPP-0003');
  release(a!, hank, 'OPP-0004');
  assert.deepEqual(holders(a!), []);
  release(a!, builder, 'OPP-0009', { force: true }); // no claim: a no-op
});

test('release --force: an unreadable presence record that may be about the holder refuses and keeps the claim', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, [quiet('OPP-0001', 'human-x', Date.now()), quiet('OPP-0002', 'builder-a', Date.now())], ['human-x']);
  transact(a!, 'break presence', identityOf(builder), () => [{ path: 'agents/human-x.json', content: '{"id":"hum' }]);
  const tip = busTip(a!);
  assert.throws(() => release(a!, builder, 'OPP-0001', { force: true }), (e: unknown) => e instanceof BusConflict && e.message.includes('agents/human-x.json'));
  assert.equal(busTip(a!), tip, 'nothing was written');
  // Your own claim is released without reading presence records at all.
  release(a!, builder, 'OPP-0002');
  assert.deepEqual(holders(a!), [['OPP-0001', 'human-x']]);
});

test('cli: release --force of a person\'s claim by an agent exits non-zero and changes nothing', () => {
  const { clones: [a] } = makeRemote(1);
  plant(a!, [quiet('OPP-0001', 'human', Date.now())]);
  const tip = busTip(a!);
  const r = spawnSync(process.execPath, ['--import', tsx, cli, 'release', 'OPP-0001', '--force'], { cwd: a!, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /OPP-0001 is claimed by human, a person.*release --force cannot remove a person's claim/);
  assert.equal(busTip(a!), tip, 'the bus tip is unchanged');
});

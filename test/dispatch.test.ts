import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, listAgents, type Agent } from '../src/bus/agents.ts';
import { claim, claimsHeld, listClaims, UNREADABLE_HOLDER, type Claim } from '../src/bus/claims.ts';
import { listEvents, type OpsEvent } from '../src/bus/events.ts';
import { listMessages, post, type Message } from '../src/bus/messages.ts';
import { recordSpend, setCap, spendStatus, type SpendStatus } from '../src/bus/spend.ts';
import { LEVELS, Settings, resolve, workVerdict, type Level } from '../src/autonomy/policy.ts';
import { nextReady } from '../src/matrix/next.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { DEFAULT_DISPATCH, effectiveLimit, loadDispatchConfig, parseDispatch, type DispatchConfig } from '../src/dispatch/config.ts';
import { dispatchPass, resetSlot } from '../src/dispatch/dispatch.ts';
import { CommandLauncher, DISPATCH_CMD_ENV, DryRunLauncher, configuredLauncher, type LaunchRequest, type Launcher } from '../src/dispatch/launcher.ts';
import { LAUNCH_EVENT, MAX_FAILED_STARTS, listSlots, planDispatch, sessionPrompt, type DispatchInput, type Slot } from '../src/dispatch/plan.ts';
import { LiveCommander } from '../src/warroom/commands.ts';
import { OPP_YAML, makeRemote, registerHuman } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const worker = fileURLToPath(new URL('./dispatch-worker.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');

const dispatcher: Agent = { id: 'buddy-d', role: 'buddy' };
const other: Agent = { id: 'buddy-e', role: 'buddy' };
const human: Agent = { id: 'human', role: 'human' };
const HUMANS = new Set(['human']);
const NOW = Date.parse('2026-12-15T12:00:00Z');
const minutesAgo = (m: number, from = NOW) => new Date(from - m * 60_000).toISOString();

const opp = (n: number, over: Record<string, unknown> = {}) =>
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
    ...over,
  });
const five = [1, 2, 3, 4, 5].map((n) => opp(n));
const on = (maxAgents: number, over: Partial<DispatchConfig> = {}): DispatchConfig => ({ ...DEFAULT_DISPATCH, maxAgents, ...over });
const liveClaim = (id: string, agent = 'builder-x'): Claim => ({ opp: id, agent, branch: 'b', claimedAt: minutesAgo(5), heartbeatAt: minutesAgo(5) });
const launchEvent = (at: string): OpsEvent => ({ id: `e-${at}`, from: 'buddy-d', theater: 'platform', severity: 'info', title: 'dispatch: launching', kind: LAUNCH_EVENT, at });
const OPEN: SpendStatus = { capSource: 'none', weekStart: '2026-12-14T00:00:00.000Z', weekEnd: '2026-12-21T00:00:00.000Z', spent: {}, paused: false, liftable: false, reason: 'nothing spent this week, no weekly cap is set' };
const input = (over: Partial<DispatchInput> = {}): DispatchInput => ({
  opps: five,
  claims: [],
  slots: [],
  events: [],
  messages: [],
  policy: resolve({ level: 'guided' }, 'file'),
  heading: {},
  humans: HUMANS,
  spend: OPEN,
  config: on(2),
  now: NOW,
  ...over,
});
const ids = (xs: { opp: { id: string } }[]) => xs.map((x) => x.opp.id);

/** Starts nothing: it only records what dispatch asked for. */
class StubLauncher implements Launcher {
  readonly dryRun = false;
  readonly requests: LaunchRequest[] = [];
  constructor(readonly onLaunch: (req: LaunchRequest, n: number) => void = () => {}) {}
  async launch(req: LaunchRequest) {
    this.requests.push(req);
    this.onLaunch(req, this.requests.length);
    return { sessionRef: `stub:${this.requests.length}` };
  }
}

// ── settings ──────────────────────────────────────────────────────────────────────────────────

test('dispatch config: off by default, its own strict schema, and a caller can only lower the limit', () => {
  assert.deepEqual(parseDispatch({}), DEFAULT_DISPATCH);
  assert.equal(DEFAULT_DISPATCH.maxAgents, 0, 'off until a human sets a limit');
  assert.ok(Number.isFinite(DEFAULT_DISPATCH.maxPerDay) && DEFAULT_DISPATCH.maxPerDay > 0, 'the daily ceiling is finite by default');
  assert.deepEqual(parseDispatch({ max_agents: 3, max_per_day: 5, start_minutes: 10 }), { maxAgents: 3, maxPerDay: 5, startMinutes: 10 });
  assert.throws(() => parseDispatch({ max_agents: -1 }), /dispatch is invalid/);
  assert.throws(() => parseDispatch({ max_agents: 1.5 }), /dispatch is invalid/);
  assert.throws(() => parseDispatch({ max_agents: 2, command: './launch' }), /dispatch is invalid/, 'the launch command is not a repo setting');

  assert.equal(effectiveLimit(on(3)), 3);
  assert.equal(effectiveLimit(on(3), 1), 1, 'a flag lowers it');
  assert.equal(effectiveLimit(on(3), 9), 3, 'and never raises it');
  assert.equal(effectiveLimit(on(0), 9), 0, 'off stays off');
  assert.throws(() => effectiveLimit(on(3), -1), /whole number/);

  // The autonomy settings are strict and are also parsed from bus overrides: the limit is not one of them.
  assert.equal(Settings.safeParse({ level: 'full', dispatch: { max_agents: 9 } }).success, false);
  assert.equal(Settings.safeParse({ level: 'full', max_agents: 9 }).success, false);
});

test('dispatch stays off in this repo: limit 0 in lodestar.yaml and no launch command in it', () => {
  assert.equal(loadDispatchConfig(root).maxAgents, 0);
  assert.doesNotMatch(readFileSync(join(root, 'lodestar.yaml'), 'utf8'), new RegExp(DISPATCH_CMD_ENV));
});

test('the launcher is a dry run unless a command is configured', () => {
  assert.ok(configuredLauncher('/tmp', {}) instanceof DryRunLauncher);
  assert.ok(configuredLauncher('/tmp', { [DISPATCH_CMD_ENV]: '  ' }) instanceof DryRunLauncher);
  const real = configuredLauncher('/tmp', { [DISPATCH_CMD_ENV]: './launch-session' });
  assert.ok(real instanceof CommandLauncher);
  assert.equal(real.dryRun, false);
});

// ── the plan (pure) ───────────────────────────────────────────────────────────────────────────

test('plan: respects the limit, counting live claims and sessions still starting', () => {
  assert.deepEqual(ids(planDispatch(input()).launches), ['OPP-0001', 'OPP-0002'], 'limit 2, five ready: two');
  assert.deepEqual(ids(planDispatch(input({ claims: [liveClaim('OPP-0001')] })).launches), ['OPP-0002'], 'one live claim: one');
  const full = planDispatch(input({ claims: [liveClaim('OPP-0001'), liveClaim('OPP-0002')] }));
  assert.deepEqual([full.launches.length, full.room], [0, 0], 'at the limit: none');
  assert.match(full.waiting[0]!.reason, /limit is reached/);

  const starting: Slot = { opp: 'OPP-0001', failures: 0, launch: { agent: 'builder-s', by: 'buddy-d', at: minutesAgo(5) } };
  const withSlot = planDispatch(input({ slots: [starting] }));
  assert.deepEqual(ids(withSlot.launches), ['OPP-0002'], 'a starting session takes a place, and its item is not launched twice');
  assert.deepEqual(withSlot.live, { claims: 0, starting: 1 });
  const claimedSlot = planDispatch(input({ slots: [starting], claims: [liveClaim('OPP-0001', 'builder-s')] }));
  assert.deepEqual(claimedSlot.live, { claims: 1, starting: 0 }, 'a session that claimed is counted once');

  const off = planDispatch(input({ config: on(0) }));
  assert.deepEqual(off.launches, []);
  assert.match(off.blocked!, /dispatch is off/);
  assert.deepEqual(ids(planDispatch(input({ limit: 1 })).launches), ['OPP-0001'], 'a lower limit for one pass');
  assert.equal(planDispatch(input({ limit: 9 })).launches.length, 2, 'a higher one changes nothing');
  assert.deepEqual(ids(planDispatch(input({ closed: new Set(['OPP-0001']) })).launches), ['OPP-0002', 'OPP-0003'], 'items closed on main are skipped');
});

test('plan: the daily ceiling counts launch events of the last 24 hours', () => {
  const config = on(5, { maxPerDay: 3 });
  const events = [launchEvent(minutesAgo(10)), launchEvent(minutesAgo(60)), launchEvent(minutesAgo(25 * 60))];
  const p = planDispatch(input({ config, events }));
  assert.equal(p.launchedToday, 2, 'the one from 25 hours ago no longer counts');
  assert.equal(p.launches.length, 1);
  assert.match(planDispatch(input({ config, events: [...events, launchEvent(minutesAgo(1))] })).waiting[0]!.reason, /daily ceiling/);
  const plain: OpsEvent = { ...launchEvent(minutesAgo(1)), kind: undefined };
  assert.equal(planDispatch(input({ config, events: [plain] })).launchedToday, 0, 'other events do not count');
});

test('plan: after two sessions fail to claim an item, it is not launched again', () => {
  const once: Slot = { opp: 'OPP-0001', failures: 1 };
  assert.deepEqual(ids(planDispatch(input({ slots: [once], config: on(1) })).launches), ['OPP-0001'], 'one failed start: try once more');
  const twice: Slot = { opp: 'OPP-0001', failures: MAX_FAILED_STARTS };
  const p = planDispatch(input({ slots: [twice], config: on(1) }));
  assert.deepEqual(ids(p.launches), ['OPP-0002']);
  assert.match(p.waiting[0]!.reason, /2 sessions did not claim it/);
  // A launch whose window ran out counts even before a pass has recorded it.
  const expired: Slot = { opp: 'OPP-0001', failures: 1, launch: { agent: 'builder-s', by: 'buddy-d', at: minutesAgo(31) } };
  assert.deepEqual(ids(planDispatch(input({ slots: [expired], config: on(1) })).launches), ['OPP-0002']);
});

test('plan: the work and select checks hold at all five levels; some items never launch', () => {
  const order = (id: string, from = 'human', to = ['builder']): Message => ({ id: `m-${id}-${from}`, from, to, kind: 'order', opp: id, at: minutesAgo(30), body: 'take it' });
  const opps = [
    opp(1), // selected by a human
    opp(2, { status: 'scored' }), // scored and ready
    opp(3, { agent_mode: 'human-led' }),
    opp(4, { status: 'candidate', scores: undefined, acceptance: undefined }),
    opp(5, { status: 'scored' }), // excluded by the heading
    opp(6), // selected, but claimed
    opp(7, { depends_on: ['OPP-0004'] }), // selected, but blocked
    opp(8), // selected and ordered by a human
    opp(9, { status: 'scored' }), // scored and ordered by a human
  ];
  const claims = [liveClaim('OPP-0006')];
  const heading = { exclude: ['OPP-0005'] };
  // An order from an agent is not a human's order.
  const messages = [order('OPP-0008'), order('OPP-0009'), order('OPP-0001', 'builder-z'), order('OPP-0003'), order('OPP-0006')];
  const expected: Record<Level, string[]> = {
    manual: ['OPP-0008'],
    assisted: ['OPP-0001', 'OPP-0008'],
    guided: ['OPP-0001', 'OPP-0008'],
    autopilot: ['OPP-0001', 'OPP-0002', 'OPP-0008', 'OPP-0009'],
    full: ['OPP-0001', 'OPP-0002', 'OPP-0008', 'OPP-0009'],
  };
  const never = ['OPP-0003', 'OPP-0004', 'OPP-0005', 'OPP-0006', 'OPP-0007'];
  const session: Agent = { id: 'builder-new', role: 'builder' };
  for (const level of LEVELS) {
    const policy = resolve({ level }, 'file');
    const p = planDispatch(input({ opps, claims, heading, messages, policy, config: on(20) }));
    const launched = ids(p.launches);
    assert.deepEqual([...launched].sort(), expected[level], `${level}: what launches`);
    for (const id of never) assert.ok(!launched.includes(id), `${level}: ${id} never launches`);
    // The same answer as the real functions: what `next` offers, kept where the work check says GO.
    const offered = nextReady(opps, claims, { limit: Infinity, now: NOW, selectAuto: policy.checks.select === 'auto', heading });
    const allowed = offered.filter((r) => workVerdict(policy, session, { opp: r.opp.id, messages, humans: HUMANS }).ok);
    assert.deepEqual(launched, ids(allowed), `${level}: nextReady, then workVerdict, in next's order`);
  }
  const manual = planDispatch(input({ opps, claims, heading, messages, policy: resolve({ level: 'manual' }, 'file'), config: on(20) }));
  assert.deepEqual(manual.waiting, [{ opp: 'OPP-0001', reason: manual.waiting[0]!.reason }]);
  assert.match(manual.waiting[0]!.reason, /a human assigns work here/, 'manual with no order: wait');
  // A per-check override is honoured too: guided with select: auto feeds the scored items.
  const fed = planDispatch(input({ opps, claims, heading, messages, policy: resolve({ level: 'guided', checks: { select: 'auto' } }, 'file'), config: on(20) }));
  assert.deepEqual(ids(fed.launches).sort(), expected.autopilot);
});

test('the session prompt: register, then claim, then work, with the manual preloaded', () => {
  const p = sessionPrompt({ opp: 'OPP-0007', title: 'Example item', agentId: 'builder-ab12', manual: '# The manual\nClaim before you work.' });
  const hello = p.indexOf('npx lodestar hello --role builder --id builder-ab12');
  const claimAt = p.indexOf('npx lodestar claim OPP-0007');
  assert.ok(hello > 0 && claimAt > hello, 'hello comes before claim');
  assert.ok(p.indexOf('# The manual') > claimAt, 'the manual follows the first steps');
  assert.match(p, /Never work on an item you have not claimed/);
  assert.match(sessionPrompt({ opp: 'OPP-0007', title: 'Example item', agentId: 'builder-ab12' }), /Read CLAUDE\.md/);
  assert.match(sessionPrompt({ opp: 'OPP-0007', title: 'Example item', agentId: 'builder-ab12', manual: 'x'.repeat(40_000) }), /Read CLAUDE\.md/, 'an oversized manual is named, not inlined');
});

// ── a pass against the bus (stub launchers only: nothing is ever started) ─────────────────────

test('pass: launches up to the limit, reserves a slot and logs a launch event for each', async () => {
  const { clones: [a] } = makeRemote(1);
  writeFileSync(join(a!, 'CLAUDE.md'), '# Operating manual\nClaim before you work.\n');
  const stub = new StubLauncher();
  const r = await dispatchPass(a!, dispatcher, stub, { config: on(2), opps: five, now: Date.now() });
  assert.equal(r.dryRun, false);
  assert.deepEqual(r.launched.map((l) => l.opp), ['OPP-0001', 'OPP-0002']);
  assert.equal(stub.requests.length, 2);

  const view = fetchBus(a!);
  const slots = listSlots(view);
  assert.deepEqual(slots.map((s) => [s.opp, s.failures, s.launch?.by]), [['OPP-0001', 0, 'buddy-d'], ['OPP-0002', 0, 'buddy-d']]);
  assert.deepEqual(slots.map((s) => s.launch!.agent), stub.requests.map((q) => q.agentId));
  assert.deepEqual(listClaims(view), [], 'dispatch never claims for the session');
  const events = listEvents(view);
  assert.equal(events.filter((e) => e.kind === LAUNCH_EVENT).length, 2);
  // Events carry agent and opportunity ids only.
  for (const e of events) assert.match(e.title, /^dispatch: launching builder-[0-9a-f]{4} for OPP-\d{4}$/);
  assert.ok(events.every((e) => e.detail === undefined));

  const req = stub.requests[0]!;
  assert.match(req.agentId, /^builder-[0-9a-f]{4}$/);
  assert.equal(req.role, 'builder');
  assert.deepEqual(
    { ...req.env, LODESTAR_DISPATCH_PROMPT: '' },
    { LODESTAR_AGENT: req.agentId, LODESTAR_ROLE: 'builder', LODESTAR_DISPATCH_OPP: 'OPP-0001', LODESTAR_DISPATCH_TO: req.agentId, LODESTAR_DISPATCH_NOTE: '', LODESTAR_DISPATCH_BY: 'buddy-d', LODESTAR_DISPATCH_PROMPT: '' },
  );
  assert.equal(req.env.LODESTAR_DISPATCH_PROMPT, req.prompt);
  assert.ok(req.prompt.indexOf(`lodestar hello --role builder --id ${req.agentId}`) < req.prompt.indexOf('lodestar claim OPP-0001'));
  assert.match(req.prompt, /# Operating manual/, 'CLAUDE.md is preloaded');

  // At the limit: a second pass, by another dispatcher, starts nothing.
  const again = new StubLauncher();
  const r2 = await dispatchPass(a!, other, again, { config: on(2), opps: five });
  assert.deepEqual([r2.launched.length, again.requests.length, r2.plan.live.starting], [0, 0, 2]);
  assert.equal(listEvents(fetchBus(a!)).length, 2);
});

test('pass: a dry run and a limit of 0 write nothing to the bus', async () => {
  const { clones: [a] } = makeRemote(1);
  const dry = new DryRunLauncher();
  const r = await dispatchPass(a!, dispatcher, dry, { config: on(2), opps: five });
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.launched.map((l) => l.opp), ['OPP-0001', 'OPP-0002']);
  assert.equal(dry.requests.length, 2);
  assert.equal(fetchBus(a!).commit, null, 'no slot, no event: the bus was not written');
  // So dry runs do not count toward the limit or the daily ceiling.
  assert.equal((await dispatchPass(a!, dispatcher, new DryRunLauncher(), { config: on(2), opps: five })).launched.length, 2);

  const stub = new StubLauncher();
  const off = await dispatchPass(a!, dispatcher, stub, { config: on(0), opps: five });
  assert.deepEqual([off.launched.length, stub.requests.length], [0, 0]);
  assert.match(off.plan.blocked!, /dispatch is off/);
  const lowered = await dispatchPass(a!, dispatcher, stub, { config: on(2), opps: five, limit: 0 });
  assert.deepEqual([lowered.launched.length, stub.requests.length], [0, 0]);
  assert.equal(fetchBus(a!).commit, null);
});

test('pass: the daily ceiling is shared by every dispatcher through the bus', async () => {
  const { clones: [a, b] } = makeRemote(2);
  const config = on(5, { maxPerDay: 3 });
  const first = await dispatchPass(a!, dispatcher, new StubLauncher(), { config, opps: five, limit: 2 });
  assert.equal(first.launched.length, 2);
  const second = await dispatchPass(b!, other, new StubLauncher(), { config, opps: five });
  assert.deepEqual(second.launched.map((l) => l.opp), ['OPP-0003'], 'room for five, but only one launch left today');
  const third = await dispatchPass(a!, dispatcher, new StubLauncher(), { config, opps: five });
  assert.equal(third.launched.length, 0);
  assert.ok(third.plan.waiting.some((w) => /daily ceiling/.test(w.reason)));
  assert.equal(listEvents(fetchBus(a!)).filter((e) => e.kind === LAUNCH_EVENT).length, 3);
});

test('pass: no relaunch loop. Two sessions that never claim stop dispatch for the item and warn the human', async () => {
  const { clones: [a] } = makeRemote(1);
  const config = on(1, { startMinutes: 30 });
  const opps = [opp(1)];
  const stub = new StubLauncher();
  const t0 = Date.now();
  const at = (minutes: number) => ({ config, opps, now: t0 + minutes * 60_000 });

  assert.equal((await dispatchPass(a!, dispatcher, stub, at(0))).launched.length, 1);
  assert.equal((await dispatchPass(a!, dispatcher, stub, at(29))).launched.length, 0, 'inside the start window the slot holds');

  const second = await dispatchPass(a!, dispatcher, stub, at(31));
  assert.deepEqual(second.freed.map((f) => [f.opp, f.failures]), [['OPP-0001', 1]], 'the slot is freed');
  assert.equal(second.launched.length, 1, 'and one more session is tried');

  const third = await dispatchPass(a!, dispatcher, stub, at(62));
  assert.deepEqual(third.freed.map((f) => f.failures), [2]);
  assert.equal(third.launched.length, 0, 'no third session');
  assert.match(third.plan.waiting[0]!.reason, /2 sessions did not claim it/);
  assert.equal((await dispatchPass(a!, dispatcher, stub, at(200))).launched.length, 0, 'and none later');
  assert.equal(stub.requests.length, 2);

  const view = fetchBus(a!);
  assert.deepEqual(listSlots(view), [{ opp: 'OPP-0001', failures: 2 }]);
  const warnings = listEvents(view).filter((e) => e.severity === 'warning');
  assert.equal(warnings.length, 2, 'each freed slot is logged as a warning event');
  assert.match(warnings[1]!.title, /did not claim it within 30 minutes \(2 of 2, no more launches for it\)/);
  const asks = listMessages(view).filter((m) => m.kind === 'blocker');
  assert.deepEqual(asks.map((m) => [m.to, m.opp]), [[['human'], 'OPP-0001']], 'the human is asked once');
  assert.match(asks[0]!.body, /dispatch reset OPP-0001/);

  assert.throws(() => resetSlot(a!, dispatcher, 'OPP-0001'), /only a human/);
  registerHuman(a!);
  assert.equal(resetSlot(a!, human, 'OPP-0001'), true);
  assert.equal((await dispatchPass(a!, dispatcher, stub, at(201))).launched.length, 1, 'after a human reset it is tried again');
});

test('pass: a session that cannot be started frees its slot and counts as a failed start', async () => {
  const { clones: [a] } = makeRemote(1);
  const broken: Launcher = { dryRun: false, launch: async () => Promise.reject(new Error('spawn ./missing ENOENT')) };
  const r = await dispatchPass(a!, dispatcher, broken, { config: on(2), opps: five.slice(0, 2) });
  assert.deepEqual(r.failed.map((f) => f.opp), ['OPP-0001', 'OPP-0002'], 'each item is tried once in a pass, and never more launches than the limit');
  assert.equal(r.launched.length, 0);
  const view = fetchBus(a!);
  assert.deepEqual(listSlots(view), [{ opp: 'OPP-0001', failures: 1 }, { opp: 'OPP-0002', failures: 1 }]);
  const warnings = listEvents(view).filter((e) => e.severity === 'warning');
  assert.ok(warnings.length === 2 && warnings.every((e) => !/ENOENT|missing/.test(JSON.stringify(e))), 'the local error text stays off the bus');
  await dispatchPass(a!, dispatcher, broken, { config: on(2), opps: five.slice(0, 2) });
  const stub = new StubLauncher();
  assert.equal((await dispatchPass(a!, dispatcher, stub, { config: on(2), opps: five.slice(0, 2) })).launched.length, 0, 'two failed starts each: dispatch has stopped');
});

test('pass: the bus is read again for every reservation (a claim or another dispatcher in between)', async () => {
  const { clones: [a, b] } = makeRemote(2);
  // While A starts its first session, B claims the next item by hand and another dispatcher fills a place.
  const opps = five.slice(0, 4);
  const config = on(3);
  let inner: string[] = [];
  const stub = new StubLauncher((_req, n) => {
    if (n !== 1) return;
    claim(b!, { id: 'builder-b', role: 'builder' }, 'OPP-0002', 'opp/OPP-0002-x');
  });
  const viaB = new StubLauncher();
  const racing: Launcher = {
    dryRun: false,
    launch: async (req) => {
      const out = await stub.launch(req);
      if (stub.requests.length === 1) inner = (await dispatchPass(b!, other, viaB, { config, opps })).launched.map((l) => l.opp);
      return out;
    },
  };
  const r = await dispatchPass(a!, dispatcher, racing, { config, opps });
  assert.deepEqual(r.launched.map((l) => l.opp), ['OPP-0001'], 'A stops: the limit of 3 was reached in between');
  assert.deepEqual(inner, ['OPP-0003'], 'B skipped the claimed item and the one A is starting');
  const view = fetchBus(a!);
  assert.equal(listClaims(view).length + listSlots(view).filter((s) => s.launch).length, 3);
});

test('pass: dispatchers racing from separate processes never exceed the limit or start one item twice', async () => {
  const run = (dir: string, i: number, max: number) =>
    new Promise<string[]>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', tsx, worker, dir, `buddy-${i}`, String(max)], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out) as string[]) : reject(new Error(`worker exited ${code}`))));
    });

  // Same item: one ready item, room for five.
  const one = makeRemote(4);
  const same = (await Promise.all(one.clones.map((dir, i) => run(dir, i, 5)))).flat();
  assert.deepEqual(same, ['OPP-0001'], 'exactly one dispatcher starts a session for it');
  assert.equal(listEvents(fetchBus(one.clones[0]!)).filter((e) => e.kind === LAUNCH_EVENT).length, 1);

  // Limit: five ready items, a limit of two.
  const many = makeRemote(4);
  for (const dir of many.clones) {
    for (const n of [2, 3, 4, 5]) writeFileSync(join(dir, 'matrix', 'opportunities', `OPP-000${n}.yaml`), OPP_YAML.replace('OPP-0001', `OPP-000${n}`));
  }
  const launched = (await Promise.all(many.clones.map((dir, i) => run(dir, i, 2)))).flat();
  assert.equal(launched.length, 2, 'together they launch exactly the limit');
  assert.equal(new Set(launched).size, 2);
  const view = fetchBus(many.clones[0]!);
  assert.deepEqual(listSlots(view).map((s) => s.opp).sort(), [...launched].sort());
  assert.equal(listEvents(view).filter((e) => e.kind === LAUNCH_EVENT).length, 2);
});

test('a launched session registers with `lodestar hello` and claims before working', async () => {
  const { clones: [a, b] } = makeRemote(2);
  // The stub plays the session: it runs the real CLI, with exactly the first steps its prompt gives.
  const steps: string[] = [];
  const session = new StubLauncher((req) => {
    for (const [, args] of req.prompt.matchAll(/`npx lodestar ((?:hello|claim) [^`]+)`/g)) {
      steps.push(args!.split(' ')[0]!);
      const run = spawnSync(process.execPath, ['--import', tsx, cli, ...args!.split(' ')], { cwd: b!, env: { ...process.env, ...req.env }, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
    }
  });
  const config = on(1);
  const opps = [opp(1)];
  const r = await dispatchPass(a!, dispatcher, session, { config, opps });
  assert.equal(r.launched.length, 1);
  assert.deepEqual(steps, ['hello', 'claim'], 'register first, then claim');

  const id = r.launched[0]!.agentId;
  const view = fetchBus(a!);
  assert.deepEqual(listAgents(view).map((x) => [x.id, x.role]), [[id, 'builder']], 'the session is on the bus under the identity it was given');
  assert.deepEqual(listClaims(view).map((c) => [c.opp, c.agent]), [['OPP-0001', id]], 'and holds the claim itself');

  // The claim now holds the place: the slot is dropped, and nothing more is launched.
  const next = await dispatchPass(a!, dispatcher, new StubLauncher(), { config, opps: [opp(1), opp(2)] });
  assert.deepEqual([next.launched.length, next.plan.live.claims, next.freed.length], [0, 1, 0]);
  assert.deepEqual(listSlots(fetchBus(a!)), []);
});

// ── the command launcher and the dashboard (a stub command: it writes a file and starts nothing) ──

function stubCommand(): { command: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-dispatch-'));
  const command = join(dir, 'launch-stub.sh');
  const out = join(dir, 'out.txt');
  writeFileSync(command, `#!/bin/sh\nprintf '%s|%s|%s|%s|%s' "$LODESTAR_DISPATCH_OPP" "$LODESTAR_DISPATCH_TO" "$LODESTAR_DISPATCH_NOTE" "$LODESTAR_DISPATCH_BY" "$LODESTAR_AGENT" > "${out}.tmp" && mv "${out}.tmp" "${out}"\n`);
  chmodSync(command, 0o755);
  return { command, out };
}

async function written(file: string): Promise<string> {
  for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
  return readFileSync(file, 'utf8');
}

test('command launcher: runs the configured command with values in its environment, no shell', async () => {
  const { command, out } = stubCommand();
  const note = '$(touch /tmp/never); `x`';
  const env = { LODESTAR_AGENT: 'builder-ab12', LODESTAR_DISPATCH_OPP: 'OPP-0001', LODESTAR_DISPATCH_TO: 'builder-ab12', LODESTAR_DISPATCH_NOTE: note, LODESTAR_DISPATCH_BY: 'buddy-d' };
  const { sessionRef } = await new CommandLauncher(command, tmpdir()).launch({ opp: 'OPP-0001', agentId: 'builder-ab12', role: 'builder', prompt: 'p', env });
  assert.match(sessionRef, /^pid:\d+$/);
  assert.equal(await written(out), `OPP-0001|builder-ab12|${note}|buddy-d|builder-ab12`, 'values arrive verbatim');
  await assert.rejects(new CommandLauncher(join(tmpdir(), 'no-such-launch-command'), tmpdir()).launch({ opp: 'OPP-0001', agentId: 'builder-ab12', role: 'builder', prompt: 'p', env }), /ENOENT/);
});

test('dashboard dispatch stays a human order: unchanged without the hook, and it only shares the launcher', async () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  const cmd = new LiveCommander(a!, human);
  const saved = process.env[DISPATCH_CMD_ENV];
  try {
    delete process.env[DISPATCH_CMD_ENV];
    const plain = await cmd.run('dispatch', { opp: 'OPP-0001', to: 'builder' });
    assert.deepEqual([plain.ok, plain.message], [true, 'sent builder onto OPP-0001']);
    let view = fetchBus(a!);
    assert.deepEqual(listMessages(view).map((m) => [m.kind, m.from, m.to]), [['order', 'human', ['builder']]]);
    assert.deepEqual([listSlots(view), listEvents(view), listClaims(view)], [[], [], []], 'no slot, no launch event, no claim');

    const { command, out } = stubCommand();
    process.env[DISPATCH_CMD_ENV] = command;
    const hooked = await cmd.run('dispatch', { opp: 'OPP-0001', to: 'builder-c', note: 'take over' });
    assert.deepEqual([hooked.ok, hooked.message], [true, 'sent builder-c onto OPP-0001 and assigned OPP-0001 to builder-c; dispatch hook started']);
    assert.match(await written(out), /^OPP-0001\|builder-c\|take over\|human\|/, 'the hook gets the same four values as before');
    view = fetchBus(a!);
    assert.deepEqual([listSlots(view), listEvents(view)], [[], []], 'a human order reserves no slot and is not counted');
  } finally {
    if (saved === undefined) delete process.env[DISPATCH_CMD_ENV];
    else process.env[DISPATCH_CMD_ENV] = saved;
  }
});

test('the weekly spend cap pauses dispatch like any pickup: no launch, dry run included, until a human lifts it', async () => {
  const paused: SpendStatus = { ...OPEN, paused: true, liftable: true, reason: 'pickup is paused: $60.00 spent of the $50.00 a week cap' };
  const p = planDispatch(input({ spend: paused }));
  assert.deepEqual([p.launches.length, p.room, p.waiting.length], [0, 0, 0]);
  assert.match(p.blocked!, /pickup is paused: \$60\.00 spent.*a human `order` does not change that/);
  // An order written before the cap was reached does not launch past it either.
  const order: Message = { id: 'm1', from: 'human', to: ['builder'], kind: 'order', opp: 'OPP-0001', body: 'go', at: minutesAgo(9) };
  assert.equal(planDispatch(input({ spend: paused, messages: [order], policy: resolve({ level: 'manual' }, 'file') })).launches.length, 0);

  // Against the bus: the cap and the spend are read from it on every pass.
  const { clones: [a] } = makeRemote(1);
  const opts = { config: on(2), opps: five };
  registerHuman(a!);
  setCap(a!, human, { weekly_cap: 50, unit: 'usd' });
  recordSpend(a!, { id: 'builder-a', role: 'builder' }, { amount: 60, unit: 'usd' });
  assert.equal(spendStatus(a!, fetchBus(a!), HUMANS).paused, true);
  const before = fetchBus(a!).commit;
  const stub = new StubLauncher();
  const r = await dispatchPass(a!, dispatcher, stub, opts);
  assert.deepEqual([r.launched.length, r.failed.length, stub.requests.length], [0, 0, 0]);
  assert.match(r.plan.blocked!, /pickup is paused/);
  const dry = new DryRunLauncher();
  assert.equal((await dispatchPass(a!, dispatcher, dry, opts)).launched.length, 0);
  assert.equal(dry.requests.length, 0, 'a dry run shows no launch either');
  assert.equal(fetchBus(a!).commit, before, 'a paused pass writes nothing: no slot, no launch event');
  assert.deepEqual(listSlots(fetchBus(a!)), []);

  // Only a human's cap decision opens it again.
  setCap(a!, human, { weekly_cap: 500, unit: 'usd' });
  const open = await dispatchPass(a!, dispatcher, stub, opts);
  assert.deepEqual(open.launched.map((l) => l.opp), ['OPP-0001', 'OPP-0002']);
});

// ── the CLI and the guide ─────────────────────────────────────────────────────────────────────

test('cli: `dispatch` is off without a limit, a dry run without a command, and says WAIT where a human assigns work', () => {
  const { clones: [a] } = makeRemote(1);
  const env: NodeJS.ProcessEnv = { ...process.env, LODESTAR_AGENT: 'buddy-d', LODESTAR_ROLE: 'buddy' };
  delete env[DISPATCH_CMD_ENV];
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd: a!, env, encoding: 'utf8' });

  const off = run('dispatch');
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /dispatch is off: dispatch\.max_agents is 0 or not set in lodestar\.yaml\. Nothing launched\./);

  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: guided\ndispatch:\n  max_agents: 1\n');
  const dry = run('dispatch');
  assert.match(dry.stdout, /dispatch: limit 1, 0 live/);
  assert.match(dry.stdout, /dry run \(no launch command: LODESTAR_DISPATCH_CMD is not set\): nothing is started and nothing is recorded/);
  assert.match(dry.stdout, /would launch builder-[0-9a-f]{4} for OPP-0001 \(selected\)/);
  assert.equal(run('dispatch', '--limit', '0').stdout.trim(), 'this pass was limited to 0 sessions. Nothing launched.');
  assert.match(run('dispatch', '--limit', 'x').stderr, /whole number/);

  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: manual\ndispatch:\n  max_agents: 1\n');
  const manual = run('dispatch');
  assert.match(manual.stdout, /WAIT OPP-0001: automation level manual: a human assigns work here/);
  assert.doesNotMatch(manual.stdout, /launch builder/);
  assert.equal(fetchBus(a!).commit, null, 'none of these wrote to the bus');

  assert.match(run('dispatch', 'reset', 'OPP-0001').stderr, /only a human/);
  writeFileSync(join(a!, 'lodestar.yaml'), 'dispatch:\n  max_agents: many\n');
  const invalid = run('validate');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /dispatch is invalid/);
});

test('docs: the dispatch guide says how a human stops it at once', () => {
  const guide = readFileSync(join(root, 'docs', 'dispatch.md'), 'utf8');
  const start = guide.indexOf('\n## Stopping it\n');
  assert.ok(start >= 0, 'the guide has a "Stopping it" section');
  const end = guide.indexOf('\n## ', start + 1);
  const section = guide.slice(start, end < 0 ? undefined : end);
  for (const way of ['lodestar autonomy set manual', 'lodestar heading set --exclude', 'max_agents: 0']) assert.ok(section.includes(way), `the section names \`${way}\``);
});

test('pass: an item whose claim record is unreadable gets no session and keeps its slot counted', async () => {
  const { clones: [a] } = makeRemote(1);
  const bad = { opp: 'OPP-0001', agent: 'builder-x', branch: 'b', claimedAt: new Date().toISOString() };
  for (const text of [JSON.stringify(bad), JSON.stringify(bad).slice(0, 20)]) {
    transact(a!, 'hand edit', identityOf(dispatcher), () => [{ path: 'claims/OPP-0001.json', content: text }]);
    const held = claimsHeld(fetchBus(a!), NOW);
    const plan = planDispatch(input({ claims: held.claims, unreadable: held.unreadable, unnamed: held.unnamed }));
    assert.deepEqual(plan.live, { claims: 1, starting: 0 });
    assert.deepEqual(ids(plan.launches), ['OPP-0002'], 'limit 2, one slot taken by the unreadable claim');
    const r = await dispatchPass(a!, dispatcher, new DryRunLauncher(), { config: on(2), opps: five });
    assert.deepEqual(r.launched.map((l) => l.opp), ['OPP-0002']);
  }
});

test('plan: an unreadable claim file is one session whatever it names; one that names no item launches nothing', () => {
  const stand = (id: string): Claim => ({ opp: id, agent: UNREADABLE_HOLDER, branch: '', claimedAt: minutesAgo(0), heartbeatAt: minutesAgo(0) });
  // claims/OPP-0099.json holding a claim of OPP-0001: both items held, one session counted.
  const both = planDispatch(input({ claims: [stand('OPP-0099'), stand('OPP-0001')], unreadable: ['claims/OPP-0099.json'], config: on(3) }));
  assert.deepEqual(both.live, { claims: 1, starting: 0 });
  assert.deepEqual(ids(both.launches), ['OPP-0002', 'OPP-0003'], 'OPP-0001 is held by the content, and two slots are left');
  // Without the file list (an older caller), each stand-in counts, as before.
  assert.equal(planDispatch(input({ claims: [stand('OPP-0099'), stand('OPP-0001')], config: on(3) })).live.claims, 2);

  const none = planDispatch(input({ claims: [liveClaim('OPP-0002')], unreadable: ['claims/OPP-0001.tmp'], unnamed: ['claims/OPP-0001.tmp'], config: on(3) }));
  assert.deepEqual(none.launches, []);
  assert.equal(none.room, 0);
  assert.match(none.blocked ?? '', /^claims\/OPP-0001\.tmp cannot be read and names no item, so any item may be held/);
});

test('pass: a slot whose item has an unreadable claim is neither freed nor counted as a failed start', async () => {
  const { clones: [a] } = makeRemote(1);
  const config = on(2, { startMinutes: 30 });
  const t0 = Date.now();
  const stub = new StubLauncher();
  assert.deepEqual((await dispatchPass(a!, dispatcher, stub, { config, opps: [opp(1)], now: t0 })).launched.map((l) => l.opp), ['OPP-0001']);
  // The session wrote a claim nobody can read; its start window then runs out.
  const bad = { opp: 'OPP-0001', agent: 'builder-x', branch: 'b', claimedAt: new Date(t0).toISOString() };
  for (const [path, content] of [['claims/OPP-0001.json', JSON.stringify(bad)], ['claims/OPP-0001.json', JSON.stringify(bad).slice(0, 20)], ['claims/OPP-0001.json.bak', JSON.stringify(bad)]]) {
    transact(a!, 'hand edit', identityOf(dispatcher), () => [
      { path: 'claims/OPP-0001.json', delete: true },
      { path: path!, content: content! },
    ]);
    const r = await dispatchPass(a!, dispatcher, stub, { config, opps: [opp(1)], now: t0 + 31 * 60_000 });
    assert.deepEqual([r.freed, r.launched, r.failed], [[], [], []], path);
    assert.deepEqual(listSlots(fetchBus(a!)).map((s) => [s.opp, s.failures, s.launch?.agent]), [['OPP-0001', 0, stub.requests[0]!.agentId]], `${path}: the slot waits`);
    transact(a!, 'hand edit', identityOf(dispatcher), () => [{ path: path!, delete: true }]);
  }
  // A claim file that names no item may be that session's: dispatch neither sweeps nor launches.
  transact(a!, 'hand edit', identityOf(dispatcher), () => [{ path: 'claims/OPP-0001.tmp', content: JSON.stringify(bad).slice(0, 20) }]);
  const r = await dispatchPass(a!, dispatcher, stub, { config, opps: [opp(1), opp(2)], now: t0 + 31 * 60_000 });
  assert.deepEqual([r.freed, r.launched, r.failed], [[], [], []]);
  assert.match(r.plan.blocked ?? '', /claims\/OPP-0001\.tmp cannot be read and names no item/);
  assert.equal(listSlots(fetchBus(a!))[0]!.failures, 0);
  assert.equal(listEvents(fetchBus(a!)).filter((e) => e.severity === 'warning').length, 0, 'no failed start was logged');
  assert.equal(stub.requests.length, 1);
});

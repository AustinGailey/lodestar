import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BusConflict, fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, type Agent } from '../src/bus/agents.ts';
import { listClaims } from '../src/bus/claims.ts';
import { fileCap, liftPause, listControls, listSpend, pickupVerdict, recordSpend, setCap, spendBetween, spendStatus, weekStart } from '../src/bus/spend.ts';
import { resolve } from '../src/autonomy/policy.ts';
import { buildReport, renderReport } from '../src/report/report.ts';
import type { WarInput } from '../src/warroom/types.ts';
import type { Opportunity as Opp } from '../src/matrix/schema.ts';
import { makeRemote, registerHuman } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');

// The caller's identity must not reach these tests (see quick-prune.test.ts).
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

const builder: Agent = { id: 'builder-a', role: 'builder' };
const human: Agent = { id: 'human', role: 'human' };
const HUMANS = new Set(['human']);
const AS_BUILDER = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };
const AS_OTHER = { LODESTAR_AGENT: 'builder-b', LODESTAR_ROLE: 'builder' };
const AS_HUMAN = { LODESTAR_AGENT: 'human', LODESTAR_ROLE: 'human' };

// Wednesday of ISO week 51, 2026: the week runs Monday 14 Dec 00:00Z to Monday 21 Dec 00:00Z.
const NOW = Date.parse('2026-12-16T12:00:00Z');
const MONDAY = '2026-12-14T00:00:00.000Z';

function run(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Run the CLI expecting it to fail; returns what it printed. */
function refused(cwd: string, args: string[], env: Record<string, string> = {}): string {
  try {
    run(cwd, args, env);
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  assert.fail(`expected \`lodestar ${args.join(' ')}\` to be refused`);
}

const config = (repo: string, yaml: string) => writeFileSync(join(repo, 'lodestar.yaml'), yaml);
const raw = (repo: string, path: string, content: string) => transact(repo, 'raw', identityOf(builder), () => [{ path, content }]);

test('spend: a record round-trips, and bad amounts, units and item ids are refused', () => {
  const { clones: [a] } = makeRemote(1);
  const r = recordSpend(a!, builder, { amount: 3.2, unit: 'usd', opp: 'OPP-0001', note: ' nightly run ' });
  recordSpend(a!, builder, { amount: 120000, unit: 'tokens' });
  const { records, unreadable } = listSpend(fetchBus(a!));
  assert.deepEqual(unreadable, []);
  assert.equal(records.length, 2);
  assert.deepEqual(records.find((x) => x.id === r.id), { id: r.id, from: 'builder-a', amount: 3.2, unit: 'usd', opp: 'OPP-0001', note: 'nightly run', at: r.at });
  assert.ok(fetchBus(a!).exists(`spend/${r.id}.json`), 'one immutable file per record');

  for (const amount of [0, -1, NaN, Infinity]) assert.throws(() => recordSpend(a!, builder, { amount, unit: 'usd' }), /above 0/);
  assert.throws(() => recordSpend(a!, builder, { amount: 1, unit: 'eur' as 'usd' }), /unit must be one of/);
  assert.throws(() => recordSpend(a!, builder, { amount: 1.5, unit: 'tokens' }), /whole number/);
  assert.throws(() => recordSpend(a!, builder, { amount: 1, unit: 'usd', opp: 'nope' }), /OPP-0001/);
  assert.equal(listSpend(fetchBus(a!)).records.length, 2, 'a refused record writes nothing');
});

test('spend: the week is the ISO week in UTC, Monday to Monday', () => {
  assert.equal(new Date(weekStart(NOW)).toISOString(), MONDAY);
  assert.equal(new Date(weekStart(Date.parse('2026-12-14T00:00:00Z'))).toISOString(), MONDAY, 'Monday midnight starts the week');
  assert.equal(new Date(weekStart(Date.parse('2026-12-20T23:59:59Z'))).toISOString(), MONDAY, 'Sunday night still belongs to it');
  assert.equal(new Date(weekStart(Date.parse('2026-12-21T00:00:00Z'))).toISOString(), '2026-12-21T00:00:00.000Z');
  // A year boundary: Friday 1 Jan 2027 is in the week that began Monday 28 Dec 2026.
  assert.equal(new Date(weekStart(Date.parse('2027-01-01T08:00:00Z'))).toISOString(), '2026-12-28T00:00:00.000Z');

  const rec = (at: string, amount: number, unit: 'usd' | 'tokens' = 'usd') => ({ id: at, from: 'x', amount, unit, at });
  const records = [rec('2026-12-13T23:59:59.000Z', 100), rec(MONDAY, 2), rec('2026-12-15T10:00:00.000Z', 0.1), rec('2026-12-15T11:00:00.000Z', 0.2), rec('2026-12-15T12:00:00.000Z', 500, 'tokens')];
  assert.deepEqual(spendBetween(records, weekStart(NOW), NOW), { usd: 2.3, tokens: 500 }, 'last week is out; sums do not drift');
});

test('spend: the cap comes from lodestar.yaml, and an invalid key throws instead of reading as no cap', () => {
  const { clones: [a] } = makeRemote(1);
  assert.equal(fileCap(a!), null, 'no file, no cap');
  config(a!, 'autonomy:\n  level: autopilot\n');
  assert.equal(fileCap(a!), null, 'no key, no cap');
  config(a!, 'spend:\n  weekly_cap: 150\n');
  assert.deepEqual(fileCap(a!), { weekly_cap: 150, unit: 'usd' });
  config(a!, 'spend: { weekly_cap: 2000000, unit: tokens }\n');
  assert.deepEqual(fileCap(a!), { weekly_cap: 2000000, unit: 'tokens' });
  for (const bad of ['spend:\n', 'spend: { weekly_cap: 0 }\n', 'spend: { weekly_cap: -5 }\n', 'spend: { weekly_cap: "lots" }\n', 'spend: { weekly_cap: 5, unit: eur }\n', 'spend: { weekly_cap: 5, cap: 9 }\n', 'spend: 150\n']) {
    config(a!, bad);
    assert.throws(() => fileCap(a!), /lodestar\.yaml: spend is invalid/, bad);
    const s = spendStatus(a!, fetchBus(a!), HUMANS, NOW);
    assert.equal(s.paused, true, `fails closed: ${bad}`);
    assert.equal(s.liftable, false, 'a lift cannot stand in for a broken key');
    assert.equal(pickupVerdict(s, builder).ok, false);
  }
});

test('spend: reaching the cap pauses pickup; only spend in the cap unit and in this week counts', () => {
  const { clones: [a] } = makeRemote(1);
  config(a!, 'spend: { weekly_cap: 10 }\n');
  recordSpend(a!, builder, { amount: 500, unit: 'usd' }, '2026-12-13T23:00:00.000Z'); // last week
  recordSpend(a!, builder, { amount: 9_000_000, unit: 'tokens' }, '2026-12-15T09:00:00.000Z'); // other unit
  recordSpend(a!, builder, { amount: 9.99, unit: 'usd' }, '2026-12-15T10:00:00.000Z');
  let s = spendStatus(a!, fetchBus(a!), HUMANS, NOW);
  assert.equal(s.paused, false);
  assert.deepEqual(s.spent, { usd: 9.99, tokens: 9_000_000 });
  assert.match(s.reason, /\$9\.99 spent of the \$10\.00 a week cap/);
  assert.equal(pickupVerdict(s, builder).ok, true);

  recordSpend(a!, builder, { amount: 0.01, unit: 'usd' }, '2026-12-16T08:00:00.000Z');
  s = spendStatus(a!, fetchBus(a!), HUMANS, NOW);
  assert.equal(s.paused, true, 'reaching the cap is enough');
  assert.equal(s.liftable, true);
  assert.match(s.reason, /pickup is paused: \$10\.00 spent of the \$10\.00 a week cap/);

  const v = pickupVerdict(s, builder);
  assert.equal(v.ok, false);
  assert.match(v.reason, /spend resume/);
  assert.match(v.reason, /order.*does not change that/);
  assert.equal(pickupVerdict(s, builder, { holds: true }).ok, true, 'a claim already held continues');
  assert.equal(pickupVerdict(s, builder, { forHuman: true }).ok, true, "carrying a human's decision continues");
  assert.equal(pickupVerdict(s, human).ok, true, 'a human may still claim');

  const next = spendStatus(a!, fetchBus(a!), HUMANS, Date.parse('2026-12-21T00:00:01Z'));
  assert.equal(next.paused, false, 'a new week starts from zero');
  assert.deepEqual(next.spent, {});
});

test('spend: only a human raises the cap or lifts the pause; records from anyone else change nothing', () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  config(a!, 'spend: { weekly_cap: 10 }\n');
  const now = Date.now();
  recordSpend(a!, builder, { amount: 12, unit: 'usd' });
  assert.equal(spendStatus(a!, fetchBus(a!), HUMANS, now).paused, true);

  assert.throws(() => setCap(a!, builder, { weekly_cap: 1000, unit: 'usd' }), BusConflict);
  assert.throws(() => setCap(a!, builder, null), BusConflict);
  assert.throws(() => liftPause(a!, builder), BusConflict);
  assert.deepEqual(fetchBus(a!).list('spend-control'), [], 'a refused agent writes nothing');

  // An agent that writes well-formed control records by hand still changes nothing: `by` is not a human.
  const at = new Date(now).toISOString();
  raw(a!, 'spend-control/20261216T000000000Z-builder-a-aaaa.json', JSON.stringify({ cap: { weekly_cap: 1000, unit: 'usd' }, by: 'builder-a', at }));
  raw(a!, 'spend-control/20261216T000000001Z-builder-a-aaab.json', JSON.stringify({ lift: true, by: 'builder-a', at }));
  let s = spendStatus(a!, fetchBus(a!), HUMANS, Date.now());
  assert.equal(s.paused, true);
  assert.equal(s.cap?.weekly_cap, 10);
  assert.equal(s.lift, undefined);
  assert.deepEqual(listControls(fetchBus(a!), HUMANS), { records: [], unreadable: [] });

  // A human raises it on the bus: the newest human cap wins over the file.
  setCap(a!, human, { weekly_cap: 20, unit: 'usd' });
  s = spendStatus(a!, fetchBus(a!), HUMANS, Date.now());
  assert.equal(s.paused, false);
  assert.deepEqual([s.cap?.weekly_cap, s.capSource, s.capSetBy], [20, 'bus', 'human']);
  // Clearing goes back to the file's cap, which is reached again.
  setCap(a!, human, null);
  s = spendStatus(a!, fetchBus(a!), HUMANS, Date.now());
  assert.deepEqual([s.cap?.weekly_cap, s.capSource, s.paused], [10, 'file', true]);
});

test('spend: a human lift holds for the rest of that week only, and says who, when and spend since', () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  config(a!, 'spend: { weekly_cap: 10 }\n');
  const weekMs = 7 * 24 * 3600_000;
  const start = weekStart(Date.now());
  recordSpend(a!, builder, { amount: 11, unit: 'usd' }, new Date(Math.max(start, Date.now() - 60_000)).toISOString());
  assert.equal(spendStatus(a!, fetchBus(a!), HUMANS).paused, true);

  const lift = liftPause(a!, human);
  recordSpend(a!, builder, { amount: 4, unit: 'usd' }, new Date(Date.parse(lift.at) + 1).toISOString());
  const s = spendStatus(a!, fetchBus(a!), HUMANS, Date.parse(lift.at) + 1000);
  assert.equal(s.paused, false);
  assert.deepEqual(s.lift, { by: 'human', at: lift.at, spentSince: { usd: 4 } });
  assert.match(s.reason, /human lifted the pause at .*\$4\.00 spent since/);

  // Next week the lift is gone: the same spend in that week pauses again.
  const later = start + weekMs + 3600_000;
  recordSpend(a!, builder, { amount: 10, unit: 'usd' }, new Date(later - 1000).toISOString());
  const next = spendStatus(a!, fetchBus(a!), HUMANS, later);
  assert.equal(next.paused, true);
  assert.equal(next.lift, undefined);
});

test('spend: unreadable records fail closed, and are never read as no cap or no spend', () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  // The bus could not be reached at all.
  const blind = spendStatus(a!, null, HUMANS, NOW);
  assert.deepEqual([blind.paused, blind.liftable], [true, false]);
  assert.match(blind.reason, /bus could not be read/);

  // An unreadable control record may have set a cap, so it pauses even with no cap in the file.
  raw(a!, 'spend-control/20261215T000000000Z-human-aaaa.json', '{ not json');
  let s = spendStatus(a!, fetchBus(a!), HUMANS, NOW);
  assert.equal(s.paused, true);
  assert.match(s.reason, /spend-control record\(s\) on the bus cannot be read/);
  assert.equal(pickupVerdict(s, builder).ok, false);
  // A newer cap decision from a human replaces whatever it said.
  setCap(a!, human, { weekly_cap: 50, unit: 'usd' });
  s = spendStatus(a!, fetchBus(a!), HUMANS, Date.now());
  assert.equal(s.paused, false);
  assert.equal(s.cap?.weekly_cap, 50);

  // An unreadable spend record of this week: the total is unknown, so a capped project pauses.
  const { clones: [b] } = makeRemote(1);
  config(b!, 'spend: { weekly_cap: 10 }\n');
  raw(b!, 'spend/20261201T000000000Z-builder-a-old1.json', 'garbage'); // an earlier week: cannot change this one
  assert.equal(spendStatus(b!, fetchBus(b!), HUMANS, NOW).paused, false);
  raw(b!, 'spend/20261215T000000000Z-builder-a-bad1.json', JSON.stringify({ id: 'x', from: 'builder-a', amount: -4, unit: 'usd', at: '2026-12-15T00:00:00.000Z' }));
  s = spendStatus(b!, fetchBus(b!), HUMANS, NOW);
  assert.equal(s.paused, true);
  assert.match(s.reason, /1 spend record\(s\) from this week cannot be read/);
  assert.equal(listSpend(fetchBus(b!)).unreadable.length, 2);
  raw(b!, 'spend/odd-name.json', '{}'); // no stamp to place it: counted against this week
  assert.match(spendStatus(b!, fetchBus(b!), HUMANS, NOW).reason, /2 spend record\(s\)/);
});

const opp = (id: string, over: Partial<Opp> = {}): Opp => ({
  id,
  title: `Item ${id}`,
  type: 'build',
  pillar: 'risks-opportunities',
  status: 'scored',
  summary: 's',
  source: ['test'],
  scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3, toil_hours_per_week: 0 },
  depends_on: [],
  agent_mode: 'autonomous',
  acceptance: ['works'],
  ...over,
});

function input(over: Partial<WarInput> = {}): WarInput {
  return { mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [], prs: [], apps: [], warnings: [], ...over };
}

test('report: spend for the period per project, and cost per shipped item', () => {
  const done = (id: string, at: string) => opp(id, { status: 'done', actuals: { effort: 1, completed_at: at } });
  const rec = (at: string, amount: number, unit: 'usd' | 'tokens' = 'usd') => ({ id: at, from: 'builder-a', amount, unit, at });
  const spend = [rec('2026-12-01T00:00:00.000Z', 99), rec('2026-12-12T10:00:00.000Z', 7.5), rec('2026-12-16T09:00:00.000Z', 5), rec('2026-12-16T10:00:00.000Z', 340000, 'tokens')];
  const items = [done('OPP-0001', '2026-12-15T10:00:00.000Z'), done('OPP-0002', '2026-12-16T08:00:00.000Z'), opp('OPP-0003')];
  const policy = resolve({ level: 'autopilot' }, 'file');

  const week = buildReport(input({ opportunities: items, spend }), policy, HUMANS, { days: 7 });
  assert.deepEqual(week.spend, { totals: { usd: 12.5, tokens: 340000 }, perShipped: { usd: 6.25, tokens: 170000 }, paused: false });
  const text = renderReport([week, buildReport(input({ source: 'acme/site' }), policy, HUMANS, { days: 7 })], { days: 7 });
  assert.match(text, /\*\*Spend\*\*\n- \$12\.50 · 340,000 tokens this period · \$6\.25 · 170,000 tokens per shipped item \(2 shipped\)/);
  assert.equal(text.match(/\*\*Spend\*\*/g)?.length, 2, 'one spend section per project');
  assert.match(text, /## acme\/site[\s\S]*\*\*Spend\*\*\n- No spend recorded this period/);

  const day = buildReport(input({ opportunities: [opp('OPP-0003')], spend }), policy, HUMANS, { days: 1 });
  assert.deepEqual(day.spend.totals, { usd: 5, tokens: 340000 });
  assert.equal(day.spend.perShipped, undefined, 'nothing shipped, so no cost per item');
  assert.match(renderReport([day]), /nothing shipped to set it against/);
  assert.equal(buildReport(input(), policy, HUMANS).spend.paused, false, 'callers that pass no spend still get the section');
});

test('report: says when a project is paused, and who lifted a pause, when, and spend since', () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  config(a!, 'spend: { weekly_cap: 10 }\n');
  const policy = resolve({ level: 'autopilot' }, 'file');
  const at = new Date(Math.max(weekStart(Date.now()), Date.now() - 60_000)).toISOString();
  recordSpend(a!, builder, { amount: 12, unit: 'usd' }, at);
  const now = Date.now();
  const live = () => input({ now: Date.now(), spend: listSpend(fetchBus(a!)).records });

  const paused = buildReport(live(), policy, HUMANS, { spend: spendStatus(a!, fetchBus(a!), HUMANS, now) });
  assert.equal(paused.spend.paused, true);
  assert.equal(paused.needsYou[0]?.what, 'agent pickup is paused', 'first thing the human sees');
  assert.match(paused.needsYou[0]!.detail, /spend resume/);
  const text = renderReport([paused]);
  assert.match(text, /- This week: \$12\.00 of the \$10\.00 a week cap/);
  assert.match(text, /- Pickup is PAUSED: \$12\.00 spent of the \$10\.00 a week cap/);

  const lift = liftPause(a!, human);
  recordSpend(a!, builder, { amount: 3, unit: 'usd' }, new Date(Date.parse(lift.at) + 1).toISOString());
  const lifted = buildReport(live(), policy, HUMANS, { spend: spendStatus(a!, fetchBus(a!), HUMANS, Date.parse(lift.at) + 1000) });
  assert.equal(lifted.spend.paused, false);
  assert.deepEqual(lifted.spend.lift, { by: 'human', at: lift.at, spentSince: { usd: 3 } });
  assert.ok(!lifted.needsYou.some((n) => n.what === 'agent pickup is paused'));
  const after = renderReport([lifted]);
  assert.ok(after.includes(`- Pause lifted by human at ${lift.at}; $3.00 spent since`));
  assert.doesNotMatch(after, /PAUSED/);

  // A broken key shows as paused too, with what to fix.
  config(a!, 'spend: { weekly_cap: nope }\n');
  const broken = buildReport(live(), policy, HUMANS, { spend: spendStatus(a!, fetchBus(a!), HUMANS) });
  assert.equal(broken.spend.paused, true);
  assert.match(renderReport([broken]), /Pickup is PAUSED: lodestar\.yaml: spend is invalid/);
});

test('cli: while paused, next offers nothing, claim (with or without --steal) and quick refuse, check work says WAIT; held work and humans continue', () => {
  const { clones: [a, b] } = makeRemote(2);
  registerHuman(a!);
  for (const repo of [a!, b!]) config(repo, 'autonomy:\n  level: autopilot\nspend:\n  weekly_cap: 10\n');
  run(a!, ['hello', '--role', 'builder', '--id', 'builder-a']);
  run(a!, ['quick', 'something already under way']); // builder-a holds OPP-0002 before the cap is reached
  assert.match(run(b!, ['next'], AS_OTHER), /OPP-0001/);
  assert.match(run(b!, ['autonomy', 'check', 'work'], AS_OTHER), /^GO/);

  assert.match(run(a!, ['spend', 'record', '--amount', '6', '--unit', 'usd', '--opp', 'OPP-0002']), /recorded \$6\.00 on OPP-0002 from builder-a/);
  const tipped = run(a!, ['spend', 'record', '--amount', '4.5', '--unit', 'usd']);
  assert.match(tipped, /PAUSED: pickup is paused: \$10\.50 spent of the \$10\.00 a week cap/);
  assert.match(run(a!, ['spend']), /spend this week[^\n]*\$10\.50\n\s+weekly cap: \$10\.00 a week \(from lodestar\.yaml\)\n\s+PAUSED/);

  // next: says why, offers nothing, exits 0.
  const next = run(b!, ['next'], AS_OTHER);
  assert.match(next, /^PAUSED: pickup is paused: \$10\.50 spent of the \$10\.00 a week cap/);
  assert.match(next, /lodestar spend resume/);
  assert.doesNotMatch(next, /OPP-0001/);
  assert.doesNotMatch(run(b!, ['next', '--any'], AS_OTHER), /OPP-0001/);

  // claim, claim --steal, quick and the work check all refuse, with the same reason.
  for (const args of [['claim', 'OPP-0001'], ['claim', 'OPP-0001', '--steal'], ['quick', 'one more small thing'], ['autonomy', 'check', 'work'], ['autonomy', 'check', 'work', '--opp', 'OPP-0001']]) {
    assert.match(refused(b!, args, AS_OTHER), /pickup is paused: \$10\.50 spent of the \$10\.00 a week cap/, args.join(' '));
  }
  assert.match(refused(b!, ['autonomy', 'check', 'work'], AS_OTHER), /^WAIT \(work: auto, level autopilot\)/);
  assert.deepEqual(listClaims(fetchBus(a!)).map((c) => `${c.opp}:${c.agent}`), ['OPP-0002:builder-a'], 'nothing new was claimed');

  // Held work continues: heartbeat, re-claiming your own item, the work check for it, and release.
  assert.match(run(a!, ['heartbeat']), /heartbeat: OPP-0002/);
  assert.match(run(a!, ['claim', 'OPP-0002']), /claimed OPP-0002/);
  assert.match(run(a!, ['autonomy', 'check', 'work', '--opp', 'OPP-0002']), /^GO/);
  assert.match(run(a!, ['post', '--to', 'human', '--kind', 'fyi', 'still', 'working']), /./);
  run(a!, ['release', 'OPP-0002']);
  assert.deepEqual(listClaims(fetchBus(a!)), []);

  // An agent cannot raise the cap or lift the pause.
  for (const args of [['spend', 'cap', '1000'], ['spend', 'cap', '--clear'], ['spend', 'resume']]) {
    assert.match(refused(b!, args, AS_OTHER), /only a human can/, args.join(' '));
  }
  assert.deepEqual(fetchBus(a!).list('spend-control'), []);
  assert.match(refused(b!, ['claim', 'OPP-0001'], AS_OTHER), /pickup is paused/);

  // A human is not paused, and lifts it; then agents pick up again.
  assert.match(run(b!, ['next'], AS_HUMAN), /PAUSED for agents[\s\S]*OPP-0001/);
  const resumed = run(b!, ['spend', 'resume'], AS_HUMAN);
  assert.match(resumed, /pause lifted by human at [^\n]*; nothing spent since\n\s+pickup is open/);
  assert.match(refused(b!, ['spend', 'resume'], AS_HUMAN), /pickup is not paused/);
  assert.match(run(b!, ['next'], AS_OTHER), /OPP-0001/);
  assert.match(run(b!, ['claim', 'OPP-0001'], AS_OTHER), /claimed OPP-0001/);
});

test('cli: a human order does not lift the pause; the same order is honoured once a human resumes', () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  config(a!, 'autonomy:\n  level: manual\nspend:\n  weekly_cap: 1000\n  unit: tokens\n');
  run(a!, ['post', '--to', 'builder-a', '--kind', 'order', '--opp', 'OPP-0001', 'please', 'take', 'this'], AS_HUMAN);
  assert.match(run(a!, ['autonomy', 'check', 'work', '--opp', 'OPP-0001'], AS_BUILDER), /^GO .*human ordered this work/);

  run(a!, ['spend', 'record', '--amount', '50', '--unit', 'usd'], AS_BUILDER); // the other unit: does not count
  assert.match(run(a!, ['autonomy', 'check', 'work', '--opp', 'OPP-0001'], AS_BUILDER), /^GO/);
  run(a!, ['spend', 'record', '--amount', '1000', '--unit', 'tokens'], AS_BUILDER);

  const wait = refused(a!, ['autonomy', 'check', 'work', '--opp', 'OPP-0001'], AS_BUILDER);
  assert.match(wait, /^WAIT .*pickup is paused: 1,000 tokens spent of the 1,000 tokens a week cap/);
  assert.match(wait, /a human `order` does not change that/);
  assert.match(refused(a!, ['claim', 'OPP-0001'], AS_BUILDER), /pickup is paused/);
  assert.deepEqual(listClaims(fetchBus(a!)), []);

  // The human raises the cap on the bus instead of lifting: also theirs alone.
  assert.match(run(a!, ['spend', 'cap', '5000', '--unit', 'tokens'], AS_HUMAN), /weekly cap: 5,000 tokens a week \(set by human at /);
  assert.match(run(a!, ['claim', 'OPP-0001'], AS_BUILDER), /claimed OPP-0001/);
  assert.match(run(a!, ['spend', 'cap', '--clear'], AS_HUMAN), /weekly cap: 1,000 tokens a week \(from lodestar\.yaml\)\n\s+PAUSED/);
});

test('cli: an invalid spend key fails validate and pauses pickup; spend record checks its input', () => {
  const { clones: [a] } = makeRemote(1);
  config(a!, 'autonomy:\n  level: autopilot\nspend:\n  weekly_cap: plenty\n');
  assert.match(refused(a!, ['validate']), /lodestar\.yaml: spend is invalid/);
  assert.match(run(a!, ['next'], AS_BUILDER), /^PAUSED: pickup is paused: lodestar\.yaml: spend is invalid/);
  assert.match(refused(a!, ['claim', 'OPP-0001'], AS_BUILDER), /pickup is paused: lodestar\.yaml: spend is invalid/);
  assert.match(refused(a!, ['autonomy', 'check', 'work'], AS_BUILDER), /^WAIT .*spend is invalid/);
  assert.match(refused(a!, ['spend', 'resume'], AS_HUMAN), /a lift cannot stand in for settings that cannot be read/);

  config(a!, 'autonomy:\n  level: autopilot\n');
  assert.match(run(a!, ['validate']), /^ok/);
  for (const args of [['spend', 'record', '--unit', 'usd'], ['spend', 'record', '--amount', '0', '--unit', 'usd'], ['spend', 'record', '--amount', 'abc', '--unit', 'usd']]) {
    assert.match(refused(a!, args, AS_BUILDER), /--amount takes a number above 0/);
  }
  assert.match(refused(a!, ['spend', 'record', '--amount', '5'], AS_BUILDER), /--unit is required/);
  assert.match(refused(a!, ['spend', 'record', '--amount', '5', '--unit', 'eur'], AS_BUILDER), /--unit must be one of: usd, tokens/);
  assert.match(refused(a!, ['spend', 'record', '--amount', '5', '--unit', 'usd', '--opp', 'OPP-1'], AS_BUILDER), /--opp must look like/);
  assert.match(refused(a!, ['spend', 'cap', '-3'], AS_HUMAN), /./);
  assert.match(run(a!, ['spend'], AS_BUILDER), /spend this week[^\n]*: nothing\n\s+weekly cap: none set/);
});

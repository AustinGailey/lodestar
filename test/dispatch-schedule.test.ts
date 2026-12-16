/**
 * The dispatch scheduler (OPP-0071, decision 0028): `dispatch enabled`, the hosted workflow's
 * shape (dry runs only, inert until a human turns it on), passes that must launch nothing, and
 * the one-line summary a scheduler writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { fetchBus } from '../src/bus/bus.ts';
import type { Agent } from '../src/bus/agents.ts';
import { listEvents } from '../src/bus/events.ts';
import { recordSpend, setCap } from '../src/bus/spend.ts';
import { git } from '../src/git.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { DEFAULT_DISPATCH, dispatchState, type DispatchConfig } from '../src/dispatch/config.ts';
import { PASS_LINE_MAX, dispatchPass, passLine, type PassResult } from '../src/dispatch/dispatch.ts';
import { DISPATCH_CMD_ENV, type Launcher } from '../src/dispatch/launcher.ts';
import { listSlots, type DispatchPlan } from '../src/dispatch/plan.ts';
import { makeRemote, registerHuman } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
const workflowFile = join(root, '.github', 'workflows', 'dispatch.yml');

const dispatcher: Agent = { id: 'builder-dsch', role: 'builder' };
const human: Agent = { id: 'human', role: 'human' };
const on = (maxAgents: number): DispatchConfig => ({ ...DEFAULT_DISPATCH, maxAgents });
const five = [1, 2, 3, 4, 5].map((n) =>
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
  }),
);

/** A live (non-dry-run) launcher that must never be called: it counts, then throws. */
class ThrowingLauncher implements Launcher {
  readonly dryRun = false;
  calls = 0;
  async launch(): Promise<never> {
    this.calls++;
    throw new Error('launcher must not be called');
  }
}

const run = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const k of ['LODESTAR_AGENT', 'LODESTAR_ROLE', DISPATCH_CMD_ENV, 'GITHUB_STEP_SUMMARY']) if (!(k in extra)) delete env[k];
  return spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env, encoding: 'utf8' });
};

// ── dispatch enabled ──────────────────────────────────────────────────────────────────────────

test('dispatch enabled: lodestar.yaml only, fail closed with a one-line reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-enabled-'));
  // A git repo with no remote at all: anything that touched the bus would fail here.
  git(dir, ['init', '--quiet', '-b', 'main', dir]);
  const yaml = (text: string) => writeFileSync(join(dir, 'lodestar.yaml'), text);

  assert.deepEqual(dispatchState(dir).on, false, 'no lodestar.yaml: off');
  yaml('autonomy:\n  level: full\n');
  assert.match(dispatchState(dir).reason, /max_agents is 0 or not set/);
  yaml('dispatch:\n  max_agents: 0\n');
  assert.equal(dispatchState(dir).on, false);
  yaml('dispatch:\n  max_agents: many\n');
  const invalid = dispatchState(dir);
  assert.equal(invalid.on, false);
  assert.match(invalid.reason, /could not be read as dispatch settings \(.*dispatch is invalid/);
  yaml('dispatch: [unclosed\n  max_agents: 3\n');
  assert.equal(dispatchState(dir).on, false, 'a file that does not parse is off');
  assert.doesNotMatch(dispatchState(dir).reason, /\n/);
  yaml('dispatch:\n  max_agents: 2\n');
  assert.deepEqual(dispatchState(dir), { on: true, reason: 'dispatch.max_agents is 2 in lodestar.yaml' });

  // The command needs no identity and no bus, and says on/off first.
  const r = run(dir, ['dispatch', 'enabled']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'on: dispatch.max_agents is 2 in lodestar.yaml');
  yaml('dispatch:\n  max_agents: -4\n');
  const bad = run(dir, ['dispatch', 'enabled']);
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stdout, /^off: lodestar\.yaml could not be read as dispatch settings/);
  assert.equal(bad.stdout.trim().split('\n').length, 1);
  assert.match(run(dir, ['dispatch', 'enabled', 'extra']).stderr, /takes no arguments/);
});

test('dispatch enabled: this repo says off', () => {
  assert.equal(dispatchState(root).on, false);
  const r = run(root, ['dispatch', 'enabled']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'off: dispatch.max_agents is 0 or not set in lodestar.yaml');
});

// ── the hosted workflow ───────────────────────────────────────────────────────────────────────

test('workflow: dry runs only, main only, inert until the variable is on, no secrets, read-only', () => {
  const text = readFileSync(workflowFile, 'utf8');
  const wf = YAML.parse(text) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    concurrency: { group: string; 'cancel-in-progress': boolean };
    jobs: Record<string, { if: string; 'runs-on': string; needs?: string; permissions: Record<string, string>; steps: { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }[] }>;
  };

  // Triggers: the schedule and a manual run, nothing a PR or comment can start.
  assert.deepEqual(Object.keys(wf.on).sort(), ['schedule', 'workflow_dispatch']);
  assert.deepEqual(wf.on.schedule, [{ cron: '7,37 * * * *' }]);
  for (const t of ['pull_request', 'pull_request_target', 'issue_comment', 'workflow_run', 'push']) assert.ok(!text.includes(`${t}:`), `no ${t} trigger`);
  assert.deepEqual(wf.concurrency, { group: 'dispatch', 'cancel-in-progress': false });

  // No secret and no launch command anywhere; the token is read-only everywhere.
  assert.ok(!text.includes('secrets.'), 'no secrets. reference');
  assert.ok(!text.includes(DISPATCH_CMD_ENV) && !text.includes('LODESTAR_DISPATCH_ENV_'), 'no launch command');
  assert.deepEqual(wf.permissions, { contents: 'read' });

  assert.deepEqual(Object.keys(wf.jobs).sort(), ['gate', 'pass']);
  for (const [name, job] of Object.entries(wf.jobs)) {
    assert.ok(job.if.startsWith("github.ref == 'refs/heads/main' && vars.LODESTAR_DISPATCH == 'on'"), `${name}: main only, and only with the variable on`);
    assert.equal(job['runs-on'], 'ubuntu-latest', `${name}: a hosted runner, never one chosen by a variable`);
    assert.deepEqual(job.permissions, { contents: 'read' }, `${name}: read-only`);
    const checkouts = job.steps.filter((s) => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkouts.length, 1);
    assert.equal(checkouts[0]!.with?.['persist-credentials'], false, `${name}: no token left in the checkout`);
  }

  // The gate asks `dispatch enabled`; the pass needs its answer and only ever dry-runs.
  assert.ok(wf.jobs.gate!.steps.some((s) => s.run?.includes('npx lodestar dispatch enabled')));
  assert.equal(wf.jobs.pass!.needs, 'gate');
  assert.match(wf.jobs.pass!.if, /needs\.gate\.outputs\.enabled == 'true'$/);
  const runs = wf.jobs.pass!.steps.filter((s) => s.run?.includes('lodestar dispatch'));
  assert.equal(runs.length, 1);
  assert.match(runs[0]!.run!, /^npx lodestar dispatch --dry-run --summary-line$/);
  assert.deepEqual(runs[0]!.env, { LODESTAR_AGENT: 'builder-dsch', LODESTAR_ROLE: 'builder' });
});

// ── passes that must launch nothing ───────────────────────────────────────────────────────────

test('a live pass launches nothing and writes nothing: at max_agents 0, under a spend pause, at manual with no order', async () => {
  const { clones: [a] } = makeRemote(1);
  // A bus with something on it, so "unchanged" means the same commit, not just "still empty".
  registerHuman(a!);
  setCap(a!, human, { weekly_cap: 500, unit: 'usd' });
  const check = async (label: string, config: DispatchConfig, blocked: RegExp | null) => {
    const before = fetchBus(a!).commit;
    assert.ok(before);
    const launcher = new ThrowingLauncher();
    const r = await dispatchPass(a!, dispatcher, launcher, { config, opps: five });
    assert.equal(launcher.calls, 0, `${label}: the launcher was not called`);
    assert.deepEqual([r.launched.length, r.failed.length, r.freed.length], [0, 0, 0], label);
    if (blocked) assert.match(r.plan.blocked ?? '', blocked, label);
    assert.equal(fetchBus(a!).commit, before, `${label}: the bus is unchanged`);
    assert.deepEqual(listSlots(fetchBus(a!)), [], label);
    return r;
  };

  await check('max_agents 0', on(0), /dispatch is off/);

  recordSpend(a!, { id: 'builder-a', role: 'builder' }, { amount: 600, unit: 'usd' });
  await check('spend pause', on(2), /pickup is paused/);
  setCap(a!, human, { weekly_cap: 5000, unit: 'usd' });

  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: manual\n');
  const manual = await check('manual, no order', on(2), null);
  assert.equal(manual.plan.waiting.length, five.length);
  assert.ok(manual.plan.waiting.every((w) => /manual/.test(w.reason)));
  assert.ok(!listEvents(fetchBus(a!)).some((e) => /dispatch/.test(e.title)));
});

// ── the summary line ──────────────────────────────────────────────────────────────────────────

const plan = (over: Partial<DispatchPlan> = {}): DispatchPlan => ({ limit: 2, live: { claims: 0, starting: 0 }, launchedToday: 0, maxPerDay: 20, room: 2, launches: [], waiting: [], ...over });
const result = (over: Partial<PassResult> = {}): PassResult => ({ dryRun: false, plan: plan(), launched: [], failed: [], freed: [], ...over });

test('summary line: counts and item ids only, one line, capped; the launcher error never appears', () => {
  const secret = 'spawn /home/someone/private-client/launch ENOENT\n::error::injected\u0007';
  const line = passLine(
    result({
      launched: [{ opp: 'OPP-0001', agentId: 'builder-abcd', via: 'selected', sessionRef: 'pid:4242' }],
      failed: [{ opp: 'OPP-0002', error: secret }],
      freed: [{ opp: 'OPP-0003', agent: 'builder-ef01', failures: 1 }],
      plan: plan({ waiting: [{ opp: 'OPP-0004', reason: 'free text from somewhere' }] }),
    }),
  );
  assert.equal(line, 'dispatch: launched 1 (OPP-0001), failed 1 (OPP-0002), waiting 1, freed 1 (OPP-0003), limit 2');
  for (const leak of ['private-client', 'ENOENT', '::error::', 'pid:4242', 'builder-abcd', 'free text']) assert.ok(!line.includes(leak), leak);

  assert.equal(passLine(result({ plan: plan({ limit: 0, blocked: 'dispatch is off: dispatch.max_agents is 0 or not set in lodestar.yaml' }) })), 'dispatch: nothing launched, off');
  assert.equal(passLine(result({ plan: plan({ limit: 0, blocked: 'this pass was limited to 0 sessions' }) })), 'dispatch: nothing launched, limited to 0 sessions');
  assert.equal(passLine(result({ plan: plan({ blocked: 'pickup is paused: $60.00 spent of the $50.00 a week cap' }) })), 'dispatch: nothing launched, paused by the weekly spend cap');
  assert.match(passLine(result({ dryRun: true })), /^dispatch: dry run, would launch 0,/);

  const many = Array.from({ length: 200 }, (_, i) => ({ opp: `OPP-${String(i).padStart(4, '0')}`, error: 'x' }));
  const long = passLine(result({ failed: many }));
  assert.ok(long.length <= PASS_LINE_MAX && !/[\n\r]/.test(long));
});

test('cli --summary-line: a failed launch is one line in the run summary and exit 1, with no launcher detail anywhere', () => {
  const { clones: [a] } = makeRemote(1);
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: guided\ndispatch:\n  max_agents: 1\n');
  const summary = join(mkdtempSync(join(tmpdir(), 'lodestar-summary-')), 'summary.md');
  writeFileSync(summary, '');
  const missing = '/nonexistent/private-path/launch-session';
  const env = { LODESTAR_AGENT: 'builder-dsch', LODESTAR_ROLE: 'builder', [DISPATCH_CMD_ENV]: missing, GITHUB_STEP_SUMMARY: summary };

  const r = run(a!, ['dispatch', '--summary-line'], env);
  assert.equal(r.status, 1, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.at(-1), 'dispatch: launched 0, failed 1 (OPP-0001), waiting 0, freed 0, limit 1');
  assert.equal(readFileSync(summary, 'utf8'), `${lines.at(-1)}\n`);
  for (const out of [r.stdout, r.stderr, readFileSync(summary, 'utf8')]) assert.ok(!out.includes('private-path') && !out.includes('ENOENT'));
  assert.match(r.stderr, /failed to start a session for OPP-0001: the launch command did not start \(its error is not shown\)/);
  const json = run(a!, ['dispatch', '--json'], env);
  assert.ok(!json.stdout.includes('private-path') && !json.stdout.includes('ENOENT'), '--json does not carry it either');

  // Off: the line says so and the exit is 0.
  writeFileSync(join(a!, 'lodestar.yaml'), 'dispatch:\n  max_agents: 0\n');
  const off = run(a!, ['dispatch', '--dry-run', '--summary-line'], { ...env, GITHUB_STEP_SUMMARY: summary });
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout.trim().split('\n').at(-1), 'dispatch: nothing launched, off');
});

// ── the guide ─────────────────────────────────────────────────────────────────────────────────

test('docs: the cron setup and how to stop it', () => {
  const guide = readFileSync(join(root, 'docs', 'dispatch.md'), 'utf8');
  const start = guide.indexOf('\n## Running it on a timer\n');
  assert.ok(start >= 0);
  const section = guide.slice(start, guide.indexOf('\n## ', start + 1));
  for (const must of ['flock -n', 'git checkout -q --detach origin/main', 'LODESTAR_AGENT=builder-dsch', 'inherits the cron environment', 'lodestar dispatch enabled', 'LODESTAR_DISPATCH']) {
    assert.ok(section.includes(must), `the section has \`${must}\``);
  }
  const autonomy = readFileSync(join(root, 'docs', 'autonomy.md'), 'utf8');
  assert.match(autonomy, /Dispatch on a timer.*remove the cron line, unset the repository variable `LODESTAR_DISPATCH`, or set `dispatch\.max_agents: 0`/);
  assert.ok(readFileSync(join(root, 'docs', 'decisions', '0028-dispatch-scheduler.md'), 'utf8').includes('dry run'));
});

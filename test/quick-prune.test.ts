import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { fetchBus } from '../src/bus/bus.ts';
import { ensureRegistered, listAgents } from '../src/bus/agents.ts';
import { listClaims } from '../src/bus/claims.ts';
import { loadMatrix } from '../src/matrix/load.ts';
import { quickItem, quickTitle } from '../src/matrix/quick.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { planPrune, prune, type BranchHost, type BranchInfo, type PullInfo } from '../src/branches/prune.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');

// The caller's identity must not reach these tests: an agent runs the suite with LODESTAR_AGENT
// set, and it wins over a clone's agent.json, in the child CLI and in this process alike.
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

function run(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('quick: from a cold start it registers, reserves an id, writes a valid item and claims it', () => {
  const { clones: [a] } = makeRemote(1);
  const out = run(a!, ['quick', 'Fix the typo in the README heading']);
  assert.match(out, /registered builder-[0-9a-f]{4} \(builder\)/);
  assert.match(out, /claimed OPP-0002; wrote matrix\/opportunities\/OPP-0002\.yaml\. Work on branch: opp\/OPP-0002-fix-the-typo-in-the-readme-heading/);

  const { opportunities, errors } = loadMatrix(a!);
  assert.deepEqual(errors, []);
  const opp = opportunities.find((o) => o.id === 'OPP-0002')!;
  assert.equal(opp.status, 'scored');
  assert.equal(opp.agent_mode, 'autonomous');
  assert.deepEqual(opp.acceptance, ['Fix the typo in the README heading']);

  const view = fetchBus(a!);
  const me = JSON.parse(readFileSync(join(a!, '.lodestar', 'agent.json'), 'utf8')) as { id: string };
  assert.deepEqual(listAgents(view).map((x) => x.id), [me.id]);
  const [c] = listClaims(view);
  assert.equal(c?.opp, 'OPP-0002');
  assert.equal(c?.agent, me.id);
  assert.equal(c?.branch, 'opp/OPP-0002-fix-the-typo-in-the-readme-heading');
  assert.ok(view.exists('ids/OPP-0002'), 'the id is reserved on the bus');
});

test('quick: a registered session keeps its identity, and two sessions never share an id', () => {
  const { clones: [a, b] } = makeRemote(2);
  run(a!, ['hello', '--role', 'builder', '--id', 'builder-a']);
  const first = run(a!, ['quick', 'first one-off']);
  assert.doesNotMatch(first, /registered/);
  // An identity from the environment that the bus has not seen: recorded there, no local file written.
  const second = run(b!, ['quick', 'second one-off', '--type', 'automation', '--pillar', 'governance'], { LODESTAR_AGENT: 'builder-b', LODESTAR_ROLE: 'builder' });
  assert.match(second, /registered builder-b \(builder\)/);
  assert.match(second, /claimed OPP-0003/);
  assert.equal(existsSync(join(b!, '.lodestar', 'agent.json')), false);
  const view = fetchBus(a!);
  assert.deepEqual(listClaims(view).map((c) => [c.opp, c.agent]).sort(), [['OPP-0002', 'builder-a'], ['OPP-0003', 'builder-b']]);
  assert.deepEqual(listAgents(view).map((x) => x.id).sort(), ['builder-a', 'builder-b']);
  const item = YAML.parse(readFileSync(join(b!, 'matrix', 'opportunities', 'OPP-0003.yaml'), 'utf8')) as { type: string; pillar: string };
  assert.deepEqual([item.type, item.pillar], ['automation', 'governance']);
  assert.equal(ensureRegistered(a!, view).registered, false, 'nothing to write once registered');
});

test('the quick tests pass when the caller has an agent identity in its environment', () => {
  // Rerun the test above the way an agent session does. Its last check reads the identity in this
  // process, so an inherited LODESTAR_AGENT used to stand in for builder-a and fail it.
  const self = fileURLToPath(import.meta.url);
  // Without NODE_TEST_CONTEXT the child reports for itself instead of to this runner.
  const { NODE_TEST_CONTEXT: _c, ...base } = process.env;
  const out = execFileSync(process.execPath, ['--import', tsx, '--test-name-pattern', '^quick: a registered session keeps its identity', self], {
    env: { ...base, LODESTAR_AGENT: 'builder-outside', LODESTAR_ROLE: 'builder' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(out, /^# pass 1$/m);
  assert.match(out, /^# fail 0$/m);
});

test('quick: refuses an empty ask or an unknown type without touching the bus', () => {
  const { clones: [a] } = makeRemote(1);
  assert.throws(() => run(a!, ['quick']), /quick requires what you are doing/);
  assert.throws(() => run(a!, ['quick', 'something', '--type', 'nope']), /--type must be one of/);
  assert.equal(fetchBus(a!).commit, null);
  assert.equal(existsSync(join(a!, '.lodestar', 'agent.json')), false);
});

test('quick: where a human assigns work it refuses, and writes nothing', () => {
  const { clones: [a, b] } = makeRemote(2);
  for (const dir of [a!, b!]) writeFileSync(join(dir, 'lodestar.yaml'), 'autonomy:\n  level: manual\n');
  // Cold start: no identity, no item, no claim, and the bus is never created.
  assert.throws(() => run(a!, ['quick', 'Fix the typo']), /automation level manual: a human assigns work here[\s\S]*`order`/);
  assert.equal(fetchBus(a!).commit, null);
  assert.equal(existsSync(join(a!, '.lodestar', 'agent.json')), false);
  assert.equal(existsSync(join(a!, 'matrix', 'opportunities', 'OPP-0002.yaml')), false);
  // A registered builder is refused too: no id reserved, no claim.
  run(b!, ['hello', '--role', 'builder', '--id', 'builder-b']);
  assert.throws(() => run(b!, ['quick', 'Fix the typo']), /a human assigns work here/);
  const view = fetchBus(b!);
  assert.deepEqual(listClaims(view), []);
  assert.equal(view.exists('ids/OPP-0002'), false);
  assert.equal(existsSync(join(b!, 'matrix', 'opportunities', 'OPP-0002.yaml')), false);
});

test('a quick item finishes like any other: done needs only actuals', () => {
  const long = `${'word '.repeat(40)}\nsecond line`;
  assert.equal(quickTitle(long).length, 80);
  assert.doesNotMatch(quickTitle(long), /\n/);
  const item = quickItem('OPP-0009', 'Bump the copyright year', 'builder-a');
  assert.deepEqual(item.source, ['quick:builder-a']);
  const done = Opportunity.safeParse({ ...item, status: 'done', actuals: { effort: 1, completed_at: '2026-12-15', pr: '#1' } });
  assert.ok(done.success, 'scores and acceptance are already there');
});

const pull = (number: number, branch: string, sha: string, state: 'open' | 'merged' | 'closed'): PullInfo => ({ number, branch, sha, open: state === 'open', merged: state === 'merged' });

test('planPrune deletes only branches whose PR merged, and keeps anything that may be in use', () => {
  const branches: BranchInfo[] = [
    { name: 'main', sha: 'm1' },
    { name: 'lodestar-bus', sha: 'b1' },
    { name: 'opp/merged', sha: 's1' },
    { name: 'opp/open', sha: 's2' },
    { name: 'opp/closed-unmerged', sha: 's3' },
    { name: 'opp/no-pr', sha: 's4' },
    { name: 'opp/reused', sha: 's6' },
    { name: 'opp/claimed', sha: 's7' },
    { name: 'opp/moved', sha: 's9' },
    { name: 'release', sha: 's10', protected: true },
  ];
  const pulls = [
    pull(1, 'opp/merged', 's1', 'merged'),
    pull(2, 'opp/open', 's2', 'open'),
    pull(3, 'opp/closed-unmerged', 's3', 'closed'),
    pull(4, 'opp/reused', 's5', 'merged'),
    pull(5, 'opp/reused', 's6', 'open'),
    pull(6, 'opp/claimed', 's7', 'merged'),
    pull(7, 'opp/moved', 's8', 'merged'),
    pull(8, 'release', 's10', 'merged'),
    // A release PR whose head was the default branch, and one from the bus: never deleted.
    pull(9, 'main', 'm1', 'merged'),
    pull(10, 'lodestar-bus', 'b1', 'merged'),
    pull(11, 'gone', 's11', 'merged'),
  ];
  const plan = planPrune({ branches, pulls, defaultBranch: 'main', busBranch: 'lodestar-bus', claimed: ['opp/claimed'] });
  assert.deepEqual(plan.delete, [{ branch: 'opp/merged', pr: 1 }]);
  assert.deepEqual(
    Object.fromEntries(plan.keep.map((k) => [k.branch, k.reason])),
    {
      'lodestar-bus': 'it is the bus branch',
      main: 'it is the default branch',
      'opp/claimed': 'a claim on the bus names it',
      'opp/moved': 'it has moved since PR #7 merged',
      'opp/reused': 'PR #5 is open',
      release: 'it is protected',
    },
  );
});

function fakeHost(over: Partial<BranchHost> = {}) {
  const deleted: string[] = [];
  const host: BranchHost = {
    defaultBranch: async () => 'main',
    branches: async () => [{ name: 'main', sha: 'm' }, { name: 'opp/a', sha: 'a' }, { name: 'opp/b', sha: 'b' }, { name: 'opp/c', sha: 'c' }],
    pulls: async () => [pull(1, 'opp/a', 'a', 'merged'), pull(2, 'opp/b', 'b', 'merged'), pull(3, 'opp/c', 'c', 'open')],
    deleteBranch: async (name) => void deleted.push(name),
    ...over,
  };
  return { host, deleted };
}

test('prune --dry-run lists and deletes nothing; without it the merged branches go', async () => {
  const dry = fakeHost();
  const listed = await prune(dry.host, { busBranch: 'lodestar-bus', claimed: [], dryRun: true });
  assert.deepEqual(listed.delete.map((d) => d.branch), ['opp/a', 'opp/b']);
  assert.deepEqual(dry.deleted, []);

  const real = fakeHost();
  const done = await prune(real.host, { busBranch: 'lodestar-bus', claimed: ['opp/b'] });
  assert.deepEqual(real.deleted, ['opp/a']);
  assert.deepEqual(done.delete, [{ branch: 'opp/a', pr: 1 }]);
  assert.deepEqual(done.keep.map((k) => k.branch), ['opp/b']);
});

test('prune reports a refused deletion and carries on with the rest', async () => {
  const gone: string[] = [];
  const { host } = fakeHost({
    deleteBranch: async (name) => {
      if (name === 'opp/a') throw new Error('GitHub DELETE: 422 Reference does not exist');
      gone.push(name);
    },
  });
  const result = await prune(host, { busBranch: 'lodestar-bus', claimed: [] });
  assert.deepEqual(gone, ['opp/b']);
  assert.deepEqual(result.delete.map((d) => d.branch), ['opp/b']);
  assert.deepEqual(result.failed, [{ branch: 'opp/a', error: 'GitHub DELETE: 422 Reference does not exist' }]);
});

test('branches prune needs a token before it does anything', () => {
  const { clones: [a] } = makeRemote(1);
  assert.throws(() => run(a!, ['branches', 'prune', '--dry-run'], { GITHUB_TOKEN: '', GITHUB_REPOSITORY: '' }), /GITHUB_TOKEN is required/);
  assert.throws(() => run(a!, ['branches']), /usage: lodestar branches prune/);
});

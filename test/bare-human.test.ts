import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BusConflict, fetchBus, transact } from '../src/bus/bus.ts';
import { humansOf, identityOf, requireHuman, type Agent } from '../src/bus/agents.ts';
import { assign, listClaims, recall } from '../src/bus/claims.ts';
import { liftPause, listControls, setCap } from '../src/bus/spend.ts';
import { listOverrides, setLevel } from '../src/autonomy/policy.ts';
import { listHeadings, setHeading } from '../src/matrix/heading.ts';
import { resetSlot } from '../src/dispatch/dispatch.ts';
import { slotJson, slotPath } from '../src/dispatch/plan.ts';
import { listMessages } from '../src/bus/messages.ts';
import { makeRemote } from './helpers.ts';

// Decision 0061: the bare id "human" is a message address, not an identity. It counts as a human
// only once something registers it with the human role, like any other id.

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');

// The caller's identity must not reach these tests (see quick-prune.test.ts).
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

const bare: Agent = { id: 'human', role: 'human' };
const stranger: Agent = { id: 'nobody-dddd', role: 'human' };

function run(cwd: string, args: string[], env: Record<string, string>): { code: number; out: string; err: string } {
  try {
    const out = execFileSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, out, err: '' };
  } catch (e) {
    const x = e as { status: number; stdout: string; stderr: string };
    return { code: x.status, out: x.stdout, err: x.stderr };
  }
}

/** Put a presence record on the bus, as `hello` would, without touching the clone's local identity. */
function register(repo: string, agent: Agent) {
  const now = new Date().toISOString();
  const record = { id: agent.id, role: agent.role, startedAt: now, lastSeenAt: now, readCursor: null };
  transact(repo, `hello: ${agent.id}`, identityOf(agent), () => [{ path: `agents/${agent.id}.json`, content: JSON.stringify(record, null, 2) + '\n' }]);
}

/** Every human-only write, each with a reader that shows whether it wrote anything. */
const writers: { name: string; write: (repo: string, who: Agent) => unknown; count: (repo: string) => number }[] = [
  { name: 'heading set', write: (r, who) => setHeading(r, who, { pillars: ['golden-path'] }), count: (r) => listHeadings(fetchBus(r), new Set(['human', 'nobody-dddd'])).length },
  { name: 'spend cap', write: (r, who) => setCap(r, who, { weekly_cap: 10, unit: 'usd' }), count: (r) => listControls(fetchBus(r), new Set(['human', 'nobody-dddd'])).records.length },
  { name: 'spend resume', write: (r, who) => liftPause(r, who), count: (r) => listControls(fetchBus(r), new Set(['human', 'nobody-dddd'])).records.length },
  { name: 'autonomy set', write: (r, who) => setLevel(r, who, { level: 'autopilot' }), count: (r) => listOverrides(fetchBus(r), new Set(['human', 'nobody-dddd'])).length },
  { name: 'assign', write: (r, who) => assign(r, who, 'OPP-0001', 'builder-a', 'opp/OPP-0001-x'), count: (r) => listClaims(fetchBus(r)).length },
  { name: 'recall', write: (r, who) => recall(r, who, 'OPP-0002'), count: (r) => 1 - listClaims(fetchBus(r)).filter((c) => c.opp === 'OPP-0002').length },
  { name: 'dispatch reset', write: (r, who) => resetSlot(r, who, 'OPP-0003'), count: (r) => (fetchBus(r).exists(slotPath('OPP-0003')) ? 0 : 1) },
];

test('humansOf: the bare id "human" counts only once it is registered as a human', () => {
  const { clones: [a] } = makeRemote(1);
  assert.deepEqual([...humansOf(null)], [], 'no bus: no humans, not even "human"');
  register(a!, { id: 'builder-a', role: 'builder' });
  assert.deepEqual([...humansOf(fetchBus(a!))], []);
  register(a!, { id: 'austin', role: 'human' });
  assert.deepEqual([...humansOf(fetchBus(a!))], ['austin']);
  register(a!, bare);
  assert.deepEqual([...humansOf(fetchBus(a!))].sort(), ['austin', 'human']);
});

test('requireHuman: the declared role is not enough, and the bare id gets no pass', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, { id: 'austin', role: 'human' });
  const view = fetchBus(a!);
  assert.throws(() => requireHuman(view, { id: 'builder-a', role: 'builder' }, 'do it'), (e: Error) => e instanceof BusConflict && /^only a human can do it$/.test(e.message));
  for (const who of [bare, stranger]) {
    assert.throws(() => requireHuman(view, who, 'do it'), (e: Error) => e instanceof BusConflict && e.message.includes(`${who.id} declares the human role but is not registered as a human`) && e.message.includes(`lodestar hello --role human --id ${who.id}`));
  }
  assert.doesNotThrow(() => requireHuman(view, { id: 'austin', role: 'human' }, 'do it'));
});

test('every human-only write refuses the bare id and an unregistered id, writes nothing, and works once registered', () => {
  const { clones: [a] } = makeRemote(1);
  const now = new Date().toISOString();
  // Something for recall and the dispatch reset to act on.
  transact(a!, 'seed', identityOf({ id: 'seed', role: 'builder' }), () => [
    { path: 'claims/OPP-0002.json', content: JSON.stringify({ opp: 'OPP-0002', agent: 'builder-b', branch: 'opp/OPP-0002-x', claimedAt: now, heartbeatAt: now }) + '\n' },
    { path: slotPath('OPP-0003'), content: slotJson({ opp: 'OPP-0003', failures: 0 }) },
  ]);
  for (const { name, write, count } of writers) {
    const before = count(a!);
    for (const who of [bare, stranger]) {
      assert.throws(() => write(a!, who), (e: Error) => e instanceof BusConflict && e.message.includes('not registered as a human'), `${name} as ${who.id}`);
      assert.equal(count(a!), before, `${name} as ${who.id} wrote nothing`);
    }
  }
  register(a!, bare);
  for (const { name, write, count } of writers) {
    const before = count(a!);
    write(a!, bare);
    assert.equal(count(a!), before + 1, `${name} as the registered "human"`);
  }
});

test('cli: heading set and spend cap refuse the bare id "human"; --to human still delivers', () => {
  const { clones: [a] } = makeRemote(1);
  const asBare = { LODESTAR_AGENT: 'human', LODESTAR_ROLE: 'human' };
  const heading = run(a!, ['heading', 'set', '--pillar', 'golden-path'], asBare);
  assert.equal(heading.code, 1);
  assert.match(heading.err, /only a human can set the heading: human declares the human role but is not registered/);
  const cap = run(a!, ['spend', 'cap', '5'], asBare);
  assert.equal(cap.code, 1);
  assert.match(cap.err, /only a human can set the spend cap: human declares the human role but is not registered/);
  assert.equal(listHeadings(fetchBus(a!), new Set(['human'])).length, 0);
  assert.equal(listControls(fetchBus(a!), new Set(['human'])).records.length, 0);

  // The address is unchanged: a builder's message to `human` is delivered as before.
  const sent = run(a!, ['post', '--to', 'human', '--kind', 'question', 'which way?'], { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' });
  assert.equal(sent.code, 0, sent.err);
  assert.deepEqual(listMessages(fetchBus(a!)).map((m) => m.to), [['human']]);
});

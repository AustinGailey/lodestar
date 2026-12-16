/**
 * Decision 0048: a presence record whose role alone cannot be read makes the role of the id it is
 * about unknown, not every role. A question about any other id gets the answer a repaired bus would
 * give whatever role the record held; a question about that id, or one that reads the whole list,
 * refuses as before. A record that does not parse (or names no id) still refuses everything.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BusView, fetchBus, transact, type Change } from '../src/bus/bus.ts';
import { humansOf, identityOf, reviewersOf, rolesOf, RoleSet, RoleUnknown, ROLES, type Agent, type Role } from '../src/bus/agents.ts';
import { humansOf as panelHumansOf } from '../src/warroom/settings.ts';
import { newMessage, post, thread, type Message } from '../src/bus/messages.ts';
import { currentPolicy, listOverrides, planVerdict, resolve, setLevel, workVerdict } from '../src/autonomy/policy.ts';
import { currentHeading, listHeadings, setHeading } from '../src/matrix/heading.ts';
import { listControls, recordSpend, setCap, spendStatus } from '../src/bus/spend.ts';
import { isHumanActor, legalCleared, sendVerdict } from '../src/publish/rules.ts';
import { parsePublish } from '../src/publish/config.ts';
import { openAsks } from '../src/warroom/model.ts';
import { planClaims, reap } from '../src/bus/reaper.ts';
import { claim, type Claim } from '../src/bus/claims.ts';
import { queuePost, decidePost, recordLegal, listPosts, type QueuedPost } from '../src/bus/posts.ts';
import { runDue } from '../src/publish/run.ts';
import { readLive } from '../src/warroom/sources.ts';
import type { PostingAdapter } from '../src/channels/types.ts';
import { makeRemote } from './helpers.ts';

const T0 = '2026-12-01T00:00:00.000Z';
const presence = (id: string, role: unknown) => JSON.stringify({ id, role, startedAt: T0, lastSeenAt: T0, readCursor: null });
const unknownRole = (id: string) => JSON.stringify({ id, startedAt: T0, lastSeenAt: T0, readCursor: null });
const isUnknown = (...paths: string[]) => (e: unknown) => e instanceof RoleUnknown && /cannot tell who is a human or a reviewer/.test(e.message) && paths.every((p) => e.message.includes(p));

/** A bus in memory: the real readers, no git. */
class MemView extends BusView {
  constructor(readonly files: Record<string, string>) {
    super(join(tmpdir(), 'lodestar-no-such-repo'), 'mem');
  }
  override read(path: string): string | null {
    return Object.hasOwn(this.files, path) ? this.files[path]! : null;
  }
  override list(dir: string): string[] {
    return Object.keys(this.files).filter((p) => p.startsWith(`${dir}/`)).sort();
  }
}

const base = (): Record<string, string> => ({
  'agents/hank.json': presence('hank', 'human'),
  'agents/reviewer-r.json': presence('reviewer-r', 'reviewer'),
  'agents/builder-a.json': presence('builder-a', 'builder'),
});

test('RoleSet: has() is exact for known ids and refuses for an unknown one; every whole-set read refuses', () => {
  const view = new MemView({ ...base(), 'agents/builder-x.json': unknownRole('builder-x') });
  for (const [what, set, members] of [
    ['humans', humansOf(view), { hank: true, human: false, 'reviewer-r': false, 'builder-a': false, nobody: false }],
    ['reviewers', reviewersOf(view), { hank: false, human: false, 'reviewer-r': true, 'builder-a': false, nobody: false }],
  ] as const) {
    assert.ok(set instanceof RoleSet && set instanceof Set, what);
    for (const [id, want] of Object.entries(members)) assert.equal(set.has(id), want, `${what}.has(${id})`);
    assert.throws(() => set.has('builder-x'), isUnknown('agents/builder-x.json'), what);
    const reads: Record<string, () => unknown> = {
      spread: () => [...set],
      'for of': () => {
        for (const _ of set) void _;
      },
      size: () => set.size,
      forEach: () => set.forEach(() => {}),
      keys: () => set.keys(),
      values: () => set.values(),
      entries: () => set.entries(),
      'Array.from': () => Array.from(set),
      'new Set(x)': () => new Set(set),
      'new Map(entries)': () => new Map(set.entries()),
      'JSON.stringify': () => JSON.stringify(set),
      'JSON.stringify inside an object': () => JSON.stringify({ humans: set }),
      'Math.max over a spread': () => Math.max(...[...set].map((x) => x.length)),
    };
    for (const op of ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom'] as const) {
      const call = (s: Set<string>, other: Set<string>) => (s as unknown as Record<string, (o: Set<string>) => unknown>)[op]!.call(s, other);
      if (typeof (Set.prototype as unknown as Record<string, unknown>)[op] !== 'function') continue;
      reads[`set.${op}(other)`] = () => call(set, new Set(['hank']));
      reads[`other.${op}(set)`] = () => call(new Set(['hank']), set);
      reads[`empty.${op}(set)`] = () => call(new Set(), set);
    }
    for (const [how, read] of Object.entries(reads)) assert.throws(read, isUnknown('agents/builder-x.json'), `${what}: ${how}`);
  }

  // Repaired: a plain set, whole reads included.
  const fixed = new MemView({ ...base(), 'agents/builder-x.json': presence('builder-x', 'human') });
  const humans = humansOf(fixed);
  assert.deepEqual([...humans].sort(), ['builder-x', 'hank']);
  assert.equal(humans.size, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(humans)).sort(), ['builder-x', 'hank']);
  assert.equal(humans.unknown.size, 0);
  assert.deepEqual([...reviewersOf(fixed)], ['reviewer-r']);
  assert.deepEqual(rolesOf(fixed).length, 4);
  assert.deepEqual([...humansOf(null)], [], 'no bus: no one (decision 0061)');
});

test('RoleSet.unknown is a copy: changing it, or its file lists, lifts no refusal', () => {
  const view = new MemView({ ...base(), 'agents/builder-x.json': unknownRole('builder-x') });
  for (const set of [humansOf(view), reviewersOf(view)]) {
    const first = set.unknown;
    assert.notEqual(set.unknown, first, 'a new Map on every read');
    assert.deepEqual([...first], [['builder-x', ['agents/builder-x.json']]]);
    const paths = first.get('builder-x')!;
    assert.ok(Object.isFrozen(paths), 'each file list is frozen');
    assert.throws(() => (paths as string[]).push('agents/other.json'));
    (first as Map<string, readonly string[]>).clear();
    assert.throws(() => set.has('builder-x'), isUnknown('agents/builder-x.json'), 'has still refuses');
    assert.throws(() => set.size, isUnknown('agents/builder-x.json'), 'size still refuses');
    assert.deepEqual([...set.unknown.keys()], ['builder-x']);
    assert.deepEqual(set.unknown.get('builder-x'), ['agents/builder-x.json'], 'the files are unchanged');
  }
  // The Map given to RoleSet.of is copied too, file lists included.
  const given = new Map([['x', ['agents/x.json']]]);
  const set = RoleSet.of(['hank'], given);
  given.get('x')!.length = 0;
  given.clear();
  assert.throws(() => set.has('x'), isUnknown('agents/x.json'));
});

test('which records narrow: only a parsed record with a string id under agents/<name>.json whose role alone is unreadable', () => {
  // The role is all that is wrong: that id (and its file name's id) is unknown, nothing else.
  const narrow: Record<string, [string, string, string[]]> = {
    'no role': ['agents/builder-x.json', unknownRole('builder-x'), ['builder-x']],
    'role not known': ['agents/builder-x.json', presence('builder-x', 'admin'), ['builder-x']],
    'role in the wrong case': ['agents/builder-x.json', presence('builder-x', 'Reviewer'), ['builder-x']],
    'role a number, other fields gone too': ['agents/builder-x.json', JSON.stringify({ id: 'builder-x', role: 5 }), ['builder-x']],
    'id differs from the file name: both': ['agents/builder-x.json', unknownRole('builder-y'), ['builder-x', 'builder-y']],
    'under agents/human.json: the bare id "human"': ['agents/human.json', unknownRole('human'), ['human']],
    'another id claims to be "human"': ['agents/builder-x.json', unknownRole('human'), ['builder-x', 'human']],
  };
  for (const [what, [path, content, ids]] of Object.entries(narrow)) {
    const view = new MemView({ ...base(), 'agents/builder-y.json': presence('builder-y', 'builder'), [path]: content });
    for (const read of [humansOf, reviewersOf, panelHumansOf]) {
      const set = read(view);
      assert.deepEqual([...set.unknown.keys()].sort(), [...ids].sort(), what);
      for (const id of ids) assert.throws(() => set.has(id), isUnknown(path), `${what}: ${id}`);
      for (const id of ['hank', 'reviewer-r', 'builder-a', 'nobody'].filter((x) => !ids.includes(x))) {
        assert.equal(set.has(id), read === reviewersOf ? id === 'reviewer-r' : id === 'hank', `${what}: ${id}`);
      }
      // Decision 0061: the bare id "human" is not a human unless registered as one.
      if (!ids.includes('human')) assert.equal(set.has('human'), false, `${what}: the bare id "human"`);
      assert.throws(() => [...set], isUnknown(path), what);
    }
    assert.throws(() => rolesOf(view), isUnknown(path), `${what}: the whole list refuses`);
  }

  // Decision 0048 rejects reading a file name as the id of a record that names none: these refuse everything.
  const full: Record<string, [string, string]> = {
    'cut short': ['agents/builder-x.json', presence('builder-x', 'human').slice(0, 20)],
    'empty file': ['agents/builder-x.json', ''],
    null: ['agents/builder-x.json', 'null'],
    'an array': ['agents/builder-x.json', '[]'],
    'a string': ['agents/builder-x.json', '"builder-x"'],
    'no id, a known role': ['agents/builder-x.json', JSON.stringify({ role: 'human' })],
    'id a number, a known role': ['agents/builder-x.json', JSON.stringify({ id: 7, role: 'human' })],
    'id a number, no role': ['agents/builder-x.json', JSON.stringify({ id: 7 })],
    'in a sub-folder': ['agents/old/builder-x.json', unknownRole('builder-x')],
    'not named .json': ['agents/builder-x.json.bak', unknownRole('builder-x')],
  };
  for (const [what, [path, content]] of Object.entries(full)) {
    const view = new MemView({ ...base(), [path]: content });
    for (const read of [humansOf, reviewersOf, panelHumansOf, rolesOf]) {
      assert.throws(() => read(view), isUnknown(path), `${what}: ${read.name}`);
    }
  }

  // A skipped record that still shows a string id and a known role keeps them, as before.
  const kept = new MemView({ ...base(), 'agents/hank.json': JSON.stringify({ id: 'hank', role: 'human' }) });
  assert.equal(humansOf(kept).unknown.size, 0);
  assert.equal(humansOf(kept).has('hank'), true);
});

test('no reader swallows an unknown role: an override, heading, spend control, order, plan decision or legal pass by it refuses', () => {
  const x = 'builder-x';
  const files = { ...base(), [`agents/${x}.json`]: unknownRole(x) };
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-unknown-role-'));
  try {
    const at = '2026-12-10T00:00:00.000Z';
    const by = (who: string) => ({
      [`autonomy/20261210T000000000Z-${who}-aaaa.json`]: JSON.stringify({ level: 'full', by: who, at }),
      [`heading/20261210T000000000Z-${who}-aaaa.json`]: JSON.stringify({ heading: { pillars: ['security-stability'] }, by: who, at }),
      [`spend-control/20261210T000000000Z-${who}-aaaa.json`]: JSON.stringify({ cap: { weekly_cap: 1, unit: 'usd' }, by: who, at }),
    });
    // Records by known ids answer: hank's count, builder-a's are ignored, whatever x is.
    for (const who of ['hank', 'builder-a']) {
      const view = new MemView({ ...files, ...by(who) });
      const humans = humansOf(view);
      assert.equal(listOverrides(view, humans).length, who === 'hank' ? 1 : 0);
      assert.equal(listHeadings(view, humans).length, who === 'hank' ? 1 : 0);
      assert.equal(listControls(view, humans).records.length, who === 'hank' ? 1 : 0);
      assert.equal(currentPolicy(dir, view, humans).level, who === 'hank' ? 'full' : 'guided');
    }
    // By x: it may be a human's, so each whole read refuses, never "ignored" and never "unreadable".
    const view = new MemView({ ...files, ...by(x) });
    const humans = humansOf(view);
    const path = `agents/${x}.json`;
    assert.throws(() => listOverrides(view, humans), isUnknown(path));
    assert.throws(() => currentPolicy(dir, view, humans), isUnknown(path));
    assert.throws(() => listHeadings(view, humans), isUnknown(path));
    assert.throws(() => currentHeading(dir, view, humans), isUnknown(path));
    assert.throws(() => listControls(view, humans), isUnknown(path));
    assert.throws(() => spendStatus(dir, view, humans), isUnknown(path), 'not a pause with a reason: a refusal');

    // Messages: an order, a plan decision, an open ask.
    const ask = newMessage('builder-a', { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' }, '2026-12-10T00:00:00.000Z');
    const decision = newMessage(x, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.message.id, body: 'Not yet' }, '2026-12-10T01:00:00.000Z');
    const order = newMessage(x, { to: ['builder-a'], kind: 'order', opp: 'OPP-0001', body: 'go' }, '2026-12-10T02:00:00.000Z');
    const hold = resolve({ level: 'manual', checks: { plan: 'hold' } }, 'file');
    assert.throws(() => planVerdict(hold, [ask.message, decision.message], 'OPP-0001', 'builder-a', humans, Date.now(), reviewersOf(view)), isUnknown(path));
    assert.throws(() => workVerdict(hold, { id: 'builder-a', role: 'builder' }, { opp: 'OPP-0001', messages: [order.message], humans }), isUnknown(path));
    assert.throws(() => openAsks([ask.message, decision.message], new Set(), humans), isUnknown(path));
    // Without x's messages each answers.
    assert.equal(planVerdict(hold, [ask.message], 'OPP-0001', 'builder-a', humans, Date.parse('2027-01-01'), reviewersOf(view)).ok, true);
    assert.deepEqual(openAsks([ask.message], new Set(), humans).map((m) => m.id), [ask.message.id]);

    // Publish: a legal pass by x, an approval by x, x acting as a human.
    const config = parsePublish({ legal: { gate: 'human' } });
    const p: QueuedPost = { id: 'p1', author: 'builder-a', theater: 'social', channel: 'x', body: 'hi', kind: 'post', state: 'approved', queuedAt: at, decidedBy: 'hank', decidedAt: at, legal: { verdict: 'pass', by: x, at } };
    assert.throws(() => legalCleared(config, p, humans), isUnknown(path));
    assert.throws(() => sendVerdict(config, p, Date.now(), humans), isUnknown(path));
    assert.throws(() => sendVerdict(config, { ...p, legal: { verdict: 'pass', by: x, at }, decidedBy: x }, Date.now(), humans), isUnknown(path));
    assert.equal(legalCleared(config, { ...p, legal: { verdict: 'pass', by: 'hank', at } }, humans).ok, true);
    assert.throws(() => isHumanActor({ id: x, role: 'human' }, humans), isUnknown(path));
    assert.equal(isHumanActor({ id: x, role: 'builder' }, humans), false, 'a declared builder is never a human, whatever its record says');

    // Reap: a stale claim held by x.
    const stale: Claim = { opp: 'OPP-0002', agent: x, branch: 'b', claimedAt: '2026-01-01T00:00:00Z', heartbeatAt: '2026-01-01T00:00:00Z' };
    assert.throws(() => planClaims([stale], [], { humans }), isUnknown(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- End to end, through the CLI, on a real bus ----

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
const alice: Agent = { id: 'builder-a', role: 'builder' };
const rita: Agent = { id: 'reviewer-r', role: 'reviewer' };
const hank: Agent = { id: 'hank', role: 'human' };
const AS_ALICE = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };
const run = (cwd: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: '', ...env } });
const plant = (repo: string, files: Record<string, string>) =>
  transact(repo, 'hand edit', identityOf(alice), () => Object.entries(files).map(([path, content]): Change => ({ path, content })));
const register = (repo: string, ...agents: Agent[]) => plant(repo, Object.fromEntries(agents.map((a) => [`agents/${a.id}.json`, presence(a.id, a.role)])));
const busHead = (repo: string) => fetchBus(repo).commit;

test('CLI: with one role unreadable, next, autonomy, spend and heading answer as on a repaired bus, whatever the role was', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, rita, hank, { id: 'builder-x', role: 'builder' });
  setLevel(a!, hank, { level: 'assisted', checks: { plan: 'hold' }, hold_hours: 1 });
  setHeading(a!, hank, { pillars: ['risks-opportunities'] });
  setCap(a!, hank, { weekly_cap: 100, unit: 'usd' });
  recordSpend(a!, alice, { amount: 5, unit: 'usd' });
  const ask = post(a!, alice, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
  post(a!, hank, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.id, body: 'Approved' });

  const commands = [['next'], ['autonomy'], ['autonomy', 'check', 'work'], ['autonomy', 'check', 'select'], ['autonomy', 'check', 'plan', '--opp', 'OPP-0001'], ['spend'], ['heading']];
  const answers = () => commands.map((args) => {
    const r = run(a!, AS_ALICE, ...args);
    assert.doesNotMatch(r.stderr, /error:/, `${args.join(' ')}: ${r.stderr}`);
    return { args: args.join(' '), status: r.status, stdout: r.stdout };
  });

  plant(a!, { 'agents/builder-x.json': presence('builder-x', 'admin') });
  const narrow = answers();
  // Answered, not refused (`autonomy check select` answers WAIT at this level, as it does repaired).
  for (const n of narrow) assert.equal(n.status, n.args === 'autonomy check select' ? 1 : 0, `${n.args}: ${n.stdout}`);
  assert.match(narrow[0]!.stdout, /OPP-0001/, 'next offers the item');
  assert.match(narrow[4]!.stdout, /^GO .*approved by hank/);
  for (const role of ROLES) {
    plant(a!, { 'agents/builder-x.json': presence('builder-x', role) });
    assert.deepEqual(answers(), narrow, `repaired as a ${role}`);
  }
  plant(a!, { 'agents/builder-x.json': unknownRole('builder-x') });
  const c = run(a!, AS_ALICE, 'claim', 'OPP-0001');
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout, /^claimed OPP-0001/);
});

test('CLI: a level, heading, spend control or plan decision by the unknown id refuses, naming the file', () => {
  const { clones: [a] } = makeRemote(1);
  const x: Agent = { id: 'builder-x', role: 'human' };
  register(a!, alice, rita, hank, x);
  // Written while x was registered as a human: each would count if x still is.
  setLevel(a!, x, { level: 'full' });
  setHeading(a!, x, { pillars: ['security-stability'] });
  setCap(a!, x, { weekly_cap: 1, unit: 'usd' });
  recordSpend(a!, alice, { amount: 5, unit: 'usd' });
  const ask = post(a!, alice, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
  post(a!, x, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', replyTo: ask.id, body: 'Not yet' });

  plant(a!, { 'agents/builder-x.json': unknownRole('builder-x') });
  for (const args of [['next'], ['autonomy'], ['autonomy', 'check', 'work'], ['autonomy', 'check', 'plan', '--opp', 'OPP-0001'], ['spend'], ['heading'], ['claim', 'OPP-0001']]) {
    const r = run(a!, AS_ALICE, ...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.doesNotMatch(r.stdout, /GO |claimed|OPP-0001/, args.join(' '));
    assert.match(r.stderr, /error: cannot tell who is a human or a reviewer: .*agents\/builder-x\.json/, args.join(' '));
  }
  // x acting as a human is refused too: nobody can tell that it is registered as one.
  const asX = run(a!, { LODESTAR_AGENT: 'builder-x', LODESTAR_ROLE: 'human' }, 'sprint', 'accept', 'SPRINT-01');
  assert.equal(asX.status, 1);
  assert.match(asX.stderr, /agents\/builder-x\.json/);
});

test('reap: a claim held by, or a message from, the unknown id refuses before anything is written', () => {
  const x = 'builder-x';
  const setup = () => {
    const { clones: [a] } = makeRemote(1);
    register(a!, alice, rita, hank);
    plant(a!, { [`agents/${x}.json`]: unknownRole(x) });
    return a!;
  };
  const reapNow = (repo: string, dryRun: boolean) => reap(repo, rita, { closed: new Set(), humans: humansOf(fetchBus(repo)), dryRun });

  // The control: nothing about x, so reap answers.
  const plain = setup();
  assert.equal(reapNow(plain, true).warn.length, 0);
  assert.equal(run(plain, { LODESTAR_AGENT: 'reviewer-r', LODESTAR_ROLE: 'reviewer' }, 'reap', '--dry-run').status, 0);

  // A fresh claim held by x: reap would not touch it, and still refuses (decision 0048, condition 5).
  const held = setup();
  const now = new Date().toISOString();
  plant(held, { 'claims/OPP-0001.json': JSON.stringify({ opp: 'OPP-0001', agent: x, branch: 'b', claimedAt: now, heartbeatAt: now }) });
  for (const dryRun of [true, false]) {
    const before = busHead(held);
    assert.throws(() => reapNow(held, dryRun), isUnknown(`agents/${x}.json`), `dry run ${dryRun}`);
    assert.equal(busHead(held), before, 'nothing written');
  }
  const r = run(held, { LODESTAR_AGENT: 'reviewer-r', LODESTAR_ROLE: 'reviewer' }, 'reap');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /agents\/builder-x\.json/);

  // A message from x.
  const said = setup();
  post(said, { id: x, role: 'builder' }, { to: ['builder-a'], kind: 'fyi', body: 'hello' });
  for (const dryRun of [true, false]) {
    const before = busHead(said);
    assert.throws(() => reapNow(said, dryRun), isUnknown(`agents/${x}.json`), `dry run ${dryRun}`);
    assert.equal(busHead(said), before, 'nothing written');
  }
});

test('posts run: a post whose legal pass is by the unknown id is blocked and records nothing; the others go out', async () => {
  const { clones: [a] } = makeRemote(1);
  const x: Agent = { id: 'builder-x', role: 'human' };
  register(a!, alice, rita, hank, x);
  writeFileSync(join(a!, 'lodestar.yaml'), 'publish:\n  legal:\n    gate: human\n');
  const config = parsePublish({ legal: { gate: 'human' } });
  const byHank = queuePost(a!, alice, { channel: 'x', body: 'one' });
  const byX = queuePost(a!, alice, { channel: 'x', body: 'two' });
  recordLegal(a!, hank, byHank.id, 'pass');
  recordLegal(a!, x, byX.id, 'pass');
  decidePost(a!, hank, byHank.id, 'approve');
  decidePost(a!, hank, byX.id, 'approve');
  plant(a!, { 'agents/builder-x.json': unknownRole('builder-x') });

  const sent: string[] = [];
  const adapter: PostingAdapter = { name: 'fake', async publish(p) { sent.push(p.id); return { url: `https://example.invalid/${p.id}` }; } };
  const results = await runDue(a!, rita, { config, env: {}, adapterOf: () => adapter, humans: humansOf(fetchBus(a!)) });
  const by = new Map(results.map((r) => [r.id, r]));
  assert.deepEqual(sent, [byHank.id]);
  assert.equal(by.get(byHank.id)!.outcome, 'published');
  assert.equal(by.get(byX.id)!.outcome, 'blocked');
  assert.match(by.get(byX.id)!.detail!, /cannot tell who is a human or a reviewer: .*agents\/builder-x\.json/);
  const after = listPosts(fetchBus(a!)).find((p) => p.id === byX.id)!;
  assert.equal(after.state, 'approved');
  assert.equal(after.attempts, undefined, 'no attempt recorded');
  assert.equal(after.sending, undefined, 'no lock taken');
});

test('the Observatory reads the whole set, so it still shows who is a human as unreadable, naming the file', async () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, hank);
  plant(a!, { 'agents/builder-x.json': unknownRole('builder-x') });
  const input = await readLive(a!, null, { reliability: false });
  assert.equal(input.humans, undefined);
  assert.match(input.humansError ?? '', /cannot tell who is a human or a reviewer: .*agents\/builder-x\.json/);
});

// ---- Property: a narrow answer is the answer under every repair, or a refusal ----

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('property: on random buses with one unreadable role, every check answers as under each repair, or refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-unknown-role-'));
  try {
    const random = rng(48);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
    const POOL = ['human', 'hank', 'pat', 'reviewer-r', 'reviewer-s', 'builder-a', 'builder-b', 'builder-x'];
    const config = parsePublish({ legal: { gate: 'human' } });
    const NOW = Date.parse('2026-12-15T12:00:00.000Z');
    let answered = 0;
    let refused = 0;
    let cases = 0;

    for (let i = 0; i < 250; i++) {
      // Who is registered, with which role; one record (maybe under another id's file name) has none.
      const files: Record<string, string> = {};
      for (const id of POOL) if (random() < 0.7) files[`agents/${id}.json`] = presence(id, pick(ROLES));
      const fileOf = pick(POOL);
      const idInside = random() < 0.15 ? pick(POOL) : fileOf;
      const damaged = `agents/${fileOf}.json`;
      const others = () => {
        const n = Math.floor(random() * 3);
        return Array.from({ length: n }, () => pick(POOL));
      };
      const stamp = (k: number) => new Date(Date.parse('2026-12-10T00:00:00.000Z') + k * 60_000).toISOString();
      let k = 0;
      for (const by of others()) files[`autonomy/${stamp(++k).replace(/[-:.]/g, '')}-${by}-aaaa.json`] = JSON.stringify({ level: pick(['manual', 'guided', 'assisted', 'autopilot', 'full']), by, at: stamp(k) });
      for (const by of others()) files[`heading/${stamp(++k).replace(/[-:.]/g, '')}-${by}-aaaa.json`] = JSON.stringify({ heading: { pillars: [pick(['security-stability', 'risks-opportunities'])] }, by, at: stamp(k) });
      for (const by of others()) files[`spend-control/${stamp(++k).replace(/[-:.]/g, '')}-${by}-aaaa.json`] = JSON.stringify({ cap: { weekly_cap: pick([1, 1000]), unit: 'usd' }, by, at: stamp(k) });
      files[`spend/${stamp(++k).replace(/[-:.]/g, '')}-builder-a-aaaa.json`] = JSON.stringify({ id: 'sp1', from: 'builder-a', amount: 5, unit: 'usd', at: '2026-12-14T00:00:00.000Z' });
      const ask = newMessage('builder-a', { to: [pick(['human', 'reviewer', 'hank'])], kind: 'decision-request', opp: 'OPP-0001', body: 'plan' }, stamp(++k));
      const messages: Message[] = [ask.message];
      for (const from of others()) {
        const m = newMessage(from, { to: ['builder-a'], kind: pick(['decision', 'order', 'answer'] as const), opp: 'OPP-0001', replyTo: ask.message.id, body: pick(['Approved', 'Not yet']) }, stamp(++k));
        messages.push(m.message);
      }
      for (const m of messages) files[`messages/${m.id}.md`] = newMessage(m.from, { to: m.to, kind: m.kind, body: m.body, ...(m.opp ? { opp: m.opp } : {}), ...(m.replyTo ? { replyTo: m.replyTo } : {}) }, m.at).content;
      const claims: Claim[] = others().map((agent, j) => ({ opp: `OPP-000${j + 2}`, agent, branch: 'b', claimedAt: '2026-01-01T00:00:00Z', heartbeatAt: random() < 0.5 ? '2026-01-01T00:00:00Z' : new Date(NOW).toISOString() }));
      const legalBy = pick(POOL);
      const decidedBy = pick(POOL);
      const p: QueuedPost = { id: 'p1', author: 'builder-b', theater: 'social', channel: 'x', body: 'hi', kind: 'post', state: 'approved', queuedAt: stamp(1), decidedBy, decidedAt: stamp(2), legal: { verdict: 'pass', by: legalBy, at: stamp(3) } };
      const actor = pick(POOL);

      const checks = (view: BusView): Record<string, unknown> => {
        const out: Record<string, unknown> = {};
        const one = (name: string, f: () => unknown) => {
          try {
            out[name] = JSON.parse(JSON.stringify(f() ?? null));
          } catch (e) {
            if (!(e instanceof RoleUnknown)) throw e;
            out[name] = 'REFUSED';
          }
        };
        let humans: RoleSet;
        try {
          humans = humansOf(view);
        } catch (e) {
          if (!(e instanceof RoleUnknown)) throw e;
          return { all: 'REFUSED' };
        }
        const reviewers = reviewersOf(view);
        const msgs = thread(view, 'OPP-0001');
        one('level', () => {
          const pol = currentPolicy(dir, view, humans);
          return [pol.level, pol.setBy ?? null, pol.checks];
        });
        one('heading', () => currentHeading(dir, view, humans));
        one('spend', () => {
          const s = spendStatus(dir, view, humans, NOW);
          return [s.paused, s.cap ?? null, s.capSetBy ?? null, s.reason];
        });
        for (const mode of ['human', 'auto', 'hold'] as const) {
          one(`plan ${mode}`, () => planVerdict(resolve({ level: 'manual', checks: { plan: mode } }, 'file'), msgs, 'OPP-0001', 'builder-a', humans, NOW, reviewers));
        }
        one('work', () => workVerdict(resolve({ level: 'manual' }, 'file'), { id: 'builder-a', role: 'builder' }, { opp: 'OPP-0001', messages: msgs, humans }));
        one('asks', () => openAsks(msgs, new Set(), humans).map((m) => m.id));
        one('reap claims', () => planClaims(claims, msgs, { humans, now: NOW }));
        one('legal', () => legalCleared(config, p, humans));
        one('send', () => sendVerdict(config, p, NOW, humans));
        one('actor as human', () => isHumanActor({ id: actor, role: 'human' }, humans));
        one('actor as builder', () => isHumanActor({ id: actor, role: 'builder' }, humans));
        one('is a reviewer', () => reviewers.has(actor));
        return out;
      };

      const narrow = checks(new MemView({ ...files, [damaged]: unknownRole(idInside) }));
      const repairs = (ROLES as readonly Role[]).map((role) => checks(new MemView({ ...files, [damaged]: presence(idInside, role) })));
      for (const [name, value] of Object.entries(narrow)) {
        cases++;
        if (value === 'REFUSED') {
          refused++;
          continue;
        }
        answered++;
        for (const [r, repaired] of repairs.entries()) {
          assert.deepEqual(value, repaired[name], `bus ${i}, ${name}: the narrow answer differs from the bus repaired as a ${ROLES[r]} (${damaged} with id ${idInside})`);
        }
      }
    }
    // The test must exercise both sides of the rule.
    assert.ok(answered > cases / 4, `answered ${answered} of ${cases}`);
    assert.ok(refused > cases / 20, `refused ${refused} of ${cases}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claim: an agent whose role is unreadable claims as before when nothing asks about it', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, hank);
  plant(a!, { 'agents/builder-x.json': unknownRole('builder-x') });
  const c = claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x');
  assert.equal(c.agent, 'builder-a');
});

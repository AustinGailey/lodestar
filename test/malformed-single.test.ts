/**
 * Reads of one bus record by path (OPP-0088): a claim or presence record that does not parse, or
 * parses into the wrong shape, gives one error that names the file and the repair, never a bare
 * SyntaxError, and nothing is written. A registered human may take over a malformed claim; an
 * agent may not; the review gate fails closed on it (decision 0047).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../src/git.ts';
import { BusConflict, fetchBus, transact, type Change } from '../src/bus/bus.ts';
import { ensureRegistered, hello, identityOf, readAgent, type Agent } from '../src/bus/agents.ts';
import { assign, claim, heartbeat, readClaim, recall, release, UNREADABLE_HOLDER } from '../src/bus/claims.ts';
import { inbox, markRead, post } from '../src/bus/messages.ts';
import { MalformedRecord } from '../src/bus/malformed.ts';
import { gateOf, requestReview, submitReview } from '../src/review/review.ts';
import { LiveCommander } from '../src/warroom/commands.ts';
import { readLive } from '../src/warroom/sources.ts';
import { buildSnapshot } from '../src/warroom/model.ts';
import { makeRemote } from './helpers.ts';

const alice: Agent = { id: 'builder-a', role: 'builder' };
const bob: Agent = { id: 'builder-b', role: 'builder' };
const rita: Agent = { id: 'reviewer-r', role: 'reviewer' };
const hank: Agent = { id: 'hank', role: 'human' };
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');

function plant(repo: string, files: Record<string, string>): void {
  transact(repo, 'hand edit', identityOf(alice), () => Object.entries(files).map(([path, content]): Change => ({ path, content })));
}
const run = (cwd: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: '', ...env } });
const as = (a: Agent) => ({ LODESTAR_AGENT: a.id, LODESTAR_ROLE: a.role });
const presence = (a: Agent) => ({ id: a.id, role: a.role, startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', readCursor: null });
const register = (repo: string, ...agents: Agent[]) => plant(repo, Object.fromEntries(agents.map((a) => [`agents/${a.id}.json`, JSON.stringify(presence(a))])));
const tip = (repo: string) => fetchBus(repo).commit;

/** The two ways a claim breaks: it does not parse, or it parses without a field. */
const BAD_CLAIMS: Record<string, string> = {
  'does not parse': '{ "opp": "OPP-0001", "agent": "builder-b"',
  'wrong shape': JSON.stringify({ opp: 'OPP-0001', agent: 'builder-b', branch: 'b', claimedAt: '2026-01-01T00:00:00Z' }),
};
const NAMED = /malformed bus record claims\/OPP-0001\.json: .*A human repairs or removes it on the bus \(`lodestar validate --bus`/;

/** Throws a MalformedRecord (a BusConflict) naming the file and the repair, and writes nothing. */
function refusesUnwritten(repo: string, fn: () => unknown, path = 'claims/OPP-0001.json'): void {
  const before = tip(repo);
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof BusConflict, `not a BusConflict: ${String(e)}`);
    assert.ok(!(e instanceof SyntaxError));
    assert.ok(e.message.includes(`malformed bus record ${path}`), e.message);
    assert.match(e.message, /A human repairs or removes it on the bus/);
    return true;
  });
  assert.equal(tip(repo), before, 'nothing is written when a read refuses');
}

test('readClaim and readAgent: absent is null; damaged throws MalformedRecord naming the file', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice);
  assert.equal(readClaim(fetchBus(a!), 'OPP-0001'), null);
  assert.equal(readAgent(fetchBus(a!), alice.id)?.id, alice.id);
  for (const bad of Object.values(BAD_CLAIMS)) {
    plant(a!, { 'claims/OPP-0001.json': bad });
    assert.throws(() => readClaim(fetchBus(a!), 'OPP-0001'), (e: unknown) => e instanceof MalformedRecord && e.path === 'claims/OPP-0001.json' && NAMED.test(e.message));
  }
  plant(a!, { 'agents/builder-a.json': '[]' });
  assert.throws(() => readAgent(fetchBus(a!), alice.id), /malformed bus record agents\/builder-a\.json: not an object/);
});

test('claim, heartbeat and release by an agent refuse on a malformed claim, --steal or not', () => {
  for (const [name, bad] of Object.entries(BAD_CLAIMS)) {
    const { clones: [a] } = makeRemote(1);
    register(a!, alice, bob);
    plant(a!, { 'claims/OPP-0001.json': bad });
    refusesUnwritten(a!, () => claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x'));
    refusesUnwritten(a!, () => claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x', { steal: true }));
    refusesUnwritten(a!, () => heartbeat(a!, bob, 'OPP-0001'));
    refusesUnwritten(a!, () => release(a!, bob, 'OPP-0001'));
    // Through the CLI: one line naming the file, exit 1, no stack trace.
    const r = run(a!, as(alice), 'claim', 'OPP-0001', '--steal');
    assert.equal(r.status, 1, name);
    assert.match(r.stderr, NAMED);
    assert.doesNotMatch(r.stderr, /SyntaxError|at .*\.ts:/);
  }
});

test('release --force keeps its meaning: it removes a malformed claim and says so', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice);
  plant(a!, { 'claims/OPP-0001.json': BAD_CLAIMS['does not parse']! });
  const r = run(a!, as(alice), 'release', 'OPP-0001', '--force');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /released OPP-0001: removed the unreadable claim claims\/OPP-0001\.json/);
  assert.equal(readClaim(fetchBus(a!), 'OPP-0001'), null);
});

test('assign and recall: a registered human takes over a malformed claim; an agent or an unregistered human-role id cannot', async () => {
  for (const bad of Object.values(BAD_CLAIMS)) {
    const { clones: [a] } = makeRemote(1);
    register(a!, alice, hank);
    plant(a!, { 'claims/OPP-0001.json': bad });
    // An agent: refused before it reads anything.
    assert.throws(() => assign(a!, alice, 'OPP-0001', 'builder-b', 'b'), /only a human/);
    // An id that declares the human role without being registered as one.
    const ghost: Agent = { id: 'ghost', role: 'human' };
    for (const fn of [() => assign(a!, ghost, 'OPP-0001', 'builder-b', 'b'), () => recall(a!, ghost, 'OPP-0001')]) {
      const before = tip(a!);
      assert.throws(fn, /malformed bus record claims\/OPP-0001\.json.*Only a registered human may take over an unreadable claim; ghost is not registered/);
      assert.equal(tip(a!), before);
    }
    // Recall with an expected holder: the holder cannot be read, so it is left in place.
    const before = tip(a!);
    assert.throws(() => recall(a!, hank, 'OPP-0001', 'builder-b'), /holder cannot be read.*left in place/);
    assert.equal(tip(a!), before);

    // A registered human assigns over it; the note says the claim was unreadable.
    const c = assign(a!, hank, 'OPP-0001', 'builder-b', 'opp/OPP-0001-x');
    assert.equal(c.agent, 'builder-b');
    assert.match(c.note!, /over the unreadable claim claims\/OPP-0001\.json/);
    assert.equal(readClaim(fetchBus(a!), 'OPP-0001')?.agent, 'builder-b');

    // And recalls one, from the Observatory: the event says it was unreadable.
    plant(a!, { 'claims/OPP-0001.json': bad });
    const r = await new LiveCommander(a!, hank).run('release-claim', { opp: 'OPP-0001' });
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /the claim was unreadable: unreadable claim claims\/OPP-0001\.json/);
    assert.equal(readClaim(fetchBus(a!), 'OPP-0001'), null);
    plant(a!, { 'claims/OPP-0001.json': bad });
    assert.equal(recall(a!, hank, 'OPP-0001')?.agent, UNREADABLE_HOLDER);
  }
});

/** A clone with PR #7 open on OPP-0001, claimed and requested by alice, approved on its head by rita. */
function approvedPr(): { repo: string; head: string } {
  const { origin, clones: [a] } = makeRemote(1);
  register(a!, alice, rita, hank);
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

test('review gate fails closed on a malformed claim: status, merge check, Observatory merge and request review all refuse', async () => {
  for (const bad of Object.values(BAD_CLAIMS)) {
    const { repo, head } = approvedPr();
    assert.equal(gateOf(fetchBus(repo), 7, head).gate.state, 'success');
    plant(repo, { 'claims/OPP-0001.json': bad });
    const { gate } = gateOf(fetchBus(repo), 7, head);
    assert.equal(gate.state, 'pending');
    assert.match(gate.description, /The claim on OPP-0001 is unreadable.*malformed bus record claims\/OPP-0001\.json/);

    const status = run(repo, as(alice), 'review', 'status', '--pr', '7');
    assert.notEqual(status.status, 0);
    assert.match(status.stdout + status.stderr, /claims\/OPP-0001\.json/);
    const merge = run(repo, as(alice), 'autonomy', 'check', 'merge', '--pr', '7');
    assert.doesNotMatch(merge.stdout, /^GO /);
    assert.match(merge.stdout + merge.stderr, /WAIT/);

    const calls: string[] = [];
    const r = await new LiveCommander(repo, hank, {
      token: () => 't',
      slug: () => 'o/r',
      prHead: () => head,
      api: async (_t, path) => {
        calls.push(path);
        return null;
      },
    }).run('merge', { pr: '7' });
    assert.equal(r.ok, false);
    assert.match(r.message, /PENDING.*claims\/OPP-0001\.json/);
    assert.equal(calls.length, 0);

    refusesUnwritten(repo, () => requestReview(repo, alice, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' }));
  }
});

test('inbox: own malformed presence record shows every addressed message with one warning; mark-read refuses; hello repairs it', () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, bob);
  post(a!, bob, { to: [alice.id], kind: 'fyi', body: 'one' });
  markRead(a!, alice, fetchBus(a!).commit!);
  post(a!, bob, { to: [alice.id], kind: 'fyi', body: 'two' });
  assert.equal(inbox(fetchBus(a!), alice).length, 1);

  plant(a!, { 'agents/builder-a.json': JSON.stringify({ id: 'builder-a', role: 'builder' }) });
  const warnings: string[] = [];
  const all = inbox(fetchBus(a!), alice, { warn: (l) => warnings.push(l) });
  assert.equal(all.length, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /agents\/builder-a\.json is unreadable/);
  refusesUnwritten(a!, () => markRead(a!, alice, fetchBus(a!).commit!), 'agents/builder-a.json');
  const saved = { agent: process.env.LODESTAR_AGENT, role: process.env.LODESTAR_ROLE };
  Object.assign(process.env, as(alice));
  try {
    refusesUnwritten(a!, () => ensureRegistered(a!, fetchBus(a!)), 'agents/builder-a.json');
  } finally {
    for (const [k, v] of [['LODESTAR_AGENT', saved.agent], ['LODESTAR_ROLE', saved.role]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  const cliInbox = run(a!, as(alice), 'inbox', '--mark-read');
  assert.equal(cliInbox.status, 1);
  assert.match(cliInbox.stdout, /warning: your presence record agents\/builder-a\.json is unreadable/);
  assert.match(cliInbox.stderr, /malformed bus record agents\/builder-a\.json/);

  // hello rewrites its own record fresh and names the file; it never touches another id's record.
  const h = run(a!, {}, 'hello', '--role', 'builder', '--id', 'builder-a');
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, /replaced your unreadable presence record agents\/builder-a\.json/);
  const fresh = readAgent(fetchBus(a!), alice.id)!;
  assert.equal(fresh.readCursor, null);
  assert.equal(readAgent(fetchBus(a!), bob.id)?.id, bob.id);
  // A readable record is kept as it is: no "replaced".
  assert.equal(hello(a!, 'builder', 'builder-a').replaced, undefined);
});

test('Observatory: the same damaged files give the same warnings and unreadable claims through the shared shape checks', async () => {
  const { clones: [a] } = makeRemote(1);
  register(a!, alice, hank);
  claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x');
  plant(a!, {
    'claims/OPP-0002.json': '{not json',
    'claims/OPP-0003.json': JSON.stringify({ opp: 'OPP-0003', agent: 'x' }),
    'agents/x.json': '[]',
    'messages/aaaa-garbage.md': 'no front matter at all',
  });
  const input = await readLive(a!, hank, { reliability: false });
  assert.deepEqual(input.claims.map((c) => c.opp), ['OPP-0001']);
  assert.deepEqual([...(input.unreadableClaims ?? [])].sort(), ['OPP-0002', 'OPP-0003']);
  assert.deepEqual(input.agents.map((x) => x.id).sort(), ['builder-a', 'hank']);
  for (const dir of ['claims', 'agents', 'messages']) assert.ok(input.warnings.some((w) => w.startsWith(`${dir === 'claims' ? 2 : 1} malformed record(s) under ${dir}/ skipped`)), dir);
  buildSnapshot(input);
});

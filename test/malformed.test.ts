import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fetchBus, transact, type Change } from '../src/bus/bus.ts';
import { hello, identityOf, listAgents, type Agent } from '../src/bus/agents.ts';
import { claim, heartbeat, listClaims } from '../src/bus/claims.ts';
import { inbox, listMessages, post, thread } from '../src/bus/messages.ts';
import { clearSkipped, skippedRecords, type Skipped } from '../src/bus/malformed.ts';
import { checkBus } from '../src/bus/check.ts';
import { reap } from '../src/bus/reaper.ts';
import { gateOf, listReviews, readRequest, requestReview, submitReview, unreadableRequestGate } from '../src/review/review.ts';
import { makeRemote } from './helpers.ts';

const alice: Agent = { id: 'builder-a', role: 'builder' };
const rita: Agent = { id: 'reviewer-r', role: 'reviewer' };
const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');

/** Put files on the bus as a hand edit would: no CLI, no checks. */
function plant(repo: string, files: Record<string, string>): void {
  transact(repo, 'hand edit', identityOf(alice), () => Object.entries(files).map(([path, content]): Change => ({ path, content })));
}
function remove(repo: string, ...paths: string[]): void {
  transact(repo, 'repair', identityOf(alice), () => paths.map((path): Change => ({ path, delete: true })));
}
const paths = (s: Skipped[]) => s.map((x) => x.path).sort();
const run = (cwd: string, env: Record<string, string>, ...args: string[]) =>
  spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: '', ...env } });

test('listClaims skips a claim that does not parse or has the wrong shape, and says which', () => {
  const { clones: [a] } = makeRemote(1);
  claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x');
  plant(a!, {
    'claims/OPP-0002.json': '{ "opp": "OPP-0002", ',
    'claims/OPP-0003.json': JSON.stringify({ opp: 'OPP-0003', agent: 'builder-b' }),
    'claims/OPP-0004.json': 'null',
    'claims/OPP-0005.json': '[]',
  });
  clearSkipped();
  const skipped: Skipped[] = [];
  const claims = listClaims(fetchBus(a!), skipped);
  assert.deepEqual(claims.map((c) => c.opp), ['OPP-0001']);
  assert.deepEqual(paths(skipped), ['claims/OPP-0002.json', 'claims/OPP-0003.json', 'claims/OPP-0004.json', 'claims/OPP-0005.json']);
  assert.match(skipped.find((s) => s.path === 'claims/OPP-0003.json')!.why, /"branch" is missing/);
  assert.equal(skipped.find((s) => s.path === 'claims/OPP-0004.json')!.why, 'not an object');
  assert.deepEqual(paths(skippedRecords()), paths(skipped), 'remembered for the report at exit');

  // Writes that go through the list still work, and leave the bad files alone.
  assert.deepEqual(heartbeat(a!, alice).map((c) => c.opp), ['OPP-0001']);
  assert.equal(fetchBus(a!).read('claims/OPP-0002.json'), '{ "opp": "OPP-0002", ');
});

test('listAgents skips a malformed presence record', () => {
  const { clones: [a] } = makeRemote(1);
  process.env.LODESTAR_AGENT = 'builder-a';
  try {
    hello(a!, 'builder', 'builder-a');
  } finally {
    delete process.env.LODESTAR_AGENT;
  }
  plant(a!, {
    'agents/broken.json': 'not json',
    'agents/odd-role.json': JSON.stringify({ id: 'odd-role', role: 'admin', startedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z', readCursor: null }),
    'agents/no-seen.json': JSON.stringify({ id: 'no-seen', role: 'builder', startedAt: '2026-01-01T00:00:00Z' }),
  });
  const skipped: Skipped[] = [];
  assert.deepEqual(listAgents(fetchBus(a!), skipped).map((x) => x.id), ['builder-a']);
  assert.deepEqual(paths(skipped), ['agents/broken.json', 'agents/no-seen.json', 'agents/odd-role.json']);
});

test('listMessages, inbox, thread and reap survive a malformed message file', () => {
  const { clones: [a] } = makeRemote(1);
  claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x');
  const sent = post(a!, rita, { to: ['builder-a'], kind: 'question', opp: 'OPP-0001', body: 'still on it?' });
  plant(a!, {
    'messages/20260101T000000000Z-x-0001.md': 'no front matter at all\n',
    'messages/20260101T000000000Z-x-0002.md': '---\nfrom: [unclosed\n---\n\nbody\n',
    'messages/20260101T000000000Z-x-0003.md': '---\nfrom: builder-b\nkind: fyi\nat: 2026-01-01T00:00:00Z\n---\n\nno recipients\n',
    'messages/20260101T000000000Z-x-0004.md': '---\nfrom: builder-b\nto: all\nkind: fyi\n---\n\nno time, and to is not a list\n',
  });
  const view = fetchBus(a!);
  const skipped: Skipped[] = [];
  assert.deepEqual(listMessages(view, skipped).map((m) => m.id), [sent.id]);
  assert.equal(skipped.length, 4);
  assert.deepEqual(inbox(view, alice).map((m) => m.id), [sent.id]);
  assert.deepEqual(thread(view, 'OPP-0001').map((m) => m.id), [sent.id]);
  assert.doesNotThrow(() => reap(a!, alice, { dryRun: true, closed: new Set(), humans: new Set(['human']) }));
});

test('review gate: malformed records elsewhere do not stop it; an unreadable verdict on the head keeps it from success', () => {
  const { clones: [a] } = makeRemote(1);
  claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x');
  requestReview(a!, alice, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' });
  submitReview(a!, rita, { pr: 7, sha: SHA, verdict: 'approve', blocking: 0, body: 'fine' });
  assert.equal(gateOf(fetchBus(a!), 7, SHA).gate.state, 'success');

  // Broken files of other kinds, and of another PR: the gate still answers.
  plant(a!, {
    'claims/OPP-0009.json': '{',
    'agents/broken.json': '{',
    'messages/20260101T000000000Z-x-0001.md': 'junk',
    'reviews/pr-8/request.json': '{',
    'reviews/pr-8/20260101T000000000Z-reviewer-r-aaaaaaaaaaaa.json': '{',
  });
  assert.equal(gateOf(fetchBus(a!), 7, SHA).gate.state, 'success');

  // An unreadable verdict is never taken as outdated on the word of its file name: main refused here too.
  const old = `reviews/pr-7/20260101T000000000Z-reviewer-s-${OLD.slice(0, 12)}.json`;
  plant(a!, { [old]: '{ "verdict": "request-changes"' });
  let judged = gateOf(fetchBus(a!), 7, SHA);
  assert.equal(judged.gate.state, 'pending');
  assert.ok(judged.gate.description.includes(old));
  assert.deepEqual(paths(judged.skipped), [old]);
  assert.deepEqual(listReviews(fetchBus(a!), 7).map((r) => r.reviewer), ['reviewer-r']);
  remove(a!, old);
  assert.equal(gateOf(fetchBus(a!), 7, SHA).gate.state, 'success', 'removed: the approval counts again');

  // One on this head might be a request-changes: never success while it is there.
  const onHead = `reviews/pr-7/20260102T000000000Z-reviewer-s-${SHA.slice(0, 12)}.json`;
  plant(a!, { [onHead]: JSON.stringify({ pr: 7, sha: SHA, reviewer: 'reviewer-s', verdict: 'veto', at: '2026-01-02T00:00:00Z' }) });
  judged = gateOf(fetchBus(a!), 7, SHA);
  assert.equal(judged.gate.state, 'pending');
  assert.ok(judged.gate.description.includes(onHead));
  // So might one whose name says nothing about the commit.
  remove(a!, onHead);
  plant(a!, { 'reviews/pr-7/notes.json': 'oops' });
  assert.equal(gateOf(fetchBus(a!), 7, SHA).gate.state, 'pending');
  remove(a!, 'reviews/pr-7/notes.json');
  assert.equal(gateOf(fetchBus(a!), 7, SHA).gate.state, 'success', 'repaired: the approval counts again');

  // A malformed request reads as no request, and the gate says why.
  plant(a!, { 'reviews/pr-7/request.json': '{ "pr": 7' });
  const view = fetchBus(a!);
  assert.equal(readRequest(view, 7), null);
  judged = gateOf(view, 7, SHA);
  assert.equal(judged.gate.state, 'pending');
  assert.match(judged.gate.description, /review request is unreadable/);
  // The Observatory shows the same gate, from the one helper.
  assert.deepEqual(judged.gate, unreadableRequestGate(7));
});

test('CLI: commands warn about skipped records on stderr and keep working; validate --bus fails on them', () => {
  const { clones: [a] } = makeRemote(1);
  const env = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };
  assert.equal(run(a!, env, 'claim', 'OPP-0001').status, 0);
  requestReview(a!, alice, { pr: 7, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' });

  const clean = run(a!, env, 'validate', '--bus');
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /no malformed bus records/);
  assert.equal(run(a!, env, 'status').stderr, '', 'nothing to warn about on a healthy bus');

  plant(a!, {
    'claims/OPP-0002.json': '{',
    'agents/broken.json': '{"id": "broken", "role": "builder"}',
    'messages/20260101T000000000Z-x-0001.md': 'junk',
    'reviews/pr-7/20260101T000000000Z-reviewer-r-aaaaaaaaaaaa.json': '{',
  });
  const bad = ['agents/broken.json', 'claims/OPP-0002.json', 'messages/20260101T000000000Z-x-0001.md', 'reviews/pr-7/20260101T000000000Z-reviewer-r-aaaaaaaaaaaa.json'];
  assert.deepEqual(paths(checkBus(fetchBus(a!))), bad);

  const status = run(a!, env, 'status');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /OPP-0001\s+builder-a/);
  for (const p of bad.slice(0, 3)) assert.ok(status.stderr.includes(`warning: skipped malformed bus record ${p} (`), `${p} in ${status.stderr}`);
  assert.equal(status.stderr.split('claims/OPP-0002.json').length, 2, 'each record is named once, however often it was read');
  assert.match(status.stderr, /lodestar validate --bus/);

  for (const args of [['next', '--any'], ['inbox'], ['heartbeat'], ['thread', 'OPP-0001']]) {
    const r = run(a!, env, ...args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  }

  const offline = run(a!, env, 'validate');
  assert.equal(offline.status, 0, 'plain validate does not read the bus');
  assert.equal(offline.stderr, '');
  const flagged = run(a!, env, 'validate', '--bus');
  assert.equal(flagged.status, 1);
  for (const p of bad) assert.ok(flagged.stderr.includes(`bus: ${p} is malformed (`), `${p} in ${flagged.stderr}`);
  assert.ok(!flagged.stderr.includes('warning: skipped'), 'said once, as errors');

  remove(a!, ...bad);
  assert.equal(run(a!, env, 'validate', '--bus').status, 0);
});

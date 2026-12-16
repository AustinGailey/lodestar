import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import { fileURLToPath } from 'node:url';
import { BusConflict, fetchBus, isRetryable, transact } from '../src/bus/bus.ts';
import { claim, claimRefusal, heartbeat, listClaims, release } from '../src/bus/claims.ts';
import { inbox, listMessages, markRead, post, thread } from '../src/bus/messages.ts';
import { reserveId } from '../src/bus/ids.ts';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { makeRemote } from './helpers.ts';

const alice: Agent = { id: 'builder-a', role: 'builder' };
const bob: Agent = { id: 'builder-b', role: 'builder' };
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');

test('transact creates the bus branch and re-evaluates after losing a race', () => {
  const { clones: [a, b] } = makeRemote(2);
  let attempts = 0;
  assert.throws(
    () =>
      transact(a!, 'a', identityOf(alice), (view) => {
        attempts++;
        // Bob sneaks in between Alice's fetch and her push.
        if (attempts === 1) claim(b!, bob, 'OPP-0001', 'opp/OPP-0001-x');
        if (view.exists('claims/OPP-0001.json')) throw new BusConflict('taken');
        return [{ path: 'claims/OPP-0001.json', content: '{}' }];
      }),
    BusConflict,
  );
  assert.equal(attempts, 2, 'rejected push should trigger exactly one retry');
  assert.equal(listClaims(fetchBus(a!))[0]?.agent, 'builder-b');
});

test('claims are exclusive, idempotent for the holder, and releasable', () => {
  const { clones: [a, b] } = makeRemote(2);
  claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x');
  assert.throws(() => claim(b!, bob, 'OPP-0001', 'opp/OPP-0001-y'), /claimed by builder-a/);
  const again = claim(a!, alice, 'OPP-0001', 'ignored');
  assert.equal(again.branch, 'opp/OPP-0001-x', 'holder keeps original branch');
  assert.equal(heartbeat(a!, alice).length, 1);
  assert.throws(() => release(b!, bob, 'OPP-0001'), /not you/);
  release(a!, alice, 'OPP-0001');
  claim(b!, bob, 'OPP-0001', 'opp/OPP-0001-y');
  assert.equal(listClaims(fetchBus(a!))[0]?.agent, 'builder-b');
});

test('concurrent CLI claims from separate processes: exactly one winner', async () => {
  const { clones } = makeRemote(5);
  const run = (dir: string, i: number) =>
    new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['--import', tsx, cli, 'claim', 'OPP-0001'], {
        cwd: dir,
        env: { ...process.env, LODESTAR_AGENT: `builder-${i}`, LODESTAR_ROLE: 'builder' },
        stdio: 'ignore',
      });
      child.on('exit', (code) => resolve(code ?? 1));
    });
  const codes = await Promise.all(clones.map(run));
  assert.equal(codes.filter((c) => c === 0).length, 1, `exit codes: ${codes.join(',')}`);
  assert.equal(listClaims(fetchBus(clones[0]!)).length, 1);
});

test('retry on lost races (client or server side), not on hook/protection refusals', () => {
  assert.ok(isRetryable(' ! [rejected]        abc -> lodestar-bus (fetch first)'));
  assert.ok(isRetryable(' ! [rejected]        abc -> lodestar-bus (non-fast-forward)'));
  assert.ok(isRetryable(' ! [remote rejected] abc -> lodestar-bus (failed to update ref)'));
  assert.ok(isRetryable(' ! [remote rejected] abc -> lodestar-bus (cannot lock ref \'refs/heads/lodestar-bus\': is at 1a2b but expected 3c4d)'));
  assert.ok(!isRetryable(' ! [remote rejected] abc -> lodestar-bus (pre-receive hook declined)'));
  assert.ok(!isRetryable(' ! [remote rejected] abc -> lodestar-bus (protected branch hook declined)'));
});

test('concurrent CLI posts from separate processes: every one lands', async () => {
  const { clones } = makeRemote(12);
  const run = (dir: string, i: number) =>
    new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['--import', tsx, cli, 'post', '--to', 'all', '--kind', 'fyi', `hello ${i}`], {
        cwd: dir,
        env: { ...process.env, LODESTAR_AGENT: `builder-${i}`, LODESTAR_ROLE: 'builder' },
        stdio: 'ignore',
      });
      child.on('exit', (code) => resolve(code ?? 1));
    });
  const codes = await Promise.all(clones.map(run));
  assert.deepEqual(codes, codes.map(() => 0), `exit codes: ${codes.join(',')}`);
  assert.equal(listMessages(fetchBus(clones[0]!)).length, 12);
});

test('messages route by id, role, all, and held opportunity; read cursor works', () => {
  const { clones: [a, b] } = makeRemote(2);
  transact(b!, 'hello', identityOf(bob), () => [
    { path: 'agents/builder-b.json', content: JSON.stringify({ id: 'builder-b', role: 'builder', startedAt: '', lastSeenAt: '', readCursor: null }) },
  ]);
  claim(b!, bob, 'OPP-0001', 'opp/OPP-0001-x');
  post(a!, alice, { to: ['builder-b'], kind: 'question', body: 'direct' });
  post(a!, alice, { to: ['builder'], kind: 'fyi', body: 'by role' });
  post(a!, alice, { to: ['OPP-0001'], kind: 'question', body: 'about your opp' });
  post(a!, alice, { to: ['reviewer'], kind: 'fyi', body: 'not for bob' });
  const got = inbox(fetchBus(b!), bob);
  assert.deepEqual(got.map((m) => m.body).sort(), ['about your opp', 'by role', 'direct']);
  assert.equal(inbox(fetchBus(a!), alice).length, 0, 'own messages are not in your inbox');
  const readAt = fetchBus(b!).commit!;
  markRead(b!, bob, readAt);
  assert.equal(inbox(fetchBus(b!), bob).length, 0);
  post(a!, alice, { to: ['builder-b'], kind: 'fyi', body: 'newer' });
  markRead(b!, bob, fetchBus(b!).commit!);
  markRead(b!, bob, readAt); // a stale session must not move the cursor backwards
  assert.equal(inbox(fetchBus(b!), bob).length, 0);
  assert.equal(thread(fetchBus(a!), 'OPP-0001').length, 1);
});

test('reserveId never hands out the same id twice', () => {
  const { clones: [a, b] } = makeRemote(2);
  const ids = [reserveId(a!, alice, ['OPP-0001'], 'x'), reserveId(b!, bob, ['OPP-0001'], 'y'), reserveId(a!, alice, [], 'z')];
  assert.deepEqual(ids, ['OPP-0002', 'OPP-0003', 'OPP-0004']);
});

test('a message that lands after mark-read is unread even if its timestamp is older', () => {
  const { clones: [a, b] } = makeRemote(2);
  transact(b!, 'hello', identityOf(bob), () => [
    { path: 'agents/builder-b.json', content: JSON.stringify({ id: 'builder-b', role: 'builder', startedAt: '', lastSeenAt: '', readCursor: null }) },
  ]);
  post(a!, alice, { to: ['builder-b'], kind: 'fyi', body: 'first' });
  markRead(b!, bob, fetchBus(b!).commit!);
  // A sender with a slow clock (or a long push retry) delivers a message stamped in the past.
  const late = '---\nfrom: builder-a\nto: [builder-b]\nkind: question\nat: 2000-01-01T00:00:00.000Z\n---\n\nlate but real\n';
  transact(a!, 'late post', identityOf(alice), () => [{ path: 'messages/20000101T000000000Z-builder-a-0000.md', content: late }]);
  assert.deepEqual(inbox(fetchBus(b!), bob).map((m) => m.body), ['late but real']);
});

test('human-led items: agents need --for-human with a note; the claim records it', () => {
  const human: Agent = { id: 'human-x', role: 'human' };
  assert.match(claimRefusal('OPP-0001', 'human-led', alice) ?? '', /human-led/);
  assert.equal(claimRefusal('OPP-0001', 'human-led', human), null);
  assert.match(claimRefusal('OPP-0001', 'human-led', alice, { forHuman: true }) ?? '', /requires --note/);
  assert.match(claimRefusal('OPP-0001', 'human-led', alice, { forHuman: true, note: '  ' }) ?? '', /requires --note/);
  assert.match(claimRefusal('OPP-0001', 'autonomous', alice, { forHuman: true, note: 'n' }) ?? '', /only for human-led/);
  assert.equal(claimRefusal('OPP-0001', 'human-led', alice, { forHuman: true, note: 'decided in chat' }), null);
  assert.equal(claimRefusal('OPP-0001', 'autonomous', alice), null);

  assert.match(claimRefusal('OPP-0001', 'human-led', human, { forHuman: true, note: 'n' }) ?? '', /humans claim/);

  const { clones: [a, b] } = makeRemote(2);
  const decision = 'human chose X in chat, 2026-10-03';
  claim(a!, alice, 'OPP-0001', 'opp/OPP-0001-x', { forHuman: true, note: decision });
  heartbeat(a!, alice, 'OPP-0001', 'wip');
  claim(a!, alice, 'OPP-0001', 'ignored', { forHuman: true, note: 'I decided Y' });
  claim(a!, alice, 'OPP-0001', 'ignored');
  const held = listClaims(fetchBus(a!))[0]!;
  assert.equal(held.humanDecision, decision, 'heartbeat and re-claim never rewrite the decision');
  assert.equal(held.note, undefined, 'note stays free for progress');
  // A steal is a new claim: it records its own decision, and none without --for-human.
  release(a!, alice, 'OPP-0001');
  claim(b!, bob, 'OPP-0001', 'opp/OPP-0001-y');
  assert.equal(listClaims(fetchBus(b!))[0]?.humanDecision, undefined);
});

test('claim: only main decides done; a branch marking its own item done can still be claimed', async () => {
  const { origin, clones: [a] } = makeRemote(1);
  const file = join(a!, 'matrix', 'opportunities', 'OPP-0001.yaml');
  const claimCli = () =>
    new Promise<{ code: number; out: string }>((resolve) => {
      const child = spawn(process.execPath, ['--import', tsx, cli, 'claim', 'OPP-0001'], {
        cwd: a!,
        env: { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('exit', (code) => resolve({ code: code ?? 1, out }));
    });
  // Done only in the working branch (the finishing PR): still claimable.
  writeFileSync(file, readFileSync(file, 'utf8').replace('status: selected', 'status: done') + 'actuals: { effort: 1, completed_at: "x" }\n');
  assert.equal((await claimCli()).code, 0);
  release(a!, alice, 'OPP-0001', { force: true });
  // Merged to main as done: no longer claimable.
  git(a!, ['add', '.']);
  git(a!, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'done']);
  git(a!, ['push', '-q', origin, 'HEAD:main']);
  const res = await claimCli();
  assert.equal(res.code, 1);
  assert.match(res.out, /is done on main/);
});

test('inbox and thread print no control, zero-width or direction-changing character from any message field', () => {
  const { clones: [a, b] } = makeRemote(2);
  hello(b!, 'builder', 'builder-b');
  const hostile = 'line one \u001b[2J\u001b]8;;https://x.example\u0007link\u001b]8;;\u0007 bell\u0007 c1\u009b31m\r\nline \u202etwo\u2066 sep\u2028par\u2029end\rline three';
  post(a!, alice, { to: ['builder-b'], kind: 'fyi', opp: 'OPP-0001', body: hostile });
  // A hand edit can put anything in the front matter: none of it may reach the terminal either.
  const planted = [
    '---',
    'from: "evil\\e[31m\\u202e"',
    'to: ["all", "OPP-0001", "builder-b\\u0007"]',
    'kind: "fyi\\u009b2J"',
    'opp: "OPP-0001\\u2028x"',
    'replyTo: "\\e]0;title\\u0007prev"',
    'at: "2026-01-01T00:00:00.000Z\\e[2J"',
    '---',
    '',
    'planted \u001b[1mbody\u001b[0m\r\nsecond',
    '',
  ].join('\n');
  transact(a!, 'hand edit', identityOf(alice), () => [{ path: 'messages/20260101T000000000Z-evil-0001.md', content: planted }]);

  const env = { ...process.env, LODESTAR_AGENT: 'builder-b', LODESTAR_ROLE: 'builder' };
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd: b!, encoding: 'utf8', env });
  const unsafe = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
  for (const args of [['inbox', '--all'], ['thread', 'OPP-0001']]) {
    const r = run(...args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, unsafe, `${args.join(' ')} printed an unsafe character: ${JSON.stringify(r.stdout)}`);
    assert.match(r.stdout, /from builder-a → builder-b {2}\[fyi · OPP-0001\]/);
    assert.ok(r.stdout.includes('\n   line one  [2J ]8;;https://x.example link ]8;;  bell  c1 31m\n   line  two  sep par end\n   line three\n'), 'words and line breaks are kept');
    assert.ok(r.stdout.includes('from evil [31m → all, OPP-0001, builder-b  [fyi 2J · OPP-0001 x · re ]0;title prev]  2026-01-01T00:00:00.000Z [2J\n'), `hand-edited header fields are cleaned: ${JSON.stringify(r.stdout)}`);
    assert.ok(r.stdout.includes('\n   planted  [1mbody [0m\n   second\n'));
  }
  // Stored messages are unchanged: the cleaning happens where they are printed.
  assert.ok(listMessages(fetchBus(b!)).some((m) => m.body === hostile.trim()));
});

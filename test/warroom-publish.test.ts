/**
 * OPP-0060: the Observatory's publish gate shows each post's kind and legal state, and its
 * approve/reject follow `posts approve|reject` case for case (a registered human identity).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { listPosts, queuePost, recordLegal, type QueuedPost } from '../src/bus/posts.ts';
import { DEFAULT_PUBLISH, type PublishConfig } from '../src/publish/config.ts';
import { sendVerdict } from '../src/publish/rules.ts';
import { buildSnapshot, POST_TEXT_MAX } from '../src/warroom/model.ts';
import { LiveCommander } from '../src/warroom/commands.ts';
import { DemoWorld } from '../src/warroom/demo.ts';
import { readLive } from '../src/warroom/sources.ts';
import type { GateEntry, WarInput } from '../src/warroom/types.ts';
import { makeRemote, registerHuman } from './helpers.ts';

const human: Agent = { id: 'human', role: 'human' };
const builder: Agent = { id: 'builder-a', role: 'builder' };
const reviewer: Agent = { id: 'reviewer-b', role: 'reviewer' };
const NOW = Date.parse('2026-12-14T12:00:00Z');
const AGENT_GATE: PublishConfig = { ...DEFAULT_PUBLISH, legal: { gate: 'agent', humanKinds: [] } };

const post = (over: Partial<QueuedPost> = {}): QueuedPost => ({
  id: `20261214T110000Z-builder-a-${Math.random().toString(16).slice(2, 6)}`,
  author: 'builder-a',
  theater: 'social',
  channel: 'linkedin',
  body: 'hello world',
  state: 'queued',
  queuedAt: '2026-12-14T11:00:00.000Z',
  ...over,
});

function input(over: Partial<WarInput> = {}): WarInput {
  return { mode: 'live', source: 'test', now: NOW, me: human, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [], prs: [], apps: [], warnings: [], ...over };
}

const entries = (i: WarInput): GateEntry[] => buildSnapshot(i).gates.find((g) => g.id === 'publish')!.entries;
const action = (e: GateEntry, cmd: string) => e.actions.find((a) => a.cmd === cmd)!;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

test('model: each post shows its kind and legal state (off, pending, pass, fail), with who and the note', () => {
  const pending = post({ kind: 'carousel' });
  const passed = post({ kind: 'thread', legal: { verdict: 'pass', by: 'reviewer-b', at: '2026-12-14T11:30:00Z', note: 'fine' } });
  const failed = post({ legal: { verdict: 'fail', by: 'reviewer-b', at: '2026-12-14T11:30:00Z', note: 'states a rate without disclosure' } });
  const [a, b, c] = entries(input({ posts: [pending, passed, failed], publish: AGENT_GATE, humans: ['human'] })).map((e) => e.post!);
  assert.deepEqual([a!.kind, a!.legal, a!.cleared], ['carousel', 'pending', false]);
  assert.match(a!.note!, /^Legal: waiting for a pass from an agent other than its author\. .*not sent until legal passes/);
  assert.deepEqual([b!.kind, b!.legal, b!.cleared, b!.legalBy, b!.legalNote, b!.note], ['thread', 'pass', true, 'reviewer-b', 'fine', null]);
  assert.deepEqual([c!.kind, c!.legal, c!.cleared, c!.legalBy], ['post', 'fail', false, 'reviewer-b']);
  assert.match(c!.note!, /Legal: fail by reviewer-b: "states a rate without disclosure"\. Approving records your OK; it is not sent until legal passes\./);
  // Approve stays on while legal fails: it records the human's OK, and the send path still holds the post.
  assert.equal(action(entries(input({ posts: [failed], publish: AGENT_GATE, humans: ['human'] }))[0]!, 'approve-post').disabled, undefined);

  // Gate off: the kind alone. No settings given means the defaults.
  const off = entries(input({ posts: [post({ kind: 'email' })] }))[0]!.post!;
  assert.deepEqual([off.kind, off.legal, off.note], ['email', 'off', null]);

  // human_kinds raises the gate: an agent's pass does not clear it, and the page says why.
  const raised: PublishConfig = { ...DEFAULT_PUBLISH, legal: { gate: 'agent', humanKinds: ['carousel'] } };
  const r = entries(input({ posts: [post({ kind: 'carousel', legal: { verdict: 'pass', by: 'reviewer-b', at: '2026-12-14T11:30:00Z' } })], publish: raised, humans: ['human'] }))[0]!.post!;
  assert.deepEqual([r.legal, r.cleared], ['pass', false]);
  assert.match(r.note!, /pass from reviewer-b is not from a human, so it does not count/);
  const none = entries(input({ posts: [post({ kind: 'carousel' })], publish: raised, humans: ['human'] }))[0]!.post!;
  assert.match(none.note!, /waiting for a pass from a human/);

  // An approved post still waiting on legal says so too.
  const approved = entries(input({ posts: [post({ state: 'approved', decidedBy: 'human' })], publish: AGENT_GATE, humans: ['human'] }))[0]!.post!;
  assert.match(approved.note!, /Approved; it is not sent until legal passes\./);
});

test('model: unreadable publish settings show the legal state as unknown, never off, and hold Approve', () => {
  const e = entries(input({ posts: [post()], publishError: 'lodestar.yaml: publish is invalid: legal.gate bad', humans: ['human'] }))[0]!;
  assert.equal(e.post!.legal, 'unknown');
  assert.match(e.post!.note!, /unknown, the publish settings in lodestar\.yaml can't be read/);
  assert.match(action(e, 'approve-post').disabled!, /publish settings .* can't be read/);
  assert.equal(action(e, 'reject-post').disabled, undefined, 'a human can still stop a post');
});

test('model: agent-written kind, legal by and note become one bounded line', () => {
  const nasty = 'a\nb\u202e\u001b[31m\u200bc\t' + 'x'.repeat(500);
  const p = post({ kind: nasty, legal: { verdict: 'fail', by: nasty, at: '2026-12-14T11:30:00Z', note: nasty } });
  const info = entries(input({ posts: [p], publish: AGENT_GATE, humans: ['human'] }))[0]!.post!;
  assert.ok(info.kind.length <= POST_TEXT_MAX.kind && info.legalBy!.length <= POST_TEXT_MAX.by && info.legalNote!.length <= POST_TEXT_MAX.note);
  for (const s of [info.kind, info.legalBy!, info.legalNote!, info.note!]) assert.ok(!CONTROL.test(s), JSON.stringify(s));
  assert.ok(info.kind.startsWith('a b'), info.kind);
  // The note quotes only the bounded fields: one line, no longer than its parts allow.
  assert.ok(info.note!.length < 40 + POST_TEXT_MAX.by + POST_TEXT_MAX.note + 80);
});

test('model: an unregistered identity, or the author, sees the publish actions off with the reason', () => {
  const p = post();
  // --as an id that is not registered as a human: both off, with the CLI's reason.
  const e = entries(input({ me: { id: 'ops-1', role: 'human' }, posts: [p], humans: ['human', 'riley'] }))[0]!;
  for (const cmd of ['approve-post', 'reject-post']) {
    assert.match(action(e, cmd).disabled!, /ops-1 declares the human role but is not registered as a human on the bus \(lodestar hello --role human\)/);
  }
  // The author (a registered human): Approve off, Reject on (as in the CLI).
  const mine = entries(input({ me: { id: 'riley', role: 'human' }, posts: [post({ author: 'riley' })], humans: ['human', 'riley'] }))[0]!;
  assert.match(action(mine, 'approve-post').disabled!, /author never approves/);
  assert.equal(action(mine, 'reject-post').disabled, undefined);
  // A registered human: both on.
  const ok = entries(input({ me: { id: 'riley', role: 'human' }, posts: [p], humans: ['human', 'riley'] }))[0]!;
  assert.deepEqual(ok.actions.map((a) => a.disabled), [undefined, undefined]);
  // Who is a human can't be read: both off, saying so.
  const unknown = entries(input({ posts: [p], humansError: 'unreadable presence record(s) on the bus: agents/x.json' }))[0]!;
  for (const a of unknown.actions) assert.match(a.disabled!, /who is a registered human can't be read/);
  // A read-only snapshot keeps its own reason.
  assert.ok(entries(input({ mode: 'snapshot', posts: [p], humans: ['human'] }))[0]!.actions.every((a) => a.disabled === 'read-only view'));
});

test('demo: posts carry kinds and the legal states', () => {
  const s = buildSnapshot(new DemoWorld({ seed: 1, now: NOW }).input());
  const infos = s.gates.find((g) => g.id === 'publish')!.entries.map((e) => e.post!);
  assert.deepEqual(new Set(infos.map((i) => i.legal)), new Set(['pass', 'pending', 'fail']));
  assert.ok(infos.every((i) => i.kind && i.kind !== 'post'));
  assert.ok(s.gates.find((g) => g.id === 'publish')!.entries.every((e) => e.actions.every((a) => !a.disabled)), 'the demo human may decide');
});

function config(repo: string, yaml: string): void {
  writeFileSync(join(repo, 'lodestar.yaml'), yaml);
}

test('live: an unregistered human-role id is refused on approve and reject, and the post is unchanged', async () => {
  const { clones: [a] } = makeRemote(1);
  hello(a!, 'human', 'riley');
  const p = queuePost(a!, builder, { channel: 'x', body: 'hi' });
  const before = JSON.stringify(listPosts(fetchBus(a!)));
  const ops = new LiveCommander(a!, { id: 'ops-1', role: 'human' });
  const approve = await ops.run('approve-post', { id: p.id });
  assert.equal(approve.ok, false);
  assert.match(approve.message, /ops-1 declares the human role but is not registered as a human/);
  const reject = await ops.run('reject-post', { id: p.id, reason: 'no' });
  assert.equal(reject.ok, false);
  assert.match(reject.message, /only a human rejects a post/);
  assert.equal(JSON.stringify(listPosts(fetchBus(a!))), before);
});

test('live: the author is refused on approve but may reject; a registered human approves legal-pending and the send path still holds it', async () => {
  const { clones: [a] } = makeRemote(1);
  config(a!, 'publish:\n  legal:\n    gate: agent\n');
  hello(a!, 'human', 'riley');
  const riley: Agent = { id: 'riley', role: 'human' };
  const own = queuePost(a!, riley, { channel: 'x', body: 'mine' });
  const cmd = new LiveCommander(a!, riley);
  const r = await cmd.run('approve-post', { id: own.id });
  assert.equal(r.ok, false);
  assert.match(r.message, /author/);
  assert.equal(listPosts(fetchBus(a!)).find((x) => x.id === own.id)!.state, 'queued');
  assert.ok((await cmd.run('reject-post', { id: own.id })).ok, 'a human author may reject its own post, as in the CLI');

  const p = queuePost(a!, builder, { channel: 'x', body: 'legal pending', kind: 'thread' });
  const ok = await cmd.run('approve-post', { id: p.id });
  assert.ok(ok.ok, ok.message);
  const approved = listPosts(fetchBus(a!)).find((x) => x.id === p.id)!;
  assert.equal(approved.state, 'approved');
  const send = sendVerdict(AGENT_GATE, approved, Date.now(), new Set(['human', 'riley']));
  assert.equal(send.ok, false);
  assert.match(send.reason, /legal gate/);

  // A registered human may still stop an approved, unsent post.
  assert.ok((await cmd.run('reject-post', { id: p.id })).ok);
  assert.equal(listPosts(fetchBus(a!)).find((x) => x.id === p.id)!.state, 'rejected');

  // And may approve a post whose legal check failed: it records the OK; the send path holds it.
  const q = queuePost(a!, builder, { channel: 'x', body: 'legal fail' });
  recordLegal(a!, reviewer, q.id, 'fail', 'no');
  assert.ok((await cmd.run('approve-post', { id: q.id })).ok);
  assert.equal(sendVerdict(AGENT_GATE, listPosts(fetchBus(a!)).find((x) => x.id === q.id)!, Date.now()).ok, false);
});

test('live: the bare default id "human" approves only once it is registered as a human (decision 0061)', async () => {
  const { clones: [a] } = makeRemote(1);
  const p = queuePost(a!, builder, { channel: 'x', body: 'hi' });
  const refused = await new LiveCommander(a!, human).run('approve-post', { id: p.id });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /human declares the human role but is not registered as a human/);
  assert.equal(listPosts(fetchBus(a!))[0]!.state, 'queued');
  registerHuman(a!);
  const r = await new LiveCommander(a!, human).run('approve-post', { id: p.id });
  assert.ok(r.ok, r.message);
  assert.equal(listPosts(fetchBus(a!))[0]!.state, 'approved');
});

test('live: an unreadable presence record makes both commands refuse; unreadable settings refuse approve', async () => {
  const { clones: [a] } = makeRemote(1);
  const p = queuePost(a!, builder, { channel: 'x', body: 'hi' });
  transact(a!, 'broken', identityOf(builder), () => [{ path: 'agents/x.json', content: '[]' }]);
  const cmd = new LiveCommander(a!, human);
  for (const c of ['approve-post', 'reject-post'] as const) {
    const r = await cmd.run(c, { id: p.id });
    assert.equal(r.ok, false, c);
    assert.match(r.message, /cannot tell who is a human/);
  }
  assert.equal(listPosts(fetchBus(a!))[0]!.state, 'queued');
  const live = await readLive(a!, human, { reliability: false });
  assert.match(live.humansError!, /cannot tell who is a human/);
  assert.ok(buildSnapshot(live).gates.find((g) => g.id === 'publish')!.entries[0]!.actions.every((x) => /can't be read/.test(x.disabled ?? '')));

  const { clones: [b] } = makeRemote(1);
  config(b!, 'publish:\n  legal:\n    gate: sometimes\n');
  const q = queuePost(b!, builder, { channel: 'x', body: 'hi' });
  const refused = await new LiveCommander(b!, human).run('approve-post', { id: q.id });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /publish is invalid/);
  assert.equal(listPosts(fetchBus(b!))[0]!.state, 'queued');
  const view = await readLive(b!, human, { reliability: false });
  assert.ok(view.warnings.some((w) => /legal state shown as unknown/.test(w)));
  assert.equal(buildSnapshot(view).gates.find((g) => g.id === 'publish')!.entries[0]!.post!.legal, 'unknown');
});

import { test } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, type Agent } from '../src/bus/agents.ts';
import { requestReview, submitReview, unreadableRequestGate } from '../src/review/review.ts';
import { assign, claim, listClaims, recall } from '../src/bus/claims.ts';
import { listMessages, post, type Message } from '../src/bus/messages.ts';
import { listEvents, logEvent } from '../src/bus/events.ts';
import { decidePost, decideTransition, listPosts, markPublished, publishTransition, queuePost, type QueuedPost } from '../src/bus/posts.ts';
import { Opportunity, type Opportunity as Opp } from '../src/matrix/schema.ts';
import { buildSnapshot, openAsks } from '../src/warroom/model.ts';
import { DemoWorld } from '../src/warroom/demo.ts';
import { renderPage, serve } from '../src/warroom/server.ts';
import { LiveCommander } from '../src/warroom/commands.ts';
import { readLive } from '../src/warroom/sources.ts';
import type { WarInput } from '../src/warroom/types.ts';
import { makeRemote, registerHuman } from './helpers.ts';

const human: Agent = { id: 'human', role: 'human' };
const builder: Agent = { id: 'builder-a', role: 'builder' };
const NOW = Date.parse('2026-12-14T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();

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

const msg = (over: Partial<Message>): Message => ({ id: `m-${Math.random()}`, from: 'builder-a', to: ['human'], kind: 'fyi', at: hoursAgo(1), body: 'hello', ...over });

function input(over: Partial<WarInput> = {}): WarInput {
  return {
    mode: 'live',
    source: 'test',
    now: NOW,
    me: human,
    opportunities: [],
    agents: [],
    claims: [],
    messages: [],
    events: [],
    posts: [],
    prs: [],
    apps: [],
    warnings: [],
    ...over,
  };
}

test('schema: theater is optional, defaults to platform, and rejects unknown theaters', () => {
  assert.ok(Opportunity.safeParse({ ...opp('OPP-0001'), theater: 'social' }).success);
  assert.ok(!Opportunity.safeParse({ ...opp('OPP-0001'), theater: 'marketing' }).success);
  const s = buildSnapshot(input({ opportunities: [opp('OPP-0001'), opp('OPP-0002', { theater: 'business' })] }));
  assert.deepEqual(s.items.map((i) => i.theater), ['platform', 'business']);
  assert.deepEqual(s.theaters.find((t) => t.id === 'business')!.items, ['OPP-0002']);
});

test('model: units stand in the theater of the item they hold; stale claims burn and need the human', () => {
  const s = buildSnapshot(
    input({
      opportunities: [opp('OPP-0001', { theater: 'communities' }), opp('OPP-0002')],
      agents: [{ id: 'builder-a', role: 'builder', startedAt: hoursAgo(5), lastSeenAt: hoursAgo(1), readCursor: null }],
      claims: [
        { opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(5), heartbeatAt: hoursAgo(1) },
        { opp: 'OPP-0002', agent: 'builder-gone', branch: 'b', claimedAt: hoursAgo(50), heartbeatAt: hoursAgo(30) },
      ],
    }),
  );
  const a = s.units.find((u) => u.id === 'builder-a')!;
  assert.equal(a.theater, 'communities');
  assert.equal(a.state, 'active');
  const gone = s.units.find((u) => u.id === 'builder-gone')!;
  assert.equal(gone.state, 'stale', 'a claim holder that never said hello still appears');
  assert.ok(s.units.some((u) => u.id === 'human'), 'the person at the table is always on the map');
  const stale = s.oracle.needsYou.find((n) => n.kind === 'stale-claim')!;
  assert.equal(stale.severity, 'serious');
  assert.deepEqual(stale.actions.map((x) => x.cmd), ['release-claim', 'dispatch']);
  assert.equal(s.theaters.find((t) => t.id === 'platform')!.condition, 'burning');
  assert.equal(s.items.find((i) => i.id === 'OPP-0001')!.status, 'in-progress');
});

test("model: a person's quiet claim is never stale on the Observatory (decision 0043)", () => {
  const quiet = (agent: string, opp = 'OPP-0001') => ({ opp, agent, branch: 'b', claimedAt: hoursAgo(50), heartbeatAt: hoursAgo(30) });
  const near = (agent: string, opp: string) => ({ opp, agent, branch: 'b', claimedAt: hoursAgo(25), heartbeatAt: hoursAgo(20) });
  const calm = (s: ReturnType<typeof buildSnapshot>, holder: string) => {
    assert.equal(s.items.find((i) => i.id === 'OPP-0001')!.stale, false);
    assert.ok(!s.oracle.needsYou.some((n) => n.kind === 'stale-claim'), 'no stale-claim card');
    assert.notEqual(s.units.find((u) => u.id === holder)!.state, 'stale');
    assert.notEqual(s.theaters.find((t) => t.id === 'platform')!.condition, 'burning');
    assert.ok(!s.oracle.prophecy.some((p) => p.includes('will go stale')), 'no "will go stale" prophecy');
    assert.equal(s.project.star.agents.stale, 0);
  };
  // The bare id "human", never registered: shown as a person, not crew.
  const bare = buildSnapshot(input({ me: null, opportunities: [opp('OPP-0001'), opp('OPP-0002')], claims: [quiet('human'), near('human', 'OPP-0002')], humans: ['human'] }));
  calm(bare, 'human');
  assert.equal(bare.units.find((u) => u.id === 'human')!.role, 'human');
  // A registered human with another id, from input.humans (humansOf).
  const austin = { id: 'person-a', role: 'human' as const, startedAt: hoursAgo(60), lastSeenAt: hoursAgo(30), readCursor: null };
  calm(buildSnapshot(input({ opportunities: [opp('OPP-0001')], agents: [austin], claims: [quiet('person-a')], humans: ['human', 'person-a'] })), 'person-a');
  // input.humans unreadable: the role-based fallback still knows the person.
  calm(buildSnapshot(input({ opportunities: [opp('OPP-0001')], agents: [austin], claims: [quiet('person-a')], humansError: 'unreadable' })), 'person-a');
  // input.humans present but without this id: the holder is an agent, and its quiet claim is stale.
  const agentHeld = buildSnapshot(input({ opportunities: [opp('OPP-0001'), opp('OPP-0002')], claims: [quiet('person-b'), near('person-b', 'OPP-0002')], humans: ['human'] }));
  assert.equal(agentHeld.items.find((i) => i.id === 'OPP-0001')!.stale, true);
  assert.ok(agentHeld.oracle.needsYou.some((n) => n.kind === 'stale-claim'));
  assert.equal(agentHeld.units.find((u) => u.id === 'person-b')!.role, 'builder');
  assert.ok(agentHeld.oracle.prophecy.some((p) => p.includes('OPP-0002 will go stale')));
});

test('openAsks: replies and later decisions close asks; done items close theirs', () => {
  const ask = msg({ id: 'a1', kind: 'decision-request', opp: 'OPP-0001', at: hoursAgo(3) });
  const q = msg({ id: 'q1', kind: 'question', at: hoursAgo(2) });
  const done = msg({ id: 'd1', kind: 'decision-request', opp: 'OPP-0009', at: hoursAgo(2) });
  const toBuilder = msg({ id: 'b1', kind: 'question', to: ['builder-b'] });
  assert.deepEqual(openAsks([ask, q, done, toBuilder], new Set(['OPP-0009'])).map((m) => m.id), ['a1', 'q1']);
  const reply = msg({ id: 'r1', from: 'human', to: ['builder-a'], kind: 'answer', replyTo: 'q1' });
  const decision = msg({ id: 'r2', from: 'human', to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', at: hoursAgo(1) });
  assert.deepEqual(openAsks([ask, q, reply, decision], new Set(), new Set(['human'])), [], 'a decision from a registered human closes the ask');
  assert.deepEqual(openAsks([ask, q, reply, decision], new Set()).map((m) => m.id), ['a1'], 'the bare id "human" decides nothing until registered (decision 0061)');
});

test('review gate entries: merge is offered only when another agent approved the current head', () => {
  const head = 'a'.repeat(40);
  const request = { pr: 7, author: 'builder-a', branch: 'opp/x', opp: 'OPP-0001', at: hoursAgo(2) };
  const review = (reviewer: string) => ({ pr: 7, sha: head, reviewer, verdict: 'approve' as const, blocking: 0, at: hoursAgo(1), body: 'ok' });
  const base = { opportunities: [opp('OPP-0001')], claims: [{ opp: 'OPP-0001', agent: 'builder-a', branch: 'opp/x', claimedAt: hoursAgo(3), heartbeatAt: hoursAgo(1) }] };

  const self = buildSnapshot(input({ ...base, prs: [{ pr: 7, request, reviews: [review('builder-a')], head }] }));
  const entry = self.gates.find((g) => g.id === 'review')!.entries[0]!;
  assert.equal(entry.state, 'waiting');
  assert.match(entry.actions.find((x) => x.cmd === 'merge')!.disabled ?? '', /pending/);

  const ok = buildSnapshot(input({ ...base, prs: [{ pr: 7, request, reviews: [review('reviewer-r')], head }] }));
  const merge = ok.gates.find((g) => g.id === 'review')!.entries[0]!.actions.find((x) => x.cmd === 'merge')!;
  assert.equal(merge.disabled, undefined);
  assert.ok(merge.confirm && merge.danger, 'merging asks for confirmation');
  assert.ok(ok.oracle.needsYou.some((n) => n.kind === 'merge'));
});

test('review gate entries: an unreadable review record keeps an approved head waiting, as `review status` does', () => {
  const head = 'a'.repeat(40);
  const request = { pr: 7, author: 'builder-a', branch: 'opp/x', opp: 'OPP-0001', at: hoursAgo(2) };
  const reviews = [{ pr: 7, sha: head, reviewer: 'reviewer-r', verdict: 'approve' as const, blocking: 0, at: hoursAgo(1), body: 'ok' }];
  const base = { opportunities: [opp('OPP-0001')] };
  const entryOf = (unreadable?: string[]) =>
    buildSnapshot(input({ ...base, prs: [{ pr: 7, request, reviews, head, ...(unreadable ? { unreadable } : {}) }] })).gates.find((g) => g.id === 'review')!.entries[0]!;

  const held = entryOf(['reviews/pr-7/bad.json']);
  assert.equal(held.state, 'waiting');
  assert.equal(held.detail, '1 unreadable review record(s) of PR #7: reviews/pr-7/bad.json; a human must repair or remove them on the bus');
  assert.equal(held.actions.find((x) => x.cmd === 'merge')!.disabled, 'review gate: pending');

  for (const clear of [entryOf(), entryOf([])]) {
    assert.equal(clear.state, 'clear');
    assert.equal(clear.actions.find((x) => x.cmd === 'merge')!.disabled, undefined);
  }
});

test('publish gate: only a human passes a post, and only approved posts can be published', () => {
  const p: QueuedPost = { id: 'p1', author: 'herald-x', theater: 'social', channel: 'x', body: 'hi', state: 'queued', queuedAt: hoursAgo(1) };
  assert.throws(() => decideTransition(p, builder, 'approve', undefined, hoursAgo(0)), /only a human/);
  assert.throws(() => publishTransition(p, undefined, hoursAgo(0)), /only approved/);
  const approved = decideTransition(p, human, 'approve', undefined, hoursAgo(0));
  assert.equal(publishTransition(approved, 'https://example.invalid/1', hoursAgo(0)).state, 'published');
  assert.throws(() => decideTransition(approved, human, 'approve', undefined, hoursAgo(0)), /already approved/);
  assert.equal(decideTransition(approved, human, 'reject', undefined, hoursAgo(0)).state, 'rejected', 'a human can pull an approved post before it is sent');

  const s = buildSnapshot(input({ posts: [p] }));
  assert.equal(s.gates.find((g) => g.id === 'publish')!.waiting, 1);
  assert.ok(s.oracle.needsYou.some((n) => n.kind === 'post' && n.actions[0]!.cmd === 'approve-post'));
});

test('read-only views disable every action', () => {
  const p: QueuedPost = { id: 'p1', author: 'herald-x', theater: 'social', channel: 'x', body: 'hi', state: 'queued', queuedAt: hoursAgo(1) };
  for (const s of [buildSnapshot(input({ mode: 'snapshot', posts: [p] })), buildSnapshot(input({ me: builder, posts: [p] }))]) {
    assert.equal(s.canCommand, false);
    const actions = [...s.oracle.needsYou.flatMap((n) => n.actions), ...s.gates.flatMap((g) => g.entries.flatMap((e) => e.actions))];
    assert.ok(actions.length > 0);
    assert.ok(actions.every((x) => x.disabled));
  }
});

test('oracle prophecy names the best next move and the keystone', () => {
  const s = buildSnapshot(
    input({
      opportunities: [
        opp('OPP-0001', { scores: { value: 9, time_criticality: 9, risk_reduction: 9, feasibility: 9, effort: 1, toil_hours_per_week: 0 } }),
        opp('OPP-0002'),
        opp('OPP-0003', { depends_on: ['OPP-0002'] }),
        opp('OPP-0004', { depends_on: ['OPP-0003'] }),
      ],
    }),
  );
  assert.match(s.oracle.prophecy[0]!, /^OPP-0001 is the best next move/);
  assert.ok(s.oracle.prophecy.some((p) => /OPP-0002 is the keystone: 2 open items/.test(p)));
  assert.equal(s.oracle.nextUp[0], 'OPP-0001');
});

test('demo world: orders change the world and simulated agents react', async () => {
  const w = new DemoWorld({ seed: 1, now: NOW });
  const before = buildSnapshot(w.input());
  assert.equal(before.mode, 'demo');
  assert.ok(before.theaters.every((t) => t.open > 0), 'every theater has forces in the demo');

  // PR #43 has no review yet: the gate refuses. PR #41 is approved: it merges and its item is done.
  assert.equal((await w.run('merge', { pr: '43' })).ok, false);
  assert.equal((await w.run('merge', { pr: '41' })).ok, true);
  assert.equal(w.opportunities.find((o) => o.id === 'OPP-0111')!.status, 'done');

  const post = w.posts.find((p) => p.state === 'queued')!;
  assert.equal((await w.run('approve-post', { id: post.id })).ok, true);
  assert.equal((await w.run('dispatch', { opp: 'OPP-0102', to: 'scout-9d21' })).ok, true);
  w.tick();
  w.tick();
  assert.equal(w.posts.find((p) => p.id === post.id)!.state, 'published');
  assert.equal(w.claims.find((c) => c.opp === 'OPP-0102')?.agent, 'scout-9d21');

  assert.equal((await w.run('ship', { app: 'harborbikes' })).ok, false, 'red critical journey: release refused');
  assert.equal((await w.run('ship', { app: 'ledgerleaf' })).ok, true);
  assert.equal((await w.run('dispatch', { opp: 'OPP-9999', to: 'builder' })).ok, false);
});

test('bus: posts, events and human assignment round-trip through a real remote', () => {
  const { clones: [a, b] } = makeRemote(2);
  registerHuman(a!);
  const p = queuePost(a!, builder, { channel: 'linkedin', body: 'Launch!', opp: 'OPP-0001' });
  assert.throws(() => decidePost(b!, builder, p.id, 'approve'), /only a human/);
  assert.throws(() => markPublished(a!, builder, p.id), /only approved/);
  decidePost(b!, human, p.id, 'approve');
  assert.equal(markPublished(a!, builder, p.id, 'https://example.invalid/p').state, 'published');
  assert.equal(listPosts(fetchBus(b!))[0]!.state, 'published');

  logEvent(a!, builder, { theater: 'communities', title: '14 members onboarded', severity: 'win' });
  assert.throws(() => logEvent(a!, builder, { theater: 'marketing' as never, title: 'x' }), /theater/);
  assert.deepEqual(listEvents(fetchBus(b!)).map((e) => e.title), ['14 members onboarded']);

  claim(a!, builder, 'OPP-0001', 'opp/OPP-0001-x');
  assert.throws(() => assign(b!, builder, 'OPP-0001', 'builder-c', 'opp/OPP-0001-x'), /only a human/);
  assign(b!, human, 'OPP-0001', 'builder-c', 'opp/OPP-0001-x');
  const c = listClaims(fetchBus(a!))[0]!;
  assert.equal(c.agent, 'builder-c');
  assert.match(c.note ?? '', /assigned by human \(was builder-a\)/);
});

test('server: localhost only, orders need the page token, snapshot pages carry none', async () => {
  const { url, close } = await serve({ repo: process.cwd(), port: 0, demo: true, me: human, reliability: false, intervalMs: 60_000 });
  try {
    const page = await (await fetch(url)).text();
    const token = /"token":"([0-9a-f]{48})"/.exec(page)?.[1];
    assert.ok(token, 'served page embeds the token');
    const order = (headers: Record<string, string>, body: unknown = { cmd: 'check-app', args: { app: 'ledgerleaf' } }) =>
      fetch(`${url}api/command`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await order({})).status, 403);
    assert.equal((await order({ 'x-war-token': 'nope' })).status, 403);
    assert.equal((await order({ 'x-war-token': token! }, { cmd: 'rm -rf', args: {} })).status, 400);
    const ok = await order({ 'x-war-token': token! });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { ok: boolean }).ok, true);
    // fetch() won't let us forge Host, so use a raw request like a rebinding attacker's page would.
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(url);
      request({ host: u.hostname, port: u.port, path: '/api/snapshot', headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on('error', reject).end();
    });
    assert.equal(status, 403, 'DNS-rebinding hosts are refused');
  } finally {
    close();
  }
  const html = renderPage(buildSnapshot(input({ mode: 'snapshot', messages: [msg({ body: '</script><script>alert(1)</script>' })] })), null);
  assert.ok(!html.includes('</script><script>alert(1)'), 'snapshot data cannot break out of the script tag');
  assert.match(html, /"token":null/);
});

test('live orders go through the bus as the human, with gates rechecked', async () => {
  const { clones: [a, b] } = makeRemote(2);
  registerHuman(a!);
  assert.throws(() => new LiveCommander(a!, builder), /human/);
  const cmd = new LiveCommander(a!, human);
  claim(b!, builder, 'OPP-0001', 'opp/OPP-0001-x');

  const r1 = await cmd.run('dispatch', { opp: 'OPP-0001', to: 'builder-c', note: 'take over' });
  assert.ok(r1.ok, r1.message);
  assert.equal(listClaims(fetchBus(b!))[0]!.agent, 'builder-c');
  const order = listMessages(fetchBus(b!)).find((m) => m.kind === 'order')!;
  assert.deepEqual([order.from, order.to, order.opp], ['human', ['builder-c'], 'OPP-0001']);

  const ask = post(b!, builder, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'plan' });
  assert.ok((await cmd.run('decide', { replyTo: ask.id, to: 'builder-a', opp: 'OPP-0001', verdict: 'approve', body: 'ship it' })).ok);
  assert.deepEqual(openAsks(listMessages(fetchBus(b!)), new Set(), new Set(['human'])), []);

  const p = queuePost(b!, builder, { channel: 'x', body: 'hi' });
  assert.ok((await cmd.run('approve-post', { id: p.id })).ok);
  assert.equal(listPosts(fetchBus(b!))[0]!.state, 'approved');

  assert.ok((await cmd.run('release-claim', { opp: 'OPP-0001' })).ok);
  assert.deepEqual(listClaims(fetchBus(b!)), []);

  assert.equal((await cmd.run('dispatch', { opp: 'OPP-0099', to: 'builder' })).ok, false, 'unknown items are refused');
  assert.equal((await cmd.run('message', { to: 'builder; rm -rf /', body: 'x' })).ok, false, 'recipients are validated');
  const merge = await cmd.run('merge', { pr: '1' });
  assert.equal(merge.ok, false, 'no token, no PR, no merge');
});

test('merge rechecks every precondition and pins the squash to the approved head', async () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  const HEAD = 'c'.repeat(40);
  claim(a!, builder, 'OPP-0001', 'opp/OPP-0001-x');
  requestReview(a!, builder, { pr: 5, branch: 'opp/OPP-0001-x', opp: 'OPP-0001' });

  type World = { pull: Record<string, unknown>; reviews: unknown[]; checks: unknown[] };
  const okWorld = (): World => ({
    pull: { state: 'open', merged: false, draft: false, head: { sha: HEAD, ref: 'opp/OPP-0001-x', repo: { full_name: 'o/r' } }, base: { ref: 'main' } },
    reviews: [{ user: { login: 'austin', type: 'User' }, state: 'APPROVED' }, { user: null, state: 'CHANGES_REQUESTED' }],
    checks: [
      { name: 'check', status: 'completed', conclusion: 'success' },
      { name: 'reliability', status: 'completed', conclusion: 'success' },
    ],
  });
  const calls: string[] = [];
  const commander = (w: World) =>
    new LiveCommander(a!, human, {
      token: () => 't',
      slug: () => 'o/r',
      prHead: () => HEAD,
      api: async (_t, path, init) => {
        calls.push(`${init?.method ?? 'GET'} ${path}${init?.body ? ' ' + String(init.body) : ''}`);
        if (path.endsWith('/pulls/5')) return w.pull;
        if (path.includes('/reviews')) return w.reviews;
        if (path.includes('/check-runs')) return { check_runs: w.checks };
        return null;
      },
    });

  // Gate pending: the author's own approval doesn't count, and nothing reaches GitHub.
  assert.match((await commander(okWorld()).run('merge', { pr: '5' })).message, /PENDING/);
  assert.equal(calls.length, 0);
  submitReview(a!, { id: 'reviewer-r', role: 'reviewer' }, { pr: 5, sha: HEAD, verdict: 'approve', blocking: 0, body: 'ok' });

  const refuse = async (tweak: (w: World) => void, why: RegExp) => {
    const w = okWorld();
    tweak(w);
    const r = await commander(w).run('merge', { pr: '5' });
    assert.equal(r.ok, false);
    assert.match(r.message, why);
  };
  await refuse((w) => ((w.pull.head as { sha: string }).sha = 'd'.repeat(40)), /head moved/);
  await refuse((w) => (w.pull.draft = true), /draft/);
  await refuse((w) => (w.pull.state = 'closed'), /not open/);
  await refuse((w) => w.reviews.push({ user: { login: 'austin', type: 'User' }, state: 'CHANGES_REQUESTED' }), /vetoed on GitHub by austin/);
  await refuse((w) => (w.checks = []), /no CI has run/);
  await refuse((w) => (w.checks = [{ name: 'check', status: 'in_progress', conclusion: null }]), /CI not green/);
  await refuse((w) => (w.checks = [{ name: 'check', status: 'completed', conclusion: 'failure' }]), /CI not green/);
  await refuse((w) => (w.checks = [{ name: 'lint', status: 'completed', conclusion: 'success' }]), /required CI not green on c{7}: check, reliability/);
  assert.ok(!calls.some((c) => c.startsWith('PUT')), 'no refused merge reached the merge endpoint');

  // A fork PR whose branch is named like ours merges, but its "branch" is never deleted here.
  calls.length = 0;
  const fork = okWorld();
  (fork.pull.head as { repo: unknown; ref: string }).repo = { full_name: 'mallory/r' };
  (fork.pull.head as { ref: string }).ref = 'lodestar-bus';
  const r1 = await commander(fork).run('merge', { pr: '5' });
  assert.ok(r1.ok, r1.message);
  assert.ok(calls.some((c) => c === `PUT /repos/o/r/pulls/5/merge {"merge_method":"squash","sha":"${HEAD}"}`), 'squash pinned to the approved head');
  assert.ok(!calls.some((c) => c.startsWith('DELETE')), 'fork branches are never deleted');
  assert.match(r1.message, /not in this repository/);

  // Same repository: the claim is released and the branch deleted.
  claim(a!, builder, 'OPP-0001', 'opp/OPP-0001-x');
  calls.length = 0;
  const r2 = await commander(okWorld()).run('merge', { pr: '5' });
  assert.ok(r2.ok, r2.message);
  assert.ok(calls.includes('DELETE /repos/o/r/git/refs/heads/opp/OPP-0001-x'));
  assert.deepEqual(listClaims(fetchBus(a!)), []);
});

test('hostile bus records never reach the page as markup', () => {
  const { clones: [a] } = makeRemote(1);
  const evil = 'x)" autofocus onfocus="alert(1)" x="';
  assert.throws(() => queuePost(a!, builder, { channel: 'x', body: 'hi', theater: evil as never }), /theater/);
  // Written around the API, straight onto the bus: listPosts drops it.
  transact(a!, 'evil', identityOf(builder), () => [
    { path: 'posts/evil.json', content: JSON.stringify({ id: 'evil', author: 'b', theater: evil, channel: 'x', body: 'hi', state: 'queued', queuedAt: hoursAgo(1) }) },
    { path: 'posts/js.json', content: JSON.stringify({ id: 'js', author: 'b', theater: 'social', channel: 'x', body: 'hi', state: 'published', queuedAt: hoursAgo(1), url: 'javascript:alert(1)' }) },
  ]);
  assert.deepEqual(listPosts(fetchBus(a!)), []);
  const p = queuePost(a!, builder, { channel: 'x', body: 'hi' });
  decidePost(a!, human, p.id, 'approve');
  assert.throws(() => markPublished(a!, builder, p.id, 'javascript:alert(1)'), /http\(s\)/);
  assert.throws(() => logEvent(a!, builder, { theater: 'social', title: 't', link: 'javascript:alert(1)' }), /http\(s\)/);
  // A post with no queuedAt next to a valid one is dropped instead of crashing the sort.
  transact(a!, 'broken', identityOf(builder), () => [{ path: 'posts/broken.json', content: JSON.stringify({ id: 'broken', author: 'b', theater: 'social', channel: 'x', body: 'hi', state: 'queued' }) }]);
  assert.deepEqual(listPosts(fetchBus(a!)).map((x) => x.id), [p.id]);
});

test('renderPage: bus text cannot break out of the data script, whatever it contains', () => {
  // `$'` and `` $` `` would expand to the rest/start of the page in a replacement string, and
  // `</script>` would close the data script.
  const hostile = "x $' $` $& $$ $1 </script><script>window.__pwned=1</script> \u2028 <!-- ]]>";
  const snapshot = buildSnapshot(input({ mode: 'snapshot', messages: [msg({ id: 'evil', body: hostile, from: hostile.slice(0, 20) })] }));
  const html = renderPage(snapshot, null, 'NONCE123');
  assert.equal(html.match(/<script/g)!.length, 1, 'exactly one script element');
  assert.equal(html.match(/<\/script>/g)!.length, 1);
  const boot = /window\.__WAR__ = ([^\n]*);\n/.exec(html)![1]!;
  assert.deepEqual(JSON.parse(boot).snapshot.couriers[0].body, hostile, 'the text arrives intact, as data');
  assert.match(html, /<script nonce="NONCE123">/);
  assert.match(html, /script-src 'nonce-NONCE123'/);
  assert.ok(!html.includes("'unsafe-inline'; style") || !/script-src[^;]*unsafe-inline/.test(html), 'no inline script allowance');
});

test('openAsks: only a human decision closes a plan; the asker cannot close its own ask', () => {
  const ask = msg({ id: 'ask1', kind: 'decision-request', opp: 'OPP-0001', at: hoursAgo(3) });
  const later = (over: Partial<Message>) => msg({ at: hoursAgo(1), ...over });
  const still = (...more: Message[]) => openAsks([ask, ...more], new Set(), new Set(['human', 'human-austin'])).map((m) => m.id);
  assert.deepEqual(still(later({ id: 'f', from: 'builder-a', to: ['human'], kind: 'fyi', replyTo: 'ask1' })), ['ask1'], "the asker's follow-up");
  assert.deepEqual(still(later({ id: 'p', from: 'buddy-b', to: ['builder-a'], kind: 'answer', replyTo: 'ask1', body: '+1' })), ['ask1'], "another agent's +1");
  assert.deepEqual(still(later({ id: 'd', from: 'builder-a', to: ['builder-a'], kind: 'decision', opp: 'OPP-0001' })), ['ask1'], "the agent's own decision");
  assert.deepEqual(still(later({ id: 'h', from: 'human-austin', to: ['builder-a'], kind: 'decision', replyTo: 'ask1' })), [], 'a human decision closes it');
  assert.deepEqual(still(later({ id: 'h2', from: 'human', to: ['builder-a'], kind: 'decision', opp: 'OPP-0001' })), [], 'so does a later human decision on the opp');

  const q = msg({ id: 'q', kind: 'question', at: hoursAgo(2) });
  assert.deepEqual(openAsks([q, later({ id: 'x', from: 'builder-a', kind: 'fyi', replyTo: 'q' })], new Set()).map((m) => m.id), ['q'], 'asker replying to itself');
  assert.deepEqual(openAsks([q, later({ id: 'y', from: 'buddy-b', kind: 'answer', replyTo: 'q' })], new Set()), [], 'anyone else answering a question');

  // Wired through the snapshot: a human unit's id counts as human.
  const s = buildSnapshot(input({ me: { id: 'human-austin', role: 'human' }, messages: [ask, later({ id: 'd2', from: 'builder-a', kind: 'decision', opp: 'OPP-0001' })] }));
  assert.equal(s.gates.find((g) => g.id === 'plan')!.waiting, 1);
});

test('recall removes only the holder the human saw', () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  claim(a!, builder, 'OPP-0001', 'opp/OPP-0001-x');
  assert.throws(() => recall(a!, builder, 'OPP-0001'), /only a human/);
  assert.throws(() => recall(a!, human, 'OPP-0001', 'builder-z'), /now held by builder-a/);
  assert.equal(listClaims(fetchBus(a!)).length, 1);
  assert.equal(recall(a!, human, 'OPP-0001', 'builder-a')?.agent, 'builder-a');
  assert.equal(recall(a!, human, 'OPP-0001'), null);
});

test('approving a post about an item never closes that item\'s open plan', async () => {
  const { clones: [a] } = makeRemote(1);
  registerHuman(a!);
  post(a!, builder, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'plan' });
  const p = queuePost(a!, { id: 'herald-b', role: 'builder' }, { channel: 'x', body: 'hi', opp: 'OPP-0001' });
  assert.ok((await new LiveCommander(a!, human).run('approve-post', { id: p.id })).ok);
  assert.equal(openAsks(listMessages(fetchBus(a!)), new Set()).length, 1);
  const s = buildSnapshot(await readLive(a!, human, { reliability: false }));
  assert.equal(s.gates.find((g) => g.id === 'plan')!.waiting, 1);

  // And a "+1" fyi from a bystander doesn't answer a blocker.
  const blocker = msg({ id: 'b', kind: 'blocker', at: hoursAgo(2) });
  assert.equal(openAsks([blocker, msg({ id: 'p1', from: 'buddy-b', kind: 'fyi', replyTo: 'b' })], new Set()).length, 1);
});

test('live reads skip hand-broken bus files instead of failing', async () => {
  const { clones: [a] } = makeRemote(1);
  post(a!, builder, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'plan' });
  claim(a!, builder, 'OPP-0001', 'opp/OPP-0001-x');
  transact(a!, 'broken', identityOf(builder), () => [
    { path: 'claims/OPP-0002.json', content: '{not json' },
    { path: 'agents/x.json', content: '[]' },
    { path: 'messages/zzzz-broken.md', content: '---\nfrom: x\nto: human\nkind: fyi\n---\n\nno timestamp, to is not a list' },
    { path: 'messages/aaaa-garbage.md', content: 'no front matter at all' },
    { path: 'reviews/pr-9/request.json', content: '{oops' },
    // A review with no request at all: not a PR anyone asked to review, so not shown.
    { path: 'reviews/pr-10/x.json', content: JSON.stringify({ pr: 10, sha: 'a'.repeat(40), reviewer: 'r', verdict: 'approve', blocking: 0, body: '', at: '2027-01-01T00:00:00Z' }) },
  ]);
  const saved = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  const input = await readLive(a!, human, { reliability: false }).finally(() => {
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved;
  });
  assert.deepEqual(input.claims.map((c) => c.opp), ['OPP-0001']);
  assert.equal(input.messages.length, 1);
  assert.ok(input.warnings.some((w) => /malformed record\(s\) under messages/.test(w)));
  // A PR whose request cannot be read is shown as pending, not skipped (as `review status` says).
  assert.ok(input.warnings.includes('review request for PR #9 is unreadable; shown as pending'));
  assert.deepEqual(input.prs.map((p) => [p.pr, p.request]), [[9, undefined]]);
  const s = buildSnapshot(input);
  assert.equal(s.gates.find((g) => g.id === 'plan')!.waiting, 1);
  assert.deepEqual(s.gates.find((g) => g.id === 'review')!.entries.map((e) => e.ref), ['pr-9']);
});

test('review gate entries: a PR whose review request is unreadable waits, with no action and no item', () => {
  const head = 'a'.repeat(40);
  const reviews = [{ pr: 9, sha: head, reviewer: 'reviewer-r', verdict: 'approve' as const, blocking: 0, at: hoursAgo(1), body: 'ok' }];
  const s = buildSnapshot(input({ opportunities: [opp('OPP-0001')], prs: [{ pr: 9, reviews, head }] }));
  const gate = s.gates.find((g) => g.id === 'review')!;
  const entry = gate.entries[0]!;
  assert.equal(entry.state, 'waiting');
  assert.equal(entry.label, 'PR #9 · review request unreadable');
  assert.equal(entry.detail, unreadableRequestGate(9).description);
  assert.deepEqual([entry.opp, entry.since, entry.theater], [null, null, 'platform']);
  // Nothing that writes to the bus: no merge (gateOf refuses it) and no reviewer to send (no item).
  assert.deepEqual(entry.actions, []);
  assert.ok(!s.oracle.needsYou.some((n) => n.kind === 'merge'));
  // Its reviews have no known author to address, so the ledger leaves them out.
  assert.ok(!s.ledger.some((e) => e.type === 'review'));
});

test('model: items carry due, owner and days left; overdue and undated human-led items need the human', () => {
  const s = buildSnapshot(
    input({
      opportunities: [
        opp('OPP-0001', { status: 'selected', due: '2026-12-12', owner: 'counsel', theater: 'business' }),
        opp('OPP-0002', { status: 'selected', due: '2026-12-13', owner: 'human', agent_mode: 'human-led' }),
        opp('OPP-0003', { status: 'selected', due: '2026-12-11' }),
        opp('OPP-0004', { status: 'selected', due: '2026-12-14' }),
        opp('OPP-0005', { status: 'selected', agent_mode: 'human-led', owner: 'ops' }),
        opp('OPP-0006', { status: 'done', due: '2026-12-01', actuals: { effort: 1, completed_at: '2026-12-02' } }),
        opp('OPP-0007'),
      ],
      claims: [{ opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(5), heartbeatAt: hoursAgo(1) }],
    }),
  );
  const pin = (id: string) => s.items.find((i) => i.id === id)!;
  assert.deepEqual([pin('OPP-0001').due, pin('OPP-0001').owner, pin('OPP-0001').daysLeft], ['2026-12-12', 'counsel', -2]);
  assert.equal(pin('OPP-0004').daysLeft, 0, 'due today');
  assert.deepEqual([pin('OPP-0006').due, pin('OPP-0006').daysLeft], ['2026-12-01', null], 'a done item keeps its date but stops counting');
  assert.deepEqual([pin('OPP-0007').due, pin('OPP-0007').owner, pin('OPP-0007').daysLeft], [null, null, null]);

  const due = s.oracle.needsYou.filter((n) => n.kind === 'due');
  assert.deepEqual(due.map((n) => [n.title, n.severity]), [
    ['OPP-0003 is 3 days overdue', 'serious'],
    ['OPP-0001 is 2 days overdue', 'serious'],
    ['OPP-0002 is 1 day overdue', 'serious'],
  ]);
  const byId = (id: string) => s.oracle.needsYou.find((n) => n.id === id)!;
  assert.equal(byId('due-OPP-0001').detail, 'Due 2026-12-12, owner counsel. Item OPP-0001');
  assert.equal(byId('due-OPP-0001').theater, 'business');
  assert.deepEqual(byId('due-OPP-0001').actions.map((a) => [a.cmd, a.args.to]), [['message', 'builder-a']], 'not the human\'s: ask whoever holds it');
  assert.deepEqual(byId('due-OPP-0002').actions.map((a) => [a.cmd, a.args.to]), [['message', 'human']]);
  assert.deepEqual(byId('due-OPP-0003').actions, [], 'no owner to ask and nobody holds it');
  const undated = s.oracle.needsYou.filter((n) => n.kind === 'undated');
  assert.deepEqual(undated.map((n) => [n.title, n.severity, n.actions.length]), [['OPP-0005 has no due date', 'info', 0]]);
});

test('gate rule lines are true at every automation level (OPP-0064)', () => {
  const rules = Object.fromEntries(buildSnapshot(input({ opportunities: [opp('OPP-0001')] })).gates.map((g) => [g.id, g.rule]));
  assert.equal(rules.plan, 'plans sent to the human stay here until a human answers; at hold or auto the plan check may clear the agent sooner');
  assert.equal(rules.publish, 'nothing goes out until approved; the publish check says who may approve, never the author');
  assert.equal(rules.review, 'a different agent must approve the exact head commit before merge');
  assert.equal(rules.release, 'release-critical journeys must be green on the real path');
});

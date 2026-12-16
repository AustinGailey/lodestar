import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchBus } from '../src/bus/bus.ts';
import { hello, type Agent } from '../src/bus/agents.ts';
import type { Message } from '../src/bus/messages.ts';
import { decidePost, queuePost } from '../src/bus/posts.ts';
import {
  CHECKS,
  LEVELS,
  PRESETS,
  currentPolicy,
  fileSettings,
  listOverrides,
  mergeVerdict,
  planVerdict,
  publishVerdict,
  releaseVerdict,
  resolve,
  selectVerdict,
  setLevel,
  workVerdict,
  type Policy,
} from '../src/autonomy/policy.ts';
import { makeRemote } from './helpers.ts';

const builder: Agent = { id: 'builder-a', role: 'builder' };
const reviewer: Agent = { id: 'reviewer-r', role: 'reviewer' };
const human: Agent = { id: 'austin', role: 'human' };
const HUMANS = new Set(['human', 'austin']);
const NOW = Date.parse('2026-12-14T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const at = (level: Policy['level'], extra: Partial<Parameters<typeof resolve>[0]> = {}) => resolve({ level, ...extra }, 'file');

const msg = (over: Partial<Message>): Message => ({
  id: over.id ?? `m-${Math.random()}`,
  from: 'builder-a',
  to: ['human'],
  kind: 'decision-request',
  opp: 'OPP-0001',
  at: hoursAgo(5),
  body: 'plan',
  ...over,
});

test('presets: the dial hands checks to agents one step at a time, and guided is today', () => {
  const handed = LEVELS.map((l) => CHECKS.filter((c) => PRESETS[l][c] !== 'human').length);
  assert.deepEqual(handed, [0, 1, 2, 6, 6]);
  assert.deepEqual(LEVELS.map((l) => PRESETS[l].select), ['human', 'human', 'human', 'auto', 'auto'], 'a human selects up to guided; the heading selects from autopilot');
  assert.equal(at('guided', { checks: { select: 'auto' } }).checks.select, 'auto', 'select can be handed over on its own');
  assert.equal(selectVerdict(at('guided')).ok, false);
  assert.equal(selectVerdict(at('autopilot')).ok, true);
  assert.deepEqual(PRESETS.guided, { work: 'auto', select: 'human', plan: 'human', merge: 'auto', release: 'human', publish: 'human' });
  assert.equal(PRESETS.autopilot.publish, 'hold', 'autopilot still holds public posts for a human');
  assert.equal(PRESETS.full.publish, 'auto');
  assert.equal(at('autopilot', { checks: { publish: 'human' } }).checks.publish, 'human', 'per-check override');
});

test('work: manual refuses self-claims, but a human order to the agent, its role or all lets it claim', () => {
  assert.equal(workVerdict(at('manual'), builder).ok, false);
  assert.equal(workVerdict(at('manual'), human).ok, true);
  assert.equal(workVerdict(at('assisted'), builder).ok, true);
  const order = (over: Partial<Message>) => msg({ kind: 'order', from: 'austin', to: ['builder'], ...over });
  const ctx = (m: Message[]) => ({ opp: 'OPP-0001', messages: m, humans: HUMANS });
  assert.equal(workVerdict(at('manual'), builder, ctx([order({})])).ok, true, 'role-dispatched order');
  assert.equal(workVerdict(at('manual'), builder, ctx([order({ to: ['builder-a'] })])).ok, true);
  assert.equal(workVerdict(at('manual'), builder, ctx([order({ to: ['reviewer'] })])).ok, false, 'order for another role');
  assert.equal(workVerdict(at('manual'), builder, ctx([order({ from: 'builder-z' })])).ok, false, 'only a human orders work');
  assert.equal(workVerdict(at('manual'), builder, ctx([order({ opp: 'OPP-0002' })])).ok, false, 'order for another item');
});

test('plan: human mode needs a human decision; agent decisions do not count', () => {
  const ask = msg({ id: 'ask' });
  const agentYes = msg({ id: 'a', kind: 'decision', from: 'reviewer-r', replyTo: 'ask', at: hoursAgo(4), body: 'Approved. Go ahead.' });
  const humanYes = msg({ id: 'h', kind: 'decision', from: 'austin', replyTo: 'ask', at: hoursAgo(3), body: 'Approved. Go ahead.' });
  const humanNo = msg({ id: 'n', kind: 'decision', from: 'austin', replyTo: 'ask', at: hoursAgo(2), body: 'Not yet. Revise the plan and ask again.' });
  const guided = at('guided');
  assert.equal(planVerdict(guided, [], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false, 'no plan yet');
  assert.equal(planVerdict(guided, [ask, agentYes], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false);
  assert.equal(planVerdict(guided, [ask, humanYes], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, true);
  assert.equal(planVerdict(guided, [ask, humanYes, humanNo], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false, 'latest human word wins');
  for (const body of ['No. Too risky, drop it.', 'Rejected', 'Hold off until Monday', 'Not now']) {
    const no = msg({ kind: 'decision', from: 'austin', replyTo: 'ask', at: hoursAgo(1), body });
    assert.equal(planVerdict(guided, [ask, no], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false, `"${body}" is not an approval`);
    const hold = at('guided', { checks: { plan: 'hold' } });
    assert.equal(planVerdict(hold, [msg({ id: 'ask', at: hoursAgo(9) }), no], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false, `"${body}" stops a held plan`);
  }
});

test('plan: auto takes a reviewer\'s approval, never the requester\'s own; a human "not yet" still wins', () => {
  const auto = at('autopilot');
  const R = new Set(['reviewer-r']);
  const ask = msg({ id: 'ask' });
  const self = msg({ kind: 'decision', from: 'builder-a', replyTo: 'ask', at: hoursAgo(4), body: 'Approved.' });
  const other = msg({ kind: 'decision', from: 'reviewer-r', replyTo: 'ask', at: hoursAgo(4), body: 'Approved. Go ahead.' });
  const otherNo = msg({ kind: 'decision', from: 'reviewer-r', replyTo: 'ask', at: hoursAgo(3), body: 'Not yet: split it.' });
  const humanNo = msg({ kind: 'decision', from: 'austin', opp: 'OPP-0001', at: hoursAgo(1), body: 'Not yet.' });
  assert.equal(planVerdict(auto, [ask, self], 'OPP-0001', 'builder-a', HUMANS, NOW, new Set(['builder-a'])).ok, false);
  assert.equal(planVerdict(auto, [ask, other], 'OPP-0001', 'builder-a', HUMANS, NOW, R).ok, true);
  assert.equal(planVerdict(auto, [ask, other], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false, 'only reviewers approve plans');
  assert.equal(planVerdict(auto, [ask, other, otherNo], 'OPP-0001', 'builder-a', HUMANS, NOW, R).ok, false);
  assert.equal(planVerdict(auto, [ask, other, humanNo], 'OPP-0001', 'builder-a', HUMANS, NOW, R).ok, false);
  const stale = msg({ kind: 'decision', from: 'reviewer-r', at: hoursAgo(9), body: 'Approved.' });
  assert.equal(planVerdict(auto, [stale, ask], 'OPP-0001', 'builder-a', HUMANS, NOW, R).ok, false, 'a decision older than the plan does not count');
});

test('plan: hold passes once the window goes by without a human decision', () => {
  const hold = at('guided', { checks: { plan: 'hold' }, hold_hours: 4 });
  assert.equal(planVerdict(hold, [msg({ at: hoursAgo(3) })], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false);
  assert.equal(planVerdict(hold, [msg({ at: hoursAgo(5) })], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, true);
});

test('merge: the review gate always applies; human, hold and auto on top of it', () => {
  const ok = { gate: 'success' as const, approvedAt: hoursAgo(1), humanApproved: false, humanObjected: false };
  assert.equal(mergeVerdict(at('full'), { ...ok, gate: 'pending' }, NOW).ok, false);
  assert.equal(mergeVerdict(at('full'), { ...ok, humanObjected: true }, NOW).ok, false, 'a human veto wins at every level');
  assert.equal(mergeVerdict(at('guided'), ok, NOW).ok, true);
  assert.equal(mergeVerdict(at('assisted'), ok, NOW).ok, false);
  assert.equal(mergeVerdict(at('assisted'), { ...ok, humanApproved: true }, NOW).ok, true);
  const hold = at('assisted', { checks: { merge: 'hold' }, hold_hours: 2 });
  assert.equal(mergeVerdict(hold, ok, NOW).ok, false);
  assert.equal(mergeVerdict(hold, { ...ok, approvedAt: hoursAgo(3) }, NOW).ok, true);
});

test('release and publish follow the level; agents never approve their own posts', () => {
  assert.equal(releaseVerdict(at('guided'), builder).ok, false);
  assert.equal(releaseVerdict(at('guided'), human).ok, true);
  assert.equal(releaseVerdict(at('autopilot'), builder).ok, true);
  const post = { author: 'builder-a', queuedAt: hoursAgo(1) };
  assert.equal(publishVerdict(at('full'), builder, post, NOW).ok, false, 'own post');
  assert.equal(publishVerdict(at('full'), reviewer, post, NOW).ok, true);
  assert.equal(publishVerdict(at('autopilot'), reviewer, post, NOW).ok, false, '1h into a 4h hold');
  assert.equal(publishVerdict(at('autopilot'), reviewer, { ...post, queuedAt: hoursAgo(5) }, NOW).ok, true);
  assert.equal(publishVerdict(at('guided'), reviewer, { ...post, queuedAt: hoursAgo(50) }, NOW).ok, false);
  assert.equal(publishVerdict(at('full'), reviewer, { ...post, state: 'rejected' }, NOW).ok, false, 'only queued posts can be approved');
  assert.equal(publishVerdict(at('full'), human, { ...post, state: 'published' }, NOW).ok, false);
});

test('hold windows can differ per check', () => {
  const p = at('assisted', { checks: { plan: 'hold', merge: 'hold', publish: 'hold' }, hold_hours: { merge: 1, publish: 8 } });
  assert.deepEqual(p.hold, { plan: 4, merge: 1, publish: 8 });
  const ok = { gate: 'success' as const, approvedAt: hoursAgo(2), humanApproved: false, humanObjected: false };
  assert.equal(mergeVerdict(p, ok, NOW).ok, true, '2h into a 1h merge window');
  const post = { author: 'builder-a', queuedAt: hoursAgo(5) };
  assert.equal(publishVerdict(p, reviewer, post, NOW).ok, false, '5h into an 8h publish window');
  assert.match(publishVerdict(p, reviewer, post, NOW).reason, /3\.0h left in the 8h window/);
  assert.equal(publishVerdict(p, reviewer, { ...post, queuedAt: hoursAgo(9) }, NOW).ok, true);
  assert.equal(planVerdict(p, [msg({ at: hoursAgo(3) })], 'OPP-0001', 'builder-a', HUMANS, NOW).ok, false, '3h into the default 4h plan window');
  assert.deepEqual(at('full', { hold_hours: 2 }).hold, { plan: 2, merge: 2, publish: 2 });
});

test('policy source: lodestar.yaml sets the default; a human override on the bus wins; agents cannot turn the dial', () => {
  const { clones: [a, b] } = makeRemote(2);
  assert.equal(currentPolicy(a!, fetchBus(a!), HUMANS).level, 'guided');
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: assisted\n  hold_hours: 2\n');
  assert.equal(fileSettings(a!)?.level, 'assisted');
  assert.deepEqual(currentPolicy(a!, fetchBus(a!), HUMANS).hold, { plan: 2, merge: 2, publish: 2 });
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: full\n  hold_hours: { publish: 8 }\n');
  assert.deepEqual(currentPolicy(a!, fetchBus(a!), HUMANS).hold, { plan: 4, merge: 4, publish: 8 });
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: full\n  hold_hours: { release: 8 }\n');
  assert.throws(() => fileSettings(a!), /hold_hours/);
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: assisted\n  checks: { release: hold }\n');
  assert.throws(() => fileSettings(a!), /release can't be on hold/);
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: guided\n  checks: { select: hold }\n');
  assert.throws(() => fileSettings(a!), /select can't be on hold/);
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: assisted\n');

  assert.throws(() => setLevel(b!, builder, { level: 'full' }), /only a human/);
  // Declaring the role is not enough: the human is registered on the bus first (decision 0061).
  assert.throws(() => setLevel(b!, human, { level: 'full' }), /austin declares the human role but is not registered/);
  hello(b!, 'human', 'austin');
  setLevel(b!, human, { level: 'autopilot', checks: { publish: 'human' } });
  const p = currentPolicy(a!, fetchBus(a!), HUMANS);
  assert.equal(p.level, 'autopilot');
  assert.equal(p.source, 'bus');
  assert.equal(p.checks.publish, 'human');
  assert.equal(listOverrides(fetchBus(a!), new Set(['someone-else'])).length, 0, 'records from identities that are not human are ignored');
});

test('bus: an agent approves a post only when the level allows it', () => {
  const { clones: [a, b] } = makeRemote(2);
  const p = queuePost(a!, builder, { channel: 'linkedin', body: 'Launch!' });
  const deny = () => ({ ok: false, reason: 'on hold for a human' });
  const allow = () => ({ ok: true, reason: 'auto' });
  assert.throws(() => decidePost(b!, reviewer, p.id, 'approve'), /only a human/);
  assert.throws(() => decidePost(b!, reviewer, p.id, 'approve', undefined, deny), /on hold/);
  assert.throws(() => decidePost(b!, reviewer, p.id, 'reject', 'no', allow), /only a human/, 'agents never reject on a human\'s behalf');
  assert.equal(decidePost(b!, reviewer, p.id, 'approve', undefined, allow).state, 'approved');
});

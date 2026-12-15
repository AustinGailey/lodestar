import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, type Agent } from '../src/bus/agents.ts';
import { claimPath, listClaims, type Claim } from '../src/bus/claims.ts';
import { listMessages, newMessage, type Message } from '../src/bus/messages.ts';
import { listEvents } from '../src/bus/events.ts';
import { ARCHIVE_DIR, REAP_TAG, planArchive, planClaims, reap } from '../src/bus/reaper.ts';
import { planVerdict, resolve } from '../src/autonomy/policy.ts';
import { git } from '../src/git.ts';
import { makeRemote } from './helpers.ts';

const reaper: Agent = { id: 'reviewer-r', role: 'reviewer' };
const NOW = Date.parse('2026-12-14T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const HUMANS = new Set(['human']);
const claimOf = (opp: string, agent: string, hb: number, extra: Partial<Claim> = {}): Claim => ({ opp, agent, branch: `opp/${opp}`, claimedAt: hoursAgo(hb + 1), heartbeatAt: hoursAgo(hb), ...extra });
const msg = (over: Partial<Message>): Message => ({ id: `m${Math.random()}`, from: 'builder-a', to: ['human'], kind: 'fyi', at: hoursAgo(1), body: 'x', ...over });
const warning = (c: Claim, h: number) => msg({ kind: 'blocker', from: 'someone', to: [c.agent], opp: c.opp, at: hoursAgo(h), body: `${REAP_TAG} stale` });

test('claims: warn first, release after the grace period, a heartbeat starts over', () => {
  const stale = claimOf('OPP-0001', 'builder-a', 30);
  assert.deepEqual(planClaims([stale, claimOf('OPP-0002', 'builder-b', 2)], [], { now: NOW }).warn.map((c) => c.opp), ['OPP-0001']);
  const warnedRecently = planClaims([stale], [warning(stale, 5)], { now: NOW, graceHours: 24 });
  assert.equal(warnedRecently.warn.length + warnedRecently.release.length, 0, 'inside the grace period nothing happens');
  assert.deepEqual(planClaims([stale], [warning(stale, 25)], { now: NOW, graceHours: 24 }).release.map((r) => r.claim.opp), ['OPP-0001']);
  // A warning from before the last heartbeat doesn't count: the holder came back, then went quiet again.
  const again = claimOf('OPP-0001', 'builder-a', 26);
  assert.equal(planClaims([again], [warning(again, 27)], { now: NOW }).warn.length, 1);
  // A warning to a previous holder doesn't count for a new one.
  assert.equal(planClaims([claimOf('OPP-0001', 'builder-z', 30)], [warning(stale, 25)], { now: NOW }).warn.length, 1);
  // An untagged blocker isn't the reaper's.
  assert.equal(planClaims([stale], [{ ...warning(stale, 25), body: 'stuck' }], { now: NOW }).warn.length, 1);
});

test('claims: a claim carrying a human decision is warned but never released', () => {
  const c = claimOf('OPP-0003', 'builder-a', 50, { humanDecision: 'Austin chose X' });
  assert.equal(planClaims([c], [], { now: NOW }).warn.length, 1);
  const later = planClaims([c], [warning(c, 40)], { now: NOW });
  assert.deepEqual([later.release.length, later.keptForHuman.length], [0, 1]);
});

test('claims: a claim held by a human is never warned or released', () => {
  const c = claimOf('OPP-0004', 'austin', 100);
  const plan = planClaims([c], [], { now: NOW, humans: new Set(['austin']) });
  assert.deepEqual([plan.warn.length, plan.release.length, plan.keptForHuman.length], [0, 0, 0]);
  assert.equal(planClaims([c], [], { now: NOW }).warn.length, 1, 'only known humans are exempt');
});

test('archive: whole old conversations about closed items; open asks and open items stay', () => {
  const closed = new Set(['OPP-0001']);
  const old = 40 * 24;
  const ask = msg({ id: 'ask', kind: 'question', opp: 'OPP-0001', at: hoursAgo(old) });
  const reply = msg({ id: 'reply', kind: 'answer', from: 'reviewer-r', to: ['builder-a'], replyTo: 'ask', opp: 'OPP-0001', at: hoursAgo(old - 1) });
  const fresh = msg({ id: 'fresh', kind: 'fyi', opp: 'OPP-0001', at: hoursAgo(2) });
  const freshReply = msg({ id: 'freshReply', kind: 'fyi', replyTo: 'oldParent', opp: 'OPP-0001', at: hoursAgo(2) });
  const oldParent = msg({ id: 'oldParent', kind: 'fyi', opp: 'OPP-0001', at: hoursAgo(old) });
  const openItem = msg({ id: 'openItem', kind: 'fyi', opp: 'OPP-0002', at: hoursAgo(old) });
  const toOpenItem = msg({ id: 'toOpen', kind: 'fyi', to: ['OPP-0002'], at: hoursAgo(old) });
  const general = msg({ id: 'general', kind: 'fyi', at: hoursAgo(old) });
  const unanswered = msg({ id: 'unanswered', kind: 'question', at: hoursAgo(old) });
  const ids = planArchive([ask, reply, fresh, oldParent, freshReply, openItem, toOpenItem, general, unanswered], closed, HUMANS, { now: NOW });
  assert.deepEqual(ids.sort(), ['ask', 'general', 'reply']);
});

test('archive: a plan check gives the same answer before and after', () => {
  const policy = resolve({ level: 'guided' }, 'file');
  const plan = msg({ id: 'plan', kind: 'decision-request', opp: 'OPP-0002', at: hoursAgo(40 * 24) });
  const ok = msg({ id: 'ok', kind: 'decision', from: 'human', to: ['builder-a'], replyTo: 'plan', opp: 'OPP-0002', at: hoursAgo(40 * 24 - 1), body: 'Approved' });
  const done = msg({ id: 'done', kind: 'decision-request', opp: 'OPP-0001', at: hoursAgo(40 * 24) });
  const all = [plan, ok, done];
  const archived = new Set(planArchive(all, new Set(['OPP-0001']), HUMANS, { now: NOW }));
  const after = all.filter((m) => !archived.has(m.id));
  for (const opp of ['OPP-0001', 'OPP-0002']) {
    assert.equal(planVerdict(policy, after, opp, 'builder-a', HUMANS, NOW).ok, planVerdict(policy, all, opp, 'builder-a', HUMANS, NOW).ok, opp);
  }
});

test('reap on a real bus: one warning, then release with an event; dry run makes no commit', () => {
  const { clones: [a] } = makeRemote(1);
  const holder = claimOf('OPP-0001', 'builder-a', 0);
  const t0 = Date.now();
  const write = (changes: { path: string; content: string }[]) => transact(a!, 'seed', identityOf(reaper), () => changes);
  write([{ path: claimPath('OPP-0001'), content: JSON.stringify({ ...holder, heartbeatAt: new Date(t0 - 30 * 3600_000).toISOString() }) }]);
  const opts = { closed: new Set<string>(), humans: HUMANS };

  const before = fetchBus(a!).commit;
  const dry = reap(a!, reaper, { ...opts, dryRun: true });
  assert.equal(dry.warn.length, 1);
  assert.equal(fetchBus(a!).commit, before, 'dry run: bus ref unchanged');

  reap(a!, reaper, opts);
  reap(a!, reaper, opts); // a second run in the grace period adds nothing
  const warnings = listMessages(fetchBus(a!)).filter((m) => m.kind === 'blocker');
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.body.startsWith(REAP_TAG) && warnings[0]!.to.includes('builder-a'));
  assert.equal(listClaims(fetchBus(a!)).length, 1);

  const r = reap(a!, reaper, { ...opts, now: () => Date.now() + 25 * 3600_000 });
  assert.deepEqual(r.release.map((x) => x.claim.opp), ['OPP-0001']);
  const view = fetchBus(a!);
  assert.equal(listClaims(view).length, 0);
  const ev = listEvents(view).find((e) => e.severity === 'warning');
  assert.match(ev!.title, /OPP-0001 \(was builder-a\)/);
  assert.match(ev!.detail!, /Last heartbeat/);
});

test('reap on a real bus: old messages move to the archive in one commit', () => {
  const { clones: [a] } = makeRemote(1);
  const old = new Date(Date.now() - 40 * 24 * 3600_000).toISOString();
  const m1 = newMessage('builder-a', { to: ['all'], kind: 'fyi', body: 'old news' }, old);
  const m2 = newMessage('builder-a', { to: ['all'], kind: 'fyi', body: 'also old' }, old);
  transact(a!, 'seed', identityOf(reaper), () => [{ path: m1.path, content: m1.content }, { path: m2.path, content: m2.content }]);
  const before = fetchBus(a!).commit!;
  const r = reap(a!, reaper, { closed: new Set(), humans: HUMANS });
  assert.equal(r.archive.length, 2);
  const view = fetchBus(a!);
  assert.equal(listMessages(view).length, 0);
  assert.equal(view.list(ARCHIVE_DIR).length, 2);
  assert.equal(git(a!, ['rev-list', '--count', `${before}..${view.commit}`]), '1', 'one commit for the archive (no claims to touch)');
});

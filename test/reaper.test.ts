import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, type Agent } from '../src/bus/agents.ts';
import { claimPath, listClaims, type Claim } from '../src/bus/claims.ts';
import { listMessages, newMessage, type Message } from '../src/bus/messages.ts';
import { listEvents } from '../src/bus/events.ts';
import { ARCHIVE_DIR, DEFAULT_SIGNAL_DAYS, KEEP_PERIODS, MIN_SIGNAL_DAYS, REAP_TAG, SIGNAL_ARCHIVE_DIR, falseAlarmItems, planArchive, planArchiveWithFalseAlarms, planClaims, planSignalArchive, reap } from '../src/bus/reaper.ts';
import { closeIncident, fixItem, listIncidents, openIncident, type Incident } from '../src/bus/incidents.ts';
import { closedOnMain, matrixOnMain } from '../src/matrix/durable.ts';
import { parseSignalsConfig } from '../src/signals/config.ts';
import { assessSignal, assessSignals, granularityOfName, nextPeriod, readSignals, recordSignals, signalPath, type SignalRecord } from '../src/signals/signals.ts';
import { LEVELS, planVerdict, resolve, workVerdict } from '../src/autonomy/policy.ts';
import { git } from '../src/git.ts';
import { makeRemote, OPP_YAML } from './helpers.ts';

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

// ── false alarms: a closed incident whose fix item never reached main ────────────────────────────
const RUN = 'https://example.invalid/acme/app/actions/runs/1';
const inc = (over: Partial<Incident> = {}): Incident => {
  const id = over.id ?? 'INC-20261101-uptime';
  const fix = over.opp ?? 'OPP-0009';
  return { id, check: 'uptime', url: RUN, urls: [RUN], opp: fix, item: fixItem(fix, { id, check: 'uptime', url: RUN }), state: 'closed', openedAt: hoursAgo(41 * 24), openedBy: 'ci-uptime', ...over };
};
const MAIN = new Set(['OPP-0001']);

test('false alarms: only a closed incident whose fix item is not on main and has no claim', () => {
  const ids = (incidents: Incident[], claims: Claim[] = [], ...main: [(Set<string> | undefined)?]) => [...falseAlarmItems(incidents, claims, main.length ? main[0] : MAIN)];
  assert.deepEqual(ids([inc()]), ['OPP-0009']);
  assert.deepEqual(ids([inc({ state: 'open' })]), [], 'an open incident');
  assert.deepEqual(ids([inc()], [], new Set(['OPP-0001', 'OPP-0009'])), [], 'on main, open or not: the usual rule applies');
  assert.deepEqual(ids([inc()], [claimOf('OPP-0009', 'builder-a', 1)]), [], 'a live claim');
  assert.deepEqual(ids([inc()], [claimOf('OPP-0009', 'builder-a', 300)]), [], 'a stale claim is still a claim');
  assert.deepEqual(ids([inc()], [], undefined), [], 'main was not read: nothing');
  assert.deepEqual(ids([inc()], [], new Set()), ['OPP-0009'], 'main was read and is empty: that is an answer');
  // Every incident naming the item must be closed, whichever comes first.
  const reopened = inc({ id: 'INC-20261102-uptime', state: 'open' });
  assert.deepEqual(ids([inc(), reopened]), []);
  assert.deepEqual(ids([reopened, inc()]), []);
  assert.deepEqual(ids([inc(), inc({ id: 'INC-20261102-uptime' }), inc({ id: 'INC-20261103-journey', opp: 'OPP-0010' })]).sort(), ['OPP-0009', 'OPP-0010']);
});

test('archive: a false alarm moves under the unchanged rules; nothing is widened without main', () => {
  const old = 40 * 24;
  const blocker = msg({ id: 'blocker', from: 'ci-uptime', kind: 'blocker', opp: 'OPP-0009', at: hoursAgo(old) });
  // Closed by its opener: a reply from the asker closes nothing, so only the widened set lets it go.
  const answer = msg({ id: 'answer', from: 'ci-uptime', kind: 'answer', opp: 'OPP-0009', replyTo: 'blocker', at: hoursAgo(old - 1) });
  const other = msg({ id: 'other', kind: 'fyi', opp: 'OPP-0002', at: hoursAgo(old) });
  const all = [blocker, answer, other];
  const run = (over: Partial<Parameters<typeof planArchiveWithFalseAlarms>[1]> = {}, messages = all) => planArchiveWithFalseAlarms(messages, { closed: new Set(), humans: HUMANS, incidents: [inc()], claims: [], onMain: MAIN, now: NOW, ...over }).sort();
  assert.deepEqual(run(), ['answer', 'blocker']);
  assert.deepEqual(run({ onMain: undefined }), [], 'main unreadable');
  assert.deepEqual(run({ claims: [claimOf('OPP-0009', 'builder-a', 300)] }), [], 'claimed');
  assert.deepEqual(run({ incidents: [inc({ state: 'open' })] }), [], 'still open');
  assert.deepEqual(run({ incidents: [] }), [], 'no incident: exactly planArchive');
  assert.deepEqual(run({ incidents: [] }), planArchive(all, new Set(), HUMANS, { now: NOW }));
  // Age: the closing answer is in the conversation, so nothing moves until it is old too.
  assert.deepEqual(run({}, [blocker, { ...answer, at: hoursAgo(29 * 24) }]), []);
  // Open asks: a human's unanswered question in the same conversation, about another open item, keeps it.
  assert.deepEqual(run({}, [blocker, answer, msg({ id: 'q', kind: 'question', opp: 'OPP-0002', replyTo: 'answer', at: hoursAgo(old - 2) })]), []);
});

test('archive: a plan check gives the same answer before and after, for a false alarm too', () => {
  const old = 40 * 24;
  const humans = new Set(['human']);
  const blocker = msg({ id: 'blocker', from: 'ci-uptime', kind: 'blocker', opp: 'OPP-0009', at: hoursAgo(old) });
  const answer = msg({ id: 'answer', from: 'ci-uptime', kind: 'answer', opp: 'OPP-0009', replyTo: 'blocker', at: hoursAgo(old - 1) });
  // A plan with a human's approval, a human decision made on the blocker's own thread, and an order.
  const plan = msg({ id: 'plan', kind: 'decision-request', opp: 'OPP-0009', at: hoursAgo(old - 2) });
  const ok = msg({ id: 'ok', kind: 'decision', from: 'human', to: ['builder-a'], replyTo: 'plan', opp: 'OPP-0009', at: hoursAgo(old - 3), body: 'Approved' });
  const loose = msg({ id: 'loose', kind: 'decision', from: 'human', to: ['builder-a'], opp: 'OPP-0009', at: hoursAgo(old - 4), body: 'Approved, go ahead' });
  const order = msg({ id: 'order', kind: 'order', from: 'human', to: ['builder'], opp: 'OPP-0009', at: hoursAgo(old - 5), body: 'fix it' });
  const chatter = msg({ id: 'chatter', kind: 'fyi', opp: 'OPP-0009', at: hoursAgo(old - 6) });
  const builder: Agent = { id: 'builder-a', role: 'builder' };
  const same = (all: Message[], want: string[]) => {
    const archived = new Set(planArchiveWithFalseAlarms(all, { closed: new Set(), humans, incidents: [inc()], claims: [], onMain: MAIN, now: NOW }));
    assert.deepEqual([...archived].sort(), want);
    const after = all.filter((m) => !archived.has(m.id));
    for (const level of LEVELS) {
      const policy = resolve({ level }, 'file');
      assert.deepEqual(planVerdict(policy, after, 'OPP-0009', 'builder-a', humans, NOW), planVerdict(policy, all, 'OPP-0009', 'builder-a', humans, NOW), `plan at ${level}`);
      const thread = (ms: Message[]) => ms.filter((m) => m.opp === 'OPP-0009' || m.to.includes('OPP-0009'));
      assert.deepEqual(workVerdict(policy, builder, { opp: 'OPP-0009', messages: thread(after), humans }), workVerdict(policy, builder, { opp: 'OPP-0009', messages: thread(all), humans }), `work at ${level}`);
    }
  };
  // The blocker's conversation and plain chatter go; what a check reads stays, with its conversation.
  same([blocker, answer, plan, ok, loose, order, chatter], ['answer', 'blocker', 'chatter']);
  // A human decision on the blocker's own thread: that conversation is left in place.
  const onThread = msg({ id: 'onThread', kind: 'decision', from: 'human', to: ['builder-a'], replyTo: 'blocker', opp: 'OPP-0009', at: hoursAgo(old - 2), body: 'Approved: roll back' });
  same([blocker, answer, onThread, plan, chatter], ['chatter']);
  // The plan was approved by a decision that is not a reply: without the rule the approval would be lost.
  same([blocker, answer, plan, loose], ['answer', 'blocker']);
  assert.equal(planVerdict(resolve({ level: 'guided' }, 'file'), [plan, loose], 'OPP-0009', 'builder-a', humans, NOW).ok, true);
});

test('reap on a real bus: a false alarm closed by its opener is archived 30 days on; not without main, not under a claim', () => {
  const ci: Agent = { id: 'ci-uptime', role: 'builder' };
  const seed = () => {
    const { clones: [a] } = makeRemote(1);
    const t0 = Date.now();
    const r = openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] }, new Date(t0 - 3600_000).toISOString());
    closeIncident(a!, ci, { id: r.incident.id }, { resolution: 'false alarm' }, new Date(t0).toISOString());
    return { a: a!, fix: r.incident.opp, later: () => t0 + 31 * 24 * 3600_000 };
  };
  const { a, fix, later } = seed();
  const main = matrixOnMain(a)!;
  assert.deepEqual([...main.ids], ['OPP-0001']);
  const opts = { closed: main.closed, humans: HUMANS };
  assert.equal(listMessages(fetchBus(a)).length, 2, 'the blocker and the closing answer');

  assert.deepEqual(reap(a, reaper, { ...opts, onMain: main.ids }).archive, [], 'not before the age rule');
  assert.deepEqual(reap(a, reaper, { ...opts, now: later }).archive, [], 'without main nothing is widened');
  assert.equal(listMessages(fetchBus(a)).length, 2);

  // Dry run and the real run give the same list.
  const before = fetchBus(a).commit;
  const dry = reap(a, reaper, { ...opts, onMain: main.ids, now: later, dryRun: true });
  assert.equal(dry.archive.length, 2);
  assert.equal(fetchBus(a).commit, before);
  const real = reap(a, reaper, { ...opts, onMain: main.ids, now: later });
  assert.deepEqual(real.archive, dry.archive);
  const view = fetchBus(a);
  assert.equal(listMessages(view).length, 0);
  assert.equal(view.list(ARCHIVE_DIR).length, 2);
  assert.equal(listIncidents(view).length, 1, 'the incident record stays');

  // A claim on the fix item, however stale, keeps the thread.
  const b = seed();
  transact(b.a, 'seed', identityOf(reaper), () => [{ path: claimPath(b.fix), content: JSON.stringify(claimOf(b.fix, 'austin', 0)) }]);
  const humans = new Set(['human', 'austin']);
  assert.deepEqual(reap(b.a, reaper, { closed: new Set(), humans, onMain: MAIN, now: b.later }).archive, []);
  assert.equal(listMessages(fetchBus(b.a)).length, 2);
  assert.equal(fix, b.fix);
});

test('reap on a real bus: a dry run and the real run agree when the same run releases the claim on a false alarm\'s fix item', () => {
  const ci: Agent = { id: 'ci-uptime', role: 'builder' };
  const { clones: [a] } = makeRemote(1);
  const t0 = Date.now();
  const day = (d: number) => () => t0 + d * 24 * 3600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  // An incident opens, an agent claims its fix item, and the incident is closed as a false alarm:
  // the claim is left behind and the item never reaches main.
  const r = openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] }, iso(t0 - 3600_000));
  const fix = r.incident.opp;
  const held: Claim = { opp: fix, agent: 'builder-a', branch: `opp/${fix}`, claimedAt: iso(t0 - 1800_000), heartbeatAt: iso(t0 - 1800_000) };
  transact(a!, 'seed', identityOf(reaper), () => [{ path: claimPath(fix), content: JSON.stringify(held) }]);
  closeIncident(a!, ci, { id: r.incident.id }, { resolution: 'false alarm' }, iso(t0));
  // Old signal records too, so the third step has something to move in the same runs.
  const config = parseSignalsConfig({ 'weekly-signups': {} });
  let p = '2025-W40';
  for (let i = 0; i < 14; i++, p = nextPeriod(p)!) recordSignals(a!, bot, [{ name: 'weekly-signups', period: p, value: 100 + i }], config, { now: t0 - (400 - i * 7) * 24 * 3600_000 });
  const thread = listMessages(fetchBus(a!)).filter((m) => m.opp === fix).map((m) => m.id);
  assert.equal(thread.length, 2, 'the blocker and the closing answer');
  const main = matrixOnMain(a!)!;
  const opts = { closed: main.closed, onMain: main.ids, humans: HUMANS, signals: config };
  const both = (now: () => number) => {
    const before = fetchBus(a!).commit;
    const dry = reap(a!, reaper, { ...opts, now, dryRun: true });
    assert.equal(fetchBus(a!).commit, before, 'a dry run writes nothing');
    const real = reap(a!, reaper, { ...opts, now });
    assert.deepEqual(dry, real, 'the dry run says what the real run does');
    return real;
  };

  // Day 31: the thread is old enough, but the claim is still there. It is warned; nothing of the thread moves.
  const warned = both(day(31));
  assert.deepEqual(warned.warn.map((c) => [c.opp, c.agent]), [[fix, 'builder-a']]);
  assert.deepEqual([warned.release, warned.archive], [[], []]);
  assert.equal(warned.signals.length, 2, 'the two periods beyond the latest 12');

  // Day 33: the claim is released and, in the same run, the thread it was holding back is archived.
  const released = both(day(33));
  assert.deepEqual(released.release.map((x) => x.claim.opp), [fix]);
  assert.deepEqual([...released.archive].sort(), [...thread].sort());
  assert.deepEqual([released.warn, released.signals], [[], []]);
  const view = fetchBus(a!);
  assert.deepEqual(listClaims(view), []);
  assert.deepEqual(listMessages(view).filter((m) => m.opp === fix).map((m) => m.body.startsWith(REAP_TAG)), [true], 'only the 2-day-old warning is left');
  assert.equal(view.list(ARCHIVE_DIR).length, 2);
  assert.deepEqual(both(day(33)), { warn: [], release: [], keptForHuman: [], heldPosts: [], archive: [], signals: [] }, 'and a second run finds nothing');
});

test('main: an item is on main by its file name, closedOnMain is unchanged, and an unreadable main is null', () => {
  const { origin, clones: [a] } = makeRemote(1);
  const ident = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const dir = join(a!, 'matrix', 'opportunities');
  mkdirSync(dir, { recursive: true });
  const put = (id: string, text: string) => writeFileSync(join(dir, `${id}.yaml`), text);
  put('OPP-0002', OPP_YAML.replace('OPP-0001', 'OPP-0002').replace('status: selected', 'status: done'));
  put('OPP-0003', OPP_YAML.replace('OPP-0001', 'OPP-0003').replace('status: selected', 'status: rejected'));
  put('OPP-0004', '');
  put('OPP-0005', 'status: [done\n  : {');
  writeFileSync(join(dir, 'README.md'), 'not an item');
  git(a!, ['add', '.']);
  git(a!, ['commit', '--quiet', '-m', 'more'], { env: ident });
  git(a!, ['push', '--quiet', 'origin', 'HEAD:main']);

  const main = matrixOnMain(a!)!;
  assert.deepEqual([...main.ids].sort(), ['OPP-0001', 'OPP-0002', 'OPP-0003', 'OPP-0004', 'OPP-0005'], 'a file that does not parse is still on main');
  assert.deepEqual([...main.closed].sort(), ['OPP-0002', 'OPP-0003']);
  assert.deepEqual([...closedOnMain(a!)].sort(), ['OPP-0002', 'OPP-0003'], 'what it returned before');
  // So an unparsed fix item on main is never taken for a false alarm.
  assert.deepEqual([...falseAlarmItems([inc({ opp: 'OPP-0005' })], [], main.ids)], []);

  // Main cannot be fetched: null, and the old "nothing is durably closed".
  git(a!, ['remote', 'set-url', 'origin', join(origin, 'gone')]);
  assert.equal(matrixOnMain(a!), null);
  assert.deepEqual([...closedOnMain(a!)], []);
  // Main cannot be listed (no main branch yet): null as well.
  const empty = join(origin, '..', 'empty.git');
  git(a!, ['init', '--quiet', '--bare', '-b', 'main', empty]);
  git(a!, ['remote', 'set-url', 'origin', empty]);
  assert.equal(matrixOnMain(a!), null);
});

const daysAgo = (d: number, base = NOW) => new Date(base - d * 24 * 3600_000).toISOString();
let seq = 0;
/** A record as `signal record` writes it. `age` is days before NOW; ids are unique and sort in the order made. */
const sig = (name: string, period: string, age: number, over: Partial<SignalRecord> = {}): SignalRecord => ({ id: `r${String(seq++).padStart(5, '0')}-${period}`, name, period, value: 10 + (seq % 7), by: 'signals-bot', at: daysAgo(age), ...over });
/** `n` consecutive periods from `first`, the first written `oldest` days ago and each one `step` days later. */
function series(name: string, first: string, n: number, oldest: number, step: number): SignalRecord[] {
  const out: SignalRecord[] = [];
  for (let i = 0, p = first; i < n; i++, p = nextPeriod(p)!) out.push(sig(name, p, oldest - i * step));
  return out;
}
const without = (records: SignalRecord[], paths: string[]) => records.filter((r) => !paths.includes(signalPath(r)));
const periodsOf = (records: SignalRecord[], paths: string[]) => records.filter((r) => paths.includes(signalPath(r))).map((r) => r.period);

test('signal archive: a record moves only when it is old and outside its name\'s latest 12 periods', () => {
  assert.deepEqual([DEFAULT_SIGNAL_DAYS, MIN_SIGNAL_DAYS, KEEP_PERIODS], [180, 30, 12]);
  // 20 months, all recorded long ago: the 8 oldest move, the latest 12 stay however old they are.
  const monthly = series('active-accounts', '2024-01', 20, 900, 30);
  assert.deepEqual(periodsOf(monthly, planSignalArchive(monthly, { now: NOW })), ['2024-01', '2024-02', '2024-03', '2024-04', '2024-05', '2024-06', '2024-07', '2024-08']);
  // 300 days, one a day: for a daily signal the age decides. Older than 180 days moves, the rest stays.
  const daily = series('daily-orders', '2026-02-18', 300, 299.5, 1);
  const moved = planSignalArchive(daily, { now: NOW });
  assert.equal(moved.length, 120);
  assert.ok(without(daily, moved).every((r) => Date.parse(r.at) >= NOW - 180 * 24 * 3600_000));
  assert.equal(planSignalArchive(daily, { now: NOW, signalDays: 30 }).length, 270);
  assert.equal(planSignalArchive(daily, { now: NOW, signalDays: 3000 }).length, 0, 'young records stay');
  // Exactly at the age a record stays: it moves when it is older.
  const edge = [...series('weekly-signups', '2025-W01', 13, 400, 7), sig('weekly-signups', '2024-W50', 180)];
  assert.deepEqual(periodsOf(edge, planSignalArchive(edge, { now: NOW })), ['2025-W01'], 'the 13th latest period is old and moves; the one recorded exactly 180 days ago stays');
  assert.deepEqual(periodsOf(edge, planSignalArchive(edge, { now: NOW + 1 })).sort(), ['2024-W50', '2025-W01']);
  // 12 or fewer periods: nothing moves, whatever the age.
  assert.deepEqual(planSignalArchive(series('checkout-wait', '2020-01', 12, 2500, 30), { now: NOW }), []);
  // An undeclared name follows the same rule, with or without the declarations.
  const config = parseSignalsConfig({ 'active-accounts': {} });
  const undeclared = series('retired-count', '2024-01', 14, 900, 30);
  assert.deepEqual(periodsOf(undeclared, planSignalArchive(undeclared, { now: NOW, config })), ['2024-01', '2024-02']);
  // Names are planned apart: one name's many periods never push out another's.
  const both = [...monthly, ...series('checkout-wait', '2024-01', 3, 900, 30)];
  assert.ok(planSignalArchive(both, { now: NOW }).every((p) => p.startsWith('signals/active-accounts/')));
});

test('signal archive: periods are counted by period, and every write of a kept period stays', () => {
  const weekly = series('weekly-signups', '2025-W01', 14, 700, 7);
  // Corrections: the oldest kept period (2025-W03) was written three times, an archived one (2025-W01) twice.
  const records = [...weekly, sig('weekly-signups', '2025-W03', 650), sig('weekly-signups', '2025-W03', 640), sig('weekly-signups', '2025-W01', 600), sig('weekly-signups', '2025-W14', 500)];
  const moved = planSignalArchive(records, { now: NOW });
  assert.deepEqual(periodsOf(records, moved).sort(), ['2025-W01', '2025-W01', '2025-W02'], '14 periods in 18 writes: 2 periods move, with every write of them');
  const left = without(records, moved);
  assert.equal(left.filter((r) => r.period === '2025-W03').length, 3, 'a kept period keeps its corrections');
  assert.equal(new Set(left.map((r) => r.period)).size, 12);
  // A young correction of an old period that is outside the latest 12 stays (it is not old), its old writes move.
  const late = [...weekly, sig('weekly-signups', '2025-W01', 5)];
  assert.deepEqual(periodsOf(late, planSignalArchive(late, { now: NOW })), ['2025-W01', '2025-W02']);
  assert.equal(without(late, planSignalArchive(late, { now: NOW })).filter((r) => r.period === '2025-W01').length, 1);
});

test('signal archive: a reap never changes a name\'s granularity, latest value, previous period or change', () => {
  const config = parseSignalsConfig({ 'weekly-signups': { drop_pct: 30 }, 'daily-orders': {}, 'active-accounts': {}, 'checkout-wait': { max_value: 5_000_000 } });
  const same = (records: SignalRecord[], moved: string[], name: string) => {
    const after = without(records, moved);
    assert.equal(granularityOfName(after.filter((r) => r.name === name)), granularityOfName(records.filter((r) => r.name === name)), `${name}: granularity`);
    assert.deepEqual(assessSignals(after, config, NOW).find((v) => v.name === name), assessSignals(records, config, NOW).find((v) => v.name === name), `${name}: view`);
    assert.ok(assessSignal(name, after), `${name}: still has a value`);
  };
  // The oldest records, the ones the granularity was first taken from, are archived: it is still a week.
  const weekly = series('weekly-signups', '2025-W01', 40, 700, 7);
  const movedWeekly = planSignalArchive(weekly, { now: NOW, config });
  assert.ok(movedWeekly.includes(signalPath(weekly[0]!)) && movedWeekly.length === 28);
  same(weekly, movedWeekly, 'weekly-signups');

  // A name that holds an old record of another granularity (by hand: `signal record` refuses it).
  // Written second, a week among days. It is old and not one of the name's periods, so it moves with the old days.
  const strayOld = [sig('daily-orders', '2025-01-01', 700), sig('daily-orders', '2025-W02', 699), ...series('daily-orders', '2025-01-02', 30, 698, 1)];
  const movedStray = planSignalArchive(strayOld, { now: NOW, config });
  assert.ok(movedStray.includes('signals/daily-orders/' + strayOld[1]!.id + '.json'));
  assert.equal(movedStray.length, 20, '31 days and one stray week: the 19 oldest days and the week move');
  same(strayOld, movedStray, 'daily-orders');

  // The same stray week, but young: it cannot move. Were the first day archived, the week would be the
  // oldest record left and the name would turn weekly, so the first record stays.
  const first = sig('daily-orders', '2025-01-01', 700);
  const strayYoung = [first, sig('daily-orders', '2026-W40', 60), ...series('daily-orders', '2026-11-01', 30, 40, 1)];
  const movedYoung = planSignalArchive(strayYoung, { now: NOW, config });
  assert.deepEqual(movedYoung, [], 'the only old record is the one the granularity hangs on');
  const moreOld = [first, sig('daily-orders', '2025-01-02', 699), sig('daily-orders', '2026-W40', 60), ...series('daily-orders', '2026-11-01', 30, 40, 1)];
  assert.deepEqual(periodsOf(moreOld, planSignalArchive(moreOld, { now: NOW, config })), ['2025-01-02'], 'the first record stays, the next old one moves');
  same(moreOld, planSignalArchive(moreOld, { now: NOW, config }), 'daily-orders');
  // Without that rule the answer would change: the check is not vacuous.
  assert.equal(granularityOfName(without(moreOld, [signalPath(first), signalPath(moreOld[1]!)])), 'week');

  // The view hides a record above its name's limit, so the latest 12 periods can hold fewer than two shown
  // ones. Here the previous period shown is outside them: moving it would change the change, so nothing moves.
  const low = { 'active-accounts': {} };
  const hidden = [sig('active-accounts', '2024-01', 900, { value: 50 }), ...series('active-accounts', '2024-02', 12, 870, 30).map((r) => ({ ...r, value: 2_000_000 })), sig('active-accounts', '2025-02', 500, { value: 70 })];
  const lowConfig = parseSignalsConfig(low);
  assert.deepEqual(assessSignal('active-accounts', hidden.filter((r) => r.value <= 999_999))?.previous, { period: '2024-01', value: 50 });
  assert.deepEqual(planSignalArchive(hidden, { now: NOW, config: lowConfig }), [], 'a move that would change what the name shows does not happen');
  assert.equal(planSignalArchive(hidden, { now: NOW }).length, 2, 'without the declarations only the granularity can be checked');
  // Where the limit is raised those records are shown, and the two old periods can go.
  const raised = hidden.map((r) => ({ ...r, name: 'checkout-wait' }));
  const movedRaised = planSignalArchive(raised, { now: NOW, config });
  assert.deepEqual(periodsOf(raised, movedRaised), ['2024-01', '2024-02']);
  same(raised, movedRaised, 'checkout-wait');
});

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
function runCli(cwd: string, args: string[]): { out: string; err: string; code: number } {
  const env = { ...process.env, LODESTAR_AGENT: 'reviewer-r', LODESTAR_ROLE: 'reviewer', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const r = spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env, encoding: 'utf8', input: '' });
  return { out: r.stdout, err: r.stderr, code: r.status ?? 1 };
}
const SIGNALS_YAML = 'signals:\n  weekly-signups: { drop_pct: 30 }\n  daily-orders: {}\n';
const bot: Agent = { id: 'signals-bot', role: 'builder' };

test('reap on a real bus: old signal records move to archive/signals in one commit, and the names read the same after', () => {
  const { clones: [a] } = makeRemote(1);
  const config = parseSignalsConfig({ 'weekly-signups': { drop_pct: 30 }, 'daily-orders': {} });
  const t0 = Date.now();
  // Recorded the way a job does, on a clock in the past: 20 weeks from 400 days ago, with a correction of
  // an old week and of a kept one; and a daily name with 5 young days.
  let p = '2025-W40';
  for (let i = 0; i < 20; i++, p = nextPeriod(p)!) recordSignals(a!, bot, [{ name: 'weekly-signups', period: p, value: 100 + i }], config, { now: t0 - (400 - i * 7) * 24 * 3600_000 });
  recordSignals(a!, bot, [{ name: 'weekly-signups', period: '2025-W41', value: 99 }], config, { now: t0 - 390 * 24 * 3600_000 });
  recordSignals(a!, bot, [{ name: 'weekly-signups', period: '2025-W50', value: 98 }], config, { now: t0 - 300 * 24 * 3600_000 });
  recordSignals(a!, bot, ['2026-12-01', '2026-12-02', '2026-12-03'].map((period) => ({ name: 'daily-orders', period, value: 5 })), config, { now: t0 - 3600_000 });
  // Files nobody should have written: not JSON, and a record with a key the format does not have. Both are old.
  const who = identityOf(reaper);
  const extra = JSON.stringify({ id: 'extra', name: 'weekly-signups', period: '2025-W01', value: 1, by: 'signals-bot', at: daysAgo(900, t0), note: 'the quokka called' });
  transact(a!, 'by hand', who, () => [{ path: 'signals/weekly-signups/broken.json', content: 'quokka, not json' }, { path: 'signals/weekly-signups/extra.json', content: extra }]);

  const seeded = fetchBus(a!);
  const recordsBefore = readSignals(seeded);
  assert.deepEqual([recordsBefore.records.length, recordsBefore.skipped], [25, 2]);
  const viewsBefore = assessSignals(recordsBefore.records, config);
  const content = new Map(seeded.list('signals').map((path) => [path, seeded.read(path)!]));
  const opts = { closed: new Set<string>(), humans: HUMANS, signals: config };

  // Dry run: the plan, and nothing written.
  const dry = reap(a!, reaper, { ...opts, dryRun: true });
  assert.equal(dry.signals.length, 9, '8 old weeks outside the latest 12, one of them written twice');
  assert.equal(fetchBus(a!).commit, seeded.commit, 'dry run: bus ref unchanged');
  assert.equal(reap(a!, reaper, { ...opts, dryRun: true, skipSignals: true }).signals.length, 0);

  const r = reap(a!, reaper, opts);
  assert.deepEqual(r.signals, dry.signals);
  assert.equal(r.signalsError, undefined);
  const view = fetchBus(a!);
  assert.equal(git(a!, ['rev-list', '--count', `${seeded.commit}..${view.commit}`]), '1', 'one commit for the signals (no claims or messages to touch)');
  assert.match(git(a!, ['log', '-1', '--format=%s', view.commit!]), /^reap: signals by reviewer-r/);
  // Moved, not deleted: every file that was on the bus is still there, byte for byte, in one place or the other.
  const archived = view.list(SIGNAL_ARCHIVE_DIR);
  assert.deepEqual(archived, r.signals.map((path) => `archive/${path}`).sort());
  assert.ok(archived.every((path) => /^archive\/signals\/weekly-signups\/[^/]+-2025-W4\d-000[01]\.json$/.test(path)), 'archive/signals/<name>/<id>.json');
  assert.equal(view.list('signals').length + archived.length, content.size);
  for (const [path, text] of content) assert.equal(view.read(path) ?? view.read(`archive/${path}`), text, path);
  // A file that does not parse is never moved, read out or counted.
  assert.equal(view.read('signals/weekly-signups/broken.json'), 'quokka, not json');
  assert.equal(view.read('signals/weekly-signups/extra.json'), extra);
  assert.ok(!archived.some((path) => /broken|extra/.test(path)));

  // The archived records have left the read path; every name shows what it showed.
  const recordsAfter = readSignals(view);
  assert.deepEqual([recordsAfter.records.length, recordsAfter.skipped], [16, 2]);
  assert.deepEqual(assessSignals(recordsAfter.records, config), viewsBefore, 'latest value, previous period and change are the same');
  assert.equal(viewsBefore[1]!.name, 'weekly-signups');
  assert.deepEqual([viewsBefore[1]!.value, viewsBefore[1]!.previous?.value, viewsBefore[1]!.change], [119, 118, 1]);
  assert.equal(granularityOfName(recordsAfter.records.filter((x) => x.name === 'weekly-signups')), 'week');
  assert.equal(recordsAfter.records.filter((x) => x.period === '2025-W50').length, 2, 'the kept period keeps its correction');

  // A second run moves nothing and makes no commit.
  assert.deepEqual(reap(a!, reaper, opts).signals, []);
  assert.equal(fetchBus(a!).commit, view.commit);

  // `signal record` still works on what is left: a new period, a correction of a kept period (its third
  // write, so the counter in the id carries on), and the name is still weekly.
  const next = recordSignals(a!, bot, [{ name: 'weekly-signups', period: nextPeriod(p)!, value: 121 }], config).records[0]!;
  assert.ok(next.id.endsWith('-0000'));
  const corrected = recordSignals(a!, bot, [{ name: 'weekly-signups', period: '2025-W50', value: 97 }], config).records[0]!;
  assert.ok(corrected.id.endsWith('-2025-W50-0002'), corrected.id);
  assert.throws(() => recordSignals(a!, bot, [{ name: 'weekly-signups', period: '2026-12-14', value: 1 }], config), /the name is recorded by week/);
  assert.equal(listEvents(fetchBus(a!)).length, 0, 'the reap logged nothing, and no threshold was crossed');
});

test('reap on a real bus: the signal step is its own transaction; when it fails the claims and messages steps stand', () => {
  const { clones: [a] } = makeRemote(1);
  const config = parseSignalsConfig({ 'daily-orders': {} });
  const t0 = Date.now();
  const old = daysAgo(40, t0);
  const m = newMessage('builder-a', { to: ['all'], kind: 'fyi', body: 'old news' }, old);
  const holder = claimOf('OPP-0001', 'builder-a', 0);
  transact(a!, 'seed', identityOf(reaper), () => [
    { path: m.path, content: m.content },
    { path: claimPath('OPP-0001'), content: JSON.stringify({ ...holder, heartbeatAt: new Date(t0 - 30 * 3600_000).toISOString() }) },
  ]);
  let day = '2025-01-01';
  const batch = [];
  for (let i = 0; i < 15; i++, day = nextPeriod(day)!) batch.push({ name: 'daily-orders', period: day, value: i });
  recordSignals(a!, bot, batch, config, { now: t0 - 400 * 24 * 3600_000 });
  const before = fetchBus(a!).commit!;

  // The clock is read once inside each transaction: the third reading, the signal step's, fails.
  let reads = 0;
  const failing = () => {
    if (++reads > 2) throw new Error('the clock stopped\nsecond line');
    return t0;
  };
  const r = reap(a!, reaper, { closed: new Set(), humans: HUMANS, signals: config, now: failing });
  assert.equal(r.signalsError, 'the clock stopped');
  assert.deepEqual([r.warn.length, r.archive.length, r.signals.length], [1, 1, 0]);
  let view = fetchBus(a!);
  assert.equal(git(a!, ['rev-list', '--count', `${before}..${view.commit}`]), '2', 'the claims commit and the messages commit are on the bus');
  assert.equal(listMessages(view).filter((x) => x.kind === 'blocker').length, 1);
  assert.equal(view.list(ARCHIVE_DIR).length, 1);
  assert.equal(view.list(SIGNAL_ARCHIVE_DIR).length, 0);
  assert.equal(view.list('signals').length, 15, 'no signal record moved');

  // The next run does the signal step, in a commit of its own, and touches nothing else.
  const tip = view.commit!;
  const again = reap(a!, reaper, { closed: new Set(), humans: HUMANS, signals: config, now: () => t0 });
  assert.deepEqual([again.warn.length, again.archive.length, again.signals.length], [0, 0, 3]);
  view = fetchBus(a!);
  assert.equal(git(a!, ['rev-list', '--count', `${tip}..${view.commit}`]), '1');
  assert.deepEqual(git(a!, ['diff', '--name-only', tip, view.commit!]).split('\n').every((path) => /^(archive\/)?signals\/daily-orders\//.test(path)), true);
});

test('reap --signal-days: a whole number from 30 up, refused before the bus is touched; the default prints what moved', () => {
  const { clones: [a] } = makeRemote(1);
  writeFileSync(join(a!, 'lodestar.yaml'), SIGNALS_YAML);
  const config = parseSignalsConfig({ 'weekly-signups': { drop_pct: 30 }, 'daily-orders': {} });
  let day = '2026-01-01';
  const batch = [];
  for (let i = 0; i < 20; i++, day = nextPeriod(day)!) batch.push({ name: 'daily-orders', period: day, value: i });
  recordSignals(a!, bot, batch, config, { now: Date.now() - 100 * 24 * 3600_000 });
  const before = fetchBus(a!);
  assert.equal(before.list('agents').length, 0, 'nobody is registered yet');

  for (const bad of ['29', '0', '-40', '45.5', '1e2', '0x40', '040', '8761', '99999', ' 60', 'sixty', '']) {
    const r = runCli(a!, ['reap', `--signal-days=${bad}`]);
    assert.equal(r.code, 1, `--signal-days=${bad}`);
    assert.match(r.err, /--signal-days takes a whole number of days from 30 to 8760/);
    assert.equal(r.out, '');
  }
  const after = fetchBus(a!);
  assert.equal(after.commit, before.commit, 'a refused flag changes nothing');
  assert.equal(after.list('agents').length, 0, 'and registers no one');

  // 100 days old: the default (180) leaves them, 30 and 99 take the 8 outside the latest 12, and a dry run only says so.
  const kept = runCli(a!, ['reap']);
  assert.equal(kept.code, 0, kept.err);
  assert.match(kept.out, /archive 0 old message\(s\)\narchive 0 old signal record\(s\)\n$/);
  const dry = runCli(a!, ['reap', '--signal-days', '99', '--dry-run']);
  assert.match(dry.out, /would archive 8 old signal record\(s\)\n$/);
  assert.equal(fetchBus(a!).list(SIGNAL_ARCHIVE_DIR).length, 0);
  const done = runCli(a!, ['reap', '--signal-days', '30']);
  assert.match(done.out, /archive 8 old signal record\(s\)\n$/);
  assert.equal(fetchBus(a!).list(SIGNAL_ARCHIVE_DIR).length, 8);
  assert.equal(readSignals(fetchBus(a!)).records.length, 12);
  assert.match(runCli(a!, ['reap', '--signal-days', '8760']).out, /archive 0 old signal record\(s\)\n$/);

  // Declarations that cannot be read: the limits are unknown, so the signal records are left alone and the rest runs.
  writeFileSync(join(a!, 'lodestar.yaml'), 'signals:\n  Not A Slug: {}\n');
  const tip = fetchBus(a!).commit;
  const blind = runCli(a!, ['reap', '--signal-days', '30']);
  assert.equal(blind.code, 0, blind.err);
  assert.match(blind.err, /signal records are left alone/);
  assert.doesNotMatch(blind.err + blind.out, /Not A Slug/);
  assert.equal(fetchBus(a!).commit, tip);
});

test('held posts: reap lists a send lock nobody finished and a send hold, and writes nothing about them', () => {
  const { clones: [a] } = makeRemote(1);
  const who = { name: 't', email: 't@example.invalid' };
  const HOSTILE = 'mallory\n\u001b[31mx\u001b[0m\u202e';
  const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
  const record = (id: string, over: Record<string, unknown>) =>
    JSON.stringify({ id, author: 'herald-a', theater: 'social', channel: 'x', body: 'hi', state: 'approved', queuedAt: hoursAgo(3), decidedBy: 'human', decidedAt: hoursAgo(2), ...over });
  const files: Record<string, string> = {
    'posts/old.json': record('old', { channel: `li\n${'c'.repeat(300)}`, sending: { run: 'a1'.repeat(8), by: HOSTILE, at: hoursAgo(5) } }),
    'posts/fresh.json': record('fresh', { sending: { run: 'a1'.repeat(8), by: 'runner-1', at: new Date(NOW - 60_000).toISOString() } }),
    'posts/odd.json': record('odd', { sending: 'yes' }),
    'posts/hold.json': record('hold', { sendHeld: { at: hoursAgo(1), reason: 'no answer' } }),
    'posts/done.json': record('done', { state: 'published', sending: { run: 'a1'.repeat(8), by: 'r', at: hoursAgo(5) } }),
  };
  transact(a!, 'posts', who, () => Object.entries(files).map(([path, content]) => ({ path, content })));
  const before = fetchBus(a!);
  const opts = { closed: new Set<string>(), humans: HUMANS, now: () => NOW, skipSignals: true };
  for (const dryRun of [true, false]) {
    const plan = reap(a!, reaper, { ...opts, dryRun });
    assert.deepEqual(plan.heldPosts.map((p) => p.id).sort(), ['hold', 'odd', 'old'], `dry run: ${dryRun}`);
    assert.equal(plan.heldPostsNote, undefined);
    assert.match(plan.heldPosts.find((p) => p.id === 'old')!.note, /^held: a run by "mallory .* took this post at .* and recorded no result\./);
    const after = fetchBus(a!);
    assert.equal(after.commit, before.commit, `no commit for a held post (dry run: ${dryRun})`);
    for (const [path, content] of Object.entries(files)) assert.equal(after.read(path), content, `${path} is byte for byte as it was`);
  }

  // A posts folder that cannot be read: an empty list and a note; the claims step is the same.
  const view = fetchBus(a!);
  const broken = new Proxy(view, {
    get(target, prop, receiver) {
      if (prop === 'list') return (dir: string) => { if (dir === 'posts') throw new Error('cannot list\nsecond line'); return target.list(dir); };
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const blind = reap(a!, reaper, { ...opts, dryRun: true, view: broken });
  assert.deepEqual(blind.heldPosts, []);
  assert.equal(blind.heldPostsNote, 'the posts could not be read, so no held post is listed (cannot list)');
  assert.deepEqual([blind.warn, blind.release, blind.keptForHuman], [[], [], []]);

  // The command line runs on the real clock: a lock taken just now is a run at work, not held.
  files['posts/fresh.json'] = record('fresh', { sending: { run: 'a1'.repeat(8), by: 'runner-1', at: new Date().toISOString() } });
  transact(a!, 'fresh', who, () => [{ path: 'posts/fresh.json', content: files['posts/fresh.json']! }]);
  // The command line: one clean line per held post, the same in a dry run.
  for (const args of [['reap', '--dry-run'], ['reap']]) {
    const r = runCli(a!, args);
    assert.equal(r.code, 0, r.err);
    const lines = r.out.split('\n').filter((l) => l.startsWith('held post '));
    assert.equal(lines.length, 3, r.out);
    for (const line of lines) assert.doesNotMatch(line, CONTROL, line);
    assert.ok(lines.some((l) => /^held post old to li c{97}: held: a run by "mallory .* or reject it and queue it again$/.test(l)), r.out);
    for (const [path, content] of Object.entries(files)) assert.equal(fetchBus(a!).read(path), content, path);
  }
});

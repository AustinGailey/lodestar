import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, type Agent } from '../src/bus/agents.ts';
import { claimPath, listClaims, type Claim } from '../src/bus/claims.ts';
import { listMessages, newMessage, type Message } from '../src/bus/messages.ts';
import { listEvents } from '../src/bus/events.ts';
import { ARCHIVE_DIR, REAP_TAG, falseAlarmItems, planArchive, planArchiveWithFalseAlarms, planClaims, reap } from '../src/bus/reaper.ts';
import { closeIncident, fixItem, listIncidents, openIncident, type Incident } from '../src/bus/incidents.ts';
import { closedOnMain, matrixOnMain } from '../src/matrix/durable.ts';
import { LEVELS, planVerdict, resolve, workVerdict } from '../src/autonomy/policy.ts';
import { git } from '../src/git.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { identityOf, type Agent } from '../src/bus/agents.ts';
import { claimPath, listClaims, type Claim } from '../src/bus/claims.ts';
import { listMessages, newMessage, type Message } from '../src/bus/messages.ts';
import { listEvents } from '../src/bus/events.ts';
import { ARCHIVE_DIR, DEFAULT_SIGNAL_DAYS, KEEP_PERIODS, MIN_SIGNAL_DAYS, REAP_TAG, SIGNAL_ARCHIVE_DIR, planArchive, planClaims, planSignalArchive, reap } from '../src/bus/reaper.ts';
import { parseSignalsConfig } from '../src/signals/config.ts';
import { assessSignal, assessSignals, granularityOfName, nextPeriod, readSignals, recordSignals, signalPath, type SignalRecord } from '../src/signals/signals.ts';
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

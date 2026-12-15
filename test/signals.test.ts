import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { listEvents } from '../src/bus/events.ts';
import type { Agent } from '../src/bus/agents.ts';
import { parseSignalsConfig } from '../src/signals/config.ts';
import { DEFAULT_MAX_VALUE, MAX_VALUE_CEILING, SignalRefused, recordSignals, QUIET_GRACE_DAYS, assessSignal, assessSignals, granularityOf, idShaped, listSignals, nameProblem, nextPeriod, parseBatch, parseSignal, parseValueText, periodAt, periodEnd, quietSince, quietTitle, readSignals, recentSignals, signalLine, type SignalRecord, type SignalsConfig } from '../src/signals/signals.ts';
import { readLive } from '../src/warroom/sources.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');
const env = { ...process.env, LODESTAR_AGENT: 'signals-bot', LODESTAR_ROLE: 'builder', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

/** Run the CLI the way a scheduled job would: its own process, an identity from the environment, a batch on stdin. */
function run(cwd: string, args: string[], stdin?: string): { out: string; err: string; code: number } {
  const r = spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env, encoding: 'utf8', input: stdin ?? '' });
  return { out: r.stdout, err: r.stderr, code: r.status ?? 1 };
}

const CONFIG = 'signals:\n  weekly-signups: { min: 20, drop_pct: 30 }\n  checkout-wait: { max: 10 }\n  active-accounts: {}\n';
function repoWithSignals(config = CONFIG): string {
  const { clones: [repo] } = makeRemote(1);
  writeFileSync(join(repo!, 'lodestar.yaml'), config);
  return repo!;
}
const ok = (raw: unknown) => {
  const p = parseSignal(raw);
  return 'signal' in p ? p.signal : assert.fail(`expected a valid signal: ${p.problems.join('; ')}`);
};
const problems = (raw: unknown): string => {
  const p = parseSignal(raw);
  return 'problems' in p ? p.problems.join('; ') : assert.fail('expected a refusal');
};

test('signals: the format takes a name, a period and a number, and an optional unit from a closed list', () => {
  assert.deepEqual(ok({ name: 'weekly-signups', period: '2026-W50', value: 120 }), { name: 'weekly-signups', period: '2026-W50', value: 120 });
  assert.deepEqual(ok({ name: 'checkout-wait', period: '2026-12-14', value: 4.5, unit: 'minutes' }), { name: 'checkout-wait', period: '2026-12-14', value: 4.5, unit: 'minutes' });
  assert.deepEqual(ok({ name: 'active-accounts', period: '2026-12', value: 0, unit: 'count' }), { name: 'active-accounts', period: '2026-12', value: 0 }, 'count is the default unit');
  assert.equal(granularityOf('2026-12-14'), 'day');
  assert.equal(granularityOf('2026-W53'), 'week', '2026 has 53 ISO weeks');
  assert.equal(granularityOf('2026-12'), 'month');
});

test('signals: validation refuses free text and anything shaped like an email address or an id, without repeating it', () => {
  const refused: [string, unknown, RegExp][] = [
    ['an email address', 'pat@example.invalid', /email address/],
    ['a sentence', 'someone signed up today', /lowercase slug/],
    ['capitals', 'Weekly-Signups', /lowercase slug/],
    ['a UUID', '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f', /shaped like an id/],
    ['a long number', 'account-20481', /shaped like an id/],
    ['a number split by hyphens', 'user-123-456', /shaped like an id/],
    ['a hex id', 'session-9f8e7d6c5b', /shaped like an id/],
    ['a hex id split by hyphens', 'key-ab12-cd34-ef56', /shaped like an id/],
    ['more than five groups', 'a-b-c-d-e-f', /lowercase slug/],
    ['a name that is too long', `a${'b'.repeat(48)}`, /longer than 48/],
    ['nothing', '', /empty/],
    ['a number', 42, /must be a string/],
  ];
  for (const [what, name, why] of refused) {
    const message = nameProblem(name);
    assert.match(message ?? '', why, what);
    if (typeof name === 'string' && name) assert.ok(!message!.includes(name), `${what}: the message does not repeat the name`);
  }
  for (const name of ['weekly-signups', 'checkout-wait', 'p95-response', 'trial-to-paid-rate', 'added-feedback', 'orders-day-7']) assert.equal(nameProblem(name), null, name);
  assert.equal(idShaped('user-123-456'), true);
  assert.equal(idShaped('ab12-cd34-ef56'), true);
  assert.equal(idShaped('added-feedback'), false, 'plain words spelled in a-f are not an id');

  // No field for free text: any key outside the format is refused, and never named back.
  const extra = problems({ name: 'weekly-signups', period: '2026-W50', value: 1, note_zebra: 'call the quokka back' });
  assert.match(extra, /has a key the format does not allow/);
  assert.doesNotMatch(extra, /zebra|quokka/);
  assert.match(problems('weekly-signups 12'), /must be an object/);
  assert.match(problems([{ name: 'weekly-signups' }]), /must be an object/);
  assert.match(problems({ name: 'weekly-signups', period: '2026-W50', value: 1, unit: 'quokkas' }), /unit must be one of/);
});

test('signals: values are parsed strictly and periods must be real', () => {
  for (const value of ['12', 12n, null, undefined, NaN, Infinity, -1, 1e16, true, [12]]) {
    assert.match(problems({ name: 'weekly-signups', period: '2026-W50', value }), /value must be a plain number/, String(value));
  }
  for (const text of ['12abc', '1e3', '0x1F', '-5', '+5', ' 12', '12 ', '1,000', '1_000', '012', '.5', '5.', '', 'twelve', 'NaN', 'Infinity', '1.1234567']) {
    assert.equal(parseValueText(text), null, JSON.stringify(text));
  }
  assert.equal(parseValueText('0'), 0);
  assert.equal(parseValueText('120'), 120);
  assert.equal(parseValueText('4.25'), 4.25);

  for (const period of ['2026-02-30', '2026-13-01', '2026-00', '2026-13', '2026-W00', '2026-W54', '2025-W53', '2026-w50', '2026-W5', '2026', '1999-12', '20261214', 'last week', '2026-12-14T00:00:00Z', 20261214]) {
    assert.equal(granularityOf(period), null, String(period));
    assert.match(problems({ name: 'weekly-signups', period, value: 1 }), /period must be a real day/);
  }
  assert.equal(granularityOf('2028-02-29'), 'day', 'a leap day is real');

  // A batch is JSON, and JSON would read 1e3 as a number: it is refused before parsing.
  assert.throws(() => parseBatch('[{"name":"weekly-signups","period":"2026-W50","value":1e3}]'), /exponent notation/);
  assert.throws(() => parseBatch('[{"name":"weekly-signups","period":"2026-W50","value":"12"}]'), /record 1: value must be a plain number/);
  assert.throws(() => parseBatch('[{"name":"weekly-signups","period":"2026-W50","value":0x1F}]'), /not valid JSON/);
  assert.throws(() => parseBatch('[]'), /empty/);
  assert.deepEqual(parseBatch('[{"name":"release-notes","period":"2026-W50","value":3}]'), [{ name: 'release-notes', period: '2026-W50', value: 3 }], 'an e inside a string or a literal is not an exponent');
  try {
    parseBatch('[{"name":"weekly-signups","period":"2026-W50","value":5},{"name":"quokka@example.invalid","period":"2026-W50","value":5,"zebra":"x"}]');
    assert.fail('expected a refusal');
  } catch (e) {
    assert.ok(e instanceof SignalRefused);
    assert.match(e.message, /record 2: has a key the format does not allow/);
    assert.match(e.message, /record 2: name is shaped like an email address/);
    assert.doesNotMatch(e.message, /quokka|zebra/);
  }
});

test('signals: the lodestar.yaml block declares names and thresholds, and a bad block is refused without repeating a bad name', () => {
  const c = parseSignalsConfig({ 'weekly-signups': { min: 20, drop_pct: 30 }, 'checkout-wait': null, 'active-accounts': {} });
  assert.deepEqual([...c.keys()], ['weekly-signups', 'checkout-wait', 'active-accounts']);
  assert.deepEqual(c.get('weekly-signups'), { min: 20, drop_pct: 30 });
  assert.deepEqual(c.get('checkout-wait'), {}, '`name:` with nothing after it declares the name');
  assert.throws(() => parseSignalsConfig(['weekly-signups']), /must map each signal name/);
  assert.throws(() => parseSignalsConfig({ 'weekly-signups': { minimum: 3 } }), /weekly-signups has a key that is not allowed/);
  assert.throws(() => parseSignalsConfig({ 'weekly-signups': { min: '3' } }), /weekly-signups\.min must be a number/);
  assert.throws(() => parseSignalsConfig({ 'weekly-signups': { drop_pct: 0 } }), /drop_pct must be a number above 0 and at most 100/);
  assert.throws(() => parseSignalsConfig({ 'weekly-signups': { min: 9, max: 3 } }), /min is above its max/);
  assert.throws(() => parseSignalsConfig({ 'weekly-signups': 12 }), /must be a map of thresholds/);
  assert.throws(() => parseSignalsConfig(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`count-${'abcdefghij'[i % 10]}${'klmnopqrst'[Math.floor(i / 10) % 10]}${i >= 100 ? 'u' : ''}`, {}]))), /more than 100 names/);
  try {
    parseSignalsConfig({ 'weekly-signups': {}, 'customer-quokka-20481': {} });
    assert.fail('expected a refusal');
  } catch (e) {
    assert.match((e as Error).message, /lodestar\.yaml: signals is invalid: entry 2: name is shaped like an id/);
    assert.doesNotMatch((e as Error).message, /quokka|20481/);
  }
});

const rec = (name: string, period: string, value: number, at: string, over: Partial<SignalRecord> = {}): SignalRecord => ({ id: `${at}-${name}-${period}`, name, period, value, by: 'signals-bot', at, ...over });

test('signals: the view is the latest period and the change since the one before, like with like', () => {
  const two = [rec('weekly-signups', '2026-W49', 150, '2026-12-07T06:00:00.000Z'), rec('weekly-signups', '2026-W50', 120, '2026-12-14T06:00:00.000Z')];
  const v = assessSignal('weekly-signups', two)!;
  assert.deepEqual({ period: v.period, value: v.value, previous: v.previous, change: v.change, changePct: v.changePct }, { period: '2026-W50', value: 120, previous: { period: '2026-W49', value: 150 }, change: -30, changePct: -20 });
  assert.equal(signalLine(v), 'weekly-signups: 120 for 2026-W50, -30 (-20.0%) since 2026-W49');

  const one = assessSignal('weekly-signups', two.slice(0, 1))!;
  assert.equal(one.change, undefined, 'one period is no change, not a change of zero');
  assert.equal(signalLine(one), 'weekly-signups: 150 for 2026-W49, no earlier period to compare');

  // A correction: the same period recorded again, the later write wins. Written order does not decide which period is latest.
  const corrected = assessSignal('weekly-signups', [...two, rec('weekly-signups', '2026-W49', 100, '2026-12-15T06:00:00.000Z')])!;
  assert.deepEqual([corrected.period, corrected.previous?.value, corrected.change], ['2026-W50', 100, 20]);

  // Mixed granularity, however it got onto the bus: the name keeps its first one, the other is not compared.
  const mixed = assessSignal('weekly-signups', [...two, rec('weekly-signups', '2026-12-15', 9, '2026-12-15T07:00:00.000Z')])!;
  assert.deepEqual([mixed.period, mixed.value, mixed.change], ['2026-W50', 120, -30]);
  // A unit that changed between periods is not compared either.
  const units = assessSignal('checkout-wait', [rec('checkout-wait', '2026-W49', 300, '2026-12-07T06:00:00.000Z', { unit: 'seconds' }), rec('checkout-wait', '2026-W50', 4, '2026-12-14T06:00:00.000Z', { unit: 'minutes' })])!;
  assert.equal(units.change, undefined);
  assert.equal(signalLine(units), 'checkout-wait: 4 minutes for 2026-W50, no earlier period to compare');
  // From zero there is a change but no percentage.
  const fromZero = assessSignal('weekly-signups', [rec('weekly-signups', '2026-W49', 0, '2026-12-07T06:00:00.000Z'), rec('weekly-signups', '2026-W50', 5, '2026-12-14T06:00:00.000Z')], { rise_pct: 10 })!;
  assert.deepEqual([fromZero.change, fromZero.changePct, fromZero.flags], [5, undefined, []]);
  assert.equal(assessSignal('weekly-signups', []), null);
});

test('signals: a threshold flags a signal when it is crossed and not otherwise', () => {
  const config: SignalsConfig = parseSignalsConfig({ 'weekly-signups': { min: 20, drop_pct: 30 }, 'checkout-wait': { max: 10, rise_pct: 50 }, 'active-accounts': {} });
  const at = ['2026-12-07T06:00:00.000Z', '2026-12-14T06:00:00.000Z'] as const;
  const fine = [rec('weekly-signups', '2026-W49', 150, at[0]), rec('weekly-signups', '2026-W50', 120, at[1]), rec('checkout-wait', '2026-W50', 10, at[1], { unit: 'minutes' })];
  assert.deepEqual(assessSignals(fine, config).map((v) => [v.name, v.flags]), [['checkout-wait', []], ['weekly-signups', []]], 'a 20% drop is inside a 30% limit, and exactly the maximum is not above it');

  const crossed = [
    rec('weekly-signups', '2026-W49', 150, at[0]),
    rec('weekly-signups', '2026-W50', 15, at[1]),
    rec('checkout-wait', '2026-W49', 6, at[0], { unit: 'minutes' }),
    rec('checkout-wait', '2026-W50', 12, at[1], { unit: 'minutes' }),
    rec('active-accounts', '2026-W50', 1, at[1]),
    rec('undeclared-count', '2026-W50', 1, at[1]),
  ];
  const views = assessSignals(crossed, config);
  assert.deepEqual(views.map((v) => v.name), ['checkout-wait', 'weekly-signups', 'active-accounts'], 'flagged first; a name that is not declared is never shown');
  assert.deepEqual(views[1]!.flags, ['below the minimum of 20', 'down 90.0% since 2026-W49 (limit 30%)']);
  assert.deepEqual(views[0]!.flags, ['above the maximum of 10', 'up 100.0% since 2026-W49 (limit 50%)']);
  assert.equal(signalLine(views[0]!), 'checkout-wait: 12 minutes for 2026-W50, +6 minutes (+100.0%) since 2026-W49 · FLAGGED: above the maximum of 10; up 100.0% since 2026-W49 (limit 50%)');
  assert.deepEqual(views[2]!.flags, [], 'no thresholds, never flagged');
});

test('signal record: a scheduled job writes counts to the bus by flags and by a batch, all or nothing', async () => {
  const repo = repoWithSignals();
  // The job has an identity from its environment and has never run `hello`: that is enough.
  const first = run(repo, ['signal', 'record', '--name', 'weekly-signups', '--period', '2026-W49', '--value', '150']);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /weekly-signups: 150 for 2026-W49\n1 signal\(s\) on the bus/);

  const batch = JSON.stringify([
    { name: 'weekly-signups', period: '2026-W50', value: 120 },
    { name: 'checkout-wait', period: '2026-W50', value: 4.5, unit: 'minutes' },
  ]);
  const second = run(repo, ['signal', 'record', '--file', '-'], batch);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /2 signal\(s\) on the bus/);

  const view = fetchBus(repo);
  const records = listSignals(view);
  assert.deepEqual(records.map((r) => [r.name, r.period, r.value, r.unit, r.by].join(' ')).sort(), ['checkout-wait 2026-W50 4.5 minutes signals-bot', 'weekly-signups 2026-W49 150  signals-bot', 'weekly-signups 2026-W50 120  signals-bot']);
  for (const path of view.list('signals')) {
    assert.match(path, /^signals\/(weekly-signups|checkout-wait)\/\d{8}T\d{9}Z-signals-bot-2026-W(49|50)-0000\.json$/);
    assert.deepEqual(Object.keys(view.readJson<object>(path)!).filter((k) => !['id', 'name', 'period', 'value', 'unit', 'by', 'at'].includes(k)), [], 'a record holds the count and who recorded it, nothing else');
  }

  // One bad record in a batch: nothing is written, and the refusal does not repeat it.
  const before = fetchBus(repo).list('signals').length;
  const bad = run(repo, ['signal', 'record', '--file', '-'], JSON.stringify([{ name: 'active-accounts', period: '2026-W50', value: 40 }, { name: 'quokka@example.invalid', period: '2026-W50', value: 1 }]));
  assert.equal(bad.code, 1);
  assert.match(bad.err, /signal refused:\n {2}record 2: name is shaped like an email address/);
  assert.doesNotMatch(bad.err + bad.out, /quokka/);
  assert.equal(fetchBus(repo).list('signals').length, before, 'all or nothing');

  // It reaches the report and the live input without more plumbing.
  const live = await readLive(repo, null, { reliability: false });
  assert.deepEqual(live.signals?.map((s) => [s.name, s.value, s.change]), [['checkout-wait', 4.5, undefined], ['weekly-signups', 120, -30]]);
  const report = run(repo, ['report']).out;
  // The CLI reads the real clock: once these fixed weeks are well past, each line also says QUIET.
  assert.match(report, /\*\*Signals\*\*\n- checkout-wait: 4\.5 minutes for 2026-W50, no earlier period to compare( · QUIET[^\n]*)?\n- weekly-signups: 120 for 2026-W50, -30 \(-20\.0%\) since 2026-W49( · QUIET[^\n]*)?\n/);
});

test('signal record: only declared names are accepted, and no refusal repeats the name, key or value it refused', () => {
  const repo = repoWithSignals();
  const cases: [string, string[], string | undefined, RegExp][] = [
    ['an undeclared name', ['--name', 'quokka-signups', '--period', '2026-W50', '--value', '5'], undefined, /name is not declared under `signals:` in lodestar\.yaml/],
    ['an email as the name', ['--name', 'quokka@example.invalid', '--period', '2026-W50', '--value', '5'], undefined, /shaped like an email address/],
    ['an id as the name', ['--name', 'quokka-123-456', '--period', '2026-W50', '--value', '5'], undefined, /shaped like an id/],
    ['a sentence as the name', ['--name', 'the quokka signed up', '--period', '2026-W50', '--value', '5'], undefined, /lowercase slug/],
    ['text after the number', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '12quokka'], undefined, /value must be a plain number/],
    ['an exponent', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '1e3'], undefined, /value must be a plain number/],
    ['hex', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '0x1F'], undefined, /value must be a plain number/],
    ['a negative value', ['--name', 'weekly-signups', '--period', '2026-W50', '--value=-7'], undefined, /value must be a plain number/],
    ['a date that does not exist', ['--name', 'weekly-signups', '--period', '2026-02-30', '--value', '5'], undefined, /period must be a real day/],
    ['a unit off the list', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '5', '--unit', 'quokkas'], undefined, /unit must be one of/],
    ['a flag the parser knows but a signal has not', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '5', '--note', 'quokka called'], undefined, /takes only --name, --period, --value and --unit/],
    ['a flag nobody knows', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '5', '--quokka', 'zebra'], undefined, /an argument was not recognised/],
    ['free text after the flags', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '5', 'quokka', 'called'], undefined, /takes only --name, --period, --value and --unit/],
    ['an unknown key in a batch', ['--file', '-'], '[{"name":"weekly-signups","period":"2026-W50","value":5,"quokka":"zebra"}]', /has a key the format does not allow/],
    ['a string value in a batch', ['--file', '-'], '[{"name":"weekly-signups","period":"2026-W50","value":"5quokka"}]', /value must be a plain number/],
    ['an undeclared name in a batch', ['--file', '-'], '[{"name":"weekly-signups","period":"2026-W50","value":5},{"name":"quokka-signups","period":"2026-W50","value":5}]', /record 2: name is not declared/],
    ['a batch that is not JSON', ['--file', '-'], 'quokka signed up, zebra did not', /not valid JSON/],
    ['the same name and period twice', ['--file', '-'], '[{"name":"weekly-signups","period":"2026-W50","value":5},{"name":"weekly-signups","period":"2026-W50","value":6}]', /record 2: repeats a name and period/],
    ['two granularities in one batch', ['--file', '-'], '[{"name":"weekly-signups","period":"2026-W50","value":5},{"name":"weekly-signups","period":"2026-12","value":6}]', /record 2: mixes period granularities/],
  ];
  for (const [what, args, stdin, why] of cases) {
    const r = run(repo, ['signal', 'record', ...args], stdin);
    assert.equal(r.code, 1, what);
    assert.match(r.err, why, what);
    assert.doesNotMatch(r.err + r.out, /quokka|zebra/i, `${what}: the refused text is not in the output`);
    assert.doesNotMatch(r.err, /\n\s+at /, `${what}: no stack trace`);
  }
  assert.equal(fetchBus(repo).list('signals').length, 0, 'nothing refused was written');

  // With no `signals:` block nothing is declared, so nothing can be recorded.
  const bare = repoWithSignals('autonomy:\n  level: guided\n');
  assert.match(run(bare, ['signal', 'record', '--name', 'weekly-signups', '--period', '2026-W50', '--value', '5']).err, /name is not declared/);
});

test('signal record: a name keeps one granularity, a correction replaces a period, and a crossing warns once', () => {
  const repo = repoWithSignals();
  const record = (...args: string[]) => run(repo, ['signal', 'record', ...args]);
  assert.equal(record('--name', 'weekly-signups', '--period', '2026-W49', '--value', '150').code, 0);

  const mixed = record('--name', 'weekly-signups', '--period', '2026-12-14', '--value', '20');
  assert.equal(mixed.code, 1);
  assert.match(mixed.err, /the name is recorded by week, and this period is not a week/);
  assert.equal(listSignals(fetchBus(repo)).length, 1);

  // 150 to 90 is a 40% drop against a 30% limit: one warning, with the name and numbers only.
  const crossed = record('--name', 'weekly-signups', '--period', '2026-W50', '--value', '90');
  assert.match(crossed.out, /warning logged: signal weekly-signups: 90 for 2026-W50, down 40\.0% since 2026-W49 \(limit 30%\)/);
  const warnings = () => listEvents(fetchBus(repo)).filter((e) => e.title.startsWith('signal weekly-signups:'));
  assert.equal(warnings().length, 1);
  assert.deepEqual({ theater: warnings()[0]!.theater, severity: warnings()[0]!.severity, detail: warnings()[0]!.detail }, { theater: 'business', severity: 'warning', detail: undefined });

  // A correction that is still crossed, a correction back to fine and to crossed again, and a next period that is still low: no more warnings.
  assert.doesNotMatch(record('--name', 'weekly-signups', '--period', '2026-W50', '--value', '85').out, /warning logged/);
  assert.doesNotMatch(record('--name', 'weekly-signups', '--period', '2026-W50', '--value', '140').out, /warning logged/);
  assert.doesNotMatch(record('--name', 'weekly-signups', '--period', '2026-W50', '--value', '15').out, /warning logged/);
  assert.doesNotMatch(record('--name', 'weekly-signups', '--period', '2026-W51', '--value', '12').out, /warning logged/, 'still flagged is not news');
  assert.equal(warnings().length, 1, 'once per crossing');

  // It recovers, then crosses again in a later period: that is a new crossing.
  assert.doesNotMatch(record('--name', 'weekly-signups', '--period', '2026-W52', '--value', '60').out, /warning logged/);
  assert.match(record('--name', 'weekly-signups', '--period', '2026-W53', '--value', '10').out, /warning logged: signal weekly-signups: 10 for 2026-W53, below the minimum of 20; down 83\.3%/);
  assert.equal(warnings().length, 2);

  // The report flags it, and shows the crossing once: the signal's own line, not the event as well.
  const report = run(repo, ['report']).out;
  assert.match(report, /\*\*Signals\*\*\n- weekly-signups: 10 for 2026-W53, -50 \(-83\.3%\) since 2026-W52 · FLAGGED: below the minimum of 20; down 83\.3% since 2026-W52 \(limit 30%\)/);
  assert.equal(report.match(/warning: signal weekly-signups: 10 for/g)?.length, 1);
});

test('signal list: the read path for intake gives the latest views and recent records, and skips malformed files quietly', () => {
  const repo = repoWithSignals();
  run(repo, ['signal', 'record', '--file', '-'], JSON.stringify([{ name: 'weekly-signups', period: '2026-W49', value: 150 }, { name: 'checkout-wait', period: '2026-W49', value: 12, unit: 'minutes' }]));
  run(repo, ['signal', 'record', '--name', 'weekly-signups', '--period', '2026-W50', '--value', '90']);

  // Files nobody should have written: by hand, with an extra key, a refused name, a wrong path, not JSON, and an old record.
  const who = { name: 'test', email: 'test@example.invalid' };
  const good = { name: 'weekly-signups', period: '2026-W48', value: 140, by: 'signals-bot', at: '2026-10-01T06:00:00.000Z' };
  transact(repo, 'by hand', who, () => [
    { path: 'signals/weekly-signups/old.json', content: JSON.stringify({ id: 'old', ...good }) },
    { path: 'signals/weekly-signups/extra.json', content: JSON.stringify({ id: 'extra', ...good, note: 'the quokka called' }) },
    { path: 'signals/quokka-20481/x.json', content: JSON.stringify({ id: 'x', ...good, name: 'quokka-20481' }) },
    { path: 'signals/checkout-wait/moved.json', content: JSON.stringify({ id: 'moved', ...good }) },
    { path: 'signals/weekly-signups/text.json', content: JSON.stringify({ id: 'text', ...good, value: '140 quokkas' }) },
    { path: 'signals/weekly-signups/broken.json', content: 'quokka, not json' },
    { path: 'signals/undeclared-count/u.json', content: JSON.stringify({ id: 'u', ...good, name: 'undeclared-count' }) },
  ]);
  const { records, skipped } = readSignals(fetchBus(repo));
  assert.equal(skipped, 5);
  assert.deepEqual(records.map((r) => r.id).slice(0, 2).sort(), ['old', 'u'], 'oldest first');

  const listed = run(repo, ['signal', 'list', '--json']);
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.err, /warning: 5 malformed signal record\(s\) on the bus skipped/);
  assert.doesNotMatch(listed.err + listed.out, /quokka/, 'a skipped file is counted, never quoted');
  const json = JSON.parse(listed.out) as { declared: string[]; latest: { name: string; value: number; flags: string[] }[]; records: SignalRecord[]; skipped: number };
  assert.deepEqual(json.declared, ['active-accounts', 'checkout-wait', 'weekly-signups']);
  assert.deepEqual(json.latest.map((v) => [v.name, v.value, v.flags.length > 0]), [['checkout-wait', 12, true], ['weekly-signups', 90, true]]);
  assert.deepEqual(json.records.map((r) => [r.name, r.period]).sort(), [['checkout-wait', '2026-W49'], ['weekly-signups', '2026-W49'], ['weekly-signups', '2026-W50']], 'the last 30 days, declared names only');
  assert.ok(json.records.every((r, i) => i === 0 || Date.parse(json.records[i - 1]!.at) <= Date.parse(r.at)), 'oldest first');
  const all = JSON.parse(run(repo, ['signal', 'list', '--json', '--since', '3000']).out) as { records: SignalRecord[] };
  assert.equal(all.records[0]!.id, 'old', '--since widens the window');
  assert.equal(all.records.some((r) => r.name === 'undeclared-count'), false);
  assert.deepEqual(recentSignals(records, parseSignalsConfig({ 'undeclared-count': {} }), Date.parse('2026-10-02T00:00:00Z'), 7).map((r) => r.id), ['u']);

  const text = run(repo, ['signal', 'list']);
  assert.match(text.out, /checkout-wait: 12 minutes for 2026-W49, no earlier period to compare · FLAGGED: above the maximum of 10( · QUIET[^\n]*)?\nweekly-signups: 90 for 2026-W50, -60 \(-40\.0%\) since 2026-W49 · FLAGGED: down 40\.0% since 2026-W49 \(limit 30%\)( · QUIET[^\n]*)?\nnot recorded yet: active-accounts/);
  assert.equal(run(repo, ['signal', 'list', '--since', 'quokka']).code, 1);
  assert.doesNotMatch(run(repo, ['signal', 'list', '--since', 'quokka']).err, /quokka/);
});

test('validate: a bad signals block in lodestar.yaml is an error', () => {
  const repo = repoWithSignals();
  assert.equal(run(repo, ['validate']).code, 0);
  writeFileSync(join(repo, 'lodestar.yaml'), 'signals:\n  weekly-signups: { min: 20, floor: 3 }\n  quokka-20481: {}\n');
  const bad = run(repo, ['validate']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /lodestar\.yaml: signals is invalid: /);
  assert.match(bad.err, /entry 2: name is shaped like an id/);
  assert.match(bad.err, /weekly-signups has a key that is not allowed/);
  assert.doesNotMatch(bad.err, /quokka|20481/);
});

// A value is the one field that is a number, so it is where a phone number or a record id could ride.
const PHONE = '15558675309';
const PHONE_AS_DECIMALS = '0.5558675309';

test('signals: a value shaped like a phone number or an id is refused on every path, and never repeated', () => {
  // The number itself: over the ceiling, too many decimals, or negative zero.
  for (const value of [Number(PHONE), Number(PHONE_AS_DECIMALS), 4111111111111111, 1.123, 0.001, 1e-7, MAX_VALUE_CEILING + 1, 123456789, 155586753.09, 12345678, 1234567.5, 999999.5, -0]) {
    const message = problems({ name: 'weekly-signups', period: '2026-W50', value });
    assert.match(message, /value must be a plain number/, String(value));
    assert.ok(!message.includes(String(value)) || Object.is(value, -0), 'the message does not repeat the value');
  }
  for (const text of [PHONE, PHONE_AS_DECIMALS, '1234567890', '123456789', '155586753.09', '10000000', '1234567.5', '1.123', '0.001', '4111111111111111']) assert.equal(parseValueText(text), null, text);
  assert.equal(parseValueText('99999.99'), 99999.99);
  assert.equal(parseValueText('999999.99'), null, 'above the default limit a value is whole');
  assert.equal(MAX_VALUE_CEILING, 9_999_999, 'seven digits: nothing as long as a phone number, a national id or an account number fits');
  assert.equal(parseValueText('9999999'), MAX_VALUE_CEILING);
  assert.equal(ok({ name: 'weekly-signups', period: '2026-W50', value: 4.25 }).value, 4.25);
  assert.throws(() => parseBatch(`[{"name":"weekly-signups","period":"2026-W50","value":${PHONE_AS_DECIMALS}}]`), /record 1: value must be a plain number/);
  assert.throws(() => parseBatch(`[{"name":"weekly-signups","period":"2026-W50","value":${PHONE}}]`), /record 1: value must be a plain number/);
  assert.throws(() => parseBatch('[{"name":"weekly-signups","period":"2026-W50","value":-0}]'), /record 1: value must be a plain number/);

  // The reviewer's example, as a job would send it: by flags and by a batch.
  const repo = repoWithSignals(`${CONFIG}  page-views: { max_value: 5000000 }\n  big-count: { max_value: ${MAX_VALUE_CEILING} }\n`);
  const big = (value: string): [string[], string] => [['--name', 'big-count', '--period', '2026-W50', '--value', value], `[{"name":"big-count","period":"2026-W50","value":${value}}]`];
  const cases: [string, string[], string | undefined, RegExp][] = [
    ['a phone number by flag', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', PHONE], undefined, /value must be a plain number/],
    ['a phone number in the decimals by flag', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', PHONE_AS_DECIMALS], undefined, /value must be a plain number/],
    ['a phone number in a batch', ['--file', '-'], `[{"name":"weekly-signups","period":"2026-W50","value":${PHONE}}]`, /value must be a plain number/],
    ['a phone number in the decimals of a batch', ['--file', '-'], `[{"name":"weekly-signups","period":"2026-W50","value":${PHONE_AS_DECIMALS}}]`, /value must be a plain number/],
    ['seven digits by flag, over the default limit', ['--name', 'weekly-signups', '--period', '2026-W50', '--value', '8675309'], undefined, /value is above this signal's limit of 999999/],
    ['seven digits in a batch, over the default limit', ['--file', '-'], '[{"name":"active-accounts","period":"2026-W50","value":40},{"name":"weekly-signups","period":"2026-W50","value":8675309}]', /record 2: value is above this signal's limit of 999999/],
    ['over a raised limit', ['--name', 'page-views', '--period', '2026-W50', '--value', '5000001'], undefined, /value is above this signal's limit of 5000000/],
    // A name raised all the way to the ceiling still takes nothing longer than seven digits, on either path.
    ['a nine-digit id by flag, on a name at the ceiling', big('123456789')[0], undefined, /value must be a plain number/],
    ['a nine-digit id in a batch, on a name at the ceiling', ['--file', '-'], big('123456789')[1], /record 1: value must be a plain number/],
    ['a phone number with the point moved, by flag', big('155586753.09')[0], undefined, /value must be a plain number/],
    ['a phone number with the point moved, in a batch', ['--file', '-'], big('155586753.09')[1], /record 1: value must be a plain number/],
    ['one above the ceiling by flag', big('10000000')[0], undefined, /value must be a plain number/],
    ['one above the ceiling in a batch', ['--file', '-'], big('10000000')[1], /record 1: value must be a plain number/],
    ['decimals above the default limit by flag', big('1234567.89')[0], undefined, /value must be a plain number/],
    ['decimals above the default limit in a batch', ['--file', '-'], big('1234567.89')[1], /record 1: value must be a plain number/],
    ['negative zero in a batch', ['--file', '-'], '[{"name":"weekly-signups","period":"2026-W50","value":-0}]', /value must be a plain number/],
  ];
  for (const [what, args, stdin, why] of cases) {
    const r = run(repo, ['signal', 'record', ...args], stdin);
    assert.equal(r.code, 1, what);
    assert.match(r.err, why, what);
    assert.doesNotMatch(r.err + r.out, /5558675309|8675309|5000001|123456789|155586753|10000000|1234567/, `${what}: the refused value is not in the output`);
  }
  assert.equal(fetchBus(repo).list('signals').length, 0, 'nothing refused reached the bus');

  // A declaration can raise the limit for one name, in a reviewed PR; the default holds for the rest.
  assert.equal(DEFAULT_MAX_VALUE, 999_999);
  assert.equal(run(repo, ['signal', 'record', '--name', 'page-views', '--period', '2026-W50', '--value', '3125000']).code, 0);
  assert.equal(run(repo, ['signal', 'record', '--name', 'big-count', '--period', '2026-W50', '--value', String(MAX_VALUE_CEILING)]).code, 0, 'the ceiling itself is a count');
  assert.equal(run(repo, ['signal', 'record', '--file', '-'], `[{"name":"big-count","period":"2026-W51","value":${MAX_VALUE_CEILING}}]`).code, 0);
  assert.equal(run(repo, ['signal', 'record', '--name', 'weekly-signups', '--period', '2026-W50', '--value', '999999']).code, 0);

  // The limit is validated like the rest of the block.
  assert.equal(parseSignalsConfig({ 'page-views': { max_value: 5_000_000, max: 4_000_000 } }).get('page-views')?.max_value, 5_000_000);
  assert.equal(parseSignalsConfig({ 'page-views': { max_value: MAX_VALUE_CEILING } }).get('page-views')?.max_value, MAX_VALUE_CEILING);
  for (const over of [MAX_VALUE_CEILING + 1, 50_000_000, 999_999_999, Number(PHONE)]) {
    assert.throws(() => parseSignalsConfig({ 'page-views': { max_value: over } }), /page-views\.max_value must be a whole number from 1 to 9999999/, String(over));
  }
  // `lodestar validate` refuses a block that asks for more than the ceiling.
  writeFileSync(join(repo, 'lodestar.yaml'), `${CONFIG}  page-views: { max_value: 10000000 }\n`);
  const tooHigh = run(repo, ['validate']);
  assert.equal(tooHigh.code, 1);
  assert.match(tooHigh.err, /signals is invalid: .*page-views\.max_value must be a whole number from 1 to 9999999/);
  writeFileSync(join(repo, 'lodestar.yaml'), `${CONFIG}  page-views: { max_value: 9999999 }\n`);
  assert.equal(run(repo, ['validate']).code, 0);
  assert.throws(() => parseSignalsConfig({ 'page-views': { max_value: 10.5 } }), /max_value must be a whole number/);
  assert.throws(() => parseSignalsConfig({ 'page-views': { max_value: '5000' } }), /max_value must be a whole number/);
  assert.throws(() => parseSignalsConfig({ 'page-views': { max_value: 0 } }), /max_value must be a whole number/);
  assert.throws(() => parseSignalsConfig({ 'weekly-signups': { max: 2_000_000 } }), /weekly-signups\.max must be a number from 0 to the signal's limit of 999999/);

  // A record already on the bus above its name's limit (written by hand, or before the limit) is never shown.
  const config: SignalsConfig = new Map([['weekly-signups', {}]]);
  const old = [rec('weekly-signups', '2026-W49', 150, '2026-12-07T05:30:00.000Z'), rec('weekly-signups', '2026-W50', 8675309, '2026-12-14T05:30:00.000Z')];
  assert.deepEqual(assessSignals(old, config).map((v) => v.value), [150]);
  assert.deepEqual(recentSignals(old, config, Date.parse('2026-12-15T00:00:00.000Z')).map((r) => r.value), [150]);
});

test('signal record: every record of a large batch lands, ids never collide, and a write never replaces a record', () => {
  const config = parseSignalsConfig({ 'daily-orders': {} });
  const agent: Agent = { id: 'signals-bot', role: 'builder' };
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
  // One instant for every record of every run: the stamp gives no help, so only the id scheme keeps records apart.
  const now = Date.parse('2026-12-14T05:30:00.000Z');
  // 200 is the most a `--file` batch takes (MAX_BATCH).
  const batch = Array.from({ length: 200 }, (_, i) => ({ name: 'daily-orders', period: day(i), value: i }));
  let repo = '';
  for (let n = 1; n <= 2; n++) {
    repo = repoWithSignals('signals:\n  daily-orders: {}\n');
    const { records } = recordSignals(repo, agent, batch, config, { now });
    assert.equal(records.length, 200, `run ${n}`);
    assert.equal(new Set(records.map((r) => r.id)).size, 200, `run ${n}: 200 unique ids`);
    const view = fetchBus(repo);
    assert.deepEqual(view.list('signals'), records.map((r) => `signals/daily-orders/${r.id}.json`).sort(), `run ${n}: 200 files on the bus, one per record`);
    assert.equal(view.list('signals').length, 200);
    if (n > 1) continue;
    // Read every file back once: each period and value is there.
    const kept = listSignals(view);
    assert.deepEqual(kept.map((r) => r.period).sort(), batch.map((s) => s.period).sort());
    assert.deepEqual(kept.map((r) => r.value).sort((a, b) => a - b), batch.map((s) => s.value));
  }

  // The same name and period again, even at the same instant, is a correction with its own file: the later write wins.
  const small = repoWithSignals('signals:\n  daily-orders: {}\n');
  recordSignals(small, agent, batch.slice(0, 3), config, { now });
  const again = recordSignals(small, agent, [{ name: 'daily-orders', period: day(0), value: 7 }], config, { now });
  assert.match(again.records[0]!.id, /-2026-01-01-0001$/);
  assert.equal(fetchBus(small).list('signals').length, 4, 'the first write is still there');
  assert.equal(assessSignal('daily-orders', listSignals(fetchBus(small)).filter((r) => r.period === day(0)))?.value, 7);

  // A path that is already taken (here by a hand-written file) fails loudly, and nothing is written.
  const taken = `signals/daily-orders/20261214T053000000Z-signals-bot-${day(1)}-0001.json`;
  transact(small, 'test: a file in the way', { name: 'test', email: 'test@example.invalid' }, () => [{ path: taken, content: 'not a record\n' }]);
  assert.throws(() => recordSignals(small, agent, [{ name: 'daily-orders', period: day(5), value: 9 }, { name: 'daily-orders', period: day(1), value: 9 }], config, { now }), /signal record 2 would overwrite a record already on the bus; nothing was written/);
  assert.equal(fetchBus(small).read(taken), 'not a record\n');
  assert.equal(fetchBus(small).list('signals').length, 5);
});

const at = (iso: string) => Date.parse(iso);

test('periods: the next period and the end of a period, across month ends, year ends, a 53-week year and a leap day', () => {
  assert.deepEqual(['2026-12-10', '2026-11-30', '2026-12-31', '2028-02-28', '2028-02-29', '2027-02-28'].map(nextPeriod), ['2026-12-11', '2026-12-01', '2027-01-01', '2028-02-29', '2028-03-01', '2027-03-01']);
  assert.deepEqual(['2026-11', '2026-12', '2028-02'].map(nextPeriod), ['2026-12', '2027-01', '2028-03']);
  // 2026 has 53 ISO weeks, 2027 has 52.
  assert.deepEqual(['2026-W49', '2026-W52', '2026-W53', '2027-W52'].map(nextPeriod), ['2026-W50', '2026-W53', '2027-W01', '2028-W01']);
  assert.equal(nextPeriod('next week'), null);
  assert.equal(periodEnd('next week'), null);

  assert.equal(periodEnd('2026-12-10'), at('2026-12-11T00:00:00Z'));
  assert.equal(periodEnd('2028-02-29'), at('2028-03-01T00:00:00Z'));
  assert.equal(periodEnd('2026-12'), at('2027-01-01T00:00:00Z'));
  assert.equal(periodEnd('2028-02'), at('2028-03-01T00:00:00Z'));
  assert.equal(periodEnd('2026-W50'), at('2026-12-14T00:00:00Z'), 'a week ends when its Sunday does');
  assert.equal(periodEnd('2026-W53'), at('2027-01-04T00:00:00Z'));
  assert.equal(periodEnd('2027-W01'), at('2027-01-11T00:00:00Z'));

  // The period that holds an instant: an ISO week belongs to the year of its Thursday.
  assert.deepEqual([periodAt(at('2026-12-15T12:00:00Z'), 'day'), periodAt(at('2026-12-15T12:00:00Z'), 'week'), periodAt(at('2026-12-15T12:00:00Z'), 'month')], ['2026-12-15', '2026-W51', '2026-12']);
  assert.deepEqual(['2027-01-01T00:00:00Z', '2027-01-03T23:59:59Z', '2027-01-04T00:00:00Z', '2024-12-30T00:00:00Z', '2021-01-03T12:00:00Z'].map((t) => periodAt(at(t), 'week')), ['2026-W53', '2026-W53', '2027-W01', '2025-W01', '2020-W53']);
  // Every period the helpers make is one the format accepts, and they walk without a gap.
  for (const start of ['2025-12-20', '2025-W50', '2025-11']) {
    let p = start;
    for (let i = 0; i < 80; i++) {
      const next = nextPeriod(p)!;
      assert.equal(granularityOf(next), granularityOf(start), next);
      assert.equal(periodAt(periodEnd(p)!, granularityOf(start)!), next, `${p} ends where ${next} starts`);
      p = next;
    }
  }
});

test('quiet: a signal is quiet from the end of the period after its latest one plus the grace, and not one millisecond earlier', () => {
  assert.deepEqual(QUIET_GRACE_DAYS, { day: 1, week: 2, month: 3 });
  // [latest period, the first instant it is quiet, the first owed period, missed at that instant]
  const cases: [string, string, string, number][] = [
    ['2026-12-10', '2026-12-13T00:00:00Z', '2026-12-11', 2],
    ['2026-W49', '2026-12-16T00:00:00Z', '2026-W50', 1],
    ['2026-10', '2026-12-04T00:00:00Z', '2026-11', 1],
    ['2026-W52', '2027-01-06T00:00:00Z', '2026-W53', 1],
    ['2028-01', '2028-03-04T00:00:00Z', '2028-02', 1],
  ];
  for (const [latest, from, expected, missed] of cases) {
    assert.equal(quietSince(latest, at(from) - 1), null, `${latest}: not yet`);
    assert.deepEqual(quietSince(latest, at(from)), { expected, missed }, `${latest}: quiet from ${from}`);
  }
  // `missed` counts the periods after the latest whose end has passed; the grace is not counted.
  assert.equal(quietSince('2026-12-10', at('2026-12-13T23:59:59.999Z'))?.missed, 2, '12-11 and 12-12 have ended, 12-13 has not');
  assert.equal(quietSince('2026-12-10', at('2026-12-14T00:00:00Z'))?.missed, 3);
  assert.equal(quietSince('2026-W49', at('2026-12-20T23:59:59.999Z'))?.missed, 1);
  assert.equal(quietSince('2026-W49', at('2026-12-21T00:00:00Z'))?.missed, 2, 'W51 ends with its Sunday');
  assert.equal(quietSince('2026-10', at('2026-12-31T23:59:59.999Z'))?.missed, 1);
  assert.deepEqual(quietSince('2026-10', at('2027-01-01T00:00:00Z')), { expected: '2026-11', missed: 2 });
  assert.deepEqual(quietSince('2025-12-15', at('2026-12-15T12:00:00Z')), { expected: '2025-12-16', missed: 364 });
  // The current period, the one just ended, and a period in the future are not quiet.
  const now = at('2026-12-15T12:00:00Z');
  for (const current of ['2026-12-15', '2026-12-14', '2026-W51', '2026-W50', '2026-12', '2026-11', '2026-12-25', '2027-W10', '2031-05']) assert.equal(quietSince(current, now), null, current);
  assert.equal(quietSince('not a period', now), null);
});

test('quiet: it shows on the view and its line, only for declared names, and never touches flags or what record logs', () => {
  const config: SignalsConfig = parseSignalsConfig({ 'weekly-signups': { min: 20 }, 'checkout-wait': {}, 'active-accounts': {}, 'daily-orders': {} });
  const records = [
    rec('weekly-signups', '2026-W48', 150, '2026-11-30T06:00:00.000Z'),
    rec('weekly-signups', '2026-W49', 120, '2026-12-07T06:00:00.000Z'),
    rec('checkout-wait', '2026-W51', 4, '2026-12-15T06:00:00.000Z', { unit: 'minutes' }),
    rec('undeclared-count', '2026-01', 5, '2026-02-01T06:00:00.000Z'),
    rec('daily-orders', '2026-12-01', 3, '2026-12-02T06:00:00.000Z'),
  ];
  const now = at('2026-12-16T00:00:00Z');
  const views = assessSignals(records, config, now);
  assert.deepEqual(views.map((v) => [v.name, v.quiet]), [
    ['daily-orders', { expected: '2026-12-02', missed: 14 }],
    ['weekly-signups', { expected: '2026-W50', missed: 1 }],
    ['checkout-wait', undefined],
  ], 'quiet ones first, then by name; an undeclared name and a declared one with no record have no view');
  assert.equal(signalLine(views[1]!), 'weekly-signups: 120 for 2026-W49, -30 (-20.0%) since 2026-W48 · QUIET: no period since 2026-W49, 2026-W50 is overdue (1 missed)');
  assert.equal(quietTitle(views[1]!), 'signal weekly-signups: quiet, no period since 2026-W49');
  assert.equal(signalLine(views[2]!), 'checkout-wait: 4 minutes for 2026-W51, no earlier period to compare');
  // One millisecond earlier the weekly one is not quiet, and the order is by name again.
  assert.deepEqual(assessSignals(records, config, now - 1).map((v) => [v.name, v.quiet !== undefined]), [['daily-orders', true], ['checkout-wait', false], ['weekly-signups', false]]);

  // Without a clock nothing is quiet: that is how `signal record` assesses, so its events cannot depend on the time.
  assert.ok(assessSignals(records, config).every((v) => !('quiet' in v)));
  assert.equal(assessSignal('weekly-signups', records, { min: 20 })?.quiet, undefined);
  // Quiet is not a flag, and a flag is not changed by it.
  for (const v of views) assert.deepEqual(v.flags, assessSignal(v.name, records, config.get(v.name))!.flags, v.name);
  const both = assessSignal('weekly-signups', records, { min: 500 }, now)!;
  assert.deepEqual([both.flags, both.quiet], [['below the minimum of 500'], { expected: '2026-W50', missed: 1 }]);
  assert.match(signalLine(both), / · FLAGGED: below the minimum of 500 · QUIET: no period since 2026-W49, 2026-W50 is overdue \(1 missed\)$/);
  // A record above its name's limit is not shown, so it cannot make a quiet signal look current.
  const hidden = assessSignals([...records, rec('weekly-signups', '2026-W51', 2_000_000, '2026-12-15T06:00:00.000Z')], config, now).find((v) => v.name === 'weekly-signups')!;
  assert.deepEqual([hidden.period, hidden.quiet?.expected], ['2026-W49', '2026-W50']);
});

test('quiet on a real bus: signal list and the report mark it, a current signal is not marked, and nothing is written for it', async () => {
  const repo = repoWithSignals();
  const thisWeek = periodAt(Date.now(), 'week');
  assert.equal(run(repo, ['signal', 'record', '--file', '-'], JSON.stringify([{ name: 'weekly-signups', period: '2025-W10', value: 150 }, { name: 'checkout-wait', period: thisWeek, value: 4, unit: 'minutes' }])).code, 0);
  const before = fetchBus(repo);
  const files = (v: typeof before) => ['signals', 'events', 'messages', 'ids'].flatMap((d) => v.list(d));

  const text = run(repo, ['signal', 'list']);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^weekly-signups: 150 for 2025-W10, no earlier period to compare · QUIET: no period since 2025-W10, 2025-W11 is overdue \(\d+ missed\)\ncheckout-wait: 4 minutes for \d{4}-W\d{2}, no earlier period to compare\nnot recorded yet: active-accounts\n$/, 'the quiet one first; a declared name with no record is "not recorded yet", not quiet');

  const json = JSON.parse(run(repo, ['signal', 'list', '--json']).out) as { latest: { name: string; flags: string[]; quiet?: { expected: string; missed: number } }[] };
  assert.deepEqual(json.latest.map((v) => [v.name, v.quiet?.expected, v.flags]), [['weekly-signups', '2025-W11', []], ['checkout-wait', undefined, []]]);
  assert.ok(json.latest[0]!.quiet!.missed > 80);

  const live = await readLive(repo, null, { reliability: false });
  assert.deepEqual(live.signals?.map((v) => [v.name, v.quiet?.expected]), [['weekly-signups', '2025-W11'], ['checkout-wait', undefined]]);
  const report = run(repo, ['report']).out;
  assert.match(report, /\*\*Signals\*\*\n- weekly-signups: 150 for 2025-W10, no earlier period to compare · QUIET: no period since 2025-W10, 2025-W11 is overdue \(\d+ missed\)\n- checkout-wait: 4 minutes for/);
  assert.match(report, /- warning: signal weekly-signups: quiet, no period since 2025-W10\n/);
  assert.doesNotMatch(report, /signal checkout-wait: quiet/);

  // Reading is all that happened: no event, message, item or record came of a signal being quiet.
  const after = fetchBus(repo);
  assert.equal(after.commit, before.commit, 'the bus did not move');
  assert.deepEqual(files(after), files(before));
  assert.equal(listEvents(after).length, 0);
  // Recording again does not log a warning for a quiet name either: only a crossed threshold does.
  const next = run(repo, ['signal', 'record', '--name', 'weekly-signups', '--period', '2025-W11', '--value', '140']);
  assert.doesNotMatch(next.out, /warning logged/);
  assert.equal(listEvents(fetchBus(repo)).length, 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Opportunity } from '../src/matrix/schema.ts';
import { rank, readiness, toilFactor, wsjf } from '../src/matrix/score.ts';
import { crossCheck, loadMatrix } from '../src/matrix/load.ts';
import { nextReady, pickVerdict } from '../src/matrix/next.ts';
import { Heading, currentHeading, describeHeading, fileHeading, fits, isOpen, listHeadings, setHeading, unknownIds } from '../src/matrix/heading.ts';
import { fetchBus } from '../src/bus/bus.ts';
import type { Claim } from '../src/bus/claims.ts';
import { git, repoRoot } from '../src/git.ts';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPP_YAML, makeRemote, registerHuman } from './helpers.ts';

const opp = (over: Record<string, unknown>) =>
  Opportunity.parse({
    id: 'OPP-0001',
    title: 'Thing',
    type: 'build',
    pillar: 'risks-opportunities',
    status: 'scored',
    summary: 's',
    source: ['t'],
    scores: { value: 8, time_criticality: 6, risk_reduction: 4, feasibility: 9, effort: 3 },
    agent_mode: 'autonomous',
    ...over,
  });

test('wsjf = cost of delay / effort, with toil folded in', () => {
  assert.equal(wsjf(opp({})), 6);
  assert.equal(toilFactor(40), 10);
  const toil = opp({ scores: { value: 8, time_criticality: 6, risk_reduction: 4, feasibility: 9, effort: 3, toil_hours_per_week: 6 } });
  assert.equal(wsjf(toil), 7);
});

test('schema enforces scores, actuals and acceptance by status', () => {
  assert.throws(() => opp({ scores: undefined }), /requires scores/);
  assert.throws(() => opp({ status: 'done', acceptance: ['x'] }), /requires actuals/);
  assert.throws(() => opp({ status: 'selected' }), /acceptance/);
  assert.throws(() => opp({ scores: { value: 8, time_criticality: 6, risk_reduction: 4, feasibility: 9, effort: 4 } }));
  assert.doesNotThrow(() => opp({ status: 'candidate', scores: undefined }));
});

test('readiness: blocked by unfinished deps and low feasibility', () => {
  const dep = opp({ id: 'OPP-0002' });
  const child = opp({ id: 'OPP-0003', depends_on: ['OPP-0002'] });
  const hard = opp({ id: 'OPP-0004', scores: { value: 9, time_criticality: 9, risk_reduction: 9, feasibility: 2, effort: 1 } });
  const all = new Map([dep, child, hard].map((o) => [o.id, o]));
  assert.deepEqual(readiness(child, all), { ready: false, blockedBy: ['OPP-0002'], reason: 'dependencies' });
  assert.equal(readiness(hard, all).reason, 'feasibility');
  assert.equal(rank([dep, child, hard])[0]!.opp.id, 'OPP-0004', 'rank orders by WSJF regardless of readiness');
});

test('the committed matrix is valid', () => {
  const { opportunities, errors } = loadMatrix(repoRoot());
  assert.deepEqual(errors, []);
  assert.ok(opportunities.length > 0);
});

test('crossCheck: duplicate ids, unknown deps, done-before-deps, cycles', () => {
  assert.match(crossCheck([opp({}), opp({})]).join('\n'), /OPP-0001: duplicate id/);
  assert.match(crossCheck([opp({ depends_on: ['OPP-0999'] })]).join('\n'), /depends_on unknown OPP-0999/);
  const dep = opp({ id: 'OPP-0002' });
  const done = opp({ status: 'done', depends_on: ['OPP-0002'], acceptance: ['x'], actuals: { effort: 1, completed_at: 'x' } });
  assert.match(crossCheck([done, dep]).join('\n'), /done but dependency OPP-0002 is not/);
  const cyc = crossCheck([opp({ depends_on: ['OPP-0002'] }), opp({ id: 'OPP-0002', depends_on: ['OPP-0001'] })]);
  assert.match(cyc.join('\n'), /dependency cycle: OPP-0001 -> OPP-0002 -> OPP-0001/);
  assert.deepEqual(crossCheck([opp({ depends_on: ['OPP-0002'] }), dep]), []);
});

test('nextReady: selected only by default; skips claimed, human-led, blocked; stale claims free up', () => {
  const sel = (over: Record<string, unknown>) => opp({ status: 'selected', acceptance: ['x'], ...over });
  const a = sel({ id: 'OPP-0001' });
  const b = sel({ id: 'OPP-0002', agent_mode: 'human-led' });
  const c = sel({ id: 'OPP-0003', depends_on: ['OPP-0004'] });
  const d = opp({ id: 'OPP-0004' }); // scored, not selected
  const all = [a, b, c, d];
  const claim = (opp: string, heartbeatAt: string): Claim => ({ opp, agent: 'x', branch: 'b', claimedAt: heartbeatAt, heartbeatAt });
  const now = Date.parse('2026-10-03T00:00:00Z');
  assert.deepEqual(nextReady(all, [], { now }).map((r) => r.opp.id), ['OPP-0001']);
  assert.deepEqual(nextReady(all, [], { any: true, now }).map((r) => r.opp.id).sort(), ['OPP-0001', 'OPP-0004']);
  assert.deepEqual(nextReady(all, [claim('OPP-0001', '2026-10-02T23:00:00Z')], { now }), []);
  assert.deepEqual(nextReady(all, [claim('OPP-0001', '2026-09-01T00:00:00Z')], { now }).map((r) => r.opp.id), ['OPP-0001']);
});

test('heading: an item fits when every given filter matches; no heading fits everything', () => {
  const o = opp({ id: 'OPP-0002', pillar: 'governance', theater: 'business', milestone: 'launch' });
  assert.ok(fits({}, o) && isOpen({}), 'open water');
  assert.ok(fits({ pillars: ['governance', 'golden-path'], theaters: ['business'], types: ['build'], milestones: ['launch'], max_effort: 3 }, o));
  assert.equal(fits({ pillars: ['golden-path'] }, o), false);
  assert.equal(fits({ pillars: ['governance'], theaters: ['social'] }, o), false, 'every key must match');
  assert.equal(fits({ theaters: ['platform'] }, opp({})), true, 'no theater means platform');
  assert.equal(fits({ milestones: ['launch'] }, opp({})), false);
  assert.equal(fits({ max_effort: 2 }, o), false);
  assert.equal(fits({ exclude: ['OPP-0002'] }, o), false);
  assert.equal(Heading.safeParse({ pillars: ['nope'] }).success, false);
  assert.equal(Heading.safeParse({ course: 'north' }).success, false, 'unknown keys are refused');
  assert.deepEqual(unknownIds({ include: ['OPP-0001', 'OPP-0009'], exclude: ['OPP-0008'] }, ['OPP-0001']), ['OPP-0009', 'OPP-0008']);
});

test('nextReady with the heading selecting: selected first, then pins in order, then scored items that fit', () => {
  const now = Date.parse('2026-10-03T00:00:00Z');
  const scores = (effort: number) => ({ value: 8, time_criticality: 6, risk_reduction: 4, feasibility: 9, effort });
  const all = [
    opp({ id: 'OPP-0001', scores: scores(1) }), // best WSJF, fits
    opp({ id: 'OPP-0002', scores: scores(8), status: 'selected', acceptance: ['x'], pillar: 'governance' }), // a human's pick, off the heading
    opp({ id: 'OPP-0003', scores: scores(5), pillar: 'governance' }), // pinned second
    opp({ id: 'OPP-0004', scores: scores(13), pillar: 'governance' }), // pinned first
    opp({ id: 'OPP-0005', scores: scores(2), pillar: 'governance' }), // off the heading
    opp({ id: 'OPP-0006', scores: scores(2), agent_mode: 'human-led' }),
    opp({ id: 'OPP-0007', scores: scores(2), depends_on: ['OPP-0001'] }),
    opp({ id: 'OPP-0008', scores: { ...scores(2), feasibility: 3 } }),
    opp({ id: 'OPP-0009', scores: scores(3) }), // fits, excluded
    opp({ id: 'OPP-0010', scores: scores(3) }), // fits
    opp({ id: 'OPP-0011', status: 'candidate', scores: undefined }),
  ];
  const heading = { pillars: ['risks-opportunities' as const], include: ['OPP-0004', 'OPP-0003'], exclude: ['OPP-0009'] };
  const got = (o: Parameters<typeof nextReady>[2]) => nextReady(all, [], { now, limit: 20, ...o }).map((r) => `${r.opp.id}:${r.via}`);
  assert.deepEqual(got({ selectAuto: true, heading }), ['OPP-0002:selected', 'OPP-0004:pinned', 'OPP-0003:pinned', 'OPP-0001:heading', 'OPP-0010:heading']);
  assert.deepEqual(got({ heading }), ['OPP-0002:selected'], 'where a human selects, the heading changes nothing');
  assert.deepEqual(got({ selectAuto: true }).length, 7, 'no heading: every ready, agent-workable item');
  assert.ok(!got({ selectAuto: true }).some((x) => /OPP-000[678]|OPP-0011/.test(x)), 'human-led, blocked, infeasible and unscored items are never offered');
  assert.deepEqual(got({ selectAuto: true, heading, any: true }).slice(-2), ['OPP-0005:any', 'OPP-0009:any'], '--any still shows what is off course, last');
  const claim: Claim = { opp: 'OPP-0001', agent: 'x', branch: 'b', claimedAt: '2026-10-02T23:00:00Z', heartbeatAt: '2026-10-02T23:00:00Z' };
  assert.ok(!nextReady(all, [claim], { now, selectAuto: true, heading }).some((r) => r.opp.id === 'OPP-0001'));
  assert.deepEqual(nextReady([{ ...all[8]!, status: 'selected' as const, acceptance: ['x'] }], [], { now, selectAuto: true, heading }).map((r) => r.via), ['selected'], 'a human can select an excluded item outright');
});

test('heading source: lodestar.yaml sets it; a human record on the bus wins; clear goes back; agents cannot set it', () => {
  const { clones: [a, b] } = makeRemote(2);
  const HUMANS = new Set(['austin']);
  const human = { id: 'austin', role: 'human' as const };
  registerHuman(a!, 'austin');
  assert.equal(currentHeading(a!, fetchBus(a!), HUMANS).source, 'none');
  assert.match(describeHeading(currentHeading(a!, null, HUMANS)), /open water/);
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy:\n  level: autopilot\nheading:\n  note: ship the intake\n  pillars: [governance]\n');
  assert.deepEqual(currentHeading(a!, fetchBus(a!), HUMANS).heading, { note: 'ship the intake', pillars: ['governance'] });
  writeFileSync(join(b!, 'lodestar.yaml'), 'heading:\n  pillars: [sideways]\n');
  assert.throws(() => fileHeading(b!), /heading is invalid/);

  assert.throws(() => setHeading(b!, { id: 'builder-a', role: 'builder' }, { note: 'mine' }), /only a human/);
  setHeading(b!, human, { note: 'scans this week', include: ['OPP-0001'] });
  const c = currentHeading(a!, fetchBus(a!), HUMANS);
  assert.equal(c.source, 'bus');
  assert.equal(c.setBy, 'austin');
  assert.match(describeHeading(c), /"scans this week" · first OPP-0001 \(set by austin/);
  assert.equal(currentHeading(a!, fetchBus(a!), new Set(['someone-else'])).source, 'file', 'records from identities that are not human are ignored');
  setHeading(b!, human, null);
  assert.equal(currentHeading(a!, fetchBus(a!), HUMANS).source, 'file', 'clear goes back to the file');
  assert.equal(listHeadings(fetchBus(a!), HUMANS).length, 2);
});

test('loadMatrix rejects a filename that does not match the id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-matrix-'));
  mkdirSync(join(dir, 'matrix', 'opportunities'), { recursive: true });
  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0002.yaml'), OPP_YAML);
  assert.match(loadMatrix(dir).errors.join('\n'), /filename must be OPP-0001.yaml/);
});

test('`lodestar validate` exits non-zero on an invalid opportunity file (what CI runs)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-validate-'));
  git(dir, ['init', '--quiet']);
  mkdirSync(join(dir, 'matrix', 'opportunities'), { recursive: true });
  const cli = fileURLToPath(new URL('../bin/lodestar.mjs', import.meta.url));
  const validate = () => spawnSync(process.execPath, [cli, 'validate'], { cwd: dir, encoding: 'utf8' });

  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML);
  assert.equal(validate().status, 0);

  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML.replace(/^acceptance:.*$/m, ''));
  const bad = validate();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /OPP-0001\.yaml: .*acceptance/);

  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML);
  writeFileSync(join(dir, 'lodestar.yaml'), 'heading:\n  include: [OPP-0001, OPP-0077]\n');
  assert.match(validate().stderr, /heading names OPP-0077/);
  writeFileSync(join(dir, 'lodestar.yaml'), 'heading:\n  speed: fast\n');
  assert.match(validate().stderr, /heading is invalid/);
  writeFileSync(join(dir, 'lodestar.yaml'), 'heading:\n  note: steady\n  include: [OPP-0001]\n');
  assert.equal(validate().status, 0);
});

test('pickVerdict: one item, the same rule as nextReady', () => {
  const all = [
    opp({ id: 'OPP-0001', status: 'selected', acceptance: ['a'] }),
    opp({ id: 'OPP-0002' }),
    opp({ id: 'OPP-0003', agent_mode: 'human-led', status: 'selected', acceptance: ['a'] }),
    opp({ id: 'OPP-0004', status: 'candidate', scores: undefined }),
    opp({ id: 'OPP-0005', depends_on: ['OPP-0002'] }),
    opp({ id: 'OPP-0006', pillar: 'governance' }),
    opp({ id: 'OPP-0007', status: 'selected', acceptance: ['a'], depends_on: ['OPP-0002'] }),
    opp({ id: 'OPP-0008', scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 3, effort: 2 } }),
  ];
  const by = (id: string) => all.find((o) => o.id === id)!;
  const heading = { pillars: ['risks-opportunities' as const], include: ['OPP-0006', 'OPP-0005'], exclude: ['OPP-0002'] };
  const v = (id: string, o = {}) => pickVerdict(by(id), all, o);
  // where a human selects: only ready selected items
  assert.equal(v('OPP-0001').ok, true);
  assert.equal(v('OPP-0002').ok, false);
  // where the heading selects
  const auto = { selectAuto: true, heading };
  assert.equal(v('OPP-0001', auto).ok, true);
  assert.match(v('OPP-0002', auto).reason, /off the heading/); // excluded
  assert.match(v('OPP-0003', auto).reason, /human-led/);
  assert.match(v('OPP-0004', auto).reason, /candidate/);
  assert.match(v('OPP-0005', auto).reason, /blocked by OPP-0002/); // pinned but blocked
  assert.match(v('OPP-0006', auto).reason, /pins/); // pinned although off the filters
  assert.match(v('OPP-0007', auto).reason, /blocked by OPP-0002/); // selected but blocked
  assert.match(v('OPP-0008', auto).reason, /feasibility/);
  assert.equal(v('OPP-0002', { selectAuto: true }).ok, true); // open water
  // agrees with nextReady
  const offered = new Set(nextReady(all, [], { ...auto, limit: 20 }).map((r) => r.opp.id));
  for (const o of all) assert.equal(v(o.id, auto).ok, offered.has(o.id), o.id);
});

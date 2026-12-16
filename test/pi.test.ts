import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { git } from '../src/git.ts';
import { NOT_FITTING_LIMIT, NOT_FITTING_REASONS, NOTE_MAX, PI_ID, PI_STATUSES, Pi, buildProposal, checkPis, describeProposal, multiLine, nextPiId, oneLine, planRejection, planSelection, renderProposal, selectItemText } from '../src/matrix/pi.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { MIN_SAMPLES } from '../src/matrix/velocity.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

// The caller's identity and private name list must not reach these tests.
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;
delete process.env.LODESTAR_PRIVATE_NAMES;
process.env.LODESTAR_PRIVATE_NAMES_FILE = '';
process.env.HOME = join(fileURLToPath(new URL('.', import.meta.url)), 'no-such-home');

function run(cwd: string, args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}
const as = (id: string, role: string) => ({ LODESTAR_AGENT: id, LODESTAR_ROLE: role });

const REASONS = { value: 'r', time_criticality: 'r', risk_reduction: 'r', feasibility: 'r', effort: 'r' };
const DATE = '2027-03-01';
let n = 100;
/** A ready scored item unless told otherwise. WSJF is (value + 10) / effort. */
const item = (over: Record<string, unknown> = {}) => {
  const { value = 5, effort = 3, feasibility = 8, ...rest } = over as { value?: number; effort?: number; feasibility?: number };
  return Opportunity.parse({
    id: `OPP-${String(++n).padStart(4, '0')}`,
    title: 'An item',
    type: 'build',
    pillar: 'golden-path',
    status: 'scored',
    summary: 's',
    source: ['notes/x'],
    scores: { value, time_criticality: 5, risk_reduction: 5, feasibility, effort },
    rationale: REASONS,
    agent_mode: 'autonomous',
    acceptance: ['it works'],
    ...rest,
  });
};
/** A finished item: estimated `effort`, took `actual`, finished `daysAgo` days before DATE. */
const done = (actual: number, daysAgo: number, over: Record<string, unknown> = {}) =>
  item({ status: 'done', actuals: { effort: actual, completed_at: new Date(Date.parse(`${DATE}T12:00:00Z`) - daysAgo * 24 * 3600_000).toISOString() }, ...over });
/** Eight finished items, one a week, 5 points each as estimated: 5 points/week over 8 weeks, no warning. */
const steady = () => Array.from({ length: 8 }, (_, w) => done(5, w * 7 + 1, { effort: 5, type: 'automation', pillar: 'governance' }));
const propose = (opps: Opportunity[], over: Record<string, unknown> = {}) => buildProposal(opps, { id: 'PI-01', date: DATE, weeks: 2, ...over });

// ── The proposal ───────────────────────────────────────────────────────────────────────────────

test('pi propose: the same matrix, date and flags give the same bytes, with no clock in them', () => {
  const opps = [...steady(), item({ value: 9 }), item({ value: 7 })];
  const a = renderProposal(propose(opps));
  const b = renderProposal(propose([...opps]));
  assert.equal(a, b);
  assert.equal(Pi.parse(YAML.parse(a)).proposed_on, DATE);
  assert.doesNotMatch(a, /T\d\d:\d\d/, 'no timestamp in the file');
  assert.notEqual(renderProposal(propose(opps, { weeks: 3 })), a, 'the flags are what change it');
});

test('pi propose: the file says it is an estimate, that it decides nothing and that the heading is not applied', () => {
  const text = renderProposal(propose([...steady(), item()]));
  const header = text.split('\n').filter((l) => l.startsWith('#')).join('\n');
  assert.match(header, /A proposal decides nothing\. A human selects or rejects it/);
  assert.match(header, /an estimate, never a promise/);
  assert.match(header, /The heading and its `exclude` are not applied here\. Drop items with `--drop`/);
  assert.match(describeProposal(propose([...steady(), item()])), /estimated capacity: 10 points/);
});

test('pi propose: committed items first, then ready scored items by WSJF, never over estimated capacity', () => {
  const committed = item({ status: 'selected', value: 1, effort: 3 });
  const best = item({ value: 10, effort: 2 });
  const big = item({ value: 9, effort: 8 });
  const small = item({ value: 2, effort: 3 });
  const p = propose([...steady(), small, big, best, committed]);
  // 5 points/week x 2 weeks = 10. Committed 3, then best (2), big does not fit (8 over the 5 left), small does (3).
  assert.equal(p.capacity.points, 10);
  assert.deepEqual(p.capacity, { points_per_week: 5, velocity_weeks: 8, finished_items: 8, finished_points: 40, empty_weeks: 0, points: 10, committed_points: 3, proposed_points: 5 });
  assert.deepEqual(p.items.map((i) => [i.id, i.committed]), [[committed.id, true], [best.id, false], [small.id, false]]);
  assert.deepEqual(p.not_fitting, [{ id: big.id, reason: 'capacity' }]);
  assert.ok(p.items.reduce((sum, i) => sum + i.cost, 0) <= p.capacity.points);
  assert.deepEqual(p.warnings, []);
  assert.equal(p.status, 'proposed');
  assert.equal(p.decision, undefined);
});

test('pi propose: cost is the calibrated effort, with the raw effort and the basis recorded', () => {
  // Three finished builds that each took 1.5x their estimate; automation items ran to estimate.
  const history = [...steady(), ...[1, 2, 3].map((d) => done(3, d, { effort: 2, type: 'build', pillar: 'existing-systems' }))];
  const build = item({ effort: 2, type: 'build', pillar: 'security-stability' });
  const skill = item({ effort: 2, type: 'skill', pillar: 'agility-accessibility', value: 4 });
  const p = propose(history, { weeks: 4 });
  assert.deepEqual(p.items, []);
  const q = propose([...history, build, skill], { weeks: 4 });
  const [b, s] = [q.items.find((i) => i.id === build.id)!, q.items.find((i) => i.id === skill.id)!];
  assert.deepEqual({ effort: b.effort, cost: b.cost, basis: b.basis }, { effort: 2, cost: 3, basis: 'type:build' });
  // No finished skill items and none in its pillar: everything finished is the basis.
  assert.equal(s.basis, 'all');
  assert.equal(s.effort, 2);
  // Too little history of any kind: the raw estimate is the cost.
  const thin = propose([done(4, 1), item({ effort: 3 })], { weeks: 8 });
  assert.deepEqual({ cost: thin.items[0]!.cost, basis: thin.items[0]!.basis }, { cost: 3, basis: 'none' });
});

test('pi propose: ready items and items chained to them are proposed; the rest are listed with the reason', () => {
  const lead = item({ value: 10, effort: 1 });
  const chained = item({ value: 9, effort: 1, depends_on: [lead.id] });
  const abroad = item({ value: 8, effort: 1, depends_on: ['alpha/OPP-0001'] });
  const hard = item({ value: 7, effort: 1, feasibility: 3 });
  const humanLed = item({ value: 6, effort: 1, agent_mode: 'human-led' });
  const humanLedSelected = item({ value: 5, effort: 1, agent_mode: 'human-led', status: 'selected' });
  const vague = item({ value: 4, effort: 1, acceptance: [] });
  const candidate = item({ status: 'candidate', scores: undefined, rationale: undefined });
  const p = propose([...steady(), lead, chained, abroad, hard, humanLed, humanLedSelected, vague, candidate]);
  // Blocked only by an item of this very proposal: proposed after it (decision 0029, which replaces 0022's rule here).
  assert.deepEqual(p.items.map((i) => [i.id, i.after]), [[lead.id, undefined], [chained.id, [lead.id]]]);
  assert.deepEqual(p.not_fitting, [
    // A dependency in another project is not resolved here, so it blocks.
    { id: abroad.id, reason: 'dependency', blocked_by: ['alpha/OPP-0001'] },
    { id: hard.id, reason: 'feasibility' },
    { id: humanLed.id, reason: 'human-led' },
    { id: humanLedSelected.id, reason: 'human-led' },
    { id: vague.id, reason: 'acceptance' },
  ]);
  // Human-led work never counts against capacity, selected or not.
  assert.equal(p.capacity.committed_points, 0);
  assert.deepEqual(p.objectives.flatMap((o) => o.items), [lead.id, chained.id]);
});

// ── Chains (decision 0029) ─────────────────────────────────────────────────────────────────────

const ids = (p: Pi) => p.items.map((i) => i.id);

test('pi propose: a matrix with no in-proposal chain renders the same bytes as before chaining (golden from main)', async () => {
  // The fixture's ids are fixed so the bytes can be compared with a file rendered by the code before decision 0029.
  const at = (k: number, over: Record<string, unknown> = {}) => item({ id: `OPP-${9000 + k}`, ...over });
  const fin = (k: number, actual: number, daysAgo: number, over: Record<string, unknown> = {}) =>
    at(k, { status: 'done', actuals: { effort: actual, completed_at: new Date(Date.parse(`${DATE}T12:00:00Z`) - daysAgo * 24 * 3600_000).toISOString() }, ...over });
  const opps = [
    ...Array.from({ length: 8 }, (_, w) => fin(w + 1, 5 + (w % 3), w * 7 + 1, { effort: 5, type: 'automation', pillar: 'governance' })),
    at(20, { status: 'selected', value: 3, effort: 2, pillar: 'security-stability' }),
    at(21, { value: 10, effort: 2 }),
    at(22, { value: 9, effort: 8, pillar: 'existing-systems' }),
    at(23, { value: 8, effort: 1, depends_on: ['OPP-9001'] }),
    at(24, { value: 7, effort: 2, depends_on: ['alpha/OPP-0001'] }),
    at(25, { value: 6, effort: 1, feasibility: 3 }),
    at(26, { value: 5, effort: 1, agent_mode: 'human-led' }),
    at(27, { value: 4, effort: 1, acceptance: [] }),
    at(28, { value: 3, effort: 3, depends_on: ['OPP-9029'] }),
    at(29, { status: 'candidate', scores: undefined, rationale: undefined }),
    at(30, { value: 2, effort: 2, pillar: 'agility-accessibility' }),
  ];
  const p = buildProposal(opps, { id: 'PI-07', date: DATE, weeks: 3 });
  assert.equal(`${renderProposal(p)}=====\n${describeProposal(p)}`, read('test/fixtures/pi-no-chain.golden.txt'));
  assert.ok(p.items.every((i) => !('after' in i)), 'no `after` key without a chain');
  assert.doesNotMatch(renderProposal(p), /after:/);
});

test('pi propose: a dependent with higher WSJF lands right after its blocker, ahead of lower-ranked work', () => {
  const dependent = item({ value: 10, effort: 1 });
  const blocker = item({ value: 5, effort: 2 });
  const other = item({ value: 2, effort: 3 });
  const p = propose([...steady(), other, Opportunity.parse({ ...dependent, depends_on: [blocker.id] }), blocker]);
  // 10 points: blocker 2, dependent 1, other 3. Without the cascade other would be taken before the dependent.
  assert.deepEqual(ids(p), [blocker.id, dependent.id, other.id]);
  assert.deepEqual(p.items[1]!.after, [blocker.id]);
  assert.equal(p.capacity.proposed_points, 6, 'each chained item pays its own cost');
  assert.deepEqual(p.not_fitting, []);
  assert.match(describeProposal(p), new RegExp(`chained: ${dependent.id} after ${blocker.id}`));
});

test('pi propose: chains of any depth are taken in order, and a five-deep chain ends and is byte-stable', () => {
  const chain: Opportunity[] = [];
  for (let k = 0; k < 5; k++) chain.push(item({ value: 2 + k * 2, effort: 1, depends_on: k ? [chain[k - 1]!.id] : [] }));
  // The deepest item ranks highest, so every link is held back until the root is taken.
  const opps = [...steady(), ...[...chain].reverse()];
  const p = propose(opps);
  assert.deepEqual(ids(p), chain.map((o) => o.id));
  assert.deepEqual(p.items.map((i) => i.after), [undefined, ...chain.slice(0, -1).map((o) => [o.id])]);
  assert.equal(renderProposal(propose(opps)), renderProposal(p));
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: p }], opps.map((o) => o.id)), []);
});

test('pi propose: a cycle is never proposed, and an item waiting on itself neither', () => {
  const a = item({ value: 9, effort: 1 });
  const b = item({ value: 8, effort: 1, depends_on: [a.id] });
  const loopA = Opportunity.parse({ ...a, depends_on: [b.id] });
  const self = item({ value: 7, effort: 1 });
  const selfLoop = Opportunity.parse({ ...self, depends_on: [self.id] });
  const p = propose([...steady(), loopA, b, selfLoop]);
  assert.deepEqual(p.items, []);
  assert.deepEqual(p.not_fitting, [
    { id: a.id, reason: 'dependency', blocked_by: [b.id] },
    { id: b.id, reason: 'dependency', blocked_by: [a.id] },
    { id: self.id, reason: 'dependency', blocked_by: [self.id] },
  ]);
});

test('pi propose: a blocker that is not taken keeps its dependent out; a dependent that does not fit is capacity', () => {
  // Blocker too big for the 10 points: the dependent never takes capacity on its own.
  const big = item({ value: 9, effort: 13 });
  const afterBig = item({ value: 10, effort: 1, depends_on: [big.id] });
  const p = propose([...steady(), big, afterBig]);
  assert.deepEqual(p.items, []);
  assert.deepEqual(p.not_fitting, [
    { id: afterBig.id, reason: 'dependency', blocked_by: [big.id] },
    { id: big.id, reason: 'capacity' },
  ]);
  // Blocker fits, dependent does not: listed as capacity, the blocker is still proposed.
  const small = item({ value: 9, effort: 2 });
  const heavy = item({ value: 10, effort: 13, depends_on: [small.id] });
  const q = propose([...steady(), small, heavy]);
  assert.deepEqual(ids(q), [small.id]);
  assert.deepEqual(q.not_fitting, [{ id: heavy.id, reason: 'capacity' }]);
  // A blocker that cannot be taken at all (candidate, human-led, no acceptance, infeasible) blocks as today.
  const cand = item({ status: 'candidate', scores: undefined, rationale: undefined });
  const lead = item({ value: 1, effort: 1, agent_mode: 'human-led' });
  const vague = item({ value: 1, effort: 1, acceptance: [] });
  const hard = item({ value: 1, effort: 1, feasibility: 2 });
  const waiters = [cand, lead, vague, hard].map((b, k) => item({ value: 9 - k, effort: 1, depends_on: [b.id] }));
  const r = propose([...steady(), cand, lead, vague, hard, ...waiters]);
  assert.deepEqual(ids(r), []);
  for (const [k, w] of waiters.entries()) assert.deepEqual(r.not_fitting.find((n) => n.id === w.id), { id: w.id, reason: 'dependency', blocked_by: [[cand, lead, vague, hard][k]!.id] });
});

test('pi propose: a dependent of a committed item is proposed at once; the committed block keeps its order and bytes', () => {
  const committed = item({ status: 'selected', value: 1, effort: 2 });
  const dependent = item({ value: 2, effort: 1, depends_on: [committed.id] });
  const ready = item({ value: 9, effort: 1 });
  const p = propose([...steady(), dependent, committed, ready]);
  assert.deepEqual(p.items.map((i) => [i.id, i.committed, i.after]), [[committed.id, true, undefined], [ready.id, false, undefined], [dependent.id, false, [committed.id]]]);
  assert.ok(!('after' in p.items[0]!), 'never `after` on a committed item');
  const without = propose([...steady(), committed, ready]);
  const block = (x: Pi) => YAML.stringify(x.items.filter((i) => i.committed), { lineWidth: 0 });
  assert.equal(block(p), block(without));
});

test('pi propose: a dependency in another project still blocks, also next to one in this proposal', () => {
  const lead = item({ value: 9, effort: 1 });
  const abroad = item({ value: 8, effort: 1, depends_on: ['alpha/OPP-0001'] });
  const mixed = item({ value: 7, effort: 1, depends_on: [lead.id, 'alpha/OPP-0001'] });
  const p = propose([...steady(), lead, abroad, mixed]);
  assert.deepEqual(ids(p), [lead.id]);
  assert.deepEqual(p.not_fitting, [
    { id: abroad.id, reason: 'dependency', blocked_by: ['alpha/OPP-0001'] },
    // The full list, as before: blocked_by is never trimmed to what is outside the proposal.
    { id: mixed.id, reason: 'dependency', blocked_by: [lead.id, 'alpha/OPP-0001'] },
  ]);
});

test('pi propose: not_fitting stays in WSJF order when held items are listed at the end', () => {
  const big = item({ value: 2, effort: 13 });
  const held = item({ value: 10, effort: 1, depends_on: [big.id] });
  const vague = item({ value: 9, effort: 1, acceptance: [] });
  const hard = item({ value: 1, effort: 1, feasibility: 1 });
  const p = propose([...steady(), hard, big, vague, held]);
  assert.deepEqual(p.not_fitting.map((n) => n.id), [held.id, vague.id, hard.id, big.id]);
});

test('pi validate rules: an `after` must name an earlier item of the proposal, never itself', () => {
  const a = item({ value: 9, effort: 1 });
  const b = item({ value: 8, effort: 1, depends_on: [a.id] });
  const outside = item();
  const known = [a.id, b.id, outside.id];
  const base = propose([...steady(), a, b]);
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: base }], known), []);
  const withAfter = (k: number, after: string[], order = base.items) => Pi.parse({ ...base, items: order.map((i, at) => (at === k ? { ...i, after } : i)) });
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: withAfter(1, [outside.id]) }], known), [`matrix/pis/PI-01.yaml: ${b.id} is after ${outside.id}, which is not in items`]);
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: withAfter(1, [b.id]) }], known), [`matrix/pis/PI-01.yaml: ${b.id} is after itself`]);
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: withAfter(0, [b.id]) }], known), [`matrix/pis/PI-01.yaml: ${a.id} is after ${b.id}, which comes later in items`]);
  // Swapped order: b names a, but now comes first.
  const swapped = [base.items[1]!, { ...base.items[0]! }];
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: Pi.parse({ ...base, items: swapped }) }], known), [`matrix/pis/PI-01.yaml: ${b.id} is after ${a.id}, which comes later in items`]);
  assert.ok(!Pi.safeParse({ ...base, items: [base.items[0]!, { ...base.items[1]!, after: [] }] }).success, 'an empty `after` is not written');
});

test('pi select (pure): refuses to keep a dependent while dropping its blocker, unless the blocker is done or selected by now', () => {
  const a = item({ value: 9, effort: 1 });
  const b = item({ value: 8, effort: 1, depends_on: [a.id] });
  const opps = [...steady(), a, b];
  const text = renderProposal(propose(opps));
  const who = { by: 'human', on: '2027-03-02' };
  const problems = (r: ReturnType<typeof planSelection>) => (r.ok ? [] : r.problems);
  const want = [`${b.id} comes after ${a.id} in PI-01: keep ${a.id}, or drop ${b.id} too (--drop ${b.id})`];
  assert.deepEqual(problems(planSelection(text, opps, { ...who, drop: [a.id] })), want);
  assert.deepEqual(problems(planSelection(text, opps, { ...who, only: [b.id] })), want);
  // Both ways out work.
  assert.ok(planSelection(text, opps, who).ok);
  const onlyA = planSelection(text, opps, { ...who, drop: [b.id] });
  assert.ok(onlyA.ok && onlyA.flip.join() === a.id);
  // The blocker is done, or already selected, in the matrix by now: dropping it is fine.
  const now = (over: Record<string, unknown>) => opps.map((o) => (o.id === a.id ? Opportunity.parse({ ...o, ...over }) : o));
  const doneNow = planSelection(text, now({ status: 'done', actuals: { effort: 1, completed_at: DATE } }), { ...who, drop: [a.id] });
  assert.ok(doneNow.ok && doneNow.flip.join() === b.id);
  assert.ok(planSelection(text, now({ status: 'selected' }), { ...who, drop: [a.id] }).ok);
});

test('pi propose: objectives are calculated, one per pillar, ordered by cost of delay', () => {
  const a = item({ value: 3, effort: 1, pillar: 'governance', title: 'Alpha thing' });
  const b = item({ value: 9, effort: 2, pillar: 'golden-path', title: 'Beta\nthing' });
  const c = item({ value: 8, effort: 2, pillar: 'golden-path', title: 'Gamma thing' });
  const p = propose([...steady(), a, b, c]);
  assert.deepEqual(p.objectives, [
    { title: 'golden-path: Beta thing; Gamma thing', pillar: 'golden-path', items: [b.id, c.id], points: 4, cost_of_delay: 37 },
    { title: 'governance: Alpha thing', pillar: 'governance', items: [a.id], points: 1, cost_of_delay: 13 },
  ]);
});

test('pi propose: zero velocity gives an empty proposal that says why', () => {
  const ready = item();
  const p = propose([done(5, 200), ready]);
  assert.deepEqual(p.items, []);
  assert.deepEqual(p.objectives, []);
  assert.equal(p.capacity.points, 0);
  assert.deepEqual(p.not_fitting, [{ id: ready.id, reason: 'capacity' }]);
  assert.ok(p.warnings.some((w) => /no finished work in the last 8 weeks, so estimated capacity is 0 and nothing new is proposed/.test(w)), p.warnings.join('\n'));
  assert.match(describeProposal(p), /warning: no finished work/);
});

test('pi propose: commitments over estimated capacity mean nothing new is proposed, and the file says so', () => {
  const heavy = item({ status: 'selected', effort: 13 });
  const tiny = item({ effort: 1, value: 10 });
  const p = propose([...steady(), heavy, tiny]);
  assert.deepEqual(p.items.map((i) => i.id), [heavy.id]);
  assert.equal(p.capacity.proposed_points, 0);
  assert.deepEqual(p.not_fitting, [{ id: tiny.id, reason: 'capacity' }]);
  assert.deepEqual(p.warnings, ['committed (already selected) items cost 13 points, more than the estimated capacity of 10: nothing new is proposed']);
});

test('pi propose: warnings for a thin window, empty weeks and one week holding most of the points', () => {
  // Two items in one week of eight: all three warnings.
  const thin = propose([done(4, 1), done(4, 2), item()]);
  assert.equal(thin.capacity.finished_items, 2);
  assert.equal(thin.capacity.empty_weeks, 7);
  assert.equal(thin.warnings.length, 3);
  assert.match(thin.warnings[0]!, new RegExp(`holds 2 finished items, fewer than ${MIN_SAMPLES}`));
  assert.match(thin.warnings[1]!, /7 of the 8 weeks in the velocity window have no finished work/);
  assert.match(thin.warnings[2]!, /holds 8 of the 8 finished points, more than half/);
  // Exactly half of the weeks empty warns; one fewer does not.
  const weekly = (weeks: number[]) => weeks.map((w) => done(2, w * 7 + 1));
  assert.ok(propose(weekly([0, 1, 2, 3])).warnings.some((w) => /4 of the 8 weeks/.test(w)));
  assert.deepEqual(propose(weekly([0, 1, 2, 3, 4])).warnings, []);
  // One week with exactly half of the points does not warn; more than half does.
  assert.deepEqual(propose([...weekly([1, 2, 3, 4]), done(8, 1)]).warnings, []);
  assert.ok(propose([...weekly([1, 2, 3, 4]), done(9, 1)]).warnings.some((w) => /more than half/.test(w)));
  // The window is a flag.
  assert.equal(propose(weekly([0, 1]), { velocityWeeks: 2 }).capacity.velocity_weeks, 2);
  assert.deepEqual(propose(weekly([0, 1, 1]), { velocityWeeks: 2 }).warnings.filter((w) => /have no finished work/.test(w)), []);
});

test('pi propose: the not-fitting list stops at the limit and counts the rest', () => {
  const blocked = Array.from({ length: NOT_FITTING_LIMIT + 3 }, () => item({ agent_mode: 'human-led' }));
  const p = propose([...steady(), ...blocked]);
  assert.equal(p.not_fitting.length, NOT_FITTING_LIMIT);
  assert.equal(p.not_fitting_omitted, 3);
  assert.match(describeProposal(p), /and 3 more/);
});

// ── Structure (what `validate` checks) ─────────────────────────────────────────────────────────

test('pi ids: one spelling per number, and the next id is one past the highest file name', () => {
  for (const ok of ['PI-01', 'PI-99', 'PI-100']) assert.match(ok, PI_ID);
  for (const bad of ['PI-1', 'PI-001', 'PI-0100', 'pi-01', 'PI-01 ', 'PI-']) assert.doesNotMatch(bad, PI_ID);
  assert.equal(nextPiId([]), 'PI-01');
  assert.equal(nextPiId(['PI-01.yaml', 'PI-07.yaml', 'README.md']), 'PI-08');
  assert.equal(nextPiId(['PI-99.yaml']), 'PI-100');
});

test('pi schema: status and decision block go together, for rejected as well as selected', () => {
  const base = propose([...steady(), item()]);
  const decision = { by: 'human', on: DATE, items: [base.items[0]!.id], note: '' };
  const issues = (raw: unknown) => {
    const r = Pi.safeParse(raw);
    return r.success ? [] : r.error.issues.map((i) => i.message);
  };
  assert.deepEqual(issues(base), []);
  assert.deepEqual(issues({ ...base, status: 'selected', decision }), []);
  assert.deepEqual(issues({ ...base, status: 'rejected', decision: { ...decision, items: [] } }), []);
  assert.match(issues({ ...base, status: 'selected' })[0]!, /status "selected" requires a decision block/);
  assert.match(issues({ ...base, status: 'rejected' })[0]!, /status "rejected" requires a decision block/);
  assert.match(issues({ ...base, decision })[0]!, /status "proposed" has no decision block/);
  assert.match(issues({ ...base, status: 'selected', decision: { ...decision, items: [] } })[0]!, /requires at least one decided item/);
  assert.match(issues({ ...base, status: 'rejected', decision })[0]!, /selects no item/);
  // Each of by, on, items and note is required, and nothing else is accepted.
  for (const key of ['by', 'on', 'items', 'note']) assert.ok(issues({ ...base, status: 'selected', decision: { ...decision, [key]: undefined } }).length, key);
  assert.ok(issues({ ...base, status: 'selected', decision: { ...decision, approved: true } }).length);
  assert.ok(issues({ ...base, extra: 1 }).length);
});

test('pi validate rules: filename, duplicate id, unknown items, and subsets of the proposal', () => {
  const a = item();
  const b = item();
  const base = propose([...steady(), a, b]);
  const known = [a.id, b.id];
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: base }], known), []);
  assert.deepEqual(checkPis([], known), []);
  assert.match(checkPis([{ file: 'PI-02.yaml', pi: base }], known)[0]!, /PI-02\.yaml: filename must be PI-01\.yaml/);
  assert.ok(checkPis([{ file: 'PI-01.yaml', pi: base }, { file: 'PI-01.yml', pi: base }], known).some((e) => /duplicate id PI-01/.test(e)));
  assert.match(checkPis([{ file: 'PI-01.yaml', pi: base }], [a.id])[0]!, new RegExp(`names ${b.id}, which is not in the matrix`));
  const decided = (items: string[]) => Pi.parse({ ...base, status: 'selected', decision: { by: 'human', on: DATE, items, note: '' } });
  assert.deepEqual(checkPis([{ file: 'PI-01.yaml', pi: decided([a.id]) }], known), []);
  const outside = item();
  assert.ok(checkPis([{ file: 'PI-01.yaml', pi: decided([outside.id]) }], [...known, outside.id]).some((e) => e.includes(`decision names ${outside.id}, which is not in items`)));
  const stray = Pi.parse({ ...base, objectives: [{ ...base.objectives[0]!, items: [outside.id] }] });
  assert.ok(checkPis([{ file: 'PI-01.yaml', pi: stray }], [...known, outside.id]).some((e) => e.includes(`names ${outside.id}, which is not in items`)));
});

// ── The decision ───────────────────────────────────────────────────────────────────────────────

test('pi select (pure): records the decision, flips only chosen scored items, and refuses the rest', () => {
  const committed = item({ status: 'selected', effort: 1 });
  const a = item({ effort: 1, value: 9 });
  const b = item({ effort: 1, value: 8 });
  const opps = [...steady(), committed, a, b];
  const text = renderProposal(propose(opps));
  const who = { by: 'human', on: '2027-03-02' };

  const all = planSelection(text, opps, who);
  assert.ok(all.ok);
  assert.deepEqual(all.chosen, [committed.id, a.id, b.id]);
  assert.deepEqual(all.flip, [a.id, b.id], 'a committed item is already selected: nothing to flip');
  const decided = Pi.parse(YAML.parse(all.piText));
  assert.equal(decided.status, 'selected');
  assert.deepEqual(decided.decision, { by: 'human', on: '2027-03-02', items: [committed.id, a.id, b.id], note: '' });
  // The header and every other line are as written: one line changed, the block appended.
  assert.equal(all.piText.replace('status: selected', 'status: proposed').slice(0, text.length), text);

  const some = planSelection(text, opps, { ...who, drop: [b.id], note: 'beta\nfirst\u0007 \u202e' });
  assert.ok(some.ok);
  assert.deepEqual(some.flip, [a.id]);
  assert.equal(Pi.parse(YAML.parse(some.piText)).decision!.note, 'beta first');
  const only = planSelection(text, opps, { ...who, only: [b.id] });
  assert.ok(only.ok && only.chosen.length === 1 && only.chosen[0] === b.id);

  const problems = (r: ReturnType<typeof planSelection>) => (r.ok ? [] : r.problems);
  const stranger = item();
  assert.match(problems(planSelection(text, [...opps, stranger], { ...who, only: [stranger.id] }))[0]!, /is not in PI-01's items/);
  assert.match(problems(planSelection(text, opps, { ...who, drop: ['OPP-9999'] }))[0]!, /OPP-9999 is not in PI-01's items/);
  assert.match(problems(planSelection(text, opps, { ...who, drop: [committed.id, a.id, b.id] }))[0]!, /nothing is left to select/);
  const now = (over: Record<string, unknown>) => opps.map((o) => (o.id === a.id ? Opportunity.parse({ ...o, ...over }) : o));
  assert.match(problems(planSelection(text, now({ status: 'selected' }), who))[0]!, /is selected, not scored/);
  assert.match(problems(planSelection(text, now({ status: 'done', actuals: { effort: 1, completed_at: DATE } }), who))[0]!, /is done, not scored/);
  assert.match(problems(planSelection(text, now({ acceptance: [] }), who))[0]!, /has no acceptance criteria/);
  assert.match(problems(planSelection(text, now({ agent_mode: 'human-led' }), who))[0]!, /is human-led/);
  assert.match(problems(planSelection(text, opps.filter((o) => o.id !== a.id), who))[0]!, /is not in the matrix/);
  // A decided PI is decided: neither select nor reject touches it again.
  assert.match(problems(planSelection(all.piText, opps, who))[0]!, /PI-01 is selected: only a proposed PI can be selected/);
  const again = planRejection(all.piText, who);
  assert.ok(!again.ok && /only a proposed PI can be rejected/.test(again.problems[0]!));
});

test('pi reject (pure): records by, on, no items and the note', () => {
  const text = renderProposal(propose([...steady(), item()]));
  const r = planRejection(text, { by: 'human', on: '2027-03-02', note: 'not this quarter' });
  assert.ok(r.ok);
  const pi = Pi.parse(YAML.parse(r.piText));
  assert.equal(pi.status, 'rejected');
  assert.deepEqual(pi.decision, { by: 'human', on: '2027-03-02', items: [], note: 'not this quarter' });
});

test('pi select: an item file changes in its status line and nowhere else', () => {
  const text = [
    '# a comment that stays',
    'id: OPP-0002',
    'title: An item with a long summary',
    'type: build',
    'pillar: golden-path',
    'status: scored # was a candidate',
    `summary: ${'word '.repeat(40).trim()}`,
    'source: [notes/x]',
    'scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 }',
    'rationale:',
    '  value: "status: scored is only text here"',
    'agent_mode: autonomous',
    'acceptance: [it works]',
    '',
  ].join('\n');
  const out = selectItemText(text);
  const [before, after] = [text.split('\n'), out.split('\n')];
  assert.equal(before.length, after.length);
  const changed = before.flatMap((l, i) => (l === after[i] ? [] : [i]));
  assert.deepEqual(changed, [5]);
  assert.equal(after[5], 'status: selected # was a candidate');
  assert.equal(selectItemText(text.replace(/\n/g, '\r\n')), out.replace(/\n/g, '\r\n'));
  assert.throws(() => selectItemText(text.replace('status: scored', 'status: candidate')), /no single top-level `status: scored` line/);
  assert.throws(() => selectItemText(text.replace('acceptance: [it works]', 'acceptance: []')), /would be invalid/);
});

test('pi notes: one line, no control or direction-changing characters, bounded', () => {
  assert.equal(oneLine('  a\r\nb\tc\u0000d\u2028e\u202ef\u200bg  '), 'a b c d e f g');
  assert.equal(oneLine('x'.repeat(NOTE_MAX + 50)).length, NOTE_MAX);
  assert.equal(oneLine('`npx lodestar pi select PI-01`'), '`npx lodestar pi select PI-01`');
});

test('multiLine: keeps line breaks, removes control, zero-width and direction-changing characters', () => {
  assert.equal(multiLine('a\r\nb\rc\nd'), 'a\nb\nc\nd', 'CRLF and a lone CR become one newline');
  assert.equal(multiLine('x\u001b[2Jy\u0007z\u007f\u009bw\u0085v'), 'x [2Jy z w v');
  assert.equal(multiLine('a\u2028b\u2029c\u202ed\u2066e\u200bf\ufeffg\th'), 'a b c d e f g h');
  assert.equal(multiLine('  lead kept  \n\u001b\n\nend\t'), '  lead kept\n\n\nend', 'trailing spaces go, blank lines stay');
  assert.equal(multiLine('x'.repeat(5000)).length, 5000, 'not bounded by default');
  assert.equal(multiLine('abcdef', 3), 'abc');
  assert.equal(oneLine('a\nb'), 'a b', 'oneLine is unchanged');
});

// ── The commands ───────────────────────────────────────────────────────────────────────────────

const yaml = (o: Opportunity) => YAML.stringify(o);
/** A clone with history (8 finished items), two ready scored items and one committed item. */
function repoWithMatrix(): { dir: string; origin: string; ids: { committed: string; a: string; b: string } } {
  const { origin, clones } = makeRemote(1);
  const dir = clones[0]!;
  const today = new Date().toISOString().slice(0, 10);
  const history = Array.from({ length: 8 }, (_, w) =>
    item({ status: 'done', effort: 5, actuals: { effort: 5, completed_at: new Date(Date.parse(`${today}T12:00:00Z`) - (w * 7 + 1) * 24 * 3600_000).toISOString() } }),
  );
  const committed = item({ status: 'selected', effort: 1 });
  const a = item({ effort: 1, value: 9 });
  const b = item({ effort: 2, value: 8 });
  // The seed's own OPP-0001 is selected too: finish it, so the fixture is only what is written here.
  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), yaml(Opportunity.parse({ ...YAML.parse(readFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), 'utf8')), status: 'rejected' })));
  for (const o of [...history, committed, a, b]) writeFileSync(join(dir, 'matrix', 'opportunities', `${o.id}.yaml`), yaml(o));
  writeFileSync(join(dir, 'lodestar.yaml'), 'autonomy:\n  level: full\n');
  git(dir, ['add', '.']);
  git(dir, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'matrix']);
  return { dir, origin, ids: { committed: committed.id, a: a.id, b: b.id } };
}
const changed = (dir: string) => git(dir, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean).map((l) => l.slice(3)).filter((f) => !f.startsWith('.lodestar/')).sort();
const busHead = (origin: string) => {
  const r = spawnSync('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', 'refs/heads/lodestar-bus'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};

test('pi propose (cli): writes exactly one new PI file and nothing else, at the highest automation level, and never overwrites', () => {
  const { dir, origin } = repoWithMatrix();
  assert.ok(!existsSync(join(dir, 'matrix', 'pis')), 'the fixture has no PI directory');
  // With no PI directory, validate passes and a dry run prints without writing.
  assert.equal(run(dir, ['validate']).code, 0);
  const dry = run(dir, ['pi', 'propose', '--weeks', '2', '--date', '2027-03-01', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.out, run(dir, ['pi', 'propose', '--weeks', '2', '--date', '2027-03-01', '--dry-run']).out, 'identical bytes');
  assert.match(dry.out, /^# PI-01: a PI proposal/);
  assert.deepEqual(changed(dir), []);

  const bus = busHead(origin);
  // No identity at all: a proposal needs no bus and nobody's role.
  const first = run(dir, ['pi', 'propose', '--weeks', '2']);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /estimated capacity: 10 points/);
  assert.match(first.out, /wrote matrix\/pis\/PI-01\.yaml, and nothing else/);
  assert.deepEqual(changed(dir), ['matrix/pis/PI-01.yaml']);
  assert.equal(busHead(origin), bus, 'the bus was not written');
  const one = readFileSync(join(dir, 'matrix', 'pis', 'PI-01.yaml'), 'utf8');
  assert.equal(Pi.parse(YAML.parse(one)).status, 'proposed');
  assert.equal(run(dir, ['validate']).code, 0);

  // A second proposal takes the next number; the first file is not touched.
  assert.equal(run(dir, ['pi', 'propose', '--weeks', '3']).code, 0);
  assert.deepEqual(changed(dir), ['matrix/pis/PI-01.yaml', 'matrix/pis/PI-02.yaml']);
  assert.equal(readFileSync(join(dir, 'matrix', 'pis', 'PI-01.yaml'), 'utf8'), one);

  // Usage errors write nothing.
  for (const args of [['pi', 'propose'], ['pi', 'propose', '--weeks', '0'], ['pi', 'propose', '--weeks', '2', '--date', '2027-02-30'], ['pi', 'propose', '--weeks', '2', '--velocity-weeks', 'x'], ['pi', 'show', 'PI-01'], ['pi']]) {
    assert.equal(run(dir, args).code, 1, args.join(' '));
  }
  assert.deepEqual(readdirSync(join(dir, 'matrix', 'pis')).sort(), ['PI-01.yaml', 'PI-02.yaml']);
});

test('pi validate (cli): a duplicate id, a misnamed file and an undecided "selected" fail', () => {
  const { dir } = repoWithMatrix();
  assert.equal(run(dir, ['pi', 'propose', '--weeks', '2']).code, 0);
  const file = join(dir, 'matrix', 'pis', 'PI-01.yaml');
  const text = readFileSync(file, 'utf8');
  writeFileSync(join(dir, 'matrix', 'pis', 'PI-02.yaml'), text);
  const dup = run(dir, ['validate']);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /PI-02\.yaml: filename must be PI-01\.yaml/);
  assert.match(dup.err, /duplicate id PI-01/);
  // A second proposal is refused while a PI file is invalid.
  assert.equal(run(dir, ['pi', 'propose', '--weeks', '2']).code, 0);
  writeFileSync(join(dir, 'matrix', 'pis', 'PI-02.yaml'), text.replace('id: PI-01', 'id: PI-02').replace('status: proposed', 'status: selected'));
  const undecided = run(dir, ['validate']);
  assert.equal(undecided.code, 1);
  assert.match(undecided.err, /PI-02\.yaml: decision: status "selected" requires a decision block/);
  assert.equal(run(dir, ['pi', 'propose', '--weeks', '2']).code, 1, 'no new proposal beside an invalid PI file');
});

test('pi select / reject (cli): only a registered human decides, and the bus must be readable', () => {
  const { dir, ids } = repoWithMatrix();
  assert.equal(run(dir, ['hello', '--role', 'builder', '--id', 'builder-aaaa']).code, 0);
  assert.equal(run(dir, ['hello', '--role', 'reviewer', '--id', 'reviewer-bbbb']).code, 0);
  assert.equal(run(dir, ['hello', '--role', 'human', '--id', 'human-cccc']).code, 0);
  assert.equal(run(dir, ['pi', 'propose', '--weeks', '2']).code, 0);
  const before = changed(dir);
  const piFile = join(dir, 'matrix', 'pis', 'PI-01.yaml');
  const proposed = readFileSync(piFile, 'utf8');
  const untouched = () => {
    assert.equal(readFileSync(piFile, 'utf8'), proposed);
    assert.deepEqual(changed(dir), before);
  };

  for (const sub of ['select', 'reject']) {
    for (const who of [as('builder-aaaa', 'builder'), as('reviewer-bbbb', 'reviewer'), as('builder-aaaa', 'human'), as('nobody-dddd', 'human')]) {
      const r = run(dir, ['pi', sub, 'PI-01'], who);
      assert.equal(r.code, 1, `${sub} as ${who.LODESTAR_AGENT}/${who.LODESTAR_ROLE}`);
      assert.match(r.err, new RegExp(`only a human can ${sub} a PI`));
      untouched();
    }
  }

  // Fail closed: when the bus cannot be read, even the registered human is refused.
  const url = git(dir, ['remote', 'get-url', 'origin']);
  git(dir, ['remote', 'set-url', 'origin', join(dir, 'no-such-remote.git')]);
  for (const sub of ['select', 'reject']) {
    const r = run(dir, ['pi', sub, 'PI-01'], as('human-cccc', 'human'));
    assert.equal(r.code, 1);
    assert.match(r.err, /the bus could not be read, so it cannot be checked that a human is deciding\. Nothing was written/);
    untouched();
  }
  git(dir, ['remote', 'set-url', 'origin', url]);

  // The human's refusals: an id outside the proposal, a PI that does not exist.
  const human = as('human-cccc', 'human');
  assert.match(run(dir, ['pi', 'select', 'PI-01', '--only', 'OPP-0001'], human).err, /OPP-0001 is not in PI-01's items/);
  assert.match(run(dir, ['pi', 'select', 'PI-09'], human).err, /PI-09\.yaml is not on this checkout/);
  assert.equal(run(dir, ['pi', 'select', 'pi-1'], human).code, 1);
  assert.equal(run(dir, ['pi', 'reject', 'PI-01', '--drop', ids.a], human).code, 1);
  untouched();

  // The human selects, dropping one item.
  const itemText = (id: string) => readFileSync(join(dir, 'matrix', 'opportunities', `${id}.yaml`), 'utf8');
  const [aBefore, bBefore, cBefore] = [itemText(ids.a), itemText(ids.b), itemText(ids.committed)];
  const config = readFileSync(join(dir, 'lodestar.yaml'), 'utf8');
  const ok = run(dir, ['pi', 'select', 'PI-01', '--drop', ids.b, '--date', '2027-03-02', '--note', 'alpha first\n$(echo no)'], human);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, new RegExp(`scored -> selected: ${ids.a} \\(the status line only\\)`));
  assert.doesNotMatch(ok.out, /echo no/, 'the note is not echoed back');
  const pi = Pi.parse(YAML.parse(readFileSync(piFile, 'utf8')));
  assert.equal(pi.status, 'selected');
  assert.deepEqual(pi.decision, { by: 'human-cccc', on: '2027-03-02', items: [ids.committed, ids.a], note: 'alpha first $(echo no)' });
  assert.equal(itemText(ids.a), aBefore.replace('status: scored', 'status: selected'));
  assert.equal(itemText(ids.b), bBefore, 'a dropped item is untouched');
  assert.equal(itemText(ids.committed), cBefore, 'a committed item is untouched');
  assert.equal(readFileSync(join(dir, 'lodestar.yaml'), 'utf8'), config);
  assert.deepEqual(changed(dir), [`matrix/opportunities/${ids.a}.yaml`, 'matrix/pis/PI-01.yaml']);
  assert.equal(run(dir, ['validate']).code, 0);
  // Decided once: a second decision is refused.
  assert.match(run(dir, ['pi', 'reject', 'PI-01'], human).err, /PI-01 is selected: only a proposed PI can be rejected/);

  // A rejection is a record: it touches no item.
  assert.equal(run(dir, ['pi', 'propose', '--weeks', '2']).code, 0);
  const tree = changed(dir);
  const rejected = run(dir, ['pi', 'reject', 'PI-02', '--note', 'not this quarter', '--date', '2027-03-03'], human);
  assert.equal(rejected.code, 0, rejected.err);
  const second = Pi.parse(YAML.parse(readFileSync(join(dir, 'matrix', 'pis', 'PI-02.yaml'), 'utf8')));
  assert.equal(second.status, 'rejected');
  assert.deepEqual(second.decision, { by: 'human-cccc', on: '2027-03-03', items: [], note: 'not this quarter' });
  assert.deepEqual(changed(dir), tree);
  assert.equal(itemText(ids.b), bBefore);
  assert.equal(run(dir, ['validate']).code, 0);
});

// ── Docs ───────────────────────────────────────────────────────────────────────────────────────

test('docs: the matrix README explains PI proposals: every command, status and reason, and what validate cannot prove', () => {
  const readme = read('matrix/README.md');
  const start = readme.indexOf('\n## PI proposals\n');
  assert.ok(start >= 0, 'the README has a PI proposals section');
  const end = readme.indexOf('\n## ', start + 1);
  const section = readme.slice(start, end < 0 ? undefined : end);
  for (const cmd of ['lodestar pi propose', 'lodestar pi select', 'lodestar pi reject', '--dry-run', '--drop', '--only', '--velocity-weeks']) assert.ok(section.includes(cmd), cmd);
  for (const status of PI_STATUSES) assert.ok(section.includes(`\`${status}\``), `status ${status}`);
  for (const reason of NOT_FITTING_REASONS) assert.ok(section.includes(`\`${reason}\``), `reason ${reason}`);
  for (const said of ['estimated capacity', 'never a promise', 'cannot prove who decided', 'The heading and its `exclude` are not applied', 'no bus, no network, no model', 'quotes the human\'s decision and where it was made']) assert.ok(section.includes(said), said);
  assert.doesNotMatch(section, /pi show/);
  // Decision 0029: chains, the `after` field, and the select refusal.
  for (const said of ['decision 0029', '`after: [ids]`', 'OPP-B after OPP-A', 'drop its dependent too', 'never the item itself']) assert.ok(section.includes(said), said);
  assert.doesNotMatch(section, /also when the blocker is itself proposed/);
});

test('docs: the review skill holds an agent PR that carries a PI decision to the Human decisions rule', () => {
  const row = read('.claude/skills/lodestar-review/SKILL.md').split('\n').filter((l) => l.startsWith('| H | **Human decisions** |'));
  assert.equal(row.length, 1);
  for (const said of ['PI decision block', '`selected`', 'blocking unless', "quotes the human's decision and where it was made", '`by` is that human', 'exactly that and no more']) assert.ok(row[0]!.includes(said), said);
});

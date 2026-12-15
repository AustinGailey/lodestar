import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Opportunity as Opp } from '../src/matrix/schema.ts';
import { buildVelocity, calibrate, calibrationLine, renderVelocity } from '../src/matrix/velocity.ts';

const NOW = Date.parse('2026-12-14T12:00:00Z');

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
let seq = 0;
const done = (estimate: 1 | 2 | 3 | 5 | 8 | 13 | 20, actual: number, at: string, over: Partial<Opp> = {}): Opp =>
  opp(`OPP-${String(++seq).padStart(4, '0')}`, { status: 'done', scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: estimate, toil_hours_per_week: 0 }, actuals: { effort: actual, completed_at: at }, ...over });

test('velocity: points per week come from actual effort, bucketed in 7-day windows ending now', () => {
  const v = buildVelocity(
    [
      done(3, 5, '2026-12-13'),
      done(2, 2, '2026-12-08T09:00:00Z'),
      done(5, 8, '2026-12-05'), // 9 days back: the week before
      done(3, 3, '2026-11-01'), // outside a 2-week window
      done(1, 1, '2026-12-20'), // in the future: no week
      done(1, 1, 'last tuesday'), // not a date: no week
      opp('OPP-0900'), // open: ignored
    ],
    NOW,
    { weeks: 2 },
  );
  assert.equal(v.today, '2026-12-14');
  assert.deepEqual(v.buckets, [
    { from: '2026-12-01', items: 1, points: 8 },
    { from: '2026-12-08', items: 2, points: 7 },
  ]);
  assert.deepEqual([v.points, v.items, v.pointsPerWeek], [15, 3, 7.5]);
  assert.equal(v.error?.n, 6, 'estimate error counts every finished item, whenever it finished');
});

test('velocity: estimate error overall, by type and by pillar', () => {
  const v = buildVelocity(
    [
      done(2, 3, '2026-12-13'),
      done(2, 3, '2026-12-13'),
      done(8, 4, '2026-12-13', { pillar: 'governance' }),
      done(3, 3, '2026-12-13', { type: 'skill', pillar: 'governance' }),
      // Done before scoring existed: no estimate to compare, but its points still count.
      { ...done(1, 5, '2026-12-13'), scores: undefined },
    ],
    NOW,
  );
  assert.deepEqual(v.error, { n: 4, estimated: 15, actual: 13, factor: 0.87, biasPct: -13, meanAbsErrorPct: 38 });
  assert.deepEqual(v.byType.build, { n: 3, estimated: 12, actual: 10, factor: 0.83, biasPct: -17, meanAbsErrorPct: 50 });
  assert.deepEqual(Object.keys(v.byType), ['build', 'skill']);
  assert.deepEqual(v.byPillar['risks-opportunities'], { n: 2, estimated: 4, actual: 6, factor: 1.5, biasPct: 50, meanAbsErrorPct: 50 });
  assert.equal(v.byPillar.governance?.factor, 0.64);
  assert.equal(v.points, 18);
});

test('velocity: an empty matrix reports zeros and no error', () => {
  const v = buildVelocity([opp('OPP-0001')], NOW, { weeks: 1 });
  assert.deepEqual([v.points, v.pointsPerWeek, v.error, v.byType], [0, 0, null, {}]);
  assert.match(renderVelocity(v), /0 points\/week \(0 points, 0 items\)/);
  assert.match(renderVelocity(v), /No finished item has both an estimate and actuals yet/);
  assert.deepEqual(calibrate(v, 5, { type: 'build' }), { effort: 5, factor: 1, basis: 'none', samples: 0, calibrated: 5, suggested: 5 });
  assert.match(calibrationLine(calibrate(v, 5)), /too little history/);
});

test('calibrate: type first, then pillar, then everything, each only with enough samples', () => {
  const over = (n: number, o: Partial<Opp>) => Array.from({ length: n }, () => done(2, 3, '2026-12-13', o));
  const v = buildVelocity(
    [
      ...over(3, { type: 'build', pillar: 'governance' }), // x1.5
      done(5, 5, '2026-12-13', { type: 'skill', pillar: 'golden-path' }),
      done(5, 5, '2026-12-13', { type: 'skill', pillar: 'golden-path' }),
      done(8, 20, '2026-12-13', { type: 'automation', pillar: 'governance' }),
    ],
    NOW,
  );
  const build = calibrate(v, 5, { type: 'build', pillar: 'golden-path' });
  assert.deepEqual(build, { effort: 5, factor: 1.5, basis: 'type:build', samples: 3, calibrated: 7.5, suggested: 8 });
  assert.equal(calibrationLine(build), 'estimate 5 -> 7.5 (x1.5 from type:build, 3 items): use 8');
  // Two skill items are too few; governance has four.
  const viaPillar = calibrate(v, 2, { type: 'automation', pillar: 'governance' });
  assert.deepEqual([viaPillar.basis, viaPillar.samples, viaPillar.factor], ['pillar:governance', 4, 2.07]);
  const viaAll = calibrate(v, 3, { type: 'skill', pillar: 'golden-path' });
  assert.deepEqual([viaAll.basis, viaAll.samples, viaAll.factor, viaAll.suggested], ['all', 6, 1.63, 5]);
  assert.equal(calibrate(v, 3).basis, 'all');
});

test('calibrate: the suggestion stays on the effort scale, ties going up', () => {
  const v = buildVelocity(Array.from({ length: 3 }, () => done(2, 2, '2026-12-13')), NOW);
  assert.deepEqual([1, 4, 6.5, 10.5, 16.5, 40, 0.2].map((e) => calibrate(v, e).suggested), [1, 5, 8, 13, 20, 20, 1]);
});

test('velocity: the terminal view lists weeks and every group', () => {
  const text = renderVelocity(buildVelocity([done(2, 3, '2026-12-13'), done(3, 3, '2026-12-13', { type: 'skill' })], NOW, { weeks: 1 }));
  assert.match(text, /^VELOCITY \(last 1 week, to 2026-12-14\)\n {2}6 points\/week \(6 points, 2 items\)/);
  assert.match(text, /all +2 +5 +6 +x1\.2 +\+20% +25%/);
  assert.match(text, /type:build +1 +2 +3 +x1\.5 +\+50% +50%/);
  assert.match(text, /pillar:risks-opportunities +2 /);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import { Opportunity, type Opportunity as Opp } from '../src/matrix/schema.ts';
import { daysUntil, describeDays, dueItems, dueState, milestoneCountdowns, undatedHumanLed } from '../src/matrix/due.ts';
import { buildCountdown, checkCountdown, milestoneLine, renderCountdown } from '../src/matrix/countdown.ts';
import { loadMilestones, parseMilestones } from '../src/matrix/milestones.ts';
import { OPP_YAML } from './helpers.ts';

const NOW = Date.parse('2026-12-14T12:00:00Z');

const opp = (id: string, over: Partial<Opp> = {}): Opp => ({
  id,
  title: `Item ${id}`,
  type: 'build',
  pillar: 'risks-opportunities',
  status: 'selected',
  summary: 's',
  source: ['test'],
  scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3, toil_hours_per_week: 0 },
  depends_on: [],
  agent_mode: 'autonomous',
  acceptance: ['works'],
  ...over,
});
const done = { status: 'done' as const, actuals: { effort: 1, completed_at: '2026-12-01' } };

test('due: days are whole UTC days; due today is 0 and not overdue, yesterday is -1 and overdue', () => {
  const at = (iso: string) => Date.parse(iso);
  assert.equal(daysUntil('2026-12-14', at('2026-12-14T00:00:00Z')), 0);
  assert.equal(daysUntil('2026-12-14', at('2026-12-14T23:59:59.999Z')), 0, 'on time through the end of its day');
  assert.equal(daysUntil('2026-12-14', at('2026-12-15T00:00:00Z')), -1, 'overdue the moment the day ends');
  assert.equal(daysUntil('2026-12-15', at('2026-12-14T23:59:59.999Z')), 1);
  assert.equal(daysUntil('2027-01-04', NOW), 21, 'across a month and a year end');
  assert.equal(daysUntil('2026-12-13', NOW), -1);
  assert.equal(dueState(0), 'due-soon');
  assert.equal(dueState(-1), 'overdue');
  assert.deepEqual([describeDays(0), describeDays(1), describeDays(5), describeDays(-1), describeDays(-3)], ['today', 'in 1 day', 'in 5 days', '1 day overdue', '3 days overdue']);
});

test('due: states follow the soon window; done and rejected items are never listed', () => {
  const opps = [
    opp('OPP-0001', { due: '2026-12-20' }),
    opp('OPP-0002', { due: '2026-12-17', owner: 'counsel', agent_mode: 'human-led', milestone: 'launch' }),
    opp('OPP-0003', { due: '2026-12-12' }),
    opp('OPP-0004', { due: '2026-12-14' }),
    opp('OPP-0005', { due: '2026-12-01', ...done }),
    opp('OPP-0006', { due: '2026-12-01', status: 'rejected' }),
    opp('OPP-0007'),
    opp('OPP-0008', { due: '2026-12-18', status: 'scored' }),
  ];
  const items = dueItems(opps, NOW);
  assert.deepEqual(items.map((i) => [i.id, i.daysLeft, i.state]), [
    ['OPP-0003', -2, 'overdue'],
    ['OPP-0004', 0, 'due-soon'],
    ['OPP-0002', 3, 'due-soon'],
    ['OPP-0008', 4, 'on-track'],
    ['OPP-0001', 6, 'on-track'],
  ]);
  assert.deepEqual(items[2], { id: 'OPP-0002', title: 'Item OPP-0002', owner: 'counsel', due: '2026-12-17', daysLeft: 3, state: 'due-soon', humanLed: true, milestone: 'launch' });
  assert.equal(items[0]!.owner, null);
  assert.deepEqual(dueItems(opps, NOW, { soonDays: 7 }).filter((i) => i.state === 'on-track'), []);
  assert.deepEqual(dueItems(opps, NOW, { soonDays: 0 }).filter((i) => i.state === 'due-soon').map((i) => i.id), ['OPP-0004']);
});

test('due: undated human-led lists only selected human-led items with no date', () => {
  const opps = [
    opp('OPP-0001', { agent_mode: 'human-led' }),
    opp('OPP-0002', { agent_mode: 'human-led', due: '2026-12-20' }),
    opp('OPP-0003', { agent_mode: 'human-led', status: 'scored' }),
    opp('OPP-0004', { agent_mode: 'human-led', ...done }),
    opp('OPP-0005'),
  ];
  assert.deepEqual(undatedHumanLed(opps).map((o) => o.id), ['OPP-0001']);
});

test('due: milestone countdowns count open and done, and flag late and undated items', () => {
  const opps = [
    opp('OPP-0001', { milestone: 'launch', due: '2026-12-20' }),
    opp('OPP-0002', { milestone: 'launch', due: '2027-01-05', owner: 'counsel' }),
    opp('OPP-0003', { milestone: 'launch', due: '2027-01-04' }),
    opp('OPP-0004', { milestone: 'launch' }),
    opp('OPP-0005', { milestone: 'launch', due: '2027-02-01', ...done }),
    opp('OPP-0006', { milestone: 'launch', status: 'rejected' }),
    opp('OPP-0007', { milestone: 'beta', due: '2026-12-10' }),
    opp('OPP-0008', { due: '2027-03-01' }),
  ];
  const [beta, launch, ...rest] = milestoneCountdowns(opps, { launch: '2027-01-04', beta: '2026-12-16', empty: '2027-06-01' }, NOW);
  assert.deepEqual(rest.map((m) => [m.name, m.open, m.done, m.items.length]), [['empty', 0, 0, 0]]);
  assert.deepEqual([beta!.name, beta!.daysLeft, beta!.open, beta!.late], ['beta', 2, 1, []], 'soonest first; overdue is not the same as late');
  assert.equal(launch!.daysLeft, 21);
  assert.deepEqual([launch!.open, launch!.done], [4, 1], 'rejected items count as neither');
  assert.deepEqual(launch!.items.map((i) => i.id), ['OPP-0001', 'OPP-0003', 'OPP-0002']);
  assert.deepEqual(launch!.late, ['OPP-0002'], 'due on the milestone day still fits; a done item is never late');
  assert.deepEqual(launch!.undated, ['OPP-0004']);
  assert.equal(milestoneLine(launch!), 'launch: 2027-01-04, in 21 days; 4 open, 1 done; OPP-0002 due after the milestone; OPP-0004 has no date');
  assert.equal(milestoneLine(rest[0]!), 'empty: 2027-06-01, in 169 days; 0 open, 0 done');
});

test('schema: due and owner are optional; due must be a real YYYY-MM-DD day', () => {
  const base = opp('OPP-0001');
  const ok = (over: Record<string, unknown>) => Opportunity.safeParse({ ...base, ...over }).success;
  assert.ok(ok({}), 'old files without the fields still validate');
  assert.ok(ok({ due: '2027-01-04', owner: 'counsel' }));
  assert.ok(ok({ due: '2028-02-29' }), 'leap day');
  assert.ok(!ok({ due: '2027-02-30' }), 'not a real date');
  assert.ok(!ok({ due: '2027-13-01' }));
  assert.ok(!ok({ due: '2027-1-4' }));
  assert.ok(!ok({ due: '04/01/2027' }));
  assert.ok(!ok({ due: '2027-01-04T00:00:00Z' }));
  assert.ok(!ok({ owner: '' }));
  assert.ok(Opportunity.safeParse({ ...base, ...done, due: '2026-11-30' }).success, 'a done item keeps its date');
});

test('milestones: a map of name to real day; anything else is an error', () => {
  assert.deepEqual(parseMilestones(undefined), { milestones: {}, errors: [] });
  assert.deepEqual(parseMilestones({ launch: '2027-01-04', beta: new Date('2026-12-16T00:00:00Z') }), { milestones: { launch: '2027-01-04', beta: '2026-12-16' }, errors: [] });
  assert.match(parseMilestones(['2027-01-04']).errors[0]!, /milestones must be a map of name to date/);
  assert.match(parseMilestones('2027-01-04').errors[0]!, /must be a map/);
  const mixed = parseMilestones({ launch: '2027-01-04', bad: '2027-02-30', worse: 'soon', none: null, num: 20270104 });
  assert.deepEqual(mixed.milestones, { launch: '2027-01-04' }, 'good entries survive');
  assert.deepEqual(mixed.errors, [
    'lodestar.yaml: milestones.bad: "2027-02-30" is not a real calendar date',
    'lodestar.yaml: milestones.worse: "soon" must be a date like 2027-01-04',
    'lodestar.yaml: milestones.none: must be a date like 2027-01-04',
    'lodestar.yaml: milestones.num: must be a date like 2027-01-04',
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'lodestar-milestones-'));
  assert.deepEqual(loadMilestones(dir), { milestones: {}, errors: [] }, 'no lodestar.yaml');
  writeFileSync(join(dir, 'lodestar.yaml'), 'autonomy:\n  level: guided\n');
  assert.deepEqual(loadMilestones(dir), { milestones: {}, errors: [] }, 'no milestones key');
  writeFileSync(join(dir, 'lodestar.yaml'), "milestones:\n  launch: '2027-01-04'\n  beta: 2026-12-16\n");
  assert.deepEqual(loadMilestones(dir), { milestones: { launch: '2027-01-04', beta: '2026-12-16' }, errors: [] }, 'quoted or not');
  writeFileSync(join(dir, 'lodestar.yaml'), 'milestones: [launch]\n');
  assert.equal(loadMilestones(dir).errors.length, 1);
});

test('countdown: --check fails on overdue items and on items due after their milestone, and says why', () => {
  const fine = buildCountdown([opp('OPP-0001', { due: '2026-12-14', milestone: 'launch' }), opp('OPP-0002', { agent_mode: 'human-led' })], { launch: '2027-01-04' }, NOW);
  assert.deepEqual(checkCountdown(fine), [], 'due today and undated items do not fail the check');
  assert.deepEqual(fine.undated, [{ id: 'OPP-0002', title: 'Item OPP-0002', owner: null }]);
  assert.equal(fine.today, '2026-12-14');

  const slipped = buildCountdown(
    [opp('OPP-0001', { due: '2026-12-12', owner: 'counsel' }), opp('OPP-0002', { due: '2027-01-08', milestone: 'launch' }), opp('OPP-0003', { due: '2026-12-01', ...done })],
    { launch: '2027-01-04' },
    NOW,
  );
  assert.deepEqual(checkCountdown(slipped), ['OPP-0001 is 2 days overdue (due 2026-12-12, owner counsel)', 'OPP-0002 is due 2027-01-08, after launch (2027-01-04)']);
});

test('countdown: --check fails a milestone whose day has passed while it has open undated items', () => {
  const passed = { launch: '2026-12-10', beta: '2026-12-14', later: '2027-01-04' };
  const missed = buildCountdown(
    [
      opp('OPP-0001', { milestone: 'launch' }),
      opp('OPP-0002', { milestone: 'launch', agent_mode: 'human-led', status: 'selected' }),
      opp('OPP-0003', { milestone: 'launch', ...done }),
      opp('OPP-0004', { milestone: 'launch', status: 'rejected' }),
      opp('OPP-0005', { milestone: 'beta' }),
      opp('OPP-0006', { milestone: 'later' }),
      opp('OPP-0007'),
    ],
    passed,
    NOW,
  );
  assert.deepEqual(
    checkCountdown(missed),
    ['launch (2026-12-10) is 4 days overdue with OPP-0001, OPP-0002 still open and undated'],
    'one line per passed milestone; a milestone due today, a future one and an item with no milestone do not fail',
  );
  assert.match(renderCountdown(missed), /launch: 2026-12-10, 4 days overdue; 2 open, 1 done; OPP-0001, OPP-0002 have no date/);

  const closed = buildCountdown([opp('OPP-0001', { milestone: 'launch', ...done }), opp('OPP-0002', { milestone: 'launch', status: 'rejected' })], passed, NOW);
  assert.deepEqual(checkCountdown(closed), [], 'a passed milestone with nothing open is fine');
  assert.deepEqual(checkCountdown(buildCountdown([], passed, NOW)), [], 'and so is one with no items');

  // Dated open items in a passed milestone already fail on their own date, once each.
  const dated = buildCountdown(
    [opp('OPP-0001', { milestone: 'launch', due: '2026-12-09' }), opp('OPP-0002', { milestone: 'launch', due: '2026-12-20' }), opp('OPP-0003', { milestone: 'launch' })],
    passed,
    NOW,
  );
  assert.deepEqual(checkCountdown(dated), [
    'OPP-0001 is 5 days overdue (due 2026-12-09)',
    'OPP-0002 is due 2026-12-20, after launch (2026-12-10)',
    'launch (2026-12-10) is 4 days overdue with OPP-0003 still open and undated',
  ]);
});

test('countdown: renders milestones, the table soonest first and the undated list; empty sections are left out', () => {
  assert.equal(renderCountdown(buildCountdown([opp('OPP-0001')], {}, NOW)), 'No open item has a due date.\n');
  const text = renderCountdown(
    buildCountdown(
      [
        opp('OPP-0001', { due: '2026-12-22', owner: 'counsel', agent_mode: 'human-led', milestone: 'launch', title: 'Sign the terms' }),
        opp('OPP-0002', { due: '2026-12-12', title: 'Fix checkout' }),
        opp('OPP-0003', { agent_mode: 'human-led', owner: 'ops', title: 'Book the venue' }),
      ],
      { launch: '2027-01-04' },
      NOW,
      { soonDays: 1 },
    ),
  );
  assert.equal(
    text,
    [
      'MILESTONES',
      '  launch: 2027-01-04, in 21 days; 1 open, 0 done',
      '',
      'DUE (today is 2026-12-14; due soon = within 1 day)',
      'ID        DUE         LEFT            STATE     OWNER    TITLE',
      'OPP-0002  2026-12-12  2 days overdue  overdue   -        Fix checkout',
      'OPP-0001  2026-12-22  in 8 days       on-track  counsel  Sign the terms [human-led]',
      '',
      'No date yet (human-led, selected)',
      '  OPP-0003  Book the venue (owner ops)',
      '',
    ].join('\n'),
  );
});

test('`lodestar validate` rejects a bad milestones block; `lodestar due --check` exits 1 on a slip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-due-'));
  git(dir, ['init', '--quiet']);
  mkdirSync(join(dir, 'matrix', 'opportunities'), { recursive: true });
  const cli = fileURLToPath(new URL('../bin/lodestar.mjs', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML + "due: '2020-01-01'\nowner: ops\nmilestone: launch\n");

  writeFileSync(join(dir, 'lodestar.yaml'), "milestones:\n  launch: '2027-02-30'\n");
  const bad = run('validate');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /milestones\.launch: "2027-02-30" is not a real calendar date/);
  assert.equal(run('due').status, 1, 'the countdown refuses a bad block too');

  writeFileSync(join(dir, 'lodestar.yaml'), "milestones:\n  launch: '2099-01-04'\n");
  assert.equal(run('validate').status, 0);
  const plain = run('due');
  assert.equal(plain.status, 0, 'without --check it only reports');
  assert.match(plain.stdout, /launch: 2099-01-04, in \d+ days; 1 open, 0 done/);
  assert.match(plain.stdout, /OPP-0001 +2020-01-01 +\d+ days overdue +overdue +ops +Example opportunity/);
  const check = run('due', '--check');
  assert.equal(check.status, 1);
  assert.match(check.stderr, /OPP-0001 is \d+ days overdue \(due 2020-01-01, owner ops\)/);
  const valued = run('due', '--check=1');
  assert.equal(valued.status, 1, 'a valued --check must not skip the check silently');
  assert.match(valued.stderr, /takes no value/);
  assert.equal(run('due', '--soon', '').status, 1, 'an empty --soon is not zero');
  const json = JSON.parse(run('due', '--json', '--soon', '10').stdout);
  assert.equal(json.soonDays, 10);
  assert.equal(json.items[0].state, 'overdue');
  assert.equal(json.milestones[0].name, 'launch');

  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML + "due: '2098-01-01'\n");
  assert.equal(run('due', '--check').status, 0);

  writeFileSync(join(dir, 'lodestar.yaml'), "milestones:\n  launch: '2020-01-04'\n");
  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML + 'milestone: launch\n');
  assert.equal(run('due').status, 0, 'a passed milestone only fails with --check');
  const missed = run('due', '--check');
  assert.equal(missed.status, 1, 'a passed milestone with an open undated item is a date problem');
  assert.match(missed.stderr, /1 date problem\(s\):\n  launch \(2020-01-04\) is \d+ days overdue with OPP-0001 still open and undated/);
});

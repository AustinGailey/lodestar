import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Claim } from '../src/bus/claims.ts';
import { renderGraph } from '../src/matrix/graph.ts';
import type { Opportunity as Opp } from '../src/matrix/schema.ts';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();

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
const done = (id: string, over: Partial<Opp> = {}) => opp(id, { status: 'done', actuals: { effort: 1, completed_at: '2026-12-01' }, ...over });
const claim = (id: string, agent: string, beatHoursAgo = 1): Claim => ({ opp: id, agent, branch: `opp/${id}-x`, claimedAt: hoursAgo(beatHoursAgo), heartbeatAt: hoursAgo(beatHoursAgo) });
const lines = (text: string) => text.trimEnd().split('\n').map((l) => l.trim());

test('graph: a Mermaid flowchart of open items, with the finished items they depend on', () => {
  const items = [done('OPP-0001'), done('OPP-0002'), opp('OPP-0003', { depends_on: ['OPP-0001'] }), opp('OPP-0004', { status: 'rejected' }), opp('OPP-0005', { status: 'candidate', scores: undefined })];
  const out = lines(renderGraph(items, [], { now: NOW }));
  assert.equal(out[0], 'flowchart LR');
  assert.ok(out.includes('OPP_0003["OPP-0003 Item OPP-0003<br/>scored · WSJF 5.00"]'));
  assert.ok(out.includes('OPP_0005["OPP-0005 Item OPP-0005<br/>candidate"]'), 'an unscored item has no WSJF');
  assert.ok(out.some((l) => l.startsWith('OPP_0001[')), 'a finished dependency of an open item is drawn');
  assert.ok(!out.some((l) => l.startsWith('OPP_0002') || l.startsWith('OPP_0004')), 'other closed items are left out');
  assert.ok(out.includes('OPP_0001 --> OPP_0003'), 'a met dependency is a plain arrow');
  assert.ok(!out.some((l) => l.startsWith('linkStyle')));

  const everything = lines(renderGraph(items, [], { now: NOW, includeClosed: true }));
  assert.ok(everything.some((l) => l.startsWith('OPP_0002[')) && everything.some((l) => l.startsWith('OPP_0004[')), '--all draws closed items too');
});

test('graph: blocking edges are thick, labelled and red; met ones are plain', () => {
  const items = [done('OPP-0001'), opp('OPP-0002'), opp('OPP-0003', { depends_on: ['OPP-0001', 'OPP-0002'] }), opp('OPP-0004', { depends_on: ['OPP-0003'] })];
  const out = lines(renderGraph(items, [], { now: NOW }));
  const edges = out.filter((l) => /^OPP_\d{4} (-->|==>)/.test(l));
  assert.deepEqual(edges, ['OPP_0001 --> OPP_0003', 'OPP_0002 ==>|blocks| OPP_0003', 'OPP_0003 ==>|blocks| OPP_0004']);
  assert.ok(out.includes('linkStyle 1,2 stroke:#c92a2a,stroke-width:3px'), 'linkStyle indexes follow edge order');
  assert.ok(out.some((l) => l.startsWith('OPP_0003["') && l.includes('scored, blocked')), 'a blocked node says so');
  assert.ok(out.some((l) => l.startsWith('OPP_0002["') && !l.includes('blocked')));
});

test('graph: claimed nodes get their own shape, border and holder; stale claims are dashed', () => {
  const items = [opp('OPP-0001'), opp('OPP-0002'), opp('OPP-0003'), done('OPP-0004')];
  const out = lines(renderGraph(items, [claim('OPP-0001', 'builder-a1'), claim('OPP-0002', 'builder-b2', 30), claim('OPP-0004', 'builder-c3')], { now: NOW, includeClosed: true }));
  assert.ok(out.includes('OPP_0001(["OPP-0001 Item OPP-0001<br/>scored · WSJF 5.00<br/>claimed: builder-a1"])'));
  assert.ok(out.includes('OPP_0002(["OPP-0002 Item OPP-0002<br/>scored · WSJF 5.00<br/>claimed: builder-b2 (stale)"])'));
  assert.ok(out.some((l) => l.startsWith('OPP_0003["')), 'an unclaimed node keeps the plain box');
  assert.ok(out.some((l) => l.startsWith('OPP_0004["')), 'a leftover claim on a finished item is ignored');
  assert.ok(out.includes('class OPP_0001 claimed') && out.includes('class OPP_0002 staleClaim'));
  assert.ok(out.some((l) => l.startsWith('classDef claimed ') && l.includes('stroke-width:4px')));
  // The claim border must be declared after the status border so it wins.
  assert.ok(out.findIndex((l) => l.startsWith('classDef claimed')) > out.findIndex((l) => l.startsWith('classDef scored')));
});

test('graph: nodes are filled by pillar and bordered by status', () => {
  const items = [opp('OPP-0001', { pillar: 'golden-path', status: 'selected' }), opp('OPP-0002', { pillar: 'golden-path' }), opp('OPP-0003', { pillar: 'governance', status: 'candidate' })];
  const out = lines(renderGraph(items, [], { now: NOW }));
  assert.ok(out.includes('class OPP_0001,OPP_0002 golden-path') && out.includes('class OPP_0003 governance'));
  assert.ok(out.some((l) => l.startsWith('classDef golden-path fill:')));
  assert.ok(!out.some((l) => l.startsWith('classDef security-stability')), 'only pillars in use are declared');
  assert.ok(out.includes('class OPP_0001 selected') && out.includes('class OPP_0002 scored') && out.includes('class OPP_0003 candidate'));
});

test('graph: titles cannot break out of the label, and an empty matrix still renders', () => {
  const out = renderGraph([opp('OPP-0001', { title: 'Say "hi" to `graph`\n<b>now</b> [x]' })], [], { now: NOW });
  assert.ok(out.includes(`OPP_0001["OPP-0001 Say 'hi' to 'graph' #lt;b#gt;now#lt;/b#gt; [x]<br/>`));
  assert.equal(renderGraph([], [], { now: NOW }), 'flowchart LR\n  empty["No open opportunities"]\n');
});

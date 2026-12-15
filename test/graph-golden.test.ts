/**
 * The whole `lodestar graph` output, byte for byte, for a matrix that touches every branch of
 * `renderGraph`. The goldens in test/fixtures/graph-golden.json were written from the code as it
 * stood before `buildGraph()` was extracted from it; a refactor of graph.ts must leave them as they are.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

/** Open, closed dependency, blocked, claimed, stale, hostile title, every pillar and status. */
const ITEMS: Opp[] = [
  done('OPP-0001', { pillar: 'existing-systems' }),
  done('OPP-0002', { pillar: 'governance' }),
  opp('OPP-0003', { depends_on: ['OPP-0001'], pillar: 'golden-path', status: 'selected' }),
  opp('OPP-0004', { depends_on: ['OPP-0001', 'OPP-0003'], pillar: 'security-stability' }),
  opp('OPP-0005', { depends_on: ['OPP-0004'], status: 'candidate', scores: undefined, pillar: 'agility-accessibility' }),
  opp('OPP-0006', { status: 'rejected', depends_on: ['OPP-0002'] }),
  opp('OPP-0007', { title: 'Say "hi" to `graph`\n<b>now</b> [x] & </script>', scores: { value: 9, time_criticality: 4, risk_reduction: 2, feasibility: 7, effort: 8, toil_hours_per_week: 6 } }),
  opp('OPP-0008', { depends_on: ['OPP-0007', 'OPP-0099', 'other/OPP-0001'] }),
  opp('OPP-0009'),
  done('OPP-0010'),
];
const CLAIMS: Claim[] = [claim('OPP-0003', 'builder-a1'), claim('OPP-0004', 'builder-b2', 30), claim('OPP-0007', 'x"y`z<w>'), claim('OPP-0010', 'builder-c3'), claim('OPP-0404', 'builder-d4')];

const CASES: Record<string, () => string> = {
  open: () => renderGraph(ITEMS, CLAIMS, { now: NOW }),
  includeClosed: () => renderGraph(ITEMS, CLAIMS, { now: NOW, includeClosed: true }),
  noClaims: () => renderGraph(ITEMS, [], { now: NOW }),
  empty: () => renderGraph([], [], { now: NOW }),
  allClosed: () => renderGraph([done('OPP-0001'), opp('OPP-0002', { status: 'rejected' })], [], { now: NOW }),
};

const GOLDEN_FILE = fileURLToPath(new URL('./fixtures/graph-golden.json', import.meta.url));

test('graph: the full output is byte-identical to the golden for every case', () => {
  const golden = JSON.parse(readFileSync(GOLDEN_FILE, 'utf8')) as Record<string, string>;
  assert.deepEqual(Object.keys(golden).sort(), Object.keys(CASES).sort());
  for (const [name, run] of Object.entries(CASES)) assert.equal(run(), golden[name], `case "${name}"`);
});

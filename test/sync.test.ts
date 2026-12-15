import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Opportunity } from '../src/matrix/schema.ts';
import { applySync, desired, duplicates, keyOf, planSync, type Action, type Desired, type Tracked, type Tracker } from '../src/sync/tracker.ts';

const opp = (over: Record<string, unknown>) =>
  Opportunity.parse({
    id: 'OPP-0001',
    title: 'Thing',
    type: 'build',
    pillar: 'governance',
    status: 'scored',
    summary: 'A  multi-line\n  summary.',
    source: ['t'],
    scores: { value: 8, time_criticality: 6, risk_reduction: 4, feasibility: 9, effort: 3 },
    agent_mode: 'autonomous',
    ...over,
  });
const url = (id: string) => `https://example.invalid/${id}.yaml`;
const asTracked = (d: Desired, ref: string, extra: Partial<Tracked> = {}): Tracked => ({ key: d.key, ref, title: d.title, body: d.body, labels: d.labels, open: true, ...extra });

test('desired: marker, title, managed labels, readiness and acceptance in the body', () => {
  const dep = opp({ id: 'OPP-0002' });
  const o = opp({ status: 'selected', depends_on: ['OPP-0002'], acceptance: ['it works'] });
  const d = desired(o, new Map([o, dep].map((x) => [x.id, x])), url);
  assert.equal(d.title, 'OPP-0001: Thing');
  assert.deepEqual(d.labels, ['lodestar', 'pillar:governance', 'mode:autonomous']);
  assert.equal(keyOf(d.body), 'OPP-0001');
  assert.match(d.body, /A multi-line summary\./);
  assert.match(d.body, /\| 6\.00 \| selected \| blocked by OPP-0002 \| autonomous \|/);
  assert.match(d.body, /- it works/);
  assert.match(d.body, /changes nothing in the matrix/);
});

test('planSync: creates scored/selected, skips candidates, closes done, never reopens', () => {
  const scored = opp({ id: 'OPP-0001' });
  const cand = opp({ id: 'OPP-0002', status: 'candidate', scores: undefined });
  const done = opp({ id: 'OPP-0003', status: 'done', acceptance: ['x'], actuals: { effort: 1, completed_at: 'x' } });
  const closedByHand = opp({ id: 'OPP-0004' });
  const all = new Map([scored, cand, done, closedByHand].map((o) => [o.id, o]));
  const existing = [
    asTracked(desired(opp({ id: 'OPP-0003' }), all, url), '3'),
    asTracked(desired(closedByHand, all, url), '4', { open: false }),
  ];
  const actions = planSync([scored, cand, done, closedByHand], existing, url);
  assert.deepEqual(actions.map((a) => `${a.kind}:${a.kind === 'create' ? a.item.key : a.ref}`), ['create:OPP-0001', 'close:3']);
  assert.equal((actions[1] as Extract<Action, { kind: 'close' }>).reason, 'completed');
});

test('planSync: rejected and demoted items close as not planned; duplicates are reported', () => {
  const rejected = opp({ id: 'OPP-0001', status: 'rejected' });
  const demoted = opp({ id: 'OPP-0002', status: 'candidate', scores: undefined });
  const all = new Map([rejected, demoted].map((o) => [o.id, o]));
  const existing = [asTracked(desired(opp({ id: 'OPP-0001' }), all, url), '1'), asTracked(desired(opp({ id: 'OPP-0002' }), all, url), '2')];
  const actions = planSync([rejected, demoted], existing, url) as Extract<Action, { kind: 'close' }>[];
  assert.deepEqual(actions.map((a) => `${a.ref}:${a.reason}`), ['1:not_planned', '2:not_planned']);
  assert.deepEqual(duplicates([...existing, { ...existing[0]!, ref: '9', open: false }]), ['OPP-0001']);
});

test('planSync: idempotent, updates on drift, keeps labels humans added', () => {
  const o = opp({});
  const all = new Map([[o.id, o]]);
  const want = desired(o, all, url);
  assert.deepEqual(planSync([o], [asTracked(want, '1')], url), [], 'in sync: no actions');

  const human = asTracked(want, '1', { labels: [...want.labels, 'needs-design'] });
  assert.deepEqual(planSync([o], [human], url), [], 'a human label alone is not drift');
  assert.deepEqual(planSync([o], [asTracked(want, '1', { body: want.body.replace(/\n/g, '\r\n').trimEnd() })], url), [], 'CRLF/trailing newline is not drift');

  const stale = asTracked(want, '1', { body: 'edited by hand', labels: ['lodestar', 'pillar:golden-path', 'needs-design'] });
  const [a] = planSync([o], [stale], url) as Extract<Action, { kind: 'update' }>[];
  assert.equal(a!.kind, 'update');
  assert.equal(a!.item.body, want.body, 'hand edits are overwritten');
  assert.deepEqual(a!.labels.sort(), ['lodestar', 'mode:autonomous', 'needs-design', 'pillar:governance']);
});

test('applySync: ensures labels first, then applies in order; never writes the matrix', async () => {
  const calls: string[] = [];
  const tracker: Tracker = {
    list: async () => [],
    ensureLabels: async (l) => void calls.push(`labels:${l.join(',')}`),
    create: async (i) => (calls.push(`create:${i.key}`), '9'),
    update: async (r) => void calls.push(`update:${r}`),
    close: async (r) => void calls.push(`close:${r}`),
  };
  const o = opp({});
  await applySync(tracker, planSync([o], [], url));
  assert.deepEqual(calls, ['labels:lodestar,pillar:governance,mode:autonomous', 'create:OPP-0001']);
});

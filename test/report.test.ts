import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import type { Message } from '../src/bus/messages.ts';
import type { QueuedPost } from '../src/bus/posts.ts';
import type { Opportunity as Opp } from '../src/matrix/schema.ts';
import { resolve } from '../src/autonomy/policy.ts';
import { nextReady } from '../src/matrix/next.ts';
import { buildReport, indexSafeWarnings, renderReport } from '../src/report/report.ts';
import type { WarInput } from '../src/warroom/types.ts';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const HUMANS = new Set(['human']);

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
const msg = (over: Partial<Message>): Message => ({ id: `m-${Math.random()}`, from: 'builder-a', to: ['human'], kind: 'fyi', at: hoursAgo(1), body: 'hello', ...over });
const post = (over: Partial<QueuedPost>): QueuedPost => ({ id: 'p1', author: 'builder-a', theater: 'social', channel: 'linkedin', body: 'hi', state: 'queued', queuedAt: hoursAgo(1), ...over });

function input(over: Partial<WarInput> = {}): WarInput {
  return { mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [], prs: [], apps: [], warnings: [], ...over };
}

test('report: shipped counts only items completed inside the window', () => {
  const done = (id: string, at: string) => opp(id, { status: 'done', actuals: { effort: 1, completed_at: at, pr: `https://x/pull/${id}` } });
  const items = [done('OPP-0001', '2026-12-13'), done('OPP-0002', '2026-12-10'), done('OPP-0003', hoursAgo(30)), done('OPP-0004', hoursAgo(2)), done('OPP-0005', '2026-12-14')];
  const r = buildReport(input({ opportunities: items }), resolve({ level: 'guided' }, 'file'), HUMANS, { days: 1 });
  assert.deepEqual(r.shipped.map((s) => s.id), ['OPP-0001', 'OPP-0004'], 'a date-only item shows in the first log after its day ends');
  const tomorrow = buildReport(input({ opportunities: items, now: NOW + 24 * 3600_000 }), resolve({ level: 'guided' }, 'file'), HUMANS, { days: 1 });
  assert.deepEqual(tomorrow.shipped.map((s) => s.id), ['OPP-0005'], 'and only once');
  const week = buildReport(input({ opportunities: items }), resolve({ level: 'guided' }, 'file'), HUMANS, { days: 7 });
  assert.deepEqual(week.shipped.map((s) => s.id), ['OPP-0001', 'OPP-0002', 'OPP-0003', 'OPP-0004']);
});

test('report: needs-you lists open asks, held posts and selected human-led items, per the publish mode', () => {
  const ask = msg({ id: 'ask', kind: 'decision-request', opp: 'OPP-0001', body: 'Plan: do the thing\nmore' });
  const answered = msg({ id: 'q', kind: 'question', body: 'which?' });
  const reply = msg({ from: 'reviewer-r', kind: 'answer', replyTo: 'q', to: ['builder-a'] });
  const base = input({
    opportunities: [opp('OPP-0001'), opp('OPP-0002', { agent_mode: 'human-led', status: 'selected' })],
    messages: [ask, answered, reply],
    posts: [post({})],
  });
  const guided = buildReport(base, resolve({ level: 'guided' }, 'file'), HUMANS);
  assert.deepEqual(guided.needsYou.map((n) => n.what), ['decision-request on OPP-0001 from builder-a', 'post p1 to linkedin', 'OPP-0002 is yours (human-led)']);
  assert.equal(guided.needsYou[0]!.detail, 'Plan: do the thing');
  const held = buildReport(base, resolve({ level: 'autopilot', hold_hours: { publish: 6 } }, 'file'), HUMANS);
  assert.match(held.needsYou[1]!.detail, /after the 6h hold/);
  const full = buildReport(base, resolve({ level: 'full' }, 'file'), HUMANS);
  assert.ok(!full.needsYou.some((n) => n.what.startsWith('post')), 'under auto a queued post needs nobody');
});

test('report: stale claims and incidents go under "to watch"; next up falls back to scored items', () => {
  const r = buildReport(
    input({
      opportunities: [opp('OPP-0001'), opp('OPP-0002'), opp('OPP-0003')],
      claims: [{ opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(40), heartbeatAt: hoursAgo(30) }],
      events: [
        { id: 'e1', from: 'ci', theater: 'platform', severity: 'incident', title: 'deploy failed', at: hoursAgo(2) },
        { id: 'e2', from: 'ci', theater: 'platform', severity: 'incident', title: 'old', at: hoursAgo(50) },
        { id: 'e3', from: 'ci', theater: 'platform', severity: 'win', title: 'launched', at: hoursAgo(3) },
      ],
    }),
    resolve({ level: 'guided' }, 'file'),
    HUMANS,
  );
  assert.deepEqual(r.trouble.map((t) => t.title), ['deploy failed', 'claim on OPP-0001 by builder-a is stale (no heartbeat for 30h)']);
  assert.deepEqual(r.wins.map((w) => w.title), ['launched']);
  assert.ok(r.inProgress[0]!.stale);
  assert.deepEqual(r.nextUp.map((n) => [n.id, n.selected]), [['OPP-0001', false], ['OPP-0002', false], ['OPP-0003', false]]);
});

test('report: where the heading selects, next up is what agents will pick, and the heading is shown', () => {
  const opportunities = [opp('OPP-0001', { pillar: 'governance' }), opp('OPP-0002'), opp('OPP-0003', { status: 'selected' })];
  const heading = { heading: { note: 'hold the line', pillars: ['risks-opportunities' as const] }, source: 'file' as const };
  const r = buildReport(input({ opportunities }), resolve({ level: 'autopilot' }, 'file'), HUMANS, { heading });
  assert.deepEqual(r.nextUp.map((n) => [n.id, n.via, n.selected]), [['OPP-0003', 'selected', true], ['OPP-0002', 'heading', false]]);
  const text = renderReport([r]);
  assert.match(text, /\*\*Heading\*\*\n- Course: "hold the line" · pillars risks-opportunities \(from lodestar\.yaml\)/);
  assert.doesNotMatch(text, /not selected yet/);
  const guided = buildReport(input({ opportunities }), resolve({ level: 'guided' }, 'file'), HUMANS, { heading });
  assert.equal(guided.heading, undefined, 'where a human selects, the heading is not in play');
  assert.deepEqual(guided.nextUp.map((n) => n.id), ['OPP-0003']);
  const none = buildReport(input({ opportunities: [opp('OPP-0001', { pillar: 'governance' })] }), resolve({ level: 'full' }, 'file'), HUMANS, { heading });
  assert.match(renderReport([none]), /nothing ready fits the heading/);
});

test('report: the heading section splits what shipped into on and off heading, and says what it picks next', () => {
  const done = (id: string, over: Partial<Opp> = {}) => opp(id, { status: 'done', actuals: { effort: 1, completed_at: hoursAgo(2) }, ...over });
  const opportunities = [
    done('OPP-0001'),
    done('OPP-0002', { pillar: 'governance' }),
    done('OPP-0003', { pillar: 'governance' }),
    done('OPP-0004', { actuals: { effort: 1, completed_at: hoursAgo(60) } }),
    opp('OPP-0005'),
    opp('OPP-0006', { pillar: 'governance' }),
    opp('OPP-0007', { status: 'selected', pillar: 'governance' }),
    opp('OPP-0008', { pillar: 'governance' }),
  ];
  const heading = { heading: { note: 'hold the line', pillars: ['risks-opportunities' as const], include: ['OPP-0003', 'OPP-0008'] }, source: 'bus' as const, setBy: 'human', setAt: hoursAgo(30) };
  const policy = resolve({ level: 'autopilot' }, 'file');
  const r = buildReport(input({ opportunities }), policy, HUMANS, { heading });
  assert.deepEqual(r.course.onHeading.map((s) => s.id), ['OPP-0001', 'OPP-0003'], 'fits the filters, or is pinned');
  assert.deepEqual(r.course.offHeading.map((s) => s.id), ['OPP-0002']);
  assert.deepEqual([r.course.onCount, r.course.offCount], [2, 1]);
  assert.equal(r.course.onCount + r.course.offCount, r.shipped.length, 'every shipped item is on one side');
  assert.deepEqual({ set: r.course.set, note: r.course.note, source: r.course.source, setBy: r.course.setBy, setAt: r.course.setAt, selects: r.course.selects }, { set: true, note: 'hold the line', source: 'bus', setBy: 'human', setAt: hoursAgo(30), selects: true });

  // Next: exactly what `lodestar next` offers because of the heading, in its order.
  const viaHeading = nextReady(opportunities, [], { limit: 50, now: NOW, selectAuto: true, heading: heading.heading }).filter((n) => n.via !== 'selected');
  assert.deepEqual(r.course.next.map((n) => [n.id, n.via]), viaHeading.map((n) => [n.opp.id, n.via]));
  assert.deepEqual(r.course.next.map((n) => n.id), ['OPP-0008', 'OPP-0005']);
  assert.deepEqual(r.nextUp.map((n) => n.id), ['OPP-0007', 'OPP-0008', 'OPP-0005'], 'a human pick still comes first in Next up');

  const text = renderReport([r]);
  assert.match(text, new RegExp(`- Course: "hold the line" · pillars risks-opportunities; first OPP-0003, OPP-0008 \\(set by human at ${hoursAgo(30)}\\)`));
  assert.match(text, /- Shipped: 2 on heading, 1 off heading\n- On heading: OPP-0001 Item OPP-0001; OPP-0003 Item OPP-0003\n- Off heading: OPP-0002 Item OPP-0002\n- Picks next: OPP-0008 Item OPP-0008 \(WSJF [\d.]+\); OPP-0005/);
  assert.ok(text.indexOf('**Heading**') < text.indexOf('**Needs you**'), 'the heading comes first');
  assert.deepEqual(JSON.parse(JSON.stringify([r]))[0].course, r.course, '--json carries the same fields');

  const week = buildReport(input({ opportunities }), policy, HUMANS, { heading, days: 7 });
  assert.deepEqual([week.course.onCount, week.course.offCount], [3, 1], 'the weekly report splits its own period');
  assert.match(renderReport([week], { days: 7 }), /- Shipped: 3 on heading, 1 off heading/);

  // Where a human selects, the heading and the split still show; it just does not pick.
  const guided = buildReport(input({ opportunities }), resolve({ level: 'guided' }, 'file'), HUMANS, { heading });
  assert.deepEqual([guided.course.selects, guided.course.onCount, guided.course.offCount, guided.course.next.length], [false, 2, 1, 0]);
  assert.match(renderReport([guided]), /- Picks next: a human selects work at level guided, so the heading does not pick yet/);

  const file = buildReport(input({ opportunities }), policy, HUMANS, { heading: { heading: { types: ['skill'] }, source: 'file', setAt: '2026-12-10T08:00:00.000Z' } });
  assert.match(renderReport([file]), /- Course: types skill \(from lodestar\.yaml, last changed 2026-12-10T08:00:00\.000Z\)\n- Shipped: 0 on heading, 3 off heading\n- Off heading: .*\n- Picks next: nothing ready fits it/);
});

test('report: a repo with no heading gets one line saying so and how to set one', () => {
  const opportunities = [opp('OPP-0001', { status: 'done', actuals: { effort: 1, completed_at: hoursAgo(2) } }), opp('OPP-0002')];
  for (const level of ['guided', 'autopilot'] as const) {
    const r = buildReport(input({ opportunities }), resolve({ level }, 'file'), HUMANS);
    assert.deepEqual({ set: r.course.set, source: r.course.source, on: r.course.onCount, off: r.course.offCount }, { set: false, source: 'none', on: 0, off: 0 });
    assert.match(r.course.hint!, /lodestar heading set/);
    const section = renderReport([r]).split('**Heading**\n')[1]!.split('\n\n')[0]!;
    assert.equal(section.split('\n').length, 1, 'one line');
    assert.match(section, /^- No heading is set, so every ready item fits: set one with `lodestar heading set .*` or a `heading:` key in lodestar\.yaml$/);
  }
});

test('report: open PR state follows the review gate (any request-changes blocks; comments do not count)', () => {
  const head = 'abcdef1234567890';
  const request = { pr: 7, author: 'builder-a', branch: 'b', opp: 'OPP-0001', at: hoursAgo(5) };
  const rv = (reviewer: string, verdict: 'approve' | 'request-changes' | 'comment', h: number) => ({ pr: 7, sha: head, reviewer, verdict, blocking: verdict === 'request-changes' ? 1 : 0, at: hoursAgo(h), body: '' });
  const state = (reviews: ReturnType<typeof rv>[]) =>
    buildReport(input({ prs: [{ pr: 7, request, reviews, head }] }), resolve({ level: 'guided' }, 'file'), HUMANS).openPrs[0]!.state;
  assert.equal(state([]), 'waiting for review');
  assert.equal(state([rv('r1', 'request-changes', 3), rv('r2', 'approve', 2)]), 'changes requested');
  assert.equal(state([rv('r1', 'approve', 3), rv('r2', 'comment', 2)]), 'approved, ready to merge');
  assert.equal(state([rv('builder-a', 'approve', 2)]), 'waiting for review', 'the author cannot approve');
  assert.equal(buildReport(input({ prs: [{ pr: 7, request, reviews: [], head: null }] }), resolve({ level: 'guided' }, 'file'), HUMANS).openPrs[0]!.state, 'head unknown');
  // As `review status` decides: an unreadable review record keeps an approval waiting. A count only, never a path.
  const held = (reviews: ReturnType<typeof rv>[]) =>
    buildReport(input({ prs: [{ pr: 7, request, reviews, head, unreadable: ['reviews/pr-7/bad.json'] }] }), resolve({ level: 'guided' }, 'file'), HUMANS).openPrs[0]!.state;
  assert.equal(held([rv('r1', 'approve', 3)]), 'waiting for review (1 review record(s) unreadable)');
  assert.equal(held([rv('r1', 'request-changes', 3)]), 'changes requested');
  assert.equal(held([]), 'waiting for review');
  // A PR whose review request cannot be read waits, with the reason, no item and no bus path (decision 0021).
  const broken = buildReport(input({ prs: [{ pr: 9, reviews: [rv('r1', 'approve', 3)], head }] }), resolve({ level: 'guided' }, 'file'), HUMANS);
  assert.deepEqual(broken.openPrs, [{ pr: 9, state: 'waiting for review (review request unreadable)' }]);
  const shown = renderReport([broken]);
  assert.match(shown, /#9: waiting for review \(review request unreadable\)/);
  assert.doesNotMatch(shown, /reviews\/pr-9/);
});

test('report: renders one markdown log for several repos', () => {
  const a = buildReport(input({ source: 'acme/one', opportunities: [opp('OPP-0001', { status: 'selected' })] }), resolve({ level: 'full' }, 'file'), HUMANS);
  const b = buildReport(input({ source: 'acme/two', warnings: ['bus unreachable: x\nstack'] }), resolve({ level: 'guided' }, 'file'), HUMANS);
  const md = renderReport([a, b]);
  assert.match(md, /^# Morning log \(last 24 hours\)/);
  assert.match(md, /0 shipped · 0 need you · 0 to watch · 2 projects/);
  assert.match(md, /## acme\/one\nAutomation level: full \(publish: auto\)/);
  assert.match(md, /- OPP-0001 Item OPP-0001 \(WSJF [\d.]+\)\n/);
  assert.match(md, /_Warnings: bus unreachable: x_/);
  assert.match(renderReport([a], { days: 7 }), /^# Weekly report \(last 7 days\)/);
});

test('report: channels get their own section, a planned one needs the human, a troubled one is watched once', () => {
  const base = { purpose: 'News', owner: 'human', connected: true } as const;
  const channels: NonNullable<WarInput['channels']> = [
    { ...base, id: 'x-acme-tea', platform: 'x', handle: 'acmetea', status: 'live', health: { level: 'trouble', reasons: ['12 replies waiting, oldest 30h'] }, followers: 900, followersDelta: -14, repliesWaiting: 12, adapter: 'mock' },
    { ...base, id: 'linkedin-acme-tea', platform: 'linkedin', handle: 'acme-tea', status: 'live', health: { level: 'ok', reasons: [] }, followers: 1840, followersDelta: 62, engagementRate: 0.041 },
    { ...base, id: 'youtube-acme-tea', platform: 'youtube', status: 'planned', connected: false, health: { level: 'ok', reasons: [] } },
  ];
  const events = [{ id: 'e1', from: 'builder-a', theater: 'social' as const, severity: 'warning' as const, title: 'channel x-acme-tea: 12 replies waiting, oldest 30h', at: hoursAgo(2) }];
  const r = buildReport(input({ channels, events }), resolve({ level: 'guided' }, 'file'), HUMANS, { days: 1 });
  assert.equal(r.channels.length, 3);
  assert.deepEqual(r.trouble.map((t) => t.title), ['channel x-acme-tea: 12 replies waiting, oldest 30h'], 'the event and the channel are one line, not two');
  assert.ok(r.needsYou.some((n) => n.what.includes('youtube-acme-tea') && n.detail.includes('channels/youtube-acme-tea/launch-kit.md')));
  const text = renderReport([r]);
  assert.match(text, /\*\*Channels\*\*/);
  assert.match(text, /x @acmetea \(x-acme-tea\): TROUBLE: 12 replies waiting.*900 followers \(-14 in 7 days\).*\(mock data\)/);
  assert.match(text, /linkedin @acme-tea \(linkedin-acme-tea\): ok · 1840 followers \(\+62 in 7 days\), 4\.1% engagement/);
  assert.match(text, /youtube \(youtube-acme-tea\): planned, waiting for sign-up/);
  assert.doesNotMatch(renderReport([buildReport(input(), resolve({ level: 'guided' }, 'file'), HUMANS)]), /Channels/, 'no channels, no section');
});

test('report: human-led items carry due day, days left and owner; overdue items go under "to watch"', () => {
  const r = buildReport(
    input({
      opportunities: [
        opp('OPP-0002', { agent_mode: 'human-led', status: 'selected', title: 'Sign the terms', due: '2026-12-22', owner: 'counsel' }),
        opp('OPP-0003', { agent_mode: 'human-led', status: 'selected', title: 'Book the venue' }),
        opp('OPP-0004', { agent_mode: 'human-led', status: 'selected', title: 'Pick a name', owner: 'human' }),
        opp('OPP-0006', { status: 'selected', due: '2026-12-12', owner: 'counsel' }),
        opp('OPP-0007', { status: 'selected', due: '2026-12-13' }),
        opp('OPP-0008', { status: 'done', due: '2026-12-01', actuals: { effort: 1, completed_at: '2026-12-02' } }),
        opp('OPP-0009', { due: '2026-12-14' }),
      ],
    }),
    resolve({ level: 'guided' }, 'file'),
    HUMANS,
  );
  assert.deepEqual(r.needsYou, [
    { what: 'OPP-0002 is yours (human-led)', detail: 'Sign the terms · due 2026-12-22 (in 8 days) · owner counsel' },
    { what: 'OPP-0003 is yours (human-led)', detail: 'Book the venue · no due date' },
    { what: 'OPP-0004 is yours (human-led)', detail: 'Pick a name · no due date · owner human' },
  ]);
  assert.deepEqual(r.trouble, [
    { severity: 'warning', title: 'OPP-0006 is 2 days overdue (due 2026-12-12, owner counsel)' },
    { severity: 'warning', title: 'OPP-0007 is 1 day overdue (due 2026-12-13)' },
  ]);
  assert.deepEqual(r.due.map((d) => [d.id, d.state]), [['OPP-0006', 'overdue'], ['OPP-0007', 'overdue'], ['OPP-0009', 'due-soon'], ['OPP-0002', 'on-track']], 'done items are not listed; due today is not overdue');
  const md = renderReport([r]);
  assert.match(md, /\*\*Due dates\*\*\n- OPP-0006 Item OPP-0006: due 2026-12-12 \(2 days overdue\), owner counsel\n- OPP-0007 Item OPP-0007: due 2026-12-13 \(1 day overdue\)\n- OPP-0009 Item OPP-0009: due 2026-12-14 \(today\)\n/);
  assert.match(md, /- warning: OPP-0006 is 2 days overdue/);
  const none = buildReport(input({ opportunities: [opp('OPP-0001')] }), resolve({ level: 'guided' }, 'file'), HUMANS);
  assert.deepEqual(none.due, []);
  assert.ok(!renderReport([none]).includes('Due dates'), 'no section without dated open items');
});

test('report: signals get their own section with the latest value and the change, and a flagged one is watched once', () => {
  const signals: NonNullable<WarInput['signals']> = [
    { name: 'weekly-signups', period: '2026-W50', value: 15, at: hoursAgo(3), previous: { period: '2026-W49', value: 150 }, change: -135, changePct: -90, flags: ['below the minimum of 20'] },
    { name: 'checkout-wait', period: '2026-W50', value: 4.5, unit: 'minutes', at: hoursAgo(3), previous: { period: '2026-W49', value: 4 }, change: 0.5, changePct: 12.5, flags: [] },
    { name: 'active-accounts', period: '2026-W50', value: 40, at: hoursAgo(3), flags: [] },
  ];
  const events = [{ id: 'e1', from: 'signals-bot', theater: 'business' as const, severity: 'warning' as const, title: 'signal weekly-signups: 15 for 2026-W50, below the minimum of 20', at: hoursAgo(3) }];
  const r = buildReport(input({ signals, events }), resolve({ level: 'guided' }, 'file'), HUMANS, { days: 1 });
  assert.equal(r.signals.length, 3);
  assert.deepEqual(r.trouble.map((t) => t.title), ['signal weekly-signups: 15 for 2026-W50, below the minimum of 20'], 'the event and the signal are one line, not two');
  const text = renderReport([r]);
  assert.match(text, /\*\*Signals\*\*\n- weekly-signups: 15 for 2026-W50, -135 \(-90\.0%\) since 2026-W49 · FLAGGED: below the minimum of 20\n- checkout-wait: 4\.5 minutes for 2026-W50, \+0\.5 minutes \(\+12\.5%\) since 2026-W49\n- active-accounts: 40 for 2026-W50, no earlier period to compare\n/);
  assert.match(text, /\*\*To watch\*\*\n- warning: signal weekly-signups: 15 for 2026-W50, below the minimum of 20/);
  // Flagged in an older report window too: the signal is listed while it is flagged, with or without its event.
  assert.equal(buildReport(input({ signals }), resolve({ level: 'guided' }, 'file'), HUMANS).trouble.length, 1);
  assert.doesNotMatch(renderReport([buildReport(input(), resolve({ level: 'guided' }, 'file'), HUMANS)]), /Signals/, 'no signals, no section');
});

test('report: a quiet signal is marked in its section and is one line to watch, beside a flag when it has both', () => {
  const signals: NonNullable<WarInput['signals']> = [
    { name: 'weekly-signups', period: '2026-W40', value: 15, at: hoursAgo(1500), flags: ['below the minimum of 20'], quiet: { expected: '2026-W41', missed: 9 } },
    { name: 'active-accounts', period: '2026-10', value: 40, at: hoursAgo(900), flags: [], quiet: { expected: '2026-11', missed: 1 } },
    { name: 'checkout-wait', period: '2026-W50', value: 4.5, unit: 'minutes', at: hoursAgo(3), flags: [] },
  ];
  const r = buildReport(input({ signals }), resolve({ level: 'guided' }, 'file'), HUMANS, { days: 1 });
  assert.deepEqual(r.trouble, [
    { severity: 'warning', title: 'signal weekly-signups: 15 for 2026-W40, below the minimum of 20' },
    { severity: 'warning', title: 'signal weekly-signups: quiet, no period since 2026-W40' },
    { severity: 'warning', title: 'signal active-accounts: quiet, no period since 2026-10' },
  ]);
  const text = renderReport([r]);
  assert.match(text, /\*\*Signals\*\*\n- weekly-signups: 15 for 2026-W40, no earlier period to compare · FLAGGED: below the minimum of 20 · QUIET: no period since 2026-W40, 2026-W41 is overdue \(9 missed\)\n- active-accounts: 40 for 2026-10, no earlier period to compare · QUIET: no period since 2026-10, 2026-11 is overdue \(1 missed\)\n- checkout-wait: 4\.5 minutes for 2026-W50, no earlier period to compare\n/);
  assert.match(text, /- warning: signal active-accounts: quiet, no period since 2026-10\n/);
  assert.doesNotMatch(text, /signal checkout-wait/);
});

test('report --index: the project list comes from the portfolio index; entries with no local path are named as skipped', () => {
  const cli = fileURLToPath(new URL('../bin/lodestar.mjs', import.meta.url));
  const tmp = (name: string) => mkdtempSync(join(tmpdir(), `lodestar-report-${name}-`));
  const checkout = (name: string, id: string) => {
    const dir = join(tmp(name), 'checkout-folder-name');
    mkdirSync(join(dir, 'matrix', 'opportunities'), { recursive: true });
    git(dir, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(dir, 'matrix', 'opportunities', `${id}.yaml`), JSON.stringify(opp(id, { title: `Work in ${name}`, status: 'selected' })));
    return dir;
  };
  const alpha = checkout('alpha', 'OPP-0001');
  const beta = checkout('beta', 'OPP-0002');
  const home = tmp('home');
  const index = join(tmp('index'), 'index.yaml');
  const projects = [
    { id: 'alpha', repo: 'https://example.invalid/hidden/alpha.git', path: alpha },
    { id: 'beta', repo: 'https://example.invalid/hidden/beta.git', path: beta },
    { id: 'gamma', repo: 'https://example.invalid/hidden/gamma.git' },
  ];
  writeFileSync(index, JSON.stringify({ projects }));
  const run = (cwd: string, args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [cli, 'report', ...args], { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, LODESTAR_INDEX: '', ...env } });

  for (const r of [run(alpha, ['--index', index]), run(alpha, ['--index'], { LODESTAR_INDEX: index }), run(alpha, ['--index', '--days', '1'], { LODESTAR_INDEX: index })]) {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /2 projects/);
    assert.match(r.stdout, /^## alpha$/m, 'headed by the index id');
    assert.match(r.stdout, /^## beta$/m);
    assert.match(r.stdout, /Work in alpha/);
    assert.match(r.stdout, /Work in beta/);
    assert.match(r.stderr, /^skipped gamma: its index entry has no local path$/m);
    for (const leak of ['example.invalid', 'hidden', 'checkout-folder-name', alpha, beta, index]) assert.ok(!r.stdout.includes(leak) && !r.stderr.includes(leak), leak);
  }

  // Paths on the command line still win, and without --index nothing reads the index.
  const explicit = run(alpha, [beta, '--index', index]);
  assert.match(explicit.stdout, /Work in beta/);
  assert.doesNotMatch(explicit.stdout, /Work in alpha/);
  const plain = run(alpha, [], { LODESTAR_INDEX: join(home, 'no-such-index.yaml') });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Work in alpha/);
  assert.doesNotMatch(plain.stdout, /Work in beta/);

  // No index, a missing one, and one with no local path at all: an error that says so, and nothing else.
  assert.match(run(alpha, ['--index']).stderr, /there is no portfolio index/);
  const missing = run(alpha, ['--index', join(home, 'private-spot', 'index.yaml')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /named by --index does not exist/);
  assert.ok(!missing.stderr.includes('private-spot'));
  writeFileSync(index, JSON.stringify({ projects: [projects[2]] }));
  assert.match(run(alpha, ['--index', index]).stderr, /no project in the index has a local path/);
  writeFileSync(index, JSON.stringify({ projects: [{ ...projects[0], path: join(home, 'checkout-folder-name') }] }));
  const notRepo = run(alpha, ['--index', index]);
  assert.match(notRepo.stderr, /the local path of project alpha is not a Lodestar repo/);
  assert.ok(!notRepo.stderr.includes('checkout-folder-name'));
});

test('index-sourced warnings: only fixed forms pass, everything else becomes a status with no detail', () => {
  assert.deepEqual(
    indexSafeWarnings([
      "bus unreachable: git fetch origin lodestar-bus failed: fatal: 'https://example.invalid/hidden/alpha.git' does not appear to be a git repository",
      'matrix has 2 invalid file(s); run `lodestar validate`',
      '3 malformed record(s) under claims/ skipped',
      'review records for PR #12 are malformed; skipped',
      '1 spend record(s) on the bus cannot be read and are not counted',
      'could not list open PRs: request to https://example.invalid/hidden/alpha failed',
      "lodestar.yaml could not be read: EISDIR: illegal operation on a directory, open '/srv/hidden/alpha/lodestar.yaml'",
      "spend records unreadable: git show failed: fatal: '/srv/hidden/alpha'",
      // A fixed form with something after it does not pass as that form.
      '3 malformed record(s) under claims/ skipped\nfatal: /srv/hidden/alpha',
      'matrix has 2 invalid file(s); run `lodestar validate` in /srv/hidden/alpha',
    ]),
    [
      'bus unreachable',
      'matrix has 2 invalid file(s); run `lodestar validate`',
      '3 malformed record(s) under claims/ skipped',
      'review records for PR #12 are malformed; skipped',
      '1 spend record(s) on the bus cannot be read and are not counted',
      'open PRs could not be listed',
      'a setting or record could not be read',
    ],
  );
});

test('report --index: a project whose bus or settings cannot be read is named by id and status; no URL and no path is printed', () => {
  const cli = fileURLToPath(new URL('../bin/lodestar.mjs', import.meta.url));
  const tmp = (name: string) => mkdtempSync(join(tmpdir(), `lodestar-report-${name}-`));
  const secretRemote = join(tmp('remote'), 'secret-remote-name.git');
  const checkout = (name: string, id: string) => {
    const dir = join(tmp(name), 'checkout-folder-name');
    mkdirSync(join(dir, 'matrix', 'opportunities'), { recursive: true });
    git(dir, ['init', '--quiet', '-b', 'main']);
    // An origin that cannot be read: git's error quotes it.
    git(dir, ['remote', 'add', 'origin', secretRemote]);
    writeFileSync(join(dir, 'matrix', 'opportunities', `${id}.yaml`), JSON.stringify(opp(id, { title: `Work in ${name}`, status: 'selected', rationale: { value: 'a reason', time_criticality: 'a reason', risk_reduction: 'a reason', feasibility: 'a reason', effort: 'a reason' } })));
    return dir;
  };
  const alpha = checkout('alpha', 'OPP-0001');
  const beta = checkout('beta', 'OPP-0002');
  const home = tmp('home');
  const index = join(tmp('index'), 'index.yaml');
  writeFileSync(index, JSON.stringify({ projects: [
    { id: 'alpha', repo: 'https://example.invalid/hidden/alpha.git', path: alpha },
    { id: 'beta', repo: 'https://example.invalid/hidden/beta.git', path: beta },
  ] }));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, 'report', ...args], { cwd: alpha, encoding: 'utf8', env: { ...process.env, HOME: home, LODESTAR_INDEX: '', GITHUB_REPOSITORY: '', GITHUB_TOKEN: '' } });
  const leaks = ['secret-remote-name', 'example.invalid', 'hidden', 'checkout-folder-name', alpha, beta, secretRemote, index, 'fatal', 'git fetch'];
  const clean = (r: { stdout: string; stderr: string }) => {
    for (const leak of leaks) assert.ok(!r.stdout.includes(leak) && !r.stderr.includes(leak), `leaked ${leak}:\n${r.stdout}\n${r.stderr}`);
  };

  // The control: the same checkout reported by path does quote git, so the test above can fail.
  const byPath = spawnSync(process.execPath, [cli, 'report'], { cwd: alpha, encoding: 'utf8', env: { ...process.env, HOME: home, LODESTAR_INDEX: '' } });
  assert.match(byPath.stderr, /secret-remote-name/);

  const text = run(['--index', index]);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stderr, 'warning: project alpha: bus unreachable\nwarning: project beta: bus unreachable\n');
  assert.match(text.stdout, /^## alpha$/m);
  assert.equal(text.stdout.match(/^_Warnings: bus unreachable_$/gm)?.length, 2);
  clean(text);

  const json = run(['--index', index, '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).map((r: { source: string; warnings: string[] }) => [r.source, r.warnings]), [['alpha', ['bus unreachable']], ['beta', ['bus unreachable']]]);
  clean(json);

  // A setting that cannot be read: the file error names the path. Whether it ends as a warning or stops the report, only the id shows.
  mkdirSync(join(beta, 'lodestar.yaml'));
  const broken = run(['--index', index]);
  clean(broken);
  if (broken.status !== 0) assert.equal(broken.stderr, 'warning: project alpha: bus unreachable\nwarning: project beta: bus unreachable\nerror: report --index: project beta could not be read\n');
  else assert.match(broken.stdout, /a setting or record could not be read/);
  rmSync(join(beta, 'lodestar.yaml'), { recursive: true });

  // The matrix dir goes away between the check and the read: still the id and nothing else.
  rmSync(join(beta, '.git'), { recursive: true });
  clean(run(['--index', index]));
});

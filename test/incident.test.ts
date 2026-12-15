import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { fetchBus } from '../src/bus/bus.ts';
import { listClaims } from '../src/bus/claims.ts';
import { listEvents } from '../src/bus/events.ts';
import { DEFAULT_TEMPLATE, closeIncident, fixItem, listIncidents, openIncident, openIncidents, renderWriteup, writeupPath, type Incident } from '../src/bus/incidents.ts';
import { listMessages } from '../src/bus/messages.ts';
import { resolve } from '../src/autonomy/policy.ts';
import { loadMatrix } from '../src/matrix/load.ts';
import { nextReady, pickVerdict } from '../src/matrix/next.ts';
import { Opportunity, type Opportunity as Opp } from '../src/matrix/schema.ts';
import { buildReport, renderReport } from '../src/report/report.ts';
import type { WarInput } from '../src/warroom/types.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = fileURLToPath(import.meta.resolve('tsx'));
// The caller's identity must not reach these tests: an agent runs the suite with LODESTAR_AGENT set.
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

const CI = { LODESTAR_AGENT: 'ci-uptime', LODESTAR_ROLE: 'builder' };
const BUILDER = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };

function run(cwd: string, args: string[], env: Record<string, string> = CI): string {
  return execFileSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const ci = { id: 'ci-uptime', role: 'builder' as const };
const RUN = 'https://example.invalid/acme/app/actions/runs/1';
const RUN2 = 'https://example.invalid/acme/app/actions/runs/2';
const AT = '2026-12-15T08:00:00.000Z';

const opp = (id: string, over: Partial<Opp> = {}): Opp => ({
  id,
  title: `Item ${id}`,
  type: 'build',
  pillar: 'risks-opportunities',
  status: 'scored',
  summary: 's',
  source: ['test'],
  scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 1, toil_hours_per_week: 0 },
  depends_on: [],
  agent_mode: 'autonomous',
  acceptance: ['works'],
  ...over,
});
const incident = (over: Partial<Incident> = {}): Incident => {
  const id = over.id ?? 'INC-20261215-uptime';
  const fix = over.opp ?? 'OPP-0009';
  return { id, check: 'uptime', url: RUN, urls: [RUN], opp: fix, item: fixItem(fix, { id, check: 'uptime', url: RUN }), state: 'open', openedAt: AT, openedBy: 'ci-uptime', ...over };
};

test('incident open: one transaction writes the record, the reserved fix item, one event and one message to the human', () => {
  const { clones: [a] } = makeRemote(1);
  const r = openIncident(a!, ci, { check: 'uptime', url: RUN, detail: 'homepage returned 503', knownIds: ['OPP-0001'] }, AT);
  assert.equal(r.created, true);
  assert.equal(r.incident.id, 'INC-20261215-uptime');
  assert.equal(r.incident.opp, 'OPP-0002', 'the next free id after the matrix and the bus');

  const view = fetchBus(a!);
  assert.deepEqual(view.list('incidents'), ['incidents/INC-20261215-uptime.json']);
  assert.deepEqual(view.list('ids'), ['ids/OPP-0002'], 'the id is reserved on the bus');
  const [stored] = listIncidents(view);
  assert.equal(Opportunity.safeParse(stored!.item).success, true, 'the whole fix item is in the record, and it is a valid item');
  assert.equal(stored!.item.status, 'scored');
  assert.deepEqual(stored!.item.source, ['incident:INC-20261215-uptime']);

  const events = listEvents(view);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]!.severity, events[0]!.opp, events[0]!.link], ['incident', 'OPP-0002', RUN]);
  const messages = listMessages(view);
  assert.equal(messages.length, 1);
  assert.deepEqual([messages[0]!.to, messages[0]!.kind, messages[0]!.opp], [['human'], 'blocker', 'OPP-0002']);
  assert.match(messages[0]!.body, /the uptime check failed/);
  assert.match(messages[0]!.body, /homepage returned 503/);
  assert.equal(messages[0]!.body.match(/The one action open to you/g)?.length, 1, 'exactly one action is named');
  assert.match(messages[0]!.body, /incident close INC-20261215-uptime --resolution "false alarm"/);
  // One commit: the record and everything that goes with it land together or not at all.
  assert.equal(execFileSync('git', ['rev-list', '--count', view.commit!], { cwd: a!, encoding: 'utf8' }).trim(), '1');
});

test('incident open: where a human assigns work, the one action is the order that puts an agent on the fix', () => {
  const { clones: [a] } = makeRemote(1);
  const r = openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'], humanAssigns: true }, AT);
  const [m] = listMessages(fetchBus(a!));
  assert.equal(m!.body.match(/one action open to you/g)?.length, 1);
  assert.ok(m!.body.includes(`lodestar post --to builder --kind order --opp ${r.incident.opp}`));
});

test('incident open: calling it twice for the same failure writes nothing, from the same clone or another', () => {
  const { clones: [a, b] } = makeRemote(2);
  openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] }, AT);
  const before = fetchBus(a!).commit;
  for (const clone of [a!, b!]) {
    const again = openIncident(clone, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] });
    assert.deepEqual([again.created, again.attached, again.incident.opp], [false, false, 'OPP-0002']);
  }
  assert.equal(fetchBus(a!).commit, before, 'the bus did not move');
});

test('incident open: a later failing run of the same check attaches to the open incident, with no second item, event or message', () => {
  const { clones: [a] } = makeRemote(1);
  openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] }, AT);
  const again = openIncident(a!, ci, { check: 'uptime', url: RUN2, knownIds: ['OPP-0001'] });
  assert.deepEqual([again.created, again.attached], [false, true]);
  const view = fetchBus(a!);
  const all = listIncidents(view);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0]!.urls, [RUN, RUN2]);
  assert.equal(listMessages(view).length, 1, 'still one message to the human');
  assert.equal(listEvents(view).length, 1);
  assert.deepEqual(view.list('ids'), ['ids/OPP-0002'], 'no second id was reserved');

  // Another check is another incident, with its own item; so is the same check after closing.
  const other = openIncident(a!, ci, { check: 'journey: checkout', url: RUN2, knownIds: ['OPP-0001'] }, AT);
  assert.deepEqual([other.created, other.incident.id, other.incident.opp], [true, 'INC-20261215-journey-checkout', 'OPP-0003']);
  closeIncident(a!, ci, { check: 'uptime' }, { resolution: 'rolled back' }, AT);
  const reopened = openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] }, AT);
  assert.deepEqual([reopened.created, reopened.incident.id, reopened.incident.opp], [true, 'INC-20261215-uptime-2', 'OPP-0004']);
});

test('incident open: refuses a missing check name or a url that is not http(s), and writes nothing', () => {
  const { clones: [a] } = makeRemote(1);
  assert.throws(() => openIncident(a!, ci, { check: ' ', url: RUN, knownIds: [] }), /needs --check/);
  assert.throws(() => openIncident(a!, ci, { check: 'uptime', url: 'javascript:alert(1)', knownIds: [] }), /needs --url/);
  assert.equal(fetchBus(a!).commit, null);
});

test('next: the fix item of an open incident comes ahead of everything else until the incident is closed', () => {
  const opps = [opp('OPP-0001', { status: 'selected' }), opp('OPP-0002')];
  const open = incident();
  for (const selectAuto of [false, true]) {
    const offered = nextReady(opps, [], { selectAuto, incidents: [open] });
    assert.deepEqual(offered.map((r) => [r.opp.id, r.via]), [['OPP-0009', 'incident'], ['OPP-0001', 'selected'], ...(selectAuto ? [['OPP-0002', 'heading']] : [])], `select ${selectAuto ? 'auto' : 'human'}`);
  }
  // Closed (no longer passed in): the order is what it was, and an item only on the bus is gone.
  assert.deepEqual(nextReady(opps, [], { selectAuto: true }).map((r) => r.opp.id), ['OPP-0001', 'OPP-0002']);
  assert.deepEqual(nextReady(opps, [], { selectAuto: true, incidents: [] }).map((r) => r.opp.id), ['OPP-0001', 'OPP-0002']);
});

test('next: an incident fix keeps the usual rules: claims, the matrix copy, rejected, human-led and the heading exclude', () => {
  const open = incident();
  const selected = opp('OPP-0001', { status: 'selected' });
  const claim = { opp: 'OPP-0009', agent: 'builder-a', branch: 'b', claimedAt: AT, heartbeatAt: new Date().toISOString() };
  assert.deepEqual(nextReady([selected], [claim], { incidents: [open] }).map((r) => r.opp.id), ['OPP-0001'], 'a claimed fix is not offered again');
  // Once the item is on the matrix, that copy decides: a low-scored copy still comes first, a closed one never.
  const onMatrix = opp('OPP-0009', { title: 'from the matrix' });
  const first = nextReady([selected, onMatrix], [], { incidents: [open] });
  assert.deepEqual(first.map((r) => [r.opp.id, r.opp.title, r.via]), [['OPP-0009', 'from the matrix', 'incident'], ['OPP-0001', 'Item OPP-0001', 'selected']]);
  for (const status of ['rejected', 'done'] as const) {
    const closed = opp('OPP-0009', { status, ...(status === 'done' ? { actuals: { effort: 1, completed_at: '2026-12-15' } } : {}) });
    assert.deepEqual(nextReady([selected, closed], [], { incidents: [open] }).map((r) => r.opp.id), ['OPP-0001'], `${status} on the matrix`);
  }
  assert.deepEqual(nextReady([selected, opp('OPP-0009', { agent_mode: 'human-led' })], [], { incidents: [open] }).map((r) => r.opp.id), ['OPP-0001']);
  // A human's exclude keeps it from jumping the queue, whether it is on the matrix yet or not.
  const heading = { exclude: ['OPP-0009'] };
  assert.deepEqual(nextReady([selected], [], { selectAuto: true, heading, incidents: [open] }).map((r) => r.opp.id), ['OPP-0001']);
  assert.deepEqual(nextReady([selected, onMatrix], [], { selectAuto: true, heading, incidents: [open] }).map((r) => r.opp.id), ['OPP-0001']);

  assert.equal(pickVerdict(open.item, [selected], { incidents: [open] }).ok, true);
  assert.equal(pickVerdict(open.item, [selected], {}).ok, false, 'without the incident a human selects');
  assert.equal(pickVerdict(open.item, [selected], { selectAuto: true, heading, incidents: [open] }).ok, false);
});

test('incident close: records the resolution, the owner and the due date; closing twice changes nothing', () => {
  const { clones: [a] } = makeRemote(1);
  const { incident: opened } = openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] }, AT);
  assert.throws(() => closeIncident(a!, ci, { id: opened.id }, { resolution: '  ' }), /needs --resolution/);
  assert.throws(() => closeIncident(a!, ci, { id: opened.id }, { resolution: 'x', due: '2026-13-45' }), /--due must be a date/);
  assert.throws(() => closeIncident(a!, ci, { id: 'INC-nope' }, { resolution: 'x' }), /no incident INC-nope/);

  const closed = closeIncident(a!, { id: 'builder-a', role: 'builder' }, { id: opened.id }, { resolution: 'Rolled back the bad deploy' }, '2026-12-15T10:00:00.000Z');
  assert.equal(closed.closed, true);
  const i = closed.incident;
  assert.deepEqual([i.state, i.resolution, i.closedBy, i.owner, i.due, i.writeup], ['closed', 'Rolled back the bad deploy', 'builder-a', 'builder-a', '2026-12-20', 'docs/incidents/2026-12-15-uptime.md']);
  assert.deepEqual(openIncidents(listIncidents(fetchBus(a!))), []);

  const before = fetchBus(a!).commit;
  const again = closeIncident(a!, ci, { id: opened.id }, { resolution: 'something else', owner: 'ops', due: '2027-01-04' });
  assert.equal(again.closed, false);
  assert.equal(again.incident.resolution, 'Rolled back the bad deploy');
  assert.equal(fetchBus(a!).commit, before);
  assert.throws(() => closeIncident(a!, ci, { check: 'uptime' }, { resolution: 'x' }), /no open incident for the uptime check/);
});

test('write-up: the template is filled with the owner and the due date, and the repo template matches the built-in one', () => {
  const closed = incident({ state: 'closed', urls: [RUN, RUN2], resolution: 'Rolled back', closedAt: '2026-12-15T10:00:00.000Z', closedBy: 'builder-a', owner: 'ops', due: '2026-12-20' });
  const text = renderWriteup(closed);
  for (const want of ['# Incident INC-20261215-uptime: the uptime check failed', '- **Owner:** ops', '- **Due:** 2026-12-20', '- **Fix item:** OPP-0009', `  - ${RUN}\n  - ${RUN2}`, '## Resolution\nRolled back']) assert.ok(text.includes(want), want);
  assert.doesNotMatch(text.replace('incident:{{id}}', ''), /\{\{(?!id\}\})\w+\}\}/, 'no field is left unfilled');
  assert.equal(renderWriteup(closed, 'by {{owner}} before {{due}}; {{unknown}} stays'), 'by ops before 2026-12-20; {{unknown}} stays');
  assert.equal(readFileSync(fileURLToPath(new URL('../docs/incidents/TEMPLATE.md', import.meta.url)), 'utf8'), DEFAULT_TEMPLATE);
  assert.equal(writeupPath('INC-20261215-journey-checkout-2'), 'docs/incidents/2026-12-15-journey-checkout-2.md');
});

const NOW = Date.parse('2026-12-17T12:00:00Z');
function input(over: Partial<WarInput> = {}): WarInput {
  return { mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [], prs: [], apps: [], warnings: [], ...over };
}

test('report: each open incident is listed once under To watch, from the bus record alone', () => {
  const open = incident();
  const closed = incident({ id: 'INC-20261214-journey', check: 'journey', opp: 'OPP-0008', state: 'closed' });
  const policy = resolve({ level: 'autopilot' }, 'file');
  // The record alone, 52 hours old: outside the daily window, with no event at all.
  const bare = buildReport(input({ incidents: [open, closed] }), policy, new Set(['human']));
  assert.deepEqual(bare.trouble.map((t) => [t.severity, t.link]), [['incident', RUN]]);
  assert.match(bare.trouble[0]!.title, /^incident INC-20261215-uptime: the uptime check failed, open for 2d \(fix OPP-0009 unclaimed\)$/);
  assert.deepEqual(bare.nextUp.map((n) => [n.id, n.via]), [['OPP-0009', 'incident']], 'and its fix is what is next');

  // With the event `incident open` logged inside the window: still one line, plus other trouble.
  const at = new Date(NOW - 3600_000).toISOString();
  const events = [
    { id: 'e1', from: 'ci-uptime', theater: 'platform' as const, severity: 'incident' as const, title: 'incident INC-20261215-uptime: the uptime check failed', link: RUN, at },
    { id: 'e2', from: 'builder-a', theater: 'platform' as const, severity: 'warning' as const, title: 'disk is filling', at },
  ];
  const claim = { opp: 'OPP-0009', agent: 'builder-a', branch: 'b', claimedAt: at, heartbeatAt: at };
  const r = buildReport(input({ incidents: [open, closed], events, claims: [claim] }), policy, new Set(['human']));
  assert.deepEqual(r.trouble.map((t) => t.severity), ['incident', 'warning']);
  assert.match(r.trouble[0]!.title, /fix OPP-0009 held by builder-a/);
  const text = renderReport([r]);
  assert.equal(text.match(/INC-20261215-uptime/g)?.length, 1, 'once in the whole log');
  assert.match(text, /\*\*To watch\*\*\n- incident: incident INC-20261215-uptime/);
  assert.doesNotMatch(text, /INC-20261214-journey/, 'a closed incident is not listed');
});

test('cli: a CI job opens an incident from a cold start, next puts the fix first, claim writes the yaml, close writes the write-up', () => {
  const { clones: [a, b] } = makeRemote(2);
  const out = run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN, 'homepage', 'returned', '503']);
  assert.match(out, /registered ci-uptime \(builder\)/);
  const id = /opened (INC-\d{8}-uptime): fix item OPP-0002/.exec(out)?.[1];
  assert.ok(id, out);
  assert.match(run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN]), /is already open for the uptime check \(fix item OPP-0002\): this run is already on it; no new item or message/);
  assert.match(run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN2]), /added this run to it/);
  const view = fetchBus(a!);
  assert.equal(listMessages(view).length, 1);
  assert.match(listMessages(view)[0]!.body, /homepage returned 503/);
  assert.throws(() => run(a!, ['incident', 'open', '--check', 'uptime']), /requires --check <name> and --url <run url>/);

  // Another agent, another clone: nothing about the fix is on main, and it is still first.
  run(b!, ['hello', '--role', 'builder', '--id', 'builder-a'], {});
  const next = run(b!, ['next'], BUILDER).split('\n');
  assert.match(next.find((l) => l.startsWith('OPP-'))!, /^OPP-0002\s.*\bincident\b/, next.join('\n'));
  assert.match(run(b!, ['incident', 'list'], BUILDER), new RegExp(`${id}\\s+open\\s+uptime\\s+OPP-0002`));
  assert.match(run(b!, ['autonomy', 'check', 'select', '--opp', 'OPP-0002'], BUILDER), /^GO .*OPP-0002 fixes an open incident/);

  const claimed = run(b!, ['claim', 'OPP-0002'], BUILDER);
  assert.match(claimed, /claimed OPP-0002\. Work on branch: opp\/OPP-0002-fix-the-failing-uptime-check/);
  assert.match(claimed, new RegExp(`fix for incident ${id}`));
  const item = YAML.parse(readFileSync(join(b!, 'matrix', 'opportunities', 'OPP-0002.yaml'), 'utf8'));
  assert.deepEqual([item.id, item.status, item.source], ['OPP-0002', 'scored', [`incident:${id}`]]);
  assert.deepEqual(loadMatrix(b!).errors, [], 'the written item is a valid matrix item');
  assert.deepEqual(listClaims(fetchBus(b!)).map((c) => [c.opp, c.agent]), [['OPP-0002', 'builder-a']]);
  assert.doesNotMatch(run(a!, ['next']), /OPP-0002/, 'claimed: not offered to anyone else');

  const closed = run(b!, ['incident', 'close', id!, '--resolution', 'Rolled back the bad deploy', '--owner', 'ops', '--due', '2026-12-31'], BUILDER);
  assert.match(closed, new RegExp(`closed ${id}\\. Write-up: docs/incidents/\\d{4}-\\d{2}-\\d{2}-uptime\\.md \\(owner ops, due 2026-12-31\\); commit it in a PR`));
  const file = join(b!, /Write-up: (\S+)/.exec(closed)![1]!);
  assert.ok(existsSync(file));
  const text = readFileSync(file, 'utf8');
  for (const want of ['- **Owner:** ops', '- **Due:** 2026-12-31', 'Rolled back the bad deploy', RUN, RUN2]) assert.ok(text.includes(want), want);
  assert.match(run(b!, ['incident', 'close', id!, '--resolution', 'x'], BUILDER), /already closed/);
  assert.throws(() => run(b!, ['incident', 'close', '--check', 'uptime', '--resolution', 'x'], BUILDER), /no open incident for the uptime check/);
  assert.match(run(b!, ['incident', 'list'], BUILDER), /No open incidents/);
  assert.equal(listMessages(fetchBus(b!)).filter((m) => m.kind === 'blocker').length, 1, 'one message to the human for the whole incident');
});

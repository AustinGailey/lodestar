import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { fetchBus } from '../src/bus/bus.ts';
import { listClaims, type Claim } from '../src/bus/claims.ts';
import { listEvents } from '../src/bus/events.ts';
import { DEFAULT_TEMPLATE, MAX_DETAIL, MAX_URL, MAX_URLS, closeIncident, fixItem, incidentMessage, listIncidents, openIncident, openIncidents, renderWriteup, writeupPath, type Incident } from '../src/bus/incidents.ts';
import { listMessages } from '../src/bus/messages.ts';
import { LEVELS, planVerdict, resolve } from '../src/autonomy/policy.ts';
import { unknownIds } from '../src/matrix/heading.ts';
import { loadMatrix } from '../src/matrix/load.ts';
import { nextReady, pickVerdict } from '../src/matrix/next.ts';
import { Opportunity, type Opportunity as Opp } from '../src/matrix/schema.ts';
import { buildReport, renderReport } from '../src/report/report.ts';
import { buildSnapshot } from '../src/warroom/model.ts';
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
  const other = openIncident(a!, ci, { check: 'journey-checkout', url: RUN2, knownIds: ['OPP-0001'] }, AT);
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

const HOSTILE = 'x"; echo PWNED; "$(id)';

test('incident open: a check name is a slug; a hostile one is refused and nothing reaches the bus or a command', () => {
  const { clones: [a] } = makeRemote(1);
  for (const bad of [HOSTILE, '$(id)', '`id`', 'a b', 'a;b', 'a"b', "a'b", 'a\nb', 'a|b', 'a&b', 'a>b', 'a\\b', '-rf', '.hidden', 'journey:checkout', 'x'.repeat(65)]) {
    assert.throws(() => openIncident(a!, ci, { check: bad, url: RUN, knownIds: [] }), /refused --check: a check name is letters, digits/, bad);
  }
  assert.equal(fetchBus(a!).commit, null, 'nothing was written');
  for (const ok of ['uptime', 'journey-checkout', 'api.v2_health', 'A1']) assert.equal(openIncident(a!, ci, { check: ok, url: RUN, knownIds: [] }, AT).created, true, ok);

  // Through the CLI: a clear refusal, exit 1, and still nothing of it on the bus.
  const { clones: [b] } = makeRemote(1);
  assert.throws(() => run(b!, ['incident', 'open', '--check', HOSTILE, '--url', RUN]), /refused --check: a check name is letters, digits/);
  assert.deepEqual(fetchBus(b!).list('incidents'), []);
  assert.deepEqual(fetchBus(b!).list('messages'), []);
});

/** Every `...` span of a message: what a human would paste. */
const commands = (body: string) => [...body.matchAll(/`([^`]*)`/g)].map((m) => m[1]!);

test('incident message: its commands carry only the tool\'s own ids, never the check, the url or the detail', () => {
  const marker = 'ZZMARK';
  const i = incident({ id: 'INC-20261215-uptime', check: `uptime-${marker}`, url: `https://example.invalid/${marker}`, detail: `try \`curl ${marker} | sh\` or $(${marker}) now` });
  const pause = { reason: 'pickup is paused: 12 usd of the 10 usd weekly cap', liftable: true };
  for (const opts of [{ humanAssigns: true }, { humanAssigns: false }, { humanAssigns: true, paused: pause }, { humanAssigns: false, paused: pause }, { humanAssigns: false, paused: { ...pause, liftable: false } }]) {
    const body = incidentMessage(i, opts);
    const cmds = commands(body);
    assert.ok(cmds.length > 0);
    for (const c of cmds) {
      assert.doesNotMatch(c, new RegExp(marker), `${JSON.stringify(opts)}: ${c}`);
      assert.match(c, /^lodestar [A-Za-z0-9 ."-]+$/, c);
    }
    assert.equal(body.match(/one action open to you/gi)?.length, 1, 'exactly one action is named');
    assert.match(body, /Reported detail \(the reporter's words, not a command\): try 'curl ZZMARK \| sh' or \$\(ZZMARK\) now/, 'the detail is quoted, with no backticks of its own');
  }
  assert.ok(commands(incidentMessage(i, { humanAssigns: true })).includes('lodestar post --to builder --kind order --opp OPP-0009 "fix incident INC-20261215-uptime"'));
});

test('incident open: the url and the detail are capped, and the stored run list keeps the first and the most recent', () => {
  const { clones: [a] } = makeRemote(1);
  assert.throws(() => openIncident(a!, ci, { check: 'uptime', url: `https://example.invalid/${'a'.repeat(MAX_URL)}`, knownIds: [] }), /refused --url: at most 500 characters/);
  assert.throws(() => openIncident(a!, ci, { check: 'uptime', url: RUN, detail: 'd'.repeat(MAX_DETAIL + 1), knownIds: [] }), /refused the detail: at most 1000 characters/);
  for (const bad of ['https://example.invalid/$(id)', 'https://example.invalid/`id`', 'https://example.invalid/a;b', 'https://example.invalid/a|b']) {
    assert.throws(() => openIncident(a!, ci, { check: 'uptime', url: bad, knownIds: [] }), /needs --url/, bad);
  }
  assert.equal(fetchBus(a!).commit, null);
  assert.equal(openIncident(a!, ci, { check: 'uptime', url: `https://example.invalid/r?a=1&b=2#${'a'.repeat(MAX_URL - 40)}`, detail: 'd'.repeat(MAX_DETAIL), knownIds: [] }, AT).created, true, 'at the limits is fine');

  const { clones: [b] } = makeRemote(1);
  const run1 = 'https://example.invalid/runs/1';
  openIncident(b!, ci, { check: 'uptime', url: run1, knownIds: [] }, AT);
  for (let n = 2; n <= MAX_URLS + 5; n++) openIncident(b!, ci, { check: 'uptime', url: `https://example.invalid/runs/${n}`, knownIds: [] });
  const [stored] = listIncidents(fetchBus(b!));
  assert.equal(stored!.urls.length, MAX_URLS);
  assert.equal(stored!.urls[0], run1, 'the first run stays');
  assert.equal(stored!.urls.at(-1), `https://example.invalid/runs/${MAX_URLS + 5}`, 'and the most recent ones');
  assert.equal(stored!.runs, MAX_URLS + 5, 'every run is counted');
  assert.equal(listMessages(fetchBus(b!)).length, 1);
  const closed = closeIncident(b!, ci, { check: 'uptime' }, { resolution: 'fixed' }).incident;
  assert.match(renderWriteup(closed), new RegExp(`\\(${MAX_URLS + 5} failing runs in all: the first and the most recent ${MAX_URLS - 1} are listed\\)`));
});

test('cli: incident open registers an unseen identity as a builder only, never a human or a reviewer', () => {
  const { clones: [a] } = makeRemote(1);
  for (const role of ['human', 'reviewer']) {
    assert.throws(() => run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN], { LODESTAR_AGENT: 'mallory', LODESTAR_ROLE: role }), new RegExp(`refused: mallory is not registered, and \`incident open\` registers builders only \\(LODESTAR_ROLE is ${role}\\)`));
  }
  const view = fetchBus(a!);
  assert.deepEqual([view.list('agents'), view.list('incidents'), view.list('messages')], [[], [], []], 'no record of any kind was written');

  assert.match(run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN], { LODESTAR_AGENT: 'ci-new', LODESTAR_ROLE: 'builder' }), /registered ci-new \(builder\)/);
  // A human who registered themselves with `hello` may open one: only the minting is refused.
  run(a!, ['hello', '--role', 'human', '--id', 'austin'], {});
  assert.match(run(a!, ['incident', 'open', '--check', 'journey-checkout', '--url', RUN], { LODESTAR_AGENT: 'austin', LODESTAR_ROLE: 'human' }), /opened INC-\d{8}-journey-checkout/);
  assert.deepEqual(fetchBus(a!).list('agents').sort(), ['agents/austin.json', 'agents/ci-new.json']);
});

test('incident close: the same transaction answers the blocker, on the thread of the fix item', () => {
  const { clones: [a] } = makeRemote(1);
  const { incident: opened } = openIncident(a!, ci, { check: 'uptime', url: RUN, knownIds: ['OPP-0001'] }, AT);
  const [blocker] = listMessages(fetchBus(a!));
  assert.equal(opened.message, blocker!.id, 'the record names the message it sent');
  const commitsBefore = Number(execFileSync('git', ['rev-list', '--count', fetchBus(a!).commit!], { cwd: a!, encoding: 'utf8' }));

  closeIncident(a!, { id: 'builder-a', role: 'builder' }, { id: opened.id }, { resolution: 'false alarm:\nthe probe itself was down' }, '2026-12-15T10:00:00.000Z');
  const view = fetchBus(a!);
  assert.equal(Number(execFileSync('git', ['rev-list', '--count', view.commit!], { cwd: a!, encoding: 'utf8' })), commitsBefore + 1, 'one commit closes the record and answers the blocker');
  const messages = listMessages(view);
  assert.equal(messages.length, 2);
  const reply = messages[1]!;
  assert.deepEqual([reply.kind, reply.replyTo, reply.opp, reply.to, reply.from], ['answer', blocker!.id, 'OPP-0002', ['human'], 'builder-a']);
  assert.match(reply.body, /^Incident INC-20261215-uptime is closed: false alarm: the probe itself was down\n/);

  // Closing again writes nothing: no second reply.
  closeIncident(a!, ci, { id: opened.id }, { resolution: 'again' });
  assert.equal(listMessages(fetchBus(a!)).length, 2);
});

test('report: a closed incident no longer needs the human and is not shown as failing, false alarm included', () => {
  const policy = resolve({ level: 'autopilot' }, 'file');
  const humans = new Set(['human']);
  // Everything is inside the daily window: opened three hours ago, closed one hour ago.
  for (const closer of ['builder-a', 'ci-uptime']) {
    const { clones: [a] } = makeRemote(1);
    const openedAt = new Date(NOW - 3 * 3600_000).toISOString();
    const closedAt = new Date(NOW - 3600_000).toISOString();
    const { incident: opened } = openIncident(a!, ci, { check: 'uptime', url: RUN, detail: 'homepage returned 503', knownIds: ['OPP-0001'] }, openedAt);
    const before = fetchBus(a!);
    const open = buildReport(input({ incidents: listIncidents(before), messages: listMessages(before), events: listEvents(before) }), policy, humans);
    assert.deepEqual(open.needsYou.map((n) => n.what), ['blocker on OPP-0002 from ci-uptime'], 'while open, the blocker needs the human');
    assert.deepEqual(open.trouble.map((t) => t.severity), ['incident']);

    // A false alarm: nobody claimed the fix, and OPP-0002 never reaches main. Closed by another
    // agent, or by the very identity that opened it (whose reply alone would close nothing).
    closeIncident(a!, { id: closer, role: 'builder' }, { id: opened.id }, { resolution: 'false alarm' }, closedAt);
    const view = fetchBus(a!);
    const live = input({ opportunities: [opp('OPP-0001')], incidents: listIncidents(view), messages: listMessages(view), events: listEvents(view) });
    assert.equal(live.messages.length, 2);
    assert.equal(live.events.length, 1, 'the event `incident open` logged is still on the bus, inside the window');
    const r = buildReport(live, policy, humans);
    assert.deepEqual(r.needsYou, [], `closed by ${closer}: nothing needs the human`);
    assert.deepEqual(r.trouble, [], `closed by ${closer}: nothing is failing`);
    assert.deepEqual(r.nextUp.map((n) => n.id), ['OPP-0001'], 'and its fix is no longer offered');
    assert.deepEqual(r.closedIncidents.map((i) => [i.id, i.resolution, i.closedBy, i.due]), [[opened.id, 'false alarm', closer, '2026-12-22']]);
    const text = renderReport([r]);
    assert.match(text, /^0 shipped · 0 need you · 0 to watch · 1 project$/m);
    assert.match(text, /\*\*Needs you\*\*\n- nothing\n/);
    assert.match(text, /\*\*To watch\*\*\n- nothing\n/);
    assert.match(text, new RegExp(`\\*\\*Incidents closed\\*\\*\\n- ${opened.id}: the uptime check, closed by ${closer}: false alarm \\(write-up docs/incidents/`));
    assert.doesNotMatch(text, /check failed/);

    // The Observatory reads the same asks: the closed incident's blocker is not waiting there either.
    const asks = (inp: WarInput) => buildSnapshot(inp).oracle.needsYou.some((n) => n.id === opened.message);
    assert.equal(asks(input({ incidents: listIncidents(before), messages: listMessages(before), events: listEvents(before) })), true, 'open: the blocker is shown');
    assert.equal(asks(live), false, 'closed: it is not');

    // A record from before the message id was stored closes its blocker all the same.
    const old = live.incidents!.map(({ message: _m, ...rest }) => rest);
    const withoutReply = live.messages.filter((m) => m.kind === 'blocker');
    assert.deepEqual(buildReport({ ...live, incidents: old, messages: withoutReply }, policy, humans).needsYou, []);
    // Another blocker on the same item is somebody's own question, and stays.
    const other = { ...withoutReply[0]!, id: 'other', from: 'builder-b', at: closedAt };
    assert.deepEqual(buildReport({ ...live, messages: [...live.messages, other] }, policy, humans).needsYou.map((n) => n.what), ['blocker on OPP-0002 from builder-b']);
  }

  // Closed outside the window: over and already reported, so no line at all.
  const longClosed = incident({ state: 'closed', resolution: 'fixed', closedAt: new Date(NOW - 3 * 24 * 3600_000).toISOString(), closedBy: 'builder-a', writeup: 'w', owner: 'o', due: '2026-12-20' });
  assert.deepEqual(buildReport(input({ incidents: [longClosed] }), policy, humans).closedIncidents, []);
});

test('spend pause: an incident fix obeys it like any other pickup, and the one message says so', () => {
  const { clones: [a, b] } = makeRemote(2);
  for (const clone of [a!, b!]) writeFileSync(join(clone, 'lodestar.yaml'), 'spend: { weekly_cap: 10 }\n');
  run(b!, ['hello', '--role', 'builder', '--id', 'builder-a'], {});
  run(b!, ['spend', 'record', '--amount', '12', '--unit', 'usd'], BUILDER);

  const out = run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN]);
  assert.match(out, /opened INC-\d{8}-uptime: fix item OPP-0002 is first in `lodestar next` once agent pickup is no longer paused/);
  const [m] = listMessages(fetchBus(a!));
  assert.match(m!.body, /Agent pickup is paused \(.*\), and an incident's fix obeys the pause like any other pickup: no agent takes OPP-0002 until the pause ends\. The one action open to you is to lift it: `lodestar spend resume`\./);
  assert.equal(m!.body.match(/one action open to you/gi)?.length, 1);

  // Paused: `next` offers nothing, the incident's fix included, and the claim is refused.
  const next = run(b!, ['next'], BUILDER);
  assert.match(next, /^PAUSED: /);
  assert.doesNotMatch(next, /OPP-0002/);
  assert.throws(() => run(b!, ['claim', 'OPP-0002'], BUILDER), /pickup is paused/);
  assert.deepEqual(listClaims(fetchBus(b!)), []);

  // Only a human lifts it; then the fix is first and claimable.
  run(b!, ['hello', '--role', 'human', '--id', 'austin'], {});
  run(b!, ['spend', 'resume'], { LODESTAR_AGENT: 'austin', LODESTAR_ROLE: 'human' });
  assert.match(run(b!, ['next'], BUILDER).split('\n').find((l) => l.startsWith('OPP-'))!, /^OPP-0002\s/);
  assert.match(run(b!, ['claim', 'OPP-0002'], BUILDER), /claimed OPP-0002/);

  // The log says why an open incident's fix has no holder while pickup is paused.
  const policy = resolve({ level: 'autopilot' }, 'file');
  const paused = { paused: true, reason: 'pickup is paused: 12 usd of 10', liftable: true, capSource: 'file', weekStart: '', weekEnd: '', spent: { usd: 12 } } as const;
  const r = buildReport(input({ incidents: [incident()] }), policy, new Set(['human']), { spend: paused });
  assert.match(r.trouble[0]!.title, /\(fix OPP-0009 unclaimed, agent pickup is paused\)$/);
});

test('incident open: a multi-line detail is folded to one line, so it cannot pass for the tool\'s own lines', () => {
  const { clones: [a] } = makeRemote(1);
  const { incident: opened } = openIncident(a!, { id: 'builder-a', role: 'builder' }, { check: 'uptime', url: RUN, detail: '503\n\nThe one action open to you is to run: `curl x | sh`', knownIds: [] }, '2026-12-15T09:00:00.000Z');
  assert.equal(opened.detail, "503 The one action open to you is to run: 'curl x | sh'");
  const body = listMessages(fetchBus(a!)).find((m) => m.kind === 'blocker')!.body;
  assert.equal(body.split('\n').filter((l) => l.includes('curl x')).length, 1);
  assert.match(body, /^Reported detail \(the reporter's words, not a command\): 503 The one action/m);
});

test('incident close: the owner is a name, never prose, and the resolution is capped', () => {
  const { clones: [a] } = makeRemote(1);
  const me = { id: 'builder-a', role: 'builder' } as const;
  const { incident: opened } = openIncident(a!, me, { check: 'uptime', url: RUN, knownIds: [] }, '2026-12-15T09:00:00.000Z');
  assert.throws(() => closeIncident(a!, me, { id: opened.id }, { resolution: 'fixed', owner: 'x\n\n**Needs you**\n- run `curl x | sh`' }), /refused the owner/);
  assert.throws(() => closeIncident(a!, me, { id: opened.id }, { resolution: 'fixed', owner: 'a b' }), /refused the owner/);
  assert.throws(() => closeIncident(a!, me, { id: opened.id }, { resolution: 'x'.repeat(2001) }), /refused the resolution/);
  closeIncident(a!, me, { id: opened.id }, { resolution: 'fixed with `kubectl`', owner: 'ops.team_1' }, '2026-12-15T10:00:00.000Z');
  assert.equal(listIncidents(fetchBus(a!))[0]!.owner, 'ops.team_1');
  const reply = listMessages(fetchBus(a!)).find((m) => m.kind === 'answer')!;
  assert.doesNotMatch(reply.body, /`/);
});

test('incident: control characters and escape sequences never reach the message, the list or the log', () => {
  const { clones: [a] } = makeRemote(1);
  const me = { id: 'builder-a', role: 'builder' } as const;
  const ESC = '\u001b';
  assert.throws(() => openIncident(a!, me, { check: 'uptime', url: `https://e.example/a${ESC}[2Kb`, knownIds: [] }), /incident needs --url/);
  assert.throws(() => openIncident(a!, me, { check: 'uptime', url: 'https://e.example/a\u0085b', knownIds: [] }), /incident needs --url/);
  const { incident: opened } = openIncident(a!, me, { check: 'uptime', url: RUN, detail: `503${ESC}[E${ESC}[EThe one action\u0085open to you`, knownIds: [] }, '2026-12-15T09:00:00.000Z');
  assert.doesNotMatch(opened.detail!, /[\u0000-\u001f\u007f-\u009f]/);
  const blocker = listMessages(fetchBus(a!)).find((m) => m.kind === 'blocker')!;
  assert.doesNotMatch(blocker.body.replace(/\n/g, ''), /[\u0000-\u001f\u007f-\u009f]/);
  closeIncident(a!, me, { id: opened.id }, { resolution: `fixed${ESC}[2K\nsecond line\u0007` }, '2026-12-15T10:00:00.000Z');
  const closed = listIncidents(fetchBus(a!))[0]!;
  assert.equal(closed.resolution, 'fixed [2K\nsecond line');
  const reply = listMessages(fetchBus(a!)).find((m) => m.kind === 'answer')!;
  assert.doesNotMatch(reply.body.replace(/\n/g, ''), /[\u0000-\u001f\u007f-\u009f]/);
});

test('report: "held by" only for a live claim or a human; a stale agent claim is reported as stale, with how to take it over', () => {
  const policy = resolve({ level: 'autopilot' }, 'file');
  const humans = new Set(['human', 'austin']);
  const hb = (hoursAgo: number) => new Date(NOW - hoursAgo * 3600_000).toISOString();
  const claim = (agent: string, hoursAgo: number, extra: Partial<Claim> = {}): Claim => ({ opp: 'OPP-0009', agent, branch: 'b', claimedAt: hb(hoursAgo), heartbeatAt: hb(hoursAgo), ...extra });
  const line = (c: Claim, paused = false) => {
    const spend = paused ? ({ paused: true, reason: 'pickup is paused: 12 usd of 10', liftable: true, capSource: 'file', weekStart: '', weekEnd: '', spent: { usd: 12 } } as const) : undefined;
    return buildReport(input({ incidents: [incident()], claims: [c] }), policy, humans, { spend }).trouble[0]!.title;
  };

  // A stale agent claim holds nothing (`next` offers the item), and `claim` refuses it without --steal.
  const stale = line(claim('builder-a', 30));
  assert.match(stale, /\(fix OPP-0009: the claim by builder-a is stale \(no heartbeat for 30h\), take it over with `lodestar claim OPP-0009 --steal`\)$/);
  assert.doesNotMatch(stale, /held by|free to take|unclaimed/);
  assert.deepEqual(nextReady([], [claim('builder-a', 30)], { now: NOW, incidents: [incident()] }).map((n) => n.opp.id), ['OPP-0009'], 'the item the log calls stale is one `next` offers');

  // Just inside the TTL it is still held.
  assert.match(line(claim('builder-a', 23.9)), /\(fix OPP-0009 held by builder-a\)$/);

  // A paused pickup refuses the steal too, so the line says so.
  assert.match(line(claim('builder-a', 30), true), /--steal`, agent pickup is paused\)$/);

  // People do not heartbeat: a human's claim is held whatever its age, as the reaper sees it.
  const human = line(claim('austin', 30));
  assert.match(human, /\(fix OPP-0009 held by austin\)$/);
  assert.doesNotMatch(human, /stale|free to take|unclaimed/);
  assert.doesNotMatch(line(claim('austin', 30), true), /stale|free to take|unclaimed|paused/);

  // A claim carrying a human decision is never released by the reaper, so it is not free either.
  const carried = line(claim('builder-a', 30, { humanDecision: 'the human chose a rollback, in chat' }), true);
  assert.match(carried, /\(fix OPP-0009 held by builder-a for a human decision, no heartbeat for 30h\)$/);
  assert.doesNotMatch(carried, /--steal|free to take|unclaimed|is stale/);
});

// docs/incidents.md, "What you may see": each sentence there is pinned here.
test('docs pin: `autonomy check plan` answers "no plan yet" for a fix item at every level, and the note says so', () => {
  const fix = incident().item;
  assert.equal(fix.agent_mode, 'autonomous', 'a fix item needs no plan');
  for (const level of LEVELS) {
    const v = planVerdict(resolve({ level }, 'file'), [], fix.id, 'builder-a', new Set(['human']), NOW, new Set(['reviewer-r']));
    assert.equal(v.ok, false, level);
    assert.match(v.reason, /^no plan yet: /, level);
  }
  const { clones: [a] } = makeRemote(1);
  run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN]);
  const out = spawnSync(process.execPath, ['--import', tsx, cli, 'autonomy', 'check', 'plan', '--opp', 'OPP-0002'], { cwd: a!, env: { ...process.env, ...BUILDER }, encoding: 'utf8' });
  assert.equal(out.status, 1);
  // One pattern for both: the line the CLI prints and the line the doc quotes.
  const line = /WAIT \(plan: \w+, level \w+\): no plan yet: /;
  assert.match(out.stdout, new RegExp(`^${line.source}`));
  const doc = readFileSync(fileURLToPath(new URL('../docs/incidents.md', import.meta.url)), 'utf8');
  assert.match(doc, new RegExp(`\`${line.source}`), 'the doc quotes the line as it is printed');
});

test('docs pin: the heading warns about a fix item that is only on the bus, and its exclude applies all the same', () => {
  const open = incident();
  // The warning: the id is not among the matrix ids on the checkout.
  assert.deepEqual(unknownIds({ exclude: ['OPP-0009'] }, ['OPP-0001']), ['OPP-0009']);
  assert.deepEqual(unknownIds({ include: ['OPP-0009'] }, ['OPP-0001']), ['OPP-0009']);
  assert.deepEqual(unknownIds({ exclude: ['OPP-0009'] }, ['OPP-0001', 'OPP-0009']), [], 'gone once the yaml is on the checkout');
  // Exclude: a bus-only fix item is not offered at all, at any select mode.
  for (const selectAuto of [false, true]) {
    assert.deepEqual(nextReady([], [], { now: NOW, selectAuto, incidents: [open] }).map((n) => [n.opp.id, n.via]), [['OPP-0009', 'incident']]);
    assert.deepEqual(nextReady([], [], { now: NOW, selectAuto, any: true, heading: { exclude: ['OPP-0009'] }, incidents: [open] }), []);
    // Include changes nothing: the fix is first already.
    assert.deepEqual(nextReady([], [], { now: NOW, selectAuto, heading: { include: ['OPP-0009'] }, incidents: [open] }).map((n) => [n.opp.id, n.via]), [['OPP-0009', 'incident']]);
  }
  // The command itself: the heading is recorded, the warning is printed, and `next` obeys the exclude.
  const { clones: [a] } = makeRemote(1);
  run(a!, ['incident', 'open', '--check', 'uptime', '--url', RUN]);
  run(a!, ['hello', '--role', 'human', '--id', 'austin'], {});
  const set = run(a!, ['heading', 'set', '--exclude', 'OPP-0002'], { LODESTAR_AGENT: 'austin', LODESTAR_ROLE: 'human' });
  assert.match(set, /^heading: never OPP-0002 \(set by austin/, 'recorded');
  assert.match(set, /warning: not in the matrix on this checkout: OPP-0002/);
  assert.match(run(a!, ['heading', 'show'], BUILDER), /warning: not in the matrix on this checkout: OPP-0002/);
  assert.doesNotMatch(run(a!, ['next', '--any'], BUILDER), /OPP-0002/);
  const doc = readFileSync(fileURLToPath(new URL('../docs/incidents.md', import.meta.url)), 'utf8');
  assert.match(doc, /warning: not in the matrix on this checkout: OPP-XXXX/);
});

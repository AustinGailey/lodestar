/**
 * The static Matrix dashboard (`lodestar dashboard --out FILE`): what the page holds, what it never
 * holds, and that it is one self-contained file with no script and no request.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { AgentRecord } from '../src/bus/agents.ts';
import type { Claim } from '../src/bus/claims.ts';
import { layoutGraph, NODE_H, NODE_W } from '../src/dashboard/layout.ts';
import { agentLabels, buildDashboard, coarseAge, type DashboardInputs } from '../src/dashboard/model.ts';
import { CSP, renderDashboard } from '../src/dashboard/render.ts';
import { ticks } from '../src/dashboard/svg.ts';
import { anchorId, clean, esc, html } from '../src/dashboard/text.ts';
import { CSS, PALETTE, TYPE, type Palette } from '../src/dashboard/theme.ts';
import { git } from '../src/git.ts';
import { PILLAR_FILL } from '../src/matrix/graph.ts';
import { PILLARS, type Opportunity as Opp } from '../src/matrix/schema.ts';
import { Sprint, buildBurndown, type History } from '../src/matrix/sprint.ts';
import { buildMatcher } from '../src/privacy/privacy.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

// The caller's identity, private name list and git location must not reach these tests.
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;
delete process.env.LODESTAR_PRIVATE_NAMES;
process.env.LODESTAR_PRIVATE_NAMES_FILE = '';
process.env.HOME = join(fileURLToPath(new URL('.', import.meta.url)), 'no-such-home');
for (const key of Object.keys(process.env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|PREFIX)$/.test(key)) delete process.env[key];

function run(cwd: string, args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const DAY = '2026-12-15';
const NOW = Date.parse(`${DAY}T23:59:59.999Z`);
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();

const opp = (id: string, over: Partial<Opp> = {}): Opp => ({
  id,
  title: `Item ${id}`,
  type: 'build',
  pillar: 'risks-opportunities',
  status: 'scored',
  summary: 'SUMMARY-TEXT',
  source: ['SOURCE-TEXT'],
  scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3, toil_hours_per_week: 0 },
  depends_on: [],
  agent_mode: 'autonomous',
  acceptance: ['ACCEPTANCE-TEXT'],
  ...over,
});
const done = (id: string, on: string, over: Partial<Opp> = {}) => opp(id, { status: 'done', actuals: { effort: 2, completed_at: `${on}T12:00:00Z`, notes: 'ACTUALS-NOTE' }, ...over });
const claim = (id: string, agent: string, beat = 1, over: Partial<Claim> = {}): Claim => ({ opp: id, agent, branch: `opp/${id}-BRANCH-NAME`, claimedAt: hoursAgo(beat + 5), heartbeatAt: hoursAgo(beat), ...over });
const agent = (id: string, role: AgentRecord['role'], seen = 1, over: Partial<AgentRecord> = {}): AgentRecord => ({ id, role, startedAt: hoursAgo(seen + 50), lastSeenAt: hoursAgo(seen), readCursor: 'c'.repeat(40), ...over });

const ITEMS: Opp[] = [
  done('OPP-0001', '2026-12-01', { pillar: 'existing-systems' }),
  done('OPP-0002', '2026-12-09', { pillar: 'governance' }),
  opp('OPP-0003', { depends_on: ['OPP-0001'], pillar: 'golden-path', status: 'selected', milestone: 'M2' }),
  opp('OPP-0004', { depends_on: ['OPP-0003'], pillar: 'security-stability' }),
  opp('OPP-0005', { depends_on: ['OPP-0004', 'elsewhere/OPP-0001'], status: 'candidate', scores: undefined, pillar: 'agility-accessibility' }),
  opp('OPP-0006', { scores: { value: 9, time_criticality: 9, risk_reduction: 9, feasibility: 8, effort: 1, toil_hours_per_week: 0 } }),
  opp('OPP-0007'),
  opp('OPP-0008', { status: 'rejected' }),
];
const BUS = {
  claims: [claim('OPP-0003', 'builder-a1'), claim('OPP-0004', 'builder-b2', 30), claim('OPP-0001', 'builder-a1')],
  agents: [agent('builder-a1', 'builder'), agent('builder-b2', 'builder', 30), agent('reviewer-c3', 'reviewer', 2)],
};
const SPRINT = Sprint.parse({ id: 'SPRINT-01', status: 'accepted', start: '2026-12-08', end: '2026-12-21', goal: 'Ship the first three', items: ['OPP-0002', 'OPP-0003', 'OPP-0004'], decision: { by: 'DECIDER-ID', on: '2026-12-07', note: 'DECISION-NOTE' } });
const HISTORY: History = { commit: 'abcdef0123456789abcdef0123456789abcdef01', shallow: false, items: [{ id: 'OPP-0002', points: 3, doneOn: '2026-12-09' }, { id: 'OPP-0003', points: 3, doneOn: null }, { id: 'OPP-0004', points: 3, doneOn: null }] };
const withSprint = (): DashboardInputs['sprint'] => ({ sprint: SPRINT, burndown: buildBurndown(SPRINT, HISTORY, DAY) });
const inputs = (over: Partial<DashboardInputs> = {}): DashboardInputs => ({ opps: ITEMS, bus: BUS, sprint: withSprint(), ...over });
const page = (over: Partial<DashboardInputs> = {}, now = NOW) => renderDashboard(buildDashboard(inputs(over), now));

/** The page without its stylesheet: what is left is markup and data. */
const body = (out: string) => out.replace(/<style>[\s\S]*?<\/style>/, '');
/** Every tag of the page. Data cannot add one: its angle brackets are escaped. */
const tags = (out: string) => body(out).match(/<[^>]+>/g) ?? [];
const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;

// ── What the page holds ────────────────────────────────────────────────────────────────────────

test('dashboard: one page with the ranked matrix, the dependency map, the burndown, the velocity trend, and agents and claims', () => {
  const out = page();
  assert.ok(out.startsWith('<!doctype html>\n<html lang="en">'));
  assert.equal(count(out, /<h1/g), 1);
  for (const id of ['matrix', 'map', 'burndown', 'velocity', 'agents']) {
    assert.ok(out.includes(`<section class="card" id="${id}" aria-labelledby="${id}-h">`), id);
    assert.ok(out.includes(`<a href="#${id}">`), `nav link to ${id}`);
  }
  // Ranked: highest WSJF first, closed items left out.
  const rows = [...out.matchAll(/<tr id="opp-(OPP-\d{4})">/g)].map((m) => m[1]);
  assert.deepEqual(rows, ['OPP-0006', 'OPP-0003', 'OPP-0004', 'OPP-0007', 'OPP-0005']);
  assert.ok(out.includes('Blocked by <a href="#opp-OPP-0003">OPP-0003</a>'));
  assert.ok(out.includes('Blocked by <a href="#opp-OPP-0004">OPP-0004</a>, 1 item in another project'), 'a cross-project dependency is counted, never named');
  assert.ok(!out.includes('elsewhere'));
  // Key numbers.
  const model = buildDashboard(inputs(), NOW);
  assert.deepEqual(model.stats, { open: 5, ready: 3, blocked: 2, done: 2, claimed: 2, pointsPerWeek: 0.5, weeks: 8, sprint: { id: 'SPRINT-01', remaining: 6, scope: 9 } });
  for (const label of ['Open items', 'Ready', 'Claimed', 'Estimated velocity', 'Sprint remaining']) assert.ok(out.includes(`<p class="tile-label">${label}</p>`), label);
  // Charts carry a table as their text alternative.
  assert.ok(out.includes('<summary>Burndown as a table</summary>') && out.includes('<summary>Velocity as a table</summary>'));
  assert.ok(out.includes('<th scope="row">2026-12-09</th><td class="num">6</td>'), 'the burndown table has the day the item finished');
  assert.ok(out.includes('Goal: Ship the first three'));
  // Agents and claims; a leftover claim on a finished item is ignored.
  assert.ok(out.includes('2 of 3 agents live: seen within the last 24 hours'));
  assert.equal(count(out, /class="flag">stale</g), 3, 'the stale claim is marked in the table row, its phone line and the agents table');
});

test('dashboard: the map draws only items with a dependency arrow, and says how many open items it leaves out', () => {
  const out = page();
  const drawn = [...out.matchAll(/<text class="n-id" x="12" y="23">(OPP-\d{4})<\/text>/g)].map((m) => m[1]);
  assert.deepEqual(drawn, ['OPP-0001', 'OPP-0003', 'OPP-0004', 'OPP-0005'], 'the same node set as `lodestar graph`, less the items with no arrow');
  assert.ok(out.includes('2 open items have no dependency arrow and are not drawn: see the <a href="#matrix">ranked matrix</a>.'));
  assert.equal(count(out, /<path class="edge blocking"/g), 2);
  assert.equal(count(out, /<path class="edge met"/g), 1);
  assert.ok(out.includes('<g class="node p-golden-path s-selected claimed">') && out.includes('<g class="node p-security-stability s-scored stale">'));
  const one = page({ opps: [opp('OPP-0001'), opp('OPP-0002', { depends_on: ['OPP-0001'] }), opp('OPP-0003')] });
  assert.ok(one.includes('1 open item has no dependency arrow and is not drawn'));
  const none = page({ opps: [opp('OPP-0001')] });
  assert.ok(none.includes('No open item has a dependency to draw.') && !none.includes('class="map"'));
});

test('dashboard: with the bus not read the page still renders and says so; with no sprint there is a note, not a chart', () => {
  const noBus = page({ bus: null });
  assert.ok(noBus.includes('<p class="empty">Bus not read; claims and agents not shown.</p>'));
  assert.ok(noBus.includes('<p class="tile-note">bus not read</p>'));
  assert.ok(!noBus.includes('builder-a1'));
  const noSprint = page({ sprint: { note: 'No sprint file yet, so there is no burndown to show.' } });
  assert.ok(noSprint.includes('<p class="empty">No sprint file yet, so there is no burndown to show.</p>'));
  assert.ok(!noSprint.includes('burndown-title') && noSprint.includes('no sprint to show'));
  const empty = page({ opps: [], bus: { claims: [], agents: [] }, sprint: { note: 'none' } });
  assert.ok(empty.includes('No open items.') && empty.includes('No agent has registered on the bus.'));
  // 90 items in one chain and a wide fan: it renders, and every row is there.
  const many = Array.from({ length: 90 }, (_, i) => opp(`OPP-${String(i + 1).padStart(4, '0')}`, { depends_on: i % 3 === 0 && i > 0 ? [`OPP-${String(i).padStart(4, '0')}`] : [] }));
  assert.equal(count(page({ opps: many }), /<tr id="opp-OPP-\d{4}">/g), 90);
});

// ── No script, no request, one escaping path ───────────────────────────────────────────────────

test('dashboard: no script, no event handler, no style attribute, no link but #anchors, and the exact CSP line', () => {
  const out = page();
  assert.equal(CSP, `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`);
  assert.ok(out.includes(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`));
  assert.ok(!/<script/i.test(out), 'no script element');
  assert.ok(tags(out).length > 100 && tags(out).every((t) => !/\son[a-z]+\s*=/i.test(t)), 'no on*= attribute');
  assert.ok(!/\sstyle\s*=/i.test(out), 'no style attribute');
  assert.equal(count(out, /<style>/g), 1);
  const hrefs = [...out.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
  assert.ok(hrefs.length > 5 && hrefs.every((h) => /^#[A-Za-z0-9_-]+$/.test(h)), 'every link is an #anchor');
  const ids = new Set([...out.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]!));
  for (const h of hrefs) assert.ok(ids.has(h.slice(1)), `${h} points at an element of the page`);
  for (const banned of ['http:', 'https:', '//', 'url(', '@import', 'src=', '<link', '<img', '<iframe', '<object', '<embed', '<form', '<base', 'javascript:', 'xlink']) assert.ok(!out.includes(banned), `no "${banned}"`);
});

test('dashboard: hostile titles, agent ids and goals appear only cleaned and escaped, in text, attributes and SVG', () => {
  const evil = '"><img src=x onerror=alert(1)></style><script>alert(2)</script>';
  const tricky = `Tidy@ZWSP@ up @RLO@gnp.exe@NUL@ ' & \`x\`${'\n'}javascript:alert(3)`.replace('@ZWSP@', String.fromCharCode(0x200b)).replace('@RLO@', String.fromCharCode(0x202e)).replace('@NUL@', String.fromCharCode(0));
  const opps = [opp('OPP-0001', { title: evil, milestone: '<b>M</b>' }), opp('OPP-0002', { title: tricky, depends_on: ['OPP-0001'] })];
  const hostileSprint = Sprint.parse({ id: 'SPRINT-01', status: 'draft', start: '2026-12-08', end: '2026-12-10', goal: '<svg onload=alert(4)>', items: ['OPP-0001'] });
  const out = page({
    opps,
    bus: { claims: [claim('OPP-0001', '<i>x</i>"onmouseover="y'), claim('OPP-0002', 'builder-ok')], agents: [agent('<i>x</i>"onmouseover="y', 'builder'), agent('builder-ok', 'builder')] },
    sprint: { sprint: hostileSprint, burndown: buildBurndown(hostileSprint, { commit: 'a'.repeat(40), shallow: false, items: [{ id: 'OPP-0001', points: 3, doneOn: null }] }, DAY) },
  });
  const b = body(out);
  assert.ok(!/<script|<img|<i>|<b>|<svg onload/i.test(b), 'no element came from data');
  assert.ok(tags(b).every((t) => !/\son[a-z]+\s*=/i.test(t)), 'no handler came from data');
  assert.equal(count(out, /<\/style>/g), 1, 'data cannot close the stylesheet');
  assert.ok(b.includes('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&lt;/style&gt;&lt;script&gt;alert(2)&lt;/script&gt;'));
  assert.ok(b.includes('&lt;svg onload=alert(4)&gt;') && b.includes('&lt;b&gt;M&lt;/b&gt;') && b.includes('&lt;i&gt;x&lt;/i&gt;&quot;onmouseover=&quot;y'));
  // Zero-width, direction-override and control characters are gone; the line break is a space.
  assert.ok(b.includes('Tidy up gnp.exe &#39; &amp; `x` javascript:alert(3)'));
  for (const code of [0x200b, 0x202e, 0]) assert.ok(!out.includes(String.fromCharCode(code)));
  // In the SVG too: the title of a node is the same escaped text, cut to fit its box.
  assert.ok(/<svg class="map"[\s\S]*&quot;&gt;&lt;img src=x onerror[\s\S]*<\/svg>/.test(b));
});

test('dashboard text: clean() and esc() are the one path, and ids in id= and anchors are reduced', () => {
  assert.equal(esc(`<a href="x" title='y'>&`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;');
  assert.equal(clean('  a\t\n b  '), 'a b');
  assert.equal([...clean('x'.repeat(500))].length, 300);
  assert.equal(anchorId('OPP-0001"><x y=z'), 'OPP-0001xyz');
  assert.equal(html`<p title="${'"'}">${'<'}${[html`<b>${'&'}</b>`, html`<i></i>`]}${null}${7}</p>`.markup, '<p title="&quot;">&lt;<b>&amp;</b><i></i>7</p>');
  // The renderers build markup only with the tag: the stylesheet and the CSP constant are the two exceptions, both constants.
  const render = read('src/dashboard/render.ts');
  const svg = read('src/dashboard/svg.ts');
  assert.deepEqual(render.match(/new Safe\([^)]*\)/g), ['new Safe(CSS)', 'new Safe(CSP)']);
  assert.ok(!svg.includes('new Safe('));
  for (const [name, text] of [['render.ts', render], ['svg.ts', svg]] as const) {
    assert.ok(!/\.markup\s*\+|\+\s*[\w.]+\.markup/.test(text), `${name} never joins markup by hand`);
    assert.ok(!/(?<![\w$])`<|return `|\(`</.test(text.replace(/html`/g, 'TAG')), `${name} has no untagged markup template`);
  }
});

// ── People, and what is never embedded ─────────────────────────────────────────────────────────

test('dashboard: a human is shown as "human", an id with an @ by its role, any other id as it is', () => {
  assert.deepEqual([...agentLabels([agent('zoe', 'human'), agent('adam', 'human'), agent('pat@example.invalid', 'reviewer'), agent('builder-a1', 'builder')], ['lone@example.invalid', 'builder-zz'])], [['adam', 'human 1'], ['zoe', 'human 2'], ['pat@example.invalid', 'reviewer'], ['builder-a1', 'builder-a1'], ['lone@example.invalid', 'agent'], ['builder-zz', 'builder-zz']]);
  assert.equal(agentLabels([agent('zoe', 'human')]).get('zoe'), 'human');
  const out = page({ bus: { claims: [claim('OPP-0003', 'zoe'), claim('OPP-0006', 'pat@example.invalid')], agents: [agent('zoe', 'human'), agent('pat@example.invalid', 'builder')] } });
  assert.ok(!out.includes('zoe') && !out.includes('pat@') && !out.includes('example.invalid') && !body(out).includes('@'));
  assert.ok(out.includes('<span class="id">human</span>') && out.includes('<span class="id">builder</span>'));
});

test('dashboard: notes, decisions, summaries, sources, branches, commits, cursors and paths are not in the page', () => {
  const out = page({
    bus: {
      claims: [claim('OPP-0003', 'builder-a1', 1, { note: 'CLAIM-NOTE', humanDecision: 'HUMAN-DECISION' })],
      agents: [agent('builder-a1', 'builder', 1, { note: 'AGENT-NOTE' })],
    },
  });
  for (const secret of ['CLAIM-NOTE', 'HUMAN-DECISION', 'AGENT-NOTE', 'DECISION-NOTE', 'DECIDER-ID', 'SUMMARY-TEXT', 'SOURCE-TEXT', 'ACCEPTANCE-TEXT', 'ACTUALS-NOTE', 'BRANCH-NAME', 'abcdef0123456789', 'c'.repeat(40), process.cwd(), 'opp/']) assert.ok(!out.includes(secret), secret);
  assert.ok(!/[0-9a-f]{12,}/.test(body(out)), 'nothing that looks like a commit hash');
  // The model itself carries none of it, so no renderer can leak it.
  const model = JSON.stringify(buildDashboard(inputs(), NOW));
  for (const secret of ['DECISION-NOTE', 'DECIDER-ID', 'SUMMARY-TEXT', 'BRANCH-NAME', 'abcdef0123456789']) assert.ok(!model.includes(secret), secret);
});

test('dashboard: with a private-names list, titles, goals, milestones and agent ids are masked; with an unreadable list they are left out', () => {
  const matcher = buildMatcher(['Zephyrine'])!;
  const opps = [opp('OPP-0001', { title: 'Port zephy@ZWSP@rine billing', milestone: 'Zephyrine launch' }), opp('OPP-0002', { title: 'A public title', depends_on: ['OPP-0001'] })];
  opps[0]!.title = opps[0]!.title.replace('@ZWSP@', String.fromCharCode(0x200b));
  const s = Sprint.parse({ id: 'SPRINT-01', status: 'draft', start: '2026-12-08', end: '2026-12-10', goal: 'Win Zephyrine over', items: ['OPP-0001'] });
  const over: Partial<DashboardInputs> = { opps, bus: { claims: [claim('OPP-0001', 'zephyrine-bot')], agents: [agent('zephyrine-bot', 'builder')] }, sprint: { sprint: s, burndown: buildBurndown(s, { commit: 'a'.repeat(40), shallow: false, items: [{ id: 'OPP-0001', points: 3, doneOn: null }] }, DAY) } };
  const masked = page({ ...over, privacy: matcher });
  assert.ok(!/zephy/i.test(masked), 'the name is gone, even when a zero-width character was hidden inside it');
  assert.ok(masked.includes('***') && masked.includes('A public title'));
  const closed = page({ ...over, privacy: 'unreadable' });
  assert.ok(!/zephy/i.test(closed) && !closed.includes('A public title') && !closed.includes('Win '), 'fail closed: no title, goal, milestone or agent id at all');
  assert.ok(closed.includes('(title withheld)') && closed.includes('<span class="id">builder</span>'));
  assert.ok(closed.includes('OPP-0001') && closed.includes('SPRINT-01'), 'ids and numbers are still there');
  assert.ok(/zephy/i.test(page(over)), 'with no list configured nothing is masked');
});

// ── Time ───────────────────────────────────────────────────────────────────────────────────────

test('dashboard: one `now` drives every age and state, ages are coarse, and the same inputs give the same bytes', () => {
  assert.equal(page(), page());
  assert.equal(coarseAge(hoursAgo(0.5), NOW), 'under 1 hour');
  assert.equal(coarseAge(hoursAgo(1.9), NOW), '1 hour');
  assert.equal(coarseAge(hoursAgo(47.5), NOW), '47 hours');
  assert.equal(coarseAge(hoursAgo(49), NOW), '2 days');
  assert.equal(coarseAge(new Date(NOW + 3600_000).toISOString(), NOW), 'under 1 hour', 'a time after `now` is not negative');
  assert.equal(coarseAge('not a time', NOW), 'unknown');
  const out = page();
  assert.ok(out.includes(`generated ${DAY}`) && !/\d\d:\d\d/.test(body(out)), 'only the day is printed, never a time of day');
  // Two days later, with the same bus: the live claim is stale and both agents are no longer live.
  const later = buildDashboard(inputs(), NOW + 48 * 3600_000);
  assert.equal(later.day, '2026-12-17');
  assert.ok(later.rows.every((r) => !r.holder || r.holder.stale));
  assert.ok(later.agents.every((a) => !a.live));
  assert.equal(later.rows.find((r) => r.id === 'OPP-0003')!.holder!.age, '2 days');
  // Minutes do not change the page.
  const earlier = NOW - 5 * 3600_000;
  assert.equal(page({}, earlier + 20 * 60_000), page({}, earlier));
});

// ── Phone and accessibility ────────────────────────────────────────────────────────────────────

test('dashboard: built for a phone and for assistive technology', () => {
  const out = page();
  assert.ok(out.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
  // Every scroll region can be reached and is named.
  const regions = [...out.matchAll(/<div class="scroll"([^>]*)>/g)].map((m) => m[1]!);
  assert.equal(regions.length, 3);
  for (const attrs of regions) assert.ok(/ tabindex="0" role="region" aria-label="[^"]+"/.test(attrs), attrs);
  // Each SVG that carries meaning is an image named by its title and desc; the axis strips are hidden.
  for (const name of ['map', 'burndown', 'velocity']) {
    assert.ok(new RegExp(`<svg [^>]*role="img" aria-labelledby="${name}-title ${name}-desc"`).test(out), name);
    assert.ok(out.includes(`<title id="${name}-title">`) && out.includes(`<desc id="${name}-desc">`), name);
  }
  const top = [...out.matchAll(/<svg (?!x=)([^>]*)>/g)].map((m) => m[1]!);
  assert.ok(top.every((a) => a.includes('role="img"') || a.includes('aria-hidden="true"')));
  // The map keeps its natural size: width and height in pixels, equal to its viewBox.
  const m = /<svg class="map"[^>]* width="(\d+)" height="(\d+)" viewBox="0 0 (\d+) (\d+)"/.exec(out)!;
  assert.ok(m[1] === m[3] && m[2] === m[4]);
  // Tables stay tables: captions, column and row headers, and no cell turned into a block.
  assert.equal(count(out, /<caption>/g), 2);
  assert.ok(count(out, /<th scope="col"/g) >= 15 && count(out, /<th scope="row"/g) >= 8);
  assert.ok(!/(^|[},\s])(td|th|tr|tbody|thead|table)[^{}]*\{[^}]*display:\s*(block|flex|grid)/m.test(CSS), 'no table part is given another display');
  assert.ok(!/\.(c2|detail)[^{}]*\{[^}]*display:\s*(flex|grid)/.test(CSS));
  // Body text is 16px at every width, and nothing has a fixed width a 360px screen cannot hold.
  assert.equal(TYPE.body, 16);
  assert.ok(CSS.includes(`font:${TYPE.body}px/1.5 system-ui`));
  assert.ok(!/font-size:\s*(?:[0-9]|1[0-2])(?:\.\d+)?px/.test(CSS), 'no text under 13px');
  const widths = [...CSS.matchAll(/(?:^|[;{\s])(?:min-)?width:\s*(\d+)px/g)].map((w) => Number(w[1]));
  assert.ok(widths.every((w) => w <= 328), `fixed widths: ${widths.join(', ')}`);
  assert.ok(CSS.includes('@media (max-width:640px)') && CSS.includes('@media (prefers-color-scheme:dark)'));
  assert.ok(!/gradient|box-shadow|animation|transition|@font-face/.test(CSS), 'no gradients, shadows, animation or fonts to fetch');
});

/** WCAG 2 relative luminance and contrast ratio. */
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

test('dashboard: light and dark palettes meet WCAG AA: 4.5:1 for text, 3:1 for marks that carry meaning', () => {
  assert.deepEqual(PALETTE.light.pillar, PILLAR_FILL, 'the light pillar fills are the ones `lodestar graph` uses');
  for (const [mode, p] of Object.entries(PALETTE) as [string, Palette][]) {
    for (const [name, fg, bg] of [['ink on surface', p.ink, p.surface], ['ink on page', p.ink, p.bg], ['muted on surface', p.muted, p.surface], ['muted on page', p.muted, p.bg], ['accent text on surface', p.accent, p.surface]] as const) {
      assert.ok(contrast(fg, bg) >= 4.5, `${mode}: ${name} is ${contrast(fg, bg).toFixed(2)}:1`);
    }
    for (const k of PILLARS) {
      assert.ok(contrast(p.pillarInk, p.pillar[k]) >= 4.5, `${mode}: text on ${k} is ${contrast(p.pillarInk, p.pillar[k]).toFixed(2)}:1`);
      // A claimed or selected border sits between the pillar fill and the surface.
      assert.ok(contrast(p.accent, p.pillar[k]) >= 3, `${mode}: accent on ${k} is ${contrast(p.accent, p.pillar[k]).toFixed(2)}:1`);
    }
    for (const [name, mark] of [['series', p.series], ['accent', p.accent], ['strong border', p.strong], ['reference line', p.muted]] as const) {
      assert.ok(contrast(mark, p.surface) >= 3, `${mode}: ${name} on surface is ${contrast(mark, p.surface).toFixed(2)}:1`);
    }
  }
});

// ── Layout and charts ──────────────────────────────────────────────────────────────────────────

test('dashboard layout: layers run left to right, no two boxes overlap, the result is stable, and a cycle cannot hang it', () => {
  const ids = Array.from({ length: 40 }, (_, i) => `N${String(i).padStart(2, '0')}`);
  const edges = ids.flatMap((id, i) => [i >= 3 ? { from: ids[i - 3]!, to: id } : null, i % 5 === 0 && i >= 7 ? { from: ids[i - 7]!, to: id } : null]).filter((e) => e !== null);
  const l = layoutGraph(ids, edges);
  assert.equal(l.boxes.length, 40);
  const at = new Map(l.boxes.map((b) => [b.id, b]));
  for (const e of edges) assert.ok(at.get(e.from)!.x + NODE_W <= at.get(e.to)!.x, `${e.from} is left of ${e.to}`);
  for (const a of l.boxes) for (const b of l.boxes) if (a.id < b.id) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} and ${b.id} overlap`);
  for (const b of l.boxes) assert.ok(b.x >= 0 && b.y >= 0 && b.x + NODE_W <= l.width && b.y + NODE_H <= l.height);
  assert.deepEqual(layoutGraph([...ids].reverse(), [...edges].reverse()).boxes, l.boxes, 'input order does not matter');
  // A source sits next to the item that needs it, not far left.
  const pulled = layoutGraph(['A', 'B', 'C', 'S'], [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }, { from: 'S', to: 'C' }]);
  assert.equal(pulled.boxes.find((b) => b.id === 'S')!.layer, 1);
  const cyclic = layoutGraph(['A', 'B', 'C'], [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }, { from: 'C', to: 'A' }, { from: 'A', to: 'A' }, { from: 'A', to: 'missing' }]);
  assert.equal(cyclic.boxes.length, 3);
  assert.equal(cyclic.paths.length, 3);
  assert.deepEqual(layoutGraph([], []), { width: 0, height: 0, boxes: [], paths: [] });
});

test('dashboard charts: round axis ticks that cover the data', () => {
  assert.deepEqual(ticks(31), [0, 10, 20, 30, 40]);
  assert.deepEqual(ticks(8), [0, 2, 4, 6, 8]);
  assert.deepEqual(ticks(0), [0, 1]);
  assert.deepEqual(ticks(0.5), [0, 0.2, 0.4, 0.6]);
  for (const max of [1, 3, 7, 13, 99, 250, 1234]) {
    const t = ticks(max);
    assert.ok(t.at(-1)! >= max && t.length <= 6, `${max}: ${t.join(',')}`);
  }
});

// ── The command ────────────────────────────────────────────────────────────────────────────────

const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' });

test('dashboard (cli): writes one file from the checkout and the bus, read-only, byte-identical with --date, and works with no bus', () => {
  const { clones } = makeRemote(1);
  const dir = clones[0]!;
  const file = (id: string) => join(dir, 'matrix', 'opportunities', `${id}.yaml`);
  const REASONS = { value: 'r', time_criticality: 'r', risk_reduction: 'r', feasibility: 'r', effort: 'r' };
  const item = (id: string, over: Record<string, unknown> = {}) => ({ id, title: `Fixture ${id}`, type: 'build', pillar: 'golden-path', status: 'scored', summary: 's', source: ['notes/x'], scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 }, rationale: REASONS, agent_mode: 'autonomous', acceptance: ['it works'], ...over });
  const commit = (iso: string, message: string) => {
    git(dir, ['add', '.']);
    git(dir, ['commit', '--quiet', '-m', message], { env: at(iso) });
  };
  writeFileSync(file('OPP-0101'), YAML.stringify(item('OPP-0101')));
  writeFileSync(file('OPP-0102'), YAML.stringify(item('OPP-0102', { depends_on: ['OPP-0101'] })));
  commit('2027-02-27T10:00:00Z', 'items');

  const target = join(dir, 'out.html');
  assert.equal(run(dir, ['dashboard']).code, 1, '--out is required');
  assert.equal(run(dir, ['dashboard', '--out', target, '--date', 'tomorrow']).code, 1);
  assert.equal(run(dir, ['dashboard', '--out', target, '--weeks', '0']).code, 1);
  assert.equal(run(dir, ['dashboard', '--out', target, '--sprint', 'nope']).code, 1);

  // No bus branch yet and no sprint file: the page still comes out, with a note for each.
  const first = run(dir, ['dashboard', '--out', target, '--date', '2027-03-03']);
  assert.equal(first.code, 0, first.err);
  assert.equal(first.out.trim(), `wrote ${target} (the static Matrix dashboard; open it in any browser)`);
  let out = readFileSync(target, 'utf8');
  assert.ok(out.includes('No sprint file yet') && out.includes('Fixture OPP-0102') && out.includes('generated 2027-03-03'));

  // A sprint, an agent and a claim.
  const draft = run(dir, ['sprint', 'draft', '--start', '2027-03-01', '--end', '2027-03-05', '--items', 'OPP-0101,OPP-0102', '--goal', 'Both fixtures']);
  assert.equal(draft.code, 0, draft.err);
  commit('2027-02-28T12:00:00Z', 'sprint');
  writeFileSync(file('OPP-0101'), YAML.stringify(item('OPP-0101', { status: 'done', actuals: { effort: 2, completed_at: '2027-03-02' } })));
  commit('2027-03-02T10:00:00Z', 'done');
  const me = { LODESTAR_AGENT: 'builder-f1', LODESTAR_ROLE: 'builder' };
  assert.equal(run(dir, ['hello', '--role', 'builder', '--id', 'builder-f1', '--note', 'AGENT-NOTE-TEXT'], me).code, 0);
  assert.equal(run(dir, ['claim', 'OPP-0102', '--note', 'CLAIM-NOTE-TEXT'], me).code, 0);
  const status = () => git(dir, ['status', '--porcelain']);
  const before = status();
  const busBefore = git(dir, ['rev-parse', 'refs/remotes/origin/lodestar-bus']);

  const a = run(dir, ['dashboard', '--out', target, '--date', '2027-03-03']);
  assert.equal(a.code, 0, a.err);
  out = readFileSync(target, 'utf8');
  assert.ok(out.includes('SPRINT-01') && out.includes('Goal: Both fixtures') && out.includes('3<span class="tile-unit">of 6 points</span>'));
  assert.ok(out.includes('<span class="id">builder-f1</span>') && out.includes('<a href="#opp-OPP-0102">OPP-0102</a>'));
  for (const secret of ['AGENT-NOTE-TEXT', 'CLAIM-NOTE-TEXT', dir, 'opp/OPP-0102', 'origin', 'test@example.invalid']) assert.ok(!out.includes(secret), secret);
  // The bus was written minutes ago by the wall clock, yet with --date the page does not depend on when it is run.
  const again = join(dir, 'again.html');
  assert.equal(run(dir, ['dashboard', '--out', again, '--date', '2027-03-03']).code, 0);
  assert.equal(readFileSync(again, 'utf8'), out, 'byte-identical with --date');
  // Read-only: nothing but the output files changed, and the bus did not move.
  assert.deepEqual(status().split('\n').filter((l) => !/out\.html|again\.html/.test(l)), before.split('\n').filter((l) => !/out\.html/.test(l)));
  assert.equal(git(dir, ['rev-parse', 'refs/remotes/origin/lodestar-bus']), busBefore);

  // --no-bus, and a remote that is gone: the page renders and says the bus was not read.
  const noBus = run(dir, ['dashboard', '--out', target, '--date', '2027-03-03', '--no-bus']);
  assert.equal(noBus.code, 0, noBus.err);
  assert.ok(readFileSync(target, 'utf8').includes('Bus not read; claims and agents not shown.'));
  git(dir, ['remote', 'set-url', 'origin', join(dir, 'no-such-remote.git')]);
  const offline = run(dir, ['dashboard', '--out', target, '--date', '2027-03-03']);
  assert.equal(offline.code, 0, offline.err);
  assert.ok(readFileSync(target, 'utf8').includes('<!doctype html>'));

  // A private-names list that cannot be read: titles are left out, exit 0, and the warning names no name.
  const closed = run(dir, ['dashboard', '--out', target, '--date', '2027-03-03', '--no-bus'], { LODESTAR_PRIVATE_NAMES_FILE: join(dir, 'no-such-list') });
  assert.equal(closed.code, 0, closed.err);
  assert.match(closed.err, /private name list could not be read/);
  out = readFileSync(target, 'utf8');
  assert.ok(!out.includes('Fixture OPP-0102') && !out.includes('Both fixtures') && out.includes('(title withheld)'));
  const masked = run(dir, ['dashboard', '--out', target, '--date', '2027-03-03', '--no-bus'], { LODESTAR_PRIVATE_NAMES: 'fixture' });
  assert.equal(masked.code, 0, masked.err);
  out = readFileSync(target, 'utf8');
  assert.ok(!out.includes('Fixture OPP-0102') && out.includes('***'), 'a title that holds a listed name is masked');
});

// ── Boundaries ─────────────────────────────────────────────────────────────────────────────────

test('dashboard: shares nothing with the Observatory, adds no dependency, and the docs say which page is which', () => {
  const dirOf = fileURLToPath(new URL('../src/dashboard/', import.meta.url));
  for (const f of readdirSync(dirOf)) {
    const text = readFileSync(join(dirOf, f), 'utf8');
    assert.ok(!/from '[^']*warroom/.test(text), `${f} imports nothing from src/warroom`);
    assert.ok(!/from '(?!\.|node:)/.test(text), `${f} imports no package`);
    assert.ok(!/node:(fs|child_process|net|http|https)|process\.env|Date\.now\(\)|new Date\(\)|Math\.random/.test(text), `${f} is pure: no I/O, clock or randomness`);
  }
  const pkg = JSON.parse(read('package.json')) as Record<string, Record<string, string> | undefined>;
  for (const group of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) assert.ok(!Object.keys(pkg[group] ?? {}).some((d) => /playwright|puppeteer/.test(d)), group);
  const doc = read('docs/dashboard.md');
  const firstParagraph = doc.split('\n\n')[1]!;
  assert.match(firstParagraph, /static Matrix dashboard/);
  assert.match(firstParagraph, /not the \[?Observatory/);
  assert.match(doc, /seen within the claim TTL/);
  const help = run(process.cwd(), ['help']).out;
  assert.match(help, /dashboard --out FILE \[--date YYYY-MM-DD\] \[--sprint SPRINT-NN\] \[--weeks N\] \[--no-bus\]\n\s+The static Matrix dashboard, a planning report \(not the Observatory\)/);
  assert.match(read('README.md'), /npx lodestar dashboard --out /);
});

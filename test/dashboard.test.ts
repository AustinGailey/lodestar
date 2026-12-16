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
import { RoleSet, type AgentRecord } from '../src/bus/agents.ts';
import type { Claim } from '../src/bus/claims.ts';
import { fitLayout, layoutGraph, MAP_FIT, NODE_H, NODE_W, NODE_WIDTHS, type Layout } from '../src/dashboard/layout.ts';
import { agentLabels, buildDashboard, coarseAge, type DashboardInputs } from '../src/dashboard/model.ts';
import { CSP, renderDashboard, TOP_ROWS } from '../src/dashboard/render.ts';
import { labelGap, mapSvg, ticks, velocityCap, velocitySvg, wrap } from '../src/dashboard/svg.ts';
import { anchorId, clean, esc, html, pathData } from '../src/dashboard/text.ts';
import { CSS, DONE_MIX, PALETTE, TYPE, type Palette } from '../src/dashboard/theme.ts';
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
/** No human identities: every claim in these fixtures is an agent's. */
const NOBODY: ReadonlySet<string> = new Set<string>();
const BUS = {
  humans: NOBODY,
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
  const drawn = [...out.matchAll(/<text class="n-id" x="12" y="25">(OPP-\d{4})<\/text>/g)].map((m) => m[1]);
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
  // No sprint: one compact line where the chart would be, after a velocity card that has the full width.
  assert.ok(noSprint.includes('<section class="card slim" id="burndown" aria-labelledby="burndown-h"><h2 id="burndown-h">Sprint burndown</h2><p class="note">No sprint file yet, so there is no burndown to show.</p></section>'));
  assert.ok(!noSprint.includes('burndown-title') && noSprint.includes('no sprint to show') && !noSprint.includes('<div class="two">'));
  assert.ok(noSprint.includes('<section class="card solo" id="velocity"') && noSprint.indexOf('id="velocity"') < noSprint.indexOf('id="burndown"'));
  assert.ok(noSprint.includes('<a href="#burndown">'), 'the nav link still lands somewhere');
  const empty = page({ opps: [], bus: { humans: NOBODY, claims: [], agents: [] }, sprint: { note: 'none' } });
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
    bus: { humans: NOBODY, claims: [claim('OPP-0001', '<i>x</i>"onmouseover="y'), claim('OPP-0002', 'builder-ok')], agents: [agent('<i>x</i>"onmouseover="y', 'builder'), agent('builder-ok', 'builder')] },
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
  const out = page({ bus: { humans: NOBODY, claims: [claim('OPP-0003', 'zoe'), claim('OPP-0006', 'pat@example.invalid')], agents: [agent('zoe', 'human'), agent('pat@example.invalid', 'builder')] } });
  assert.ok(!out.includes('zoe') && !out.includes('pat@') && !out.includes('example.invalid') && !body(out).includes('@'));
  assert.ok(out.includes('<span class="agent">human</span>') && out.includes('<span class="agent">builder</span>'));
});

test('dashboard: notes, decisions, summaries, sources, branches, commits, cursors and paths are not in the page', () => {
  const out = page({
    bus: {
      humans: NOBODY,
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
  const over: Partial<DashboardInputs> = { opps, bus: { humans: NOBODY, claims: [claim('OPP-0001', 'zephyrine-bot')], agents: [agent('zephyrine-bot', 'builder')] }, sprint: { sprint: s, burndown: buildBurndown(s, { commit: 'a'.repeat(40), shallow: false, items: [{ id: 'OPP-0001', points: 3, doneOn: null }] }, DAY) } };
  const masked = page({ ...over, privacy: matcher });
  assert.ok(!/zephy/i.test(masked), 'the name is gone, even when a zero-width character was hidden inside it');
  assert.ok(masked.includes('***') && masked.includes('A public title'));
  const closed = page({ ...over, privacy: 'unreadable' });
  assert.ok(!/zephy/i.test(closed) && !closed.includes('A public title') && !closed.includes('Win '), 'fail closed: no title, goal, milestone or agent id at all');
  assert.ok(closed.includes('(title withheld)') && closed.includes('<span class="agent">builder</span>'));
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

test('dashboard: a person\'s quiet claim is never marked stale, an agent\'s still is (decision 0043)', () => {
  const quiet = (humans: ReadonlySet<string> | 'unreadable', holder = 'zoe') => ({
    humans,
    claims: [claim('OPP-0004', holder, 48), claim('OPP-0003', 'builder-a1', 30)],
    agents: [agent('zoe', 'human', 48), agent('builder-a1', 'builder', 30)],
  });
  const flags = (out: string) => count(out, /class="flag">stale</g);
  const mapTag = (out: string, id: string) => new RegExp(`<text class="n-id" x="12" y="25">${id}</text>[\\s\\S]*?<g class="tag">[\\s\\S]*?>(stale|claimed)</text>`).exec(out)?.[1];

  // A person (role human) holds OPP-0004, quiet for two days; an agent holds OPP-0003, quiet for 30 hours.
  const model = buildDashboard(inputs({ bus: quiet(new Set(['zoe', 'human'])) }), NOW);
  assert.equal(model.rows.find((r) => r.id === 'OPP-0004')!.holder!.stale, false, 'the row');
  assert.equal(model.map.nodes.find((n) => n.id === 'OPP-0004')!.holder!.stale, false, 'the map node');
  assert.deepEqual(model.agents.find((a) => a.role === 'human')!.holds, [{ id: 'OPP-0004', age: '2 days', stale: false }], 'the agents table');
  assert.equal(model.rows.find((r) => r.id === 'OPP-0003')!.holder!.stale, true, 'an agent\'s quiet claim is still stale');
  const out = renderDashboard(model);
  assert.equal(flags(out), 3, 'only the agent\'s claim is flagged: its row, phone line and agents table');
  assert.ok(out.includes('1 stale'), 'the Claimed tile counts the agent\'s claim only');
  assert.equal(mapTag(out, 'OPP-0004'), 'claimed');
  assert.equal(mapTag(out, 'OPP-0003'), 'stale');
  assert.ok(out.includes('<g class="node p-security-stability s-scored claimed">'), 'the map node is not drawn stale');

  // The bare id "human" counts as a person with no presence record at all (humansOf's rule).
  const bare = buildDashboard(inputs({ bus: { humans: new Set(['human']), claims: [claim('OPP-0004', 'human', 48)], agents: [] } }), NOW);
  assert.equal(bare.rows.find((r) => r.id === 'OPP-0004')!.holder!.stale, false);
  assert.ok(renderDashboard(bare).includes('none stale'));

  // Without the person among the humans, the same quiet claim is stale.
  assert.equal(buildDashboard(inputs({ bus: quiet(NOBODY) }), NOW).rows.find((r) => r.id === 'OPP-0004')!.holder!.stale, true);
});

test('dashboard: a holder whose role cannot be read does not break the page and is not marked stale', () => {
  // humansOf throws RoleUnknown for an id whose presence record has an unreadable role.
  const unknown = RoleSet.of(['human'], new Map([['zoe', ['agents/zoe.json']]]));
  assert.throws(() => unknown.has('zoe'));
  const bus = { humans: unknown, claims: [claim('OPP-0004', 'zoe', 48), claim('OPP-0003', 'builder-a1', 30)], agents: [agent('builder-a1', 'builder', 30)] };
  let model!: ReturnType<typeof buildDashboard>;
  assert.doesNotThrow(() => (model = buildDashboard(inputs({ bus }), NOW)));
  assert.equal(model.rows.find((r) => r.id === 'OPP-0004')!.holder!.stale, false, 'possibly a person: not stale');
  assert.equal(model.map.nodes.find((n) => n.id === 'OPP-0004')!.holder!.stale, false, 'the map agrees');
  assert.equal(model.rows.find((r) => r.id === 'OPP-0003')!.holder!.stale, true, 'a known agent is still stale');
  const out = renderDashboard(model);
  assert.ok(out.includes('<g class="node p-security-stability s-scored claimed">') && out.includes('<g class="node p-golden-path s-selected stale">'));
  // No readable roles at all: no claim is marked stale, and the page still builds.
  const unreadable = buildDashboard(inputs({ bus: { ...bus, humans: 'unreadable' } }), NOW);
  assert.ok(unreadable.rows.every((r) => !r.holder?.stale) && unreadable.map.nodes.every((n) => !n.holder?.stale));
  assert.ok(renderDashboard(unreadable).includes('none stale'));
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
  // (The one wider rule, the full table's minimum width, sits in the block for screens wider than a phone.)
  const wide = CSS.indexOf('@media (min-width:641px){');
  const narrow = CSS.slice(0, wide) + CSS.slice(CSS.indexOf('@media (max-width:860px){'));
  assert.ok(wide > 0 && narrow.length < CSS.length);
  const widths = [...narrow.matchAll(/(?:^|[;{\s])(?:min-)?width:\s*(\d+)px/g)].map((w) => Number(w[1]));
  assert.ok(widths.length > 3 && widths.every((w) => w <= 328), `fixed widths: ${widths.join(', ')}`);
  assert.ok(CSS.includes('@media (max-width:640px)') && CSS.includes('@media (prefers-color-scheme:dark)'));
  assert.ok(!/gradient|box-shadow|animation|transition|@font-face/.test(CSS), 'no gradients, shadows, animation or fonts to fetch');
});

test('dashboard: long values and long unbroken words wrap instead of widening the page', () => {
  // A velocity with two decimals is shown with one, and its unit is a separate piece that may drop to the next line.
  const items = [done('OPP-0001', '2026-12-01', { actuals: { effort: 13, completed_at: '2026-12-01T12:00:00Z' } }), done('OPP-0002', '2026-12-09', { actuals: { effort: 186, completed_at: '2026-12-09T12:00:00Z' } }), opp('OPP-0003')];
  const model = buildDashboard(inputs({ opps: items, sprint: { note: 'none' } }), NOW);
  assert.equal(model.stats.pointsPerWeek, 24.88);
  const fast = renderDashboard(model);
  assert.ok(fast.includes('<p class="tile-value"><span>24.9</span><span class="tile-unit">points/week</span></p>') && !fast.includes('24.88'));
  assert.ok(fast.includes('Average, 24.9 points/week') && fast.includes('>avg 24.9</text>'));

  // One long token in the goal, a title, a milestone and an agent id: each lands in an element that wraps anywhere.
  const token = 'https://tracker.example.invalid/projects/alpha/milestones/first-usable-release-candidate';
  const longSprint = Sprint.parse({ id: 'SPRINT-01', status: 'draft', start: '2026-12-08', end: '2026-12-10', goal: `Ship ${token} soon`, items: ['OPP-0003'] });
  const who = 'builder-' + 'x'.repeat(60);
  const out = page({
    opps: [opp('OPP-0003', { title: `T-${token}`, milestone: `M-${token}` }), opp('OPP-0004', { depends_on: ['OPP-0003'] })],
    bus: { humans: NOBODY, claims: [claim('OPP-0003', who)], agents: [agent(who, 'builder')] },
    sprint: { sprint: longSprint, burndown: buildBurndown(longSprint, { commit: 'a'.repeat(40), shallow: false, items: [{ id: 'OPP-0003', points: 3, doneOn: null }] }, DAY) },
  });
  assert.ok(new RegExp(`<p class="note">[^<]*Goal: Ship ${token} soon</p>`).test(out));
  assert.ok(out.includes(`<span class="title">T-${token}</span>`));
  assert.ok(new RegExp(`<span class="under c2">.*? · M-${token}</span>`).test(out) && new RegExp(`<span class="detail">[^\\n]*? · M-${token}<br>`).test(out));
  assert.ok(out.includes(`<span class="agent">${who}</span>`) && new RegExp(`<span class="detail">[^\\n]*claimed by ${who}, `).test(out));
  // Outside the tables' scroll regions the only places such text can be are the note, the tiles and the footer.
  const outside = body(out).replace(/<div class="scroll"[\s\S]*?<\/div>/g, '');
  assert.equal(count(outside, new RegExp(token.replace(/[.\/]/g, '\\$&'), 'g')), 1, 'outside a scroll region the long word is only in the goal note');

  // No test measures layout, so the stylesheet is held to the rules that make this true in a browser.
  const plain = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector: string) => [...plain.matchAll(/(?<=^|\})\s*([^{}@]+)\{([^{}]*)\}/g)].filter((m) => m[1]!.split(',').map((x) => x.trim()).includes(selector)).map((m) => m[2]!).join(';');
  for (const selector of ['.sub', '.note', '.empty', '.tile-label', '.tile-value', '.tile-note', '.title', '.under', '.detail', 'caption', 'summary', 'footer']) {
    assert.match(rule(selector), /overflow-wrap:anywhere/, `${selector} wraps anywhere`);
    assert.ok(!/white-space:nowrap/.test(rule(selector)), `${selector} is not kept on one line`);
  }
  assert.match(rule('.tile-value'), /display:flex;flex-wrap:wrap/);
  assert.match(rule('.tile'), /min-width:0/);
  assert.ok(!/margin-left/.test(rule('.tile-unit')), 'the unit carries no margin that could push it past the tile');
  assert.match(rule('.agent'), /max-width:20ch;.*overflow-wrap:break-word/);
  assert.match(rule('.card'), /min-width:0/);
  assert.match(rule('.scroll'), /overflow-x:auto;max-width:100%/);
});

test('dashboard: the ranked matrix comes first, and past 15 rows the rest fold away without a script', () => {
  const out = page();
  const order = ['class="tiles"', 'id="matrix"', 'id="map"', 'id="burndown"', 'id="velocity"', 'id="agents"'].map((mark) => out.indexOf(`<section ${mark}`) + out.indexOf(`<section class="card" ${mark}`));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'tiles, matrix, map, burndown beside velocity, agents');
  assert.ok(out.includes('<div class="two"><section class="card" id="burndown"'));
  assert.ok(!out.includes('<details class="more">'), 'a short matrix is one table');

  const many = Array.from({ length: 27 }, (_, i) => opp(`OPP-${String(i + 1).padStart(4, '0')}`));
  const long = page({ opps: many });
  const [head, rest] = long.split('<details class="more">') as [string, string];
  assert.equal(TOP_ROWS, 15);
  assert.equal(count(head, /<tr id="opp-OPP-\d{4}">/g), 15);
  assert.equal(count(rest.split('</details>')[0]!, /<tr id="opp-OPP-\d{4}">/g), 12);
  assert.ok(rest.startsWith('<summary>Show the other 12 items, ranks 16 to 27</summary><div class="scroll" tabindex="0" role="region" aria-label="Ranked matrix table, ranks 16 to 27"><table class="matrix"><caption>'));
  assert.equal(new Set([...long.matchAll(/<tr id="(opp-OPP-\d{4})">/g)].map((m) => m[1])).size, 27, 'every row once, each with its own id');
  // Both tables keep their own header row and the same columns.
  assert.equal(count(long, /<thead><tr><th scope="col" class="num">Rank<\/th>/g), 2);
  assert.equal(count(long, /<colgroup><col class="k-rank"><col class="k-item">/g), 2);
  assert.ok(CSS.includes('.matrix{table-layout:fixed}'));
  // A few rows past 15 are not worth a fold.
  assert.ok(!page({ opps: many.slice(0, 18) }).includes('<details class="more">'));
  assert.ok(page({ opps: many.slice(0, 19) }).includes('<summary>Show the other 4 items, ranks 16 to 19</summary>'));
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
/** `share` of color `a` over `b`, channel by channel in sRGB, as CSS color-mix(in srgb) does. */
const mix = (a: string, b: string, share: number) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * share + parseInt(b.slice(i, i + 2), 16) * (1 - share)).toString(16).padStart(2, '0')).join('');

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
    // On the map a finished item is a muted box: its pillar color mixed into the surface, with muted text.
    for (const k of PILLARS) {
      const mixed = mix(p.pillar[k], p.surface, DONE_MIX / 100);
      assert.ok(contrast(p.muted, mixed) >= 4.5, `${mode}: muted text on a finished ${k} box is ${contrast(p.muted, mixed).toFixed(2)}:1`);
    }
    // The "claimed" tag: surface-colored text on the accent.
    assert.ok(contrast(p.surface, p.accent) >= 4.5, `${mode}: tag text is ${contrast(p.surface, p.accent).toFixed(2)}:1`);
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
  assert.deepEqual(layoutGraph([], []), { width: 0, height: 0, orientation: 'lr', nodeW: NODE_W, nodeH: NODE_H, boxes: [], paths: [] });
});

/** The corner points of a path made of M, L and Q commands. */
const corners = (d: string): [number, number][] => [...d.matchAll(/([MLQ])([^MLQz]+)/g)].map((m) => m[2]!.trim().split(/\s+/).map(Number)).map((v) => [v.at(-2)!, v.at(-1)!]);
/** True when a line of the layout runs through a box (a touch at the box's edge does not count). */
const through = (l: Layout): string | null => {
  for (const p of l.paths) {
    const pts = corners(p.d);
    for (let i = 1; i < pts.length; i++) {
      const [x1, y1] = pts[i - 1]!;
      const [x2, y2] = pts[i]!;
      for (const b of l.boxes) if (Math.max(x1, x2) > b.x + 1 && Math.min(x1, x2) < b.x + b.w - 1 && Math.max(y1, y2) > b.y + 1 && Math.min(y1, y2) < b.y + b.h - 1) return `${p.from}>${p.to} runs through ${b.id}`;
    }
  }
  return null;
};

test('dashboard layout: arrows keep to the gutters, long ones get waypoints, crossings are cut, and the direction that fits is chosen', () => {
  // A dependency three layers back: its arrow goes round the boxes between, never behind them.
  const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
  const edges = [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }, { from: 'C', to: 'D' }, { from: 'A', to: 'D' }, { from: 'A', to: 'E' }, { from: 'E', to: 'F' }, { from: 'B', to: 'F' }];
  for (const orientation of ['lr', 'tb'] as const) {
    const l = layoutGraph(ids, edges, { orientation });
    assert.equal(through(l), null, orientation);
    assert.equal(l.paths.length, edges.length);
    const long = l.paths.find((p) => p.from === 'A' && p.to === 'D')!;
    assert.ok(corners(long.d).length > 2, 'the long arrow bends round what is between');
    for (const p of l.paths) {
      assert.ok(corners(p.d).every(([x, y]) => x >= 0 && y >= 0 && x <= l.width && y <= l.height), 'inside the drawing');
      // Every stretch is level or upright, apart from the rounded corners.
      const pts = corners(p.d);
      for (let i = 1; i < pts.length; i++) assert.ok(Math.abs(pts[i]![0] - pts[i - 1]![0]) < 13 || Math.abs(pts[i]![1] - pts[i - 1]![1]) < 13, `${p.from}>${p.to} has a slanted stretch`);
      assert.match(p.head, /^M[\d.]+ [\d.]+ L[\d.]+ [\d.]+ L[\d.]+ [\d.]+ z$/);
    }
  }
  // The 40-node fixture and a tangle of cycles: still no arrow behind a box.
  const big = Array.from({ length: 40 }, (_, i) => `N${String(i).padStart(2, '0')}`);
  const bigEdges = big.flatMap((id, i) => [i >= 3 ? { from: big[i - 3]!, to: id } : null, i % 5 === 0 && i >= 7 ? { from: big[i - 7]!, to: id } : null, i % 9 === 0 && i > 0 ? { from: id, to: big[i - 9]! } : null]).filter((e) => e !== null);
  assert.equal(through(layoutGraph(big, bigEdges)), null);
  assert.equal(through(layoutGraph(big, bigEdges, { orientation: 'tb' })), null);

  // Crossings: by id the two arrows would cross; the order within the layer is changed so they do not.
  const x = layoutGraph(['R', 'A', 'B', 'C', 'D'], [{ from: 'R', to: 'A' }, { from: 'R', to: 'B' }, { from: 'A', to: 'D' }, { from: 'B', to: 'C' }]);
  const y = (id: string) => x.boxes.find((b) => b.id === id)!.y;
  assert.ok((y('A') - y('B')) * (y('D') - y('C')) > 0, 'A is on the same side of B as D is of C');

  // Separate groups are laid out apart and never share an arrow lane.
  const two = layoutGraph(['A', 'B', 'P', 'Q'], [{ from: 'A', to: 'B' }, { from: 'P', to: 'Q' }]);
  assert.equal(two.boxes.find((b) => b.id === 'A')!.y, two.boxes.find((b) => b.id === 'P')!.y, 'two small groups sit side by side');
  assert.ok(two.width <= MAP_FIT);

  // Direction: five layers fit left to right; a long chain is turned top to bottom; a map too big for either scrolls.
  const chain = (n: number) => Array.from({ length: n }, (_, i) => `C${String(i).padStart(2, '0')}`);
  const link = (c: string[]) => c.slice(1).map((to, i) => ({ from: c[i]!, to }));
  const five = fitLayout(chain(5), link(chain(5)));
  assert.ok(five.orientation === 'lr' && five.width <= MAP_FIT && (NODE_WIDTHS as readonly number[]).includes(five.nodeW));
  const nine = fitLayout(chain(9), link(chain(9)));
  assert.ok(nine.orientation === 'tb' && nine.width <= MAP_FIT && nine.nodeW === NODE_W);
  const wideIds = [...chain(9), ...Array.from({ length: 9 }, (_, i) => `W${i}`)];
  const wideMap = fitLayout(wideIds, [...link(chain(9)), ...Array.from({ length: 9 }, (_, i) => ({ from: 'C00', to: `W${i}` }))]);
  assert.ok(wideMap.width > MAP_FIT, 'too many layers one way and too many boxes the other: it keeps its size and scrolls');
  assert.deepEqual(fitLayout(wideIds.slice().reverse(), [...link(chain(9)), ...Array.from({ length: 9 }, (_, i) => ({ from: 'C00', to: `W${i}` }))].reverse()), wideMap, 'the choice does not depend on input order');
  // The page says which way the map runs, and draws every arrow under every box.
  const out = page();
  assert.match(out, /dependency arrows, drawn (left to right|top to bottom) from each dependency/);
  assert.ok(out.lastIndexOf('<path class="edge') < out.indexOf('<g class="node') && out.lastIndexOf('<path class="head') < out.indexOf('<g class="node'));
  assert.ok(out.includes('A → B: B depends on A') && out.includes('<g class="tag"><rect') && />claimed<\/text>/.test(out) && />stale<\/text>/.test(out));
  assert.ok(/\.node\.s-done>rect,\.node\.s-rejected>rect\{[^}]*fill:color-mix\(in srgb,var\(--fill\) \d+%,var\(--surface\)\)/.test(CSS) && !/\.node[^{]*\{[^}]*opacity/.test(CSS), 'finished boxes are muted, not see-through');
  // A claimed, blocked node still shows its status, its score and "blocked".
  const claimed = page({ bus: { humans: NOBODY, claims: [claim('OPP-0004', 'builder-a1')], agents: [agent('builder-a1', 'builder')] } });
  const node4 = /<g class="node p-security-stability s-scored claimed">[\s\S]*?<\/g><\/g>/.exec(claimed)![0];
  assert.ok(node4.includes('>scored</text>') && node4.includes('>WSJF 5.00</text>') && node4.includes('>blocked</text>') && node4.includes('>claimed</text>'));
});

test('dashboard map: a title takes two lines, breaks at spaces and hyphens, and ends in an ellipsis only when it must', () => {
  assert.deepEqual(wrap('Credential vault and audit log', 22), ['Credential vault and', 'audit log']);
  assert.deepEqual(wrap('Short', 22), ['Short']);
  assert.deepEqual(wrap('Discovery: version-control feed, read-only, behind an interface', 22), ['Discovery: version-', 'control feed, read-…']);
  assert.deepEqual(wrap('x'.repeat(60), 20), ['x'.repeat(20), 'x'.repeat(19) + '…']);
  for (const t of ['a b c d e f g h i j k l m n o p q r s t u v w x y z', 'Supercalifragilistic-expialidocious and more words after it', '日本語のタイトルがとても長い場合の折り返し確認用テキスト']) {
    const lines = wrap(t, 20);
    assert.ok(lines.length <= 2 && lines.every((l) => [...l.replace('…', '.')].reduce((n, ch) => n + (ch.codePointAt(0)! >= 0x1100 ? 2 : 1), 0) <= 20), lines.join(' | '));
  }
  const out = page({ opps: [opp('OPP-0001', { title: 'Credential vault and audit log for every agent' }), opp('OPP-0002', { depends_on: ['OPP-0001'] })] });
  assert.equal(count(/<g class="node[^>]*><title>OPP-0001[\s\S]*?<\/g>/.exec(out)![0], /<text class="n-title"/g), 2);
});

test('dashboard charts: one tall week is cut off and labelled, so it does not flatten the others', () => {
  assert.equal(velocityCap([13, 0, 0, 0, 0, 0, 0, 186], 24.88), 24.88, 'the axis follows the average, not the one tall week');
  assert.equal(velocityCap([3, 0, 8, 5, 7, 0, 8, 5], 4.5), 8, 'ordinary weeks: the tallest');
  assert.equal(velocityCap([0, 0, 0, 0], 0), 0);
  assert.equal(velocityCap([10, 9], 9.5), 10);
  const items = [done('OPP-0001', '2026-10-27', { actuals: { effort: 13, completed_at: '2026-10-27T12:00:00Z' } }), done('OPP-0002', '2026-12-12', { actuals: { effort: 186, completed_at: '2026-12-12T12:00:00Z' } }), opp('OPP-0003')];
  const out = page({ opps: items });
  const chart = /<svg class="plot" role="img" aria-labelledby="velocity-title[\s\S]*?<\/div>/.exec(out)![0];
  assert.equal(count(chart, /<svg class="brk" aria-hidden="true"/g), 1, 'one bar is drawn cut off');
  assert.ok(chart.includes('>186</text>') && chart.includes('>13</text>'), 'both values are written');
  assert.ok(chart.includes('The axis stops at 30: one taller week is drawn cut off, with the value written above.'));
  const bars = [...chart.matchAll(/<rect class="bar"[^>]* y="([\d.]+)"[^>]* height="([\d.]+)"/g)].map((m) => Number(m[2]));
  assert.ok(Math.min(...bars) > 60, `the small week is still a real bar: ${bars.join(', ')}`);
  // The average is named in the margin, outside the plot, and a value never sits on the average line.
  assert.ok(/<\/svg><svg aria-hidden="true" width="\d+" height="\d+"><text x="6" y="[\d.]+">avg 24.9<\/text><\/svg><\/div>$/.test(chart));
  const avg = Number(/<line class="ref" x1="0" x2="100%" y1="([\d.]+)"/.exec(chart)![1]);
  for (const m of chart.matchAll(/<text class="val"[^>]* y="([\d.]+)"/g)) assert.ok(avg < Number(m[1]) - 14 || avg > Number(m[1]) + 2, `label at ${m[1]}, average line at ${avg}`);
  assert.match(CSS, /svg text\.val\{[^}]*paint-order:stroke;stroke:var\(--surface\)/);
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
  // --out that cannot be written: one `error:` line, no stack trace, nothing written.
  for (const [bad, why] of [[dir, /is a folder/], [join(dir, 'no-such-folder', 'out.html'), /its folder does not exist/]] as const) {
    const r = run(dir, ['dashboard', '--out', bad, '--date', '2027-03-03', '--no-bus']);
    assert.equal(r.code, 1);
    assert.match(r.err, why);
    assert.ok(r.err.startsWith('error: --out ') && r.err.trim().split('\n').length === 1 && !/\n\s+at /.test(r.err), r.err);
  }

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
  assert.ok(out.includes('SPRINT-01') && out.includes('Goal: Both fixtures') && out.includes('<span>3</span><span class="tile-unit">of 6 points</span>'));
  assert.ok(out.includes('<span class="agent">builder-f1</span>') && out.includes('<a href="#opp-OPP-0102">OPP-0102</a>'));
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

test('dashboard map: a long arrow keeps its whole path, and path data is numbers and commands only', () => {
  // A chain OPP-0003 -> 0005 -> ... -> 0039 plus OPP-0001 feeding four items far along it: the long arrows need paths well past 300 characters.
  const id = (n: number) => `OPP-${String(n).padStart(4, '0')}`;
  const chain = Array.from({ length: 19 }, (_, i) => 3 + i * 2);
  const far = new Set([5, 15, 25, 35]);
  const items = [opp(id(1)), ...chain.map((n, i) => opp(id(n), { depends_on: [...(i ? [id(chain[i - 1]!)] : []), ...(far.has(n) ? [id(1)] : [])] }))];
  const svg = mapSvg(buildDashboard(inputs({ opps: items, sprint: { note: 'none' } }), NOW).map)!.markup;
  const paths = [...svg.matchAll(/<path class="(?:edge|head) [a-z]+" d="([^"]*)"/g)].map((m) => m[1]!);
  assert.ok(paths.some((d) => d.length > 300), 'the fixture has a path longer than the text limit');
  for (const d of paths) assert.match(d, /^[MLHVCQSTAZmlhvcqstaz0-9 .,-]+$/, `whole path data, never cut: ${d.slice(-20)}`);
  assert.ok(!svg.includes('…" '), 'no path ends in an ellipsis');
  assert.throws(() => pathData('M0 0"/><script>'), /path data/);
  assert.throws(() => pathData('M0 0…'), /path data/);
});

test('dashboard charts: a cut bar is labelled at any number of weeks', () => {
  const buckets = Array.from({ length: 13 }, (_, i) => ({ from: `2026-09-${String(i + 1).padStart(2, '0')}`, items: 1, points: i === 12 ? 400 : 3 }));
  const points = buckets.reduce((n, b) => n + b.points, 0);
  const chart = velocitySvg({ weeks: 13, pointsPerWeek: points / 13, points, items: 13, buckets }).markup;
  assert.equal(count(chart, /<svg class="brk" aria-hidden="true"/g), 1, 'one bar is drawn cut off');
  assert.ok(chart.includes('>400</text>'), 'the cut bar carries its value');
  assert.ok(!chart.includes('>3</text>'), 'past 12 weeks the ordinary weeks stay unlabelled');
});

test('dashboard charts: past 12 weeks, cut-bar labels never print over each other, and the axis never cuts every bar', () => {
  const chart = (points: number[]) => {
    const buckets = points.map((p, i) => ({ from: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, items: p ? 1 : 0, points: p }));
    const total = points.reduce((a, b) => a + b, 0);
    return velocitySvg({ weeks: points.length, pointsPerWeek: total / points.length, points: total, items: points.filter(Boolean).length, buckets }).markup;
  };
  const labels = (markup: string) => [...markup.matchAll(/<text class="val" x="([\d.]+)%"[^>]*>(\d+)<\/text>/g)].map((m) => ({ x: Number(m[1]), value: Number(m[2]) }));
  const apart = (ls: { x: number; value: number }[]) => ls.every((a, i) => ls.every((b, j) => i === j || Math.abs(a.x - b.x) >= labelGap(String(a.value).length, String(b.value).length)));
  // Adjacent tall weeks at 26: the taller one is labelled, the other is left to the table.
  const adjacent = Array.from({ length: 26 }, (_, i) => (i === 10 ? 300 : i === 11 ? 400 : 3));
  const a = labels(chart(adjacent));
  assert.deepEqual(a.map((l) => l.value), [400]);
  assert.ok(chart(adjacent).includes('the tallest has its value written above'));
  // 13 tall weeks in a row out of 104: a few labels, none on top of another.
  const run = Array.from({ length: 104 }, (_, i) => (i >= 40 && i < 53 ? 200 + i : 2));
  const r = labels(chart(run));
  assert.ok(r.length >= 1 && r.length < 13 && apart(r), JSON.stringify(r));
  // Far-apart tall weeks are all labelled.
  const far = Array.from({ length: 52 }, (_, i) => (i === 5 ? 300 : i === 45 ? 400 : 3));
  assert.deepEqual(labels(chart(far)).map((l) => l.value).sort(), [300, 400]);
  assert.ok(chart(far).includes('with the value written above'));
  // A long, mostly empty span: the smallest week that has points is still a whole bar.
  assert.equal(velocityCap([...Array(100).fill(0), 13, 24, 189, 0], 226 / 104), 13);
  const sparse = chart([...Array(100).fill(0), 13, 24, 189, 0]);
  assert.ok(count(sparse, /<svg class="brk" aria-hidden="true"/g) < count(sparse, /<rect class="bar"/g), 'not every bar is cut');
  assert.ok(apart(labels(sparse)));
});

test('dashboard charts: at 12 weeks or fewer a value is written only where it has room on a 320px phone', () => {
  const chart = (points: number[]) => {
    const buckets = points.map((p, i) => ({ from: `2026-01-${String(i + 1).padStart(2, '0')}`, items: p ? 1 : 0, points: p }));
    const total = points.reduce((a, b) => a + b, 0);
    return velocitySvg({ weeks: points.length, pointsPerWeek: total / points.length, points: total, items: points.filter(Boolean).length, buckets }).markup;
  };
  const labels = (markup: string) => [...markup.matchAll(/<text class="val" x="([\d.]+)%"[^>]*>(\d+)<\/text>/g)].map((m) => ({ x: Number(m[1]), value: Number(m[2]) }));
  const apart = (ls: { x: number; value: number }[]) => ls.every((a, i) => ls.every((b, j) => i === j || Math.abs(a.x - b.x) >= labelGap(String(a.value).length, String(b.value).length)));
  // One-digit values at 12 weeks all fit.
  const ones = labels(chart([3, 5, 2, 8, 1, 4, 6, 7, 9, 3, 5, 2]));
  assert.equal(ones.length, 12);
  assert.ok(apart(ones));
  // Two-digit values at 12 weeks: every other one at most, the tallest kept, none touching.
  const twos = [21, 34, 28, 30, 25, 31, 27, 29, 33, 26, 22, 24];
  const t = labels(chart(twos));
  assert.ok(t.length < 12 && t.length >= 4 && apart(t) && t.some((l) => l.value === 34), JSON.stringify(t));
  assert.ok(chart(twos).includes('Values are written above the bars where there is room.'));
  // Three-digit values at the default 8 weeks.
  const threes = labels(chart([121, 134, 128, 130, 125, 142, 127, 129]));
  assert.ok(threes.length < 8 && apart(threes) && threes.some((l) => l.value === 142), JSON.stringify(threes));
  // Every label is a value of the data.
  for (const l of [...t, ...threes]) assert.ok([...twos, 121, 134, 128, 130, 125, 142, 127, 129].includes(l.value));
});

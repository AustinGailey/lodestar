import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Agent } from '../src/bus/agents.ts';
import { Opportunity, type Opportunity as Opp } from '../src/matrix/schema.ts';
import { DemoWorld } from '../src/warroom/demo.ts';
import { buildSnapshot } from '../src/warroom/model.ts';
import { categorize, loadPortfolio, loadProjectConfig, Portfolio, SkyProject } from '../src/warroom/project.ts';
import { COMMANDS, type WarInput } from '../src/warroom/types.ts';

const human: Agent = { id: 'human', role: 'human' };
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
const input = (over: Partial<WarInput> = {}): WarInput => ({ mode: 'live', source: 'acme/shop', now: NOW, me: human, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [], prs: [], apps: [], warnings: [], ...over });
const tmp = () => mkdtempSync(join(tmpdir(), 'lodestar-sky-'));

test('schema: category is an optional slug', () => {
  assert.equal(Opportunity.parse(opp('OPP-0001', { category: 'growth' })).category, 'growth');
  assert.equal(Opportunity.parse(opp('OPP-0001')).category, undefined);
  for (const bad of ['Growth', 'a b', '"><script>', '-x', '']) assert.equal(Opportunity.safeParse(opp('OPP-0001', { category: bad })).success, false, bad);
});

test('categories: defaults follow the theater; a project can name its own; nothing drops off the chart', () => {
  const items = [opp('OPP-0001'), opp('OPP-0002', { theater: 'social' }), opp('OPP-0003', { category: 'research' })];
  const d = categorize({}, items);
  assert.deepEqual(d.categories.map((c) => c.id), ['product', 'business', 'community', 'social', 'research']);
  assert.deepEqual([...d.of.values()], ['product', 'social', 'research']);

  const own = categorize({ categories: [{ id: 'booking', name: 'Booking', color: '#112233' }, { id: 'growth', theater: 'social' }] }, items);
  assert.deepEqual(own.categories.map((c) => [c.id, c.name]), [['booking', 'Booking'], ['growth', 'Growth'], ['other', 'Other'], ['research', 'Research']]);
  assert.deepEqual([...own.of.values()], ['other', 'growth', 'research'], 'no category and no matching theater: the "other" planet');
  for (const c of own.categories) assert.match(c.color, /^#[0-9a-fA-F]{6}$/);
});

test('model: each category is a planet with its items, stages and weather', () => {
  const s = buildSnapshot(
    input({
      opportunities: [opp('OPP-0001', { status: 'selected' }), opp('OPP-0002', { status: 'done', actuals: { effort: 2, completed_at: hoursAgo(30) } }), opp('OPP-0003', { status: 'candidate', scores: undefined, acceptance: [], theater: 'business' }), opp('OPP-0004', { status: 'selected' })],
      agents: [{ id: 'builder-a', role: 'builder', startedAt: hoursAgo(3), lastSeenAt: hoursAgo(0.2), readCursor: null }],
      claims: [
        { opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(3), heartbeatAt: hoursAgo(0.2) },
        { opp: 'OPP-0004', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(3), heartbeatAt: hoursAgo(0.2) },
      ],
      prs: [{ pr: 7, request: { pr: 7, author: 'builder-a', branch: 'b', opp: 'OPP-0004', at: hoursAgo(1) }, reviews: [], head: 'a'.repeat(40) }],
    }),
  );
  assert.deepEqual(s.items.map((i) => [i.id, i.category, i.stage]), [['OPP-0001', 'product', 3], ['OPP-0002', 'product', 5], ['OPP-0003', 'business', 0], ['OPP-0004', 'product', 4]]);
  const product = s.project.categories.find((c) => c.id === 'product')!;
  assert.deepEqual({ open: product.open, done: product.done, inFlight: product.inFlight, gates: product.waitingAtGates, condition: product.condition }, { open: 2, done: 1, inFlight: 2, gates: 1, condition: 'contested' });
  assert.equal(s.project.categories.find((c) => c.id === 'social')!.open, 0, 'an empty planet is still in the system');
  assert.equal(s.project.star.shipped7d, 1);
});

test('model: the star is the AI crew, and says why it is not at full strength', () => {
  const clean = buildSnapshot(input({ opportunities: [opp('OPP-0001')], agents: [{ id: 'builder-a', role: 'builder', startedAt: hoursAgo(3), lastSeenAt: hoursAgo(0.2), readCursor: null }], claims: [{ opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(1), heartbeatAt: hoursAgo(0.2) }] }));
  assert.deepEqual([clean.project.star.state, clean.project.star.score, clean.project.star.reasons], ['steady', 100, []]);

  const rough = buildSnapshot(
    input({
      opportunities: [opp('OPP-0001')],
      claims: [{ opp: 'OPP-0001', agent: 'builder-a', branch: 'b', claimedAt: hoursAgo(60), heartbeatAt: hoursAgo(50) }],
      events: [{ id: 'e1', from: 'builder-a', theater: 'platform', severity: 'incident', title: 'down', at: hoursAgo(1) }],
      messages: [{ id: 'm1', from: 'builder-a', to: ['human'], kind: 'blocker', at: hoursAgo(1), body: 'stuck' }],
    }),
  );
  assert.equal(rough.project.star.state, 'busy');
  assert.equal(rough.project.star.score, 100 - 20 - 15 - 5);
  assert.equal(rough.project.star.reasons.length, 3);
  assert.equal(rough.project.categories.find((c) => c.id === 'product')!.condition, 'burning');
  assert.ok(rough.oracle.needsYou.every((n) => 'opp' in n), 'every ask says which item it is about, so the chart can fly there');

  const empty = buildSnapshot(input());
  assert.equal(empty.project.star.state, 'dormant');
  assert.match(empty.project.star.reasons[0]!, /no agents/);
});

test('sky: alone without a portfolio; with one, this project joins its venture and wins over a stale copy of itself', () => {
  const alone = buildSnapshot(input({ projectName: 'shop' }));
  assert.deepEqual(alone.sky.ventures.map((v) => [v.name, v.projects.map((p) => [p.id, p.current])]), [['shop', [['shop', true]]]]);

  const other = { id: 'ledger', name: 'Ledger', state: 'busy' as const, score: 70, open: 3, done: 9, needsYou: 1, agents: 2, categories: [] };
  const portfolio = Portfolio.parse({ ventures: [{ id: 'acme', name: 'Acme', projects: [{ ...other, id: 'shop', name: 'old copy' }, other] }, { id: 'empty', name: 'Empty', projects: [] }] });
  const s = buildSnapshot(input({ project: { name: 'Shop', venture: 'Acme' }, portfolio }));
  assert.deepEqual(s.sky.ventures.map((v) => [v.id, v.projects.map((p) => [p.id, p.name, p.current])]), [['acme', [['shop', 'Shop', true], ['ledger', 'Ledger', false]]]]);
  assert.equal(s.project.venture, 'Acme');

  const twins = Portfolio.parse({ ventures: [{ id: 'acme', name: 'Acme', projects: [other] }, { id: 'beta', name: 'Beta', projects: [{ ...other, id: 'shop', name: 'Another shop' }] }] });
  assert.deepEqual(buildSnapshot(input({ project: { name: 'Shop', venture: 'Acme' }, portfolio: twins })).sky.ventures.map((v) => v.projects.map((p) => p.name)), [['Shop', 'Ledger'], ['Another shop']], 'a same-named project in another venture stays');
  const twinIds = buildSnapshot(input({ project: { name: 'Shop', venture: 'Acme' }, portfolio: twins })).sky.ventures.flatMap((v) => v.projects.map((p) => p.id));
  assert.equal(new Set(twinIds).size, twinIds.length, 'project ids are unique across the sky, so a twin never takes over the live system');
  assert.equal(twinIds[0], 'shop', 'the live project keeps its id');
  assert.deepEqual(categorize({ categories: [{ id: 'a' }, { id: 'a', name: 'Again' }, { id: 'b' }] }, []).categories.map((c) => c.id), ['a', 'b'], 'a repeated category id is one planet');
  const elsewhere = buildSnapshot(input({ project: { name: 'Shop', venture: 'Somewhere New' }, portfolio }));
  assert.deepEqual(elsewhere.sky.ventures.map((v) => v.id), ['somewhere-new', 'acme']);
});

test('config: a bad project block or portfolio file is a warning, never a crash, and never markup', () => {
  const dir = tmp();
  const warnings: string[] = [];
  assert.deepEqual(loadProjectConfig(dir, warnings), {}, 'no lodestar.yaml');
  writeFileSync(join(dir, 'lodestar.yaml'), 'autonomy:\n  level: guided\nproject:\n  name: Shop\n  venture: Acme\n  categories:\n    - { id: booking, color: "#4fc3d9" }\n');
  assert.deepEqual(loadProjectConfig(dir, warnings), { name: 'Shop', venture: 'Acme', categories: [{ id: 'booking', color: '#4fc3d9' }] });
  assert.deepEqual(warnings, []);
  writeFileSync(join(dir, 'lodestar.yaml'), 'project:\n  categories:\n    - { id: "x\\" onload=\\"alert(1)", color: "red;background:url(x)" }\n');
  assert.deepEqual(loadProjectConfig(dir, warnings), {});
  assert.match(warnings[0]!, /project is invalid/);

  const file = join(dir, 'portfolio.json');
  const good = { id: 'p', name: 'P', state: 'steady', score: 90, open: 1, done: 1, needsYou: 0, agents: 1 };
  writeFileSync(file, JSON.stringify({ ventures: [{ id: 'v', name: 'V', projects: [good] }] }));
  assert.equal(loadPortfolio(file)!.ventures[0]!.projects[0]!.categories.length, 0);
  for (const bad of [{ ...good, id: '<img>' }, { ...good, state: 'on fire' }, { ...good, url: 'javascript:alert(1)' }, { ...good, categories: [{ id: 'c', name: 'C', color: 'url(x)', open: 0, done: 0 }] }]) {
    const w: string[] = [];
    writeFileSync(file, JSON.stringify({ ventures: [{ id: 'v', name: 'V', projects: [bad] }] }));
    assert.equal(loadPortfolio(file, w), null, JSON.stringify(bad));
    assert.match(w[0]!, /portfolio file is invalid/);
  }
  const w: string[] = [];
  assert.equal(loadPortfolio(join(dir, 'missing.json'), w), null);
  assert.match(w[0]!, /could not be read/);
});

test('demo: a sky of fictional ventures around the demo project', () => {
  const s = buildSnapshot(new DemoWorld().input());
  assert.ok(s.sky.ventures.length >= 3);
  assert.ok(s.sky.ventures.every((v) => /\(fictional\)/.test(v.name)), 'every demo venture says it is made up');
  const current = s.sky.ventures.flatMap((v) => v.projects).filter((p) => p.current);
  assert.deepEqual(current.map((p) => p.name), ['Lodestar (demo)']);
  assert.deepEqual(s.project.categories.map((c) => c.id), ['product', 'business', 'community', 'social']);
  assert.ok(s.items.every((i) => s.project.categories.some((c) => c.id === i.category)));
});

test('cli: observatory --entry prints this project as one portfolio entry', () => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'observatory', '--entry', '--demo'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { venture: string; project: unknown };
  const p = SkyProject.parse(out.project);
  assert.equal(p.id, 'lodestar-demo');
  assert.ok(!('current' in (out.project as object)));
});

test('page and 3D module: commands from the chart use the page\'s one path; agent text never becomes markup', () => {
  const page = readFileSync('src/warroom/page.html', 'utf8');
  const names = /const COMMAND_NAMES = (\[[^\]]+\]);/.exec(page)![1]!;
  assert.deepEqual(JSON.parse(names.replace(/'/g, '"')), [...COMMANDS], 'the page accepts exactly the server\'s commands from the chart');
  assert.match(page, /act\(a\) \{\s*if \(!a \|\| !COMMAND_NAMES\.includes\(a\.cmd\)\) return;\s*if \(!S\.canCommand\)/);
  const sky = readFileSync('src/warroom/sky3d.js', 'utf8');
  assert.doesNotMatch(sky, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|fetch\(|XMLHttpRequest/, 'the 3D module builds DOM with textContent only and sends nothing itself');
  assert.match(sky, /bridge\.act\(\{ cmd: 'dispatch'/);
  assert.match(sky, /const RING_GATES = \[\['plan', [\d.]+, '#\w+'\], \['review', [\d.]+, '#\w+'\], \['release', [\d.]+, '#\w+'\], \['publish', [\d.]+, '#\w+'\]\];/, 'the gates ring every planet in the order work crosses them');
  assert.match(page, /CONFIRM_ALWAYS = \['merge', 'ship', 'release-claim', 'approve-post'\]/);
  assert.doesNotMatch(page + sky, /battle|war table|barracks|citadel/i);
});

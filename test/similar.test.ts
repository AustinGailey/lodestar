import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Opportunity as Opp } from '../src/matrix/schema.ts';
import { loadMatrix } from '../src/matrix/load.ts';
import { DEFAULT_SIMILAR_THRESHOLD, findSimilar, renderSimilar, tokens } from '../src/matrix/similar.ts';
import { git } from '../src/git.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'src', 'cli.ts');

const opp = (id: string, title: string, summary: string, over: Partial<Opp> = {}): Opp => ({
  id,
  title,
  type: 'build',
  pillar: 'risks-opportunities',
  status: 'candidate',
  summary,
  source: ['test'],
  depends_on: [],
  agent_mode: 'autonomous',
  acceptance: [],
  ...over,
});

const SMALL = [
  opp('OPP-0001', 'Sprint files and burndown', 'Scrum sprints with a burndown chart computed from merge history.'),
  opp('OPP-0002', 'Credential vault and audit log', 'Secret storage and an append-only audit of every agent action.', { status: 'done' }),
  opp('OPP-0003', 'Company docs connector', 'Pull existing docs into the source of truth.', { status: 'rejected' }),
];

test('similar: tokens drop stop words and bare numbers, cut plain endings, keep other scripts', () => {
  assert.deepEqual(tokens('The connectors are proposing 12 burndown charts for Lodestar'), ['connector', 'propos', 'burndown', 'chart']);
  assert.deepEqual(tokens('Ein Überblick über größere Änderungen'), ['ein', 'überblick', 'über', 'größer', 'änderungen']);
  assert.deepEqual(tokens('of the and 2026'), []);
});

test('similar: the same idea in the same words scores 1, an unrelated one 0', () => {
  const same = findSimilar({ title: SMALL[0]!.title, summary: SMALL[0]!.summary }, SMALL);
  assert.equal(same.matches[0]?.id, 'OPP-0001');
  assert.equal(same.matches[0]?.score, 1);
  const none = findSimilar({ title: 'Shell completion for zsh' }, SMALL);
  assert.deepEqual([none.matches, none.nearest], [[], []]);
});

test('similar: finished and rejected items still count as duplicates', () => {
  assert.equal(findSimilar({ title: 'Audit log and a vault for credentials' }, SMALL).matches[0]?.id, 'OPP-0002');
  assert.equal(findSimilar({ title: 'Connector for company docs' }, SMALL).matches[0]?.id, 'OPP-0003');
});

test('similar: the threshold decides a match; the limit cuts the nearest list and never the matches', () => {
  const idea = { title: 'Burndown', summary: 'A chart of the audit history.' };
  const loose = findSimilar(idea, SMALL, { threshold: 0.01, limit: 1 });
  assert.equal(loose.nearest.length, 1);
  assert.ok(loose.matches.length >= 2, 'every item over the threshold is a match, whatever the limit');
  assert.deepEqual(findSimilar(idea, SMALL, { threshold: 1 }).matches, []);
  assert.equal(findSimilar(idea, SMALL).threshold, DEFAULT_SIMILAR_THRESHOLD);
  for (let i = 1; i < loose.matches.length; i++) assert.ok(loose.matches[i - 1]!.score >= loose.matches[i]!.score, 'best first');
});

test('similar: the printed result says match or no match and names the shared words', () => {
  const hit = renderSimilar(findSimilar({ title: 'Scrum sprints and burndown' }, SMALL));
  assert.match(hit, /^MATCH: 1 item\(s\)/);
  assert.match(hit, /OPP-0001 {2}candidate/);
  assert.match(hit, /shares: .*burndown/);
  assert.match(renderSimilar(findSimilar({ title: 'Shell completion' }, SMALL)), /^No item at or over 0\.3\./);
});

/**
 * Ideas restated from each section of docs/vision.md, against the matrix in this repo. `expect`
 * names the item each one duplicates; `[]` says the matrix has no such item. A threshold or
 * scoring change that hides a duplicate, or flags new work, fails here by name.
 */
const VISION: { section: string; title: string; summary: string; expect: string[] }[] = [
  { section: 'p35', title: 'Auto-generated Existing Systems artifact', summary: 'The scary auto-generated artifact about existing systems that provides context to the core offering deliverable.', expect: ['OPP-0022'] },
  { section: 'p35', title: 'Evidence of measurable velocity', summary: 'Agility leads to measurable velocity improvements: record actual effort and report estimate accuracy by type and pillar.', expect: ['OPP-0013'] },
  { section: 'p36', title: 'Flow: Discovery, Opportunity Matrix, parallel lanes, the Oracle', summary: 'Discovery feeds the Opportunity Matrix; the Matrix feeds Skill Builder and Automation Builder as two parallel lanes, and both feed the Oracle.', expect: ['OPP-0028'] },
  { section: 'p37', title: 'Discovery feed: read-only GitHub connector', summary: 'Discovery Buddy sets up a data feed from the codebase: repos, CI and deploy configs mapped into the Source of Truth.', expect: ['OPP-0018'] },
  { section: 'p37', title: 'Discovery: pull company docs and SOPs', summary: 'Map company docs (Confluence, Notion) and SOPs into the Source of Truth scaffold.', expect: ['OPP-0021'] },
  { section: 'p37', title: 'User creds and network access for Discovery', summary: 'The initial request asks for user creds, like a new employee, and a company network connection: store secrets with least privilege and audit agent actions.', expect: ['OPP-0016'] },
  { section: 'p38', title: 'Skill catalog: skills as MCP tools', summary: 'Skill Buddy builds new platform integrations and registers them to the skill catalog, on a shared agent runtime.', expect: ['OPP-0017'] },
  { section: 'p39', title: 'Offer calculated objectives to select for PIs', summary: 'Propose PI objectives from ranked, ready work; the human selects.', expect: ['OPP-0009'] },
  { section: 'p39', title: 'Scrum style sprints and burndown', summary: 'Sprint scope files and a burndown chart from merge history.', expect: ['OPP-0010'] },
  { section: 'p39', title: 'Effort and dependencies project map', summary: 'Update the effort and dependencies project map: render the dependency graph as a Mermaid chart.', expect: ['OPP-0005'] },
  { section: 'p39', title: 'Opportunity Buddy digs deeper as needed', summary: 'Buddy identifies toil, risks and feasibility, scores candidates with a rationale and investigates when uncertain.', expect: ['OPP-0008'] },
  { section: 'p39', title: 'Opportunity Buddy intake skill', summary: 'A skill that reads new sources and drafts candidate opportunities, citing evidence.', expect: ['OPP-0007'] },
  { section: 'p40', title: 'Automation Builder as a lane beside Skill Builder', summary: 'The Opportunity Matrix feeds Skill Builder and Automation Builder as parallel lanes, and both feed the Oracle.', expect: ['OPP-0028'] },
  // The one part of the vision the matrix does not hold yet: the Builder Buddy itself. Intake should propose it.
  { section: 'p40', title: 'Builder Buddy assembles automations from skill combos', summary: 'Builder Buddy looks at the opportunity matrix, defines triggers and assembles automations (skill combos), then tests against security requirements.', expect: [] },
  { section: 'p41', title: 'Automation Builder hands off to the automation engine', summary: 'The automation builder hands the automation to the automation engine, which the Oracle lives on; architecture decision on runner and automation engine.', expect: ['OPP-0031'] },
  { section: 'p41', title: "The Oracle's default autonomy", summary: 'How much the Oracle may do without a human by default, and which stacks the first connectors target.', expect: ['OPP-0026'] },
];

/** The same ideas as existing items, in other words: only the summary shares vocabulary with the item. */
const REWORDED: { title: string; summary: string; expect: string }[] = [
  { title: 'Iteration tracking with a remaining-work chart', summary: 'Scrum sprints: keep a scope file for each sprint and draw the burndown from the history of merged, done work.', expect: 'OPP-0010' },
  { title: 'Budget guard: stop picking up work when agent cost passes a weekly limit', summary: 'Log what each agent run cost, print spend in the reports and pause pickup at a cap.', expect: 'OPP-0050' },
];

const NEW_IDEAS: { title: string; summary: string }[] = [
  { title: 'Shell completion for bash, zsh and fish', summary: 'Tab completion of subcommands and flags, generated from the help text.' },
  { title: 'Translate the operating manual into Spanish and French', summary: 'Localised copies of the agent checklist so non-English teams can adopt the tool.' },
  { title: 'Weekly digest email of dependency vulnerabilities', summary: 'Run npm audit on a schedule and mail the findings.' },
  { title: 'Slack adapter: read a workspace channel', summary: 'Read member counts and unanswered threads from a chat workspace.' },
];

test('similar on this repo: every idea restated from docs/vision.md (p35 to p41) is flagged against the item that already holds it', () => {
  const { opportunities, errors } = loadMatrix(ROOT);
  assert.deepEqual(errors, []);
  assert.deepEqual([...new Set(VISION.map((v) => v.section))], ['p35', 'p36', 'p37', 'p38', 'p39', 'p40', 'p41'], 'every vision section is covered');
  for (const v of VISION) {
    const r = findSimilar(v, opportunities);
    const got = r.matches.map((m) => m.id);
    if (v.expect.length === 0) {
      assert.deepEqual(got, [], `${v.section} "${v.title}" is not in the matrix, but matched ${got.join(', ')}`);
      continue;
    }
    assert.equal(got[0], v.expect[0], `${v.section} "${v.title}" should match ${v.expect[0]} first; nearest: ${r.nearest.map((n) => `${n.id} ${n.score}`).join(', ')}`);
  }
});

test('similar on this repo: a reworded duplicate is still caught, and a truly new idea is not', () => {
  const { opportunities } = loadMatrix(ROOT);
  for (const d of REWORDED) {
    const r = findSimilar(d, opportunities);
    assert.equal(r.matches[0]?.id, d.expect, `"${d.title}" is ${d.expect} in other words; nearest: ${r.nearest.map((n) => `${n.id} ${n.score}`).join(', ')}`);
  }
  for (const idea of NEW_IDEAS) {
    const r = findSimilar(idea, opportunities);
    assert.deepEqual(r.matches.map((m) => `${m.id} ${m.score}`), [], `"${idea.title}" is new work`);
  }
});

const tsx = import.meta.resolve('tsx');
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, ['--import', tsx, CLI, ...args], { cwd, encoding: 'utf8' });

test('similar CLI: exit 0 for none, 1 for a match, 2 for a usage error, and it never needs the bus', () => {
  const none = run(ROOT, ['similar', '--title', NEW_IDEAS[0]!.title, '--summary', NEW_IDEAS[0]!.summary]);
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, new RegExp(`^No item at or over ${DEFAULT_SIMILAR_THRESHOLD}\\.`));

  const hit = run(ROOT, ['similar', '--title', 'Scrum style sprints and burndown', '--json']);
  assert.equal(hit.status, 1, hit.stderr);
  const parsed = JSON.parse(hit.stdout) as { threshold: number; matches: { id: string }[] };
  assert.equal(parsed.threshold, DEFAULT_SIMILAR_THRESHOLD);
  assert.equal(parsed.matches[0]?.id, 'OPP-0010');

  // A stricter threshold turns the same match into none: the flag is read.
  assert.equal(run(ROOT, ['similar', '--title', 'Scrum style sprints and burndown', '--threshold', '0.99']).status, 0);

  for (const bad of [['similar'], ['similar', '--title', ' '], ['similar', '--title', 'x', '--threshold', '0'], ['similar', '--title', 'x', '--threshold', 'high'], ['similar', '--title', 'x', '--limit', '0'], ['similar', '--title', 'x', '--no-such-flag'], ['similar', 'bare', 'words', '--title', 'x']]) {
    const r = run(ROOT, bad);
    assert.equal(r.status, 2, `${bad.join(' ')} -> ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /^error: /);
  }
});

/** A repo with no remote and no bus: just a matrix folder. */
function bareRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-similar-'));
  git(dir, ['init', '--quiet', '-b', 'main']);
  mkdirSync(join(dir, 'matrix', 'opportunities'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'matrix', 'opportunities', name), text);
  return dir;
}

const INTAKE_DRAFT = `id: OPP-0002
title: Builder Buddy assembles automations
type: skill
pillar: golden-path
status: candidate
summary: Drafted by intake.
source:
  - notes/p40-automation-builder
rationale:
  effort: "Provisional 5 (raw guess 3, corrected by lodestar velocity). Two modules and a command."
depends_on: []
agent_mode: agent+review
acceptance: []
`;

test('intake draft: a candidate with rationale.effort and no scores block passes `lodestar validate`; a lone scores.effort does not', () => {
  const ok = run(bareRepo({ 'OPP-0002.yaml': INTAKE_DRAFT }), ['validate']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /ok: 1 opportunities valid/);

  const lone = run(bareRepo({ 'OPP-0002.yaml': `${INTAKE_DRAFT}scores:\n  effort: 5\n` }), ['validate']);
  assert.equal(lone.status, 1);
  assert.match(lone.stderr, /OPP-0002\.yaml: scores\./);

  // An unreadable matrix is a usage error for `similar`, never "no match".
  const broken = run(bareRepo({ 'OPP-0002.yaml': `${INTAKE_DRAFT}scores:\n  effort: 5\n` }), ['similar', '--title', 'anything at all']);
  assert.equal(broken.status, 2, broken.stderr);
});

test('similar CLI: no matrix folder, no git repository and an idea with no words are exit 2 with one line, never exit 1 or a stack trace', () => {
  const noMatrix = mkdtempSync(join(tmpdir(), 'lodestar-similar-nomatrix-'));
  git(noMatrix, ['init', '--quiet', '-b', 'main']);
  const noRepo = mkdtempSync(join(tmpdir(), 'lodestar-similar-norepo-'));
  const cases: [string, string, string[]][] = [
    ['no matrix folder', noMatrix, ['similar', '--title', 'burndown chart']],
    ['no git repository', noRepo, ['similar', '--title', 'burndown chart']],
    ['only stop words', ROOT, ['similar', '--title', 'Opportunity items']],
    ['a single letter', ROOT, ['similar', '--title', 'x']],
  ];
  for (const [name, cwd, args] of cases) {
    // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp folder.
    const r = spawnSync(process.execPath, ['--import', tsx, CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } });
    assert.equal(r.status, 2, `${name} -> ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, '', name);
    assert.match(r.stderr, /^error: [^\n]+\n$/, `${name}: one line, no stack trace: ${r.stderr}`);
  }
});

test('similar: the module is pure and offline (no process, network, file or model import)', () => {
  const src = readFileSync(join(ROOT, 'src', 'matrix', 'similar.ts'), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['./schema.ts']);
  assert.match(src, /^import type /m, 'and that one import is types only');
  assert.doesNotMatch(src, /\bfetch\(|process\.|require\(|import\(/);
});

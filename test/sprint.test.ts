import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { git } from '../src/git.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { BAR_WIDTH, GOAL_MAX, HistoryError, MAX_SPRINT_DAYS, SPRINT_ID, SPRINT_STATUSES, Sprint, buildBurndown, checkSprints, nextSprintId, planAcceptance, planDraft, readHistory, renderBurndown, renderSprint, type History } from '../src/matrix/sprint.ts';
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
const as = (id: string, role: string) => ({ LODESTAR_AGENT: id, LODESTAR_ROLE: role });

const REASONS = { value: 'r', time_criticality: 'r', risk_reduction: 'r', feasibility: 'r', effort: 'r' };
const item = (id: string, over: Record<string, unknown> = {}) => {
  const { effort = 3, ...rest } = over as { effort?: number };
  return Opportunity.parse({
    id,
    title: 'An item',
    type: 'build',
    pillar: 'golden-path',
    status: 'scored',
    summary: 's',
    source: ['notes/x'],
    scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort },
    rationale: REASONS,
    agent_mode: 'autonomous',
    acceptance: ['it works'],
    ...rest,
  });
};
const finished = (o: Opportunity) => Opportunity.parse({ ...o, status: 'done', actuals: { effort: 1, completed_at: '2001-01-01' } });
const A = 'OPP-0101';
const B = 'OPP-0102';
const C = 'OPP-0103';
const sprint = (over: Record<string, unknown> = {}) => Sprint.parse({ id: 'SPRINT-01', status: 'draft', start: '2027-03-01', end: '2027-03-05', items: [A, B, C], ...over });
const history = (items: History['items'], over: Partial<History> = {}): History => ({ commit: 'a'.repeat(40), shallow: false, items, ...over });

// ── Sprint files ───────────────────────────────────────────────────────────────────────────────

test('sprint ids: one spelling per number, and the next id is one past the highest file name', () => {
  for (const ok of ['SPRINT-01', 'SPRINT-99', 'SPRINT-100']) assert.ok(SPRINT_ID.test(ok), ok);
  for (const bad of ['SPRINT-1', 'SPRINT-001', 'sprint-01', 'SPRINT-01.yaml', '../SPRINT-01', 'SPRINT-01/x', 'SPRINT-']) assert.ok(!SPRINT_ID.test(bad), bad);
  assert.equal(nextSprintId([]), 'SPRINT-01');
  assert.equal(nextSprintId(['SPRINT-01.yaml', 'SPRINT-07.yml', 'notes.txt', 'SPRINT-x.yaml']), 'SPRINT-08');
  assert.equal(nextSprintId(['SPRINT-99.yaml']), 'SPRINT-100');
});

test('sprint schema: dates, unique items, and status and decision block go together', () => {
  assert.equal(sprint().status, 'draft');
  const bad = (over: Record<string, unknown>) => assert.ok(!Sprint.safeParse({ ...sprint(), ...over }).success, JSON.stringify(over));
  bad({ end: '2027-02-28' });
  bad({ end: '2027-02-30' });
  bad({ start: '2027-01-01', end: '2027-12-31' });
  bad({ items: [] });
  bad({ items: [A, A] });
  bad({ items: ['../x'] });
  bad({ status: 'accepted' });
  bad({ decision: { by: 'human', on: '2027-03-01', note: '' } });
  bad({ done: [A] }); // nothing in a sprint file says what is finished
  bad({ goal: 'two\nlines' });
  bad({ goal: 'x'.repeat(GOAL_MAX + 1) });
  bad({ status: 'accepted', decision: { by: 'hu‮man', on: '2027-03-01', note: '' } });
  assert.ok(Sprint.safeParse({ ...sprint(), status: 'accepted', decision: { by: 'human', on: '2027-03-01', note: 'go' } }).success);
  assert.ok(Sprint.safeParse({ ...sprint(), start: '2027-03-01', end: '2027-03-01' }).success, 'a one-day sprint');
  assert.deepEqual([...SPRINT_STATUSES], ['draft', 'accepted']);
});

test('sprint draft (pure): refuses what is not a sprint, and renders the same bytes every time', () => {
  const opps = [item(A), item(B, { effort: 5 }), finished(item(C)), Opportunity.parse({ ...item('OPP-0104'), status: 'candidate', scores: undefined, rationale: undefined })];
  const draft = (over: Record<string, unknown> = {}) => planDraft(opps, { id: 'SPRINT-01', start: '2027-03-01', end: '2027-03-05', items: [A, B], ...over });
  const problems = (over: Record<string, unknown>) => {
    const r = draft(over);
    assert.ok(!r.ok, JSON.stringify(over));
    return r.ok ? '' : r.problems.join('\n');
  };
  assert.match(problems({ end: '2027-02-01' }), /--end is before --start/);
  assert.match(problems({ start: 'soon' }), /real day/);
  assert.match(problems({ end: '2028-03-01' }), new RegExp(`at most ${MAX_SPRINT_DAYS} days`));
  assert.match(problems({ items: [] }), /at least one item/);
  assert.match(problems({ items: [A, A] }), /OPP-0101 is listed twice/);
  assert.match(problems({ items: ['../../etc/passwd'] }), /item ids like OPP-0001/);
  assert.match(problems({ items: ['OPP-0999'] }), /OPP-0999 is not in the matrix/);
  assert.match(problems({ items: [C] }), /OPP-0103 is done: there is nothing left to burn down/);
  assert.match(problems({ items: ['OPP-0104'] }), /OPP-0104 has no estimate/);

  const ok = draft({ goal: '  ship\n‮alpha\t ' });
  assert.ok(ok.ok);
  if (!ok.ok) return;
  assert.equal(ok.sprint.goal, 'ship alpha');
  assert.equal(ok.text, renderSprint(ok.sprint));
  assert.match(ok.text, /^# SPRINT-01: a sprint plan/);
  assert.match(ok.text, /A draft decides nothing/);
  assert.deepEqual(Sprint.parse(YAML.parse(ok.text)), ok.sprint);
  const plain = draft();
  assert.ok(plain.ok && !('goal' in plain.sprint));
});

test('sprint accept (pure): one status line changes and a decision block is added; only a draft is accepted', () => {
  const text = renderSprint(sprint({ goal: 'alpha' }));
  const r = planAcceptance(text, { by: 'human-cccc', on: '2027-03-01', note: 'go\n$(echo no)‮' });
  assert.ok(r.ok);
  if (!r.ok) return;
  const [before, after] = [text.split('\n'), r.text.split('\n')];
  assert.deepEqual(after.slice(0, before.length - 1).filter((l, i) => l !== before[i]), ['status: accepted']);
  const accepted = Sprint.parse(YAML.parse(r.text));
  assert.deepEqual(accepted.decision, { by: 'human-cccc', on: '2027-03-01', note: 'go $(echo no)' });
  assert.deepEqual({ ...accepted, status: 'draft', decision: undefined }, { ...sprint({ goal: 'alpha' }), decision: undefined });
  const again = planAcceptance(r.text, { by: 'human-cccc', on: '2027-03-02' });
  assert.ok(!again.ok && /only a draft sprint can be accepted/.test(again.problems[0]!));
});

test('sprint validate rules: filename, duplicate id and unknown items', () => {
  const s = sprint();
  const known = [A, B, C];
  assert.deepEqual(checkSprints([{ file: 'SPRINT-01.yaml', sprint: s }], known), []);
  assert.ok(checkSprints([{ file: 'SPRINT-02.yaml', sprint: s }], known).some((e) => /filename must be SPRINT-01\.yaml/.test(e)));
  assert.ok(checkSprints([{ file: 'SPRINT-01.yaml', sprint: s }, { file: 'SPRINT-01.yml', sprint: s }], known).some((e) => /duplicate id SPRINT-01/.test(e)));
  assert.ok(checkSprints([{ file: 'SPRINT-01.yaml', sprint: s }], [A, B]).some((e) => /names OPP-0103, which is not in the matrix/.test(e)));
});

// ── The burndown, from a given history ─────────────────────────────────────────────────────────

test('burndown (pure): points remaining at the end of each day, and nothing for days that have not come', () => {
  const h = history([
    { id: A, points: 3, doneOn: '2027-03-02' },
    { id: B, points: 5, doneOn: '2027-03-04' },
    { id: C, points: 8, doneOn: null },
  ]);
  const b = buildBurndown(sprint(), h, '2027-03-04');
  assert.equal(b.scope_points, 16);
  assert.deepEqual(b.days.map((d) => [d.day, d.remaining]), [['2027-03-01', 16], ['2027-03-02', 13], ['2027-03-03', 13], ['2027-03-04', 8], ['2027-03-05', null]]);
  assert.deepEqual(b.days.map((d) => d.ideal), [12.8, 9.6, 6.4, 3.2, 0]);
  assert.equal(b.remaining_points, 8);
  assert.deepEqual(b.items, [{ id: A, points: 3, done_on: '2027-03-02' }, { id: B, points: 5, done_on: '2027-03-04' }, { id: C, points: 8, done_on: null }]);
  assert.deepEqual(b.notes, ['this sprint is a draft: no human has accepted it']);

  // The same inputs give the same result, and an earlier day hides what finished after it.
  assert.deepEqual(buildBurndown(sprint(), h, '2027-03-04'), b);
  const earlier = buildBurndown(sprint(), h, '2027-03-03');
  assert.deepEqual(earlier.days.map((d) => d.remaining), [16, 13, 13, null, null]);
  assert.equal(earlier.items[1]!.done_on, null);
  // After the sprint, the figure is the one at its end.
  assert.equal(buildBurndown(sprint(), history([...h.items.slice(0, 2), { id: C, points: 8, doneOn: '2027-03-09' }]), '2027-04-01').remaining_points, 8);
});

test('burndown (pure): notes say what the numbers cannot: not started, no estimate, early, late, shallow', () => {
  const accepted = sprint({ status: 'accepted', decision: { by: 'human', on: '2027-02-27', note: '' } });
  const notStarted = buildBurndown(accepted, history([{ id: A, points: 3, doneOn: null }, { id: B, points: 5, doneOn: null }, { id: C, points: 8, doneOn: null }]), '2027-02-28');
  assert.deepEqual(notStarted.notes, ['the sprint has not started']);
  assert.ok(notStarted.days.every((d) => d.remaining === null));
  assert.equal(notStarted.remaining_points, 16);

  const b = buildBurndown(accepted, history([{ id: A, points: null, doneOn: null }, { id: B, points: 5, doneOn: '2027-02-20' }, { id: C, points: 8, doneOn: '2027-03-07' }], { shallow: true }), '2027-03-10');
  assert.equal(b.scope_points, 13);
  assert.deepEqual(b.days.map((d) => d.remaining), [8, 8, 8, 8, 8]);
  assert.deepEqual(b.notes.map((n) => n.split(':')[0]), [A, B, C, 'this clone is shallow']);
  assert.match(b.notes[0]!, /no estimate, counted as 0 points/);
  assert.match(b.notes[1]!, /finished before the sprint started/);
  assert.match(b.notes[2]!, /finished after the sprint ended/);
  assert.throws(() => buildBurndown(accepted, history([]), '2027-03-01'), HistoryError);
});

test('burndown (text): one row per day with a bar, the items, and no caller text that could mislead', () => {
  const s = sprint({ status: 'accepted', goal: 'ship alpha', decision: { by: 'human-cccc', on: '2027-02-27', note: 'go' } });
  const text = renderBurndown(buildBurndown(s, history([{ id: A, points: 3, doneOn: '2027-03-02' }, { id: B, points: 5, doneOn: null }, { id: C, points: 8, doneOn: null }]), '2027-03-03'), s);
  const lines = text.split('\n');
  assert.match(lines[0]!, /^SPRINT-01 BURNDOWN \(2027-03-01 to 2027-03-05, 5 days; accepted by human-cccc on 2027-02-27\)$/);
  assert.ok(lines.includes('  goal: ship alpha'));
  assert.ok(lines.includes('  scope: 3 items, 16 points; remaining on 2027-03-03: 13 points'));
  assert.ok(lines.some((l) => /read from git history at commit a{12}: nothing here is tallied by hand/.test(l)));
  const row = (d: string) => lines.find((l) => l.startsWith(`  ${d}`))!.trim().split(/\s+/);
  assert.deepEqual(row('2027-03-01'), ['2027-03-01', '16', '12.8', '#'.repeat(BAR_WIDTH)]);
  assert.deepEqual(row('2027-03-02'), ['2027-03-02', '13', '9.6', '#'.repeat(Math.round((13 / 16) * BAR_WIDTH))]);
  assert.deepEqual(row('2027-03-04'), ['2027-03-04', '-', '3.2']);
  assert.deepEqual(row(A), [A, '3', '2027-03-02']);
  assert.deepEqual(row(B), [B, '5', '-']);
});

// ── History, from a real repository ────────────────────────────────────────────────────────────

const yaml = (o: Opportunity) => YAML.stringify(o);
const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' });
/**
 * A clone whose main has three sprint items and this history:
 * 02-27 items added (A 3, B 5, C 8 points); 03-02 A done; 03-03 B done on a side branch, merged
 * into main on 03-04; 03-04 C done, 03-05 C reopened, 03-08 C done again.
 */
function repoWithHistory(): { dir: string; origin: string } {
  const { origin, clones } = makeRemote(1);
  const dir = clones[0]!;
  const file = (id: string) => join(dir, 'matrix', 'opportunities', `${id}.yaml`);
  const commit = (iso: string, message: string) => {
    git(dir, ['add', '.']);
    git(dir, ['commit', '--quiet', '-m', message], { env: at(iso) });
  };
  const [a, b, c] = [item(A), item(B, { effort: 5 }), item(C, { effort: 8 })];
  // The seed's own OPP-0001 is selected: reject it, so the fixture is only what is written here.
  writeFileSync(file('OPP-0001'), yaml(Opportunity.parse({ ...YAML.parse(readFileSync(file('OPP-0001'), 'utf8')), status: 'rejected' })));
  for (const o of [a, b, c]) writeFileSync(file(o.id), yaml(o));
  commit('2027-02-27T10:00:00Z', 'items');
  writeFileSync(file(A), yaml(finished(a)));
  commit('2027-03-02T23:30:00Z', 'A done');
  git(dir, ['checkout', '--quiet', '-b', 'side']);
  writeFileSync(file(B), yaml(finished(b)));
  commit('2027-03-03T09:00:00Z', 'B done, on a branch');
  git(dir, ['checkout', '--quiet', 'main']);
  writeFileSync(file(C), yaml(finished(c)));
  commit('2027-03-04T08:00:00Z', 'C done');
  git(dir, ['merge', '--quiet', '--no-ff', '-m', 'merge B', 'side'], { env: at('2027-03-04T12:00:00Z') });
  writeFileSync(file(C), yaml(c));
  commit('2027-03-05T08:00:00Z', 'C reopened');
  writeFileSync(file(C), yaml(finished(c)));
  commit('2027-03-08T08:00:00Z', 'C done again');
  return { dir, origin };
}

test('history: points are the estimate at the commit; the finish day is the first-parent commit that set the item done', () => {
  const { dir } = repoWithHistory();
  const h = readHistory(dir, 'HEAD', [A, B, C]);
  assert.match(h.commit, /^[0-9a-f]{40}$/);
  assert.equal(h.shallow, false);
  assert.deepEqual(h.items, [
    { id: A, points: 3, doneOn: '2027-03-02' },
    // Finished on a branch on 03-03, but it reached main with the merge on 03-04: the merge is the day.
    { id: B, points: 5, doneOn: '2027-03-04' },
    // Reopened and finished again: the later run counts.
    { id: C, points: 8, doneOn: '2027-03-08' },
  ]);
  assert.deepEqual(readHistory(dir, 'HEAD', [A, B, C]), h, 'the same commit reads the same');
  // At an older commit, the history is the one that commit had.
  assert.deepEqual(readHistory(dir, git(dir, ['rev-parse', 'HEAD~2']), [A, B, C]).items.map((i) => i.doneOn), ['2027-03-02', '2027-03-04', '2027-03-04']);
  assert.deepEqual(readHistory(dir, 'side', [A, B, C]).items.map((i) => i.doneOn), ['2027-03-02', '2027-03-03', null]);
});

test('history: the working tree, the manual `completed_at` and uncommitted edits are never read', () => {
  const { dir } = repoWithHistory();
  const before = readHistory(dir, 'HEAD', [A, B, C]);
  // Every fixture says completed_at 2001-01-01: no finish day comes from it.
  assert.ok(before.items.every((i) => i.doneOn !== '2001-01-01'));
  writeFileSync(join(dir, 'matrix', 'opportunities', `${A}.yaml`), yaml(item(A, { effort: 20 })));
  assert.deepEqual(readHistory(dir, 'HEAD', [A, B, C]), before);
});

test('history: a ref or an id that is not plain is refused before git runs, and the message repeats no caller text', () => {
  const { dir } = repoWithHistory();
  for (const ref of ['--output=/tmp/x', '-n1', 'HEAD;id', 'a..b', 'main\n', '$(id)', '']) {
    assert.throws(() => readHistory(dir, ref, [A]), (e: unknown) => e instanceof HistoryError && !e.message.includes(ref.trim() || '\u0000'), ref);
  }
  assert.throws(() => readHistory(dir, 'no-such-branch', [A]), (e: unknown) => e instanceof HistoryError && /not a commit in this repository/.test(e.message) && !e.message.includes('no-such-branch'));
  assert.throws(() => readHistory(dir, 'HEAD', ['../../x']), HistoryError);
  assert.throws(() => readHistory(dir, 'HEAD', ['OPP-0999']), /OPP-0999 is not a valid item at commit [0-9a-f]{12}/);
});

test('history: an inherited GIT_DIR or object directory cannot redirect the read', () => {
  const { dir } = repoWithHistory();
  const other = makeRemote(1).clones[0]!;
  const expected = readHistory(dir, 'HEAD', [A, B, C]);
  const saved = { ...process.env };
  try {
    process.env.GIT_DIR = join(other, '.git');
    process.env.GIT_WORK_TREE = other;
    process.env.GIT_OBJECT_DIRECTORY = join(other, '.git', 'objects');
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.bare';
    process.env.GIT_CONFIG_VALUE_0 = 'true';
    assert.deepEqual(readHistory(dir, 'HEAD', [A, B, C]), expected);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  }
});

test('history: a replace ref does not rewrite what is read, and a shallow clone is reported', () => {
  const { dir, origin } = repoWithHistory();
  const expected = readHistory(dir, 'HEAD', [A, B, C]);
  // Replace the commit that finished A with its parent's content: the committed history still wins.
  const finishedA = git(dir, ['log', '--format=%H', '--grep', '^A done$', 'main']);
  git(dir, ['replace', finishedA, `${finishedA}~1`]);
  assert.deepEqual(readHistory(dir, 'HEAD', [A, B, C]), expected);

  git(dir, ['push', '--quiet', 'origin', 'main']);
  const shallow = join(dir, '..', 'shallow');
  git(join(dir, '..'), ['clone', '--quiet', '--depth', '1', `file://${origin}`, shallow]);
  const h = readHistory(shallow, 'HEAD', [A, B, C]);
  assert.equal(h.shallow, true);
  assert.match(buildBurndown(sprint(), h, '2027-03-10').notes.join('\n'), /this clone is shallow/);
});

// ── The commands ───────────────────────────────────────────────────────────────────────────────

const changed = (dir: string) => git(dir, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean).map((l) => l.slice(3)).filter((f) => !f.startsWith('.lodestar/')).sort();
const busHead = (origin: string) => {
  const r = spawnSync('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', 'refs/heads/lodestar-bus'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};
const SPRINT_YAML = renderSprint(sprint({ end: '2027-03-08' }));
function withSprint(dir: string, text = SPRINT_YAML): string {
  mkdirSync(join(dir, 'matrix', 'sprints'), { recursive: true });
  const file = join(dir, 'matrix', 'sprints', 'SPRINT-01.yaml');
  writeFileSync(file, text);
  return file;
}

test('sprint burndown (cli): renders points remaining per day from git history, read-only, the same every time', () => {
  const { dir, origin } = repoWithHistory();
  // With no sprint directory, validate passes and burndown says there is nothing to read.
  assert.ok(!existsSync(join(dir, 'matrix', 'sprints')));
  assert.equal(run(dir, ['validate']).code, 0);
  const none = run(dir, ['sprint', 'burndown']);
  assert.equal(none.code, 1);
  assert.match(none.err, /there is no sprint file/);

  withSprint(dir);
  assert.equal(run(dir, ['validate']).code, 0);
  const before = changed(dir);
  const bus = busHead(origin);
  // No identity at all, and the remote is gone: a burndown needs no bus and no network.
  git(dir, ['remote', 'set-url', 'origin', join(dir, 'no-such-remote.git')]);
  const r = run(dir, ['sprint', 'burndown', '--date', '2027-03-06']);
  assert.equal(r.code, 0, r.err);
  const rows = r.out.split('\n').filter((l) => /^  2027-/.test(l)).map((l) => l.trim().split(/\s+/).slice(0, 2));
  assert.deepEqual(rows, [['2027-03-01', '16'], ['2027-03-02', '13'], ['2027-03-03', '13'], ['2027-03-04', '8'], ['2027-03-05', '8'], ['2027-03-06', '8'], ['2027-03-07', '-'], ['2027-03-08', '-']]);
  assert.match(r.out, /scope: 3 items, 16 points; remaining on 2027-03-06: 8 points/);
  assert.match(r.out, /note: this sprint is a draft: no human has accepted it/);
  assert.equal(run(dir, ['sprint', 'burndown', 'SPRINT-01', '--date', '2027-03-06']).out, r.out, 'identical bytes');
  assert.deepEqual(changed(dir), before, 'nothing was written');
  assert.equal(busHead(origin), bus);

  // The last day: C was finished again on 03-08. As JSON, with the commit it was read at.
  const json = JSON.parse(run(dir, ['sprint', 'burndown', '--date', '2027-03-08', '--json']).out);
  assert.equal(json.remaining_points, 0);
  assert.equal(json.commit, git(dir, ['rev-parse', 'HEAD']));
  assert.deepEqual(json.days.map((d: { remaining: number }) => d.remaining), [16, 13, 13, 8, 8, 8, 8, 0]);
  // Another ref has another history.
  assert.match(run(dir, ['sprint', 'burndown', '--ref', 'side', '--date', '2027-03-08']).out, /remaining on 2027-03-08: 8 points/);

  // Refusals: nothing caller-written comes back, and nothing is read outside the sprint folder.
  for (const args of [['sprint', 'burndown', '../SPRINT-01'], ['sprint', 'burndown', 'SPRINT-02'], ['sprint', 'burndown', '--date', '2027-02-30'], ['sprint', 'burndown', '--ref', '--upload-pack=x'], ['sprint', 'burndown', '--ref', 'nope$(id)'], ['sprint', 'burndown', 'SPRINT-01', 'SPRINT-01'], ['sprint'], ['sprint', 'show']]) {
    const bad = run(dir, args);
    assert.equal(bad.code, 1, args.join(' '));
    assert.doesNotMatch(bad.err, /\$\(id\)|upload-pack/);
  }
  // An item that is only in the working tree has no history to read.
  writeFileSync(join(dir, 'matrix', 'opportunities', 'OPP-0105.yaml'), yaml(item('OPP-0105')));
  withSprint(dir, renderSprint(sprint({ items: [A, 'OPP-0105'] })));
  assert.match(run(dir, ['sprint', 'burndown']).err, /no burndown: OPP-0105 is not a valid item at commit/);
});

test('sprint draft (cli): writes exactly one new sprint file and nothing else, and never overwrites', () => {
  const { dir, origin } = repoWithHistory();
  for (const [id, o] of [['OPP-0106', item('OPP-0106')], ['OPP-0107', item('OPP-0107', { effort: 2 })]] as const) writeFileSync(join(dir, 'matrix', 'opportunities', `${id}.yaml`), yaml(o));
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'open items'], { env: at('2027-03-09T08:00:00Z') });
  const bus = busHead(origin);
  const args = ['sprint', 'draft', '--start', '2027-03-15', '--end', '2027-03-26', '--items', 'OPP-0106,OPP-0107', '--goal', 'ship alpha\n$(echo no)'];
  const dry = run(dir, [...args, '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /^# SPRINT-01: a sprint plan/);
  assert.deepEqual(changed(dir), []);

  const first = run(dir, args);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /wrote matrix\/sprints\/SPRINT-01\.yaml, and nothing else: 2 item\(s\), 2027-03-15 to 2027-03-26\. It is a draft: no item changed/);
  assert.doesNotMatch(first.out, /echo no/, 'the goal is not echoed back');
  assert.deepEqual(changed(dir), ['matrix/sprints/SPRINT-01.yaml']);
  assert.equal(busHead(origin), bus, 'the bus was not written');
  const one = readFileSync(join(dir, 'matrix', 'sprints', 'SPRINT-01.yaml'), 'utf8');
  assert.equal(one, dry.out);
  const parsed = Sprint.parse(YAML.parse(one));
  assert.equal(parsed.status, 'draft');
  assert.equal(parsed.goal, 'ship alpha $(echo no)');
  assert.equal(run(dir, ['validate']).code, 0);

  assert.equal(run(dir, args).code, 0);
  assert.deepEqual(readdirSync(join(dir, 'matrix', 'sprints')).sort(), ['SPRINT-01.yaml', 'SPRINT-02.yaml']);
  assert.equal(readFileSync(join(dir, 'matrix', 'sprints', 'SPRINT-01.yaml'), 'utf8'), one);

  for (const bad of [['sprint', 'draft'], ['sprint', 'draft', '--start', '2027-03-15', '--end', '2027-03-01', '--items', 'OPP-0106'], ['sprint', 'draft', '--start', '2027-03-15', '--end', '2027-03-20', '--items', A], ['sprint', 'draft', '--start', '2027-03-15', '--end', '2027-03-20', '--items', '../x']]) {
    assert.equal(run(dir, bad).code, 1, bad.join(' '));
  }
  assert.equal(readdirSync(join(dir, 'matrix', 'sprints')).length, 2);
});

test('sprint validate (cli): a misnamed file, an unknown item and an undecided "accepted" fail', () => {
  const { dir } = repoWithHistory();
  const file = withSprint(dir);
  assert.equal(run(dir, ['validate']).code, 0);
  writeFileSync(file, SPRINT_YAML.replace('status: draft', 'status: accepted'));
  assert.match(run(dir, ['validate']).err, /SPRINT-01\.yaml: decision: status "accepted" requires a decision block/);
  writeFileSync(file, SPRINT_YAML.replace(A, 'OPP-0999'));
  assert.match(run(dir, ['validate']).err, /names OPP-0999, which is not in the matrix/);
  writeFileSync(file, SPRINT_YAML.replace('id: SPRINT-01', 'id: SPRINT-02'));
  assert.match(run(dir, ['validate']).err, /filename must be SPRINT-02\.yaml/);
});

test('sprint accept (cli): only a registered human accepts, the bus must be readable, and no item is touched', () => {
  const { dir } = repoWithHistory();
  git(dir, ['push', '--quiet', 'origin', 'main']);
  assert.equal(run(dir, ['hello', '--role', 'builder', '--id', 'builder-aaaa']).code, 0);
  assert.equal(run(dir, ['hello', '--role', 'human', '--id', 'human-cccc']).code, 0);
  const file = withSprint(dir);
  const before = changed(dir);
  const untouched = () => {
    assert.equal(readFileSync(file, 'utf8'), SPRINT_YAML);
    assert.deepEqual(changed(dir), before);
  };
  for (const who of [as('builder-aaaa', 'builder'), as('builder-aaaa', 'human'), as('nobody-dddd', 'human'), as('human', 'human')]) {
    const r = run(dir, ['sprint', 'accept', 'SPRINT-01'], who);
    assert.equal(r.code, 1, `${who.LODESTAR_AGENT}/${who.LODESTAR_ROLE}`);
    assert.match(r.err, /only a human can accept a sprint/);
    untouched();
  }
  // Fail closed: when the bus cannot be read, even the registered human is refused.
  const human = as('human-cccc', 'human');
  const url = git(dir, ['remote', 'get-url', 'origin']);
  git(dir, ['remote', 'set-url', 'origin', join(dir, 'no-such-remote.git')]);
  const blind = run(dir, ['sprint', 'accept', 'SPRINT-01'], human);
  assert.equal(blind.code, 1);
  assert.match(blind.err, /the bus could not be read, so it cannot be checked that a human is deciding\. Nothing was written/);
  untouched();
  git(dir, ['remote', 'set-url', 'origin', url]);

  assert.match(run(dir, ['sprint', 'accept', 'SPRINT-09'], human).err, /SPRINT-09\.yaml is not on this checkout/);
  assert.equal(run(dir, ['sprint', 'accept', '../SPRINT-01'], human).code, 1);
  untouched();

  const ok = run(dir, ['sprint', 'accept', 'SPRINT-01', '--date', '2027-02-28', '--note', 'go\n$(echo no)'], human);
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /SPRINT-01: accepted by human-cccc on 2027-02-28\. No item was touched/);
  assert.doesNotMatch(ok.out, /echo no/, 'the note is not echoed back');
  assert.deepEqual(Sprint.parse(YAML.parse(readFileSync(file, 'utf8'))).decision, { by: 'human-cccc', on: '2027-02-28', note: 'go $(echo no)' });
  assert.deepEqual(changed(dir), before, 'only the sprint file changed');
  assert.equal(run(dir, ['validate']).code, 0);
  assert.match(run(dir, ['sprint', 'burndown', '--date', '2027-03-02']).out, /accepted by human-cccc on 2027-02-28/);
  assert.match(run(dir, ['sprint', 'accept', 'SPRINT-01'], human).err, /only a draft sprint can be accepted/);
});

// ── Docs ───────────────────────────────────────────────────────────────────────────────────────

test('docs: the matrix README explains sprints: every command and status, where the numbers come from, and who decides', () => {
  const readme = read('matrix/README.md');
  const start = readme.indexOf('\n## Sprints and burndown\n');
  assert.ok(start >= 0, 'the README has a Sprints and burndown section');
  const end = readme.indexOf('\n## ', start + 1);
  const section = readme.slice(start, end < 0 ? undefined : end);
  for (const cmd of ['lodestar sprint draft', 'lodestar sprint accept', 'lodestar sprint burndown', '--dry-run', '--ref', '--date', '--json']) assert.ok(section.includes(cmd), cmd);
  for (const status of SPRINT_STATUSES) assert.ok(section.includes(`\`${status}\``), `status ${status}`);
  for (const said of ['first-parent', 'committer date', 'never tallied by hand', 'no bus, no network, no model', 'cannot prove who accepted', "quotes the human's decision and where it was made", 'shallow']) assert.ok(section.includes(said), said);
});

test('docs: the review skill holds an agent PR that carries a sprint acceptance to the Human decisions rule', () => {
  const row = read('.claude/skills/lodestar-review/SKILL.md').split('\n').filter((l) => l.startsWith('| H | **Human decisions** |'));
  assert.equal(row.length, 1);
  for (const said of ['sprint decision block', '`accepted`', 'blocking unless', "quotes the human's decision and where it was made"]) assert.ok(row[0]!.includes(said), said);
});

test('this repo commits no sprint file: fixtures live in tests', () => {
  assert.ok(!existsSync(fileURLToPath(new URL('../matrix/sprints', import.meta.url))));
});

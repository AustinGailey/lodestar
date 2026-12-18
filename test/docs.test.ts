import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LEVELS, MODES } from '../src/autonomy/policy.ts';
import { DEFAULT_MAX_VALUE, GRANULARITIES, MAX_VALUE_CEILING, SIGNAL_KEYS, THRESHOLD_KEYS, UNITS, nameProblem } from '../src/signals/signals.ts';
import { DEFAULT_SIMILAR_THRESHOLD } from '../src/matrix/similar.ts';
import { ScoreProposal } from '../src/matrix/scoring.ts';
import YAML from 'yaml';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');
/** Prose only: fenced blocks, inline code and link targets hold command and file names, which stay. */
const prose = (md: string) =>
  md
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '')
    .replace(/\]\([^)]*\)/g, ']');

test('docs: the Observatory guide and the README no longer use the old war wording in their prose', () => {
  for (const file of ['docs/observatory.md', 'README.md']) {
    // The guide's opening note on its former name (decision 0007) is the one mention that stays.
    const text = prose(read(file)).replace('It used to be called the War Table', '');
    const hits = text.match(/\b(war|wars|battle\w*|campaign\w*|barracks|front line)\b/gi) ?? [];
    assert.deepEqual(hits, [], `${file} prose still says: ${hits.join(', ')}`);
  }
});

test('docs: the Observatory guide says who may approve a post at every publish mode and names every level', () => {
  const guide = read('docs/observatory.md');
  const start = guide.indexOf('\n## The publish gate\n');
  assert.ok(start >= 0, 'the guide has a publish gate section');
  const end = guide.indexOf('\n## ', start + 1);
  const section = guide.slice(start, end < 0 ? undefined : end);
  for (const mode of MODES) assert.match(section, new RegExp(`\\| \`${mode}\` \\|`), `a table row for publish mode ${mode}`);
  for (const level of LEVELS) assert.ok(section.includes(`\`${level}\``), `level ${level} is placed in the table`);
  for (const fn of ['decideTransition', 'publishVerdict']) assert.ok(section.includes(`\`${fn}\``), `the section names ${fn}`);
  assert.doesNotMatch(guide, /only a human identity\s+can approve/i, 'the old human-only rule is gone');
  assert.doesNotMatch(guide, /only after a human approved/i, 'the old human-only comment is gone');
});

test('docs: the signals guide documents every field, unit and threshold, and uses only names that would be accepted', () => {
  const guide = read('docs/signals.md');
  for (const key of SIGNAL_KEYS) assert.match(guide, new RegExp(`\\| \`${key}\` \\| (yes|no) \\|`), `a format table row for ${key}`);
  for (const unit of UNITS) assert.ok(guide.includes(`\`${unit}\``), `unit ${unit} is listed`);
  for (const key of THRESHOLD_KEYS) assert.match(guide, new RegExp(`\\| \`${key}\` \\|`), `a threshold table row for ${key}`);
  for (const g of GRANULARITIES) assert.match(guide, new RegExp(`\\b${g}\\b`), `granularity ${g} is explained`);
  assert.match(guide, /\| `max_value` \|/, 'a row for the limit on the value');
  assert.ok(guide.includes(String(DEFAULT_MAX_VALUE)) && guide.includes(String(MAX_VALUE_CEILING)), 'the guide gives the default limit and the ceiling');
  for (const rule of ['email address', 'shaped like an id', 'hyphens removed', 'never coerced', 'not declared', 'the one place a number can still carry an id', 'at most 2 decimal places']) assert.ok(guide.includes(rule), `the guide explains: ${rule}`);
  for (const promise of ['Names are public', "The bot's id is public", 'narrowest write', 'Never give a job a human role']) assert.ok(guide.includes(promise), `the guide says: ${promise}`);
  // Every name in an example is one the validator takes: generic, and shaped like a count.
  const names = [...guide.matchAll(/"name": "([^"]+)"/g), ...guide.matchAll(/--name (\S+)/g), ...guide.matchAll(/^  ([a-z0-9-]+): \{/gm)].map((m) => m[1]!);
  assert.ok(names.length >= 6);
  for (const name of names) assert.equal(nameProblem(name), null, name);
});

const SKILL = '.claude/skills/opportunity-buddy/SKILL.md';

test('skills: the Opportunity Buddy skill exists with front matter and an intake procedure of real commands', () => {
  const skill = read(SKILL);
  const front = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
  assert.match(front, /^name: opportunity-buddy$/m);
  assert.match(front, /^description: .{40,}$/m);
  assert.match(skill, /^# Opportunity Buddy: intake$/m);

  const cli = read('src/cli.ts');
  const used = new Set([...skill.matchAll(/\blodestar ([a-z]+)\b/g)].map((m) => m[1]!));
  for (const cmd of used) assert.ok(cli.includes(`case '${cmd}':`), `the skill names \`lodestar ${cmd}\`, which the CLI does not have`);
  for (const cmd of ['hello', 'autonomy', 'quick', 'similar', 'new', 'velocity', 'privacy', 'post', 'inbox', 'thread', 'report', 'signal']) assert.ok(used.has(cmd), `the intake procedure uses \`lodestar ${cmd}\``);
  assert.match(skill, /lodestar signal list --json/, 'signals are read with the real command');
});

test('skills: intake says outright what it never does, and reads the one threshold constant', () => {
  const skill = read(SKILL).replace(/\s+/g, ' ');
  for (const rule of [
    /never sets `status: scored` or `status: selected`/,
    /never writes or edits a `scores` block/,
    /never changes the heading .* or the automation level/,
    /never claims the items it drafts/,
    /stops when `npx lodestar autonomy check work` says WAIT/,
    /Do \*\*not\*\* add a `scores` block/,
    /`rationale`, and nowhere else/,
  ]) assert.match(skill, rule);
  // Privacy: generic run titles, ids not quotes, and all three checks before pushing.
  assert.match(skill, /never a name or a phrase taken from inside the source/);
  assert.match(skill, /Cite issue and bus text \*\*by id\*\*/);
  for (const check of ['privacy check', 'privacy check --commits origin/main..HEAD', 'privacy check --stdin']) assert.ok(skill.includes(`npx lodestar ${check}`), check);
  // The threshold: the skill points at the constant and never overrides it on the command line.
  assert.ok(skill.includes('`DEFAULT_SIMILAR_THRESHOLD` in `src/matrix/similar.ts`'));
  assert.doesNotMatch(skill, /similar[^\n|]*--threshold \d/);
  assert.ok(read('src/cli.ts').includes('default ${DEFAULT_SIMILAR_THRESHOLD}'), 'the help text prints the same constant');
  assert.ok(DEFAULT_SIMILAR_THRESHOLD > 0 && DEFAULT_SIMILAR_THRESHOLD < 1);
});

test('docs: the manual points the buddy role at the intake skill, and the matrix guide describes intake', () => {
  assert.ok(read('CLAUDE.md').includes('`opportunity-buddy` skill'), 'CLAUDE.md names the skill');
  const guide = read('matrix/README.md');
  assert.match(guide, /^## Intake$/m);
  assert.ok(guide.includes('lodestar similar'));
});

test('skills: the Buddy skill has a scoring step that digs first, asks instead of guessing, and stays out of human decisions', () => {
  const skill = read(SKILL);
  const at = skill.indexOf('\n# Opportunity Buddy: scoring\n');
  assert.ok(at > 0, 'the scoring section exists, after intake');
  const intake = skill.slice(skill.indexOf('# Opportunity Buddy: intake'), at);
  const scoring = skill.slice(at);
  assert.doesNotMatch(intake, /lodestar score\b/, 'intake never scores');
  // Dig deeper with real commands, then the one command that writes.
  for (const cmd of ['similar', 'velocity --estimate', 'thread', 'score OPP-0042 --from', 'autonomy check work', 'privacy check']) assert.ok(scoring.includes(`npx lodestar ${cmd}`), cmd);
  const flat = scoring.replace(/\s+/g, ' ');
  for (const rule of [
    /never scores its own draft/,
    /never scores a `human-led` item/,
    /never sets `selected`, and never takes or starts an item it scored in the same run/,
    /never changes the heading or the automation level/,
    /never guesses\. An uncertain score becomes a `question` on the bus/,
    /stops when `npx lodestar autonomy check work` says WAIT/,
    /\*\*nothing\*\* was written/,
  ]) assert.match(flat, rule);
  // Scoring has no use for the commands that take work or steer the repo.
  for (const cmd of ['lodestar claim', 'lodestar heading set', 'lodestar heading clear', 'lodestar autonomy set', 'lodestar spend cap', 'lodestar spend resume']) assert.ok(!scoring.includes(cmd), `the scoring step names \`${cmd}\``);
  // The example proposal in the skill is one the command accepts.
  const example = /```yaml\n(value:[\s\S]*?)```/.exec(scoring)?.[1] ?? '';
  assert.equal(ScoreProposal.safeParse(YAML.parse(example)).success, true);
  const guide = read('matrix/README.md');
  assert.match(guide, /^## Scoring a candidate, with a reason per score$/m);
  assert.ok(!guide.includes('rationale-legacy'), 'the guide names no exemption list');
  assert.ok(read('src/cli.ts').includes("case 'score':"));
});

test('docs: the dispatch guide points an author under issued at the manual and the init section, which now say it', () => {
  const guide = read('docs/dispatch.md');
  const start = guide.indexOf('\n### Which reviewers count: `any` or `issued`\n');
  assert.ok(start >= 0, 'the guide has the section on which reviewers count');
  const end = guide.indexOf('\n## ', start + 1);
  const section = guide.slice(start, end < 0 ? undefined : end).replace(/\s+/g, ' ');
  assert.ok(section.includes('For an author on such a repo: do not launch your own reviewer, it will not count.'), 'the note to authors stays');
  assert.ok(
    section.includes('(The operating manual\'s "Finishing" step 4, the section `lodestar init` writes into a repo\'s CLAUDE.md and section 0 of the `lodestar-review` skill say the same.)'),
    'the note points at the manual, the init section and the review skill',
  );
  // Asking the human is conditional, as in the manual, not a free choice beside waiting.
  assert.ok(
    section.includes('Request review as usual and wait for the issued one; if `npx lodestar autonomy` says no reviewer can be issued, or none arrives, ask the human.'),
    'the note says when to ask the human',
  );
  assert.ok(!section.includes('wait for the issued one, or ask the human'), 'asking the human is no longer a free choice');
  assert.ok(
    section.includes(
      'For an author on such a repo: do not launch your own reviewer, it will not count. Request review as usual and wait for the issued one; if `npx lodestar autonomy` says no reviewer can be issued, or none arrives, ask the human. (The operating manual\'s "Finishing" step 4,',
    ),
    'the note is one paragraph: forbid, request and wait, when to ask, then the pointer',
  );
  assert.ok(!/still describes the `any` flow|should gain this line/.test(section), 'the note no longer says the manual lacks the line');
  // The pointer is true: the manual's step does say it.
  const manual = read('CLAUDE.md').replace(/\s+/g, ' ');
  const step = manual.slice(manual.indexOf('## Finishing'), manual.indexOf('## Merging'));
  assert.ok(step.includes('- `issued`: do not launch your own reviewer'), 'the manual says what the guide points at');
  // So does section 0 of the review skill, under `issued` and not under `any`.
  const skill = read('.claude/skills/lodestar-review/SKILL.md');
  const zero = skill.slice(skill.indexOf('\n## 0. Be independent\n'), skill.indexOf('\n## 1. ')).replace(/\s+/g, ' ');
  const anyAt = zero.indexOf('- `reviewers: any`:');
  const issuedAt = zero.indexOf('- `reviewers: issued`:');
  const pointerAt = zero.indexOf('The review step of this repo\'s `CLAUDE.md` says the same.');
  assert.ok(anyAt > 0 && issuedAt > anyAt && pointerAt > issuedAt, 'section 0 of the review skill has the two modes, then its pointer');
  assert.ok(zero.slice(issuedAt, pointerAt).includes('do not launch your own reviewer'), 'the review skill says what the guide points at, under issued');
  assert.ok(!zero.slice(anyAt, issuedAt).includes('do not launch your own reviewer'), 'and not under any');
});

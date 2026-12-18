import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOCK_END, BLOCK_START, CLAUDE_BLOCK, init, lodestarRoot } from '../src/init/init.ts';
import { fileSettings } from '../src/autonomy/policy.ts';
import { DEFAULT_REVIEW, describeReviewers } from '../src/review/config.ts';

const fresh = () => mkdtempSync(join(tmpdir(), 'lodestar-init-'));
const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');

test('init: a fresh repo gets every file, with the level and a pinned wrapper', () => {
  const dir = fresh();
  const r = init(dir, { level: 'autopilot', ref: 'abc123' });
  assert.ok(r.every((x) => x.action === 'created'), JSON.stringify(r));
  for (const f of ['matrix/README.md', 'matrix/opportunities/.gitkeep', 'lodestar.yaml', 'scripts/lodestar', '.claude/skills/lodestar-review/SKILL.md', 'CLAUDE.md', '.gitignore']) assert.ok(existsSync(join(dir, f)), f);
  assert.equal(fileSettings(dir)?.level, 'autopilot');
  assert.match(read(dir, 'scripts/lodestar'), /LODESTAR_REF:-abc123/);
  assert.ok(statSync(join(dir, 'scripts/lodestar')).mode & 0o100, 'wrapper is executable');
  assert.match(read(dir, 'CLAUDE.md'), new RegExp(`${BLOCK_START}[\\s\\S]*${BLOCK_END}`));
  assert.equal(read(dir, '.gitignore'), '.lodestar/\n');
});

test('init: never overwrites, keeps an existing CLAUDE.md and refreshes only its own block', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'CLAUDE.md'), '# App\n\nKeep this rule.\n');
  writeFileSync(join(dir, 'lodestar.yaml'), 'autonomy:\n  level: manual\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules');
  init(dir, { level: 'full', ref: null });
  assert.equal(fileSettings(dir)?.level, 'manual', 'existing lodestar.yaml kept');
  assert.equal(read(dir, '.gitignore'), 'node_modules\n.lodestar/\n');
  assert.match(read(dir, 'scripts/lodestar'), /LODESTAR_REF:-main/);
  const once = read(dir, 'CLAUDE.md');
  assert.ok(once.startsWith('# App\n\nKeep this rule.\n\n' + BLOCK_START));

  // An edited block is refreshed in place; text after it survives.
  writeFileSync(join(dir, 'CLAUDE.md'), once.replace('One claim at a time', 'STALE') + '\n## After\nmine\n');
  const again = init(dir, { ref: null });
  assert.equal(again.find((x) => x.path === 'CLAUDE.md')?.action, 'updated');
  const text = read(dir, 'CLAUDE.md');
  assert.ok(!text.includes('STALE') && text.includes('One claim at a time') && text.endsWith('## After\nmine\n'));
  assert.equal(text.split(BLOCK_START).length, 2, 'one block only');
});

test('init: a rerun and a dry run change nothing', () => {
  const dir = fresh();
  init(dir, { ref: 'abc' });
  const snap = ['CLAUDE.md', '.gitignore', 'lodestar.yaml', 'scripts/lodestar'].map((f) => read(dir, f));
  assert.ok(init(dir, { ref: 'abc' }).every((x) => x.action === 'kept'));
  assert.deepEqual(['CLAUDE.md', '.gitignore', 'lodestar.yaml', 'scripts/lodestar'].map((f) => read(dir, f)), snap);
  const dry = fresh();
  const planned = init(dry, { dryRun: true, ref: 'abc' });
  assert.ok(planned.every((x) => x.action === 'created'));
  assert.ok(!existsSync(join(dry, 'CLAUDE.md')) && !existsSync(join(dry, 'lodestar.yaml')));
});

test('init: refuses malformed markers instead of eating text or piling up blocks', () => {
  for (const body of [
    `# App\n${BLOCK_START}\nIMPORTANT USER RULE\n`, // orphan start
    `# App\n${BLOCK_END}\nrule\n${BLOCK_START}\n`, // reversed
    `# App\n${BLOCK_START}\na\n${BLOCK_END}\n${BLOCK_START}\nb\n${BLOCK_END}\n`, // duplicated
    `# App\n${BLOCK_END}\n`, // orphan end
  ]) {
    const dir = fresh();
    writeFileSync(join(dir, 'CLAUDE.md'), body);
    assert.throws(() => init(dir, { ref: null }), /not one pair in order/, body);
    assert.equal(read(dir, 'CLAUDE.md'), body, 'left untouched');
  }
});

test('init: the copied review skill calls the wrapper, never npx', () => {
  const dir = fresh();
  init(dir, { ref: null });
  const skill = read(dir, '.claude/skills/lodestar-review/SKILL.md');
  assert.ok(!skill.includes('npx lodestar'));
  assert.match(skill, /scripts\/lodestar review submit/);
});

test('init: a CRLF .gitignore stays CRLF', () => {
  const dir = fresh();
  writeFileSync(join(dir, '.gitignore'), 'node_modules\r\n');
  init(dir, { ref: null });
  assert.equal(read(dir, '.gitignore'), 'node_modules\r\n.lodestar/\r\n');
});

// What an author does about review depends on `review.reviewers` (docs/dispatch.md). The operating
// manual and the section `init` writes must say the same, and quote what the CLI prints.

/** The strings both texts quote from `lodestar autonomy`. One place, checked against the texts and the CLI. */
const QUOTED = { any: 'reviewers: any', issued: 'reviewers: issued', stuck: 'no reviewer can be issued' };
const LAUNCH = '`LODESTAR_AGENT=reviewer-<hex> LODESTAR_ROLE=reviewer`';
const CLOSING = 'Never approve your own work.';

/** `text` from `from` up to `to`, whitespace collapsed. Fails by itself when either mark is missing. */
function cut(text: string, from: string, to: string, what: string): string {
  const start = text.indexOf(from);
  assert.ok(start >= 0, `${what}: no ${JSON.stringify(from)}`);
  const end = text.indexOf(to, start + from.length);
  assert.ok(end > start, `${what}: no ${JSON.stringify(to)} after ${JSON.stringify(from)}`);
  const out = text.slice(start, end).replace(/\s+/g, ' ').trim();
  assert.ok(out.length > 0, `${what}: empty`);
  return out;
}

/** A review step cut into what precedes the two modes, each mode's own part, and what follows both. */
function modes(step: string, anyMark: string, issuedMark: string, what: string) {
  const a = step.indexOf(anyMark);
  assert.ok(a >= 0, `${what}: no ${anyMark} part`);
  const i = step.indexOf(issuedMark, a + anyMark.length);
  assert.ok(i > a, `${what}: no ${issuedMark} part after the ${anyMark} part`);
  const end = step.indexOf(CLOSING, i);
  assert.ok(end > i, `${what}: no closing rule after the two modes`);
  return { intro: step.slice(0, a), any: step.slice(a, i), issued: step.slice(i, end), closing: step.slice(end) };
}

const manualStep = () => cut(cut(read(lodestarRoot(), 'CLAUDE.md'), '\n## Finishing\n', '\n## ', 'the manual'), ' 4. ', ' 5. ', 'the manual, Finishing');
const blockStep = (text: string, what: string) => cut(cut(text, BLOCK_START, BLOCK_END, what), ' 5. ', ' 6. ', what);
const reviewSteps = () => [
  { what: 'the manual', cli: 'npx lodestar', step: manualStep(), anyMark: '- `any`:', issuedMark: '- `issued`:' },
  { what: 'the init block', cli: 'scripts/lodestar', step: blockStep(CLAUDE_BLOCK, 'the init block'), anyMark: `\`${QUOTED.any}\`:`, issuedMark: `\`${QUOTED.issued}\`:` },
];

test('init: the manual and the init block both say what an author does under any and under issued', () => {
  for (const { what, cli, step, anyMark, issuedMark } of reviewSteps()) {
    const part = modes(step, anyMark, issuedMark, what);
    assert.ok(part.intro.includes('`lodestar-review` skill'), `${what}: names the skill`);
    assert.ok(part.intro.includes(`\`${cli} autonomy\` prints`), `${what}: says where to look`);
    // Under `any` the author may launch the reviewer; under `issued` it must not, and nothing there says to.
    assert.ok(part.any.includes('if no reviewer agent is around, launch'), `${what}: any says when to launch`);
    assert.ok(part.any.includes(LAUNCH), `${what}: the launch line is under any`);
    assert.ok(!part.any.includes('do not launch'), `${what}: any does not forbid launching`);
    assert.ok(!part.issued.includes(LAUNCH), `${what}: the launch line is not under issued`);
    for (const said of [
      'do not launch your own reviewer',
      'its approval does not count',
      'wait for the reviewer the dispatcher issues',
      `If \`${cli} autonomy\` says ${QUOTED.stuck}, or none arrives, ask the human`,
      `(\`${cli} post --to human --kind blocker --opp OPP-XXXX -\`)`,
      // A plan gets an issued reviewer only where the plan check is auto: say no more than that.
      'The same holds for the reviewer of a plan where the plan check is `auto`',
    ]) assert.ok(part.issued.includes(said), `${what}: issued says ${JSON.stringify(said)}`);
    assert.ok(!/\b(always|every plan)\b/i.test(part.issued), `${what}: no promise that a plan reviewer is always issued`);
    // Request first, then wait: both texts say it, each in its own case.
    assert.ok(/request review( as in step 3)? and wait for the reviewer the dispatcher issues/i.test(part.issued), `${what}: issued says to request review, then wait`);
    for (const wait of ['wait for the reviewer', 'ask the human', '--kind blocker']) assert.ok(!part.any.includes(wait), `${what}: ${wait} is not under any`);
    assert.ok(part.closing.startsWith(CLOSING), `${what}: the closing rule stands outside both modes`);
    for (const quoted of Object.values(QUOTED)) assert.ok(step.includes(quoted), `${what}: quotes ${JSON.stringify(quoted)}`);
  }
  // In the manual the closing rule is its own paragraph at the step's indent, not a line of the `issued` bullet.
  assert.ok(read(lodestarRoot(), 'CLAUDE.md').includes(`(\`docs/dispatch.md\`).\n\n   ${CLOSING}\n5. `), 'the manual: the closing rule is a paragraph of step 4, outside the bullets');
  const [manual, block] = reviewSteps();
  assert.ok(manual!.step.includes('must come from a *different* agent') && block!.step.includes('comes from a different agent'));
  assert.ok(modes(block!.step, block!.anyMark, block!.issuedMark, 'the init block').any.includes('which must not run `hello`'), 'the block keeps the hello rule');
  assert.ok(manual!.step.includes('(`docs/dispatch.md`)'), 'the manual points at the dispatch guide');
  assert.ok(!manual!.step.includes('scripts/lodestar') && !block!.step.includes('npx lodestar'), 'each text keeps its own spelling of the command');
});

test('init: the manual and the init block quote what `lodestar autonomy` prints', () => {
  const open = describeReviewers(DEFAULT_REVIEW, 0);
  assert.equal(open.length, 1);
  assert.ok(open[0]!.startsWith(`${QUOTED.any} (`), open[0]);
  const closed = describeReviewers({ ...DEFAULT_REVIEW, mode: 'issued' }, 0);
  assert.ok(closed[0]!.startsWith(`${QUOTED.issued} (`), closed[0]);
  assert.ok(closed.slice(1).some((line) => line.includes(`${QUOTED.stuck}:`)), closed.join('\n'));
  // With an issuer, a reviewer cap and dispatch on, nothing is stuck, so that phrase is the signal the texts name.
  const working = describeReviewers({ ...DEFAULT_REVIEW, mode: 'issued', issuers: ['dispatcher-1'], maxReviewers: 1 }, 1);
  assert.ok(working[0]!.startsWith(`${QUOTED.issued} (`) && !working.join('\n').includes(QUOTED.stuck), working.join('\n'));
  for (const { what, step } of reviewSteps()) for (const quoted of Object.values(QUOTED)) assert.ok(step.includes(quoted), `${what}: quotes ${JSON.stringify(quoted)}`);
});

test('init: a fresh repo and an existing CLAUDE.md both get the issued line, spelled with the wrapper', () => {
  const dir = fresh();
  init(dir, { ref: 'abc' });
  const kept = fresh();
  writeFileSync(join(kept, 'CLAUDE.md'), '# App\n\nKeep this rule.\n');
  init(kept, { ref: 'abc' });
  for (const [repo, what] of [[dir, 'a fresh CLAUDE.md'], [kept, 'an existing CLAUDE.md']] as const) {
    const step = blockStep(read(repo, 'CLAUDE.md'), what);
    assert.equal(step, blockStep(CLAUDE_BLOCK, 'the init block'), `${what}: the written step is the block's`);
    const part = modes(step, `\`${QUOTED.any}\`:`, `\`${QUOTED.issued}\`:`, what);
    assert.ok(part.issued.includes('do not launch your own reviewer, its approval does not count; request review and wait for the reviewer the dispatcher issues.'), what);
    assert.ok(step.includes('scripts/lodestar autonomy') && step.includes('scripts/lodestar post --to human --kind blocker'), `${what}: calls the wrapper`);
    assert.ok(!step.includes('npx lodestar'), `${what}: never npx in the review step`);
  }
});

test('init: the step cutter fails by itself when the step or a mode is missing', () => {
  assert.throws(() => cut('## Other\n1. x\n', '\n## Finishing\n', '\n## ', 'the manual'), /the manual: no/);
  assert.throws(() => cut('a 4. b', ' 4. ', ' 5. ', 'the manual'), /no " 5\. " after/);
  assert.throws(() => blockStep('# App\n', 'a file without the block'), /a file without the block: no/);
  const step = `4. Review. - \`any\`: launch. - \`issued\`: wait. ${CLOSING}`;
  assert.equal(modes(step, '- `any`:', '- `issued`:', 'x').issued, '- `issued`: wait. ');
  assert.throws(() => modes(step.replace('- `issued`:', ''), '- `any`:', '- `issued`:', 'x'), /no - `issued`: part/);
  assert.throws(() => modes(step.replace('- `any`:', ''), '- `any`:', '- `issued`:', 'x'), /no - `any`: part/);
  assert.throws(() => modes(step.replace(CLOSING, ''), '- `any`:', '- `issued`:', 'x'), /no closing rule/);
  // Swapped modes are not two modes in order.
  assert.throws(() => modes(`4. - \`issued\`: wait. - \`any\`: launch. ${CLOSING}`, '- `any`:', '- `issued`:', 'x'), /no - `issued`: part after/);
});

// The review skill's section 0 tells an author the same thing (OPP-0157). `init` copies the skill, so
// every check below runs on two texts: the repo's skill, and the one `init` wrote into a fresh repo.
import { reviewSkill } from '../src/init/init.ts';

const SKILL = '.claude/skills/lodestar-review/SKILL.md';
const SKILL_LAUNCH = '`LODESTAR_AGENT=reviewer-<4 hex> LODESTAR_ROLE=reviewer`';
const SKILL_ANY = `- \`${QUOTED.any}\`:`;
const SKILL_ISSUED = `- \`${QUOTED.issued}\`:`;
const SKILL_POINTER = "The review step of this repo's `CLAUDE.md` says the same.";
const SKILL_AUTHOR = "- You must not be the PR's author.";
const SKILL_NEXT = '- Otherwise register:';

/** Section 0 of a review skill as written, line breaks and indents kept: from its heading up to section 1. */
function sectionZero(text: string, what: string): string {
  const from = '\n## 0. Be independent\n';
  const start = text.indexOf(from);
  assert.ok(start >= 0, `${what}: no section 0`);
  const end = text.indexOf('\n## 1. ', start + from.length);
  assert.ok(end > start, `${what}: no section 1 after section 0`);
  return text.slice(start + 1, end);
}

/**
 * The author bullet of section 0, whitespace collapsed, cut into what precedes the two modes, each
 * mode's own part, and the pointer that follows both. Fails by itself when a mark is missing or out of order.
 */
function authorBullet(section: string, what: string) {
  const flat = section.replace(/\s+/g, ' ').trim();
  const start = flat.indexOf(SKILL_AUTHOR);
  assert.ok(start >= 0, `${what}: no author bullet`);
  const a = flat.indexOf(SKILL_ANY, start);
  assert.ok(a > start, `${what}: no ${SKILL_ANY} part`);
  const i = flat.indexOf(SKILL_ISSUED, a + SKILL_ANY.length);
  assert.ok(i > a, `${what}: no ${SKILL_ISSUED} part after the ${SKILL_ANY} part`);
  const first = flat.indexOf(SKILL_POINTER);
  assert.ok(first >= 0, `${what}: no pointer at the manual`);
  assert.ok(first > i, `${what}: the pointer stands before the end of the two modes`);
  const end = flat.indexOf(SKILL_NEXT, first);
  assert.ok(end > first, `${what}: no ${SKILL_NEXT} bullet after the pointer`);
  return { intro: flat.slice(start, a).trim(), any: flat.slice(a, i).trim(), issued: flat.slice(i, first).trim(), closing: flat.slice(first, end).trim() };
}

let writtenSkill: string | undefined;
/** The skill as `init` writes it into a fresh repo (written once, read from that repo). */
function initSkill(): string {
  if (writtenSkill === undefined) {
    const dir = fresh();
    init(dir, { ref: null });
    writtenSkill = read(dir, SKILL);
  }
  return writtenSkill;
}
const skills = () =>
  [
    { what: "the repo's review skill", cli: 'npx lodestar', text: read(lodestarRoot(), SKILL) },
    { what: 'the review skill init writes', cli: 'scripts/lodestar', text: initSkill() },
  ].map((s) => {
    const section = sectionZero(s.text, s.what);
    return { ...s, section, part: authorBullet(section, s.what) };
  });

test('review skill, section 0: the intro says where to look (`autonomy` prints `reviewers: any` or `reviewers: issued`)', () => {
  for (const { what, cli, part } of skills()) {
    assert.ok(part.intro.includes('If you wrote the code in this session, do not review it yourself.'), `${what}: the author still does not review its own code`);
    assert.ok(part.intro.includes(`Who may review it is a repo setting: \`${cli} autonomy\` prints \`${QUOTED.any}\` or \`${QUOTED.issued}\`.`), `${what}: the intro says where to look`);
    // The intro only says where to look: what to do stands under a mode.
    for (const act of ['launch', 'ask the human', '--kind blocker', 'wait for the reviewer', 'review request']) assert.ok(!part.intro.includes(act), `${what}: ${act} is not in the intro`);
  }
});

test('review skill, section 0: "if no reviewer agent is around, launch" and the launch line stand under `any` only', () => {
  for (const { what, part } of skills()) {
    assert.ok(part.any.includes('if no reviewer agent is around, launch a fresh-context subagent with this skill and a new identity:'), `${what}: any says when to launch, as the manual does`);
    assert.ok(part.any.includes(SKILL_LAUNCH), `${what}: the launch line is under any`);
    assert.ok(!part.any.includes('do not launch'), `${what}: any does not forbid launching`);
    for (const said of ['if no reviewer agent is around, launch', 'launch a fresh-context subagent', SKILL_LAUNCH]) {
      assert.ok(!part.intro.includes(said), `${what}: ${said} is not in the intro`);
      assert.ok(!part.issued.includes(said), `${what}: ${said} is not under issued`);
      assert.ok(!part.closing.includes(said), `${what}: ${said} is not in the closing`);
    }
    assert.ok(!part.issued.includes('LODESTAR_AGENT') && !part.intro.includes('LODESTAR_AGENT') && !part.closing.includes('LODESTAR_AGENT'), `${what}: no identity to launch with outside any`);
  }
});

test('review skill, section 0: "do not launch your own reviewer, its approval does not count" stands under `issued` only', () => {
  for (const { what, part } of skills()) {
    assert.ok(part.issued.startsWith(`${SKILL_ISSUED} do not launch your own reviewer, its approval does not count.`), `${what}: issued opens by forbidding the launch`);
    for (const said of ['do not launch your own reviewer', 'its approval does not count']) {
      assert.ok(part.issued.includes(said), `${what}: issued says ${said}`);
      assert.ok(!part.any.includes(said), `${what}: ${said} is not under any`);
    }
  }
});

test('review skill, section 0: `issued` says to request review, named without flags, before it says to wait', () => {
  for (const { what, cli, section, part } of skills()) {
    const request = part.issued.indexOf(`Request review as this repo's \`CLAUDE.md\` spells it (\`${cli} review request\`)`);
    const wait = part.issued.indexOf('wait for the reviewer the dispatcher issues');
    assert.ok(request >= 0, `${what}: issued says to request review as the repo's manual spells it`);
    assert.ok(wait > request, `${what}: request first, then wait`);
    assert.ok(part.issued.includes(`(\`${cli} review request\`) and wait for the reviewer the dispatcher issues.`), `${what}: request and wait are one instruction`);
    for (const [where, text] of [['any', part.any], ['the intro', part.intro]] as const) {
      assert.ok(!text.includes('review request'), `${what}: review request is not in ${where}`);
      assert.ok(!/request review/i.test(text), `${what}: request review is not in ${where}`);
    }
    // The flags come from the repo's own manual (they differ between this repo and an init'd one).
    assert.ok(!section.includes('review request --'), `${what}: section 0 spells no flags for review request`);
  }
});

test('review skill, section 0: "wait for the reviewer the dispatcher issues" stands under `issued` only', () => {
  for (const { what, part } of skills()) {
    assert.ok(part.issued.includes('wait for the reviewer the dispatcher issues.'), `${what}: issued says to wait`);
    assert.ok(!part.any.includes('wait for the reviewer'), `${what}: wait for the reviewer is not under any`);
    assert.ok(!part.intro.includes('wait for the reviewer'), `${what}: wait for the reviewer is not in the intro`);
  }
});

test('review skill, section 0: `issued` says when to ask the human (no reviewer can be issued, or none arrives)', () => {
  for (const { what, cli, part } of skills()) {
    assert.ok(part.issued.includes(`If \`${cli} autonomy\` says ${QUOTED.stuck}, or none arrives, ask the human`), `${what}: issued says when to ask the human`);
    assert.ok(part.issued.indexOf('ask the human') > part.issued.indexOf('wait for the reviewer the dispatcher issues'), `${what}: asking the human comes after waiting`);
    assert.ok(!part.any.includes('ask the human'), `${what}: ask the human is not under any`);
    assert.ok(!part.intro.includes('ask the human'), `${what}: ask the human is not in the intro`);
    assert.ok(!part.any.includes(QUOTED.stuck), `${what}: ${QUOTED.stuck} is not under any`);
  }
});

test('review skill, section 0: `issued` spells the blocker command', () => {
  for (const { what, cli, part } of skills()) {
    assert.ok(part.issued.endsWith(`ask the human (\`${cli} post --to human --kind blocker --opp OPP-XXXX -\`).`), `${what}: issued ends with the blocker command`);
    assert.ok(!part.any.includes('--kind blocker'), `${what}: --kind blocker is not under any`);
    assert.ok(!part.intro.includes('--kind blocker'), `${what}: --kind blocker is not in the intro`);
  }
});

test('review skill, section 0: the pointer names the review step of the repo\'s `CLAUDE.md` and stands after both modes, outside them', () => {
  for (const { what, section, part } of skills()) {
    assert.equal(part.closing, SKILL_POINTER, `${what}: the closing is the pointer and nothing else`);
    assert.ok(part.closing.includes('`CLAUDE.md`') && part.closing.includes('review step'), `${what}: the pointer names the manual's review step`);
    assert.ok(!/\bstep \d/.test(part.closing), `${what}: no step number (it differs between this repo and an init'd one)`);
    for (const [where, text] of [['the intro', part.intro], ['any', part.any], ['issued', part.issued]] as const) assert.ok(!text.includes('says the same'), `${what}: the pointer is not in ${where}`);
    assert.equal(section.split(SKILL_POINTER).length, 2, `${what}: one pointer`);
  }
});

test('review skill, section 0: on the file as written, the modes are sub-bullets and the pointer is its own paragraph of the author bullet', () => {
  for (const { what, cli, text, section } of skills()) {
    const lines = section.split('\n');
    assert.equal(lines[0], '## 0. Be independent', what);
    assert.ok(lines[1]!.startsWith(`${SKILL_AUTHOR} `), `${what}: the author bullet opens the section at column 0`);
    const anyAt = lines.findIndex((l) => l.startsWith(`  ${SKILL_ANY} `));
    const issuedAt = lines.findIndex((l) => l.startsWith(`  ${SKILL_ISSUED} `));
    assert.ok(anyAt > 1, `${what}: the any mark starts a line at a two-space indent`);
    assert.ok(issuedAt > anyAt, `${what}: the issued mark starts a line at a two-space indent, after any`);
    assert.deepEqual(lines.filter((l) => /^\s+- /.test(l)), [lines[anyAt], lines[issuedAt]], `${what}: the two modes are the only sub-bullets`);
    // Each part's further lines are continuation lines of that part: indented under it, never blank.
    for (const l of lines.slice(2, anyAt)) assert.match(l, /^ {2}\S/, `${what}: an intro line is a line of the author bullet: ${JSON.stringify(l)}`);
    for (const l of lines.slice(anyAt + 1, issuedAt)) assert.match(l, /^ {4}\S/, `${what}: an any line is a line of the any sub-bullet: ${JSON.stringify(l)}`);
    const blank = lines.indexOf('', issuedAt);
    assert.ok(blank > issuedAt + 1, `${what}: a blank line ends the issued sub-bullet`);
    for (const l of lines.slice(issuedAt + 1, blank)) assert.match(l, /^ {4}\S/, `${what}: an issued line is a line of the issued sub-bullet: ${JSON.stringify(l)}`);
    // The issued sub-bullet ends before that blank line: the pointer is not one of its lines.
    assert.ok(lines[blank - 1]!.endsWith(`(\`${cli} post --to human --kind blocker --opp OPP-XXXX -\`).`), `${what}: the issued sub-bullet ends with the blocker command`);
    assert.ok(!lines.slice(issuedAt, blank).join('\n').includes('says the same'), `${what}: the pointer is not a line of issued`);
    assert.equal(lines[blank + 1], `  ${SKILL_POINTER}`, `${what}: the pointer is its own paragraph at the author bullet's indent`);
    // Then the reviewer's side, as it was: the register bullet, the job bullet, section 1.
    assert.equal(lines[blank + 2], `- Otherwise register: \`${cli} hello --role reviewer\`.`, `${what}: the register bullet follows at column 0`);
    assert.ok(lines[blank + 3]!.startsWith('- Your job is '), `${what}: the job bullet follows`);
    assert.deepEqual(lines.map((l, n) => (/^- /.test(l) ? n : -1)).filter((n) => n >= 0), [1, blank + 2, blank + 3], `${what}: three bullets at column 0`);
    assert.ok(text.includes(`${section}\n## 1. Gather\n`), `${what}: section 1 follows`);
  }
});

test('review skill, section 0: each part says this and nothing more', () => {
  for (const { what, cli, part } of skills()) {
    assert.equal(part.intro, `${SKILL_AUTHOR} If you wrote the code in this session, do not review it yourself. Who may review it is a repo setting: \`${cli} autonomy\` prints \`${QUOTED.any}\` or \`${QUOTED.issued}\`.`, `${what}: the intro`);
    assert.equal(part.any, `${SKILL_ANY} if no reviewer agent is around, launch a fresh-context subagent with this skill and a new identity: ${SKILL_LAUNCH}.`, `${what}: any`);
    assert.equal(
      part.issued,
      `${SKILL_ISSUED} do not launch your own reviewer, its approval does not count. Request review as this repo's \`CLAUDE.md\` spells it (\`${cli} review request\`) and wait for the reviewer the dispatcher issues. If \`${cli} autonomy\` says ${QUOTED.stuck}, or none arrives, ask the human (\`${cli} post --to human --kind blocker --opp OPP-XXXX -\`).`,
      `${what}: issued`,
    );
  }
});

test('review skill, section 0: it quotes what `lodestar autonomy` prints', () => {
  const open = describeReviewers(DEFAULT_REVIEW, 0);
  assert.ok(open[0]!.startsWith(`${QUOTED.any} (`), open[0]);
  const closed = describeReviewers({ ...DEFAULT_REVIEW, mode: 'issued' }, 0);
  assert.ok(closed[0]!.startsWith(`${QUOTED.issued} (`), closed[0]);
  assert.ok(closed.slice(1).some((line) => line.includes(`${QUOTED.stuck}:`)), closed.join('\n'));
  const working = describeReviewers({ ...DEFAULT_REVIEW, mode: 'issued', issuers: ['dispatcher-1'], maxReviewers: 1 }, 1);
  assert.ok(working[0]!.startsWith(`${QUOTED.issued} (`) && !working.join('\n').includes(QUOTED.stuck), working.join('\n'));
  for (const { what, part } of skills()) {
    assert.ok(part.intro.includes(`\`${QUOTED.any}\``) && part.intro.includes(`\`${QUOTED.issued}\``), `${what}: the intro quotes both modes`);
    assert.ok(part.any.startsWith(`- \`${QUOTED.any}\`:`), `${what}: any is marked with what the CLI prints`);
    assert.ok(part.issued.startsWith(`- \`${QUOTED.issued}\`:`), `${what}: issued is marked with what the CLI prints`);
    assert.ok(part.issued.includes(`says ${QUOTED.stuck},`), `${what}: issued quotes the stuck line`);
  }
});

test('review skill, section 0: the copy `init` writes is the same section, every command spelled with the wrapper', () => {
  const [repo, written] = skills();
  assert.equal(written!.text, reviewSkill(), 'the written skill is what reviewSkill() gives');
  assert.equal(written!.section, sectionZero(reviewSkill(), 'reviewSkill()'), "its section 0 is reviewSkill()'s");
  assert.ok(repo!.section.includes('npx lodestar'), "the repo's section 0 calls npx lodestar");
  assert.equal(written!.section, repo!.section.replaceAll('npx lodestar', 'scripts/lodestar'), "it is the repo's section 0 with the command replaced");
  assert.ok(!written!.section.includes('npx lodestar'), 'no npx lodestar in the written section 0');
  assert.ok(!repo!.section.includes('scripts/lodestar'), "no wrapper in the repo's section 0");
  for (const cmd of ['autonomy`', 'review request`', 'post --to human --kind blocker --opp OPP-XXXX -`', 'hello --role reviewer`']) {
    assert.ok(written!.section.includes(`\`scripts/lodestar ${cmd}`), `the written section 0 spells \`scripts/lodestar ${cmd}`);
  }
  assert.equal(written!.section.split('scripts/lodestar').length - 1, repo!.section.split('npx lodestar').length - 1);
  assert.equal(written!.section.split('scripts/lodestar').length - 1, 5, 'five commands in section 0');
});

test('review skill, section 0: the cutter fails by itself when the section, a mode or the pointer is missing or out of order', () => {
  const good = `# Skill\n\n## 0. Be independent\n${SKILL_AUTHOR} Look.\n  ${SKILL_ANY} launch.\n  ${SKILL_ISSUED} wait.\n\n  ${SKILL_POINTER}\n${SKILL_NEXT} x.\n\n## 1. Gather\n`;
  const parts = (text: string) => authorBullet(sectionZero(text, 'x'), 'x');
  assert.deepEqual(parts(good), { intro: `${SKILL_AUTHOR} Look.`, any: `${SKILL_ANY} launch.`, issued: `${SKILL_ISSUED} wait.`, closing: SKILL_POINTER });
  assert.throws(() => parts(good.replace('## 0. Be independent', '## 0. Other')), /x: no section 0/);
  assert.throws(() => parts(good.replace('## 1. Gather', '## Gather')), /x: no section 1 after section 0/);
  assert.throws(() => parts(good.replace(SKILL_AUTHOR, '- Someone else.')), /x: no author bullet/);
  assert.throws(() => parts(good.replace(`  ${SKILL_ANY} launch.\n`, '')), /no - `reviewers: any`: part/);
  assert.throws(() => parts(good.replace(`  ${SKILL_ISSUED} wait.\n`, '')), /no - `reviewers: issued`: part/);
  // Swapped modes are not two modes in order.
  assert.throws(() => parts(good.replace(`  ${SKILL_ANY} launch.\n  ${SKILL_ISSUED} wait.\n`, `  ${SKILL_ISSUED} wait.\n  ${SKILL_ANY} launch.\n`)), /no - `reviewers: issued`: part after/);
  assert.throws(() => parts(good.replace(`\n  ${SKILL_POINTER}\n`, '')), /no pointer at the manual/);
  // A pointer before the modes, or between them, does not follow both.
  assert.throws(() => parts(good.replace(`\n  ${SKILL_POINTER}\n`, '').replace(' Look.\n', ` Look. ${SKILL_POINTER}\n`)), /the pointer stands before the end of the two modes/);
  assert.throws(() => parts(good.replace(`\n  ${SKILL_POINTER}\n`, '').replace(' launch.\n', ` launch. ${SKILL_POINTER}\n`)), /the pointer stands before the end of the two modes/);
  assert.throws(() => parts(good.replace(`${SKILL_NEXT} x.\n`, '')), /no - Otherwise register: bullet after the pointer/);
});

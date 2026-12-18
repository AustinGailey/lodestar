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

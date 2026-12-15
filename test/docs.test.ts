import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LEVELS, MODES } from '../src/autonomy/policy.ts';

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

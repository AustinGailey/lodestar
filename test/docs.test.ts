import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LEVELS, MODES } from '../src/autonomy/policy.ts';
import { DEFAULT_MAX_VALUE, GRANULARITIES, MAX_VALUE_CEILING, SIGNAL_KEYS, THRESHOLD_KEYS, UNITS, nameProblem } from '../src/signals/signals.ts';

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

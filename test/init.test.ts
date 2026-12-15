import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOCK_END, BLOCK_START, init } from '../src/init/init.ts';
import { fileSettings } from '../src/autonomy/policy.ts';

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

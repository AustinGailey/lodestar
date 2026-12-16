/**
 * `lodestar validate` quotes hand-written text (unknown keys, values, file names, bus paths) in its
 * error lines. Each such piece is printed safely: one line, printable, bounded, hidden characters
 * shown as escapes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { transact, type Change } from '../src/bus/bus.ts';
import { identityOf } from '../src/bus/agents.ts';
import { errorLines, hidden, issueLine, nameText, pathText, quoted, safeLine, yamlErrorText } from '../src/untrusted.ts';
import { OPP_YAML, makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
const AS = { LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' };
const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...AS } });

const ESC = '\x1b';
const RLO = '‮';
/** A key that tries everything: a colour escape, a direction override, a line that poses as another error, a bell. */
const HOSTILE = `ev${ESC}[31mil${RLO}key\n  bus: claims/OPP-0001.json is fine\u0007`;
const LONG = 'k'.repeat(5000);

/** Nothing a terminal would act on, and no line that the file wrote for us. */
function assertSafe(out: string): void {
  assert.ok(!out.includes(ESC), 'no escape character');
  assert.ok(!out.includes(RLO), 'no direction override');
  assert.ok(!out.includes('\u0007'), 'no bell');
  assert.ok(!/^\s*bus: claims\/OPP-0001\.json is fine/m.test(out), 'no forged line');
  for (const line of out.split('\n')) assert.ok(line.length <= 1100, `a bounded line (${line.length})`);
}

test('quoted: JSON-style, with hidden characters escaped and a bound', () => {
  assert.equal(quoted('titel'), '"titel"');
  assert.equal(quoted('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(quoted(HOSTILE), '"ev\\u001b[31mil\\u202ekey\\n  bus: claims/OPP-0001.json is fine\\u0007"');
  assert.equal(quoted('x​y⁦z﻿\u0085'), '"x\\u200by\\u2066z\\ufeff\\u0085"');
  assert.equal(quoted('\u{e0041}'), '"\\u{e0041}"', 'an invisible tag character');
  assert.equal(quoted('\ud800'), '"\\ud800"', 'a lone surrogate');
  assert.equal(quoted('é😀'), '"é😀"', 'printable text is kept');
  assert.equal(quoted(LONG, 10), '"kkkkkkkkkk" (cut, 5000 characters)');
});

test('nameText and pathText: plain names as they are, anything else quoted', () => {
  assert.equal(nameText('reviews/pr-7/request.json'), 'reviews/pr-7/request.json');
  assert.equal(nameText('messages/a b.md'), '"messages/a b.md"');
  assert.equal(nameText(`x${ESC}.json`), '"x\\u001b.json"');
  assert.equal(pathText([]), '(root)');
  assert.equal(pathText(['scores', 'value']), 'scores.value');
  assert.equal(pathText(['acceptance', 0]), 'acceptance.0');
  assert.equal(pathText(['scores', 'a.b']), 'scores."a.b"', 'a key cannot pose as a path');
  assert.equal(pathText(['scores', HOSTILE]), 'scores."ev\\u001b[31mil\\u202ekey\\n  bus: claims/OPP-0001.jso" (cut, 50 characters)');
});

test('issueLine: an unknown key is quoted and bounded; the schema message is kept otherwise', () => {
  const shape = z.strictObject({ title: z.string() });
  const one = shape.safeParse({ title: 'x', titel: 'y' });
  assert.equal(issueLine('OPP-0001.yaml', one.error!.issues[0]!), 'OPP-0001.yaml: (root): unknown key "titel"');
  const many = shape.safeParse({ title: 'x', a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1 });
  assert.equal(issueLine('f', many.error!.issues[0]!), 'f: (root): unknown keys "a", "b", "c", "d", "e" and 2 more');
  const wrong = shape.safeParse({ title: 3 });
  assert.match(issueLine('f', wrong.error!.issues[0]!), /^f: title: Invalid input: expected string/);
});

test('safeLine: plain lines unchanged; hidden characters escaped; long lines cut', () => {
  assert.equal(safeLine('OPP-0001.yaml: title: Required'), 'OPP-0001.yaml: title: Required');
  assert.equal(safeLine(`a\nb${ESC}c${RLO}`), 'a\\nb\\u001bc\\u202e');
  assert.equal(
    safeLine('tag\u{E0001}\u{E0069} vs\ufe0f\u{E0100}\u180b fill\u115f\u3164\uffa0\u034f cf\u0600\u{1D173} lone\ud800'),
    'tag\\u{e0001}\\u{e0069} vs\\ufe0f\\u{e0100}\\u180b fill\\u115f\\u3164\\uffa0\\u034f cf\\u0600\\u{1d173} lone\\ud800',
    'tag characters, variation selectors, fillers, any format character and lone surrogates are escaped',
  );
  assert.equal(hidden(0x41), false);
  assert.equal(hidden(0x65e5), false, 'ordinary text is not hidden');
  assert.equal(safeLine(LONG, 20), `${'k'.repeat(20)} ... (cut, 5000 characters)`);
});

test('validate: hostile unknown keys in an item file are printed safely; an ordinary one stays readable', () => {
  const { clones: [repo] } = makeRemote(1);
  const dir = join(repo!, 'matrix', 'opportunities');
  writeFileSync(join(dir, 'OPP-0001.yaml'), `${OPP_YAML}titel: typo\n${JSON.stringify(HOSTILE)}: 1\n? ${LONG}\n: 1\n`);
  writeFileSync(join(dir, `OPP-0002${ESC}[2J.yaml`), 'id: [unclosed\n');
  const r = run(repo!, 'validate');
  assert.equal(r.status, 1);
  const out = r.stdout + r.stderr;
  assertSafe(out);
  assert.ok(out.includes('OPP-0001.yaml: (root): unknown keys "titel", "ev\\u001b[31mil\\u202ekey\\n'), out);
  assert.ok(out.includes('(cut, 5000 characters)'), out);
  assert.ok(out.includes('"OPP-0002\\u001b[2J.yaml": invalid YAML'), out);
});

test('validate: hostile keys and values in sprint, PI and milestone files are printed safely', () => {
  const { clones: [repo] } = makeRemote(1);
  for (const sub of ['sprints', 'pis']) mkdirSync(join(repo!, 'matrix', sub));
  writeFileSync(join(repo!, 'matrix', 'sprints', 'SPRINT-01.yaml'), `${JSON.stringify(HOSTILE)}: 1\n`);
  writeFileSync(join(repo!, 'matrix', 'pis', 'PI-01.yaml'), `${JSON.stringify(HOSTILE)}: 1\n`);
  writeFileSync(join(repo!, 'lodestar.yaml'), `milestones:\n  ${JSON.stringify(HOSTILE)}: ${JSON.stringify(`2027-13-45${ESC}[31m${RLO}`)}\n`);
  const r = run(repo!, 'validate');
  assert.equal(r.status, 1);
  const out = r.stdout + r.stderr;
  assertSafe(out);
  assert.ok(out.includes('matrix/sprints/SPRINT-01.yaml: (root): unknown key "ev\\u001b[31m'), out);
  assert.ok(out.includes('matrix/pis/PI-01.yaml: (root): unknown key "ev\\u001b[31m'), out);
  assert.ok(out.includes('lodestar.yaml: milestones."ev\\u001b[31m'), out);
  assert.ok(out.includes('"2027-13-45\\u001b[31m\\u202e"'), out);
});

test('yamlErrorText: the first line only, hidden characters escaped, bounded; errorLines guards each line', () => {
  assert.equal(yamlErrorText(new Error(`Unresolved alias: ${RLO}anc${ESC}[31m\n1 | a: *x\n  ^`)), 'Unresolved alias: \\u202eanc\\u001b[31m');
  assert.ok(yamlErrorText(new Error(LONG)).endsWith('(cut, 5000 characters)'));
  assert.equal(errorLines(['a: ok', `b${ESC}\nc`]), 'a: ok\n  b\\u001b\\nc');
});

/** A YAML error whose first line carries the file's own text: an alias name with an override and an escape. */
const BAD_ALIAS = `a: *${RLO}anc${ESC}x\u0007\n`;

test('validate: a YAML error in an item, sprint or PI file is one safe line, and validate still fails', () => {
  const { clones: [repo] } = makeRemote(1);
  for (const sub of ['sprints', 'pis']) mkdirSync(join(repo!, 'matrix', sub));
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0002.yaml'), BAD_ALIAS);
  writeFileSync(join(repo!, 'matrix', 'sprints', 'SPRINT-01.yaml'), BAD_ALIAS);
  writeFileSync(join(repo!, 'matrix', 'pis', 'PI-01.yaml'), `id: [unclosed\n  ${ESC}[2J\n`);
  const r = run(repo!, 'validate');
  assert.equal(r.status, 1);
  const out = r.stdout + r.stderr;
  assertSafe(out);
  assert.ok(out.includes('OPP-0002.yaml: invalid YAML: Unresolved alias'), out);
  assert.ok(out.includes('matrix/sprints/SPRINT-01.yaml: invalid YAML: '), out);
  assert.ok(out.includes('\\u202eanc\\u001bx\\u0007'), out);
  assert.ok(out.includes('matrix/pis/PI-01.yaml: invalid YAML: '), out);
  assert.equal(out.split('\n').filter((l) => l.includes('invalid YAML')).length, 3, out);
});

test('sprint burndown, pi propose, rank and similar print loader errors as safe lines and still fail', () => {
  const { clones: [repo] } = makeRemote(1);
  for (const sub of ['sprints', 'pis']) mkdirSync(join(repo!, 'matrix', sub));
  writeFileSync(join(repo!, 'matrix', 'sprints', 'SPRINT-01.yaml'), `${JSON.stringify(HOSTILE)}: 1\n`);
  writeFileSync(join(repo!, 'matrix', 'pis', 'PI-01.yaml'), BAD_ALIAS);
  const burndown = run(repo!, 'sprint', 'burndown');
  assert.equal(burndown.status, 1);
  assertSafe(burndown.stdout + burndown.stderr);
  assert.ok(burndown.stderr.includes('matrix/sprints/SPRINT-01.yaml: (root): unknown key "ev\\u001b[31m'), burndown.stderr);
  const propose = run(repo!, 'pi', 'propose', '--weeks', '2', '--dry-run');
  assert.equal(propose.status, 1);
  assertSafe(propose.stdout + propose.stderr);
  assert.ok(propose.stderr.includes('matrix/pis/PI-01.yaml: invalid YAML: Unresolved alias'), propose.stderr);
  // An item file with a hostile key and a YAML error stops the commands that need the matrix.
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0001.yaml'), `${OPP_YAML}${JSON.stringify(HOSTILE)}: 1\n`);
  writeFileSync(join(repo!, 'matrix', 'opportunities', 'OPP-0002.yaml'), BAD_ALIAS);
  for (const args of [['rank'], ['similar', '--title', 'a fresh idea about widgets']]) {
    const r = run(repo!, ...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assertSafe(r.stdout + r.stderr);
    assert.ok(r.stderr.includes('OPP-0001.yaml: (root): unknown key "ev\\u001b[31m'), r.stderr);
    assert.ok(r.stderr.includes('OPP-0002.yaml: invalid YAML: Unresolved alias'), r.stderr);
  }
});

test('validate --bus: a malformed record under a hostile name and with hostile content is printed safely', () => {
  const { clones: [repo] } = makeRemote(1);
  const bad = `messages/x${ESC}[31m${RLO}\n  ok.md`;
  const changes: Change[] = [
    { path: bad, content: 'not a message' },
    { path: 'claims/OPP-0001.json', content: `{"${ESC}[31m${RLO}\n  bus: claims/OPP-0001.json is fine` },
  ];
  transact(repo!, 'hand edit', identityOf({ id: 'builder-a', role: 'builder' }), () => changes);
  const r = run(repo!, 'validate', '--bus');
  assert.equal(r.status, 1, r.stderr);
  assertSafe(r.stdout + r.stderr);
  assert.ok(r.stderr.includes('bus: "messages/x\\u001b[31m\\u202e\\n  ok.md" is malformed'), r.stderr);
  assert.ok(r.stderr.includes('bus: claims/OPP-0001.json is malformed ('), r.stderr);
  // Any other command that skips them warns in the same safe form.
  const s = run(repo!, 'status');
  assertSafe(s.stdout + s.stderr);
});

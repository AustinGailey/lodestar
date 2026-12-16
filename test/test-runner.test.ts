// scripts/test.mjs (`npm test`): one temporary folder per run, removed afterwards, plus the leftover check.
// Each case runs the script on small fixture tests with its own TMPDIR (a sandbox "system temp folder"),
// so the real temporary folder is never read or written here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const script = resolve('scripts/test.mjs');

/** Waits for a file to appear, failing after 20 seconds instead of hanging the run. */
async function waitFor(path: string) {
  const deadline = Date.now() + 20000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const FIXTURES: Record<string, string> = {
  'pass.test.mjs': `
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
test('good: makes folders under the run folder, in this process and a child', () => {
  assert.match(basename(tmpdir()), /^lodestar-test-run-/);
  writeFileSync(join(mkdtempSync(join(tmpdir(), 'lodestar-fx-')), 'f'), 'x');
  execFileSync(process.execPath, ['-e', "const {mkdtempSync}=require('fs');const {tmpdir}=require('os');mkdtempSync(require('path').join(tmpdir(),'lodestar-child-'))"]);
});
`,
  'fail.test.mjs': `
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('good: passes', () => {});
test('bad: fails', () => assert.equal(1, 2));
`,
  'leak.test.mjs': `
import { test } from 'node:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
test('writes to a fixed path outside the run folder', () => {
  mkdirSync(join(process.env.FIXTURE_OUTSIDE, 'lodestar-leak-fixed'));
});
`,
  'concurrent.test.mjs': `
import { test } from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
test('waits while another process adds entries to the temp folder', async () => {
  writeFileSync(join(process.env.FIXTURE_OUTSIDE, 'ready'), '');
  const deadline = Date.now() + 20000;
  while (!existsSync(join(process.env.FIXTURE_OUTSIDE, 'lodestar-other-concurrent')) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
});
`,
  'slow.test.mjs': `
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
test('sleeps until interrupted', async () => {
  writeFileSync(join(process.env.FIXTURE_OUTSIDE, 'ready'), '');
  await new Promise((r) => setTimeout(r, 30000));
});
`,
};

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-runner-'));
  const tmp = join(root, 'tmp');
  const fixtures = join(root, 'fixtures');
  mkdirSync(tmp);
  mkdirSync(fixtures);
  for (const [name, body] of Object.entries(FIXTURES)) writeFileSync(join(fixtures, name), body);
  // NODE_TEST_CONTEXT marks this process as a test-runner child; a nested `node --test` that inherits it
  // skips its files, so it is dropped.
  const { NODE_TEST_CONTEXT: _ctx, ...outer } = process.env;
  const env = (glob: string, extra: Record<string, string> = {}) => ({
    ...outer, TMPDIR: tmp, TMP: tmp, TEMP: tmp, FIXTURE_OUTSIDE: tmp,
    LODESTAR_TEST_GLOB: join(fixtures, glob), CI: '', LODESTAR_TEST_TMP_STRICT: '', LODESTAR_KEEP_TEST_TMP: '', ...extra,
  });
  const run = (glob: string, extra: Record<string, string> = {}, args: string[] = []) =>
    spawnSync(process.execPath, [script, ...args], { env: env(glob, extra), encoding: 'utf8' });
  const lodestar = () => readdirSync(tmp).filter((n) => n.startsWith('lodestar-')).sort();
  return { root, tmp, fixtures, env, run, lodestar, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('a passing run exits 0 and leaves nothing in the temp folder', (t) => {
  const s = sandbox();
  t.after(s.done);
  const r = s.run('pass.test.mjs');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(s.lodestar(), []);
  assert.doesNotMatch(r.stderr, /warning|FAIL/);
});

test('a failing run keeps its exit code and still removes its folder', (t) => {
  const s = sandbox();
  t.after(s.done);
  const r = s.run('fail.test.mjs');
  assert.equal(r.status, 1);
  assert.deepEqual(s.lodestar(), []);
});

test('arguments pass through: a test name pattern, and a file that replaces the default glob', (t) => {
  const s = sandbox();
  t.after(s.done);
  const filtered = s.run('fail.test.mjs', {}, ['--test-name-pattern=good']);
  assert.equal(filtered.status, 0, filtered.stdout + filtered.stderr);
  const one = s.run('fail.test.mjs', {}, [join(s.fixtures, 'pass.test.mjs')]);
  assert.equal(one.status, 0, one.stdout + one.stderr);
  assert.match(one.stdout, /good: makes folders/);
  assert.deepEqual(s.lodestar(), []);
});

test('a leftover outside the run folder fails under CI and LODESTAR_TEST_TMP_STRICT, names it, and is kept', (t) => {
  const s = sandbox();
  t.after(s.done);
  for (const extra of [{ CI: 'true' }, { LODESTAR_TEST_TMP_STRICT: '1' }] as Record<string, string>[]) {
    const r = s.run('leak.test.mjs', extra);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /FAIL: the run left 1 lodestar-\* entry outside its run folder/);
    assert.match(r.stderr, /lodestar-leak-fixed/);
    assert.deepEqual(s.lodestar(), ['lodestar-leak-fixed'], 'the leftover is not deleted; the run folder is');
    rmSync(join(s.tmp, 'lodestar-leak-fixed'), { recursive: true });
  }
});

test('an entry another process adds during the run is a warning by default, a failure under CI; other run folders never count', async (t) => {
  const s = sandbox();
  t.after(s.done);
  const go = async (extra: Record<string, string>) => {
    rmSync(join(s.tmp, 'ready'), { force: true });
    const child = spawn(process.execPath, [script], { env: s.env('concurrent.test.mjs', extra) });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    await waitFor(join(s.tmp, 'ready'));
    mkdirSync(join(s.tmp, 'lodestar-test-run-other1'));
    mkdirSync(join(s.tmp, 'lodestar-other-concurrent'));
    const code = await exited;
    rmSync(join(s.tmp, 'lodestar-test-run-other1'), { recursive: true });
    rmSync(join(s.tmp, 'lodestar-other-concurrent'), { recursive: true });
    return { code, stderr };
  };
  const relaxed = await go({});
  assert.equal(relaxed.code, 0, relaxed.stderr);
  assert.match(relaxed.stderr, /warning: 1 new lodestar-\* entry .*possibly from another process/);
  assert.match(relaxed.stderr, /lodestar-other-concurrent/);
  assert.doesNotMatch(relaxed.stderr, /lodestar-test-run-other1/);
  const ci = await go({ CI: 'true' });
  assert.equal(ci.code, 1, ci.stderr);
  assert.match(ci.stderr, /lodestar-other-concurrent/);
  assert.doesNotMatch(ci.stderr, /lodestar-test-run-other1/);
  assert.deepEqual(s.lodestar(), []);
});

test('SIGTERM is forwarded, the folder is removed, and the exit code is 128+15', async (t) => {
  const s = sandbox();
  t.after(s.done);
  const child = spawn(process.execPath, [script], { env: s.env('slow.test.mjs'), stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  await waitFor(join(s.tmp, 'ready'));
  child.kill('SIGTERM');
  assert.equal(await exited, 143);
  assert.deepEqual(s.lodestar(), []);
});

test('LODESTAR_KEEP_TEST_TMP keeps the run folder and prints its path', (t) => {
  const s = sandbox();
  t.after(s.done);
  const r = s.run('pass.test.mjs', { LODESTAR_KEEP_TEST_TMP: '1' });
  assert.equal(r.status, 0, r.stderr);
  const kept = s.lodestar();
  assert.equal(kept.length, 1);
  assert.match(kept[0]!, /^lodestar-test-run-/);
  assert.match(r.stderr, new RegExp(`keeping .*${kept[0]}`));
  assert.ok(readdirSync(join(s.tmp, kept[0]!)).some((n) => n.startsWith('lodestar-fx-')));
});

test('makeRemote removes only its own roots when the process exits', (t) => {
  const s = sandbox();
  t.after(s.done);
  const other = join(s.tmp, 'lodestar-test-notmine');
  mkdirSync(other);
  const code = `import { makeRemote } from ${JSON.stringify(resolve('test/helpers.ts'))};
const { origin } = makeRemote(1);
console.log(origin);`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: s.env('x'), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /lodestar-test-/);
  assert.ok(!existsSync(r.stdout.trim()), 'the remote is gone');
  assert.deepEqual(s.lodestar(), ['lodestar-test-notmine']);
});

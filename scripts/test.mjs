#!/usr/bin/env node
// `npm test`: runs the Node test suite inside one temporary folder per run and removes it afterwards.
//
// Every test (and every git or CLI process a test starts) makes its folders with
// mkdtempSync(join(tmpdir(), ...)). This script creates one folder, lodestar-test-run-XXXXXX, under the
// real temporary folder, points TMPDIR, TMP and TEMP at it for the test run, and removes it when the run
// ends: passed, failed or interrupted. A killed (SIGKILL) run leaves that one folder, not hundreds.
//
// Leftover check: lodestar-* entries that appear in the real temporary folder during the run, outside
// any run folder, are named at the end. Several agents run `npm test` on one machine at once, so such an
// entry may be another process's: by default it is a warning. Under CI (one job per runner, so a new
// entry is this run's) or LODESTAR_TEST_TMP_STRICT=1 it fails the run. Leftovers are never deleted.
//
// Arguments pass through to `node --test`: `npm test -- --test-name-pattern x` runs the whole suite
// filtered; `npm test -- test/bus.test.ts` runs that file only (a .ts/.js/.mjs path or a glob replaces
// the default glob). LODESTAR_KEEP_TEST_TMP=1 keeps the run folder and prints its path, for debugging.
// LODESTAR_TEST_GLOB replaces the default glob (used by test/test-runner.test.ts on its fixtures).
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUN_PREFIX = 'lodestar-test-run-';
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const realTmp = realpathSync(tmpdir());
const on = (v) => v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false';
const strict = on(process.env.CI) || on(process.env.LODESTAR_TEST_TMP_STRICT);
const keep = on(process.env.LODESTAR_KEEP_TEST_TMP);

const lodestarEntries = () => {
  try {
    return new Set(readdirSync(realTmp).filter((n) => n.startsWith('lodestar-')));
  } catch {
    return new Set();
  }
};

const before = lodestarEntries();
const runDir = mkdtempSync(join(realTmp, RUN_PREFIX));

const args = process.argv.slice(2);
const isTarget = (a) => !a.startsWith('-') && (/\.(c|m)?[jt]s$/.test(a) || a.includes('*'));
const targets = args.some(isTarget) ? [] : [process.env.LODESTAR_TEST_GLOB || 'test/**/*.test.ts'];
const env = { ...process.env, TMPDIR: runDir, TMP: runDir, TEMP: runDir };
const child = spawn(process.execPath, ['--import', 'tsx', '--test', ...args, ...targets], { cwd: repo, env, stdio: 'inherit' });

/** Removes the run folder only: the folder this script made, directly under the real temp folder. */
function removeRunDir() {
  let path;
  try {
    path = realpathSync(runDir);
  } catch {
    return; // already gone
  }
  if (dirname(path) !== realTmp || !basename(path).startsWith(RUN_PREFIX)) {
    console.error(`test: not removing ${path}: not a run folder under ${realTmp}`);
    return;
  }
  rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}

function finish(code) {
  if (keep) console.error(`test: LODESTAR_KEEP_TEST_TMP is set, keeping ${runDir}`);
  else removeRunDir();
  const leftovers = [...lodestarEntries()].filter((n) => !before.has(n) && !n.startsWith(RUN_PREFIX)).sort();
  if (leftovers.length) {
    const where = leftovers.map((n) => `  ${join(realTmp, n)}`).join('\n');
    if (strict) {
      console.error(`test: FAIL: the run left ${leftovers.length} lodestar-* entr${leftovers.length === 1 ? 'y' : 'ies'} outside its run folder (write under os.tmpdir(), not a fixed path):\n${where}`);
      if (code === 0) code = 1;
    } else {
      console.error(`test: warning: ${leftovers.length} new lodestar-* entr${leftovers.length === 1 ? 'y' : 'ies'} in ${realTmp} during the run, possibly from another process (fails under CI or LODESTAR_TEST_TMP_STRICT=1):\n${where}`);
    }
  }
  process.exit(code);
}

let signalled;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    signalled = sig;
    child.kill(sig);
  });
}

child.on('error', (err) => {
  console.error(`test: could not start node --test: ${err.message}`);
  finish(1);
});
child.on('exit', (code, sig) => {
  const s = signalled ?? sig;
  finish(s ? 128 + (constants.signals[s] ?? 1) : (code ?? 1));
});

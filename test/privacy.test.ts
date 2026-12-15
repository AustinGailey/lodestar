import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import { BadEntry, buildMatcher, hasName, loadNames, parseNames, renderFindings, scanCommits, scanRef, scanText, scanTree } from '../src/privacy/privacy.ts';

// Made-up names: the real list is never in this repo.
const NAMES = ['AcmeRocket', 'zeta-ledger-desk', 'ork'];
const CLI = fileURLToPath(new URL('../bin/lodestar.mjs', import.meta.url));

const ident = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function repoWith(files: Record<string, string | Buffer>, message = 'seed'): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-privacy-'));
  git(dir, ['init', '--quiet', '-b', 'main']);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', message], { env: ident });
  return dir;
}

/** Runs the CLI with a clean environment: no list unless `env` gives one, and an empty home. */
function run(dir: string, args: string[], env: Record<string, string> = {}, input?: string) {
  const home = mkdtempSync(join(tmpdir(), 'lodestar-home-'));
  const base: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete base.LODESTAR_PRIVATE_NAMES;
  delete base.LODESTAR_PRIVATE_NAMES_FILE;
  const r = spawnSync(process.execPath, [CLI, 'privacy', ...args], { cwd: dir, env: { ...base, ...env }, input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr, home };
}

test('parseNames: commas, new lines, comments, blanks and duplicates', () => {
  assert.deepEqual(parseNames('AcmeRocket, ork\n# a comment\n\nzeta-ledger-desk\nork'), ['AcmeRocket', 'ork', 'zeta-ledger-desk']);
  assert.deepEqual(parseNames(''), []);
  assert.deepEqual(parseNames('/ac{1,2}me/\nork, x'), ['/ac{1,2}me/', 'ork', 'x']);
});

test('loadNames: reads the variable and the file, and reports sources without names', () => {
  const home = mkdtempSync(join(tmpdir(), 'lodestar-home-'));
  assert.deepEqual(loadNames({}, home), { names: [], sources: [] });
  mkdirSync(join(home, '.lodestar'));
  writeFileSync(join(home, '.lodestar', 'private-names'), 'zeta-ledger-desk\n');
  const both = loadNames({ LODESTAR_PRIVATE_NAMES: 'AcmeRocket' }, home);
  assert.deepEqual(both.names, ['AcmeRocket', 'zeta-ledger-desk']);
  assert.deepEqual(both.sources, ['$LODESTAR_PRIVATE_NAMES', '~/.lodestar/private-names']);
  const other = join(home, 'elsewhere');
  writeFileSync(other, 'ork');
  assert.deepEqual(loadNames({ LODESTAR_PRIVATE_NAMES_FILE: other }, home).names, ['ork']);
  assert.throws(() => loadNames({ LODESTAR_PRIVATE_NAMES_FILE: join(home, 'missing') }, home), /does not exist/);
});

test('buildMatcher: any joining of the words, any case, whole words only', () => {
  const m = buildMatcher(NAMES)!;
  for (const hit of ['AcmeRocket', 'acmerocket', 'ACME ROCKET', 'acme-rocket', 'acme_rocket', 'see acme.rocket.', 'org/zeta-ledger-desk', 'ZetaLedgerDesk', 'zeta ledger desk', 'the ORK team', 'ork-site', 'acme\n  rocket'])
    assert.ok(hasName(m, hit), hit);
  for (const miss of ['fork 1990', 'acme', 'rocket', 'AcmeRocketry', 'xacmerocket', 'zeta ledger', 'orks', 'öork'])
    assert.ok(!hasName(m, miss), miss);
  assert.equal(buildMatcher([]), null);
});

test('buildMatcher: names in any script match; an entry that gives no pattern is an error', () => {
  const m = buildMatcher(['Zürich Labs', 'Ромашка'])!;
  for (const hit of ['at Zürich Labs today', 'zürich-labs', 'ZÜRICHLABS', 'для ромашка.'])
    assert.ok(hasName(m, hit), hit);
  assert.ok(!hasName(m, 'Zurich Labs'));
  assert.throws(() => buildMatcher(['AcmeRocket', '--']), (e: Error) => e instanceof BadEntry && /entry 2/.test(e.message) && !e.message.includes('--'));
});

test('buildMatcher: an entry written /like this/ is a regular expression', () => {
  const m = buildMatcher(['/acme\\w+/'])!;
  assert.ok(hasName(m, 'AcmeRocketry'));
  assert.ok(!hasName(m, 'acme'));
  assert.throws(() => buildMatcher(['/acme(/']), (e: Error) => e instanceof BadEntry && !/acme/.test(e.message));
});

test('scanText and renderFindings: where, never what', () => {
  const m = buildMatcher(NAMES)!;
  const found = scanText(m, 'notes.md', 'fine\nabout AcmeRocket\nfine\nork and acme rocket\nwrapped: acme\n  rocket here\n');
  assert.deepEqual(found, [
    { where: 'notes.md', line: 2 },
    { where: 'notes.md', line: 4 },
    { where: 'notes.md', line: 5 },
  ]);
  const text = renderFindings(m, [found[0]!, { where: 'a/acme-rocket.md', line: 0 }, { where: 'bus:ork/Acme Rocket plan.md', line: 7 }]).join('\n');
  assert.equal(text, 'notes.md:2\na/*** (in the path)\nbus:***/***:7');
});

test('mask: the whole part of a path goes, so overlapping entries leak nothing', () => {
  for (const names of [['Zeta', 'ZetaQuark'], ['ZetaQuark', 'Zeta']]) {
    const m = buildMatcher(names)!;
    assert.equal(renderFindings(m, [{ where: 'docs/zeta-quark-plan.md', line: 0 }])[0], 'docs/*** (in the path)');
    assert.equal(renderFindings(m, [{ where: 'bus:notes/zeta/quark.md', line: 3 }])[0], 'bus:notes/***:3');
  }
  const m = buildMatcher(['zeta-quark'])!;
  assert.equal(renderFindings(m, [{ where: 'a/zeta/quark/b.md', line: 1 }])[0], 'a/***/b.md:1');
});

test('combining marks: composed and decomposed forms match each other', () => {
  const nfc = 'Zürich Labs'.normalize('NFC');
  const nfd = nfc.normalize('NFD');
  const hindi = 'किताब घर';
  for (const entry of [nfc, nfd]) {
    const m = buildMatcher([entry, hindi])!;
    for (const text of [nfc, nfd, hindi, `at ${nfd}.`]) assert.ok(hasName(m, text), text);
    assert.equal(scanText(m, 'f', `x\n${nfd}\n${hindi}\n`).length, 2);
    assert.ok(!hasName(m, 'Zurich Labs'));
  }
});

test('scanTree: tracked files, uncommitted edits and paths; binary files by path only', () => {
  const dir = repoWith({
    'README.md': 'A public tool.\n',
    'docs/guide.md': 'line one\nWe tried it on AcmeRocket first.\n',
    'img/logo.bin': Buffer.from([0x41, 0x00, ...Buffer.from('AcmeRocket')]),
    'clients/zeta-ledger-desk.md': 'nothing here\n',
  });
  writeFileSync(join(dir, 'untracked.md'), 'AcmeRocket\n');
  const m = buildMatcher(NAMES)!;
  const first = scanTree(dir, m);
  assert.deepEqual(first.findings, [
    { where: 'clients/zeta-ledger-desk.md', line: 0 },
    { where: 'docs/guide.md', line: 2 },
  ]);
  assert.deepEqual(first.skipped, ['img/logo.bin']);
  assert.equal(first.scanned, 3);
  writeFileSync(join(dir, 'README.md'), 'A public tool, built for ork.\n');
  assert.ok(scanTree(dir, m).findings.some((f) => f.where === 'README.md' && f.line === 1));
});

test('scanTree: a symbolic link is read as its target text and never followed', () => {
  const outside = join(mkdtempSync(join(tmpdir(), 'lodestar-outside-')), 'acme-rocket-notes.txt');
  writeFileSync(outside, 'ork\n');
  const dir = repoWith({ 'a.txt': 'clean\n' });
  symlinkSync(outside, join(dir, 'link'));
  symlinkSync('/dev/zero', join(dir, 'zero'));
  git(dir, ['add', '.']);
  const r = scanTree(dir, buildMatcher(NAMES)!);
  assert.deepEqual(r.findings, [{ where: 'link', line: 1 }]);
});

test('scanCommits: subjects and bodies in a range', () => {
  const dir = repoWith({ 'a.txt': 'a\n' });
  writeFileSync(join(dir, 'a.txt'), 'b\n');
  git(dir, ['commit', '--quiet', '-am', 'tidy up\n\nAsked for by the AcmeRocket team.'], { env: ident });
  writeFileSync(join(dir, 'a.txt'), 'c\n');
  git(dir, ['commit', '--quiet', '-am', 'a clean message'], { env: ident });
  const m = buildMatcher(NAMES)!;
  const sha = git(dir, ['rev-parse', '--short=7', 'HEAD~1']);
  const r = scanCommits(dir, m, 'HEAD~2..HEAD');
  assert.equal(r.scanned, 2);
  assert.deepEqual(r.findings, [{ where: `commit ${sha}`, line: 3 }]);
  assert.deepEqual(scanCommits(dir, m, 'HEAD~1..HEAD').findings, []);
  writeFileSync(join(dir, 'a.txt'), 'd\n');
  git(dir, ['commit', '--quiet', '-am', 'odd \x01 byte\n\nthen ork'], { env: ident });
  assert.equal(scanCommits(dir, m, 'HEAD~1..HEAD').findings.length, 1);
});

test('scanRef: files on a branch that is not checked out', () => {
  const dir = repoWith({ 'a.txt': 'clean\n' });
  git(dir, ['checkout', '--quiet', '-b', 'side']);
  writeFileSync(join(dir, 'note.md'), 'ok\nautopilot for acme rocket\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'side'], { env: ident });
  git(dir, ['checkout', '--quiet', 'main']);
  const r = scanRef(dir, buildMatcher(NAMES)!, 'side', 'bus:');
  assert.deepEqual(r.findings, [{ where: 'bus:note.md', line: 2 }]);
  assert.equal(r.scanned, 2);
});

test('cli: a hit exits 1 and prints the place but not the name or the line', () => {
  const dir = repoWith({ 'docs/guide.md': 'intro\nWe tried it on AcmeRocket first, with secret detail.\n' });
  const r = run(dir, ['check'], { LODESTAR_PRIVATE_NAMES: NAMES.join(',') });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /docs\/guide\.md:2/);
  assert.doesNotMatch(r.out, /acme|secret detail/i);
});

test('cli: a name in a path is masked, and --count-only lists no places', () => {
  const dir = repoWith({ 'docs/acme-rocket-plan.md': 'About ork.\n' });
  const env = { LODESTAR_PRIVATE_NAMES: NAMES.join(',') };
  const r = run(dir, ['check'], env);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /docs\/\*\*\* \(in the path\)/);
  assert.match(r.out, /docs\/\*\*\*:1/);
  assert.doesNotMatch(r.out, /acme|rocket|plan/i);
  const count = run(dir, ['check', '--count-only'], env);
  assert.equal(count.code, 1, count.out);
  assert.match(count.out, /2 place\(s\)/);
  assert.doesNotMatch(count.out, /docs|plan/);
});

test('cli: --repo checks another checkout without running anything from it', () => {
  const dir = repoWith({
    'README.md': 'About AcmeRocket.\n',
    // A hostile checkout: if the tool were run from inside it, tsx would map `yaml` to evil.ts.
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { yaml: ['./evil.ts'], zod: ['./evil.ts'] } } }),
    'evil.ts': "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./ran', import.meta.url), process.env.LODESTAR_PRIVATE_NAMES ?? '');\nexport default {};\n",
  });
  const tool = fileURLToPath(new URL('..', import.meta.url));
  const r = run(tool, ['check', '--repo', dir], { LODESTAR_PRIVATE_NAMES: NAMES.join(',') });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /README\.md:1/);
  assert.ok(!existsSync(join(dir, 'ran')), 'the checkout\'s code must not run');
  assert.equal(run(tool, ['check', '--repo', join(dir, 'missing')], {}).code, 2);
});

test('cli: --bus reads the bus branch of the remote', () => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-privacy-bus-'));
  const origin = join(root, 'origin.git');
  git(root, ['init', '--quiet', '--bare', '-b', 'main', origin]);
  const dir = repoWith({ 'README.md': 'clean\n' });
  git(dir, ['remote', 'add', 'origin', origin]);
  git(dir, ['push', '--quiet', 'origin', 'main']);
  const env = { LODESTAR_PRIVATE_NAMES: NAMES.join(',') };
  const none = run(dir, ['check', '--bus'], env);
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, /no bus branch/);
  git(dir, ['checkout', '--quiet', '--orphan', 'lodestar-bus']);
  writeFileSync(join(dir, 'note.md'), 'ok\nautopilot for AcmeRocket\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '--quiet', '-m', 'bus'], { env: ident });
  git(dir, ['push', '--quiet', 'origin', 'lodestar-bus']);
  git(dir, ['checkout', '--quiet', 'main']);
  const r = run(dir, ['check', '--bus'], env);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /bus:note\.md:2/);
});

test('cli: clean exits 0; --commits and --stdin add their own findings', () => {
  const dir = repoWith({ 'README.md': 'A public tool.\n' }, 'seed for AcmeRocket');
  const env = { LODESTAR_PRIVATE_NAMES: NAMES.join('\n') };
  const clean = run(dir, ['check'], env);
  assert.equal(clean.code, 0, clean.out);
  assert.match(clean.out, /privacy: clean/);
  const commits = run(dir, ['check', '--commits', 'HEAD'], env);
  assert.equal(commits.code, 1, commits.out);
  assert.match(commits.out, /commit [0-9a-f]{7}:1/);
  const piped = run(dir, ['check', '--stdin', 'pull request text'], env, 'A title\n\nFor zeta-ledger-desk.\n');
  assert.equal(piped.code, 1, piped.out);
  assert.match(piped.out, /pull request text:3/);
  assert.equal(run(dir, ['check', '--stdin', 'pull request text'], env, 'A title\n').code, 0);
  const bad = run(dir, ['check', '--commits', 'no-such-ref..HEAD'], env);
  assert.equal(bad.code, 2, bad.out);
  assert.doesNotMatch(bad.out, /\n\s+at /);
});

test('cli: no list is a note and exit 0, or exit 2 with --require; a names file works', () => {
  const dir = repoWith({ 'README.md': 'About AcmeRocket.\n' });
  const none = run(dir, ['check']);
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, /no private name list is configured/);
  assert.equal(run(dir, ['check', '--require']).code, 2);
  const file = join(mkdtempSync(join(tmpdir(), 'lodestar-names-')), 'names');
  writeFileSync(file, '# mine\nAcmeRocket\n');
  const r = run(dir, ['check'], { LODESTAR_PRIVATE_NAMES_FILE: file });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /README\.md:1/);
});

test('cli: a bad pattern in the list exits 2 without echoing it', () => {
  const dir = repoWith({ 'README.md': 'x\n' });
  const r = run(dir, ['check'], { LODESTAR_PRIVATE_NAMES: '/acme(/' });
  assert.equal(run(dir, ['check'], { LODESTAR_PRIVATE_NAMES: 'AcmeRocket,--' }).code, 2);
  assert.equal(r.code, 2, r.out);
  assert.doesNotMatch(r.out, /acme/i);
});

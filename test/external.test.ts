import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { resolve as policy } from '../src/autonomy/policy.ts';
import { DEFAULT_DISPATCH } from '../src/dispatch/config.ts';
import { planDispatch, type DispatchInput } from '../src/dispatch/plan.ts';
import { git } from '../src/git.ts';
import { FETCH_TIMEOUT_MS, fetchArgs, gitReader, qualifiedDeps, resolveExternal, statusOfFile } from '../src/matrix/external.ts';
import { EXTERNAL_STATUSES, blockLabel, parseRef, type ExternalStatus } from '../src/matrix/ids.ts';
import { INDEX_ENV, PortfolioIndex, Project, dirProblem, indexIsExposed, loadIndex, refProblem, repoProblem } from '../src/matrix/index.ts';
import { crossCheck, crossCheckExternal } from '../src/matrix/load.ts';
import { nextReady, pickVerdict } from '../src/matrix/next.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import { makeRemote } from './helpers.ts';
import { rank, readiness } from '../src/matrix/score.ts';

// Two made-up projects, `alpha` and `beta`, each a git repo in the temp dir. Nothing leaves this machine.

const CLI = fileURLToPath(new URL('../bin/lodestar.mjs', import.meta.url));
const ident = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `lodestar-ext-${name}-`));

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Example item ${id}`,
  type: 'build',
  pillar: 'risks-opportunities',
  status: 'selected',
  summary: 'An example.',
  source: ['test'],
  scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 },
  agent_mode: 'autonomous',
  acceptance: ['it works'],
  ...over,
});
const opp = (id: string, over: Record<string, unknown> = {}) => Opportunity.parse(item(id, over));
const yaml = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
const DONE = { status: 'done', actuals: { effort: 3, completed_at: '2026-12-01' } };

/** A repo with the given files under matrix/opportunities, committed on `main`. */
function project(name: string, files: Record<string, string>, dir = 'matrix/opportunities'): string {
  const repo = tmp(name);
  git(repo, ['init', '--quiet', '-b', 'main']);
  mkdirSync(join(repo, dir), { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(repo, dir, file), text);
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'seed'], { env: ident });
  return repo;
}

const BETA_FILES = {
  'OPP-0001.yaml': yaml(item('OPP-0001', DONE)),
  'OPP-0002.yaml': yaml(item('OPP-0002')),
  'OPP-0003.yaml': 'id: [unclosed\n',
  // A finished item, under another item's file name.
  'OPP-0004.yaml': yaml(item('OPP-0009', DONE)),
  // Parses as YAML, is not an item.
  'OPP-0005.yaml': 'status: done\n',
};

function writeIndex(projects: unknown[], dir = tmp('index')): string {
  const file = join(dir, 'index.yaml');
  writeFileSync(file, JSON.stringify({ projects }));
  return file;
}

const lodestar = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, HOME: EMPTY_HOME, [INDEX_ENV]: '', ...env } });
const EMPTY_HOME = tmp('home');

// ---- References and the schema

test('ids: a reference is OPP-NNNN or project/OPP-NNNN, and depends_on accepts both and nothing else', () => {
  assert.deepEqual(parseRef('OPP-0007'), { id: 'OPP-0007' });
  assert.deepEqual(parseRef('beta/OPP-0007'), { project: 'beta', id: 'OPP-0007' });
  for (const bad of ['Beta/OPP-0007', 'beta/OPP-7', 'beta/opp-0007', 'a/b/OPP-0007', '/OPP-0007', 'beta/', '-beta/OPP-0007', 'beta /OPP-0007', 'beta/OPP-0007 ', `${'x'.repeat(41)}/OPP-0001`, '../OPP-0001']) {
    assert.equal(parseRef(bad), null, bad);
    assert.throws(() => opp('OPP-0001', { depends_on: [bad] }), /project\/OPP-0001/, bad);
  }
  assert.deepEqual(opp('OPP-0001', { depends_on: ['OPP-0002', 'beta/OPP-0002'] }).depends_on, ['OPP-0002', 'beta/OPP-0002']);
  // An item's own id is never qualified.
  assert.throws(() => opp('beta/OPP-0001'));
  assert.deepEqual(qualifiedDeps([opp('OPP-0001', { depends_on: ['beta/OPP-0002', 'OPP-0003'] }), opp('OPP-0004', { depends_on: ['beta/OPP-0002', 'alpha/OPP-0001'] })]), ['beta/OPP-0002', 'alpha/OPP-0001']);
});

// ---- Fail closed: only a resolved `done` meets a cross-repo dependency

test('fail closed: every result except done blocks, in readiness, rank, next, the select check and dispatch', () => {
  const dep = 'beta/OPP-0001';
  const o = opp('OPP-0001', { depends_on: [dep] });
  const free = opp('OPP-0002');
  const all = new Map([o, free].map((x) => [x.id, x]));
  const dispatch = (external?: Map<string, ExternalStatus>): DispatchInput => ({
    opps: [o, free], claims: [], slots: [], events: [], messages: [], policy: policy({ level: 'full' }, 'file'), heading: {}, humans: new Set(['human']),
    spend: { capSource: 'none', weekStart: '2026-12-14T00:00:00.000Z', weekEnd: '2026-12-21T00:00:00.000Z', spent: {}, paused: false, liftable: false, reason: 'no cap' },
    config: { ...DEFAULT_DISPATCH, maxAgents: 5 }, now: Date.parse('2026-12-15T12:00:00Z'), external,
  });
  const ids = (xs: { opp: { id: string } }[]) => xs.map((x) => x.opp.id);

  // No map at all (a caller that does not resolve), an empty map, and each status that is not `done`.
  const blocked: (Map<string, ExternalStatus> | undefined)[] = [undefined, new Map(), ...EXTERNAL_STATUSES.filter((s) => s !== 'done').map((s) => new Map([[dep, s]]))];
  assert.equal(blocked.length, EXTERNAL_STATUSES.length + 1);
  for (const external of blocked) {
    const what = external ? ([...external.values()][0] ?? 'empty map') : 'no map';
    assert.deepEqual(readiness(o, all, external), { ready: false, blockedBy: [dep], reason: 'dependencies' }, what);
    assert.equal(rank([o, free], { external }).find((r) => r.opp.id === 'OPP-0001')!.readiness.ready, false, what);
    assert.deepEqual(ids(nextReady([o, free], [], { external, any: true, selectAuto: true })), ['OPP-0002'], `${what}: next never offers it`);
    const verdict = pickVerdict(o, [o, free], { external, selectAuto: true });
    assert.equal(verdict.ok, false, what);
    assert.match(verdict.reason, /blocked by beta\/OPP-0001 \(/, what);
    assert.deepEqual(ids(planDispatch(dispatch(external)).launches), ['OPP-0002'], `${what}: dispatch never launches it`);
  }

  const done = new Map<string, ExternalStatus>([[dep, 'done']]);
  assert.equal(readiness(o, all, done).ready, true);
  assert.deepEqual(ids(nextReady([o, free], [], { external: done })), ['OPP-0001', 'OPP-0002']);
  assert.equal(pickVerdict(o, [o, free], { external: done }).ok, true);
  assert.deepEqual(ids(planDispatch(dispatch(done)).launches), ['OPP-0001', 'OPP-0002']);
  // A local item can never stand in for another project's: the map is the only thing that counts.
  assert.equal(readiness(opp('OPP-0003', { depends_on: ['beta/OPP-0002'] }), new Map([['OPP-0002', opp('OPP-0002', DONE)]])).ready, false);

  assert.equal(blockLabel('OPP-0002'), 'OPP-0002');
  assert.equal(blockLabel(dep), 'beta/OPP-0001 (not resolved)');
  assert.equal(blockLabel(dep, new Map([[dep, 'open']])), 'beta/OPP-0001 (not done)');
  assert.equal(blockLabel(dep, new Map([[dep, 'unreachable']])), 'beta/OPP-0001 (unreachable)');
});

test('a remote file that does not parse, is not an item, or carries another id is invalid, never done', () => {
  assert.equal(statusOfFile(BETA_FILES['OPP-0001.yaml'], 'OPP-0001'), 'done');
  assert.equal(statusOfFile(BETA_FILES['OPP-0002.yaml'], 'OPP-0002'), 'open');
  assert.equal(statusOfFile(BETA_FILES['OPP-0003.yaml'], 'OPP-0003'), 'invalid');
  assert.equal(statusOfFile(BETA_FILES['OPP-0004.yaml'], 'OPP-0004'), 'invalid');
  assert.equal(statusOfFile(BETA_FILES['OPP-0005.yaml'], 'OPP-0005'), 'invalid');
  assert.equal(statusOfFile('', 'OPP-0001'), 'invalid');
});

test('crossCheck leaves cross-repo dependencies to crossCheckExternal: unknown project or item is an error', () => {
  const a = opp('OPP-0001', { depends_on: ['beta/OPP-0001', 'beta/OPP-0002'] });
  const finished = opp('OPP-0002', { ...DONE, depends_on: ['beta/OPP-0002'] });
  assert.deepEqual(crossCheck([a, finished]), [], 'no local "unknown" for an item of another project');
  assert.match(crossCheck([opp('OPP-0001', { depends_on: ['OPP-0002'] })])[0]!, /depends_on unknown OPP-0002/, 'local ones are checked as before');

  const check = (s: ExternalStatus) => crossCheckExternal([a, finished], new Map([['beta/OPP-0001', 'done'], ['beta/OPP-0002', s]]));
  assert.deepEqual(check('done'), { errors: [], warnings: [] });
  assert.deepEqual(check('open'), { errors: ['OPP-0002: done but dependency beta/OPP-0002 is not'], warnings: [] });
  assert.equal(check('unknown-project').errors.length, 2);
  assert.match(check('unknown-project').errors[0]!, /OPP-0001: depends_on beta\/OPP-0002, a project the index does not list/);
  assert.deepEqual(check('unknown-item').errors, ['OPP-0001: depends_on unknown beta/OPP-0002', 'OPP-0002: depends_on unknown beta/OPP-0002']);
  for (const s of ['no-index', 'bad-index', 'unreachable', 'invalid'] as const) {
    assert.deepEqual(check(s).errors, [], s);
    assert.equal(check(s).warnings.length, 2, s);
    assert.match(check(s).warnings[0]!, /cannot be checked/, s);
  }
  assert.match(crossCheckExternal([a], new Map()).warnings[0]!, /without a portfolio index/, 'a reference nobody resolved counts as no index');
});

// ---- The index: schema and where it is found

test('index schema: repo, ref and dir are held to forms that are safe to hand to git', () => {
  for (const ok of ['https://example.invalid/alpha/app.git', 'ssh://git@example.invalid/alpha/app.git', 'ssh://git@example.invalid:2222/alpha/app.git', 'git@example.invalid:alpha/app.git', 'example.invalid:alpha/app.git', '/srv/git/alpha.git']) {
    assert.equal(repoProblem(ok), null, ok);
  }
  const bad: Record<string, RegExp> = {
    '--upload-pack=touch /tmp/x': /whitespace/,
    '--upload-pack=/tmp/x': /starts with "-"/,
    '-oProxyCommand=x': /starts with "-"/,
    'ssh://-oProxyCommand=x@example.invalid/a.git': /starts with "-"/,
    'ext::sh': /transport helper/,
    'fd::17': /transport helper/,
    'https://user:secret@example.invalid/a.git': /password or a token/,
    'https://ghp_token@example.invalid/a.git': /password or a token/,
    'ssh://git:secret@example.invalid/a.git': /password or a token/,
    'https://example.invalid/a.git?token=abc': /query/,
    'https://example.invalid/a b.git': /whitespace/,
    'https://example.invalid/a\u0007.git': /whitespace or control/,
    'https://example.invalid/a\n.git': /whitespace or control/,
    'http://example.invalid/a.git': /https or ssh/,
    'git://example.invalid/a.git': /https or ssh/,
    'file:///srv/git/a.git': /https or ssh/,
    'relative/path': /https or ssh/,
    './a.git': /https or ssh/,
    '': /empty/,
  };
  for (const [repo, why] of Object.entries(bad)) {
    assert.match(repoProblem(repo) ?? '', why, JSON.stringify(repo));
    const parsed = Project.safeParse({ id: 'beta', repo });
    assert.equal(parsed.success, false, JSON.stringify(repo));
    // The reason never repeats the value: it may be the secret.
    if (repo.length > 3) assert.ok(!JSON.stringify(parsed.error!.issues.map((i) => i.message)).includes(repo), JSON.stringify(repo));
  }
  for (const ref of ['main', 'release/2027', 'v1.2.3']) assert.equal(refProblem(ref), null, ref);
  for (const ref of ['-main', '--upload-pack=x', 'a..b', 'a b', 'main:other', '+main', 'refs/heads/*', 'x.lock', 'a//b', '']) assert.ok(refProblem(ref), ref);
  for (const dir of ['matrix/opportunities', 'opps', '.config/matrix']) assert.equal(dirProblem(dir), null, dir);
  for (const dir of ['/abs/dir', '../other', 'a/../../b', '-dir', 'a b', 'a:b', 'a//b', 'a/', '']) assert.ok(dirProblem(dir), dir);

  const one = Project.parse({ id: 'beta', repo: '/srv/git/beta.git' });
  assert.deepEqual(one.matrix, { ref: 'main', dir: 'matrix/opportunities' }, 'defaults');
  assert.equal(Project.safeParse({ id: 'beta', repo: '/srv/b.git', path: 'relative' }).success, false, 'path is absolute');
  assert.equal(Project.safeParse({ id: 'beta', repo: '/srv/b.git', token: 'x' }).success, false, 'no credentials, no unknown keys');
  assert.equal(Project.safeParse({ id: 'Beta', repo: '/srv/b.git' }).success, false);
  assert.equal(PortfolioIndex.safeParse({ projects: [{ id: 'beta', repo: '/a' }, { id: 'beta', repo: '/b' }] }).success, false, 'ids are unique');
});

test('index lookup: --index, then LODESTAR_INDEX, then ~/.lodestar/index.yaml; only an absent default file means "no index"', () => {
  const home = tmp('home');
  const good = writeIndex([{ id: 'beta', repo: '/srv/git/beta.git' }]);
  const other = writeIndex([{ id: 'gamma', repo: '/srv/git/gamma.git' }]);
  const ids = (l: ReturnType<typeof loadIndex>) => (l.kind === 'ok' ? l.index.projects.map((p) => p.id) : l.kind);

  assert.deepEqual(loadIndex({ env: {}, home }), { kind: 'none' });
  assert.deepEqual(ids(loadIndex({ flag: good, env: { [INDEX_ENV]: other }, home })), ['beta'], 'the flag wins');
  assert.deepEqual(ids(loadIndex({ env: { [INDEX_ENV]: other }, home })), ['gamma']);
  mkdirSync(join(home, '.lodestar'));
  writeFileSync(join(home, '.lodestar', 'index.yaml'), readFileSync(good));
  assert.deepEqual(ids(loadIndex({ env: {}, home })), ['beta']);

  // Named and missing, or present and wrong: an error, never a quiet "no index".
  const missing = join(tmp('nowhere'), 'secret-place', 'index.yaml');
  for (const lookup of [loadIndex({ flag: missing, env: {}, home }), loadIndex({ env: { [INDEX_ENV]: missing }, home })]) {
    assert.equal(lookup.kind, 'error');
    assert.match((lookup as { message: string }).message, /does not exist/);
    assert.ok(!(lookup as { message: string }).message.includes('secret-place'), 'where the index is kept is not repeated');
  }
  const secret = 'https://user:hunter2@example.invalid/private-thing.git';
  const invalid = writeIndex([{ id: 'beta', repo: secret }, { id: 'beta', repo: '/ok', surprise: true }]);
  const bad = loadIndex({ flag: invalid, env: {}, home }) as { kind: string; message: string };
  assert.equal(bad.kind, 'error');
  assert.match(bad.message, /named by --index is not valid: projects\.0\.repo: carries a password or a token/);
  for (const leak of ['hunter2', 'private-thing', 'example.invalid']) assert.ok(!bad.message.includes(leak), leak);
  writeFileSync(join(home, '.lodestar', 'index.yaml'), `projects:\n  - id: beta\n    repo: "${secret}\n`);
  const broken = loadIndex({ env: {}, home }) as { kind: string; message: string };
  assert.equal(broken.kind, 'error', 'the default file, present and broken, is an error too');
  assert.match(broken.message, /~\/\.lodestar\/index\.yaml (is not valid YAML|could not be read)/);
  assert.ok(!broken.message.includes('hunter2'));
});

// ---- Reading another project

test('the fetch: no shell, no tags, no submodules, depth 1, "--" before repo and ref, helpers off', () => {
  const args = fetchArgs({ repo: '/srv/git/beta.git', matrix: { ref: 'main', dir: 'matrix/opportunities' } });
  const at = args.indexOf('--');
  assert.deepEqual(args.slice(at), ['--', '/srv/git/beta.git', 'main']);
  const options = args.slice(0, at);
  for (const flag of ['fetch', '--no-tags', '--no-recurse-submodules', '--depth', 'protocol.ext.allow=never', 'protocol.fd.allow=never']) assert.ok(options.includes(flag), flag);
  assert.equal(options[options.indexOf('--depth') + 1], '1');
  assert.ok(FETCH_TIMEOUT_MS > 0 && FETCH_TIMEOUT_MS <= 120_000);
});

test('the reader refuses an unsafe repo, ref or dir at the call, whatever built the entry', () => {
  const marker = join(tmp('marker'), 'ran');
  const unsafe = [
    { repo: `ext::sh -c "touch ${marker}"` },
    { repo: `ext::touch ${marker}` },
    { repo: `--upload-pack=touch ${marker}` },
    { repo: '-oProxyCommand=x' },
    { repo: 'https://user:secret@example.invalid/a.git' },
    { repo: '/srv/x', ref: '--upload-pack=x' },
    { repo: '/srv/x', dir: '../..' },
  ];
  for (const u of unsafe) {
    // Built by hand, past the schema.
    const entry = { id: 'beta', repo: u.repo, matrix: { ref: u.ref ?? 'main', dir: u.dir ?? 'matrix/opportunities' } } as Project;
    assert.equal(gitReader(entry, ['OPP-0001']), null, JSON.stringify(u));
  }
  assert.equal(existsSync(marker), false, 'nothing ran');
});

test('resolve: done, open, invalid, unknown item, unknown project and unreachable, read from real repos', () => {
  const beta = project('beta', BETA_FILES);
  const gamma = project('gamma', { 'OPP-0001.yaml': yaml(item('OPP-0001', DONE)) }, 'plans/items');
  const alpha = project('alpha', { 'OPP-0001.yaml': yaml(item('OPP-0001')) });
  const gone = join(tmp('gone'), 'not-a-repo-anywhere');
  const index = writeIndex([
    { id: 'beta', repo: beta },
    { id: 'gamma', repo: gamma, matrix: { dir: 'plans/items' } },
    { id: 'delta', repo: gone },
    { id: 'epsilon', repo: beta, matrix: { ref: 'no-such-branch' } },
  ]);
  const deps = ['beta/OPP-0001', 'beta/OPP-0002', 'beta/OPP-0003', 'beta/OPP-0004', 'beta/OPP-0005', 'beta/OPP-0077', 'gamma/OPP-0001', 'delta/OPP-0001', 'epsilon/OPP-0001', 'zeta/OPP-0001'];
  const opps = [opp('OPP-0001', { depends_on: deps })];

  const refsBefore = git(alpha, ['for-each-ref']);
  const objectsBefore = git(alpha, ['count-objects', '-v']);
  const scratchBefore = readdirSync(tmpdir()).filter((d) => d.startsWith('lodestar-project-')).length;
  const calls: string[] = [];
  const r = resolveExternal(opps, { flag: index, env: {}, home: EMPTY_HOME, repo: alpha, reader: (p, ids) => (calls.push(p.id), gitReader(p, ids)) });

  assert.deepEqual(Object.fromEntries(r.statuses), {
    'beta/OPP-0001': 'done',
    'beta/OPP-0002': 'open',
    'beta/OPP-0003': 'invalid',
    'beta/OPP-0004': 'invalid',
    'beta/OPP-0005': 'invalid',
    'beta/OPP-0077': 'unknown-item',
    'gamma/OPP-0001': 'done',
    'delta/OPP-0001': 'unreachable',
    'epsilon/OPP-0001': 'unreachable',
    'zeta/OPP-0001': 'unknown-project',
  });
  assert.deepEqual(calls, ['beta', 'gamma', 'delta', 'epsilon'], 'one read per project that is referenced and listed');
  // Another project's objects never enter this repo, and the scratch repo is gone.
  assert.equal(git(alpha, ['for-each-ref']), refsBefore);
  assert.equal(git(alpha, ['count-objects', '-v']), objectsBefore);
  assert.equal(existsSync(join(alpha, '.git', 'FETCH_HEAD')), false);
  assert.equal(readdirSync(tmpdir()).filter((d) => d.startsWith('lodestar-project-')).length, scratchBefore);
  // Warnings name the project id and a status, never where it lives.
  assert.deepEqual(r.warnings.map((w) => w.split(' could')[0]), ['project delta', 'project epsilon']);
  for (const w of r.warnings) for (const leak of [beta, gone, 'not-a-repo-anywhere', 'no-such-branch']) assert.ok(!w.includes(leak), w);

  // A reader that throws is "unreachable" too, with nothing of its message passed on.
  const thrown = resolveExternal(opps, { flag: index, env: {}, home: EMPTY_HOME, reader: () => { throw new Error(`fatal: could not read ${beta}`); } });
  assert.equal(thrown.statuses.get('beta/OPP-0001'), 'unreachable');
  assert.ok(!thrown.warnings.join('\n').includes(beta));

  // No index, and a named index that is missing: both block, under different names.
  assert.deepEqual([...new Set(resolveExternal(opps, { env: {}, home: EMPTY_HOME }).statuses.values())], ['no-index']);
  const missing = resolveExternal(opps, { env: { [INDEX_ENV]: join(gone, 'index.yaml') }, home: EMPTY_HOME });
  assert.deepEqual([...new Set(missing.statuses.values())], ['bad-index']);
  assert.equal(missing.lookup?.kind, 'error');
});

test('a matrix with no cross-repo dependency never looks for the index and runs no git fetch', () => {
  const opps = [opp('OPP-0001'), opp('OPP-0002', { depends_on: ['OPP-0001'] })];
  let read = 0;
  // A named index that does not exist would be an error if anything looked.
  const r = resolveExternal(opps, { flag: '/no/such/index.yaml', env: { [INDEX_ENV]: '/no/such/index.yaml' }, home: '/no/such/home', repo: '/no/such/repo', reader: () => (read++, null) });
  assert.deepEqual(r, { statuses: new Map(), lookup: null, warnings: [] });
  assert.equal(read, 0);

  // The same through the CLI, with every git command it runs written down by a wrapper in front of the real git.
  const alpha = project('alpha', { 'OPP-0001.yaml': yaml(item('OPP-0001')), 'OPP-0002.yaml': yaml(item('OPP-0002', { depends_on: ['OPP-0001'] })) });
  const bin = tmp('bin');
  const log = join(bin, 'git.log');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> "${log}"\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const env = { PATH: `${bin}${delimiter}${process.env.PATH}`, [INDEX_ENV]: '/no/such/index.yaml' };
  const validate = lodestar(alpha, ['validate'], env);
  assert.equal(validate.status, 0, validate.stderr);
  assert.equal(validate.stderr, '');
  assert.equal(validate.stdout, 'ok: 2 opportunities valid\n');
  const ran = readFileSync(log, 'utf8');
  assert.match(ran, /rev-parse/, 'the wrapper saw the git calls');
  assert.doesNotMatch(ran, /fetch|init|cat-file/);

  // And with one cross-repo dependency in the matrix, the wrapper does see the fetch: the check above can fail.
  const beta = project('beta', BETA_FILES);
  writeFileSync(join(alpha, 'matrix', 'opportunities', 'OPP-0002.yaml'), yaml(item('OPP-0002', { depends_on: ['beta/OPP-0001'] })));
  assert.equal(lodestar(alpha, ['validate'], { ...env, [INDEX_ENV]: writeIndex([{ id: 'beta', repo: beta }]) }).status, 0);
  assert.match(readFileSync(log, 'utf8'), /fetch --quiet --no-tags --no-recurse-submodules --depth 1 -- /);
});

// ---- The commands

test('cli: validate reports an unknown project or item; rank shows why an item is blocked; a failed read prints no repo and no path', () => {
  const beta = project('beta', BETA_FILES);
  const alpha = project('alpha', { 'OPP-0001.yaml': yaml(item('OPP-0001', { depends_on: ['beta/OPP-0001'] })) });
  const file = join(alpha, 'matrix', 'opportunities', 'OPP-0001.yaml');
  const dependOn = (...deps: string[]) => writeFileSync(file, yaml(item('OPP-0001', { depends_on: deps })));
  const index = writeIndex([{ id: 'beta', repo: beta }]);
  const withIndex = { [INDEX_ENV]: index };
  const readyOf = (out: string) => out.split('\n').find((l) => l.startsWith('OPP-0001'))!.split(/\s{2,}/)[3];

  // Done in the other project: valid, and ready.
  let v = lodestar(alpha, ['validate'], withIndex);
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stderr, '');
  assert.equal(readyOf(lodestar(alpha, ['rank'], withIndex).stdout), 'yes');
  assert.equal(readyOf(lodestar(alpha, ['rank', '--index', index]).stdout), 'yes', '--index names the file too');

  // Open in the other project: valid, and blocked.
  dependOn('beta/OPP-0002');
  assert.equal(lodestar(alpha, ['validate'], withIndex).status, 0);
  assert.equal(readyOf(lodestar(alpha, ['rank'], withIndex).stdout), 'blocked:beta/OPP-0002 (not done)');

  // Unknown item and unknown project: validate fails and says which.
  dependOn('beta/OPP-0077', 'omega/OPP-0001');
  v = lodestar(alpha, ['validate'], withIndex);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /OPP-0001: depends_on unknown beta\/OPP-0077/);
  assert.match(v.stderr, /OPP-0001: depends_on omega\/OPP-0001, a project the index does not list/);
  assert.equal(readyOf(lodestar(alpha, ['rank'], withIndex).stdout), 'blocked:beta/OPP-0077 (unknown-item),omega/OPP-0001 (unknown-project)');

  // No index: a warning for each, the exit code unchanged, and the item blocked.
  dependOn('beta/OPP-0001');
  v = lodestar(alpha, ['validate']);
  assert.equal(v.status, 0);
  assert.match(v.stderr, /^warning: OPP-0001: depends_on beta\/OPP-0001 cannot be checked without a portfolio index/);
  assert.equal(readyOf(lodestar(alpha, ['rank']).stdout), 'blocked:beta/OPP-0001 (no-index)');

  // An index that is named and missing, or not valid: validate fails, and the item is blocked. No fallback to "no index".
  const nowhere = join(tmp('nowhere'), 'hidden-folder', 'index.yaml');
  for (const env of [{ [INDEX_ENV]: nowhere }, { [INDEX_ENV]: writeIndex([{ id: 'beta', repo: `ext::sh -c ${beta}` }]) }]) {
    v = lodestar(alpha, ['validate'], env);
    assert.equal(v.status, 1);
    assert.match(v.stderr, /the portfolio index named by LODESTAR_INDEX (does not exist|is not valid)/);
    const r = lodestar(alpha, ['rank'], env);
    assert.equal(readyOf(r.stdout), 'blocked:beta/OPP-0001 (bad-index)');
    for (const out of [v.stdout, v.stderr, r.stdout, r.stderr]) for (const leak of ['hidden-folder', beta]) assert.ok(!out.includes(leak), out);
  }
  v = lodestar(alpha, ['validate', '--index', nowhere]);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /named by --index does not exist/);

  // A project that cannot be read: validate warns and passes, the item is blocked, and nothing printed says where the project lives.
  const secret = join(tmp('private'), 'secret-venture-repo');
  const privateIndex = writeIndex([{ id: 'beta', repo: secret, path: join(secret, 'checkout-here') }]);
  v = lodestar(alpha, ['validate'], { [INDEX_ENV]: privateIndex });
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stderr, /warning: project beta could not be read \(unreachable\)/);
  assert.match(v.stderr, /warning: OPP-0001: depends_on beta\/OPP-0001 cannot be checked: that project could not be read/);
  const r = lodestar(alpha, ['rank'], { [INDEX_ENV]: privateIndex });
  assert.equal(readyOf(r.stdout), 'blocked:beta/OPP-0001 (unreachable)');
  for (const out of [v.stdout, v.stderr, r.stdout, r.stderr]) {
    for (const leak of [secret, 'secret-venture-repo', 'checkout-here', privateIndex]) assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
  }
});

test('an index inside the work tree that git does not ignore draws a warning', () => {
  const beta = project('beta', BETA_FILES);
  const alpha = project('alpha', { 'OPP-0001.yaml': yaml(item('OPP-0001', { depends_on: ['beta/OPP-0001'] })) });
  const inside = writeIndex([{ id: 'beta', repo: beta }], alpha);
  assert.equal(indexIsExposed(alpha, inside), true);
  assert.equal(indexIsExposed(alpha, writeIndex([{ id: 'beta', repo: beta }])), false, 'outside the repo');
  const v = lodestar(alpha, ['validate', '--index', inside]);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stderr, /warning: the portfolio index is inside this work tree and git does not ignore it/);
  assert.ok(!v.stderr.includes(inside));

  writeFileSync(join(alpha, '.gitignore'), 'index.yaml\n');
  assert.equal(indexIsExposed(alpha, inside), false, 'ignored');
  assert.equal(lodestar(alpha, ['validate', '--index', inside]).stderr, '');
});

test('cli: next, the select check and dispatch hold an item back until its cross-repo dependency is done', () => {
  const beta = project('beta', BETA_FILES);
  const { clones: [alpha] } = makeRemote(1);
  writeFileSync(join(alpha!, 'lodestar.yaml'), 'autonomy:\n  level: guided\ndispatch:\n  max_agents: 1\n');
  const dependOn = (dep: string) => writeFileSync(join(alpha!, 'matrix', 'opportunities', 'OPP-0001.yaml'), yaml(item('OPP-0001', { depends_on: [dep] })));
  const run = (index: string | undefined, ...args: string[]) =>
    lodestar(alpha!, args, { LODESTAR_AGENT: 'buddy-d', LODESTAR_ROLE: 'buddy', LODESTAR_DISPATCH_CMD: '', ...(index ? { [INDEX_ENV]: index } : {}) });
  const index = writeIndex([{ id: 'beta', repo: beta }]);
  const unreachable = writeIndex([{ id: 'beta', repo: join(tmp('private'), 'secret-venture-repo') }]);

  // Not done over there, not readable, or no index at all: never offered, never picked, never launched.
  dependOn('beta/OPP-0002');
  for (const [which, why] of [[index, 'not done'], [unreachable, 'unreachable'], [undefined, 'no-index']] as const) {
    const next = run(which, 'next', '--any');
    assert.match(next.stdout, /Nothing ready and unclaimed\./, why);
    const select = run(which, 'autonomy', 'check', 'select', '--opp', 'OPP-0001');
    assert.equal(select.status, 1, why);
    assert.ok(`${select.stdout}${select.stderr}`.includes(`OPP-0001 is blocked by beta/OPP-0002 (${why})`), `${why}: ${select.stdout}${select.stderr}`);
    const dispatch = run(which, 'dispatch');
    assert.doesNotMatch(dispatch.stdout, /would launch/, why);
    assert.match(dispatch.stdout, /Nothing ready and unclaimed to launch for\./, why);
    for (const out of [next, select, dispatch]) assert.ok(!`${out.stdout}${out.stderr}`.includes('secret-venture-repo'), why);
  }

  // Done over there: offered, pickable, launched (a dry run).
  dependOn('beta/OPP-0001');
  assert.match(run(index, 'next').stdout, /^OPP-0001 /m);
  const select = run(index, 'autonomy', 'check', 'select', '--opp', 'OPP-0001');
  assert.equal(select.status, 0, select.stdout + select.stderr);
  assert.match(run(index, 'dispatch').stdout, /would launch builder-[0-9a-f]{4} for OPP-0001/);
  assert.match(run(undefined, 'dispatch', '--index', index).stdout, /would launch builder-[0-9a-f]{4} for OPP-0001/);
});

/**
 * Text that is not from the bus, on a terminal (decision 0074, amended by OPP-0161): what GitHub
 * answers (a comment id, a branch name, a PR number, an issue number, an error body) and what an
 * uncaught error quotes. Every test runs the real command in a child process with GitHub stood in
 * for by a `fetch` stub (no live call), and asserts that nothing a terminal acts on reaches the
 * output, that hidden characters show as tokens (stdout) or escapes (stderr), and that no value
 * starts a line of its own.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/git.ts';
import { hello } from '../src/bus/agents.ts';
import { visible } from '../src/bus/render.ts';
import { oneLineText, REFUSALS } from '../src/autonomy/routes.ts';
import { OPP_YAML, makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');

/** Every byte a terminal acts on, or that changes how the text around it is shown (as in bus-text.test.ts), a line feed aside. */
const UNSAFE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u180b-\u180f\u3164\ufe00-\ufe0f\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}\ud800-\udfff]/u;

/** Erase line, a window title ended by BEL, a C1 CSI, a bidi override, a bidi mark and a tag character, then a line break and a forged line. */
const H = '\x1b[2K\x1b]0;t\x07\u009b2K\u202e\u061c\u{E0001}\nFORGED';
/** The same as `visible` and `fieldText` show it. */
const H_TOKENS = '␛[2K␛]0;t␇<U+009B>2K<U+202E><U+061C><U+E0001>␊FORGED';
/** The same as `safeLine` shows it on an error or warning line. */
const H_ESCAPED = '\\u001b[2K\\u001b]0;t\\u0007\\u009b2K\\u202e\\u061c\\u{e0001}\\nFORGED';
/** What `fieldText(value, max)` prints for a value longer than `max`: the first `max - 1` shown characters and `…`. */
const cutAt = (value: string, max: number) => [...visible(value)].slice(0, max - 1).join('') + '…';

/**
 * One answer of the stand-in GitHub: the first route whose `match` is in the URL (and whose `method`
 * is the request's, when given) answers. `reject` makes `fetch` itself fail with that value, which is
 * not an Error. A request that no route matches fails, so nothing reaches the network.
 */
interface Route {
  match: string;
  method?: string;
  status?: number;
  json?: unknown;
  text?: string;
  reject?: string;
}

const STUB = `globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? 'GET';
  const route = JSON.parse(process.env.TEST_ROUTES).find((r) => String(url).includes(r.match) && (!r.method || r.method === method));
  if (!route) throw new Error('unexpected request in a test: ' + method + ' ' + url);
  if (route.reject !== undefined) throw route.reject;
  const status = route.status ?? 200;
  return new Response(status === 204 ? null : (route.text ?? JSON.stringify(route.json)), { status });
};`;

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** The CLI in `cwd` as builder-b, with `routes` standing in for GitHub. */
const run = (cwd: string, args: string[], routes: Route[] = [], env: Record<string, string> = {}): Ran =>
  spawnSync(process.execPath, ['--import', tsx, '--import', `data:text/javascript,${encodeURIComponent(STUB)}`, cli, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      LODESTAR_AGENT: 'builder-b',
      LODESTAR_ROLE: 'builder',
      GITHUB_TOKEN: 't',
      GITHUB_REPOSITORY: 'acme/app',
      LODESTAR_INDEX: '',
      LODESTAR_DEBUG: '',
      HOME: EMPTY_HOME,
      TEST_ROUTES: JSON.stringify(routes),
      ...env,
    },
  });
const EMPTY_HOME = mkdtempSync(join(tmpdir(), 'lodestar-foreign-home-'));

/** Nothing a terminal acts on in either stream. */
function assertNoHidden(r: Ran, what: string): void {
  assert.ok(!UNSAFE.test(r.stdout), `${what}: stdout ${JSON.stringify(r.stdout)}`);
  assert.ok(!UNSAFE.test(r.stderr), `${what}: stderr ${JSON.stringify(r.stderr)}`);
}

/** Nothing a terminal acts on in either stream, and no line that the hostile value started. */
function assertSafe(r: Ran, what: string): void {
  assertNoHidden(r, what);
  for (const line of `${r.stdout}\n${r.stderr}`.split('\n')) assert.ok(!line.startsWith('FORGED'), `${what}: a value started a line: ${JSON.stringify(line)}`);
}

const ident = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

/** A remote with two clones; the second is registered as builder-b, who runs the commands. `mainFiles` are committed to main first. */
function repoFor(mainFiles: Record<string, string> = {}): string {
  const {
    clones: [a, b],
  } = makeRemote(2);
  if (Object.keys(mainFiles).length) {
    for (const [file, text] of Object.entries(mainFiles)) writeFileSync(join(a!, file), text);
    git(a!, ['add', '.']);
    git(a!, ['commit', '--quiet', '-m', 'settings'], { env: ident });
    git(a!, ['push', '--quiet', 'origin', 'HEAD:main']);
  }
  hello(b!, 'builder', 'builder-b');
  return b!;
}

// ── steer pull ──────────────────────────────────────────────────────────────────────────────────

const STEER_YAML = 'humans:\n  github: [octocat]\n  verified: true\n  decisions_issue: 7\n';
/** A comment id as GitHub could answer it: a string, where a number is expected. */
const HOSTILE_ID = `77${H}${'9'.repeat(40)}`;
const comment = (id: unknown, login: string, minute: number, body = 'pickup: pause') => {
  const at = `2026-12-01T10:${String(minute).padStart(2, '0')}:00Z`;
  return { id, user: { login }, body, created_at: at, updated_at: at };
};
const steerRoutes = (tokenLogin: string, comments: unknown[]): Route[] => [
  { match: '/user', json: { login: tokenLogin } },
  { match: '/repos/acme/app/issues/7/comments', json: comments },
];

test('steer pull: a comment id from GitHub is one bounded field with tokens, and a numeric id prints as it did', () => {
  const b = repoFor({ 'lodestar.yaml': STEER_YAML });
  // The token acts as a listed login, so no answer is planned: the row holds the id and fixed words only.
  const r = run(b, ['steer', 'pull', '--dry-run'], steerRoutes('octocat', [comment(123, 'octocat', 1), comment(HOSTILE_ID, 'octocat', 2)]));
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'steer pull, shared');
  assert.equal(
    r.stdout,
    ['would record 2 comment(s) from issue #7 (shared credentials: no answers are posted)', '  comment 123: carried pickup: pause', `  comment ${cutAt(HOSTILE_ID, 20)}: carried pickup: pause`, ''].join('\n'),
  );
  assert.equal(cutAt(HOSTILE_ID, 20), '77␛[2K␛]0;t␇<U+009B…', 'cut at 20 shown characters');
});

test('steer pull: an answer that repeats a hostile comment id stays on its row, with tokens, for a listed login and for one that is not listed', () => {
  const b = repoFor({ 'lodestar.yaml': STEER_YAML });
  const r = run(b, ['steer', 'pull', '--dry-run'], steerRoutes('robot', [comment(123, 'octocat', 1), comment(HOSTILE_ID, 'octocat', 2), comment(HOSTILE_ID, 'stranger', 3)]));
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'steer pull, answers');
  const lines = r.stdout.trimEnd().split('\n');
  assert.equal(lines[0], 'would record 3 comment(s) from issue #7');
  assert.equal(lines.length, 4, `one row per receipt: ${r.stdout}`);
  assert.equal(lines.filter((l) => l.startsWith('  comment ')).length, 3);
  // A numeric id: byte for byte what it was.
  assert.equal(lines[1], '  comment 123: lodestar: carried pickup: pause (comment 123); the next log confirms it [answer pending]');
  // A listed login's answer went through `oneLineText`, which lets a tag character through: shown as a token.
  const listed = oneLineText(`lodestar: carried pickup: pause (comment ${HOSTILE_ID}); the next log confirms it`, 400);
  assert.ok(listed.includes('\u{E0001}'), 'the answer still holds a hidden character when it reaches the printer');
  assert.equal(lines[2], `  comment ${cutAt(HOSTILE_ID, 20)}: ${visible(listed)} [answer pending]`);
  // A login that is not listed: the answer repeats the id as GitHub gave it, line feed included.
  assert.equal(lines[3], `  comment ${cutAt(HOSTILE_ID, 20)}: lodestar: ${REFUSALS.notListed}; nothing changed (comment 77${H_TOKENS}${'9'.repeat(40)}) [answer pending]`);
});

// ── branches prune ──────────────────────────────────────────────────────────────────────────────

const SHA = 'a'.repeat(40);
const branch = (name: string, over: Record<string, unknown> = {}) => ({ name, commit: { sha: SHA }, protected: false, ...over });
const pull = (number: unknown, ref: string, over: Record<string, unknown> = {}) => ({ number, state: 'closed', merged_at: '2026-12-01T10:00:00Z', head: { ref, sha: SHA, repo: { full_name: 'acme/app' } }, ...over });
const pruneRoutes = (branches: unknown[], pulls: unknown[], more: Route[] = []): Route[] => [
  ...more,
  { match: '/repos/acme/app/branches?', json: branches },
  { match: '/repos/acme/app/pulls?', json: pulls },
  { match: '/repos/acme/app', json: { default_branch: 'main' } },
];
const LONG_BRANCH = `KB${H}${'b'.repeat(200)}`;
const LONG_NUMBER = `41${H}${'1'.repeat(40)}`;

test('branches prune: a keep line shows the branch, the PR number and the reason safely, each on its own', () => {
  const b = repoFor();
  const r = run(
    b,
    ['branches', 'prune', '--dry-run'],
    pruneRoutes(
      [branch(LONG_BRANCH, { protected: true }), branch('k-number', { protected: true }), branch('k-open'), branch('k-moved', { commit: { sha: 'b'.repeat(40) } })],
      [pull(11, LONG_BRANCH), pull(LONG_NUMBER, 'k-number'), pull(12, 'k-open'), pull(`OPEN${H}`, 'k-open', { state: 'open', merged_at: null }), pull(`MOVED${H}`, 'k-moved')],
    ),
  );
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'branches prune, keep');
  const lines = r.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 5, r.stdout);
  // The branch name alone is hostile: cut at 120.
  assert.ok(lines.includes(`keep    ${cutAt(LONG_BRANCH, 120)} (PR #11 merged, but it is protected)`), r.stdout);
  // The PR number alone is hostile: cut at 20.
  assert.ok(lines.includes(`keep    k-number (PR #${cutAt(LONG_NUMBER, 20)} merged, but it is protected)`), r.stdout);
  // The reason alone is hostile: it names the open PR, whose number GitHub answered.
  assert.ok(lines.includes(`keep    k-open (PR #12 merged, but PR #OPEN${H_TOKENS} is open)`), r.stdout);
  // "moved since PR #N": the number is on the line as a field and inside the reason.
  assert.ok(lines.includes(`keep    k-moved (PR #${cutAt(`MOVED${H}`, 20)} merged, but it has moved since PR #MOVED${H_TOKENS} merged)`), r.stdout);
  assert.equal(lines.at(-1), 'No merged branches to delete.');
});

test('branches prune: a would-delete line shows the branch and the PR number as bounded fields with tokens', () => {
  const b = repoFor();
  const r = run(b, ['branches', 'prune', '--dry-run'], pruneRoutes([branch(LONG_BRANCH), branch('d-number'), branch('d-plain')], [pull(21, LONG_BRANCH), pull(LONG_NUMBER, 'd-number'), pull(22, 'd-plain')]));
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'branches prune, would delete');
  assert.equal(
    r.stdout,
    [`would delete  d-number (PR #${cutAt(LONG_NUMBER, 20)} merged)`, 'would delete  d-plain (PR #22 merged)', `would delete  ${cutAt(LONG_BRANCH, 120)} (PR #21 merged)`, 'dry run: 3 branch(es) not deleted', ''].join('\n'),
  );
});

test('branches prune: a failed line (stderr) is one line with escapes, whatever the branch is called and GitHub answered', () => {
  const b = repoFor();
  const name = `FB${H}`;
  const path = `/repos/acme/app/git/refs/heads/${name.split('/').map(encodeURIComponent).join('/')}`;
  const r = run(
    b,
    ['branches', 'prune'],
    pruneRoutes(
      [branch(name), branch('d-plain')],
      [pull(31, name), pull(32, 'd-plain')],
      [
        { match: '/git/refs/heads/d-plain', method: 'DELETE', status: 204 },
        { match: '/git/refs/heads/', method: 'DELETE', status: 500, text: `BODY\x1b[2K\u009b\u202e\u{E0001}\r\nFORGED` },
      ],
    ),
  );
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assertSafe(r, 'branches prune, failed');
  assert.equal(r.stdout, 'deleted  d-plain (PR #32 merged)\n');
  // The error is the first line of what `api()` threw, which holds GitHub's response body.
  assert.equal(r.stderr, `failed  FB${H_ESCAPED}: GitHub DELETE ${path}: 500 BODY\\u001b[2K\\u009b\\u202e\\u{e0001}\\r\n`);
});

// ── issues sync ─────────────────────────────────────────────────────────────────────────────────

const issue = (number: unknown, key: string) => ({ number, title: 'an old title', body: `<!-- lodestar:${key} -->\n`, state: 'open', labels: [] });

test('issues sync: an update line shows the issue number GitHub answered as a bounded field with tokens', () => {
  const b = repoFor();
  const r = run(b, ['issues', 'sync', '--dry-run'], [{ match: '/repos/acme/app/issues?', json: [issue(LONG_NUMBER, 'OPP-0001')] }]);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'issues sync, update');
  assert.equal(r.stdout, `update  #${cutAt(LONG_NUMBER, 20)} OPP-0001: Example opportunity\ndry run: 1 change(s) not applied\n`);
});

test('issues sync: a close line shows the issue number the same way, and a plain number prints as it did', () => {
  const b = repoFor();
  // Two items that are not mirrored (candidates): their open issues are closed.
  for (const id of ['OPP-0002', 'OPP-0003']) writeFileSync(join(b, 'matrix', 'opportunities', `${id}.yaml`), OPP_YAML.replace('id: OPP-0001', `id: ${id}`).replace('status: selected', 'status: candidate'));
  const r = run(b, ['issues', 'sync', '--dry-run'], [{ match: '/repos/acme/app/issues?', json: [issue(LONG_NUMBER, 'OPP-0002'), issue(45, 'OPP-0003')] }]);
  assert.equal(r.status, 0, r.stderr);
  assertSafe(r, 'issues sync, close');
  assert.equal(r.stdout, ['create  OPP-0001: Example opportunity', `close   #${cutAt(LONG_NUMBER, 20)} OPP-0002`, 'close   #45 OPP-0003', 'dry run: 3 change(s) not applied', ''].join('\n'));
});

// ── an uncaught error ───────────────────────────────────────────────────────────────────────────

const LIST = '/repos/acme/app/issues?state=all&per_page=100&page=1';

test('an uncaught error: one `error:` line with escapes, no stack, exit 1', () => {
  const b = repoFor();
  const r = run(b, ['issues', 'sync'], [{ match: '/repos/acme/app/issues?', status: 500, text: `BODY${H}` }]);
  assert.equal(r.status, 1);
  assertSafe(r, 'uncaught error');
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `error: GitHub GET ${LIST}: 500 BODY${H_ESCAPED}\n`);
  assert.ok(!r.stderr.includes('    at '), 'no stack');
});

test('an uncaught error: the message is cut at 1000 characters, and said so', () => {
  const b = repoFor();
  const r = run(b, ['issues', 'sync'], [{ match: '/repos/acme/app/issues?', status: 500, text: 'y'.repeat(3000) }]);
  assert.equal(r.status, 1);
  const head = `GitHub GET ${LIST}: 500 `;
  assert.equal(r.stderr, `error: ${head}${'y'.repeat(1000 - head.length)} ... (cut, ${head.length + 3000} characters)\n`);
});

test('an uncaught error: a thrown value that is not an Error prints the same one line', () => {
  const b = repoFor();
  for (const debug of ['', '1']) {
    const r = run(b, ['issues', 'sync'], [{ match: '/repos/acme/app/issues?', reject: `REJECTED${H}` }], { LODESTAR_DEBUG: debug });
    assert.equal(r.status, 1, `LODESTAR_DEBUG=${debug}`);
    assertSafe(r, 'a thrown string');
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `error: REJECTED${H_ESCAPED}\n`, `LODESTAR_DEBUG=${debug}: one line, and no stack line for a value that has none`);
  }
});

test('an uncaught error: LODESTAR_DEBUG=1, and only that value, adds the stack, every line through safeLine', () => {
  const b = repoFor();
  const routes: Route[] = [{ match: '/repos/acme/app/issues?', status: 500, text: `BODY${H}${'y'.repeat(3000)}` }];
  const r = run(b, ['issues', 'sync'], routes, { LODESTAR_DEBUG: '1' });
  assert.equal(r.status, 1);
  // Bytes stay escaped under the switch. A line break inside the message does start a line there: the stack is Node's.
  assertNoHidden(r, 'debug');
  const lines = r.stderr.trimEnd().split('\n');
  assert.match(lines[0]!, /^error: GitHub GET .* \.\.\. \(cut, 3\d{3} characters\)$/);
  assert.ok(lines[0]!.includes(`500 BODY${H_ESCAPED}`), 'the error line is the same one line');
  assert.ok(lines.filter((l) => l.startsWith('    at ')).length >= 2, r.stderr);
  // A stack line is cut at 4000, not 1000: the message is whole there.
  assert.equal(lines[1], `Error: GitHub GET ${LIST}: 500 BODY\\u001b[2K\\u001b]0;t\\u0007\\u009b2K\\u202e\\u061c\\u{e0001}`);
  assert.equal(lines[2], `FORGED${'y'.repeat(3000)}`);
  for (const other of ['true', '0', 'yes']) {
    const off = run(b, ['issues', 'sync'], routes, { LODESTAR_DEBUG: other });
    assert.equal(off.status, 1);
    assert.equal(off.stderr.trimEnd().split('\n').length, 1, `LODESTAR_DEBUG=${other} prints no stack: ${off.stderr.slice(0, 200)}`);
    assertSafe(off, `LODESTAR_DEBUG=${other}`);
  }
});

test('a mistyped flag: one stderr line and exit 1 on an ordinary command; `similar` still exits 2', () => {
  const b = repoFor();
  const r = run(b, ['rank', '--bogus']);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^error: Unknown option '--bogus'[^\n]*\n$/);
  const s = run(b, ['similar', '--bogus']);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /^error: Unknown option '--bogus'[^\n]*\n$/);
});

// ── the cross-repo dependency warning ───────────────────────────────────────────────────────────

test('rank: the cross-repo dependency warning carries nothing from the index file, in its three forms', () => {
  const b = repoFor();
  writeFileSync(join(b, 'matrix', 'opportunities', 'OPP-0001.yaml'), OPP_YAML.replace('agent_mode: autonomous', 'agent_mode: autonomous\ndepends_on: [beta/OPP-0001]'));
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-foreign-index-'));
  const index = (name: string, text: string) => {
    const file = join(dir, name);
    writeFileSync(file, text);
    return file;
  };
  const warningsOf = (file: string) => {
    const r = run(b, ['rank'], [], { LODESTAR_INDEX: file });
    assert.equal(r.status, 0, r.stderr);
    assertSafe(r, 'rank');
    for (const leak of ['FORGED', 'HOSTILE', dir]) assert.ok(!r.stderr.includes(leak) && !r.stdout.includes(leak), `leaked ${leak}: ${r.stderr}`);
    return r.stderr;
  };
  // Not valid YAML: the parser's message quotes the file, the warning says only where.
  assert.equal(warningsOf(index('broken.yaml', `projects:\n  - id: [HOSTILE${H}\n`)), 'warning: the portfolio index named by LODESTAR_INDEX is not valid YAML (line 2)\n');
  // Valid YAML that fails the schema, with hostile keys and values: paths and fixed reasons only.
  const schema = warningsOf(index('schema.yaml', JSON.stringify({ projects: [{ id: `HOSTILE${H}`, repo: `HOSTILE${H}`, [`HOSTILE${H}`]: `HOSTILE${H}` }], [`HOSTILE${H}`]: `HOSTILE${H}` })));
  assert.equal(
    schema,
    'warning: the portfolio index named by LODESTAR_INDEX is not valid: projects.0.id: must be a short lowercase id (letters, digits, dashes); projects.0.repo: has whitespace or control characters; projects.0: has a key the index does not know; (root): has a key the index does not know\n',
  );
  // A listed project that cannot be read: its id (checked on read) and fixed words.
  assert.equal(
    warningsOf(index('unreachable.yaml', JSON.stringify({ projects: [{ id: 'beta', repo: join(dir, 'HOSTILE-no-such-repo') }] }))),
    'warning: project beta could not be read (unreachable): items that depend on it stay blocked\n',
  );
});

test('an uncaught error: under LODESTAR_DEBUG=1 a stack line is cut at 4000 characters, and said so', () => {
  const b = repoFor();
  const r = run(b, ['issues', 'sync'], [{ match: '/repos/acme/app/issues?', status: 500, text: `HEAD\n${'y'.repeat(6000)}` }], { LODESTAR_DEBUG: '1' });
  assert.equal(r.status, 1);
  const lines = r.stderr.trimEnd().split('\n');
  assert.equal(lines[1], `Error: GitHub GET ${LIST}: 500 HEAD`);
  assert.equal(lines[2], `${'y'.repeat(4000)} ... (cut, 6000 characters)`);
  assert.ok(lines[3]!.startsWith('    at '), lines[3]);
});

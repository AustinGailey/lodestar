import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asMainConfig, clearProvenanceCache, configProvenance, mainSnapshot, policyFromMain, trustedPolicy, verifiedMaybeOn, SIGNATURE_QUERY, type MainSnapshot } from '../src/autonomy/provenance.ts';
import { effectiveVerified, type Access, type Fetcher, type Graphql } from '../src/autonomy/verified.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

const SHA = '1111111111111111111111111111111111111111';
const OTHER = '2222222222222222222222222222222222222222';
const HEAD = 'abcdef1234567890abcdef1234567890abcdef12';
const LOGINS = new Set(['octocat']);
const ON = 'humans:\n  github: [octocat]\n  verified: true\n';
const b64 = (s: string) => ({ encoding: 'base64', content: Buffer.from(s).toString('base64') });
const at = new Date(Date.now() - 3600_000).toISOString();

function fixtures(routes: Record<string, unknown>, calls: string[] = []): Fetcher {
  return async (path) => {
    calls.push(path);
    const key = path.replace(/[?&]per_page=100&page=\d+$/, '');
    if (!(key in routes)) throw new Error(`GitHub GET ${key}: 404 Not Found`);
    const v = routes[key];
    if (v instanceof Error) throw v;
    return v;
  };
}
const noDeletions: Graphql = async () => ({ data: { repository: { issueOrPullRequest: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
/** GraphQL answering the signature query with `sig` (or failing), and deletions with none. */
const gql = (sig: unknown | Error): Graphql => async (query, vars) => {
  if (query !== SIGNATURE_QUERY) return noDeletions(query, vars);
  if (sig instanceof Error) throw sig;
  return { data: { repository: { object: { signature: sig } } } };
};
const newest = { [`/repos/o/r/commits?path=lodestar.yaml&sha=main&per_page=1`]: [{ sha: SHA }] };
const prRoutes = (extra: Record<string, unknown> = {}) => ({
  ...newest,
  [`/repos/o/r/commits/${SHA}/pulls`]: [{ number: 12, merged_at: at, merge_commit_sha: SHA, head: { sha: HEAD } }],
  '/repos/o/r/pulls/12/reviews': [],
  '/repos/o/r/issues/12/comments': [],
  '/repos/o/r/issues/12/events': [],
  [`/repos/o/r/compare/main...${HEAD}`]: { merge_base_commit: { sha: 'base1' } },
  '/repos/o/r/contents/lodestar.yaml?ref=base1': b64(ON),
  [`/repos/o/r/contents/lodestar.yaml?ref=${HEAD}`]: b64(ON),
  ...extra,
});
const ok = (routes: Record<string, unknown>, graphql: Graphql = gql(null), calls?: string[]): Access => ({ state: 'ok', fetch: fixtures(routes, calls), graphql, slug: 'o/r', logins: LOGINS });
const approvedLine = { '/repos/o/r/issues/12/comments': [{ id: 1, user: { login: 'octocat' }, body: `merge #12 ${HEAD.slice(0, 8)}: Approved`, created_at: at, updated_at: at }] };

test('route A: a valid signature by a listed login, not made by GitHub, proves it', async () => {
  const signed = { isValid: true, wasSignedByGitHub: false, signer: { login: 'OctoCat' } };
  const calls: string[] = [];
  const got = await configProvenance(ok(newest, gql(signed), calls), SHA);
  assert.equal(got.ok, true, got.reason);
  assert.match(got.reason, /signed by the listed login octocat/);
  assert.ok(!calls.some((c) => c.includes('/pulls')), 'route B is not read once route A proves it');
  for (const sig of [
    { ...signed, isValid: false },
    { ...signed, wasSignedByGitHub: true },
    { ...signed, signer: { login: 'mallory' } },
    { ...signed, signer: null },
    null,
  ]) {
    const r = await configProvenance(ok({ ...newest, [`/repos/o/r/commits/${SHA}/pulls`]: [] }, gql(sig)), SHA);
    assert.equal(r.ok, false, JSON.stringify(sig));
    assert.match(r.reason, /neither signed by a listed login nor the merge commit/);
    assert.doesNotMatch(r.reason, /mallory/, 'no GitHub text echoed');
  }
});

test('route B: a squash-merged PR a listed login approved proves it; GraphQL failing falls through to it', async () => {
  const signedByGitHub = gql({ isValid: true, wasSignedByGitHub: true, signer: { login: 'web-flow' } });
  assert.equal((await configProvenance(ok(prRoutes(approvedLine), signedByGitHub), SHA)).ok, true);
  const review = { '/repos/o/r/pulls/12/reviews': [{ id: 3, user: { login: 'octocat' }, state: 'APPROVED', commit_id: HEAD, submitted_at: at }] };
  const r = await configProvenance(ok(prRoutes(review), gql(new Error('GraphQL blocked'))), SHA);
  assert.equal(r.ok, true, r.reason);
  assert.match(r.reason, /PR #12, which a listed login approved/);

  const wait = async (routes: Record<string, unknown>, re: RegExp) => {
    const got = await configProvenance(ok(routes), SHA);
    assert.equal(got.ok, false);
    assert.match(got.reason, re);
    assert.match(got.reason, /every check waits/);
  };
  await wait(prRoutes(), /no listed login approved PR #12/);
  await wait(prRoutes({ '/repos/o/r/issues/12/comments': [{ id: 1, user: { login: 'octocat' }, body: `merge #12 ${HEAD.slice(0, 8)}: Approved`, created_at: at, updated_at: new Date().toISOString() }] }), /no listed login approved/);
  await wait(prRoutes({ '/repos/o/r/pulls/12/reviews': [{ id: 3, user: { login: 'mallory' }, state: 'APPROVED', commit_id: HEAD, submitted_at: at }] }), /no listed login approved/);
  await wait(prRoutes({ '/repos/o/r/pulls/12/reviews': [{ id: 3, user: { login: 'octocat' }, state: 'CHANGES_REQUESTED', commit_id: HEAD, submitted_at: at }] }), /a listed login objected to PR #12/);
  await wait(prRoutes({ [`/repos/o/r/commits/${SHA}/pulls`]: [] }), /neither signed .* nor the merge commit of a merged PR .*squash-merge, or sign the commit/);
  await wait(prRoutes({ [`/repos/o/r/commits/${SHA}/pulls`]: [{ number: 12, merged_at: null, merge_commit_sha: SHA, head: { sha: HEAD } }] }), /neither signed/);
  await wait(prRoutes({ [`/repos/o/r/commits/${SHA}/pulls`]: [{ number: 12, merged_at: at, merge_commit_sha: OTHER, head: { sha: HEAD } }] }), /non-squash merge/);
  await wait(prRoutes({ [`/repos/o/r/commits/${SHA}/pulls`]: new Error('GitHub GET: 500') }), /could not list the PRs/);
  await wait(prRoutes({ '/repos/o/r/pulls/12/reviews': new Error('GitHub GET: 500') }), /could not be read for PR #12/);
});

test('stale, shared, missing and unreadable all fail closed; author fields are never read', async () => {
  const stale = await configProvenance(ok({ [`/repos/o/r/commits?path=lodestar.yaml&sha=main&per_page=1`]: [{ sha: OTHER }] }), SHA);
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /222222222222\) is not the one this checkout's main has \(111111111111\).*stale/);
  const down = await configProvenance(ok({}), SHA);
  assert.match(down.reason, /could not say which commit last changed/);
  const shared: Access = { state: 'shared', fetch: fixtures(prRoutes(approvedLine)), graphql: noDeletions, slug: 'o/r', logins: LOGINS, reason: 'agents use the GitHub account octocat' };
  const s = await configProvenance(shared, SHA);
  assert.equal(s.ok, false);
  assert.match(s.reason, /^agents use the GitHub account octocat; so lodestar\.yaml on main is not proven/);
  const m = await configProvenance({ state: 'missing', reason: 'no GITHUB_TOKEN is set' }, SHA);
  assert.match(m.reason, /^no GITHUB_TOKEN is set; so/);
  // An author or committer that is a listed login proves nothing.
  const authored = prRoutes({
    [`/repos/o/r/commits?path=lodestar.yaml&sha=main&per_page=1`]: [{ sha: SHA, author: { login: 'octocat' }, commit: { author: { name: 'octocat' }, committer: { name: 'octocat' } } }],
    [`/repos/o/r/commits/${SHA}/pulls`]: [],
  });
  assert.equal((await configProvenance(ok(authored), SHA)).ok, false);
});

test('trustedPolicy: one main commit for the policy text and its proof, cached by that commit', async () => {
  clearProvenanceCache();
  const snap: MainSnapshot = { mainSha: OTHER, text: `autonomy: { level: full }\n${ON}`, pathSha: SHA };
  let opened = 0;
  const calls: string[] = [];
  const open = async () => {
    opened++;
    return ok(prRoutes(approvedLine), gql(null), calls);
  };
  const t = await trustedPolicy(snap, open);
  assert.equal(t.ok, true);
  assert.equal(t.ok && t.policy.level, 'full');
  assert.equal(t.ok && t.policy.source, 'main');
  const n = calls.length;
  await trustedPolicy(snap, open);
  assert.equal(calls.length, n, 'the proof is cached by the commit');
  assert.equal(opened, 2);
  const unknown = await trustedPolicy({ error: 'no refs/remotes/origin/main' }, open);
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /can't be read \(no refs\/remotes\/origin\/main\).*waits/);
  const none = await trustedPolicy({ mainSha: OTHER, text: null, pathSha: null }, open);
  assert.match(none.reason, /main has no lodestar\.yaml/);
  const bad = await trustedPolicy({ mainSha: OTHER, text: 'autonomy: { level: warp }\n', pathSha: SHA }, open);
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /lodestar\.yaml on main: autonomy is invalid/);
  assert.equal(policyFromMain(null).source, 'default');
  clearProvenanceCache();
});

test('verifiedMaybeOn: off in the checkout and in main as last fetched is off; anything unreadable is on', () => {
  const off = () => null;
  assert.equal(verifiedMaybeOn(off, { error: 'never fetched' }), false);
  assert.equal(verifiedMaybeOn(off, { mainSha: SHA, text: null, pathSha: null }), false);
  assert.equal(verifiedMaybeOn(off, { mainSha: SHA, text: ON.replace('true', 'false'), pathSha: SHA }), false);
  assert.equal(verifiedMaybeOn(off, { mainSha: SHA, text: ON, pathSha: SHA }), true, 'on at main: a branch turning it off does not');
  assert.equal(verifiedMaybeOn(() => ({ logins: LOGINS }), { error: 'x' }), true);
  assert.equal(verifiedMaybeOn(() => {
    throw new Error('bad');
  }, { error: 'x' }), true);
  assert.equal(verifiedMaybeOn(off, { mainSha: SHA, text: 'humans: [\n', pathSha: SHA }), true);
});

test('a branch whose lodestar.yaml changes the level or turns verified mode off changes no check; off makes no fetch and no call', () => {
  const ident = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const { clones: [a] } = makeRemote(1);
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-prov-'));
  const log = join(dir, 'fetched');
  const stub = join(dir, 'nofetch.mjs');
  writeFileSync(stub, `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async (u) => { appendFileSync(${JSON.stringify(log)}, String(u) + '\\n'); throw new Error('no network in this test'); };\n`);
  const env = { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder', GITHUB_TOKEN: '' };
  const run = (args: string[], extra: Record<string, string> = {}) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ['--import', tsx, '--import', stub, cli, ...args], { cwd: a!, env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      const err = e as { status: number; stdout?: string; stderr?: string };
      return { code: err.status, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
    }
  };
  try {
    // Off everywhere: the checkout's level decides, as before, and main is never fetched (git's
    // trace records every git command the CLI runs; the bus's own fetch is not main's).
    writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy: { level: manual }\n');
    const trace = join(dir, 'git-trace');
    const offWork = run(['autonomy', 'check', 'work'], { GIT_TRACE: trace });
    assert.match(offWork.out, /^WAIT \(work: human, level manual\): automation level manual: a human assigns work here/);
    const offRelease = run(['autonomy', 'check', 'release'], { GIT_TRACE: trace });
    assert.match(offRelease.out, /^WAIT \(release: human, level manual\)/);
    assert.ok(existsSync(trace), 'the trace ran');
    assert.doesNotMatch(readFileSync(trace, 'utf8'), /refs\/heads\/main:refs\/remotes/, 'verified mode off: no fetch of main');
    assert.equal(existsSync(log), false, 'verified mode off: no GitHub call');

    // Main turns verified mode on, at level manual.
    writeFileSync(join(a!, 'lodestar.yaml'), `autonomy: { level: manual }\n${ON}`);
    git(a!, ['add', 'lodestar.yaml']);
    git(a!, [...ident, 'commit', '--quiet', '-m', 'verified on']);
    git(a!, ['push', '--quiet', 'origin', 'HEAD:main']);
    git(a!, ['fetch', '--quiet', 'origin']);
    // A branch sets level full and verified: false for itself.
    git(a!, ['checkout', '--quiet', '-b', 'opp/OPP-0001-x']);
    const snap = mainSnapshot(a!);
    assert.ok(!('error' in snap) && snap.pathSha && /^[0-9a-f]{40}$/.test(snap.pathSha));
    for (const yaml of ['autonomy: { level: full }\n' + ON, 'autonomy: { level: full }\n' + ON.replace('true', 'false'), '']) {
      writeFileSync(join(a!, 'lodestar.yaml'), yaml);
      assert.deepEqual(effectiveVerified(() => null, asMainConfig(snap)), { logins: LOGINS });
      for (const check of ['work', 'select', 'release']) {
        const got = run(['autonomy', 'check', check]);
        assert.equal(got.code, 1, `${check} with ${JSON.stringify(yaml)}`);
        assert.match(got.out, new RegExp(`^WAIT \\(${check}\\): no GITHUB_TOKEN is set.*not proven.*every check waits`), got.out);
      }
      const next = run(['next']);
      assert.match(next.out, /^WAIT: no GITHUB_TOKEN is set.*not proven/);
      const show = run(['autonomy']);
      assert.match(show.out, /automation level: manual \(from lodestar\.yaml on main\)|provenance: NOT proven/);
      assert.match(show.out, /provenance: NOT proven, every check waits: no GITHUB_TOKEN/);
    }
    assert.equal(existsSync(log), false, 'no token: nothing to call GitHub with');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

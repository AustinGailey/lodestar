import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchBus } from '../src/bus/bus.ts';
import { hello, humansOf, type Agent } from '../src/bus/agents.ts';
import { post, type Message } from '../src/bus/messages.ts';
import { mergeVerdict, planVerdict, publishVerdict, releaseVerdict, resolve, workVerdict, type Policy } from '../src/autonomy/policy.ts';
import { loadPublishConfig } from '../src/publish/config.ts';
import {
  decidingHumans,
  deciderOf,
  guardedKeysChanged,
  mergeEvidence,
  mergeHumans,
  mergeInputs,
  oneLineText,
  openEvidence,
  parseHumans,
  planDecisions,
  planEvidence,
  publishInVerified,
  planWaits,
  effectiveVerified,
  evidenceRepo,
  isRepositorySlug,
  repositoryPinWarning,
  readMainConfig,
  verifiedAtMain,
  issueComments,
  verifiedConfig,
  withVerifiedNote,
  type Access,
  type Comment,
  type Fetcher,
  type Graphql,
  type VerifiedConfig,
  deletedComments,
  deletionDecisions,
  dismissedReviews,
  DELETED_COMMENTS_QUERY,
  MAX_PAGES,
  UNKNOWN_AUTHOR,
} from '../src/autonomy/verified.ts';
import { githubSlug, githubSlugSources } from '../src/warroom/sources.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tsx = import.meta.resolve('tsx');

// The caller's identity and token must not reach these tests.
delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

const NOW = Date.parse('2026-12-15T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const HEAD = 'abcdef1234567890abcdef1234567890abcdef12';
const CFG: VerifiedConfig = { logins: new Set(['octocat']), decisionsIssue: 7 };
const comment = (login: string, body: string, at: string, edited = false, id = Math.floor(Math.random() * 1e9)): Comment => ({ id, login, body, createdAt: at, edited });

/** A fetcher over fixed answers: a path (without its page query) maps to a value, or to an Error to throw. */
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
/** One page of GraphQL deletion events, in GitHub's shape. */
const deletionPage = (nodes: unknown[], next: string | null = null) => ({
  data: { repository: { issueOrPullRequest: { timelineItems: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes } } } },
});
const deletedNode = (author: string | null, at: string, actor: string | null = 'mallory') => ({
  __typename: 'CommentDeletedEvent',
  createdAt: at,
  actor: actor === null ? null : { login: actor },
  deletedCommentAuthor: author === null ? null : { login: author },
});
/** A GraphQL client over fixed answers: issue or PR number to its pages (by cursor, null first), or an Error. */
function gqlFixtures(answers: Record<number, unknown[] | Error> = {}, calls: { query: string; variables: Record<string, unknown> }[] = []): Graphql {
  return async (query, variables) => {
    calls.push({ query, variables });
    const got = answers[variables.number as number] ?? [deletionPage([])];
    if (got instanceof Error) throw got;
    const index = variables.cursor === null ? 0 : Number(String(variables.cursor).replace('c', ''));
    return got[index];
  };
}
const noDeletions = gqlFixtures();
const b64 = (s: string) => ({ encoding: 'base64', content: Buffer.from(s).toString('base64') });

test('config: humans is strict, off by default, and verified with no login is invalid', () => {
  assert.deepEqual(parseHumans({}), { github: [], verified: false });
  assert.deepEqual(parseHumans({ github: ['Octo-Cat'], verified: true, decisions_issue: 3 }), { github: ['Octo-Cat'], verified: true, decisions_issue: 3 });
  assert.throws(() => parseHumans({ verified: true }), /lists no login/);
  assert.throws(() => parseHumans({ verified: true, github: [] }), /lists no login/);
  assert.throws(() => parseHumans({ github: ['x'], verified: 'yes' }), /humans is invalid/);
  assert.throws(() => parseHumans({ github: ['x'], verify: true }), /humans is invalid/, 'an unknown key is refused, so a typo never leaves it off silently');
  assert.throws(() => parseHumans({ github: ['-bad-'] }), /not a GitHub login/);
  assert.throws(() => parseHumans({ github: ['x'], decisions_issue: 0 }), /humans is invalid/);

  const repo = mkdtempSync(join(tmpdir(), 'lodestar-verified-'));
  assert.equal(verifiedConfig(repo), null, 'no lodestar.yaml: off');
  writeFileSync(join(repo, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n');
  assert.equal(verifiedConfig(repo), null, 'listed but not switched on: off');
  writeFileSync(join(repo, 'lodestar.yaml'), 'humans:\n  github: [OctoCat]\n  verified: true\n  decisions_issue: 7\n');
  assert.deepEqual(verifiedConfig(repo), { logins: new Set(['octocat']), decisionsIssue: 7 }, 'logins compare without case');
});

test('off means unchanged: the existing verdict fixtures give identical results with humans absent and with verified: false', () => {
  const builder: Agent = { id: 'builder-a', role: 'builder' };
  const human: Agent = { id: 'austin', role: 'human' };
  const reviewer = 'reviewer-r';
  const busHumans = new Set(['human', 'austin']);
  const msg = (over: Partial<Message>): Message => ({ id: `m-${Math.random()}`, from: 'builder-a', to: ['human'], kind: 'decision-request', opp: 'OPP-0001', at: hoursAgo(5), body: 'plan', ...over });
  const threads: Message[][] = [
    [msg({})],
    [msg({}), msg({ from: 'austin', kind: 'decision', at: hoursAgo(1), body: 'Approved, go' })],
    [msg({}), msg({ from: 'austin', kind: 'decision', at: hoursAgo(1), body: 'Not yet' })],
    [msg({}), msg({ from: reviewer, kind: 'decision', at: hoursAgo(1), body: 'Approved' })],
    [msg({ kind: 'order', from: 'austin', to: ['builder-a'] })],
  ];
  const policies: Policy[] = (['manual', 'assisted', 'guided', 'autopilot', 'full'] as const).flatMap((level) => [resolve({ level }, 'file'), resolve({ level, checks: { plan: 'hold', merge: 'hold', publish: 'hold' } }, 'file')]);
  const post = { author: 'builder-b', queuedAt: hoursAgo(5) };
  const evidence = [
    { gate: 'success' as const, approvedAt: hoursAgo(5), humanApproved: false, humanObjected: false },
    { gate: 'success' as const, humanApproved: true, humanObjected: false },
    { gate: 'success' as const, humanApproved: false, humanObjected: true },
    { gate: 'pending' as const, humanApproved: true, humanObjected: false },
  ];
  const run = (repo: string, view: ReturnType<typeof fetchBus> | null, humansFn: (v: typeof view) => Set<string>, agentFn: (a: Agent) => Agent) => {
    const humans = humansFn(view);
    const out: unknown[] = [];
    for (const p of policies) {
      for (const t of threads) out.push(planVerdict(p, t, 'OPP-0001', 'builder-a', humans, NOW, new Set([reviewer])));
      for (const a of [builder, human]) {
        out.push(workVerdict(p, agentFn(a), { opp: 'OPP-0001', messages: threads[4]!, humans }));
        out.push(releaseVerdict(p, agentFn(a)));
        out.push(publishVerdict(p, agentFn(a), post, NOW));
      }
      for (const e of evidence) out.push(mergeVerdict(p, e, NOW));
    }
    return out;
  };
  // The baseline: today's code, with the bus's human identities.
  const { clones: [a] } = makeRemote(1);
  hello(a!, 'human', 'austin');
  const view = fetchBus(a!);
  const baseline = run(a!, view, (v) => humansOf(v), (x) => x);
  assert.ok(humansOf(view).has('austin'));
  for (const yaml of ['', 'humans:\n  github: [octocat]\n', 'humans:\n  github: [octocat]\n  verified: false\n  decisions_issue: 4\n']) {
    writeFileSync(join(a!, 'lodestar.yaml'), yaml);
    assert.deepEqual(decidingHumans(a!, view), humansOf(view), `deciding humans are the bus's (${JSON.stringify(yaml)})`);
    assert.equal(deciderOf(a!, human), human, 'the same agent, not a copy');
    const refusal = { ok: false, reason: 'x' };
    assert.equal(withVerifiedNote(a!, refusal), refusal);
    assert.equal(publishInVerified(a!, policies[0]!, loadPublishConfig(a!), { channel: 'x' }, refusal), refusal);
    assert.deepEqual(run(a!, view, (v) => decidingHumans(a!, v), (x) => deciderOf(a!, x)), baseline);
  }
});

test('off means no network: the CLI gives the same answer with humans absent and verified: false, and never calls fetch', () => {
  const { clones: [a] } = makeRemote(1);
  hello(a!, 'human', 'austin');
  const human = { id: 'austin', role: 'human' as const };
  post(a!, { id: 'builder-a', role: 'builder' }, { to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
  post(a!, { id: human.id, role: 'human' }, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', body: 'Approved' });
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-nofetch-'));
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
  const answers = ['autonomy: { level: manual }\n', 'autonomy: { level: manual }\nhumans:\n  github: [octocat]\n  verified: false\n'].map((yaml) => {
    writeFileSync(join(a!, 'lodestar.yaml'), yaml);
    return [run(['autonomy', 'check', 'plan', '--opp', 'OPP-0001']), run(['autonomy', 'check', 'release']), run(['autonomy'])];
  });
  assert.deepEqual(answers[1], answers[0]);
  assert.match(answers[0]![0]!.out, /^GO \(plan: human, level manual\): approved by austin/);
  assert.equal(existsSync(log), false, 'no GitHub call while verified mode is off');

  // On, with no token: the bus human's approval passes nothing, the check waits and says why, and
  // still no call is made (there is nothing to call with).
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy: { level: manual }\nhumans:\n  github: [octocat]\n  verified: true\n  decisions_issue: 7\n');
  const plan = run(['autonomy', 'check', 'plan', '--opp', 'OPP-0001']);
  assert.equal(plan.code, 1);
  // On in this checkout only: main has no lodestar.yaml to prove, so every check waits (decision 0071).
  assert.match(plan.out, /^WAIT \(plan\): main has no lodestar\.yaml.*not proven.*verified mode is on/);
  const set = run(['autonomy', 'set', 'full'], { LODESTAR_AGENT: 'austin', LODESTAR_ROLE: 'human' });
  assert.notEqual(set.code, 0);
  assert.match(set.out, /verified mode is on.*`autonomy:` key of lodestar\.yaml on main/);
  const release = run(['autonomy', 'check', 'release'], { LODESTAR_AGENT: 'austin', LODESTAR_ROLE: 'human' });
  assert.equal(release.code, 1, 'a bus human is judged as an agent');
  assert.match(release.out, /^WAIT \(release\): main has no lodestar\.yaml.*not proven.*verified mode is on/);
  const show = run(['autonomy']);
  assert.match(show.out, /verified mode: on\. Human decisions count only from GitHub logins octocat/);
  assert.match(show.out, /WARNING: no GITHUB_TOKEN/);
  assert.equal(existsSync(log), false);

  writeFileSync(join(a!, 'lodestar.yaml'), 'humans:\n  verified: true\n');
  assert.match(run(['autonomy']).out, /humans\.verified is true but humans\.github lists no login/);
  assert.match(run(['validate']).out, /humans\.verified is true but humans\.github lists no login/);
});

test('evidence access: no token, no repo or an unreachable GitHub is missing; a listed token login is shared credentials', async () => {
  assert.match((await openEvidence(CFG, { slug: 'o/r' })).state, /missing/);
  const noSlug = await openEvidence(CFG, { token: 't', slug: null });
  assert.equal(noSlug.state, 'missing');
  const down = await openEvidence(CFG, { token: 't', slug: 'o/r', fetcher: () => fixtures({ '/user': new Error('GitHub GET /user: 503 ‮evil\nline two') }) });
  assert.equal(down.state, 'missing');
  assert.match((down as { reason: string }).reason, /GitHub could not be read \(GitHub GET \/user: 503 evil line two\)/, 'one line, bidi stripped');
  const shared = await openEvidence(CFG, { token: 't', slug: 'o/r', fetcher: () => fixtures({ '/user': { login: 'OctoCat' } }) });
  assert.equal(shared.state, 'shared');
  assert.match((shared as { reason: string }).reason, /agents use the GitHub account OctoCat, which is listed under humans\.github.*bot user or a GitHub App token.*verified: false/);
  const ok = await openEvidence(CFG, { token: 't', slug: 'o/r', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' } }) });
  assert.equal(ok.state, 'ok');
});

test('evidence access: a ghs_ App installation token is proven by GET /installation/repositories and never calls /user', async () => {
  const PROBE = '/installation/repositories?per_page=1';
  const listed = { login: 'octocat' };
  const repos = { total_count: 1, repositories: [{ full_name: 'o/r' }] };
  const open = async (token: string, routes: Record<string, unknown>) => {
    const calls: string[] = [];
    const got = await openEvidence(CFG, { token, slug: 'o/r', fetcher: () => fixtures(routes, calls) });
    return { got, calls };
  };

  // A real App token: ok, from the same base as the user path, and /user never asked even though it would answer a listed login.
  const app = await open('ghs_abc', { [PROBE]: repos, '/user': listed });
  assert.equal(app.got.state, 'ok');
  assert.deepEqual(app.calls, [PROBE]);
  const ok = app.got as Extract<Access, { state: 'ok' }>;
  assert.equal(ok.slug, 'o/r');
  assert.equal(ok.logins, CFG.logins);
  assert.equal(ok.decisionsIssue, 7);
  assert.equal(typeof ok.fetch, 'function');

  // Forged: a user token with ghs_ pasted in front fails the probe (401/403) and never falls back to /user.
  for (const status of ['401 Bad credentials', '403 Forbidden', '404 Not Found', '503 Service Unavailable']) {
    const forged = await open('ghs_ghp_usertoken', { [PROBE]: new Error(`GitHub GET /installation/repositories: ${status}`), '/user': listed });
    assert.equal(forged.got.state, 'missing', status);
    assert.match((forged.got as { reason: string }).reason, /looks like a GitHub App installation token \(ghs_\), but GET \/installation\/repositories failed/);
    assert.deepEqual(forged.calls, [PROBE], `${status}: /user is never called`);
  }
  // Wrong shape: missing, no fallback.
  for (const body of [{}, { total_count: '1', repositories: [] }, { total_count: 1 }, { total_count: 1, repositories: {} }, null]) {
    const odd = await open('ghs_abc', { [PROBE]: body, '/user': { login: 'lodestar-bot' } });
    assert.equal(odd.got.state, 'missing', JSON.stringify(body));
    assert.match((odd.got as { reason: string }).reason, /GET \/installation\/repositories failed \(the answer has no total_count and repositories list\)/);
    assert.deepEqual(odd.calls, [PROBE]);
  }

  // The prefix is exact and case-sensitive: everything else takes the /user path and is never sent to the probe.
  for (const token of ['ghp_abc', 'github_pat_abc', 'gho_abc', 'ghu_abc', 'GHS_abc', '0123456789abcdef0123456789abcdef01234567']) {
    const user = await open(token, { [PROBE]: repos, '/user': listed });
    assert.equal(user.got.state, 'shared', token);
    assert.deepEqual(user.calls, ['/user'], `${token} is not sent to /installation/repositories`);
    const bot = await open(token, { [PROBE]: repos, '/user': { login: 'lodestar-bot' } });
    assert.equal(bot.got.state, 'ok', token);
    assert.deepEqual(bot.calls, ['/user']);
  }

  // The repository is settled before any token is sent anywhere.
  const noRepo = await (async () => {
    const calls: string[] = [];
    const got = await openEvidence(CFG, { token: 'ghs_abc', slug: null, fetcher: () => fixtures({ [PROBE]: repos }, calls) });
    return { got, calls };
  })();
  assert.equal(noRepo.got.state, 'missing');
  assert.deepEqual(noRepo.calls, []);
});

test('plan: a listed login\'s comment line after the plan settles it; others, earlier ones and mid-line text do not', () => {
  const ask: Message = { id: 'ask', from: 'builder-a', to: ['human'], kind: 'decision-request', opp: 'OPP-0001', at: hoursAgo(5), body: 'plan' };
  const manual = resolve({ level: 'manual' }, 'file');
  const verdict = (comments: Comment[]) => {
    const d = planDecisions(comments, CFG.logins, 'OPP-0001');
    return planVerdict(manual, [ask, ...d].sort((x, y) => x.at.localeCompare(y.at)), 'OPP-0001', 'builder-a', new Set(d.map((m) => m.from)), NOW);
  };
  assert.equal(verdict([comment('octocat', 'plan OPP-0001: Approved, go ahead', hoursAgo(1))]).ok, true);
  assert.match(verdict([comment('OctoCat', 'Looks fine.\r\nplan OPP-0001: approved', hoursAgo(1))]).reason, /approved by github:octocat/);
  assert.equal(verdict([comment('mallory', 'plan OPP-0001: Approved', hoursAgo(1))]).ok, false, 'not a listed login');
  assert.equal(verdict([comment('octocat', 'plan OPP-0001: Approved', hoursAgo(6))]).ok, false, 'written before the plan');
  assert.equal(verdict([comment('octocat', 'I said plan OPP-0001: Approved', hoursAgo(1))]).ok, false, 'not at the start of a line');
  assert.equal(verdict([comment('octocat', 'plan OPP-0002: Approved', hoursAgo(1))]).ok, false, 'another item');
  assert.match(verdict([comment('octocat', 'plan OPP-0001: Not yet', hoursAgo(1))]).reason, /did not approve/);
  for (const say of ['Approved? not yet', 'Approvedish', 'Approved?']) {
    assert.match(verdict([comment('octocat', `plan OPP-0001: ${say}`, hoursAgo(1))]).reason, /did not approve/, `"${say}" is not an approval`);
  }
  for (const say of ['Approved.', 'Approved!', 'Approved - go', 'Approved: go', '\u200bApproved']) {
    assert.equal(verdict([comment('octocat', `plan OPP-0001: ${say}`, hoursAgo(1))]).ok, true, `"${say}" approves`);
  }
  assert.equal(verdict([comment('octocat', 'plan OPP-0001: Approved', hoursAgo(2)), comment('octocat', 'plan OPP-0001: hold off', hoursAgo(1))]).ok, false, 'the newest line wins');
  assert.equal(verdict([comment('octocat', 'plan OPP-0001: hold off', hoursAgo(2)), comment('octocat', 'plan OPP-0001: Approved', hoursAgo(1))]).ok, true);
  const shown = planDecisions([comment('octocat', `plan OPP-0001: no \u0007because ${'x'.repeat(300)}`, hoursAgo(1))], CFG.logins, 'OPP-0001')[0]!.body;
  assert.ok(shown.length <= 120 && !/[\u0000-\u001f]/.test(shown), 'GitHub text shown to a human is one bounded line');
});

test('plan evidence: missing or shared evidence is never a decision; no decisions issue says where to write one', async () => {
  const missing: Access = { state: 'missing', reason: 'no GITHUB_TOKEN is set' };
  assert.deepEqual(await planEvidence(missing, 'OPP-0001', {}), { decisions: null, reason: 'no GITHUB_TOKEN is set' });
  const fetch = fixtures({ '/repos/o/r/issues/7/comments': [{ id: 1, user: { login: 'octocat' }, body: 'plan OPP-0001: Approved', created_at: hoursAgo(1), updated_at: hoursAgo(1) }] });
  const shared: Access = { state: 'shared', fetch, graphql: noDeletions, slug: 'o/r', logins: CFG.logins, decisionsIssue: 7, reason: 'shared' };
  assert.equal((await planEvidence(shared, 'OPP-0001', {})).decisions, null);
  const ok: Access = { state: 'ok', fetch, graphql: noDeletions, slug: 'o/r', logins: CFG.logins };
  assert.match((await planEvidence(ok, 'OPP-0001', {})).reason!, /set humans\.decisions_issue.*--issue N/);
  assert.equal((await planEvidence(ok, 'OPP-0001', { issue: 7 })).decisions!.length, 1);
  const down: Access = { state: 'ok', fetch: fixtures({ '/repos/o/r/issues/7/comments': new Error('GitHub GET: 500') }), graphql: noDeletions, slug: 'o/r', logins: CFG.logins, decisionsIssue: 7 };
  const r = await planEvidence(down, 'OPP-0001', {});
  assert.equal(r.decisions, null);
  assert.match(r.reason!, /counts as missing/);
});

test('merge: a listed login\'s review or `merge #N <sha>: Approved` comment on the current head; newest per login; anything else is a veto', () => {
  const m = (reviews: Parameters<typeof mergeHumans>[0]['reviews'], comments: Comment[]) => mergeHumans({ pr: 12, head: HEAD, reviews, comments, logins: CFG.logins });
  const review = (login: string, state: string, commitId = HEAD, at = hoursAgo(1)) => ({ id: 1, login, state, commitId, submittedAt: at });
  assert.deepEqual(m([review('octocat', 'APPROVED')], []), { approvedBy: 'octocat' });
  assert.deepEqual(m([review('octocat', 'APPROVED', 'f'.repeat(40))], []), {}, 'an older head');
  assert.deepEqual(m([review('mallory', 'APPROVED')], []), {}, 'not listed');
  assert.deepEqual(m([review('octocat', 'CHANGES_REQUESTED')], []), { objectedBy: 'octocat' });
  assert.deepEqual(m([review('octocat', 'COMMENTED')], []), {});
  assert.deepEqual(m([], [comment('octocat', `merge #12 ${HEAD.slice(0, 7)}: Approved`, hoursAgo(1))]), { approvedBy: 'octocat' });
  assert.deepEqual(m([], [comment('octocat', `merge #12 ${HEAD.slice(0, 6)}: Approved`, hoursAgo(1))]), {}, 'at least seven hex digits');
  assert.deepEqual(m([], [comment('octocat', `merge #13 ${HEAD.slice(0, 7)}: Approved`, hoursAgo(1))]), {}, 'another PR');
  assert.deepEqual(m([], [comment('octocat', `merge #12 1234567: Approved`, hoursAgo(1))]), {}, 'another head');
  assert.deepEqual(m([], [comment('octocat', `ok merge #12 ${HEAD.slice(0, 7)}: Approved`, hoursAgo(1))]), {}, 'start of line only');
  assert.deepEqual(m([], [comment('octocat', `merge #12 ${HEAD.slice(0, 7)}: wait for the docs`, hoursAgo(1))]), { objectedBy: 'octocat' });
  for (const say of ['Approved? not yet', 'Approvedish', 'Approved?']) {
    assert.deepEqual(m([], [comment('octocat', `merge #12 ${HEAD.slice(0, 7)}: ${say}`, hoursAgo(1))]), { objectedBy: 'octocat' }, `"${say}" is not an approval`);
  }
  for (const say of ['Approved.', 'Approved!', 'Approved - go', 'Approved, ship it', '\u200bApproved']) {
    assert.deepEqual(m([], [comment('octocat', `merge #12 ${HEAD.slice(0, 7)}: ${say}`, hoursAgo(1))]), { approvedBy: 'octocat' }, `"${say}" approves, as in a plan line`);
  }
  assert.deepEqual(m([], [comment('octocat', `merge #12 ${HEAD.slice(0, 7)}: \u200bApproved`, hoursAgo(1), true)]), {}, 'an edited one never approves, hidden character or not');
  assert.deepEqual(m([review('octocat', 'CHANGES_REQUESTED', HEAD, hoursAgo(3))], [comment('octocat', `merge #12 ${HEAD}: Approved`, hoursAgo(1))]), { approvedBy: 'octocat' }, 'a later approval lifts the same login\'s veto');
});

test('lodestar.yaml: a change to humans: or autonomy: is guarded; other keys are not; unreadable counts as changed', () => {
  const base = 'autonomy:\n  level: guided\nhumans:\n  github: [octocat]\n  verified: true\nproject:\n  name: X\n';
  assert.deepEqual(guardedKeysChanged(base, base.replace('name: X', 'name: Y')), []);
  assert.deepEqual(guardedKeysChanged(base, base.replace('verified: true', 'verified: false')), ['humans']);
  assert.deepEqual(guardedKeysChanged(base, base.replace('guided', 'full')), ['autonomy']);
  assert.deepEqual(guardedKeysChanged(base, null), ['humans', 'autonomy'], 'deleting the file');
  assert.deepEqual(guardedKeysChanged(base, 'humans: [unclosed'), ['humans', 'autonomy']);
  assert.deepEqual(guardedKeysChanged(null, null), []);
});

test('merge evidence from GitHub fixtures, and what the merge check does with it', async () => {
  const base = 'humans:\n  github: [octocat]\n  verified: true\n';
  const routes = (headYaml: string, extra: Record<string, unknown> = {}) => ({
    '/repos/o/r/pulls/12/reviews': [],
    '/repos/o/r/issues/12/comments': [],
    '/repos/o/r/issues/12/events': [],
    [`/repos/o/r/compare/main...${HEAD}`]: { merge_base_commit: { sha: 'base1' } },
    '/repos/o/r/contents/lodestar.yaml?ref=base1': b64(base),
    [`/repos/o/r/contents/lodestar.yaml?ref=${HEAD}`]: b64(headYaml),
    ...extra,
  });
  const ok = (r: Record<string, unknown>): Access => ({ state: 'ok', fetch: fixtures(r), graphql: noDeletions, slug: 'o/r', logins: CFG.logins });
  const plain = await mergeEvidence(ok(routes(base)) as Exclude<Access, { state: 'missing' }>, 12, HEAD);
  assert.deepEqual(plain, { humans: {}, changed: [] });
  const off = await mergeEvidence(ok(routes(base.replace('true', 'false'))) as Exclude<Access, { state: 'missing' }>, 12, HEAD);
  assert.deepEqual(off.changed, ['humans']);
  const approved = { '/repos/o/r/issues/12/comments': [{ id: 1, user: { login: 'octocat' }, body: `merge #12 ${HEAD.slice(0, 8)}: Approved`, created_at: hoursAgo(1), updated_at: hoursAgo(1) }] };
  const offApproved = await mergeEvidence(ok(routes(base.replace('true', 'false'), approved)) as Exclude<Access, { state: 'missing' }>, 12, HEAD);
  assert.deepEqual(offApproved.humans, { approvedBy: 'octocat' });

  const okAccess = ok({});
  const shared: Access = { ...(okAccess as Extract<Access, { state: 'ok' }>), state: 'shared', reason: 'agents use the GitHub account octocat' };
  const missing: Access = { state: 'missing', reason: 'no GITHUB_TOKEN is set' };
  // GitHub unreadable: wait at every mode; a hold window can't pass meanwhile.
  for (const mode of ['human', 'hold', 'auto'] as const) {
    assert.equal((mergeInputs(missing, mode, null) as { ok: boolean }).ok, false);
    assert.match((mergeInputs(okAccess, mode, { error: 'GitHub GET: 502' }) as { reason: string }).reason, /could not be read \(GitHub GET: 502\)/);
  }
  // Turning verified mode off, or the dial, needs a listed login's approval.
  assert.match((mergeInputs(okAccess, 'auto', off) as { reason: string }).reason, /changes `humans:` in lodestar\.yaml.*`merge #N <head sha>: Approved`/);
  assert.deepEqual(mergeInputs(okAccess, 'auto', offApproved), { humanApproved: true, humanObjected: false });
  assert.match((mergeInputs(shared, 'auto', offApproved) as { reason: string }).reason, /agents use the GitHub account octocat/, 'not under shared credentials');
  // Shared credentials: no approval counts, a hold can't pass, auto still merges on the gate.
  assert.match((mergeInputs(shared, 'hold', plain) as { reason: string }).reason, /agents use the GitHub account/);
  assert.deepEqual(mergeInputs(shared, 'auto', plain), { humanApproved: false, humanObjected: false });
  assert.deepEqual(mergeInputs(shared, 'human', { humans: { approvedBy: 'octocat' }, changed: [] }), { ok: false, reason: 'agents use the GitHub account octocat' });
  assert.deepEqual(mergeInputs(okAccess, 'human', { humans: { approvedBy: 'octocat' }, changed: [] }), { humanApproved: true, humanObjected: false });
  assert.deepEqual(mergeInputs(shared, 'auto', { humans: { objectedBy: 'octocat' }, changed: [] }), { humanApproved: false, humanObjected: true }, 'a veto still stops it');

  const policy = resolve({ level: 'guided', checks: { merge: 'hold' } }, 'file');
  const inputs = mergeInputs(okAccess, 'hold', plain) as { humanApproved: boolean; humanObjected: boolean };
  assert.equal(mergeVerdict(policy, { gate: 'success', approvedAt: hoursAgo(5), ...inputs }, NOW).ok, true, 'with evidence read and no objection, the hold window passes');
});

test('publish in verified mode: no hold window passes, since a human objection to a post cannot be read yet', () => {
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-verified-'));
  writeFileSync(join(repo, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n  verified: true\n');
  const config = loadPublishConfig(repo);
  const go = { ok: true, reason: 'publish check is auto' };
  assert.equal(publishInVerified(repo, resolve({ level: 'full' }, 'file'), config, { channel: 'x' }, go), go, 'auto with no hold: unchanged');
  assert.match(publishInVerified(repo, resolve({ level: 'autopilot' }, 'file'), config, { channel: 'x' }, { ok: true, reason: 'no human objection within the 4h hold window' }).reason, /hold window can't pass.*decisions_issue/);
  assert.match(publishInVerified(repo, resolve({ level: 'full' }, 'file'), config, { channel: 'x' }, { ok: false, reason: 'the agent that passed the legal gate cannot also approve the post' }).reason, /verified mode is on/);
  assert.equal(deciderOf(repo, { id: 'austin', role: 'human' as const }).role, 'builder', 'a bus human acts as an agent');
  assert.deepEqual(decidingHumans(repo, null), new Set());
});

test('oneLineText: control and bidi characters go, length is bounded', () => {
  assert.equal(oneLineText('a\nb\tc‮d⁦e'), 'a b cde');
  assert.equal(oneLineText('x'.repeat(200), 10), `${'x'.repeat(9)}…`);
});

test('edited comments: anyone with write access can edit a comment and keep its author, so an edited one never approves', async () => {
  const raw = (body: string, updated: string | undefined, id: number) => ({ id, user: { login: 'octocat' }, body, created_at: hoursAgo(3), ...(updated === undefined ? {} : { updated_at: updated }) });
  const merge = `merge #12 ${HEAD.slice(0, 7)}: Approved`;
  const read = async (...cs: ReturnType<typeof raw>[]) => issueComments(fixtures({ '/repos/o/r/issues/12/comments': cs }), 'o/r', 12);
  const [fresh, edited, unknown] = await read(raw(merge, hoursAgo(3), 1), raw(merge, hoursAgo(0), 2), raw(merge, undefined, 3));
  assert.equal(fresh!.edited, false);
  assert.equal(edited!.edited, true);
  assert.equal(unknown!.edited, true, 'no proof it was not edited counts as edited');
  const m = (comments: Comment[]) => mergeHumans({ pr: 12, head: HEAD, reviews: [], comments, logins: CFG.logins });
  assert.deepEqual(m([fresh!]), { approvedBy: 'octocat' }, 'an unedited approval counts');
  assert.deepEqual(m([edited!]), {}, 'an edited approval does not');
  assert.deepEqual(m([comment('octocat', `merge #12 ${HEAD.slice(0, 7)}: wait`, hoursAgo(1), true)]), { objectedBy: 'octocat' }, 'an objection in an edited comment still stops');

  const ask: Message = { id: 'ask', from: 'builder-a', to: ['human'], kind: 'decision-request', opp: 'OPP-0001', at: hoursAgo(5), body: 'plan' };
  const plan = (c: Comment) => {
    const d = planDecisions([c], CFG.logins, 'OPP-0001');
    return planVerdict(resolve({ level: 'manual' }, 'file'), [ask, ...d], 'OPP-0001', 'builder-a', new Set(d.map((x) => x.from)), NOW);
  };
  assert.equal(plan(comment('octocat', 'plan OPP-0001: Approved', hoursAgo(1))).ok, true, 'an unedited plan approval counts');
  assert.equal(plan(comment('octocat', 'plan OPP-0001: Approved', hoursAgo(1), true)).ok, false, 'an edited one does not');
  assert.equal(plan(comment('octocat', 'plan OPP-0001: \u200bApproved', hoursAgo(1), true)).ok, false, 'nor with a hidden character before it');
  assert.match(plan(comment('octocat', 'plan OPP-0001: not yet', hoursAgo(1), true)).reason, /did not approve/);
});

test('verified mode for a check comes from main: a branch can\'t switch it off, and the stricter side wins', () => {
  const on = 'humans:\n  github: [octocat]\n  verified: true\n  decisions_issue: 9\n';
  const local = (cfg: VerifiedConfig | null) => () => cfg;
  const boom = () => {
    throw new Error('the checkout is not read when main decides');
  };
  assert.deepEqual(effectiveVerified(boom, { text: on }), { logins: new Set(['octocat']), decisionsIssue: 9 }, 'main on: main wins, and its logins');
  assert.equal(effectiveVerified(local(null), { text: on.replace('true', 'false') }), null);
  assert.equal(effectiveVerified(local(CFG), { text: 'autonomy: { level: full }\n' }), CFG, 'main off: on in the checkout only makes it stricter');
  assert.equal(effectiveVerified(local(CFG), { text: null }), CFG);
  assert.deepEqual(effectiveVerified(boom, { text: on, stale: 'git fetch failed' }), { logins: new Set(['octocat']), decisionsIssue: 9 }, 'main as last fetched still decides');
  assert.throws(() => effectiveVerified(local(null), { error: 'git fetch failed' }), /on main can't be read \(git fetch failed\), so whether verified mode is on is unknown and the check refuses/, 'main unknown: refuses, never off');
  assert.throws(() => effectiveVerified(boom, { error: 'git fetch failed' }), /check refuses/, 'main unknown: the checkout is not read');
  assert.throws(() => effectiveVerified(local(null), { text: 'humans:\n  verified: true\n' }), /lists no login/);
  assert.throws(() => effectiveVerified(local(null), { text: 'humans: [\n' }), /on main can't be parsed/);
});

test('verified mode when the fetch of main fails: main as last fetched decides, and no fetched main refuses', () => {
  const ident = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  const run = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const on = 'humans:\n  github: [octocat]\n  verified: true\n';
  const { clones: [a, b] } = makeRemote(2);
  writeFileSync(join(a!, 'lodestar.yaml'), on);
  run(a!, ['add', 'lodestar.yaml']);
  run(a!, [...ident, 'commit', '--quiet', '-m', 'verified on']);
  run(a!, ['push', '--quiet', 'origin', 'HEAD:main']);
  run(a!, ['fetch', '--quiet', 'origin']);
  // The PR's branch switches it off for itself.
  run(a!, ['checkout', '--quiet', '-b', 'opp/OPP-0001-x']);
  writeFileSync(join(a!, 'lodestar.yaml'), on.replace('true', 'false'));
  run(a!, [...ident, 'commit', '--quiet', '-am', 'switch it off']);
  // Main moves on elsewhere, so a.'s fetch of main has something to update.
  run(b!, ['pull', '--quiet', 'origin', 'main']);
  writeFileSync(join(b!, 'NOTES'), 'moved\n');
  run(b!, ['add', 'NOTES']);
  run(b!, [...ident, 'commit', '--quiet', '-m', 'move main']);
  run(b!, ['push', '--quiet', 'origin', 'HEAD:main']);
  // A sibling worktree's fetch of main holds the ref lock: this fetch fails.
  const lock = join(a!, '.git', 'refs', 'remotes', 'origin', 'main.lock');
  writeFileSync(lock, '');
  const main = readMainConfig(a!);
  assert.ok('text' in main && main.stale, `the fetch failed and main was read as last fetched: ${JSON.stringify(main)}`);
  assert.equal(verifiedConfig(a!), null, 'the checkout says off');
  assert.deepEqual(verifiedAtMain(a!), { logins: new Set(['octocat']) }, 'main as last fetched says on, and it decides');
  rmSync(lock);
  assert.deepEqual(verifiedAtMain(a!), { logins: new Set(['octocat']) }, 'and with a fresh fetch');

  // Never fetched, and the remote can't be reached: main is unknown, so the check refuses.
  const lone = mkdtempSync(join(tmpdir(), 'lodestar-nomain-'));
  run(lone, ['init', '--quiet', '-b', 'opp/OPP-0001-x']);
  run(lone, ['remote', 'add', 'origin', join(lone, 'missing.git')]);
  writeFileSync(join(lone, 'lodestar.yaml'), on.replace('true', 'false'));
  run(lone, ['add', 'lodestar.yaml']);
  run(lone, [...ident, 'commit', '--quiet', '-m', 'off']);
  assert.ok('error' in readMainConfig(lone));
  assert.throws(() => verifiedAtMain(lone), /on main can't be read \(main could not be fetched .* never fetched before/);
  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, ['--import', tsx, cli, 'autonomy', 'check', 'merge', '--pr', '48'], { cwd: lone, env: { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as { status: number; stdout?: string; stderr?: string };
    code = err.status;
    out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  assert.equal(code, 1, out);
  assert.match(out, /^WAIT \(merge\): lodestar\.yaml on main can't be read/);
  assert.equal(out.trim().split('\n').length, 1, out);
});

/** GitHub routes proving lodestar.yaml on main (decision 0071): `sha` is the squash merge of PR #40, which octocat approved. */
const PROVEN_HEAD = '4040404040404040404040404040404040404040';
const provenRoutes = (sha: string) => ({
  [`/repos/o/r/commits?path=lodestar.yaml&sha=main&per_page=1`]: [{ sha }],
  [`/repos/o/r/commits/${sha}/pulls`]: [{ number: 40, merged_at: '2026-12-01T00:00:00Z', merge_commit_sha: sha, head: { sha: PROVEN_HEAD } }],
  '/repos/o/r/pulls/40/reviews': [{ id: 40, user: { login: 'octocat' }, state: 'APPROVED', commit_id: PROVEN_HEAD, submitted_at: '2026-12-01T00:00:00Z' }],
  '/repos/o/r/issues/40/comments': [],
  '/repos/o/r/issues/40/events': [],
  [`/repos/o/r/compare/main...${PROVEN_HEAD}`]: { merge_base_commit: { sha: 'base40' } },
});

test('merge check: a PR whose checkout sets verified: false is still judged in verified mode when main has it on', () => {
  const { origin, clones: [a] } = makeRemote(1);
  const base = 'autonomy: { level: full }\nhumans:\n  github: [octocat]\n  verified: true\n';
  const head = 'autonomy: { level: full }\nhumans:\n  github: [octocat]\n  verified: false\n';
  writeFileSync(join(a!, 'lodestar.yaml'), base);
  execFileSync('git', ['add', 'lodestar.yaml'], { cwd: a! });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'verified on'], { cwd: a! });
  execFileSync('git', ['push', '--quiet', 'origin', 'HEAD:main'], { cwd: a! });
  const mainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a!, encoding: 'utf8' }).trim();
  writeFileSync(join(a!, 'lodestar.yaml'), head);
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-am', 'switch it off'], { cwd: a! });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a!, encoding: 'utf8' }).trim();
  execFileSync('git', ['push', '--quiet', origin, `HEAD:refs/pull/48/head`], { cwd: a! });
  hello(a!, 'builder', 'builder-a');

  const dir = mkdtempSync(join(tmpdir(), 'lodestar-ghstub-'));
  const routes = {
    ...provenRoutes(mainSha),
    '/user': { login: 'lodestar-bot' },
    '/repos/o/r/pulls/48/reviews': [],
    '/repos/o/r/issues/48/comments': [],
    '/repos/o/r/issues/48/events': [],
    '/graphql': deletionPage([]),
    [`/repos/o/r/compare/main...${sha}`]: { merge_base_commit: { sha: 'base1' } },
    '/repos/o/r/contents/lodestar.yaml?ref=base1': b64(base),
    [`/repos/o/r/contents/lodestar.yaml?ref=${sha}`]: b64(head),
  };
  const stub = join(dir, 'github.mjs');
  writeFileSync(
    stub,
    `const routes = ${JSON.stringify(routes)};\n` +
      `globalThis.fetch = async (u) => { const p = new URL(String(u)); const key = (p.pathname + p.search).replace(/[?&]per_page=100&page=\\d+$/, ''); ` +
      `return key in routes ? new Response(JSON.stringify(routes[key]), { status: 200 }) : new Response('not found', { status: 404 }); };\n`,
  );
  const env = { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, ['--import', tsx, '--import', stub, cli, 'autonomy', 'check', 'merge', '--pr', '48'], { cwd: a!, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as { status: number; stdout?: string; stderr?: string };
    code = err.status;
    out = `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  assert.equal(code, 1, out);
  assert.match(out, /^WAIT \(merge: auto, level full\): this PR changes `humans:` in lodestar\.yaml, which only the human changes in verified mode/);
});

// ---------------------------------------------------------------------------------------------
// OPP-0136: humans.repository pins the repository GitHub evidence is read from

test('repository pin: humans.repository is owner/name, strictly', () => {
  assert.deepEqual(parseHumans({ github: ['octocat'], verified: true, repository: 'Acme-Co/app.web_2' }), { github: ['octocat'], verified: true, repository: 'Acme-Co/app.web_2' });
  for (const ok of ['a/b', 'acme/.github', 'acme/..x', `a/${'n'.repeat(100)}`]) assert.ok(isRepositorySlug(ok), ok);
  for (const bad of ['acme', 'acme/app/extra', '/app', 'acme/', 'acme/.', 'acme/..', '-acme/app', 'ac--me/app', 'acme/app name', 'acme/app?x=1', 'acme/app#1', 'acme/%2e%2e', `a/${'n'.repeat(101)}`, ' acme/app', 'acme/app ', 'acme/app\n']) {
    assert.equal(isRepositorySlug(bad), false, JSON.stringify(bad));
    assert.throws(() => parseHumans({ github: ['octocat'], repository: bad }), /humans is invalid: repository is not a GitHub repository/, JSON.stringify(bad));
  }
  assert.throws(() => parseHumans({ github: ['octocat'], repository: 7 }), /humans is invalid/);
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-pin-'));
  writeFileSync(join(repo, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n  verified: true\n  repository: acme/app\n');
  assert.deepEqual(verifiedConfig(repo), { logins: new Set(['octocat']), repository: 'acme/app' });
});

test('repository pin: read from main like the rest of verified mode; a checkout pin is ignored while main is on', () => {
  const mainOn = { text: 'humans:\n  github: [octocat]\n  verified: true\n  repository: acme/app\n' };
  const checkout = (): VerifiedConfig => ({ logins: new Set(['octocat']), repository: 'mallory/app' });
  assert.equal(effectiveVerified(checkout, mainOn)!.repository, 'acme/app', 'main pins it');
  const mainNoPin = { text: 'humans:\n  github: [octocat]\n  verified: true\n' };
  assert.equal(effectiveVerified(checkout, mainNoPin)!.repository, undefined, 'main on without a pin: the checkout cannot add one for itself');
  assert.equal(effectiveVerified(checkout, { text: null })!.repository, 'mallory/app', 'main off: the checkout decides, as for every other key');
  assert.throws(() => effectiveVerified(checkout, { text: 'humans:\n  github: [octocat]\n  verified: true\n  repository: acme/app/x\n' }), /not a GitHub repository/);
});

test('repository pin: evidenceRepo uses the pin, and any other env or remote is missing, saying which and how to fix it', () => {
  const PIN = { repository: 'Acme/App' };
  assert.deepEqual(evidenceRepo(PIN, {}), { state: 'ok', slug: 'Acme/App' }, 'nothing seen: the pin');
  assert.deepEqual(evidenceRepo(PIN, { env: 'acme/app', origin: 'ACME/APP' }), { state: 'ok', slug: 'Acme/App' }, 'case is ignored');
  assert.deepEqual(evidenceRepo(PIN, { env: '', origin: null }), { state: 'ok', slug: 'Acme/App' }, 'an empty GITHUB_REPOSITORY is absent');

  const env = evidenceRepo(PIN, { env: 'fork/app', origin: 'acme/app' });
  assert.equal(env.state, 'missing');
  assert.match((env as { reason: string }).reason, /humans\.repository pins Acme\/App .*but GITHUB_REPOSITORY names fork\/app.*counts as missing.*Correct GITHUB_REPOSITORY/);

  const origin = evidenceRepo(PIN, { env: null, origin: 'fork/app', remote: 'origin' });
  assert.equal(origin.state, 'missing');
  assert.match((origin as { reason: string }).reason, /but the remote origin names fork\/app.*Point LODESTAR_REMOTE at a remote for Acme\/App/);
  const upstream = evidenceRepo(PIN, { origin: 'fork/app', remote: 'upstream' });
  assert.match((upstream as { reason: string }).reason, /the remote upstream names fork\/app/);

  for (const odd of ['acme/app ', 'acme/app.git', ' acme/app', 'acme/app\u202e', 'acme/app/x']) {
    assert.equal(evidenceRepo(PIN, { env: odd }).state, 'missing', `no normalising: ${JSON.stringify(odd)}`);
  }
  const hostile = evidenceRepo(PIN, { env: `evil\u202e\nline two${'x'.repeat(500)}` });
  const reason = (hostile as { reason: string }).reason;
  assert.doesNotMatch(reason, /[\n\u202e]/, 'one line, bidi stripped');
  assert.ok(reason.length < 700, 'the value is bounded');

  assert.deepEqual(evidenceRepo({}, { env: 'fork/app', origin: 'acme/app' }), { state: 'ok', slug: 'fork/app' }, 'no pin: GITHUB_REPOSITORY wins, as today');
  assert.deepEqual(evidenceRepo({}, { env: '', origin: 'acme/app' }), { state: 'ok', slug: 'acme/app' });
  assert.equal(evidenceRepo({}, {}).state, 'unknown');
});

test('repository pin: openEvidence decides the repository before the token or any GitHub call', async () => {
  const PINNED: VerifiedConfig = { ...CFG, repository: 'acme/app' };
  let opened = 0;
  const factory = () => {
    opened++;
    return fixtures({ '/user': { login: 'lodestar-bot' } });
  };
  const wrong = await openEvidence(PINNED, { token: 't', seen: { env: 'fork/app', origin: 'acme/app' }, fetcher: factory });
  assert.equal(wrong.state, 'missing');
  assert.match((wrong as { reason: string }).reason, /GITHUB_REPOSITORY names fork\/app/);
  const wrongRemote = await openEvidence(PINNED, { seen: { origin: 'fork/app', remote: 'origin' }, fetcher: factory });
  assert.match((wrongRemote as { reason: string }).reason, /remote origin names fork\/app/, 'the mismatch is reported ahead of a missing token');
  assert.equal(opened, 0, 'the fetcher factory is never called on a mismatch');

  const ok = await openEvidence(PINNED, { token: 't', seen: { env: 'ACME/app', origin: null }, fetcher: factory });
  assert.equal(ok.state, 'ok');
  assert.equal((ok as { slug: string }).slug, 'acme/app', 'the pinned slug is what gets read');
  const nonGithub = await openEvidence(PINNED, { token: 't', seen: { env: null, origin: null }, fetcher: factory });
  assert.equal((nonGithub as { slug: string }).slug, 'acme/app', 'a remote that names no GitHub repository: the pin');

  const unpinned = await openEvidence(CFG, { seen: {} });
  assert.match((unpinned as { reason: string }).reason, /no GITHUB_TOKEN/, 'no pin: the token is still reported first, as before');
});

test('repository pin: githubSlugSources reads GITHUB_REPOSITORY and the LODESTAR_REMOTE remote apart; githubSlug is unchanged', () => {
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-slugsrc-'));
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:acme/app.git']);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/fork/app']);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'gitlab', 'https://gitlab.com/acme/app.git']);
  const saved = { env: process.env.GITHUB_REPOSITORY, remote: process.env.LODESTAR_REMOTE };
  try {
    delete process.env.GITHUB_REPOSITORY;
    delete process.env.LODESTAR_REMOTE;
    assert.deepEqual(githubSlugSources(repo), { env: null, origin: 'acme/app', remote: 'origin' });
    process.env.GITHUB_REPOSITORY = '';
    assert.equal(githubSlugSources(repo).env, null, 'empty is absent');
    process.env.GITHUB_REPOSITORY = 'other/repo';
    assert.deepEqual(githubSlugSources(repo), { env: 'other/repo', origin: 'acme/app', remote: 'origin' });
    assert.equal(githubSlug(repo), 'other/repo', 'githubSlug still prefers the env');
    process.env.LODESTAR_REMOTE = 'upstream';
    assert.deepEqual(githubSlugSources(repo), { env: 'other/repo', origin: 'fork/app', remote: 'upstream' });
    process.env.LODESTAR_REMOTE = 'gitlab';
    assert.equal(githubSlugSources(repo).origin, null, 'not on GitHub: names no repository');
    process.env.LODESTAR_REMOTE = 'nope';
    assert.equal(githubSlugSources(repo).origin, null, 'no such remote');
  } finally {
    if (saved.env === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = saved.env;
    if (saved.remote === undefined) delete process.env.LODESTAR_REMOTE;
    else process.env.LODESTAR_REMOTE = saved.remote;
  }
});

test('repository pin: lodestar autonomy warns when verified mode is on without a pin, from the settings the checks use', () => {
  assert.equal(repositoryPinWarning(null), null, 'off: nothing');
  assert.equal(repositoryPinWarning({ ...CFG, repository: 'acme/app' }), null);
  assert.match(repositoryPinWarning(CFG)!, /^WARNING: humans\.repository is not set/);

  const { clones: [a] } = makeRemote(1);
  const env = { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder', GITHUB_TOKEN: '', GITHUB_REPOSITORY: '' };
  const show = () => execFileSync(process.execPath, ['--import', tsx, cli, 'autonomy'], { cwd: a!, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commitMain = (yaml: string) => {
    writeFileSync(join(a!, 'lodestar.yaml'), yaml);
    execFileSync('git', ['-C', a!, 'add', 'lodestar.yaml']);
    execFileSync('git', ['-C', a!, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'cfg']);
    execFileSync('git', ['-C', a!, 'push', '--quiet', 'origin', 'HEAD:main']);
  };
  const off = show();
  assert.doesNotMatch(off, /humans\.repository/, 'verified mode off: unchanged');

  commitMain('humans:\n  github: [octocat]\n  verified: true\n  repository: acme/app\n');
  assert.doesNotMatch(show(), /humans\.repository is not set/, 'pinned on main: no warning');
  writeFileSync(join(a!, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n  verified: true\n');
  assert.doesNotMatch(show(), /humans\.repository is not set/, 'main pins it, so a checkout without the key never says "not set"');

  commitMain('humans:\n  github: [octocat]\n  verified: true\n');
  writeFileSync(join(a!, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n  verified: true\n  repository: acme/app\n');
  assert.match(show(), /WARNING: humans\.repository is not set/, 'main on without a pin: a checkout pin does not hide the warning');
});

// ---------------------------------------------------------------------------------------------
// OPP-0132: a veto survives a deleted comment or a dismissed review

test('deleted comments: one constant GraphQL query with values only in variables, every page read, authors lowercased', async () => {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const gql = gqlFixtures({ 12: [deletionPage([deletedNode('OctoCat', hoursAgo(3))], 'c1'), deletionPage([deletedNode(null, hoursAgo(2), null)])] }, calls);
  const got = await deletedComments(gql, 'acme/app', 12);
  assert.deepEqual(got, [
    { login: 'octocat', at: hoursAgo(3), actor: 'mallory' },
    { login: null, at: hoursAgo(2), actor: null },
  ]);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.query, DELETED_COMMENTS_QUERY, 'the query is always the one constant');
    assert.ok(!/acme|app\b|12/.test(c.query), 'nothing is interpolated into the query');
  }
  assert.deepEqual(calls[0]!.variables, { owner: 'acme', name: 'app', number: 12, cursor: null });
  assert.deepEqual(calls[1]!.variables, { owner: 'acme', name: 'app', number: 12, cursor: 'c1' });
  assert.match(DELETED_COMMENTS_QUERY, /issueOrPullRequest\(number: \$number\)[\s\S]*on Issue[\s\S]*on PullRequest/);
  assert.deepEqual(await deletedComments(noDeletions, 'acme/app', 7), []);
});

test('deleted comments: anything but a clean answer is a failed read that names GraphQL and the fix, never "no deletions"', async () => {
  const bad: [string, unknown][] = [
    ['an errors array', { errors: [{ message: 'Resource not accessible by integration' }], data: null }],
    ['errors next to data', { errors: [{ message: 'partial' }], data: deletionPage([]).data }],
    ['no data', {}],
    ['null data', { data: null }],
    ['null repository', { data: { repository: null } }],
    ['null issueOrPullRequest', { data: { repository: { issueOrPullRequest: null } } }],
    ['no timeline', { data: { repository: { issueOrPullRequest: {} } } }],
    ['no pageInfo', { data: { repository: { issueOrPullRequest: { timelineItems: { nodes: [] } } } } }],
    ['another node type', deletionPage([{ __typename: 'IssueComment', createdAt: hoursAgo(1) }])],
    ['an unparseable createdAt', deletionPage([deletedNode('octocat', 'yesterday')])],
    ['a non-string createdAt', deletionPage([{ ...deletedNode('octocat', hoursAgo(1)), createdAt: 5 }])],
    ['an author with no login', deletionPage([{ ...deletedNode('octocat', hoursAgo(1)), deletedCommentAuthor: {} }])],
    ['a null node', deletionPage([null])],
    ['a next page with no cursor', { data: { repository: { issueOrPullRequest: { timelineItems: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } } } }],
    ['no answer', null],
  ];
  for (const [what, answer] of bad) {
    await assert.rejects(deletedComments(async () => answer, 'o/r', 7), (e: Error) => {
      assert.match(e.message, /^GitHub GraphQL \(deleted comments on #7\): .*; the token needs read access to issues and pull requests$/, what);
      return true;
    }, what);
  }
  await assert.rejects(deletedComments(async () => { throw new Error(`GitHub POST /graphql: 401 ${'{"message":"Bad credentials"} '.repeat(40)}`); }, 'o/r', 7), (e: Error) => {
    assert.match(e.message, /GraphQL.*401.*token needs read access/);
    assert.ok(e.message.length < 300, 'the response body is bounded by oneLineText');
    return true;
  });
  // More pages than every other list read follows: a failed read.
  let n = 0;
  const endless: Graphql = async () => deletionPage([deletedNode('octocat', hoursAgo(1))], `c${++n}`);
  await assert.rejects(deletedComments(endless, 'o/r', 7), new RegExp(`more than ${MAX_PAGES} pages`));
  assert.equal(n, MAX_PAGES);
});

test('dismissed reviews: the review_dismissed events give each dismissed review\'s original state', async () => {
  const events = [
    { event: 'labeled' },
    { event: 'review_dismissed', dismissed_review: { review_id: 5, state: 'changes_requested', dismissal_message: 'x' } },
    { event: 'review_dismissed', dismissed_review: { review_id: 6, state: 'APPROVED' } },
    { event: 'review_dismissed', dismissed_review: { state: 'changes_requested' } },
    { event: 'review_dismissed', dismissed_review: null },
  ];
  const got = await dismissedReviews(fixtures({ '/repos/o/r/issues/12/events': events }), 'o/r', 12);
  assert.deepEqual([...got], [[5, 'changes_requested'], [6, 'approved']]);
  await assert.rejects(dismissedReviews(fixtures({ '/repos/o/r/issues/12/events': new Error('GitHub GET: 403') }), 'o/r', 12), /403/);
});

test('merge: a dismissed changes-requested review still vetoes until that login approves the head again; a dismissed approval does not', () => {
  const review = (id: number, login: string, state: string, at: string, commitId = HEAD) => ({ id, login, state, commitId, submittedAt: at });
  const m = (reviews: ReturnType<typeof review>[], dismissed: [number, string][], comments: Comment[] = []) =>
    mergeHumans({ pr: 12, head: HEAD, reviews, comments, logins: CFG.logins, dismissed: new Map(dismissed), deletions: [] });

  const veto = m([review(5, 'octocat', 'DISMISSED', hoursAgo(3))], [[5, 'changes_requested']]);
  assert.equal(veto.objectedBy, 'octocat');
  assert.match(veto.why!, new RegExp(`a changes-requested review by octocat on this head, submitted ${hoursAgo(3)}, was dismissed.*octocat can approve the head again`));
  assert.deepEqual(m([review(5, 'octocat', 'DISMISSED', hoursAgo(3))], [[5, 'approved']]), {}, 'a dismissed approval is just gone');
  assert.deepEqual(m([review(5, 'octocat', 'DISMISSED', hoursAgo(3))], [[5, 'commented']]), {});
  const unknown = m([review(5, 'octocat', 'DISMISSED', hoursAgo(3))], []);
  assert.equal(unknown.objectedBy, 'octocat', 'a dismissal with no event counts as a veto');
  assert.match(unknown.why!, /no dismissal record/);
  assert.deepEqual(m([review(5, 'mallory', 'DISMISSED', hoursAgo(3))], []), {}, 'not a listed login');
  assert.deepEqual(m([review(5, 'octocat', 'DISMISSED', hoursAgo(3), 'f'.repeat(40))], [[5, 'changes_requested']]), {}, 'a veto on an older head');
  // The objection counts at its submission time, not the dismissal's.
  assert.deepEqual(
    m([review(5, 'octocat', 'DISMISSED', hoursAgo(3)), review(6, 'octocat', 'APPROVED', hoursAgo(1))], [[5, 'changes_requested']]),
    { approvedBy: 'octocat' },
    'a later approval of the head by the same login lifts it',
  );
  assert.deepEqual(m([review(5, 'octocat', 'DISMISSED', hoursAgo(3))], [[5, 'changes_requested']], [comment('octocat', `merge #12 ${HEAD.slice(0, 7)}: Approved`, hoursAgo(1))]), { approvedBy: 'octocat' }, 'so does a merge line');
  assert.equal(m([review(6, 'octocat', 'APPROVED', hoursAgo(4)), review(5, 'octocat', 'DISMISSED', hoursAgo(3))], [[5, 'changes_requested']]).objectedBy, 'octocat', 'an older approval does not');
  // Without the dismissal map (an older caller), every dismissed review by a listed login on the head vetoes.
  assert.equal(mergeHumans({ pr: 12, head: HEAD, reviews: [review(5, 'octocat', 'DISMISSED', hoursAgo(3))], comments: [], logins: CFG.logins }).objectedBy, 'octocat');
});

test('merge: a deleted comment by a listed login is a possible veto at its deletion time; a no-login deletion is cleared by any listed login\'s later approval', () => {
  const logins = new Set(['octocat', 'hubot']);
  const approve = (login: string, at: string) => comment(login, `merge #12 ${HEAD.slice(0, 7)}: Approved`, at);
  const m = (deletions: { login: string | null; at: string }[], comments: Comment[] = []) =>
    mergeHumans({ pr: 12, head: HEAD, reviews: [], comments, logins, dismissed: new Map(), deletions: deletions.map((d) => ({ ...d, actor: 'mallory' })) });

  const deleted = m([{ login: 'octocat', at: hoursAgo(2) }]);
  assert.equal(deleted.objectedBy, 'octocat');
  assert.match(deleted.why!, new RegExp(`a comment by octocat on #12 was deleted at ${hoursAgo(2)} and could have been a veto: octocat can approve the head again`));
  assert.deepEqual(m([{ login: 'mallory', at: hoursAgo(2) }]), {}, 'a deleted comment by another login is ignored');
  assert.deepEqual(m([{ login: 'octocat', at: hoursAgo(2) }], [approve('octocat', hoursAgo(1))]), { approvedBy: 'octocat' }, 're-approval after the deletion clears it');
  assert.equal(m([{ login: 'octocat', at: hoursAgo(2) }], [approve('octocat', hoursAgo(3))]).objectedBy, 'octocat', 'an approval older than the deletion does not');
  assert.equal(m([{ login: 'octocat', at: hoursAgo(2) }], [approve('hubot', hoursAgo(1))]).objectedBy, 'octocat', 'another login\'s approval does not lift octocat\'s veto');

  // No author: a key no listed login can match, which any listed login's later approval clears.
  assert.ok(!LOGIN_LIKE.test(UNKNOWN_AUTHOR), 'the no-login key is never a login');
  const nobody = m([{ login: null, at: hoursAgo(2) }]);
  assert.equal(nobody.objectedBy, UNKNOWN_AUTHOR);
  assert.match(nobody.why!, /a comment by an unknown author on #12 was deleted at .* any listed login can approve the head again/);
  assert.deepEqual(m([{ login: null, at: hoursAgo(2) }], [approve('hubot', hoursAgo(1))]), { approvedBy: 'hubot' }, 'any listed login\'s later approval clears it');
  assert.equal(m([{ login: null, at: hoursAgo(2) }], [approve('hubot', hoursAgo(3))]).objectedBy, UNKNOWN_AUTHOR, 'an approval before the deletion does not');
  assert.equal(m([{ login: null, at: hoursAgo(3) }, { login: null, at: hoursAgo(1) }], [approve('hubot', hoursAgo(2))]).objectedBy, UNKNOWN_AUTHOR, 'the newest no-login deletion counts');
  assert.equal(
    mergeHumans({ pr: 12, head: HEAD, reviews: [], comments: [approve('mallory', hoursAgo(1))], logins, deletions: [{ login: null, at: hoursAgo(2), actor: null }] }).objectedBy,
    UNKNOWN_AUTHOR,
    'an unlisted login\'s approval does not',
  );
});
const LOGIN_LIKE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

test('merge evidence: GitHub fixtures with a dismissal and a deletion; the check waits saying why, under shared credentials too; an unreadable timeline waits at every mode', async () => {
  const base = 'humans:\n  github: [octocat]\n  verified: true\n';
  const routes = (extra: Record<string, unknown> = {}) => ({
    '/repos/o/r/pulls/12/reviews': [],
    '/repos/o/r/issues/12/comments': [],
    '/repos/o/r/issues/12/events': [],
    [`/repos/o/r/compare/main...${HEAD}`]: { merge_base_commit: { sha: 'base1' } },
    '/repos/o/r/contents/lodestar.yaml?ref=base1': b64(base),
    [`/repos/o/r/contents/lodestar.yaml?ref=${HEAD}`]: b64(base),
    ...extra,
  });
  type Readable = Exclude<Access, { state: 'missing' }>;
  const ok = (r: Record<string, unknown>, graphql: Graphql = noDeletions): Readable => ({ state: 'ok', fetch: fixtures(r), graphql, slug: 'o/r', logins: CFG.logins });

  const dismissed = await mergeEvidence(ok(routes({
    '/repos/o/r/pulls/12/reviews': [{ id: 5, user: { login: 'octocat' }, state: 'DISMISSED', commit_id: HEAD, submitted_at: hoursAgo(3) }],
    '/repos/o/r/issues/12/events': [{ event: 'review_dismissed', dismissed_review: { review_id: 5, state: 'changes_requested' } }],
  })), 12, HEAD);
  assert.equal(dismissed.humans.objectedBy, 'octocat');
  const deleted = await mergeEvidence(ok(routes(), gqlFixtures({ 12: [deletionPage([deletedNode('octocat', hoursAgo(2))])] })), 12, HEAD);
  assert.equal(deleted.humans.objectedBy, 'octocat');
  const issueDeletion = await mergeEvidence(ok(routes(), gqlFixtures({ 7: [deletionPage([deletedNode('octocat', hoursAgo(2))])] })), 12, HEAD);
  assert.deepEqual(issueDeletion.humans, {}, 'only deletions on the PR\'s own timeline count');

  const shared: Access = { ...ok({}), state: 'shared', reason: 'agents use the GitHub account octocat' };
  for (const got of [dismissed, deleted]) {
    for (const mode of ['human', 'hold', 'auto'] as const) {
      for (const access of [ok({}), shared]) {
        const v = mergeInputs(access, mode, got) as { ok: boolean; reason: string };
        assert.equal(v.ok, false, `${access.state} ${mode}`);
        assert.match(v.reason, /(was dismissed|was deleted at).*octocat can approve the head again/);
      }
    }
  }
  // An approval after the deletion, read from GitHub, clears it.
  const cleared = await mergeEvidence(ok(routes({
    '/repos/o/r/issues/12/comments': [{ id: 1, user: { login: 'octocat' }, body: `merge #12 ${HEAD.slice(0, 7)}: Approved`, created_at: hoursAgo(1), updated_at: hoursAgo(1) }],
  }), gqlFixtures({ 12: [deletionPage([deletedNode('octocat', hoursAgo(2))])] })), 12, HEAD);
  assert.deepEqual(mergeInputs(ok({}), 'human', cleared), { humanApproved: true, humanObjected: false });

  // The events or the GraphQL read fails: mergeEvidence throws, and the merge check waits at every mode, naming the fix.
  await assert.rejects(mergeEvidence(ok(routes({ '/repos/o/r/issues/12/events': new Error('GitHub GET: 502') })), 12, HEAD), /502/);
  let error = '';
  try {
    await mergeEvidence(ok(routes(), gqlFixtures({ 12: [{ errors: [{ message: 'Resource not accessible by integration' }] }] })), 12, HEAD);
  } catch (e) {
    error = (e as Error).message;
  }
  assert.match(error, /GraphQL/);
  for (const mode of ['human', 'hold', 'auto'] as const) {
    const v = mergeInputs(ok({}), mode, { error }) as { ok: boolean; reason: string };
    assert.equal(v.ok, false);
    assert.match(v.reason, /GitHub GraphQL \(deleted comments on #12\): errors: Resource not accessible by integration; the token needs read access to issues and pull requests.*merge check waits/);
  }
});

test('plan: a deleted listed-login comment holds a plan posted before it, saying so; a later approval clears it; later plans are unaffected', () => {
  const logins = new Set(['octocat', 'hubot']);
  const ask = (at: string): Message => ({ id: `ask-${at}`, from: 'builder-a', to: ['human'], kind: 'decision-request', opp: 'OPP-0001', at, body: 'plan' });
  const verdict = (plan: Message, comments: Comment[], deletions: { login: string | null; at: string }[], mode: 'manual' | 'autopilot' = 'manual', agent: Message[] = []) => {
    const d = [
      ...planDecisions(comments, logins, 'OPP-0001'),
      ...deletionDecisions(deletions.map((x) => ({ ...x, actor: 'mallory' })), logins, 'OPP-0001', 7),
    ];
    const policy = resolve({ level: mode }, 'file');
    return planVerdict(policy, [plan, ...agent, ...d].sort((x, y) => x.at.localeCompare(y.at)), 'OPP-0001', 'builder-a', new Set(d.map((m) => m.from)), NOW, new Set(['reviewer-1']));
  };
  const held = verdict(ask(hoursAgo(5)), [], [{ login: 'octocat', at: hoursAgo(2) }]);
  assert.equal(held.ok, false);
  assert.equal(held.reason, `a comment by octocat on #7 was deleted at ${hoursAgo(2)} and could have been a no on this plan; a listed login can answer with \`plan OPP-0001: Approved\` on #7`);
  assert.doesNotMatch(held.reason, /revise the plan/);
  // Under auto too: a listed login's possible no settles it, as a real no does.
  const reviewerOk: Message = { id: 'r', from: 'reviewer-1', to: [], kind: 'decision', opp: 'OPP-0001', at: hoursAgo(4), body: 'Approved' };
  assert.equal(verdict(ask(hoursAgo(5)), [], [{ login: 'octocat', at: hoursAgo(2) }], 'autopilot', [reviewerOk]).ok, false);
  assert.equal(verdict(ask(hoursAgo(5)), [], [], 'autopilot', [reviewerOk]).ok, true, 'without the deletion the reviewer\'s approval passes');
  assert.equal(verdict(ask(hoursAgo(5)), [comment('octocat', 'plan OPP-0001: Approved', hoursAgo(1))], [{ login: 'octocat', at: hoursAgo(2) }]).ok, true, 'a later approval clears it');
  assert.equal(verdict(ask(hoursAgo(5)), [comment('octocat', 'plan OPP-0001: Approved', hoursAgo(3))], [{ login: 'octocat', at: hoursAgo(2) }]).ok, false, 'an approval before the deletion does not');
  assert.equal(verdict(ask(hoursAgo(1)), [], [{ login: 'octocat', at: hoursAgo(2) }], 'autopilot', [{ ...reviewerOk, at: hoursAgo(0.5) }]).ok, true, 'a plan posted after the deletion is unaffected');
  assert.equal(verdict(ask(hoursAgo(5)), [], [{ login: 'mallory', at: hoursAgo(2) }], 'autopilot', [reviewerOk]).ok, true, 'a deleted comment by another login is ignored');
  const nobody = verdict(ask(hoursAgo(5)), [], [{ login: null, at: hoursAgo(2) }]);
  assert.match(nobody.reason, /^a comment by an unknown author on #7 was deleted at .* could have been a no on this plan; a listed login can answer/);
  assert.equal(verdict(ask(hoursAgo(5)), [comment('hubot', 'plan OPP-0001: Approved', hoursAgo(1))], [{ login: null, at: hoursAgo(2) }]).ok, true, 'any listed login\'s later approval clears a no-login deletion');
});

test('plan evidence: deletions are read from the same issue; a failed read with a place to read waits at every mode; missing evidence keeps decision 0049', async () => {
  const fetch = fixtures({ '/repos/o/r/issues/9/comments': [] });
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const ok: Access = { state: 'ok', fetch, graphql: gqlFixtures({ 9: [deletionPage([deletedNode('octocat', hoursAgo(1))])] }, calls), slug: 'o/r', logins: CFG.logins, decisionsIssue: 7 };
  const got = await planEvidence(ok, 'OPP-0001', { issue: 9 });
  assert.equal(got.decisions!.length, 1);
  assert.equal(got.decisions![0]!.from, 'github:octocat');
  assert.equal(calls[0]!.variables.number, 9, '--issue N is read for deletions too');
  assert.equal(planWaits(got, 'auto'), null);

  const gqlDown: Access = { ...ok, graphql: gqlFixtures({ 9: [{ errors: [{ message: 'nope' }] }] }) };
  const r = await planEvidence(gqlDown, 'OPP-0001', { issue: 9 });
  assert.equal(r.decisions, null);
  assert.equal(r.unreadable, true);
  assert.match(r.reason!, /GitHub GraphQL \(deleted comments on #9\): errors: nope; the token needs read access to issues and pull requests/);
  const commentsDown: Access = { ...ok, fetch: fixtures({ '/repos/o/r/issues/9/comments': new Error('GitHub GET: 500') }) };
  const r2 = await planEvidence(commentsDown, 'OPP-0001', { issue: 9 });
  assert.equal(r2.unreadable, true);
  for (const mode of ['human', 'hold', 'auto'] as const) {
    for (const failed of [r, r2]) assert.match(planWaits(failed, mode)!, new RegExp(`could hide a no.*verified mode is on.*the plan check \\(${mode}\\) waits`));
  }
  // Missing token or repository, shared credentials and no place to read keep 0049: auto lets the agent path decide.
  const missing = await planEvidence({ state: 'missing', reason: 'no GITHUB_TOKEN is set' }, 'OPP-0001', {});
  const shared = await planEvidence({ ...ok, state: 'shared', reason: 'shared' }, 'OPP-0001', {});
  const nowhere = await planEvidence({ ...ok, decisionsIssue: undefined } as Access, 'OPP-0001', {});
  for (const e of [missing, shared, nowhere]) {
    assert.equal(e.unreadable, undefined);
    assert.equal(planWaits(e, 'auto'), null);
    assert.match(planWaits(e, 'human')!, /waits for it/);
  }
});

test('openEvidence builds the GraphQL client from the injected factory with the token, next to the fetcher', async () => {
  const tokens: string[] = [];
  const gql = gqlFixtures();
  const access = await openEvidence(CFG, { token: 't0', slug: 'o/r', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' } }), graphql: (t) => (tokens.push(t), gql) });
  assert.equal(access.state, 'ok');
  assert.equal((access as Extract<Access, { state: 'ok' }>).graphql, gql);
  assert.deepEqual(tokens, ['t0']);
});

test('plan check through the CLI under plan: auto: a reviewer approval passes; a failed GraphQL read waits; a deleted listed-login comment holds', () => {
  const run = (graphql: unknown) => {
    const { clones: [a] } = makeRemote(1);
    const yaml = 'autonomy: { level: autopilot }\nhumans:\n  github: [octocat]\n  verified: true\n  decisions_issue: 7\n';
    writeFileSync(join(a!, 'lodestar.yaml'), yaml);
    execFileSync('git', ['add', 'lodestar.yaml'], { cwd: a! });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'verified on'], { cwd: a! });
    execFileSync('git', ['push', '--quiet', 'origin', 'HEAD:main'], { cwd: a! });
    const mainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a!, encoding: 'utf8' }).trim();
    hello(a!, 'builder', 'builder-a');
    hello(a!, 'reviewer', 'reviewer-r');
    const plan = post(a!, { id: 'builder-a', role: 'builder' }, { to: ['reviewer'], kind: 'decision-request', opp: 'OPP-0001', body: 'the plan' });
    post(a!, { id: 'reviewer-r', role: 'reviewer' }, { to: ['builder-a'], kind: 'decision', opp: 'OPP-0001', body: 'Approved', replyTo: plan.id });
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-ghstub-'));
    const routes = { ...provenRoutes(mainSha), '/user': { login: 'lodestar-bot' }, '/repos/o/r/issues/7/comments': [], '/graphql': graphql };
    const stub = join(dir, 'github.mjs');
    // PR #40 (the one that proves lodestar.yaml on main) has no deletions, whatever the plan's issue has.
    writeFileSync(
      stub,
      `const routes = ${JSON.stringify(routes)};\nconst none = ${JSON.stringify(deletionPage([]))};\n` +
        `globalThis.fetch = async (u, init) => { const p = new URL(String(u)); const key = (p.pathname + p.search).replace(/[?&]per_page=100&page=\\d+$/, ''); ` +
        `if (key === '/graphql' && JSON.parse(init.body).variables.number === 40) return new Response(JSON.stringify(none), { status: 200 }); ` +
        `return key in routes ? new Response(JSON.stringify(routes[key]), { status: 200 }) : new Response('not found', { status: 404 }); };\n`,
    );
    const env = { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
    try {
      return execFileSync(process.execPath, ['--import', tsx, '--import', stub, cli, 'autonomy', 'check', 'plan', '--opp', 'OPP-0001'], { cwd: a!, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      return `${err.stdout ?? ''}${err.stderr ?? ''}`;
    }
  };
  assert.match(run(deletionPage([])), /^GO \(plan: auto, level autopilot\): approved by reviewer-r/);
  assert.match(run({ errors: [{ message: 'Resource not accessible' }] }), /^WAIT \(plan: auto, level autopilot\): GitHub could not be read \(GitHub GraphQL \(deleted comments on #7\): errors: Resource not accessible; the token needs read access to issues and pull requests\).*waits/);
  const later = new Date(Date.now() + 60_000).toISOString();
  assert.match(run(deletionPage([deletedNode('octocat', later)])), /^WAIT \(plan: auto, level autopilot\): a comment by octocat on #7 was deleted at .* could have been a no on this plan; a listed login can answer with `plan OPP-0001: Approved` on #7/);
});

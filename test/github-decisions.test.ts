import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Agent } from '../src/bus/agents.ts';
import { resolve, workVerdict, releaseVerdict } from '../src/autonomy/policy.ts';
import { parseLine, REFUSALS, routeName, widens } from '../src/autonomy/routes.ts';
import type { Comment, Fetcher, VerifiedConfig } from '../src/autonomy/verified.ts';
import type { SteerRead, Steering } from '../src/autonomy/steer.ts';
import { fileAnchor, githubFileDecision, githubOrders, githubRejectVerdict, githubReleaseVerdict, githubWorkVerdict } from '../src/autonomy/github-decisions.ts';

delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: unknown) => {
  throw new Error(`no network in these tests (${String(u)})`);
}) as typeof fetch;
test.after(() => {
  globalThis.fetch = realFetch;
});

const CFG: VerifiedConfig = { logins: new Set(['octocat']), decisionsIssue: 7 };
const ON = { state: 'on' as const, cfg: CFG, issue: 7 };
let nextId = 5000;
const comment = (login: string, body: string, at: string, edited = false): Comment => ({ id: nextId++, login, body, createdAt: at, edited });
const read = (comments: Comment[], state: SteerRead['state'] = 'ok'): SteerRead => ({
  issue: 7,
  state,
  slug: 'acme/app',
  logins: CFG.logins,
  comments: state === 'missing' ? [] : comments,
  ...(state === 'shared' ? { reason: 'agents use a listed account' } : state === 'missing' ? { reason: 'no GITHUB_TOKEN is set' } : {}),
});
const steering = (comments: Comment[], state: SteerRead['state'] = 'ok'): Steering => ({ setup: ON, read: read(comments, state) });
const OFF: Steering = { setup: { state: 'off' } };
const INERT: Steering = { setup: { state: 'inert', reason: 'no decisions issue' } };

const MANUAL = resolve({ level: 'manual' }, 'file');
const AUTO = resolve({ level: 'full' }, 'file');
const agent: Agent = { id: 'builder-a', role: 'builder' };
const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

test('grammar: order, release, pi and sprint lines (decision 0070)', () => {
  const r = (s: string) => parseLine(s, 0);
  assert.deepEqual(r('order opp-0042: Approved')?.route, { kind: 'order', opp: 'OPP-0042', approve: true });
  assert.deepEqual(r('order OPP-0042: not now')?.route, { kind: 'order', opp: 'OPP-0042', approve: false }, 'other text withdraws');
  assert.equal(r('order 42: Approved')?.refused, 'oppId');
  assert.deepEqual(r(`release ${SHA.toUpperCase()}: Approved`)?.route, { kind: 'release', sha: SHA, approve: true }, 'sha lower-cased');
  assert.equal(r(`release ${SHA.slice(0, 12)}: Approved`)?.refused, 'sha', 'no abbreviations');
  assert.equal(r('release OPP-0042: Approved')?.refused, 'sha', 'the OPP form is not a release line');
  assert.deepEqual(r('pi pi-03: Approved')?.route, { kind: 'pi', id: 'PI-03', approve: true });
  assert.deepEqual(r('pi PI-03: no thanks')?.route, { kind: 'pi', id: 'PI-03', approve: false });
  assert.equal(r('pi PI-3: Approved')?.refused, 'piId');
  assert.deepEqual(r('sprint SPRINT-01: Approved')?.route, { kind: 'sprint', id: 'SPRINT-01', approve: true });
  assert.equal(r('sprint 01: Approved')?.refused, 'sprintId');
  assert.equal(r('> order OPP-0042: Approved'), null, 'a quote never matches');
  assert.equal(r(' order OPP-0042: Approved'), null, 'start of line only');
  assert.equal(r('please order OPP-0042: Approved'), null);
  assert.equal(r('pickup: pause')?.route?.kind, 'pickup', 'pi does not swallow pickup');
  assert.equal(r(`order OPP-0042: Approved ${'x'.repeat(200)}`)?.refused, 'long');
  assert.deepEqual(r('order OPP-0042‮: Approved')?.route, { kind: 'order', opp: 'OPP-0042', approve: true }, 'bidi stripped before reading');
  assert.equal(r('order OPP-0042: Approvedish')?.route && widens(r('order OPP-0042: Approvedish')!.route!), false);
  for (const k of ['oppId', 'sha', 'piId', 'sprintId'] as const) assert.doesNotMatch(REFUSALS[k], /OPP-\d|[0-9a-f]{40}/);
  assert.equal(routeName({ kind: 'release', sha: SHA, approve: true }), 'release: approved', 'fixed words, no sha');
});

test('work: only a counted GitHub order counts in verified mode, the newest line wins, bus orders never mix in', () => {
  const t = (h: number) => new Date(Date.UTC(2026, 11, 15, h)).toISOString();
  const yes = steering([comment('octocat', 'order OPP-0042: Approved', t(1))]);
  const v = githubWorkVerdict(MANUAL, agent, yes, 'OPP-0042');
  assert.equal(v.ok, true);
  assert.match(v.reason, /ordered on GitHub by octocat/);
  assert.deepEqual([...githubOrders(yes, 'OPP-0042').humans], ['github:octocat']);
  assert.equal(githubWorkVerdict(MANUAL, agent, yes, 'OPP-0043').ok, false, 'another item is not ordered');
  const withdrawn = steering([comment('octocat', 'order OPP-0042: Approved', t(1)), comment('octocat', 'order OPP-0042: hold on', t(2))]);
  assert.equal(githubWorkVerdict(MANUAL, agent, withdrawn, 'OPP-0042').ok, false, 'a newer no withdraws');
  assert.deepEqual(githubOrders(withdrawn, 'OPP-0042').messages, []);
  assert.equal(githubWorkVerdict(MANUAL, agent, steering([comment('octocat', 'order OPP-0042: Approved', t(1), true)]), 'OPP-0042').ok, false, 'edited never widens');
  assert.equal(githubWorkVerdict(MANUAL, agent, steering([comment('mallory', 'order OPP-0042: Approved', t(1))]), 'OPP-0042').ok, false, 'not listed');
  assert.equal(githubWorkVerdict(MANUAL, agent, steering([comment('octocat', 'order OPP-0042: Approved', t(1))], 'shared'), 'OPP-0042').ok, false, 'shared credentials never widen');
  for (const s of [OFF, INERT, steering([], 'missing')]) {
    const w = githubWorkVerdict(MANUAL, agent, s, 'OPP-0042');
    assert.equal(w.ok, false);
    assert.match(w.reason, /can't be read now/);
  }
  assert.equal(githubWorkVerdict(AUTO, agent, OFF, 'OPP-0042').ok, true, 'work check auto: unchanged');
  // Verified mode off: the CLI calls workVerdict exactly as before.
  assert.deepEqual(workVerdict(MANUAL, agent, { opp: 'OPP-0042', messages: [], humans: new Set() }).ok, false);
});

test('release: only the clean checkout HEAD, full sha, newest line wins, fail closed', () => {
  const t = (h: number) => new Date(Date.UTC(2026, 11, 15, h)).toISOString();
  const s = steering([comment('octocat', `release ${SHA}: Approved`, t(1))]);
  const clean = { head: SHA, clean: true };
  const v = githubReleaseVerdict(MANUAL, agent, s, clean);
  assert.equal(v.ok, true);
  assert.match(v.reason, /approved on GitHub by octocat/);
  assert.equal(githubReleaseVerdict(MANUAL, agent, s, { head: OTHER, clean: true }).ok, false, 'another HEAD');
  assert.match(githubReleaseVerdict(MANUAL, agent, s, { head: SHA, clean: false }).reason, /uncommitted changes/);
  assert.equal(githubReleaseVerdict(MANUAL, agent, s, { head: SHA, clean: null }).ok, false, 'unknown tree waits');
  assert.equal(githubReleaseVerdict(MANUAL, agent, s, { head: null, clean: true }).ok, false, 'unknown HEAD waits');
  const no = steering([comment('octocat', `release ${SHA}: Approved`, t(1)), comment('octocat', `release ${SHA}: wait`, t(2))]);
  assert.equal(githubReleaseVerdict(MANUAL, agent, no, clean).ok, false, 'a newer no wins');
  assert.equal(githubReleaseVerdict(MANUAL, agent, steering([comment('octocat', `release ${SHA}: Approved`, t(1), true)]), clean).ok, false, 'edited');
  assert.equal(githubReleaseVerdict(MANUAL, agent, steering([comment('octocat', `release ${SHA}: Approved`, t(1))], 'shared'), clean).ok, false, 'shared');
  assert.equal(githubReleaseVerdict(MANUAL, agent, steering([], 'missing'), clean).ok, false, 'missing');
  assert.equal(githubReleaseVerdict(MANUAL, agent, INERT, clean).ok, false, 'inert');
  assert.deepEqual(githubReleaseVerdict(AUTO, agent, OFF, clean), releaseVerdict(AUTO, agent), 'release check auto: unchanged');
});

/** A fetcher over fixed answers; throws for anything else. */
function fixtures(routes: Record<string, unknown>, calls: string[] = []): (token: string) => Fetcher {
  return () => async (path) => {
    calls.push(path);
    if (!(path in routes)) throw new Error(`GitHub GET ${path}: 404 Not Found`);
    return routes[path];
  };
}
const trap = () => async (path: string) => {
  throw new Error(`no GitHub call allowed here (${path})`);
};
const commitsPath = (p: string) => `/repos/acme/app/commits?path=${encodeURIComponent(p)}&sha=main&per_page=1`;

test('pi and sprint: the line must follow the newest commit on main touching the file; any failed read decides nothing', async () => {
  const anchor = '2026-12-15T10:00:00Z';
  const path = 'matrix/pis/PI-03.yaml';
  const env = (routes: Record<string, unknown>, calls: string[] = []) => ({ token: 't', slug: 'acme/app', fetcher: fixtures({ '/user': { login: 'lodestar-bot' }, ...routes }, calls) });
  const commits = { [commitsPath(path)]: [{ commit: { committer: { date: anchor } } }] };
  const after = steering([comment('octocat', 'pi PI-03: Approved', '2026-12-15T11:00:00Z')]);
  const d = await githubFileDecision(after, env(commits), 'pi', 'PI-03', path, true);
  assert.deepEqual(d.ok && { by: d.by, login: d.login }, { by: 'github:octocat', login: 'octocat' });
  const reject = await githubFileDecision(after, env(commits), 'pi', 'PI-03', path, false);
  assert.equal(reject.ok, false, 'an approval never records a rejection');
  const before = steering([comment('octocat', 'pi PI-03: Approved', '2026-12-15T09:00:00Z')]);
  assert.equal((await githubFileDecision(before, env(commits), 'pi', 'PI-03', path, true)).ok, false, 'before the anchor');
  const no = steering([comment('octocat', 'pi PI-03: no', '2026-12-15T11:00:00Z')]);
  assert.equal((await githubFileDecision(no, env(commits), 'pi', 'PI-03', path, false)).ok, true, 'other text rejects');
  assert.equal((await githubFileDecision(after, env({ [commitsPath(path)]: [] }), 'pi', 'PI-03', path, true)).ok, false, 'no commit: fail closed');
  assert.equal((await githubFileDecision(after, env({}), 'pi', 'PI-03', path, true)).ok, false, 'failed read: fail closed');
  assert.equal((await githubFileDecision(steering([comment('octocat', 'pi PI-03: Approved', '2026-12-15T11:00:00Z', true)]), env(commits), 'pi', 'PI-03', path, true)).ok, false, 'edited');
  for (const s of [OFF, INERT, steering([], 'missing')]) assert.equal((await githubFileDecision(s, { token: 't', slug: 'acme/app', fetcher: trap }, 'pi', 'PI-03', path, true)).ok, false);
  const spath = 'matrix/sprints/SPRINT-01.yaml';
  const sprint = steering([comment('octocat', 'sprint SPRINT-01: Approved', '2026-12-15T11:00:00Z')]);
  assert.equal((await githubFileDecision(sprint, env({ [commitsPath(spath)]: [{ commit: { committer: { date: anchor } } }] }), 'sprint', 'SPRINT-01', spath, true)).ok, true);
  assert.equal(await fileAnchor(async () => [{ commit: { committer: { date: anchor } } }], 'acme/app', path), anchor);
  await assert.rejects(fileAnchor(async () => [{ commit: { committer: { date: 'soon' } } }], 'acme/app', path));
});

test('post reject on the bus: only when the newest counted line after queuedAt is a hold', () => {
  const id = '20261215T080000000Z-builder-a-1a2b';
  const post = { id, queuedAt: '2026-12-15T08:00:00Z' };
  const hold = githubRejectVerdict(steering([comment('octocat', `post ${id}: hold`, '2026-12-15T09:00:00Z', true)]), post, [id]);
  assert.equal(hold.ok, true, 'a hold counts even from an edited comment');
  assert.equal(githubRejectVerdict(steering([comment('octocat', `post ${id}: hold`, '2026-12-15T07:00:00Z')]), post, [id]).ok, false, 'before queuedAt');
  assert.equal(githubRejectVerdict(steering([comment('octocat', `post ${id}: hold`, '2026-12-15T09:00:00Z'), comment('octocat', `post ${id}: Approved`, '2026-12-15T10:00:00Z')]), post, [id]).ok, false, 'newest is an approval');
  assert.equal(githubRejectVerdict(steering([]), post, [id]).ok, false, 'silence');
  assert.equal(githubRejectVerdict(steering([comment('mallory', `post ${id}: hold`, '2026-12-15T09:00:00Z')]), post, [id]).ok, false, 'not listed');
  assert.equal(githubRejectVerdict(steering([comment('octocat', `post ${id}: hold`, '2026-12-15T09:00:00Z')], 'shared'), post, [id]).ok, true, 'a hold counts under shared credentials');
  for (const s of [OFF, INERT, steering([], 'missing')]) assert.equal(githubRejectVerdict(s, post, [id]).ok, false);
});

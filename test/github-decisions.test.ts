import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from '../src/bus/agents.ts';
import type { Message } from '../src/bus/messages.ts';
import { git } from '../src/git.ts';
import { VERIFIED_NOTE } from '../src/autonomy/verified.ts';
import { makeRemote } from './helpers.ts';
import { resolve, workVerdict, releaseVerdict } from '../src/autonomy/policy.ts';
import { parseLine, REFUSALS, routeName, widens } from '../src/autonomy/routes.ts';
import type { Comment, Fetcher, VerifiedConfig } from '../src/autonomy/verified.ts';
import { counted, editRule, type SteerRead, type Steering } from '../src/autonomy/steer.ts';
import { checkoutOf, decidedNotes, decisionNote, fileAnchor, fileDecider, githubFileDecision, githubOrder, githubRejectVerdict, githubReleaseVerdict, githubWorkVerdict, newestSaid, once, PARTIAL_REFUSAL, quickWork, releaseDecision, routeUnavailable, unedited, verifiedMaybe, workDecision } from '../src/autonomy/github-decisions.ts';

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
  // A line that starts with another keyword and names an order, release, pi or sprint later is not that route.
  const later = [
    ['pickup: pause until order OPP-0042: Approved', 'grammar'],
    [`heading: clear and release ${SHA}: Approved`, 'headingKey'],
    ['pickup: pause, pi PI-03: Approved', 'grammar'],
    ['pickup: resume; sprint SPRINT-01: Approved', 'grammar'],
  ] as const;
  for (const [text, refused] of later) assert.deepEqual(r(text), { index: 0, text, refused }, text);
  assert.equal(r(`order OPP-0042: Approved ${'x'.repeat(200)}`)?.refused, 'long');
  assert.deepEqual(r('order OPP-0042‮: Approved')?.route, { kind: 'order', opp: 'OPP-0042', approve: true }, 'bidi stripped before reading');
  assert.equal(r('order OPP-0042: Approvedish')?.route && widens(r('order OPP-0042: Approvedish')!.route!), false);
  for (const k of ['oppId', 'sha', 'piId', 'sprintId'] as const) assert.doesNotMatch(REFUSALS[k], /OPP-\d|[0-9a-f]{40}/);
  assert.equal(routeName({ kind: 'release', sha: SHA, approve: true }), 'release: approved', 'fixed words, no sha');
  // The keyword in any case, spaces around the colon or none, and exact id lengths.
  assert.deepEqual(r('ORDER OPP-0042 : Approved')?.route, { kind: 'order', opp: 'OPP-0042', approve: true });
  assert.deepEqual(r('Release ' + SHA + ':Approved')?.route, { kind: 'release', sha: SHA, approve: true });
  assert.deepEqual(r('PI PI-03:Approved')?.route, { kind: 'pi', id: 'PI-03', approve: true });
  assert.deepEqual(r('Sprint sprint-01 :approved.')?.route, { kind: 'sprint', id: 'SPRINT-01', approve: true });
  assert.deepEqual(r('order OPP-12345: Approved')?.route, { kind: 'order', opp: 'OPP-12345', approve: true }, 'five digits');
  assert.equal(r('order OPP-123: Approved')?.refused, 'oppId', 'three digits');
  assert.equal(r('order XOPP-0042: Approved')?.refused, 'oppId');
  assert.equal(r('order OPP-0042x: Approved')?.refused, 'oppId');
  assert.equal(r(`release ${SHA}a: Approved`)?.refused, 'sha', '41 characters');
  assert.equal(r(`release ${SHA.slice(1)}: Approved`)?.refused, 'sha', '39 characters');
  assert.equal(r(`release ${'g'.repeat(40)}: Approved`)?.refused, 'sha', 'not hex');
  assert.deepEqual(r(`release ${'0123456789abcdef'.repeat(2)}01234567: no`)?.route, { kind: 'release', sha: `${'0123456789abcdef'.repeat(2)}01234567`, approve: false }, 'digits and letters');
  assert.equal(r('order OPP-0042 Approved')?.refused, 'grammar', 'no colon');
  assert.equal(r('order: Approved')?.refused, 'grammar', 'no id');
  assert.equal(r('sprint PI-03: Approved')?.refused, 'sprintId');
  assert.equal(r('pi SPRINT-01: Approved')?.refused, 'piId');
  assert.deepEqual([REFUSALS.oppId, REFUSALS.sha, REFUSALS.piId, REFUSALS.sprintId], ['not an item id', 'not a full 40-character commit sha', 'not a pi id', 'not a sprint id']);
  // Which lines widen what agents may do (the edit rule), and the fixed name each has in an answer.
  const kinds = [{ kind: 'order', opp: 'OPP-0042' }, { kind: 'release', sha: SHA }, { kind: 'pi', id: 'PI-03' }, { kind: 'sprint', id: 'SPRINT-01' }] as const;
  for (const k of kinds) {
    assert.equal(widens({ ...k, approve: true }), true, k.kind);
    assert.equal(widens({ ...k, approve: false }), false, k.kind);
  }
  assert.deepEqual(kinds.flatMap((k) => [routeName({ ...k, approve: true }), routeName({ ...k, approve: false })]), ['order: approved', 'order: withdrawn', 'release: approved', 'release: no', 'pi: selected', 'pi: rejected', 'sprint: accepted', 'sprint: no']);
});

test('work: only a counted GitHub order counts in verified mode, the newest line wins, bus orders never mix in', () => {
  const t = (h: number) => new Date(Date.UTC(2026, 11, 15, h)).toISOString();
  const yes = steering([comment('octocat', 'order OPP-0042: Approved', t(1))]);
  const v = githubWorkVerdict(MANUAL, agent, yes, 'OPP-0042');
  assert.equal(v.ok, true);
  assert.match(v.reason, /ordered on GitHub by octocat/);
  assert.deepEqual(v, { ok: true, reason: `ordered on GitHub by octocat (https://github.com/acme/app/issues/7#issuecomment-${yes.read!.comments[0]!.id})` });
  assert.equal(githubOrder(yes, 'OPP-0042')?.login, 'octocat');
  assert.equal(githubOrder(yes, 'OPP-0043'), undefined);
  assert.equal(githubOrder(OFF, 'OPP-0042'), undefined, 'nothing read, nothing ordered');
  assert.equal(githubWorkVerdict(MANUAL, agent, steering([comment('octocat', 'plan OPP-0042: Approved', t(1))]), 'OPP-0042').ok, false, 'a plan approval for the item is not a work order');
  assert.equal(githubWorkVerdict(MANUAL, agent, yes, 'OPP-0043').ok, false, 'another item is not ordered');
  const withdrawn = steering([comment('octocat', 'order OPP-0042: Approved', t(1)), comment('octocat', 'order OPP-0042: hold on', t(2))]);
  assert.equal(githubWorkVerdict(MANUAL, agent, withdrawn, 'OPP-0042').ok, false, 'a newer no withdraws');
  assert.equal(githubOrder(withdrawn, 'OPP-0042'), undefined);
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


// ---------------------------------------------------------------------------------------------
// OPP-0119, the takeover: what the CLI sites call, with every choice here and none in src/cli.ts.

const POST = '20261215T080000000Z-builder-a-1a2b';
const QUEUED = { id: POST, queuedAt: '2026-12-15T08:00:00Z' };
const HOW = `${VERIFIED_NOTE}. Rejecting a post on the bus records a hold a listed login gave with a comment line \`post ${POST}: hold\` on the decisions issue`;
const NOT_OK = 'agents share a listed account (or verified mode on main is unknown), so nobody can tell who wrote a line and nothing is recorded from it';
const OFF_WHY = "verified mode is off in lodestar.yaml on main as just read (or main was never fetched, or this checkout's lodestar.yaml can't be read), so the decisions issue is not read";
/** Escape codes, a line break and a right-to-left override, as text from outside could hold them. */
const ESC = '\u001b[31m';
const BIDI = '\u202e';
/** A hidden character the one-line helper leaves in place. */
const WORD_JOINER = '\u2060';
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const steerTrap = async (): Promise<Steering> => {
  throw new Error('the decisions issue must not be read here');
};

test('post reject on the bus: only from an ok read at main, and only when the newest counted line after queuedAt is a hold', () => {
  const held = steering([comment('octocat', `post ${POST}: hold`, '2026-12-15T09:00:00Z')]);
  const hold = githubRejectVerdict(held, QUEUED, [POST]);
  const url = `https://github.com/acme/app/issues/7#issuecomment-${held.read!.comments[0]!.id}`;
  assert.deepEqual(hold, { ok: true, said: hold.ok ? hold.said : undefined, reason: `held on GitHub by octocat (${url})` }, 'a hold in a comment that was never edited');
  // A hold in an edited comment still stops the post (steering counts it), but no rejection is recorded from it.
  const EDITED = { ok: false, reason: `${HOW}, and the newest line that counts for this post is a hold in an edited comment, which is never recorded: the hold itself still stops the post. Nothing was written` };
  const at = (h: number) => `2026-12-15T${String(h).padStart(2, '0')}:00:00Z`;
  assert.deepEqual(githubRejectVerdict(steering([comment('octocat', `post ${POST}: hold`, at(9), true)]), QUEUED, [POST]), EDITED);
  assert.deepEqual(githubRejectVerdict(steering([comment('octocat', 'unrelated', at(9)), comment('octocat', `post ${POST}: hold`, at(10), true)]), QUEUED, [POST]), EDITED, 'another comment being unedited does not help');
  assert.deepEqual(githubRejectVerdict(steering([comment('octocat', `post ${POST}: hold`, at(9)), comment('octocat', `post ${POST}: hold`, at(10), true)]), QUEUED, [POST]), EDITED, 'the newest counted line decides, not an older unedited one');
  assert.equal(githubRejectVerdict(steering([comment('octocat', `post ${POST}: hold`, at(9), true), comment('octocat', `post ${POST}: hold`, at(10))]), QUEUED, [POST]).ok, true, 'a newer hold in an unedited comment is recorded');
  assert.deepEqual(hold.ok && [hold.said.login, hold.said.url], ['octocat', url]);
  const notAHold = { ok: false, reason: `${HOW}, and the newest line that counts for this post is not a hold. Nothing was written` };
  assert.deepEqual(githubRejectVerdict(steering([comment('octocat', `post ${POST}: hold`, '2026-12-15T07:00:00Z')]), QUEUED, [POST]), notAHold, 'before queuedAt');
  assert.deepEqual(githubRejectVerdict(steering([comment('octocat', `post ${POST}: hold`, '2026-12-15T09:00:00Z'), comment('octocat', `post ${POST}: Approved`, '2026-12-15T10:00:00Z')]), QUEUED, [POST]), notAHold, 'a newer approval lifts the hold');
  assert.deepEqual(githubRejectVerdict(steering([]), QUEUED, [POST]), notAHold, 'silence');
  assert.deepEqual(githubRejectVerdict(steering([comment('mallory', `post ${POST}: hold`, '2026-12-15T09:00:00Z')]), QUEUED, [POST]), notAHold, 'not listed');
  // A hold written by the post's short handle counts when every post id on the bus is given, and never without them.
  const byHandle = steering([comment('octocat', 'post eef3aa: hold', '2026-12-15T09:00:00Z')]);
  assert.equal(githubRejectVerdict(byHandle, QUEUED, [POST]).ok, true);
  assert.equal(githubRejectVerdict(byHandle, { id: '20261215T080000000Z-builder-a-9z9z', queuedAt: QUEUED.queuedAt }, [POST]).ok, false, 'the handle names another post');
  // A shared read: the hold line may be an agent's, so no rejection is recorded from it.
  const shared = { ok: false, reason: `${HOW}, and ${NOT_OK}: the hold itself still stops the post. Nothing was written` };
  assert.deepEqual(githubRejectVerdict(steering([comment('octocat', `post ${POST}: hold`, '2026-12-15T09:00:00Z')], 'shared'), QUEUED, [POST]), shared);
  // A read that is ok while main's setup is unknown (built by hand: `readSteering` never returns it) records nothing either.
  assert.deepEqual(githubRejectVerdict({ setup: { state: 'unknown', reason: 'offline' }, read: held.read }, QUEUED, [POST]), shared);
  assert.deepEqual(githubRejectVerdict(OFF, QUEUED, [POST]), { ok: false, reason: `${HOW}, which can't be read now: ${OFF_WHY}. Nothing was written` });
  assert.deepEqual(githubRejectVerdict(INERT, QUEUED, [POST]), { ok: false, reason: `${HOW}, which can't be read now: no decisions issue. Nothing was written` });
  assert.deepEqual(githubRejectVerdict(steering([], 'missing'), QUEUED, [POST]), { ok: false, reason: `${HOW}, which can't be read now: no GITHUB_TOKEN is set. Nothing was written` });
});

test('safe text: a post id, a login, a link and a read reason that hold control and bidi characters never reach a line as written', () => {
  // The id comes from a bus record: the comment line shows it only when it is a plain post id.
  for (const s of [OFF, steering([], 'shared'), steering([])]) {
    const v = githubRejectVerdict(s, { id: `p1\`; rm -rf x ${ESC}${BIDI}`, queuedAt: QUEUED.queuedAt }, []);
    assert.equal(v.ok, false);
    assert.match(v.reason, /a comment line `post ID: hold` on the decisions issue/);
    assert.doesNotMatch(v.reason, HIDDEN);
    assert.doesNotMatch(v.reason, /rm -rf/);
  }
  // A login and a repository name are GitHub's text: each is shown as a field, hidden characters as tokens.
  const login = `octo${BIDI}cat`;
  const hostile = (body: string, at: string): Steering => ({ setup: ON, read: { issue: 7, state: 'ok', slug: `acme/app${ESC}`, logins: new Set([login]), comments: [comment(login, body, at)] } });
  const SHOWN = /by octo<U\+202E>cat \(https:\/\/github\.com\/acme\/app␛\[31m\/issues\/7#issuecomment-\d+\)$/;
  const held = githubRejectVerdict(hostile(`post ${POST}: hold`, '2026-12-15T09:00:00Z'), QUEUED, [POST]);
  assert.match(held.reason, SHOWN);
  assert.match(githubWorkVerdict(MANUAL, agent, hostile('order OPP-0042: Approved', '2026-12-15T09:00:00Z'), 'OPP-0042').reason, SHOWN);
  assert.match(githubReleaseVerdict(MANUAL, agent, hostile(`release ${SHA}: Approved`, '2026-12-15T09:00:00Z'), { head: SHA, clean: true }).reason, SHOWN);
  const authority = { login, url: `https://github.com/acme/app${ESC}/issues/7#issuecomment-1` };
  const notes = decidedNotes({ state: 'rejected', decidedBy: `builder${ESC}\n-b` }, authority);
  assert.deepEqual(notes, ['recorded by builder␛[31m␊-b; decided on GitHub by octo<U+202E>cat (https://github.com/acme/app␛[31m/issues/7#issuecomment-1)']);
  // A link is cut as a field of 200 characters, a login at 80.
  const long = decidedNotes({ state: 'rejected', decidedBy: 'builder-b' }, { login: 'o'.repeat(81), url: `https://github.com/${'r'.repeat(300)}` })[0]!;
  assert.equal(long, `recorded by builder-b; decided on GitHub by ${'o'.repeat(79)}… (https://github.com/${'r'.repeat(180)}…)`);
  assert.equal(decidedNotes({ state: 'rejected', decidedBy: 'b'.repeat(81) }, { login: 'octocat', url: 'u' })[0], `recorded by ${'b'.repeat(79)}…; decided on GitHub by octocat (u)`);
  // A read's reason is worded where the read was made and may quote GitHub's answer.
  const unread = (reason: string): Steering => ({ setup: ON, read: { issue: 7, state: 'missing', reason, logins: CFG.logins, comments: [] } });
  assert.equal(routeUnavailable(unread(`GitHub said ${ESC}no${BIDI}`)), 'GitHub said ␛[31mno<U+202E>');
  assert.equal(routeUnavailable({ setup: { state: 'inert', reason: `inert ${BIDI}` } }), 'inert <U+202E>');
  assert.equal(routeUnavailable({ setup: ON }), 'the decisions issue could not be read', 'no read at all');
  assert.equal(routeUnavailable({ setup: ON, read: { issue: 7, state: 'missing', logins: CFG.logins, comments: [] } }), 'the decisions issue could not be read', 'a missing read with no reason');
  assert.equal(routeUnavailable(OFF), OFF_WHY);
  assert.equal(routeUnavailable(steering([])), undefined);
  assert.equal(routeUnavailable(steering([], 'shared')), undefined, 'a shared read was read');
});

test('decided notes: who recorded and who decided when the decision came from GitHub, and one line when a run had taken a rejected post', () => {
  const lock = { run: 'a1'.repeat(8), by: 'runner-1', at: '2026-12-01T10:00:00.000Z' };
  const OUT = 'note: a run by "runner-1" took this post at 2026-12-01T10:00:00.000Z and recorded no result, so it may already be out: check the channel. No run will send it now.';
  const authority = { login: 'octocat', url: 'https://github.com/acme/app/issues/7#issuecomment-41' };
  const WHO = 'recorded by builder-b; decided on GitHub by octocat (https://github.com/acme/app/issues/7#issuecomment-41)';
  assert.deepEqual(decidedNotes({ state: 'rejected', decidedBy: 'builder-b', sending: lock }, authority), [WHO, OUT]);
  assert.deepEqual(decidedNotes({ state: 'rejected', decidedBy: 'builder-b' }, authority), [WHO], 'no run had taken it: no such line');
  assert.deepEqual(decidedNotes({ state: 'rejected', decidedBy: 'pat', sending: lock }), [OUT], 'the bus path: the same one line, and no authority');
  assert.deepEqual(decidedNotes({ state: 'rejected', decidedBy: 'pat' }), []);
  assert.deepEqual(decidedNotes({ state: 'approved', decidedBy: 'reviewer-r', sending: lock }), [], 'only a rejected post says it may already be out');
  // The authority is what this run read, never the record's reason: a reason that imitates it adds nothing.
  assert.deepEqual(decidedNotes({ state: 'rejected', decidedBy: 'pat', reason: 'held on GitHub by octocat (https://github.com/acme/app/issues/7#issuecomment-41)' } as Parameters<typeof decidedNotes>[0]), []);
});

test('the mode read at pi, sprint and posts reject: this checkout or main as last fetched, with no fetch', () => {
  const folder = (yaml: string | null) => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-maybe-'));
    if (yaml !== null) writeFileSync(join(dir, 'lodestar.yaml'), yaml);
    return dir;
  };
  const yaml = (verified: boolean) => `humans:\n  github: [octocat]\n  verified: ${verified}\n  decisions_issue: 7\n`;
  // No main to read (not a clone): the checkout alone decides.
  assert.equal(verifiedMaybe(folder(yaml(true))), true);
  assert.equal(verifiedMaybe(folder(yaml(false))), false);
  assert.equal(verifiedMaybe(folder(null)), false);
  assert.equal(verifiedMaybe(folder('humans: [\n')), true, 'unreadable counts as on');

  const { clones: [a, b] } = makeRemote(2);
  const ident = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  writeFileSync(join(b!, 'lodestar.yaml'), yaml(true));
  git(b!, ['add', '.']);
  git(b!, ['commit', '--quiet', '-m', 'verified mode on'], { env: ident });
  git(b!, ['push', '--quiet', 'origin', 'HEAD:main']);
  const ref = () => git(a!, ['rev-parse', 'refs/remotes/origin/main']).trim();
  const behind = ref();
  assert.equal(verifiedMaybe(a!), false, 'main turned it on, but this clone has not fetched that yet');
  assert.equal(ref(), behind, 'the read fetched nothing');
  git(a!, ['fetch', '--quiet', 'origin']);
  assert.notEqual(ref(), behind);
  assert.equal(verifiedMaybe(a!), true, 'a stale checkout: off here, on in main as last fetched');
  writeFileSync(join(a!, 'lodestar.yaml'), yaml(false));
  assert.equal(verifiedMaybe(a!), true, 'the checkout cannot switch it off for itself');
});

test('once: the decisions issue is read one time for every check a command decides', async () => {
  let calls = 0;
  const read = once(async () => ++calls);
  assert.equal(calls, 0, 'nothing is read until it is asked for');
  assert.deepEqual([await read(), await read(), await read()], [1, 1, 1]);
  assert.equal(calls, 1);
  let empty = 0;
  const nothing = once(() => {
    empty++;
    return undefined;
  });
  nothing();
  nothing();
  assert.equal(empty, 1, 'a result of undefined is remembered too');
});

test('the work check as the CLI asks it: off is the bus check and reads nothing; on is the GitHub order, read once; a for-human claim reads nothing', async () => {
  const t = (h: number) => new Date(Date.UTC(2026, 11, 15, h)).toISOString();
  const order: Message = { id: 'm1', from: 'austin', to: ['builder-a'], kind: 'order', opp: 'OPP-0042', at: t(1), body: 'take it' };
  const ask = { opp: 'OPP-0042', messages: [order], humans: new Set(['austin']) };
  const github = steering([comment('octocat', 'order OPP-0042: Approved', t(1))]);
  let reads = 0;
  const read = async () => {
    reads++;
    return github;
  };
  for (const verified of [null, undefined]) {
    assert.deepEqual(await workDecision({ verified }, MANUAL, agent, steerTrap, ask), workVerdict(MANUAL, agent, ask));
    assert.deepEqual(await workDecision({ verified }, MANUAL, agent, steerTrap, ask), { ok: true, reason: 'austin ordered this work' });
    assert.deepEqual(await workDecision({ verified }, MANUAL, agent, steerTrap, { ...ask, messages: [] }), workVerdict(MANUAL, agent, { opp: 'OPP-0042' }), 'no order: the bus refusal, word for word');
  }
  // Verified mode on: the bus order is not read, the GitHub line is.
  assert.deepEqual(await workDecision({ verified: CFG }, MANUAL, agent, read, { ...ask, messages: [] }), githubWorkVerdict(MANUAL, agent, github, 'OPP-0042'));
  assert.equal(reads, 1);
  const none = await workDecision({ verified: CFG }, MANUAL, agent, async () => steering([]), ask);
  assert.equal(none.ok, false, 'a bus order never mixes in');
  assert.match(none.reason, /a listed login orders it with a comment line `order OPP-0042: Approved` on issue #7$/);
  assert.deepEqual(await workDecision({ verified: CFG, unused: false }, MANUAL, agent, read, ask), githubWorkVerdict(MANUAL, agent, github, 'OPP-0042'));
  // `claim --for-human` never uses the verdict: the decisions issue is not read for it.
  assert.deepEqual(await workDecision({ verified: CFG, unused: true }, MANUAL, agent, steerTrap, ask), workVerdict(MANUAL, agent, ask));
});

test('quick: the verdict is the bus check in every case; only the refusal says where an order is given', () => {
  const who: Agent = { id: 'builder-a', role: 'builder' };
  const WAIT = 'automation level manual: a human assigns work here. Wait for an order, or ask the human.';
  assert.deepEqual(quickWork(null, MANUAL, who, new Set()), { ok: false, reason: `${WAIT} \`quick\` cannot take work on its own here: ask the human to create the item and send you an \`order\` for it, then \`lodestar claim\` it.` });
  assert.deepEqual(quickWork(undefined, MANUAL, who, new Set()), quickWork(null, MANUAL, who, new Set()));
  assert.deepEqual(quickWork(CFG, MANUAL, who, new Set()), {
    ok: false,
    reason: `${WAIT}. ${VERIFIED_NOTE} \`quick\` cannot take work on its own here: ask a listed login to create the item and order it with a comment line \`order OPP-XXXX: Approved\` on the decisions issue, then \`lodestar claim\` it.`,
  });
  for (const verified of [null, CFG]) {
    assert.deepEqual(quickWork(verified, AUTO, who, new Set()), workVerdict(AUTO, who, { humans: new Set() }), 'GO is the same verdict, on or off');
    assert.deepEqual(quickWork(verified, MANUAL, { id: 'austin', role: 'human' }, new Set(['austin'])), { ok: true, reason: 'agents pick their own work' });
  }
});

test('the release check as the CLI asks it: off reads nothing, on is the GitHub line for this checkout', async () => {
  const noCheckout = () => {
    throw new Error('the checkout must not be read here');
  };
  for (const verified of [null, undefined]) assert.deepEqual(await releaseDecision(verified, MANUAL, agent, steerTrap, noCheckout), releaseVerdict(MANUAL, agent));
  const s = steering([comment('octocat', `release ${SHA}: Approved`, '2026-12-15T09:00:00Z')]);
  assert.deepEqual(await releaseDecision(CFG, MANUAL, agent, async () => s, () => ({ head: SHA, clean: true })), githubReleaseVerdict(MANUAL, agent, s, { head: SHA, clean: true }));
  assert.equal((await releaseDecision(CFG, MANUAL, agent, async () => s, () => ({ head: SHA, clean: true }))).ok, true);
  assert.equal((await releaseDecision(CFG, MANUAL, agent, async () => s, () => ({ head: OTHER, clean: true }))).ok, false, 'the checkout given is the one judged');
});

test('who decides a PI or a sprint: the bus human when verified mode cannot be on, the GitHub line otherwise', async () => {
  const anchor = '2026-12-15T10:00:00Z';
  const calls: string[] = [];
  const env = { token: 't', slug: 'acme/app', fetcher: fixtures({ '/user': { login: 'lodestar-bot' }, [commitsPath('matrix/pis/PI-03.yaml')]: [{ commit: { committer: { date: anchor } } }], [commitsPath('matrix/sprints/SPRINT-01.yaml')]: [{ commit: { committer: { date: anchor } } }] }, calls) };
  const trapEnv = { token: 't', slug: 'acme/app', fetcher: trap };
  const REFUSAL = 'only a human decides this';
  const human = { id: 'austin', human: true, refusal: REFUSAL };
  const builder = { id: 'builder-a', human: false, refusal: REFUSAL };
  const pi = { kind: 'pi' as const, id: 'PI-03', approve: true };
  // Off: as before. Nothing is read, and `--only`/`--drop` are the bus path's own business.
  assert.deepEqual(await fileDecider(false, human, { ...pi, partial: true }, steerTrap, trapEnv), { ok: true, by: 'austin' });
  assert.deepEqual(await fileDecider(false, builder, pi, steerTrap, trapEnv), { ok: false, reason: REFUSAL });
  // On: the GitHub path only. A registered bus human decides nothing there.
  const s = steering([comment('octocat', 'pi PI-03: Approved', '2026-12-15T11:00:00Z'), comment('octocat', 'sprint SPRINT-01: Approved', '2026-12-15T11:00:00Z')]);
  const url = (i: number) => `https://github.com/acme/app/issues/7#issuecomment-${s.read!.comments[i]!.id}`;
  for (const bus of [human, builder]) assert.deepEqual(await fileDecider(true, bus, pi, async () => s, env), { ok: true, by: 'github:octocat', from: url(0) });
  assert.ok(calls.includes(commitsPath('matrix/pis/PI-03.yaml')), 'the anchor is the PI file on main');
  assert.deepEqual(await fileDecider(true, human, { kind: 'sprint', id: 'SPRINT-01', approve: true }, async () => s, env), { ok: true, by: 'github:octocat', from: url(1) });
  assert.ok(calls.includes(commitsPath('matrix/sprints/SPRINT-01.yaml')), 'the anchor is the sprint file on main');
  assert.deepEqual(await fileDecider(true, human, { ...pi, partial: true }, steerTrap, trapEnv), { ok: false, reason: PARTIAL_REFUSAL }, 'refused before anything is read');
  assert.equal(PARTIAL_REFUSAL, 'in verified mode a PI is selected whole from its GitHub line: --only and --drop are refused. Nothing was written');
  const silent = await fileDecider(true, human, pi, async () => steering([]), env);
  assert.deepEqual(silent, { ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line \`pi PI-03: Approved\` on the decisions issue, written after the file's newest commit on main, and no such line counts yet. Nothing was written` });
  const rejectAsk = await fileDecider(true, human, { ...pi, approve: false }, async () => s, env);
  assert.deepEqual(rejectAsk, { ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line \`pi PI-03: no\` on the decisions issue, written after the file's newest commit on main, and the newest line that counts says the opposite (${url(0)}). Nothing was written` });
  // A link that is cut or holds hidden characters is shown as a field.
  const hostile: Steering = { setup: ON, read: { ...s.read!, slug: `acme/app${ESC}` } };
  const got = await fileDecider(true, human, pi, async () => hostile, env);
  assert.match(got.ok ? got.from! : '', /^https:\/\/github\.com\/acme\/app␛\[31m\/issues\/7#issuecomment-\d+$/);
  assert.match(((await fileDecider(true, human, { ...pi, approve: false }, async () => hostile, env)) as { reason: string }).reason, /says the opposite \(https:\/\/github\.com\/acme\/app␛\[31m\/issues\/7#issuecomment-\d+\)\. Nothing was written$/);
  const longSlug: Steering = { setup: ON, read: { ...s.read!, slug: 'r'.repeat(300) } };
  const cut = `https://github.com/${'r'.repeat(180)}…`;
  assert.deepEqual(await fileDecider(true, human, pi, async () => longSlug, env), { ok: true, by: 'github:octocat', from: cut });
  assert.match(((await fileDecider(true, human, { ...pi, approve: false }, async () => longSlug, env)) as { reason: string }).reason, new RegExp(`says the opposite \\(${cut}\\)\\. Nothing was written$`));
});

test('pi and sprint decisions are recorded only from an ok read at main: a shared read records neither a selection nor a rejection', async () => {
  const path = 'matrix/pis/PI-03.yaml';
  const trapEnv = { token: 't', slug: 'acme/app', fetcher: trap };
  const refusal = (ask: string) => ({ ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line \`${ask}\` on the decisions issue, written after the file's newest commit on main, and ${NOT_OK}. Nothing was written` });
  const yes = [comment('octocat', 'pi PI-03: Approved', '2026-12-15T11:00:00Z')];
  const no = [comment('octocat', 'pi PI-03: no', '2026-12-15T11:00:00Z')];
  assert.deepEqual(await githubFileDecision(steering(yes, 'shared'), trapEnv, 'pi', 'PI-03', path, true), refusal('pi PI-03: Approved'));
  // A `no` line is not an approval, so the edit rule lets it count under a shared read; it is still not recorded.
  assert.deepEqual(await githubFileDecision(steering(no, 'shared'), trapEnv, 'pi', 'PI-03', path, false), refusal('pi PI-03: no'));
  assert.deepEqual(await githubFileDecision({ setup: { state: 'unknown', reason: 'offline' }, read: read(yes) }, trapEnv, 'pi', 'PI-03', path, true), refusal('pi PI-03: Approved'), 'main unknown (built by hand)');
  assert.deepEqual(await githubFileDecision(OFF, trapEnv, 'sprint', 'SPRINT-01', path, true), { ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line \`sprint SPRINT-01: Approved\` on the decisions issue, written after the file's newest commit on main, and it can't be read now: ${OFF_WHY}. Nothing was written` });
});

test('the note a PI or sprint file keeps: where it was decided on GitHub, then what was typed', () => {
  assert.equal(decisionNote(undefined, undefined), undefined);
  assert.equal(decisionNote(undefined, 'go'), 'go');
  assert.equal(decisionNote(undefined, ''), '');
  assert.equal(decisionNote('https://example.invalid/c/1', undefined), 'decided on GitHub: https://example.invalid/c/1');
  assert.equal(decisionNote('https://example.invalid/c/1', ''), 'decided on GitHub: https://example.invalid/c/1');
  assert.equal(decisionNote('https://example.invalid/c/1', 'go'), 'decided on GitHub: https://example.invalid/c/1; go');
});

test('work and release refusals: fixed words that name the line to write and where, for every reason', () => {
  const WAIT = 'automation level manual: a human assigns work here. Wait for an order, or ask the human.';
  const t = '2026-12-15T09:00:00Z';
  const work = (s: Steering, opp?: string) => githubWorkVerdict(MANUAL, agent, s, opp);
  assert.deepEqual(work(steering([]), 'OPP-0042'), { ok: false, reason: `${WAIT}. ${VERIFIED_NOTE}; a listed login orders it with a comment line \`order OPP-0042: Approved\` on issue #7` });
  assert.deepEqual(work(steering([comment('octocat', 'order OPP-0042: Approved', t)])), { ok: false, reason: `${WAIT}. ${VERIFIED_NOTE}; a listed login orders an item with a comment line \`order OPP-XXXX: Approved\` on issue #7` }, 'no item asked about: no order is looked for');
  assert.deepEqual(work(steering([], 'missing'), 'OPP-0042'), { ok: false, reason: `${WAIT}. ${VERIFIED_NOTE}; a work order is a comment line \`order OPP-0042: Approved\` on the decisions issue, which can't be read now: no GITHUB_TOKEN is set` });
  assert.deepEqual(work(OFF), { ok: false, reason: `${WAIT}. ${VERIFIED_NOTE}; a work order is a comment line \`order OPP-XXXX: Approved\` on the decisions issue, which can't be read now: ${OFF_WHY}` });
  // A read whose issue number is not known names "the decisions issue".
  const noNumber: Steering = { setup: ON, read: { ...read([]), issue: 0 } };
  assert.match(work(noNumber, 'OPP-0042').reason, /with a comment line `order OPP-0042: Approved` on the decisions issue$/);
  assert.deepEqual(githubWorkVerdict(AUTO, agent, steering([], 'missing'), 'OPP-0042'), workVerdict(AUTO, agent, { opp: 'OPP-0042' }), 'the work check is auto: nothing is asked of GitHub');
  assert.deepEqual(githubWorkVerdict(MANUAL, { id: 'austin', role: 'human' }, OFF, 'OPP-0042'), { ok: true, reason: 'agents pick their own work' }, 'the bus check passes whoever it passes; the caller demotes a bus human first');

  const SHIPS = 'automation level manual: a human ships releases here';
  const HOWTO = `${SHIPS}. ${VERIFIED_NOTE}; a listed login approves a release with a comment line \`release <full HEAD sha>: Approved\` on the decisions issue, and`;
  const release = (s: Steering, c: { head: string | null; clean: boolean | null }) => githubReleaseVerdict(MANUAL, agent, s, c);
  const yes = steering([comment('octocat', `release ${SHA}: Approved`, t)]);
  assert.deepEqual(release(yes, { head: SHA, clean: true }), { ok: true, reason: `release of ${SHA} approved on GitHub by octocat (https://github.com/acme/app/issues/7#issuecomment-${yes.read!.comments[0]!.id})` });
  assert.deepEqual(release(yes, { head: OTHER, clean: true }), { ok: false, reason: `${HOWTO} none counts for this HEAD yet: \`release ${OTHER}: Approved\` on issue #7` });
  assert.deepEqual(release(yes, { head: null, clean: true }), { ok: false, reason: `${HOWTO} this checkout's HEAD could not be read` });
  for (const clean of [false, null]) assert.deepEqual(release(yes, { head: SHA, clean }), { ok: false, reason: `${HOWTO} the working tree has uncommitted changes (or could not be read), which no approval covers` });
  assert.deepEqual(release(steering([], 'missing'), { head: SHA, clean: true }), { ok: false, reason: `${HOWTO} it can't be read now: no GITHUB_TOKEN is set` });
  assert.deepEqual(githubReleaseVerdict(MANUAL, { id: 'austin', role: 'human' }, steering([], 'missing'), { head: null, clean: null }), releaseVerdict(MANUAL, { id: 'austin', role: 'human' }));
  // The newest counted line a matcher accepts, and only after the anchor when one is given.
  const two = steering([comment('octocat', 'order OPP-0042: Approved', '2026-12-15T09:00:00Z'), comment('octocat', 'order OPP-0042: stop', '2026-12-15T10:00:00Z')]);
  assert.equal(newestSaid(two, (r) => r.kind === 'order')?.text, 'order OPP-0042: stop');
  assert.equal(newestSaid(two, (r) => r.kind === 'order', '2026-12-15T10:00:00Z'), undefined, 'a line written at the anchor is not after it');
  assert.equal(newestSaid(two, (r) => r.kind === 'order', '2026-12-15T09:59:59Z')?.text, 'order OPP-0042: stop');
  assert.equal(newestSaid(two, (r) => r.kind === 'pi'), undefined);
  assert.equal(newestSaid(OFF, () => true), undefined);
});

test('the checkout a release is judged on: its full sha-1 HEAD and whether the tree is clean, null when either cannot be read', () => {
  const { clones: [a] } = makeRemote(1);
  const head = git(a!, ['rev-parse', 'HEAD']).trim();
  assert.deepEqual(checkoutOf(a!), { head, clean: true });
  writeFileSync(join(a!, 'untracked.txt'), 'x');
  assert.deepEqual(checkoutOf(a!), { head, clean: false }, 'an untracked file is an uncommitted change');
  assert.deepEqual(checkoutOf(mkdtempSync(join(tmpdir(), 'lodestar-nogit-'))), { head: null, clean: null }, 'not a git checkout');
  // A sha-256 repository has a 64-character HEAD, which no `release <40-hex sha>` line can name.
  const wide = mkdtempSync(join(tmpdir(), 'lodestar-sha256-'));
  git(wide, ['init', '--quiet', '--object-format=sha256', '-b', 'main']);
  writeFileSync(join(wide, 'f'), 'x');
  git(wide, ['add', '.']);
  git(wide, ['commit', '--quiet', '-m', 'one'], { env: { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } });
  assert.match(git(wide, ['rev-parse', 'HEAD']).trim(), /^[0-9a-f]{64}$/);
  assert.deepEqual(checkoutOf(wide), { head: null, clean: true });
});

test('a PI or sprint anchor: one request for the newest commit on main touching the file; anything else decides nothing', async () => {
  const path = 'matrix/pis/PI-03.yaml';
  const anchor = '2026-12-15T10:00:00Z';
  const asked: string[] = [];
  assert.equal(await fileAnchor(async (p) => (asked.push(p), [{ commit: { committer: { date: anchor } } }]), 'acme/app', path), anchor);
  assert.deepEqual(asked, ['/repos/acme/app/commits?path=matrix%2Fpis%2FPI-03.yaml&sha=main&per_page=1']);
  for (const answer of [[], null, { 0: { commit: { committer: { date: anchor } } } }, [{ commit: { committer: { date: 2026 } } }], [{ commit: { committer: { date: 'soon' } } }], [{ commit: {} }], [{}]]) {
    await assert.rejects(fileAnchor(async () => answer, 'acme/app', path), /^Error: no commit on main touches matrix\/pis\/PI-03\.yaml$/, JSON.stringify(answer));
  }
  const s = steering([comment('octocat', 'pi PI-03: Approved', '2026-12-15T11:00:00Z')]);
  const HOWTO = `${VERIFIED_NOTE}. A listed login decides this with a comment line \`pi PI-03: Approved\` on the decisions issue, written after the file's newest commit on main, and`;
  // The line is read, but GitHub can't be opened for the anchor: no token.
  assert.deepEqual(await githubFileDecision(s, { slug: 'acme/app', fetcher: trap }, 'pi', 'PI-03', path, true), { ok: false, reason: `${HOWTO} GitHub can't be read: no GITHUB_TOKEN is set, so GitHub evidence of a human decision cannot be read and counts as missing. Nothing was written` });
  // GitHub's error text is shown as one bounded line.
  const failing = { token: 't', slug: 'acme/app', fetcher: () => async (p: string) => (p === '/user' ? { login: 'lodestar-bot' } : Promise.reject(new Error('boom\nsecond line'))) };
  assert.deepEqual(await githubFileDecision(s, failing, 'pi', 'PI-03', path, true), { ok: false, reason: `${HOWTO} the file's newest commit on main could not be read (boom second line), so no line counts. Nothing was written` });
  // A path written with backslashes (a Windows checkout) names the same file on main.
  const calls: string[] = [];
  const env = { token: 't', slug: 'acme/app', fetcher: fixtures({ '/user': { login: 'lodestar-bot' }, [commitsPath(path)]: [{ commit: { committer: { date: anchor } } }] }, calls) };
  assert.equal((await githubFileDecision(s, env, 'pi', 'PI-03', 'matrix\\pis\\PI-03.yaml', true)).ok, true);
  assert.deepEqual(calls.filter((c) => c.includes('/commits')), [commitsPath(path)]);
  // A line at the anchor's own second is not after it; another id or another kind is not this decision.
  const atAnchor = steering([comment('octocat', 'pi PI-03: Approved', anchor)]);
  assert.deepEqual(await githubFileDecision(atAnchor, env, 'pi', 'PI-03', path, true), { ok: false, reason: `${HOWTO} no such line counts yet. Nothing was written` });
  const others = steering([comment('octocat', 'pi PI-04: Approved', '2026-12-15T11:00:00Z'), comment('octocat', 'sprint SPRINT-03: Approved', '2026-12-15T11:00:00Z')]);
  assert.equal((await githubFileDecision(others, env, 'pi', 'PI-03', path, true)).ok, false);
});

// ---------------------------------------------------------------------------------------------
// Review round one.

test('an edited comment never passes or records anything, on each of the five routes', async () => {
  const at = '2026-12-15T11:00:00Z';
  const path = 'matrix/pis/PI-03.yaml';
  const spath = 'matrix/sprints/SPRINT-01.yaml';
  const anchor = [{ commit: { committer: { date: '2026-12-15T10:00:00Z' } } }];
  const env = { token: 't', slug: 'acme/app', fetcher: fixtures({ '/user': { login: 'lodestar-bot' }, [commitsPath(path)]: anchor, [commitsPath(spath)]: anchor }) };
  const one = (body: string, edited: boolean) => steering([comment('octocat', body, at, edited)]);
  const none = steering([]);

  // Approvals: steering's own rule drops them before any route reads them (`editRule` and `counted`
  // in src/autonomy/steer.ts), so an edited approval is the same as no line at all.
  const approvals = ['order OPP-0042: Approved', `release ${SHA}: Approved`, 'pi PI-03: Approved', 'sprint SPRINT-01: Approved', `post ${POST}: Approved`];
  for (const body of approvals) {
    const line = parseLine(body, 0)!.route!;
    assert.equal(editRule(line, { edited: true }, 'ok'), 'edited', body);
    assert.equal(editRule(line, { edited: false }, 'ok'), undefined, body);
    assert.deepEqual(counted(read([comment('octocat', body, at, true)])), [], body);
    assert.equal(counted(read([comment('octocat', body, at)])).length, 1, body);
  }
  // 1. order: the work check.
  assert.equal(githubWorkVerdict(MANUAL, agent, one('order OPP-0042: Approved', false), 'OPP-0042').ok, true);
  assert.deepEqual(githubWorkVerdict(MANUAL, agent, one('order OPP-0042: Approved', true), 'OPP-0042'), githubWorkVerdict(MANUAL, agent, none, 'OPP-0042'));
  assert.equal(githubOrder(one('order OPP-0042: Approved', true), 'OPP-0042'), undefined);
  // 2. release.
  const clean = { head: SHA, clean: true };
  assert.equal(githubReleaseVerdict(MANUAL, agent, one(`release ${SHA}: Approved`, false), clean).ok, true);
  assert.deepEqual(githubReleaseVerdict(MANUAL, agent, one(`release ${SHA}: Approved`, true), clean), githubReleaseVerdict(MANUAL, agent, none, clean));
  // 3. pi: a selection and a rejection.
  const HOWTO = (ask: string) => `${VERIFIED_NOTE}. A listed login decides this with a comment line \`${ask}\` on the decisions issue, written after the file's newest commit on main, and`;
  const EDITED = 'the newest line that counts is in an edited comment, which is never recorded. Nothing was written';
  assert.equal((await githubFileDecision(one('pi PI-03: Approved', false), env, 'pi', 'PI-03', path, true)).ok, true);
  assert.deepEqual(await githubFileDecision(one('pi PI-03: Approved', true), env, 'pi', 'PI-03', path, true), { ok: false, reason: `${HOWTO('pi PI-03: Approved')} no such line counts yet. Nothing was written` });
  assert.equal((await githubFileDecision(one('pi PI-03: no', false), env, 'pi', 'PI-03', path, false)).ok, true);
  assert.deepEqual(await githubFileDecision(one('pi PI-03: no', true), env, 'pi', 'PI-03', path, false), { ok: false, reason: `${HOWTO('pi PI-03: no')} ${EDITED}` });
  const mixed = steering([comment('octocat', 'unrelated', at), comment('octocat', 'pi PI-03: no', '2026-12-15T12:00:00Z', true)]);
  assert.deepEqual(await githubFileDecision(mixed, env, 'pi', 'PI-03', path, false), { ok: false, reason: `${HOWTO('pi PI-03: no')} ${EDITED}` }, 'another comment being unedited does not help');
  const older = steering([comment('octocat', 'pi PI-03: no', at), comment('octocat', 'pi PI-03: no thanks', '2026-12-15T12:00:00Z', true)]);
  assert.deepEqual(await githubFileDecision(older, env, 'pi', 'PI-03', path, false), { ok: false, reason: `${HOWTO('pi PI-03: no')} ${EDITED}` }, 'the newest counted line decides');
  // An edited no still stops: it is the newest counted line, so the older approval selects nothing.
  const stopped = steering([comment('octocat', 'pi PI-03: Approved', at), comment('octocat', 'pi PI-03: no', '2026-12-15T12:00:00Z', true)]);
  assert.match(((await githubFileDecision(stopped, env, 'pi', 'PI-03', path, true)) as { reason: string }).reason, /says the opposite/);
  // 4. sprint.
  assert.equal((await githubFileDecision(one('sprint SPRINT-01: Approved', false), env, 'sprint', 'SPRINT-01', spath, true)).ok, true);
  assert.deepEqual(await githubFileDecision(one('sprint SPRINT-01: Approved', true), env, 'sprint', 'SPRINT-01', spath, true), { ok: false, reason: `${HOWTO('sprint SPRINT-01: Approved')} no such line counts yet. Nothing was written` });
  assert.deepEqual(await githubFileDecision(one('sprint SPRINT-01: no', true), env, 'sprint', 'SPRINT-01', spath, false), { ok: false, reason: `${HOWTO('sprint SPRINT-01: no')} ${EDITED}` });
  // 5. post: an edited approval lifts no hold, and an edited hold records no rejection.
  assert.equal(githubRejectVerdict(steering([comment('octocat', `post ${POST}: hold`, '2026-12-15T09:00:00Z'), comment('octocat', `post ${POST}: Approved`, '2026-12-15T10:00:00Z', true)]), QUEUED, [POST]).ok, true, 'the unedited hold is still the newest counted line');
  assert.match(githubRejectVerdict(one(`post ${POST}: hold`, true), QUEUED, [POST]).reason, /a hold in an edited comment, which is never recorded: the hold itself still stops the post\. Nothing was written$/);

  // The lookup itself: by the counted line's comment id, in this read; a comment that is not there is not unedited.
  const s = steering([comment('octocat', 'a', at), comment('octocat', 'b', at, true)]);
  const [plain, changed] = s.read!.comments.map((c) => c.id) as [number, number];
  assert.equal(unedited(s, { comment: plain }), true);
  assert.equal(unedited(s, { comment: changed }), false);
  assert.equal(unedited(s, { comment: 1 }), false, 'not in the read');
  assert.equal(unedited(OFF, { comment: plain }), false, 'nothing was read');
});

test('a PI or sprint decision from an edited comment: who decides is refused and the file is byte for byte as it was', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-edited-'));
  const anchor = [{ commit: { committer: { date: '2026-12-15T10:00:00Z' } } }];
  const env = { token: 't', slug: 'acme/app', fetcher: fixtures({ '/user': { login: 'lodestar-bot' }, [commitsPath('matrix/pis/PI-03.yaml')]: anchor, [commitsPath('matrix/sprints/SPRINT-01.yaml')]: anchor }) };
  const human = { id: 'austin', human: true, refusal: 'only a human decides this' };
  const asks = [
    { kind: 'pi' as const, id: 'PI-03', approve: true, body: 'pi PI-03: Approved', why: 'no such line counts yet' },
    { kind: 'pi' as const, id: 'PI-03', approve: false, body: 'pi PI-03: no', why: 'the newest line that counts is in an edited comment, which is never recorded' },
    { kind: 'sprint' as const, id: 'SPRINT-01', approve: true, body: 'sprint SPRINT-01: Approved', why: 'no such line counts yet' },
  ];
  for (const { body, why, ...ask } of asks) {
    const file = join(dir, `${ask.id}.yaml`);
    writeFileSync(file, `id: ${ask.id}\nstatus: proposed\n`);
    const before = readFileSync(file);
    const edited = steering([comment('octocat', body, '2026-12-15T11:00:00Z', true)]);
    const d = await fileDecider(true, human, ask, async () => edited, env);
    assert.deepEqual(d, { ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line \`${ask.kind} ${ask.id}: ${ask.approve ? 'Approved' : 'no'}\` on the decisions issue, written after the file's newest commit on main, and ${why}. Nothing was written` }, body);
    assert.ok(readFileSync(file).equals(before), body);
    // The same line in a comment that was never edited decides.
    const plain = steering([comment('octocat', body, '2026-12-15T11:00:00Z')]);
    assert.equal((await fileDecider(true, human, ask, async () => plain, env)).ok, true, body);
  }
});

test('the anchor is the first commit GitHub answers with (the newest), whatever else the answer holds', async () => {
  const path = 'matrix/pis/PI-03.yaml';
  const commit = (date: string) => ({ commit: { committer: { date } } });
  const newest = '2026-12-15T10:00:00Z';
  const oldest = '2026-12-14T10:00:00Z';
  assert.equal(await fileAnchor(async () => [commit(newest), commit(oldest)], 'acme/app', path), newest);
  assert.equal(await fileAnchor(async () => [commit(oldest), commit(newest)], 'acme/app', path), oldest, 'the order GitHub gives, not a sort');
  // A line written between the two commits is before the anchor: it does not count.
  const env = { token: 't', slug: 'acme/app', fetcher: fixtures({ '/user': { login: 'lodestar-bot' }, [commitsPath(path)]: [commit(newest), commit(oldest)] }) };
  const between = steering([comment('octocat', 'pi PI-03: Approved', '2026-12-15T09:00:00Z')]);
  assert.equal((await githubFileDecision(between, env, 'pi', 'PI-03', path, true)).ok, false);
});

test('a read given with a setup that is not on decides nothing on any route (built by hand: the reader never returns that pair)', async () => {
  const WAIT = 'automation level manual: a human assigns work here. Wait for an order, or ask the human.';
  const SHIPS = 'automation level manual: a human ships releases here';
  const UNKNOWN = 'whether verified mode is on in main is unknown, so no line counts';
  const at = '2026-12-15T09:00:00Z';
  const unknown = (body: string): Steering => ({ setup: { state: 'unknown', reason: 'offline' }, read: read([comment('octocat', body, at)]) });
  assert.deepEqual(githubWorkVerdict(MANUAL, agent, unknown('order OPP-0042: Approved'), 'OPP-0042'), { ok: false, reason: `${WAIT}. ${VERIFIED_NOTE}; a work order is a comment line \`order OPP-0042: Approved\` on the decisions issue, and ${UNKNOWN}` });
  assert.deepEqual(githubReleaseVerdict(MANUAL, agent, unknown(`release ${SHA}: Approved`), { head: SHA, clean: true }), {
    ok: false,
    reason: `${SHIPS}. ${VERIFIED_NOTE}; a listed login approves a release with a comment line \`release <full HEAD sha>: Approved\` on the decisions issue, and ${UNKNOWN}`,
  });
  assert.equal(githubRejectVerdict(unknown(`post ${POST}: hold`), QUEUED, [POST]).ok, false);
  assert.equal((await githubFileDecision(unknown('pi PI-03: Approved'), { token: 't', slug: 'acme/app', fetcher: trap }, 'pi', 'PI-03', 'matrix/pis/PI-03.yaml', true)).ok, false);
  // With the setup on, the same reads pass: the guard is what refuses.
  assert.equal(githubWorkVerdict(MANUAL, agent, steering([comment('octocat', 'order OPP-0042: Approved', at)]), 'OPP-0042').ok, true);
  assert.equal(githubReleaseVerdict(MANUAL, agent, steering([comment('octocat', `release ${SHA}: Approved`, at)]), { head: SHA, clean: true }).ok, true);
});

test('safe text, round two: the item id a work refusal echoes and the reason GitHub could not be opened', async () => {
  const WAIT = 'automation level manual: a human assigns work here. Wait for an order, or ask the human.';
  // `--opp` is shown in the line to write only when it is a plain item id.
  for (const typed of [`OPP-0042\`; rm -rf x ${ESC}${BIDI}`, 'opp-0042', 'OPP-042', 'XOPP-0042', 'OPP-0042 ', '']) {
    for (const s of [steering([]), steering([], 'missing')]) {
      const v = githubWorkVerdict(MANUAL, agent, s, typed);
      assert.equal(v.ok, false);
      assert.match(v.reason, /a comment line `order OPP-XXXX: Approved` on /, JSON.stringify(typed));
      assert.doesNotMatch(v.reason, HIDDEN);
      assert.doesNotMatch(v.reason, /rm -rf/);
    }
  }
  assert.deepEqual(githubWorkVerdict(MANUAL, agent, steering([]), 'OPP-12345'), { ok: false, reason: `${WAIT}. ${VERIFIED_NOTE}; a listed login orders it with a comment line \`order OPP-12345: Approved\` on issue #7` }, 'five digits is an item id an order line takes');
  // The reason GitHub could not be opened for the anchor may quote GitHub: hidden characters are shown as tokens.
  const s = steering([comment('octocat', 'pi PI-03: Approved', '2026-12-15T11:00:00Z')]);
  const failing = { token: 't', slug: 'acme/app', fetcher: () => async () => Promise.reject(new Error(`denied${WORD_JOINER}here`)) };
  const d = await githubFileDecision(s, failing, 'pi', 'PI-03', 'matrix/pis/PI-03.yaml', true);
  assert.deepEqual(d, { ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line \`pi PI-03: Approved\` on the decisions issue, written after the file's newest commit on main, and GitHub can't be read: GitHub could not be read (denied<U+2060>here), so evidence of a human decision counts as missing. Nothing was written` });
});

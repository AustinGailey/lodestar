import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { queuePost, type QueuedPost } from '../src/bus/posts.ts';
import { pickupVerdict, type SpendStatus } from '../src/bus/spend.ts';
import { resolve } from '../src/autonomy/policy.ts';
import { DEFAULT_PUBLISH, type PublishConfig } from '../src/publish/config.ts';
import { commandLines, HANDLE, parseLine, POST_ID as POST_ID_RE, postHandle, REFUSALS, routeName, MAX_LINE, type Route } from '../src/autonomy/routes.ts';
import { planDecisions, type Comment, type Fetcher, type VerifiedConfig } from '../src/autonomy/verified.ts';
import {
  answerText,
  busPostIds,
  counted,
  FOOTER_MAX,
  judgeComment,
  MAX_ANSWERS,
  pickupPause,
  planPull,
  postIdsOf,
  postName,
  postSay,
  resolvePostRef,
  readSteering,
  RECEIPT_DIR,
  steerFooter,
  steeredHeading,
  steeredPublish,
  sendHold,
  steerSetup,
  type Receipt,
  type SteerRead,
  type Steering,
} from '../src/autonomy/steer.ts';
import { pullRefusal, steerPull } from '../src/autonomy/steer-pull.ts';
import { buildReport, renderReport } from '../src/report/report.ts';
import { planDispatch } from '../src/dispatch/plan.ts';
import { DEFAULT_DISPATCH } from '../src/dispatch/config.ts';
import { Opportunity } from '../src/matrix/schema.ts';
import type { CurrentHeading } from '../src/matrix/heading.ts';
import type { WarInput } from '../src/warroom/types.ts';
import { makeRemote } from './helpers.ts';

delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

// The fetch trap: nothing in this file may reach the network. Every GitHub read goes through a fixture `Fetcher`.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: unknown) => {
  throw new Error(`no network in these tests (${String(u)})`);
}) as typeof fetch;
test.after(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.parse('2026-12-15T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const CFG: VerifiedConfig = { logins: new Set(['octocat']), decisionsIssue: 7 };
const ON = { state: 'on' as const, cfg: CFG, issue: 7 };
let nextId = 1000;
const comment = (login: string, body: string, at: string, edited = false, id = nextId++): Comment => ({ id, login, body, createdAt: at, edited });
const read = (comments: Comment[], state: SteerRead['state'] = 'ok'): SteerRead => ({
  issue: 7,
  state,
  slug: 'acme/app',
  logins: CFG.logins,
  comments: state === 'missing' ? [] : comments,
  ...(state === 'shared' ? { reason: 'agents use the GitHub account octocat, which is listed' } : state === 'missing' ? { reason: 'no GITHUB_TOKEN is set' } : {}),
});
const steering = (comments: Comment[], state: SteerRead['state'] = 'ok'): Steering => ({ setup: ON, read: read(comments, state) });
const OFF: Steering = { setup: { state: 'off' } };

const POST_ID = '20261215T080000000Z-builder-a-1a2b';
const post = (over: Partial<QueuedPost> = {}): QueuedPost => ({ id: POST_ID, author: 'builder-a', theater: 'social', channel: 'linkedin', body: 'hi', state: 'queued', queuedAt: hoursAgo(4), ...over });

/** A fetcher over fixed answers; throws for anything else. */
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
const trap: Fetcher = async (path) => {
  throw new Error(`no GitHub call allowed here (${path})`);
};
const rawComment = (c: Comment) => ({ id: c.id, user: { login: c.login }, body: c.body, created_at: c.createdAt, updated_at: c.edited ? hoursAgo(0) : c.createdAt });

// ---------------------------------------------------------------------------------------------

test('grammar: one command per line, keyword at the very start, ids and values strict', () => {
  const r = (s: string) => parseLine(s, 0);
  assert.deepEqual(r(`post ${POST_ID}: hold`)?.route, { kind: 'post', id: POST_ID, approve: false });
  assert.deepEqual(r(`POST ${POST_ID}: Approved`)?.route, { kind: 'post', id: POST_ID, approve: true }, 'the keyword ignores case');
  assert.deepEqual(r(`post ${POST_ID}: not today please`)?.route, { kind: 'post', id: POST_ID, approve: false }, 'any other text holds');
  assert.equal(r('post 123: hold')?.refused, 'postId');
  assert.deepEqual(r('pickup: pause')?.route, { kind: 'pickup', pause: true });
  assert.deepEqual(r('Pickup:Resume')?.route, { kind: 'pickup', pause: false });
  assert.equal(r('pickup: pause now')?.refused, 'grammar');
  assert.deepEqual(r('plan opp-0052: Approved')?.route, { kind: 'plan', opp: 'OPP-0052', approve: true }, 'ids are upper-cased');
  assert.deepEqual(r('heading: pillar=governance,agility-accessibility type=build max-effort=5 milestone=v1.2')?.route, {
    kind: 'heading',
    heading: { pillars: ['governance', 'agility-accessibility'], types: ['build'], max_effort: 5, milestones: ['v1.2'] },
  });
  assert.deepEqual(r('heading: clear')?.route, { kind: 'heading', heading: null });
  for (const bad of ['heading: pillar=nope', 'heading: note=hello', 'heading: include=OPP-0001', 'heading: max-effort=4', 'heading: max-effort=5,8', 'heading: type=build type=skill', 'heading: milestone=a/b', 'heading:', 'heading: pillar=']) {
    assert.equal(r(bad)?.refused, bad === 'heading:' ? 'grammar' : 'headingKey', bad);
  }
  // Not command-shaped: ignored, no answer.
  for (const chat of ['> pickup: pause', ' pickup: pause', 'please pickup: pause', 'lodestar: carried pickup: pause (comment 1)', 'thanks!', 'postal: hold', 'headings: clear']) assert.equal(r(chat), null, chat);
});

test('grammar: hostile text is stripped before reading, and a long line is refused whole', () => {
  assert.deepEqual(parseLine('pickup:‮ pause', 0)?.route, { kind: 'pickup', pause: true }, 'bidi characters go before matching');
  assert.equal(parseLine('pickup: pause\u0007\u0000', 0)?.text, 'pickup: pause');
  const long = `post ${POST_ID}: ${'x'.repeat(MAX_LINE)}`;
  const l = parseLine(long, 0)!;
  assert.equal(l.refused, 'long');
  assert.ok(l.text.length <= MAX_LINE);
  assert.deepEqual(
    commandLines('Good morning\r\npickup: pause\n> heading: clear\nlodestar: carried heading: set\nheading: type=build').map((x) => x.route?.kind),
    ['pickup', 'heading'],
    'only lines that start with a keyword; quotes and answers never match',
  );
});

test('plan decisions read the same as before the routes module (decision 0049, unchanged)', () => {
  const logins = new Set(['octocat']);
  const cs = [comment('octocat', 'plan OPP-0001: Approved', hoursAgo(1), false, 1), comment('octocat', 'plan OPP-0001: Approved', hoursAgo(1), true, 2), comment('octocat', 'x\nplan opp-0001 : not yet', hoursAgo(1), false, 3)];
  assert.deepEqual(
    planDecisions(cs, logins, 'OPP-0001').map((m) => [m.id, m.body]),
    [
      ['github-comment-1-0', 'Approved'],
      ['github-comment-3-1', 'not yet'],
    ],
  );
});

test('edit rule: widening lines need an unedited comment in ok state; holds and pauses count anyway', () => {
  const cs = [
    comment('octocat', 'pickup: pause', hoursAgo(5), true),
    comment('octocat', 'pickup: resume', hoursAgo(4), true),
    comment('stranger', 'pickup: resume', hoursAgo(3)),
    comment('OctoCat', 'heading: type=build', hoursAgo(2), true),
  ];
  assert.deepEqual(counted(read(cs)).map((x) => routeName(x.route)), ['pickup: pause'], 'edited pause counts; edited resume, edited heading and a stranger do not');
  const shared = [comment('octocat', 'pickup: resume', hoursAgo(2)), comment('octocat', `post ${POST_ID}: hold`, hoursAgo(1)), comment('octocat', `post ${POST_ID}: Approved`, hoursAgo(0.5))];
  assert.deepEqual(counted(read(shared, 'shared')).map((x) => routeName(x.route)), ['post: hold'], 'shared credentials: only narrowing lines');
  assert.deepEqual(counted(read(shared, 'missing')), [], 'nothing counts when unread');
});

test('pickup: paused by a listed login, newest wins, fail closed when unread, and its own state next to the spend pause', () => {
  assert.equal(pickupPause(OFF), undefined, 'off: no steer pause at all');
  assert.equal(pickupPause({ setup: { state: 'inert', reason: 'x' } }), undefined, 'inert: pickup exactly as today');
  assert.equal(pickupPause(steering([]))!.paused, false);
  const paused = pickupPause(steering([comment('octocat', 'pickup: pause', hoursAgo(2))]))!;
  assert.equal(paused.paused, true);
  assert.match(paused.reason, /`pickup: pause` by octocat on GitHub \(https:\/\/github\.com\/acme\/app\/issues\/7#issuecomment-\d+\)/);
  assert.equal(pickupPause(steering([comment('octocat', 'pickup: pause', hoursAgo(2)), comment('octocat', 'pickup: resume', hoursAgo(1))]))!.paused, false, 'newest wins');
  assert.equal(pickupPause(steering([comment('octocat', 'pickup: resume', hoursAgo(2)), comment('octocat', 'pickup: pause', hoursAgo(1))]))!.paused, true);
  assert.equal(pickupPause(steering([comment('octocat', 'pickup: pause', hoursAgo(2)), comment('octocat', 'pickup: resume', hoursAgo(1), true)]))!.paused, true, 'an edited resume never lifts it');
  assert.equal(pickupPause(steering([comment('octocat', 'pickup: pause', hoursAgo(2)), comment('octocat', 'pickup: resume', hoursAgo(1))], 'shared'))!.paused, true, 'shared: a resume never counts');
  assert.equal(pickupPause(steering([comment('mallory', 'pickup: pause', hoursAgo(1))]))!.paused, false, 'a stranger changes nothing');
  const unread = pickupPause(steering([], 'missing'))!;
  assert.equal(unread.paused, true, 'unreadable GitHub pauses pickup');
  assert.match(unread.reason, /no GITHUB_TOKEN is set/);
  assert.equal(pickupPause({ setup: { state: 'unknown', reason: 'main never fetched' }, read: { issue: 0, state: 'missing', reason: 'unknown', logins: new Set(), comments: [] } })!.paused, true);

  const open: SpendStatus = { capSource: 'none', weekStart: '', weekEnd: '', spent: {}, paused: false, liftable: false, reason: 'no cap' };
  const capped: SpendStatus = { ...open, paused: true, liftable: true, reason: 'pickup is paused: $10.00 spent of the $10.00 a week cap' };
  const agent = { role: 'builder' as const };
  assert.equal(pickupVerdict(open, agent, { steer: paused }).ok, false);
  assert.match(pickupVerdict(open, agent, { steer: paused }).reason, /`pickup: resume` on issue #7; `lodestar spend resume` does not/);
  assert.equal(pickupVerdict(capped, agent, { steer: { ...paused, paused: false } }).ok, false, 'a resume on GitHub never lifts the spend pause');
  assert.equal(pickupVerdict({ ...capped, paused: false, lift: { by: 'h', at: '', spentSince: {} } }, agent, { steer: paused }).ok, false, 'a spend lift never lifts the GitHub pause');
  assert.equal(pickupVerdict(open, agent, { steer: paused, holds: true }).ok, true, 'held claims continue');
  assert.equal(pickupVerdict(open, agent, { steer: paused, forHuman: true }).ok, true, 'carrying a human decision continues');
  assert.equal(pickupVerdict(open, agent).ok, true);
  assert.deepEqual(pickupVerdict(capped, agent), pickupVerdict(capped, agent, { steer: undefined }), 'no steer: the spend verdict is unchanged');
});

test('heading: from GitHub when ok, unknown (selects nothing) when unread, never wider; shared and clear fall back', () => {
  const file: CurrentHeading = { heading: { types: ['skill'] }, source: 'file' };
  const fb = () => file;
  assert.deepEqual(steeredHeading(OFF, fb), { current: file });
  const set = steeredHeading(steering([comment('octocat', 'heading: type=build', hoursAgo(3)), comment('octocat', 'heading: pillar=governance', hoursAgo(2))]), fb);
  assert.deepEqual(set.current.heading, { pillars: ['governance'] }, 'newest wins');
  assert.equal(set.current.source, 'github');
  assert.equal(set.current.setBy, 'octocat');
  assert.deepEqual(steeredHeading(steering([comment('octocat', 'heading: pillar=governance', hoursAgo(3)), comment('octocat', 'heading: clear', hoursAgo(2))]), fb), { current: file });
  assert.deepEqual(steeredHeading(steering([comment('octocat', 'heading: pillar=governance', hoursAgo(3), true)]), fb), { current: file }, 'an edited heading never counts');
  assert.deepEqual(steeredHeading(steering([comment('octocat', 'heading: pillar=governance', hoursAgo(3))], 'shared'), fb), { current: file });
  assert.deepEqual(steeredHeading(steering([comment('octocat', 'heading: pillar=bogus', hoursAgo(3))]), fb), { current: file }, 'an unreadable line changes nothing');
  const unknown = steeredHeading(steering([], 'missing'), () => {
    throw new Error('never read the wider heading');
  });
  assert.ok(unknown.unknown);
  assert.deepEqual(unknown.current.heading, {});
});

test('dispatch: an unread decisions issue launches nothing, and an unknown heading selects nothing', () => {
  const opp = (n: number, status: string) =>
    Opportunity.parse({ id: `OPP-000${n}`, title: `Item ${n}`, type: 'build', pillar: 'governance', status, summary: 's', source: ['t'], scores: { value: 5, time_criticality: 5, risk_reduction: 5, feasibility: 8, effort: 3 }, agent_mode: 'autonomous', acceptance: ['x'] });
  const open: SpendStatus = { capSource: 'none', weekStart: '', weekEnd: '', spent: {}, paused: false, liftable: false, reason: 'no cap' };
  const input = {
    opps: [opp(1, 'selected'), opp(2, 'scored')],
    claims: [],
    slots: [],
    events: [],
    messages: [],
    policy: resolve({ level: 'autopilot' }, 'file'),
    heading: {},
    humans: new Set<string>(),
    spend: open,
    config: { ...DEFAULT_DISPATCH, maxAgents: 3 },
    now: NOW,
  };
  assert.deepEqual(planDispatch(input).launches.map((l) => l.opp.id), ['OPP-0001', 'OPP-0002']);
  const blocked = planDispatch({ ...input, steer: pickupPause(steering([], 'missing')) });
  assert.equal(blocked.launches.length, 0);
  assert.match(blocked.blocked!, /no GITHUB_TOKEN/);
  assert.deepEqual(planDispatch({ ...input, headingUnknown: 'unread' }).launches.map((l) => l.opp.id), ['OPP-0001'], 'a human-selected item keeps its place');
});

test('posts: a hold stops, an approval passes the window, silence passes it only after a read; anchors and ids are checked', () => {
  const policy = resolve({ level: 'autopilot', checks: { publish: 'hold' }, hold_hours: { publish: 2 } }, 'file');
  const config: PublishConfig = DEFAULT_PUBLISH;
  const agent: Agent = { id: 'builder-b', role: 'builder' };
  const base = () => ({ ok: false, reason: 'BASE' });
  const judge = (s: Steering, p = post(), pol = policy) => steeredPublish(s, { policy: pol, config, agent, post: p, postIds: [POST_ID], now: NOW }, base);

  assert.deepEqual(judge(OFF), { ok: false, reason: 'BASE' }, 'off: the check as before');
  assert.deepEqual(judge(steering([], 'missing')), { ok: false, reason: 'BASE' }, 'unread: the window does not pass');
  assert.equal(judge(steering([])).ok, true, 'ok and silent: the 2h window has passed (queued 4h ago)');
  assert.equal(judge(steering([]), post({ queuedAt: hoursAgo(1) })).ok, false, 'still inside the window');
  assert.match(judge(steering([]), post({ queuedAt: hoursAgo(1) })).reason, new RegExp(`post ${POST_ID}: Approved\` on issue #7`));
  const hold = comment('octocat', `post ${POST_ID}: hold`, hoursAgo(2));
  assert.match(judge(steering([hold])).reason, /held on GitHub/);
  assert.match(judge(steering([{ ...hold, edited: true }])).reason, /held on GitHub/, 'an edited hold still stops');
  assert.match(judge(steering([hold], 'shared')).reason, /held on GitHub/, 'shared: a hold still stops');
  assert.deepEqual(judge(steering([], 'shared')), { ok: false, reason: 'BASE' }, 'shared and silent: as before, it waits');
  assert.equal(judge(steering([comment('octocat', `post ${POST_ID}: hold`, hoursAgo(5))])).ok, true, 'a line from before the post was queued does not count');
  assert.equal(judge(steering([comment('mallory', `post ${POST_ID}: hold`, hoursAgo(2))])).ok, true, 'a stranger changes nothing');

  const fresh = post({ queuedAt: hoursAgo(1) });
  const approve = comment('octocat', `post ${POST_ID}: Approved`, hoursAgo(0.5));
  assert.match(judge(steering([approve]), fresh).reason, /approved on GitHub by octocat/);
  assert.equal(judge(steering([approve]), fresh).ok, true);
  assert.equal(judge(steering([{ ...approve, edited: true }]), fresh).ok, false, 'an edited approval never passes');
  assert.deepEqual(judge(steering([approve], 'shared'), fresh), { ok: false, reason: 'BASE' }, 'shared: an approval never counts');
  assert.equal(judge(steering([approve, comment('octocat', `post ${POST_ID}: wait`, hoursAgo(0.2))]), fresh).ok, false, 'newest wins');
  assert.equal(judge(steering([approve]), { ...fresh, author: 'builder-b' }).ok, false, 'the author still never approves its own post');
  const human = resolve({ level: 'guided', checks: { publish: 'human' } }, 'file');
  assert.equal(judge(steering([]), post(), human).ok, false, 'publish: human waits for a listed login');
  assert.equal(judge(steering([approve]), fresh, human).ok, true);
  assert.equal(postSay(steering([approve]), { id: 'other', queuedAt: hoursAgo(9) }), undefined);
});

test('reading: off and inert make no GitHub call; a failed read is missing; a listed token is shared', async () => {
  assert.deepEqual(await readSteering({ state: 'off' }, { token: 't', slug: 'acme/app', fetcher: () => trap }), { setup: { state: 'off' } });
  assert.deepEqual((await readSteering({ state: 'inert', reason: 'r' }, { token: 't', slug: 'acme/app', fetcher: () => trap })).read, undefined);
  assert.equal((await readSteering(ON, { slug: 'acme/app', fetcher: () => trap })).read!.state, 'missing', 'no token');
  const c = comment('octocat', 'pickup: pause', hoursAgo(1));
  const calls: string[] = [];
  const ok = await readSteering(ON, { token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' }, '/repos/acme/app/issues/7/comments': [rawComment(c)] }, calls) });
  assert.equal(ok.read!.state, 'ok');
  assert.equal(pickupPause(ok)!.paused, true);
  assert.deepEqual(calls, ['/user', '/repos/acme/app/issues/7/comments?per_page=100&page=1']);
  const broken = await readSteering(ON, { token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' }, '/repos/acme/app/issues/7/comments': new Error('GitHub GET: 502') }) });
  assert.equal(broken.read!.state, 'missing');
  assert.match(broken.read!.reason!, /502/);
  const shared = await readSteering(ON, { token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login: 'OctoCat' }, '/repos/acme/app/issues/7/comments': [] }) });
  assert.equal(shared.read!.state, 'shared');
  const appCalls: string[] = [];
  const app = await readSteering(ON, {
    token: 'ghs_app',
    slug: 'acme/app',
    fetcher: () => fixtures({ '/installation/repositories?per_page=1': { total_count: 1, repositories: [] }, '/user': { login: 'OctoCat' }, '/repos/acme/app/issues/7/comments': [rawComment(c)] }, appCalls),
  });
  assert.equal(app.read!.state, 'ok', 'an App installation token reads the issue');
  assert.equal(pickupPause(app)!.paused, true);
  assert.deepEqual(appCalls, ['/installation/repositories?per_page=1', '/repos/acme/app/issues/7/comments?per_page=100&page=1'], 'and never calls /user');
});

test('setup: verified mode comes from main; no decisions issue is inert; main unknown fails closed only when the checkout has it on', () => {
  const { origin, clones: [a] } = makeRemote(1);
  void origin;
  writeFileSync(join(a!, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n  verified: false\n');
  assert.deepEqual(steerSetup(a!, () => ({ logins: CFG.logins, decisionsIssue: 9 })), { state: 'on', cfg: { logins: CFG.logins, decisionsIssue: 9 }, issue: 9 }, 'main on wins over a checkout that says off');
  assert.equal(steerSetup(a!, () => ({ logins: CFG.logins })).state, 'inert');
  assert.equal(steerSetup(a!).state, 'off', 'main has no humans key and the checkout is off');
  const lone = mkdtempSync(join(tmpdir(), 'lodestar-steer-'));
  writeFileSync(join(lone, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n  verified: true\n  decisions_issue: 3\n');
  assert.equal(steerSetup(lone).state, 'unknown', 'main never fetched, checkout on: fail closed');
  writeFileSync(join(lone, 'lodestar.yaml'), 'humans:\n  github: [octocat]\n');
  assert.equal(steerSetup(lone).state, 'off');
});

test('footer: nothing when off, one line when inert, shared or missing, and only the commands that apply', () => {
  const base = { posts: [post(), post({ id: '20261215T090000000Z-builder-a-ffff', state: 'approved' })], plans: ['OPP-0052'], heading: { pillars: ['governance' as const] }, paused: false, since: NOW - 24 * 3600_000, until: NOW };
  assert.equal(steerFooter(OFF, base), undefined);
  assert.match(steerFooter({ setup: { state: 'inert', reason: 'no issue set' } }, base)!.note!, /no issue set/);
  assert.equal(steerFooter(steering([], 'missing'), base)!.commands.length, 0);
  assert.match(steerFooter(steering([], 'missing'), base)!.steered[0]!, /^unconfirmed \(no GITHUB_TOKEN/);
  assert.equal(steerFooter(steering([], 'shared'), base)!.commands.length, 0);
  const ok = steerFooter(steering([comment('octocat', 'pickup: pause', hoursAgo(2)), comment('octocat', 'pickup: pause', hoursAgo(30))]), base)!;
  assert.deepEqual(ok.commands, [`post ${POST_ID}: hold`, 'plan OPP-0052: Approved', 'pickup: pause', 'heading: pillar=governance']);
  assert.equal(ok.steered.length, 1, 'only what was steered in the period');
  assert.match(ok.steered[0]!, /^`pickup: pause` by octocat \(https:/);
  assert.ok(steerFooter(steering([]), { ...base, paused: true })!.commands.includes('pickup: resume'));
  assert.ok(steerFooter(steering([]), { ...base, heading: {} })!.commands.includes('heading: pillar=PILLAR'), 'a placeholder that refuses if sent unedited');
  const many = Array.from({ length: 20 }, (_, i) => post({ id: `20261215T0800000${String(i).padStart(2, '0')}Z-builder-a-1a2b` }));
  const cut = steerFooter(steering([]), { ...base, posts: many })!;
  assert.equal(cut.commands.length, FOOTER_MAX);
  assert.match(cut.more!, /^15 more/);
});

test('report: the morning log ends with the reply commands, and says nothing of them when off', () => {
  const input = (over: Partial<WarInput> = {}): WarInput => ({ mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [post()], prs: [], apps: [], warnings: [], ...over });
  const policy = resolve({ level: 'autopilot' }, 'file');
  const off = renderReport([buildReport(input(), policy, new Set())]);
  assert.doesNotMatch(off, /steer/i);
  const s = steering([comment('octocat', 'pickup: pause', hoursAgo(2))]);
  const on = buildReport(input(), policy, new Set(), { steering: s });
  assert.equal(on.needsYou[0]!.what, 'agent pickup is paused on GitHub');
  const text = renderReport([on]);
  assert.match(text, /\*\*Next up\*\*[\s\S]*\*\*Reply on #7 to steer\*\*\n- Steered since the last log: `pickup: pause` by octocat[^\n]*\n- `post 20261215T080000000Z-builder-a-1a2b: hold`\n- `pickup: resume`/);
  const unknown = buildReport(input(), policy, new Set(), { steering: steering([], 'missing'), headingUnknown: 'no GITHUB_TOKEN is set' });
  assert.match(renderReport([unknown]), /Course: unknown \(no GITHUB_TOKEN is set\); it selects nothing/);
  assert.match(renderReport([unknown]), /Steered since the last log: unconfirmed/);
});

test('answers: fixed words only, starting `lodestar:`, never a login, an id or the comment text', () => {
  const routes: Route[] = [
    { kind: 'post', id: POST_ID, approve: true },
    { kind: 'post', id: POST_ID, approve: false },
    { kind: 'pickup', pause: true },
    { kind: 'pickup', pause: false },
    { kind: 'heading', heading: { milestones: ['secret-launch'] } },
    { kind: 'heading', heading: null },
    { kind: 'plan', opp: 'OPP-0052', approve: true },
    { kind: 'plan', opp: 'OPP-0052', approve: false },
    { kind: 'order', opp: 'OPP-0052', approve: true },
    { kind: 'order', opp: 'OPP-0052', approve: false },
    { kind: 'release', sha: 'a'.repeat(40), approve: true },
    { kind: 'release', sha: 'a'.repeat(40), approve: false },
    { kind: 'pi', id: 'PI-01', approve: true },
    { kind: 'pi', id: 'PI-01', approve: false },
    { kind: 'sprint', id: 'SPRINT-01', approve: true },
    { kind: 'sprint', id: 'SPRINT-01', approve: false },
  ];
  const texts = [answerText({ comment: 42, outcome: 'not listed' })];
  for (const r of routes) {
    texts.push(answerText({ comment: 42, lines: [{ text: 'IGNORED TEXT octocat', outcome: 'carried', command: routeName(r) }] }));
    for (const why of Object.keys(REFUSALS) as (keyof typeof REFUSALS)[]) texts.push(answerText({ comment: 42, lines: [{ text: 'IGNORED TEXT', outcome: 'refused', command: routeName(r), why }] }));
  }
  for (const why of Object.keys(REFUSALS) as (keyof typeof REFUSALS)[]) texts.push(answerText({ comment: 42, lines: [{ text: 'x', outcome: 'refused', why }] }));
  const vocabulary = /^lodestar: [a-z0-9 :;,.()-]+$/;
  for (const t of texts) {
    assert.match(t, vocabulary, t);
    assert.doesNotMatch(t, /IGNORED|octocat|secret|OPP-|builder|20261215|https?:/i, t);
  }
  assert.equal(new Set(texts).size, texts.length - 0, 'every template is distinct');
});

test('pull plan: one receipt per new command comment, answers capped, strangers answered once, no text kept for them', () => {
  const live = { posts: [post()], ids: [POST_ID], plans: new Set(['OPP-0052']) };
  const cs = [
    comment('octocat', 'good morning', hoursAgo(9)),
    comment('octocat', `pickup: pause\npost ${POST_ID}: hold\nplan OPP-0052: Approved\nplan OPP-0099: Approved`, hoursAgo(3)),
    comment('octocat', 'heading: type=build', hoursAgo(2), true),
    comment('octocat', `post ${POST_ID}: Approved`, hoursAgo(5)),
    ...Array.from({ length: 12 }, (_, i) => comment(i % 2 ? 'mallory' : 'eve', 'pickup: resume', hoursAgo(1 - i / 100))),
  ];
  const plan = planPull(read(cs) as SteerRead & { state: 'ok' }, live, new Set(), hoursAgo(0));
  assert.equal(plan.receipts.length, 15, 'the chat comment gets nothing');
  const [first, edited, early] = [plan.receipts.find((r) => r.comment === cs[1]!.id)!, plan.receipts.find((r) => r.comment === cs[2]!.id)!, plan.receipts.find((r) => r.comment === cs[3]!.id)!];
  assert.deepEqual(first.lines!.map((l) => [l.outcome, l.command, l.why]), [
    ['carried', 'pickup: pause', undefined],
    ['carried', 'post: hold', undefined],
    ['carried', 'plan: approved', undefined],
    ['refused', 'plan: approved', 'unknownId'],
  ]);
  assert.equal(edited.lines![0]!.why, 'edited');
  assert.equal(early.lines![0]!.why, 'beforeAnchor');
  const strangers = plan.receipts.filter((r) => r.outcome === 'not listed');
  for (const r of strangers) assert.deepEqual(Object.keys(r).sort(), ['answer', 'at', 'comment', 'outcome'], 'no login, text or url for a stranger');
  assert.equal(strangers.filter((r) => r.answer?.result === 'pending').length, 2, 'one answer per stranger per run');
  assert.ok(plan.receipts.filter((r) => r.answer?.result === 'pending').length <= MAX_ANSWERS);
  const again = planPull(read(cs) as SteerRead & { state: 'ok' }, live, new Set(plan.receipts.map((r) => r.comment)), hoursAgo(0));
  assert.equal(again.receipts.length, 0, 'idempotent: answered comments are skipped');
  const shared = planPull(read(cs, 'shared') as SteerRead & { state: 'shared' }, live, new Set(), hoursAgo(0));
  assert.ok(shared.receipts.every((r) => !r.answer), 'shared credentials: no answers');
  assert.deepEqual(judgeComment(comment('octocat', 'pickup: resume', hoursAgo(1)), 'shared', live).map((l) => l.why), ['shared']);
  const finished = judgeComment(comment('octocat', `post ${POST_ID}: hold`, hoursAgo(1)), 'ok', { ...live, posts: [post({ state: 'published' })] });
  assert.equal(finished[0]!.why, 'unknownId');
});

test('steer pull: refuses when off, writes the receipt before answering, never answers twice, records a failed answer', async () => {
  assert.match(pullRefusal(OFF)!, /verified mode is off/);
  assert.match(pullRefusal({ setup: { state: 'inert', reason: 'no issue' } })!, /no issue; nothing is read/);
  assert.match(pullRefusal(steering([], 'missing'))!, /can't be read/);
  await assert.rejects(steerPull('/nonexistent', { id: 'builder-a', role: 'builder' }, OFF, { plans: new Set() }), /verified mode is off/);

  const { clones: [a] } = makeRemote(1);
  hello(a!, 'builder', 'builder-a');
  const agent: Agent = { id: 'builder-a', role: 'builder' };
  const queued = queuePost(a!, agent, { channel: 'linkedin', body: 'hello' });
  const after = new Date(Date.parse(queued.queuedAt) + 1000).toISOString();
  const cs = [comment('octocat', `post ${queued.id}: hold`, after, false, 501), comment('mallory', 'pickup: resume', after, false, 502)];
  const s = steering(cs);
  const seen: { path: string; body: unknown; receipts: string[] }[] = [];
  const poster = async (path: string, body: unknown) => {
    seen.push({ path, body, receipts: fetchBus(a!).list(RECEIPT_DIR) });
    if (seen.length === 2) throw new Error('GitHub POST: 403');
    return {};
  };
  const dry = await steerPull(a!, agent, s, { dryRun: true, poster, plans: new Set() });
  assert.equal(dry.receipts.length, 2);
  assert.equal(fetchBus(a!).list(RECEIPT_DIR).length, 0, 'a dry run writes nothing');
  assert.equal(seen.length, 0, 'and posts nothing');

  const r = await steerPull(a!, agent, s, { poster, plans: new Set() });
  assert.equal(r.receipts.length, 2);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0]!.path, '/repos/acme/app/issues/7/comments');
  for (const x of seen) assert.equal(x.receipts.length, 2, 'every receipt is on the bus before any answer is posted');
  assert.match((seen[0]!.body as { body: string }).body, /^lodestar: carried post: hold \(comment 501\)/);
  assert.match((seen[1]!.body as { body: string }).body, /^lodestar: only a listed account can steer; nothing changed/);
  const view = fetchBus(a!);
  const stored = view.list(RECEIPT_DIR).map((p) => view.readJson<Receipt>(p)!);
  assert.deepEqual(stored.map((x) => [x.comment, x.answer?.result]).sort(), [
    [501, 'posted'],
    [502, 'failed'],
  ]);
  for (const p of view.list(RECEIPT_DIR)) assert.match(p, /^steer\/\d{8}T\d{9}Z-50[12]\.json$/, 'a stamp and the comment id only');

  const rerun = await steerPull(a!, agent, s, { poster, plans: new Set() });
  assert.equal(rerun.receipts.length, 0);
  assert.equal(seen.length, 2, 'a rerun posts nothing: the failed answer is not retried');
});

test('receipts are never evidence: a forged receipt pauses nothing and holds nothing', async () => {
  const { clones: [a] } = makeRemote(1);
  hello(a!, 'builder', 'builder-f');
  const forged = { comment: 9, at: hoursAgo(1), login: 'octocat', lines: [{ text: 'pickup: pause', outcome: 'carried', command: 'pickup: pause' }] };
  transact(a!, 'forge', identityOf({ id: 'builder-f', role: 'builder' }), () => [{ path: `${RECEIPT_DIR}/20261215T000000000Z-9.json`, content: JSON.stringify(forged) }]);
  assert.equal(fetchBus(a!).list(RECEIPT_DIR).length, 1);
  // Every deciding function takes what was read from GitHub, never a bus view.
  const s = steering([]);
  assert.equal(pickupPause(s)!.paused, false);
  assert.deepEqual(steeredHeading(s, () => ({ heading: {}, source: 'none' })), { current: { heading: {}, source: 'none' } });
  assert.equal(postSay(s, post()), undefined);
});

test('CLI wiring: with verified mode and a decisions issue but no token, pickup pauses, the heading is unknown, steer pull refuses; off, nothing changes; never a network call', async () => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const tsx = import.meta.resolve('tsx');
  const { clones: [a] } = makeRemote(1);
  hello(a!, 'builder', 'builder-a');
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-steer-nofetch-'));
  const log = join(dir, 'fetched');
  const stub = join(dir, 'nofetch.mjs');
  writeFileSync(stub, `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async (u) => { appendFileSync(${JSON.stringify(log)}, String(u) + '\\n'); throw new Error('no network in this test'); };\n`);
  const run = (args: string[]) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ['--import', tsx, '--import', stub, cli, ...args], { cwd: a!, env: { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder', GITHUB_TOKEN: '', GITHUB_REPOSITORY: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      const err = e as { status: number; stdout?: string; stderr?: string };
      return { code: err.status, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
    }
  };
  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy: { level: autopilot }\n');
  assert.doesNotMatch(run(['next']).out, /PAUSED/);
  assert.match(run(['steer', 'pull']).out, /verified mode is off/);
  assert.doesNotMatch(run(['report']).out, /steer/i, 'off: no footer');

  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy: { level: autopilot }\nhumans:\n  github: [octocat]\n  verified: true\n');
  assert.doesNotMatch(run(['next']).out, /PAUSED/, 'no decisions issue: inert, pickup as before');
  assert.match(run(['report']).out, /Steering by reply\*\*\n- steering by reply is off: verified mode is on but humans\.decisions_issue is not set/);

  writeFileSync(join(a!, 'lodestar.yaml'), 'autonomy: { level: autopilot }\nhumans:\n  github: [octocat]\n  verified: true\n  decisions_issue: 7\n');
  // Verified mode is on in this checkout only: main has no lodestar.yaml to prove, so the policy
  // doesn't count and pickup waits before steering is consulted (OPP-0120, decision 0071).
  assert.match(run(['next']).out, /^WAIT: main has no lodestar\.yaml.*not proven/);
  const claim = run(['claim', 'OPP-0001']);
  assert.notEqual(claim.code, 0);
  assert.match(claim.out, /main has no lodestar\.yaml.*not proven/);
  assert.match(run(['heading']).out, /^heading: unknown \(no GITHUB_TOKEN is set/);
  const pull = run(['steer', 'pull']);
  assert.notEqual(pull.code, 0);
  assert.match(pull.out, /can't be read \(no GITHUB_TOKEN/);
  assert.match(run(['report']).out, /Steered since the last log: unconfirmed/);
  assert.equal(existsSync(log), false, 'no GitHub call was made');
});

test('repository pin (OPP-0136): a GITHUB_REPOSITORY or remote naming another repository leaves steering unread, so pickup pauses', async () => {
  const PINNED = { ...ON, cfg: { ...CFG, repository: 'acme/app' } };
  let opened = 0;
  const factory = () => {
    opened++;
    return trap;
  };
  for (const seen of [{ env: 'fork/app', origin: 'acme/app' }, { env: null, origin: 'fork/app', remote: 'origin' }]) {
    const s = await readSteering(PINNED, { token: 't', seen, fetcher: factory });
    assert.equal(s.read!.state, 'missing');
    assert.match(s.read!.reason!, /humans\.repository pins acme\/app.*names fork\/app/);
    assert.equal(pickupPause(s)!.paused, true, 'fail closed: an unread issue pauses pickup');
  }
  assert.equal(opened, 0, 'no GitHub call on a mismatch');

  const calls: string[] = [];
  const ok = await readSteering(PINNED, {
    token: 't',
    seen: { env: 'Acme/App', origin: null },
    fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' }, '/repos/acme/app/issues/7/comments': [] }, calls),
  });
  assert.equal(ok.read!.state, 'ok');
  assert.equal(ok.read!.slug, 'acme/app', 'the pinned repository is read');
  assert.ok(calls.some((c) => c.startsWith('/repos/acme/app/issues/7/comments')));
});

// ---------------------------------------------------------------------------------------------
// Short post handles (OPP-0133, decision 0067)

/** A second post id whose handle collides with POST_ID's (found by search, fixed here). */
const TWIN = '20261215T090000208Z-builder-c-3b1d';
const H = 'eef3aa';

test('handles: 6 hex of sha256(id), either case, never a post id; malformed handles refused; the full id unchanged', () => {
  assert.equal(postHandle(POST_ID), H);
  assert.equal(postHandle(TWIN), H, 'the fixture twin collides');
  assert.ok(!POST_ID_RE.test(H) && HANDLE.test(H) && !HANDLE.test(POST_ID), 'a handle can never be read as a post id');
  const r = (x: string) => parseLine(x, 0);
  assert.deepEqual(r(`post ${H}: hold`)?.route, { kind: 'post', handle: H, approve: false });
  assert.deepEqual(r('post EEF3AA: Approved')?.route, { kind: 'post', handle: H, approve: true }, 'a phone-capitalized handle is folded');
  assert.deepEqual(r(`post ${POST_ID}: hold`)?.route, { kind: 'post', id: POST_ID, approve: false }, 'the full id parses as before');
  assert.equal(r(`post ${POST_ID.toUpperCase()}: hold`)?.refused, 'postId', 'the full id stays case-sensitive');
  for (const bad of ['post eef3a: hold', 'post eef3aa1: hold', 'post eef3ag: hold', 'post eef3aa-x: hold']) assert.equal(r(bad)?.refused, 'postId', bad);
  assert.equal(r(`post ${H} junk: hold`)?.refused, 'grammar');
  assert.equal(r(`post ${H}: ${'x'.repeat(MAX_LINE)}`)?.refused, 'long', 'the same 200-character bound');
  assert.equal(routeName({ kind: 'post', handle: H, approve: true }), 'post: approved');
});

test('handles: resolved against every post id on the bus, malformed records included; none or many never resolve to one', () => {
  const handle = { kind: 'post' as const, handle: H, approve: false };
  assert.deepEqual(resolvePostRef(handle, [POST_ID]), { ids: [POST_ID], ambiguous: false });
  assert.deepEqual(resolvePostRef(handle, [POST_ID, TWIN]), { ids: [POST_ID, TWIN], ambiguous: true });
  assert.deepEqual(resolvePostRef(handle, []), { refused: 'unknownId' });
  assert.deepEqual(resolvePostRef(handle, undefined), { refused: 'unknownId' }, 'no list: a handle never counts');
  assert.deepEqual(resolvePostRef({ kind: 'post', handle: 'abcdef', approve: false }, [POST_ID]), { refused: 'unknownId' });
  assert.deepEqual(resolvePostRef({ kind: 'post', id: POST_ID, approve: true }, undefined), { ids: [POST_ID], ambiguous: false }, 'a full id needs no list');
  assert.deepEqual(postIdsOf([`posts/${POST_ID}.json`, `posts/${TWIN}.json`, 'posts/junk.json', `posts/x/${TWIN}.json`], []), [POST_ID, TWIN], 'every file name shaped like a post id, readable or not');

  // On a real bus: the twin's record is malformed, so listPosts drops it, but it still makes the handle ambiguous.
  const { clones: [a] } = makeRemote(1);
  hello(a!, 'builder', 'builder-a');
  transact(a!, 'fixture posts', identityOf({ id: 'builder-a', role: 'builder' }), () => [
    { path: `posts/${POST_ID}.json`, content: JSON.stringify(post()) },
    { path: `posts/${TWIN}.json`, content: '{ not json' },
  ]);
  const ids = busPostIds(fetchBus(a!));
  assert.deepEqual(ids, [POST_ID, TWIN]);
  const live = { posts: [post()], ids, plans: new Set<string>() };
  const at = hoursAgo(1);
  assert.deepEqual(judgeComment(comment('octocat', `post ${H}: Approved`, at), 'ok', live).map((l) => l.why), ['ambiguous']);
  assert.deepEqual(judgeComment(comment('octocat', `post ${H}: hold`, at), 'ok', live).map((l) => l.why), ['ambiguousHold']);
  assert.deepEqual(judgeComment(comment('octocat', `post ${H}: hold`, at), 'ok', { ...live, posts: [], ids: [TWIN] }).map((l) => l.why), ['unknownId'], 'the only match is unreadable');
  assert.equal(postName(POST_ID, ids), POST_ID, 'the log prints the full id when a malformed record shares the handle');
});

test('handles: a hold or an approval by handle works as the full id does, under every 0050 rule', () => {
  const policy = resolve({ level: 'autopilot', checks: { publish: 'hold' }, hold_hours: { publish: 2 } }, 'file');
  const agent: Agent = { id: 'builder-b', role: 'builder' };
  const base = () => ({ ok: false, reason: 'BASE' });
  const judge = (s: Steering, p = post(), postIds: string[] = [POST_ID]) => steeredPublish(s, { policy, config: DEFAULT_PUBLISH, agent, post: p, postIds, now: NOW }, base);

  const hold = comment('octocat', `post ${H}: hold`, hoursAgo(2));
  assert.match(judge(steering([hold])).reason, /held on GitHub/);
  assert.match(judge(steering([{ ...hold, edited: true }], 'shared')).reason, /held on GitHub/, 'a hold by handle counts edited and shared');
  assert.equal(judge(steering([comment('octocat', 'post EEF3AA: hold', hoursAgo(2))])).ok, false, 'either case');
  assert.equal(judge(steering([comment('octocat', `post ${H}: hold`, hoursAgo(5))])).ok, true, 'written before the post was queued: does not count');
  assert.equal(judge(steering([comment('mallory', `post ${H}: hold`, hoursAgo(2))])).ok, true, 'a stranger changes nothing');
  assert.equal(judge(steering([comment('octocat', 'post abcdef: hold', hoursAgo(2))])).ok, true, 'no match: nothing changes');
  assert.equal(postSay(steering([hold]), post()), undefined, 'no id list: a handle line never counts');

  const fresh = post({ queuedAt: hoursAgo(1) });
  const approve = comment('octocat', `post ${H}: Approved`, hoursAgo(0.5));
  assert.match(judge(steering([approve]), fresh).reason, /approved on GitHub by octocat/);
  assert.equal(judge(steering([{ ...approve, edited: true }]), fresh).ok, false, 'an edited approval never passes');
  assert.deepEqual(judge(steering([approve], 'shared'), fresh), { ok: false, reason: 'BASE' }, 'shared: never');
  assert.equal(judge(steering([approve]), { ...fresh, author: 'builder-b' }).ok, false, 'the author never approves its own post');
  assert.equal(judge(steering([approve]), { ...fresh, queuedAt: hoursAgo(0.2) }).ok, false, 'an approval before the post was queued does not count');
  assert.equal(judge(steering([comment('mallory', `post ${H}: Approved`, hoursAgo(0.5))]), fresh).ok, false);

  // Newest wins across the two spellings.
  const idHold = comment('octocat', `post ${POST_ID}: hold`, hoursAgo(0.2));
  assert.match(judge(steering([approve, idHold]), fresh).reason, /held on GitHub/, 'handle approval, then a newer full-id hold: held');
  const olderIdHold = comment('octocat', `post ${POST_ID}: hold`, hoursAgo(0.8));
  assert.equal(judge(steering([olderIdHold, approve]), fresh).ok, true, 'full-id hold, then a newer handle approval: approved');
  const idApprove = comment('octocat', `post ${POST_ID}: Approved`, hoursAgo(0.8));
  assert.match(judge(steering([idApprove, approve, comment('octocat', `post ${H}: wait`, hoursAgo(0.1))]), fresh).reason, /held on GitHub/, 'full-id approval, then a newer handle hold: held');
});

test('handles: ambiguity never releases a hold and never approves; a handle cannot move to a newer post', () => {
  const policy = resolve({ level: 'autopilot', checks: { publish: 'hold' }, hold_hours: { publish: 2 } }, 'file');
  const agent: Agent = { id: 'builder-b', role: 'builder' };
  const base = () => ({ ok: false, reason: 'BASE' });
  const judge = (s: Steering, p: QueuedPost, postIds: string[]) => steeredPublish(s, { policy, config: DEFAULT_PUBLISH, agent, post: p, postIds, now: NOW }, base);

  // A human holds the post by handle; afterwards someone writes a colliding record. The original stays held.
  const hold = comment('octocat', `post ${H}: hold`, hoursAgo(2));
  assert.match(judge(steering([hold]), post(), [POST_ID]).reason, /held on GitHub/);
  assert.match(judge(steering([hold]), post(), [POST_ID, TWIN]).reason, /held on GitHub/, 'the collision does not release the hold');
  const twin = post({ id: TWIN, queuedAt: hoursAgo(1) });
  assert.equal(postSay(steering([hold]), twin, [POST_ID, TWIN]), undefined, 'the twin queued after the line: the anchor keeps it out');
  const earlyTwin = post({ id: TWIN, queuedAt: hoursAgo(3) });
  assert.match(judge(steering([hold]), earlyTwin, [POST_ID, TWIN]).reason, /held on GitHub/, 'an ambiguous hold holds every waiting match');

  // An ambiguous approval approves nothing, and does not override an earlier hold.
  const fresh = post({ queuedAt: hoursAgo(1) });
  const approve = comment('octocat', `post ${H}: Approved`, hoursAgo(0.5));
  assert.equal(judge(steering([approve]), fresh, [POST_ID]).ok, true);
  assert.deepEqual(judge(steering([approve]), fresh, [POST_ID, TWIN]).ok, false, 'ambiguous: not approved');
  assert.match(judge(steering([comment('octocat', `post ${H}: hold`, hoursAgo(0.8)), approve]), fresh, [POST_ID, TWIN]).reason, /held on GitHub/, 'the hold stands');

  // The wrong-post case: the handle named a post that was published; a new queued post shares it.
  const newer = post({ id: TWIN, queuedAt: hoursAgo(1) });
  assert.equal(judge(steering([approve]), newer, [POST_ID, TWIN]).ok, false, 'the newer post is not approved by a handle that also names the published one');
  const live = { posts: [post({ state: 'published' }), newer], ids: [POST_ID, TWIN], plans: new Set<string>() };
  assert.deepEqual(judgeComment(approve, 'ok', live).map((l) => l.why), ['ambiguous']);
  assert.deepEqual(judgeComment(comment('octocat', `post ${H}: hold`, hoursAgo(0.5)), 'ok', { ...live, ids: [POST_ID] }).map((l) => l.why), ['unknownId'], 'a unique handle of a post no longer waiting');
});

test('handles in steer pull: carried for a unique match, refused in fixed words otherwise', () => {
  const live = { posts: [post()], ids: [POST_ID], plans: new Set<string>() };
  assert.deepEqual(judgeComment(comment('octocat', `post ${H}: hold\npost EEF3AA: Approved`, hoursAgo(1)), 'ok', live).map((l) => [l.outcome, l.command, l.why]), [
    ['carried', 'post: hold', undefined],
    ['carried', 'post: approved', undefined],
  ]);
  assert.deepEqual(judgeComment(comment('octocat', `post ${H}: hold`, hoursAgo(5)), 'ok', live).map((l) => l.why), ['beforeAnchor']);
  assert.deepEqual(judgeComment(comment('octocat', `post ${H}: Approved`, hoursAgo(1), true), 'ok', live).map((l) => l.why), ['edited']);
  assert.deepEqual(judgeComment(comment('octocat', 'post abcdef: hold', hoursAgo(1)), 'ok', live).map((l) => l.why), ['unknownId']);
  const held = answerText({ comment: 9, lines: [{ text: 'x', outcome: 'refused', command: 'post: hold', why: 'ambiguousHold' }] });
  assert.equal(held, 'lodestar: refused post: hold: the handle matches more than one post, so every waiting match is held; use the full id (comment 9); the next log confirms it');
  const approved = answerText({ comment: 9, lines: [{ text: 'x', outcome: 'refused', command: 'post: approved', why: 'ambiguous' }] });
  assert.match(approved, /so nothing is approved; use the full id, nothing changed/);
});

test('handles in the log: the footer and the needs-you line print the handle when it is unique, the full id otherwise', () => {
  const base = { posts: [post()], plans: [], heading: { pillars: ['governance' as const] }, paused: false, since: NOW - 24 * 3600_000, until: NOW };
  assert.equal(steerFooter(steering([]), { ...base, postIds: [POST_ID] })!.commands[0], `post ${H}: hold`);
  assert.equal(steerFooter(steering([]), { ...base, postIds: [POST_ID, TWIN] })!.commands[0], `post ${POST_ID}: hold`, 'two posts share it');
  assert.equal(steerFooter(steering([]), base)!.commands[0], `post ${POST_ID}: hold`, 'no id list: the full id');

  const input: WarInput = { mode: 'live', source: 'acme/app', now: NOW, me: null, opportunities: [], agents: [], claims: [], messages: [], events: [], posts: [post()], prs: [], apps: [], warnings: [] };
  const policy = resolve({ level: 'autopilot', checks: { publish: 'hold' } }, 'file');
  const on = buildReport(input, policy, new Set(), { steering: steering([]), postIds: [POST_ID] });
  assert.equal(on.needsYou[0]!.what, `post ${POST_ID} (handle ${H}) to linkedin`);
  assert.match(renderReport([on]), new RegExp(`- \`post ${H}: hold\``));
  assert.equal(buildReport(input, policy, new Set(), { steering: steering([]), postIds: [POST_ID, TWIN] }).needsYou[0]!.what, `post ${POST_ID} to linkedin`);
  assert.equal(buildReport(input, policy, new Set(), { postIds: [POST_ID] }).needsYou[0]!.what, `post ${POST_ID} to linkedin`, 'steering off: no handle');
});

test('send hold (decision 0069): a hold since queuing stops an approved post; only an unedited ok approval releases it', () => {
  const approved = post({ state: 'approved', queuedAt: hoursAgo(4), decidedAt: hoursAgo(2), decidedBy: 'builder-b' } as Partial<QueuedPost>);
  const ids = [POST_ID];
  const held = (s: Steering, p: QueuedPost = approved, i: string[] | undefined = ids) => sendHold(s, p, i);
  // Off, inert, silence, and a post not at the send step: nothing to say.
  assert.equal(held(OFF), undefined);
  assert.equal(held({ setup: { state: 'inert', reason: 'x' } }), undefined);
  assert.equal(held(steering([])), undefined);
  const hold = comment('octocat', `post ${POST_ID}: hold`, hoursAgo(1));
  assert.equal(held(steering([hold]), post({ state: 'queued' })), undefined, 'a queued post is the publish check\'s');
  // (a) a hold written after queuing but before the approval: it raced the approval, and still holds.
  const raced = comment('octocat', `post ${POST_ID}: hold`, hoursAgo(3));
  const v = held(steering([raced]))!;
  assert.equal(v.ok, false);
  assert.match(v.reason, /^held on GitHub: `post .*` by octocat \(https:\/\/github\.com\/acme\/app\/issues\/7#issuecomment-\d+\), so it is not sent/);
  assert.match(v.reason, /unedited comment line `post 20261215T080000000Z-builder-a-1a2b: Approved` on issue #7 releases it/);
  // (b) a hold written after the approval.
  assert.equal(held(steering([hold]))!.ok, false);
  // (c) ok: an unedited Approved newer than the hold sends.
  const approve = comment('octocat', `post ${POST_ID}: Approved`, hoursAgo(0.5));
  assert.equal(held(steering([hold, approve])), undefined);
  // (d) shared, or an edited Approved: the hold stands, and the words say what ends it.
  const shared = held(steering([hold, approve], 'shared'))!;
  assert.equal(shared.ok, false);
  assert.match(shared.reason, /an approval can't count and rejecting on the bus is refused in verified mode: the hold stands until verified mode is turned off/);
  assert.doesNotMatch(shared.reason, /releases it/);
  assert.equal(held(steering([hold, comment('octocat', `post ${POST_ID}: Approved`, hoursAgo(0.5), true)]))!.ok, false, 'an edited approval does not count');
  // An edited hold still holds, and a hold under shared holds.
  assert.equal(held(steering([comment('octocat', `post ${POST_ID}: hold`, hoursAgo(1), true)]))!.ok, false);
  assert.equal(held(steering([hold], 'shared'))!.ok, false);
  // (e) handles: a hold by handle holds; an ambiguous handle's hold holds every match; its approval releases nothing.
  assert.equal(held(steering([comment('octocat', `post ${H}: hold`, hoursAgo(1))]))!.ok, false);
  assert.equal(sendHold(steering([comment('octocat', `post ${H}: hold`, hoursAgo(1))]), approved, undefined), undefined, 'no id list: a handle line never counts');
  const twin = post({ id: TWIN, state: 'approved', queuedAt: hoursAgo(4) });
  const ambHold = comment('octocat', `post ${H}: hold`, hoursAgo(1));
  assert.equal(held(steering([ambHold]), approved, [POST_ID, TWIN])!.ok, false);
  assert.equal(held(steering([ambHold]), twin, [POST_ID, TWIN])!.ok, false);
  assert.equal(held(steering([hold, comment('octocat', `post ${H}: Approved`, hoursAgo(0.5))]), approved, [POST_ID, TWIN])!.ok, false, 'an ambiguous approval does not release');
  assert.equal(held(steering([hold, comment('octocat', `post ${H}: Approved`, hoursAgo(0.5))]), approved, [POST_ID]), undefined, 'a unique handle approval does');
  // (f) a hold written before queuedAt is ignored; (g) a login not listed is ignored.
  assert.equal(held(steering([comment('octocat', `post ${POST_ID}: hold`, hoursAgo(5))])), undefined);
  assert.equal(held(steering([comment('mallory', `post ${POST_ID}: hold`, hoursAgo(1))])), undefined);
  // Unreadable (no token, failed read, setup unknown): refused, fail closed, and says the next run tries again.
  const missing = held(steering([], 'missing'))!;
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /^not sent: no GITHUB_TOKEN is set\. verified mode is on .* The next run tries again$/);
  assert.doesNotMatch(missing.reason, /^held/);
  const unknown: Steering = { setup: { state: 'unknown', reason: 'main unreadable' }, read: { issue: 0, state: 'missing', reason: 'whether verified mode is on is unknown (main unreadable)', logins: new Set(), comments: [] } };
  assert.match(held(unknown)!.reason, /^not sent: whether verified mode is on is unknown/);
});

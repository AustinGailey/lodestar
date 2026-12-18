/**
 * OPP-0158 (decision 0077): the publish check with steering on, from a checkout whose lodestar.yaml
 * has verified mode off while main has it on (a worktree cut before main turned it on). Paired with
 * the real base (`publishInVerified` over `approveVerdict`), never a stub, and compared with the
 * same call from a checkout that has verified mode on, with the inputs the CLI builds there.
 * Fixtures only: every `Steering` comes from the real `readSteering` with an injected fetcher
 * (two are built by hand and say so), and a checkout is a temp folder holding a lodestar.yaml.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from '../src/bus/agents.ts';
import type { QueuedPost } from '../src/bus/posts.ts';
import { resolve, type Policy, type Verdict } from '../src/autonomy/policy.ts';
import { DEFAULT_PUBLISH, type LegalGate, type PublishConfig } from '../src/publish/config.ts';
import { approveVerdict } from '../src/publish/rules.ts';
import { publishInVerified, sharedCredentialReason, VERIFIED_NOTE, type Fetcher, type VerifiedConfig } from '../src/autonomy/verified.ts';
import { INERT_REASON, readSteering, sendHold, steeredPublish, type SteerEnv, type SteerSetup, type Steering } from '../src/autonomy/steer.ts';

delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

// The fetch trap: nothing in this file may reach the network. Every GitHub read goes through a fixture `Fetcher`.
const realFetch = globalThis.fetch;
const fetched: string[] = [];
globalThis.fetch = (async (u: unknown) => {
  fetched.push(String(u));
  throw new Error(`no network in these tests (${String(u)})`);
}) as typeof fetch;
test.after(() => {
  globalThis.fetch = realFetch;
});

const NOW = Date.parse('2026-12-15T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const CFG: VerifiedConfig = { logins: new Set(['octocat']), decisionsIssue: 7 };
const ON: SteerSetup = { state: 'on', cfg: CFG, issue: 7 };
const UNKNOWN: SteerSetup = { state: 'unknown', reason: 'main could not be fetched (offline)' };
const COMMENTS = '/repos/acme/app/issues/7/comments';
const COMMENT_URL = 'https://github.com/acme/app/issues/7#issuecomment-41';

const POST_ID = '20261215T080000000Z-builder-a-1a2b';
const post = (over: Partial<QueuedPost> = {}): QueuedPost => ({ id: POST_ID, author: 'builder-a', theater: 'social', channel: 'linkedin', body: 'hi', state: 'queued', queuedAt: hoursAgo(4), ...over });
/** Queued 1h ago: inside a 2h or 3h window. */
const INSIDE = post({ queuedAt: hoursAgo(1) });
/** Queued 4h ago: every window in this file has elapsed. */
const ELAPSED = post();

const AGENT: Agent = { id: 'builder-b', role: 'builder' };
/** A bus identity with the human role, registered as one. */
const BUS_HUMAN: Agent = { id: 'human-1', role: 'human' };
const BUS_HUMANS = new Set([BUS_HUMAN.id]);
/** An id that declares the human role and is not registered as a human. */
const UNREGISTERED: Agent = { id: 'human-9', role: 'human' };
/** The post's author, as a builder and declaring the human role. */
const AUTHOR: Agent = { id: 'builder-a', role: 'builder' };
const AUTHOR_AS_HUMAN: Agent = { id: 'builder-a', role: 'human' };

const HOLD = resolve({ level: 'autopilot', checks: { publish: 'hold' }, hold_hours: { publish: 2 } }, 'file');
const HUMAN = resolve({ level: 'guided', checks: { publish: 'human' } }, 'file');
const AUTO = resolve({ level: 'autopilot', checks: { publish: 'auto' } }, 'file');
const windowOf = (hours: number, config: PublishConfig = DEFAULT_PUBLISH): PublishConfig => ({ ...config, holdHours: { default: hours } });
const legalGate = (gate: LegalGate, config: PublishConfig = DEFAULT_PUBLISH): PublishConfig => ({ ...config, legal: { gate, humanKinds: [] } });
const passedBy = (by: string, p: QueuedPost): QueuedPost => ({ ...p, legal: { verdict: 'pass', by, at: hoursAgo(0.75) } });

/** A checkout: a temp folder whose lodestar.yaml has verified mode on or off. */
function checkout(verified: boolean): string {
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-steer-stale-'));
  writeFileSync(join(repo, 'lodestar.yaml'), `humans:\n  github: [octocat]\n  verified: ${verified}\n  decisions_issue: 7\n`);
  return repo;
}
const CHECKOUT_ON = checkout(true);
const CHECKOUT_OFF = checkout(false);

/** Every GitHub path any fixture fetcher in this file was asked for. */
const githubCalls: string[] = [];
/** A fetcher over fixed answers; throws for anything else. */
function fixtures(routes: Record<string, unknown>): Fetcher {
  return async (path) => {
    githubCalls.push(path);
    const key = path.replace(/[?&]per_page=100&page=\d+$/, '');
    if (!(key in routes)) throw new Error(`GitHub GET ${key}: 404 Not Found`);
    return routes[key];
  };
}
/** A fetcher factory that must never be called. */
const never = (): Fetcher => {
  githubCalls.push('fetcher made');
  return async (path) => {
    githubCalls.push(path);
    throw new Error(`unexpected GitHub call ${path}`);
  };
};

const line = (text: string, at = hoursAgo(0.5)) => [{ id: 41, user: { login: 'octocat' }, body: text, created_at: at, updated_at: at }];
const env = (login: string, comments: unknown[]): SteerEnv => ({ token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login }, [COMMENTS]: comments }) });
/** The reads, each built by the real `readSteering`. `lodestar-bot` is the agents' own account; `octocat` is the listed login. */
async function read(state: 'ok' | 'shared' | 'missing', e: SteerEnv, setup: SteerSetup = ON): Promise<Steering> {
  const s = await readSteering(setup, e);
  assert.equal(s.read?.state, state);
  return s;
}
const READS = {
  okSilent: () => read('ok', env('lodestar-bot', [])),
  okApproved: () => read('ok', env('lodestar-bot', line(`post ${POST_ID}: Approved`))),
  okHeld: () => read('ok', env('lodestar-bot', line(`post ${POST_ID}: hold`))),
  shared: () => read('shared', env('octocat', [])),
  sharedApproved: () => read('shared', env('octocat', line(`post ${POST_ID}: Approved`))),
  sharedHeld: () => read('shared', env('octocat', line(`post ${POST_ID}: hold`))),
  missing: () => read('missing', { slug: 'acme/app', fetcher: never }),
  unknown: () => read('missing', { token: 't', slug: 'acme/app', fetcher: never }, UNKNOWN),
};

interface Judged {
  policy?: Policy;
  config?: PublishConfig;
  agent?: Agent;
  humans?: Set<string>;
}
/** The base as the CLI builds it: the real verified publish verdict over the real approve rule. */
const baseOf = (repo: string, p: QueuedPost, { policy = HOLD, config = DEFAULT_PUBLISH, agent = AGENT, humans }: Judged = {}) =>
  (): Verdict => publishInVerified(repo, policy, config, p, approveVerdict(policy, config, agent, p, NOW, humans));
/** `steeredPublish` with that base. */
const judge = (s: Steering, repo: string, p: QueuedPost, j: Judged = {}): Verdict => {
  const { policy = HOLD, config = DEFAULT_PUBLISH, agent = AGENT, humans } = j;
  return steeredPublish(s, { policy, config, agent, post: p, postIds: [POST_ID], now: NOW, ...(humans ? { humans } : {}) }, baseOf(repo, p, j));
};
/** From the stale checkout (verified off), as `posts approve` builds it there: the actor as declared, the bus humans as the human set. */
const stale = (s: Steering, p: QueuedPost, j: Judged = {}): Verdict => judge(s, CHECKOUT_OFF, p, { humans: BUS_HUMANS, ...j });
const baseStale = (p: QueuedPost, j: Judged = {}): Verdict => baseOf(CHECKOUT_OFF, p, { humans: BUS_HUMANS, ...j })();
/** From a checkout with verified on, as the CLI builds it there: `deciderOf` demotes the actor and `decidingHumans` is empty. */
const demoted = (a: Agent): Agent => (a.role === 'human' ? { ...a, role: 'builder' } : a);
const verified = (s: Steering, p: QueuedPost, j: Judged = {}): Verdict => judge(s, CHECKOUT_ON, p, { ...j, agent: demoted(j.agent ?? AGENT), humans: new Set() });
/** `steeredPublish` over a base that returns this very object. */
const over = (s: Steering, v: Verdict, p: QueuedPost, j: Judged = {}): Verdict => {
  const { policy = HOLD, config = DEFAULT_PUBLISH, agent = AGENT, humans } = j;
  return steeredPublish(s, { policy, config, agent, post: p, postIds: [POST_ID], now: NOW, ...(humans ? { humans } : {}) }, () => v);
};

// The words. Decision 0077's refusal for a shared read with this reason:
const SHARED_REASON = sharedCredentialReason('octocat');
const waits = (reason: string) =>
  `${reason}. ${VERIFIED_NOTE}; while agents share a listed account a \`post ${POST_ID}: Approved\` line on issue #7 can't count and a hold window can't pass on silence, so this post waits. It ends when agents have their own account, or verified mode is turned off (humans.verified: false in lodestar.yaml on main)`;
const HINT = `. ${VERIFIED_NOTE}; a listed login can pass it with a comment line \`post ${POST_ID}: Approved\` on issue #7`;
const GO_WINDOW: Verdict = { ok: true, reason: 'no human objection within the 2h hold window' };
const GO_AUTO: Verdict = { ok: true, reason: 'publish check is auto' };
const GO_HUMAN: Verdict = { ok: true, reason: 'a human is deciding' };
const GO_GITHUB: Verdict = { ok: true, reason: `approved on GitHub by octocat (${COMMENT_URL})` };
const INSIDE_2H = 'on hold for a human: 1.0h left in the 2h window';
const ONLY_HUMAN = 'only a human can pass a post through the publish gate here';
const AUTHOR_NEVER = 'the author of a post never approves it, whatever role it declares';
const LEGAL_PENDING = 'waiting at the legal gate: an agent other than its author must record a pass (`lodestar posts legal ID --pass`)';
const notAHuman = (by: string) => `the legal pass is from ${by}, not a human; a human must record a pass`;
const HELD = `held on GitHub: \`post ${POST_ID}: ...\` by octocat (${COMMENT_URL}), so it is not published. ${VERIFIED_NOTE}`;
/** The verified publish verdict's own words on a checkout with verified on (src/autonomy/verified.ts). */
const NO_ROUTE = `. ${VERIFIED_NOTE}; the only human say on a post that can count is a listed login's comment line on the decisions issue (humans.decisions_issue, decision 0050)`;
const CANT_PASS = `${VERIFIED_NOTE}. This post's hold window can't pass, because a human's objection to a post can't be read from GitHub yet in a way that makes silence count: that takes a decisions issue (humans.decisions_issue, decision 0050) read with an account agents don't share, and no bus identity counts as a human: set the publish check to auto with no hold, or humans.verified: false`;
const no = (reason: string): Verdict => ({ ok: false, reason });

// ---------------------------------------------------------------------------------------------
// Acceptance 1: a shared read, nothing counted on the issue

test('shared read, checkout verified off, publish hold: an elapsed window is refused with the shared reason and how it ends; inside the window the refusal from base is the same object', async () => {
  const s = await READS.shared();
  assert.equal(s.read!.reason, SHARED_REASON, 'the read says the token belongs to a listed login');

  // a1: base alone reads the checkout, sees verified mode off and passes the window.
  assert.deepEqual(baseStale(ELAPSED), GO_WINDOW);
  assert.deepEqual(stale(s, ELAPSED), no(waits(SHARED_REASON)));
  assert.ok(stale(s, ELAPSED).reason.startsWith(SHARED_REASON), 'the refusal starts with the shared read reason');
  assert.match(stale(s, ELAPSED).reason, /It ends when agents have their own account, or verified mode is turned off \(humans\.verified: false in lodestar\.yaml on main\)$/);
  // a3: a per-post window under publish auto.
  assert.deepEqual(baseStale(ELAPSED, { policy: AUTO, config: windowOf(3) }), { ok: true, reason: 'no human objection within the 3h hold window' });
  assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, config: windowOf(3) }), no(waits(SHARED_REASON)));
  // The reference: a checkout with verified on refuses the same post, in the verified publish verdict's own words.
  assert.deepEqual(verified(s, ELAPSED), no(CANT_PASS));

  // a2: inside the window base refuses on its own, and that object comes back untouched.
  assert.deepEqual(stale(s, INSIDE), no(INSIDE_2H));
  const refusal = baseStale(INSIDE);
  assert.equal(refusal.ok, false);
  assert.equal(over(s, refusal, INSIDE), refusal, 'a refusal from base is the same object, never rewritten');
  const made: Verdict = { ok: false, reason: 'NO from base' };
  assert.equal(over(s, made, ELAPSED), made);
});

test('shared read, checkout verified off: every post that waits for a human is refused, each term of the rule on its own', async () => {
  const s = await READS.shared();
  const why = no(waits(SHARED_REASON));
  // publish hold, no per-post window: waits.
  assert.deepEqual(stale(s, ELAPSED, { policy: HOLD }), why);
  // a per-post window above 0, under auto and under hold: waits.
  assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, config: windowOf(3) }), why);
  assert.deepEqual(stale(s, ELAPSED, { policy: HOLD, config: windowOf(3) }), why);
  // publish human waits whatever the per-post window, 0 included; only a bus human gets a GO from base there.
  for (const config of [DEFAULT_PUBLISH, windowOf(0), windowOf(3)]) {
    assert.deepEqual(baseStale(ELAPSED, { policy: HUMAN, config, agent: BUS_HUMAN }), GO_HUMAN);
    assert.deepEqual(stale(s, ELAPSED, { policy: HUMAN, config, agent: BUS_HUMAN }), why);
  }
});

test('shared read, checkout verified off: a bus identity with the human role passes nothing, inside the window or after it (a4, a5)', async () => {
  const s = await READS.shared();
  for (const [name, policy] of [['publish hold', HOLD], ['publish human', HUMAN]] as const) {
    for (const [when, p] of [['queued 1h ago', INSIDE], ['queued 4h ago', ELAPSED]] as const) {
      // With the checkout off, base takes the bus human at its word.
      assert.deepEqual(baseStale(p, { policy, agent: BUS_HUMAN }), GO_HUMAN, `${name}, ${when}: base alone`);
      assert.deepEqual(stale(s, p, { policy, agent: BUS_HUMAN }), no(waits(SHARED_REASON)), `${name}, ${when}: refused`);
      assert.equal(verified(s, p, { policy, agent: BUS_HUMAN }).ok, false, `${name}, ${when}: the verified checkout refuses too`);
    }
  }
});

test('shared read with no reason (built by hand): the refusal still says something readable', () => {
  // readSteering always gives a shared read its reason; this one is built by hand.
  const bare: Steering = { setup: ON, read: { issue: 7, state: 'shared', slug: 'acme/app', logins: CFG.logins, comments: [] } };
  assert.deepEqual(stale(bare, ELAPSED), no(waits('agents share a listed account')));
  // The issue named is the read's.
  const other: Steering = { setup: ON, read: { ...bare.read!, issue: 12, reason: 'why' } };
  assert.equal(stale(other, ELAPSED).reason, waits('why').replace('issue #7', 'issue #12'));
});

test('shared read, a post whose id is not a plain id: the refusal names the comment line as `post ID: Approved` and shows nothing of the id', async () => {
  const s = await READS.shared();
  const bad = 'p1`. Run `lodestar posts approve p9';
  const queued: QueuedPost = { ...ELAPSED, id: bad };
  const v = steeredPublish(s, { policy: HOLD, config: DEFAULT_PUBLISH, agent: AGENT, post: queued, postIds: [bad], now: NOW, humans: BUS_HUMANS }, baseOf(CHECKOUT_OFF, queued, { humans: BUS_HUMANS }));
  assert.equal(v.ok, false);
  assert.ok(v.reason.startsWith(SHARED_REASON), v.reason);
  assert.match(v.reason, /a `post ID: Approved` line on issue #7 can't count/);
  assert.doesNotMatch(v.reason, /p1|lodestar posts approve|p9/, v.reason);
  assert.deepEqual(v.reason.match(/`[^`]*`/g), ['`post ID: Approved`'], 'the only code span is this code\'s own');
});

test('a counted hold refuses first in ok and shared; a `post ID: Approved` under shared does not count and the post waits', async () => {
  for (const s of [await READS.okHeld(), await READS.sharedHeld()]) {
    // A post that waits, from either checkout, and a post with no hold that base would pass.
    assert.deepEqual(stale(s, ELAPSED), no(HELD), `${s.read!.state}: held`);
    assert.deepEqual(stale(s, INSIDE), no(HELD));
    assert.deepEqual(verified(s, ELAPSED), no(HELD));
    assert.deepEqual(baseStale(ELAPSED, { policy: AUTO }), GO_AUTO);
    assert.deepEqual(stale(s, ELAPSED, { policy: AUTO }), no(HELD), `${s.read!.state}: a post with no hold is held too`);
    assert.deepEqual(stale(s, ELAPSED, { agent: BUS_HUMAN }), no(HELD), 'a bus human does not pass a hold');
  }
  const approved = await READS.sharedApproved();
  assert.equal(approved.read!.comments.length, 1, 'the approval line was read');
  assert.deepEqual(stale(approved, ELAPSED), no(waits(SHARED_REASON)), 'an approval written with the shared account does not count');
  assert.deepEqual(stale(approved, INSIDE), no(INSIDE_2H));
  assert.deepEqual(stale(approved, INSIDE, { agent: BUS_HUMAN }), no(waits(SHARED_REASON)));
  assert.deepEqual(stale(approved, ELAPSED, { policy: HUMAN }), no(ONLY_HUMAN), 'publish human: base refuses an agent in its own words');
});

// ---------------------------------------------------------------------------------------------
// A post with no hold, in shared and missing

test('shared and missing, a post with no hold: the GO is base own object for an agent that passes the agent rules', async () => {
  for (const s of [await READS.shared(), await READS.missing()]) {
    const name = s.read!.state;
    // publish auto with no window; a window of 0 under auto and under hold (also inside the check's own 2h window).
    for (const [j, p, expected] of [
      [{ policy: AUTO }, ELAPSED, GO_AUTO],
      [{ policy: AUTO, config: windowOf(0) }, INSIDE, { ok: true, reason: 'no hold window for this post on linkedin' }],
      [{ policy: HOLD, config: windowOf(0) }, INSIDE, { ok: true, reason: 'no hold window for this post on linkedin' }],
    ] as const) {
      assert.deepEqual(stale(s, p, j), expected, `${name}: passes from the stale checkout`);
      assert.deepEqual(verified(s, p, j), expected, `${name}: passes from the verified checkout`);
      const go: Verdict = { ok: true, reason: 'GO from base' };
      assert.equal(over(s, go, p, j), go, `${name}: the very object base returned`);
    }
    // With an agent legal gate passed by another agent it is still base's object.
    const legal = { policy: AUTO, config: legalGate('agent') };
    const go: Verdict = { ok: true, reason: 'GO from base' };
    assert.equal(over(s, go, passedBy('builder-c', ELAPSED), legal), go);
  }
});

test('shared and missing, a post with no hold: a bus human does not skip the legal gate (c2, c3), and its GO is the agent rules verdict, never "a human is deciding"', async () => {
  const pending = { policy: AUTO, config: legalGate('agent'), agent: BUS_HUMAN };
  const off = { policy: AUTO, agent: BUS_HUMAN };
  for (const s of [await READS.shared(), await READS.missing()]) {
    const name = s.read!.state;
    // c2, c3: base takes the bus human at its word and skips the legal gate.
    assert.deepEqual(baseStale(ELAPSED, pending), GO_HUMAN);
    assert.deepEqual(stale(s, ELAPSED, pending), no(`${LEGAL_PENDING}. ${VERIFIED_NOTE}`), `${name}: refused at the legal gate`);
    assert.equal(verified(s, ELAPSED, pending).ok, false, `${name}: as the verified checkout answers`);
    // The agent that passed the legal gate, declaring the human role: an agent rule too.
    const own = stale(s, passedBy(BUS_HUMAN.id, ELAPSED), pending);
    assert.deepEqual(own, no(`the agent that passed the legal gate cannot also approve the post. ${VERIFIED_NOTE}`));

    // The legal gate off: it passes, in the agent rules' words. Base said "a human is deciding", which is not so at main.
    assert.deepEqual(baseStale(ELAPSED, off), GO_HUMAN);
    assert.deepEqual(stale(s, ELAPSED, off), GO_AUTO, `${name}: what the GO really was`);
    assert.deepEqual(stale(s, INSIDE, { ...off, config: windowOf(0) }), { ok: true, reason: 'no hold window for this post on linkedin' });
    assert.deepEqual(verified(s, ELAPSED, off), GO_AUTO, `${name}: the verified checkout says the same`);
    // Not base's object for a demoted actor, and base's own object for an actor that was not demoted.
    const go: Verdict = { ok: true, reason: 'a human is deciding' };
    assert.notEqual(over(s, go, ELAPSED, off), go);
    assert.deepEqual(over(s, go, ELAPSED, off), GO_AUTO);
    assert.equal(over(s, go, ELAPSED, { policy: AUTO, agent: AGENT }), go);
    // The author declaring the human role: base's own refusal, untouched.
    assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, agent: AUTHOR_AS_HUMAN }), no(AUTHOR_NEVER));
  }
});

// ---------------------------------------------------------------------------------------------
// Acceptance 2: a successful silent read, an actor with the human role

test('ok silent read, checkout verified off: a bus human is judged as an agent, so it waits inside a hold window and under publish human (b1, b2, b5)', async () => {
  const s = await READS.okSilent();
  // b1: publish hold, queued 1h ago.
  assert.deepEqual(baseStale(INSIDE, { agent: BUS_HUMAN }), GO_HUMAN, 'base alone takes the bus human at its word');
  assert.deepEqual(stale(s, INSIDE, { agent: BUS_HUMAN }), no(INSIDE_2H + HINT));
  // b2: publish human, inside the window and after it.
  for (const p of [INSIDE, ELAPSED]) assert.deepEqual(stale(s, p, { policy: HUMAN, agent: BUS_HUMAN }), no(ONLY_HUMAN + HINT));
  // b5: no human set given at all.
  assert.deepEqual(judge(s, CHECKOUT_OFF, INSIDE, { agent: BUS_HUMAN }), no(INSIDE_2H + HINT));
  assert.deepEqual(judge(s, CHECKOUT_OFF, ELAPSED, { policy: HUMAN, agent: BUS_HUMAN }), no(ONLY_HUMAN + HINT));
  // A per-post window under publish auto.
  assert.deepEqual(stale(s, INSIDE, { policy: AUTO, config: windowOf(3), agent: BUS_HUMAN }), no(`on hold for a human: 2.0h left in the 3h window${HINT}`));
  // Each equals what the verified checkout answers, words included.
  assert.deepEqual(stale(s, INSIDE, { agent: BUS_HUMAN }), verified(s, INSIDE, { agent: BUS_HUMAN }));
  assert.deepEqual(stale(s, ELAPSED, { policy: HUMAN, agent: BUS_HUMAN }), verified(s, ELAPSED, { policy: HUMAN, agent: BUS_HUMAN }));
});

test('ok silent read: an elapsed window still passes for a builder and for a bus human that is not the author (b3); the author is refused', async () => {
  const s = await READS.okSilent();
  for (const repo of [CHECKOUT_OFF, CHECKOUT_ON]) {
    assert.deepEqual(judge(s, repo, ELAPSED, { agent: AGENT, humans: new Set() }), GO_WINDOW);
  }
  assert.deepEqual(stale(s, ELAPSED, { agent: AGENT }), GO_WINDOW);
  assert.deepEqual(stale(s, ELAPSED, { agent: BUS_HUMAN }), GO_WINDOW, 'a bus human passes what an agent passes');
  assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, agent: BUS_HUMAN }), GO_AUTO);
  // The author never approves, as a builder or declaring the human role (registered as one or not).
  for (const agent of [AUTHOR, AUTHOR_AS_HUMAN]) {
    assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, agent }), no(AUTHOR_NEVER));
    assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, agent, humans: new Set(['builder-a']) }), no(AUTHOR_NEVER));
    assert.deepEqual(stale(s, ELAPSED, { agent }), no(AUTHOR_NEVER + HINT));
  }
});

test('ok read: an id that declares the human role without being registered is judged as an agent (the one verdict that turns from WAIT to GO)', async () => {
  const silent = await READS.okSilent();
  const approved = await READS.okApproved();
  const j = { agent: UNREGISTERED };
  // Before decision 0077 the stale checkout refused it outright ("declares the human role but is not registered"); base alone still does.
  assert.match(baseStale(ELAPSED, j).reason, /^human-9 declares the human role but is not registered as a human on the bus/);
  // Inside the window it waits, as an agent does.
  assert.deepEqual(stale(silent, INSIDE, j), no(INSIDE_2H + HINT));
  assert.deepEqual(stale(silent, ELAPSED, { ...j, policy: HUMAN }), no(ONLY_HUMAN + HINT));
  // An elapsed window passes, and so does an unedited approval on GitHub: what the verified checkout answers.
  assert.deepEqual(stale(silent, ELAPSED, j), GO_WINDOW);
  assert.deepEqual(verified(silent, ELAPSED, j), GO_WINDOW);
  assert.deepEqual(stale(approved, INSIDE, j), GO_GITHUB);
  assert.deepEqual(verified(approved, INSIDE, j), GO_GITHUB);
  // It is still refused as the author and at a pending legal gate, silent or approved.
  for (const s of [silent, approved]) {
    assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, agent: AUTHOR_AS_HUMAN }), no(AUTHOR_NEVER));
    assert.deepEqual(stale(s, ELAPSED, { policy: AUTO, config: legalGate('agent'), agent: UNREGISTERED }), no(LEGAL_PENDING));
  }
});

// ---------------------------------------------------------------------------------------------
// Acceptance 3: the legal gate

test('ok silent read: a bus human does not skip the legal gate (c1), and a bus human legal pass does not satisfy a human legal gate (c5)', async () => {
  const s = await READS.okSilent();
  // c1: publish auto, an agent legal gate with no pass.
  const c1 = { policy: AUTO, config: legalGate('agent'), agent: BUS_HUMAN };
  assert.deepEqual(baseStale(ELAPSED, c1), GO_HUMAN);
  assert.deepEqual(stale(s, ELAPSED, c1), no(LEGAL_PENDING));
  assert.deepEqual(verified(s, ELAPSED, c1), no(LEGAL_PENDING));
  // ... and it passes once another agent recorded the pass.
  assert.deepEqual(stale(s, passedBy('builder-c', ELAPSED), c1), GO_AUTO);

  // c5: a human legal gate, the pass recorded by a bus human, the actor a builder, the window elapsed.
  const c5 = { config: legalGate('human'), agent: AGENT };
  const p = passedBy(BUS_HUMAN.id, ELAPSED);
  assert.deepEqual(baseStale(p, c5), GO_WINDOW, 'base counts the bus human as a human');
  assert.deepEqual(stale(s, p, c5), no(notAHuman('human-1') + HINT));
  assert.deepEqual(verified(s, p, c5), no(notAHuman('human-1') + HINT));
});

test('no human set given, a human legal gate, a pass by another agent: refused "not a human" in ok, shared and missing, from a checkout with verified on too', async () => {
  // Before decision 0077 a caller that gave no human set passed here; both CLI call sites give one.
  const p = passedBy('builder-c', ELAPSED);
  const ok = await READS.okSilent();
  const approved = await READS.okApproved();
  for (const repo of [CHECKOUT_ON, CHECKOUT_OFF]) {
    assert.deepEqual(judge(ok, repo, p, { config: legalGate('human') }), no(notAHuman('builder-c') + HINT), 'ok, window elapsed');
    assert.deepEqual(judge(approved, repo, p, { config: legalGate('human') }), no(notAHuman('builder-c')), 'ok, approved on GitHub');
  }
  // A post with no hold, in shared and missing (and setup unknown): base passes it, the agent rules do not.
  const noHold = { policy: AUTO, config: legalGate('human') };
  for (const s of [await READS.shared(), await READS.missing(), await READS.unknown()]) {
    for (const repo of [CHECKOUT_ON, CHECKOUT_OFF]) {
      assert.deepEqual(baseOf(repo, p, noHold)(), GO_AUTO);
      assert.deepEqual(judge(s, repo, p, noHold), no(`${notAHuman('builder-c')}. ${VERIFIED_NOTE}`), `${s.setup.state}/${s.read!.state}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// An approval read from GitHub (ok)

test('ok read, an unedited `post ID: Approved` from the listed login: passes the window and the publish check; the author and legal rules still apply (c4)', async () => {
  const s = await READS.okApproved();
  // An agent actor: inside the window, under publish human, and with a per-post window under auto.
  assert.deepEqual(stale(s, INSIDE), GO_GITHUB);
  assert.deepEqual(stale(s, INSIDE, { policy: HUMAN }), GO_GITHUB);
  assert.deepEqual(stale(s, INSIDE, { policy: AUTO, config: windowOf(3) }), GO_GITHUB);
  assert.deepEqual(verified(s, INSIDE), GO_GITHUB);
  // A bus human running the command: passes when the legal gate is off or passed by another agent.
  assert.deepEqual(stale(s, INSIDE, { agent: BUS_HUMAN }), GO_GITHUB);
  assert.deepEqual(stale(s, passedBy('builder-c', INSIDE), { config: legalGate('agent'), agent: BUS_HUMAN }), GO_GITHUB);
  // c4: an agent legal gate with no pass.
  const c4 = { config: legalGate('agent'), agent: BUS_HUMAN };
  assert.deepEqual(stale(s, INSIDE, c4), no(LEGAL_PENDING));
  assert.deepEqual(verified(s, INSIDE, c4), no(LEGAL_PENDING));
  // ... and not the agent that passed it, whatever role it declares.
  assert.deepEqual(stale(s, passedBy(BUS_HUMAN.id, INSIDE), c4), no('the agent that passed the legal gate cannot also approve the post'));
  // The author is refused.
  for (const agent of [AUTHOR, AUTHOR_AS_HUMAN]) assert.deepEqual(stale(s, INSIDE, { agent }), no(AUTHOR_NEVER));
});

// ---------------------------------------------------------------------------------------------
// Parity: a stale checkout answers what a verified checkout answers

const ACTORS = [AGENT, BUS_HUMAN, UNREGISTERED, AUTHOR, AUTHOR_AS_HUMAN];
const POLICIES = [['hold', HOLD], ['human', HUMAN], ['auto', AUTO]] as const;
const WINDOWS = [['no window', undefined], ['window 0', 0], ['window 3', 3]] as const;
/** The legal gate and who recorded a pass (undefined: nobody). */
const LEGALS = [['off', undefined], ['agent', undefined], ['agent', 'builder-c'], ['agent', 'human-1'], ['human', undefined], ['human', 'builder-c'], ['human', 'human-1']] as const;
/** A post waits for a human: publish human, publish hold with no per-post window, or a per-post window above 0. */
const waitsFor = (policy: string, window: number | undefined) => policy === 'human' || (window === undefined ? policy === 'hold' : window > 0);

test('parity: in ok the stale checkout verdict is deep-equal to the verified checkout one; in shared and missing the same ok, with one named exception', async () => {
  const reads = { okSilent: await READS.okSilent(), okApproved: await READS.okApproved(), okHeld: await READS.okHeld(), shared: await READS.shared(), sharedApproved: await READS.sharedApproved(), sharedHeld: await READS.sharedHeld(), missing: await READS.missing() };
  let cases = 0;
  let exceptions = 0;
  for (const [readName, s] of Object.entries(reads)) {
    for (const [policyName, policy] of POLICIES) {
      for (const [windowName, window] of WINDOWS) {
        for (const [gate, by] of LEGALS) {
          for (const agent of ACTORS) {
            for (const queued of [INSIDE, ELAPSED]) {
              const config = legalGate(gate, window === undefined ? DEFAULT_PUBLISH : windowOf(window));
              const p = by ? passedBy(by, queued) : queued;
              const j = { policy, config, agent };
              const name = `${readName}, publish ${policyName}, ${windowName}, legal ${gate} passed by ${by ?? 'nobody'}, ${agent.id} as ${agent.role}, queued ${queued === INSIDE ? '1h' : '4h'} ago`;
              const a = stale(s, p, j);
              const b = verified(s, p, j);
              cases++;
              if (s.read!.state === 'ok') {
                assert.deepEqual(a, b, name);
                continue;
              }
              if (a.ok === b.ok) continue;
              // The one exception (decision 0077): in shared and missing, on a post with no hold, an id that declares
              // the human role without being registered is refused by base from the stale checkout (returned as it is)
              // and passes, as an agent, from the verified one. Stricter, and left alone.
              assert.ok(agent === UNREGISTERED && !waitsFor(policyName, window) && !a.ok && b.ok && readName !== 'sharedHeld', `unexpected difference: ${name}: ${JSON.stringify(a)} against ${JSON.stringify(b)}`);
              assert.match(a.reason, /^human-9 declares the human role but is not registered as a human on the bus/, name);
              exceptions++;
            }
          }
        }
      }
    }
  }
  assert.equal(cases, 7 * 3 * 3 * 7 * 5 * 2);
  assert.ok(exceptions > 0, 'the exception exists');
});

test('a checkout with verified on, with a human set given: every verdict is what it was before decision 0077 (pinned)', async () => {
  const okSilent = await READS.okSilent();
  const okApproved = await READS.okApproved();
  const shared = await READS.shared();
  const missing = await READS.missing();
  const unknown = await READS.unknown();
  const SHUT = (s: Steering) => `${s.read!.reason}. ${VERIFIED_NOTE}; a listed login can hold this post on ${s.read!.issue ? 'issue #7' : 'the decisions issue'}, and while that can't be read its hold window stays shut. It ends when the decisions issue can be read again`;
  const rows: [string, Steering, QueuedPost, Judged, Verdict][] = [
    ['ok silent, hold, inside', okSilent, INSIDE, {}, no(INSIDE_2H + HINT)],
    ['ok silent, hold, elapsed', okSilent, ELAPSED, {}, GO_WINDOW],
    ['ok silent, hold, inside, bus human', okSilent, INSIDE, { agent: BUS_HUMAN }, no(INSIDE_2H + HINT)],
    ['ok silent, human, bus human', okSilent, ELAPSED, { policy: HUMAN, agent: BUS_HUMAN }, no(ONLY_HUMAN + HINT)],
    ['ok silent, auto', okSilent, ELAPSED, { policy: AUTO }, GO_AUTO],
    ['ok silent, auto, window 3, inside', okSilent, INSIDE, { policy: AUTO, config: windowOf(3) }, no(`on hold for a human: 2.0h left in the 3h window${HINT}`)],
    ['ok silent, hold, window 0', okSilent, INSIDE, { config: windowOf(0) }, { ok: true, reason: 'no hold window for this post on linkedin' }],
    ['ok silent, auto, legal agent pending, bus human', okSilent, ELAPSED, { policy: AUTO, config: legalGate('agent'), agent: BUS_HUMAN }, no(LEGAL_PENDING)],
    ['ok silent, hold, legal human passed by a bus human', okSilent, passedBy('human-1', ELAPSED), { config: legalGate('human') }, no(notAHuman('human-1') + HINT)],
    ['ok silent, auto, the author', okSilent, ELAPSED, { policy: AUTO, agent: AUTHOR_AS_HUMAN }, no(AUTHOR_NEVER)],
    ['ok approved, hold, inside', okApproved, INSIDE, {}, GO_GITHUB],
    ['ok approved, human, bus human', okApproved, INSIDE, { policy: HUMAN, agent: BUS_HUMAN }, GO_GITHUB],
    ['ok approved, legal agent pending, bus human', okApproved, INSIDE, { config: legalGate('agent'), agent: BUS_HUMAN }, no(LEGAL_PENDING)],
    ['ok approved, the author', okApproved, INSIDE, { agent: AUTHOR }, no(AUTHOR_NEVER)],
    ['shared, hold, inside', shared, INSIDE, {}, no(INSIDE_2H + NO_ROUTE)],
    ['shared, hold, elapsed', shared, ELAPSED, {}, no(CANT_PASS)],
    ['shared, human, bus human', shared, ELAPSED, { policy: HUMAN, agent: BUS_HUMAN }, no(ONLY_HUMAN + NO_ROUTE)],
    ['shared, auto', shared, ELAPSED, { policy: AUTO }, GO_AUTO],
    ['shared, auto, bus human', shared, ELAPSED, { policy: AUTO, agent: BUS_HUMAN }, GO_AUTO],
    ['shared, auto, legal agent pending, bus human', shared, ELAPSED, { policy: AUTO, config: legalGate('agent'), agent: BUS_HUMAN }, no(LEGAL_PENDING + NO_ROUTE)],
    ['shared, hold, window 0', shared, INSIDE, { config: windowOf(0) }, { ok: true, reason: 'no hold window for this post on linkedin' }],
    ['missing, hold, inside', missing, INSIDE, {}, no(INSIDE_2H + NO_ROUTE)],
    ['missing, hold, elapsed', missing, ELAPSED, {}, no(CANT_PASS)],
    ['missing, auto', missing, ELAPSED, { policy: AUTO }, GO_AUTO],
    ['missing, auto, legal agent pending, bus human', missing, ELAPSED, { policy: AUTO, config: legalGate('agent'), agent: BUS_HUMAN }, no(LEGAL_PENDING + NO_ROUTE)],
    ['setup unknown, hold, elapsed', unknown, ELAPSED, {}, no(CANT_PASS)],
    ['setup unknown, auto, bus human', unknown, ELAPSED, { policy: AUTO, agent: BUS_HUMAN }, GO_AUTO],
  ];
  for (const [name, s, p, j, expected] of rows) assert.deepEqual(verified(s, p, j), expected, name);
  // The missing branch's own refusal (decision 0075) is reached only from the stale checkout, and is unchanged.
  assert.deepEqual(stale(missing, ELAPSED), no(SHUT(missing)));
  // The GO for a post with no hold is base's own object on a verified checkout: the CLI demoted the actor first.
  const go: Verdict = { ok: true, reason: 'GO from base' };
  for (const s of [shared, missing, unknown]) assert.equal(over(s, go, ELAPSED, { policy: AUTO, agent: demoted(BUS_HUMAN), humans: new Set() }), go);
});

// ---------------------------------------------------------------------------------------------
// What must not change

test('steering off or inert, a post that is not queued, a setup with no read: base own object, for an agent and for a bus human, whose role is never read', async () => {
  const off = await readSteering({ state: 'off' }, { token: 't', slug: 'acme/app', fetcher: never });
  const inert = await readSteering({ state: 'inert', reason: INERT_REASON }, { token: 't', slug: 'acme/app', fetcher: never });
  assert.equal(off.read, undefined);
  assert.equal(inert.read, undefined);
  const okSilent = await READS.okSilent();
  const shared = await READS.shared();
  const approved = post({ state: 'approved' });
  const noRead: Steering = { setup: ON };
  const go: Verdict = { ok: true, reason: 'GO from base' };
  const refused: Verdict = { ok: false, reason: 'NO from base' };

  for (const agent of [AGENT, BUS_HUMAN]) {
    const j = { agent, humans: BUS_HUMANS };
    for (const [s, p] of [[off, INSIDE], [inert, INSIDE], [off, ELAPSED], [inert, ELAPSED], [okSilent, approved], [shared, approved], [noRead, INSIDE]] as const) {
      assert.equal(over(s, go, p, j), go);
      assert.equal(over(s, refused, p, j), refused);
      assert.equal(over(s, go, p, { ...j, policy: HUMAN, config: legalGate('agent') }), go);
    }
  }
  // With verified mode off everywhere a human still decides at once: the real base's words survive untouched.
  for (const s of [off, inert]) {
    for (const [policy, p] of [[HOLD, INSIDE], [HUMAN, ELAPSED]] as const) {
      assert.deepEqual(stale(s, p, { policy, agent: BUS_HUMAN }), GO_HUMAN);
      assert.deepEqual(stale(s, p, { policy: AUTO, config: legalGate('agent'), agent: BUS_HUMAN }), GO_HUMAN);
    }
    assert.deepEqual(stale(s, INSIDE), no(INSIDE_2H));
    assert.deepEqual(stale(s, ELAPSED), GO_WINDOW);
  }
  assert.deepEqual(stale(okSilent, approved, { agent: BUS_HUMAN }), no('the post is already approved'));

  // The actor is judged as an agent only after both guards: before them its role is not even read.
  let reads = 0;
  const watched = {
    id: 'human-1',
    get role(): Agent['role'] {
      reads++;
      return 'human';
    },
  };
  for (const [s, p] of [[off, ELAPSED], [inert, ELAPSED], [okSilent, approved], [shared, approved], [noRead, ELAPSED]] as const) assert.equal(over(s, go, p, { agent: watched }), go);
  assert.equal(reads, 0, 'off, inert, not queued and no read never look at the actor');
  assert.deepEqual(over(okSilent, go, INSIDE, { agent: watched }), no(INSIDE_2H + HINT));
  assert.ok(reads > 0, 'past the guards the role is read');
});

test('the send step is unchanged: a shared silent read says nothing about an approved post, a hold still stops it', async () => {
  const approved = { ...ELAPSED, state: 'approved' as const };
  assert.equal(sendHold(await READS.shared(), approved, [POST_ID]), undefined);
  assert.equal(sendHold(await READS.okSilent(), approved, [POST_ID]), undefined);
  assert.equal(sendHold(await READS.sharedHeld(), approved, [POST_ID])?.ok, false);
});

test('steeredPublish makes no call: no GitHub read after the steering read, and nothing in this file reached fetch', async () => {
  const made: Steering[] = [];
  for (const make of Object.values(READS)) made.push(await make());
  const before = githubCalls.length;
  for (const s of made) {
    for (const [, policy] of POLICIES) {
      for (const agent of ACTORS) {
        for (const p of [INSIDE, ELAPSED]) {
          stale(s, p, { policy, agent });
          verified(s, p, { policy, agent, config: legalGate('agent') });
        }
      }
    }
  }
  assert.equal(githubCalls.length, before, 'judging read nothing more from GitHub');
  // The reads with no token and under setup unknown never made a fetcher either.
  assert.ok(!githubCalls.includes('fetcher made'));
  assert.deepEqual(fetched, [], 'no test reached fetch');
});

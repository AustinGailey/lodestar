/**
 * OPP-0142 (decision 0075): the publish check while the steering read of the decisions issue is
 * `missing`, paired with the real base (`publishInVerified` over `approveVerdict`), never a stub.
 * Fixtures only: every `Steering` comes from the real `readSteering` with an injected fetcher, and
 * the checkout's verified mode from a temp folder holding a lodestar.yaml.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from '../src/bus/agents.ts';
import type { QueuedPost } from '../src/bus/posts.ts';
import { resolve, type Policy, type Verdict } from '../src/autonomy/policy.ts';
import { DEFAULT_PUBLISH, type PublishConfig } from '../src/publish/config.ts';
import { approveVerdict } from '../src/publish/rules.ts';
import { publishInVerified, VERIFIED_NOTE, type Fetcher, type VerifiedConfig } from '../src/autonomy/verified.ts';
import { INERT_REASON, readSteering, sendHold, steerSetup, steeredPublish, type SteerEnv, type SteerSetup, type Steering } from '../src/autonomy/steer.ts';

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
const ON: SteerSetup = { state: 'on', cfg: CFG, issue: 7 };
const PINNED: SteerSetup = { state: 'on', cfg: { ...CFG, repository: 'acme/app' }, issue: 7 };
const UNKNOWN: SteerSetup = { state: 'unknown', reason: 'main could not be fetched (offline) and it was never fetched before (no refs/remotes/origin/main)' };
const COMMENTS = '/repos/acme/app/issues/7/comments';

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

const HOLD = resolve({ level: 'autopilot', checks: { publish: 'hold' }, hold_hours: { publish: 2 } }, 'file');
const HUMAN = resolve({ level: 'guided', checks: { publish: 'human' } }, 'file');
const AUTO = resolve({ level: 'autopilot', checks: { publish: 'auto' } }, 'file');
const windowOf = (hours: number): PublishConfig => ({ ...DEFAULT_PUBLISH, holdHours: { default: hours } });

/** A checkout: a temp folder whose lodestar.yaml has verified mode on or off. */
function checkout(verified: boolean): string {
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-steer-missing-'));
  writeFileSync(join(repo, 'lodestar.yaml'), `humans:\n  github: [octocat]\n  verified: ${verified}\n  decisions_issue: 7\n`);
  return repo;
}
const CHECKOUT_ON = checkout(true);
const CHECKOUT_OFF = checkout(false);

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
/** A fetcher factory that must never be called. */
const never = (calls: string[]) => (): Fetcher => {
  calls.push('fetcher made');
  return async (path) => {
    calls.push(path);
    throw new Error(`unexpected GitHub call ${path}`);
  };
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

/** The six missing reads, each built by the real `readSteering`. */
interface Cause {
  name: string;
  setup: SteerSetup;
  env: (calls: string[]) => SteerEnv;
  /** What the read's reason says. */
  reason: RegExp;
  /** GitHub paths the read may call. */
  calls: string[];
}
const CAUSES: Cause[] = [
  { name: 'no token', setup: ON, env: (calls) => ({ slug: 'acme/app', fetcher: never(calls) }), reason: /^no GITHUB_TOKEN is set/, calls: [] },
  {
    name: 'GET /user fails',
    setup: ON,
    env: (calls) => ({ token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': new Error('GitHub GET /user: 503 Service Unavailable') }, calls) }),
    reason: /^GitHub could not be read \(GitHub GET \/user: 503 Service Unavailable\)/,
    calls: ['/user'],
  },
  {
    name: 'the comments read fails',
    setup: ON,
    env: (calls) => ({ token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' }, [COMMENTS]: new Error('GitHub GET comments: 502 Bad Gateway') }, calls) }),
    reason: /^GitHub could not be read \(GitHub GET comments: 502 Bad Gateway\), so the decisions issue is unknown/,
    calls: ['/user', `${COMMENTS}?per_page=100&page=1`],
  },
  {
    name: 'GITHUB_REPOSITORY names a fork under humans.repository',
    setup: PINNED,
    env: (calls) => ({ token: 't', seen: { env: 'mallory/app', origin: 'acme/app' }, fetcher: never(calls) }),
    reason: /^humans\.repository pins acme\/app in lodestar\.yaml, but GITHUB_REPOSITORY names mallory\/app/,
    calls: [],
  },
  {
    name: 'the origin remote names a fork under humans.repository',
    setup: PINNED,
    env: (calls) => ({ token: 't', seen: { env: null, origin: 'mallory/app' }, fetcher: never(calls) }),
    reason: /^humans\.repository pins acme\/app in lodestar\.yaml, but the remote origin names mallory\/app/,
    calls: [],
  },
  {
    name: 'setup unknown',
    setup: UNKNOWN,
    env: (calls) => ({ token: 't', slug: 'acme/app', fetcher: never(calls) }),
    reason: /^whether verified mode is on is unknown \(main could not be fetched \(offline\)/,
    calls: [],
  },
];
const cause = (name: string) => CAUSES.find((c) => c.name === name)!;
async function missing(c: Cause, calls: string[] = []): Promise<Steering> {
  const s = await readSteering(c.setup, c.env(calls));
  assert.equal(s.read?.state, 'missing', `${c.name}: the read is missing`);
  assert.match(s.read!.reason!, c.reason, `${c.name}: the read says why`);
  return s;
}

/** The refusal decision 0075 adds, for a read with this reason on this issue (0: setup unknown). */
const shut = (reason: string, issue: number) =>
  `${reason}. ${VERIFIED_NOTE}; a listed login can hold this post on ${issue ? `issue #${issue}` : 'the decisions issue'}, and while that can't be read its hold window stays shut. It ends when the decisions issue can be read again`;
/** The verified publish verdict's own refusals (src/autonomy/verified.ts), which stay its own. */
const BASE_INSIDE = `on hold for a human: 1.0h left in the 2h window. ${VERIFIED_NOTE}; the only human say on a post that can count is a listed login's comment line on the decisions issue (humans.decisions_issue, decision 0050)`;
const BASE_ELAPSED = /^verified mode is on .* This post's hold window can't pass, because a human's objection to a post can't be read from GitHub yet/;

// ---------------------------------------------------------------------------------------------
// Cases 1 to 4: every missing read, verified mode on in the checkout (the item's case)

for (const c of CAUSES) {
  test(`missing read (${c.name}), checkout verified on: a post under publish hold is refused inside its window and after it`, async () => {
    const calls: string[] = [];
    const s = await missing(c, calls);
    assert.deepEqual(calls, c.calls, 'the read made exactly these GitHub calls');

    const inside = judge(s, CHECKOUT_ON, INSIDE);
    assert.deepEqual(inside, { ok: false, reason: BASE_INSIDE }, 'inside the 2h window: refused, in the verified publish verdict own words');
    const elapsed = judge(s, CHECKOUT_ON, ELAPSED);
    assert.equal(elapsed.ok, false, 'the window elapsed (queued 4h ago): still refused, nothing was read');
    assert.match(elapsed.reason, BASE_ELAPSED);

    // A refusal from base is handed back as the same object, never rewritten or copied.
    const refusal = baseOf(CHECKOUT_ON, ELAPSED)();
    assert.equal(refusal.ok, false);
    assert.equal(steeredPublish(s, { policy: HOLD, config: DEFAULT_PUBLISH, agent: AGENT, post: ELAPSED, postIds: [POST_ID], now: NOW }, () => refusal), refusal);
  });
}

test('setup unknown from the real steerSetup (main unreadable, checkout verified on): refused', async () => {
  const setup = steerSetup(CHECKOUT_ON, () => {
    throw new Error('main could not be fetched (offline) and it was never fetched before');
  });
  assert.equal(setup.state, 'unknown');
  const s = await readSteering(setup, { token: 't', slug: 'acme/app', fetcher: never([]) });
  assert.equal(s.read!.state, 'missing');
  assert.equal(s.read!.issue, 0, 'no issue is known');
  assert.deepEqual(judge(s, CHECKOUT_ON, INSIDE), { ok: false, reason: BASE_INSIDE });
  assert.match(judge(s, CHECKOUT_ON, ELAPSED).reason, BASE_ELAPSED);
  // The same failure with verified mode off in the checkout stays off (decision 0050): unchanged here.
  assert.deepEqual(
    steerSetup(CHECKOUT_OFF, () => {
      throw new Error('offline');
    }),
    { state: 'off' },
  );
});

// ---------------------------------------------------------------------------------------------
// Case 5: the other hold shapes

test('missing read, checkout verified on: publish human and a publish.hold_hours window under publish auto are refused after the window too', async () => {
  const s = await missing(cause('no token'));
  for (const [name, j] of [
    ['publish human', { policy: HUMAN }],
    ['publish auto with publish.hold_hours 3', { policy: AUTO, config: windowOf(3) }],
    ['publish human with publish.hold_hours 0', { policy: HUMAN, config: windowOf(0) }],
  ] as const) {
    assert.equal(judge(s, CHECKOUT_ON, ELAPSED, j).ok, false, `${name}: refused after the window`);
    assert.equal(judge(s, CHECKOUT_ON, INSIDE, j).ok, false, `${name}: refused inside the window`);
  }
  assert.match(judge(s, CHECKOUT_ON, ELAPSED, { policy: AUTO, config: windowOf(3) }).reason, BASE_ELAPSED);
});

// ---------------------------------------------------------------------------------------------
// Case 6: the control

test('control: the same post passes after a successful silent read and is held by a counted hold, so the refusals come from the missing read', async () => {
  const silent = await readSteering(ON, { token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' }, [COMMENTS]: [] }) });
  assert.equal(silent.read!.state, 'ok');
  for (const repo of [CHECKOUT_ON, CHECKOUT_OFF]) {
    assert.deepEqual(judge(silent, repo, ELAPSED), { ok: true, reason: 'no human objection within the 2h hold window' }, 'read and silent: the elapsed window passes');
    assert.equal(judge(silent, repo, INSIDE).ok, false, 'read and silent: inside the window it waits');
  }
  const at = hoursAgo(2);
  const held = await readSteering(ON, {
    token: 't',
    slug: 'acme/app',
    fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' }, [COMMENTS]: [{ id: 41, user: { login: 'octocat' }, body: `post ${POST_ID}: hold`, created_at: at, updated_at: at }] }),
  });
  assert.equal(held.read!.state, 'ok');
  const v = judge(held, CHECKOUT_ON, ELAPSED);
  assert.equal(v.ok, false);
  assert.match(v.reason, /^held on GitHub: `post .*` by octocat \(https:\/\/github\.com\/acme\/app\/issues\/7#issuecomment-41\), so it is not published/);
});

// ---------------------------------------------------------------------------------------------
// Case 7 (finding 2): main has verified mode on, the checkout has it off

for (const c of CAUSES.filter((x) => x.setup.state === 'on')) {
  test(`missing read (${c.name}), main on and checkout verified off: an elapsed hold window stays shut and the refusal says why`, async () => {
    const s = await missing(c);
    // What base alone answers: the checkout has verified mode off, so it lets the elapsed window pass.
    assert.deepEqual(baseOf(CHECKOUT_OFF, ELAPSED)(), { ok: true, reason: 'no human objection within the 2h hold window' });
    assert.deepEqual(judge(s, CHECKOUT_OFF, ELAPSED), { ok: false, reason: shut(s.read!.reason!, 7) });
    assert.match(judge(s, CHECKOUT_OFF, ELAPSED).reason, c.reason, 'the refusal starts with why the read is missing');
    // Inside the window base refuses on its own, and that refusal is returned as it is.
    assert.deepEqual(judge(s, CHECKOUT_OFF, INSIDE), { ok: false, reason: 'on hold for a human: 1.0h left in the 2h window' });
  });
}

test('missing read, checkout verified off: every post that waits for a human is refused, each term of the rule on its own', async () => {
  const s = await missing(cause('no token'));
  const why = shut(s.read!.reason!, 7);
  // publish hold, no per-post window: waits.
  assert.deepEqual(judge(s, CHECKOUT_OFF, ELAPSED, { policy: HOLD }), { ok: false, reason: why });
  // a per-post window above 0, under auto and under hold: waits.
  assert.deepEqual(judge(s, CHECKOUT_OFF, ELAPSED, { policy: AUTO, config: windowOf(3) }), { ok: false, reason: why });
  assert.deepEqual(judge(s, CHECKOUT_OFF, ELAPSED, { policy: HOLD, config: windowOf(3) }), { ok: false, reason: why });
  // publish human waits whatever the per-post window, 0 included; only a bus human gets a GO from base there.
  for (const config of [DEFAULT_PUBLISH, windowOf(0), windowOf(3)]) {
    assert.deepEqual(baseOf(CHECKOUT_OFF, ELAPSED, { policy: HUMAN, config, agent: BUS_HUMAN, humans: BUS_HUMANS })(), { ok: true, reason: 'a human is deciding' });
    assert.deepEqual(judge(s, CHECKOUT_OFF, ELAPSED, { policy: HUMAN, config, agent: BUS_HUMAN, humans: BUS_HUMANS }), { ok: false, reason: why });
  }
});

test('missing read, checkout verified off: a bus identity with the human role passes nothing, inside the window or after it', async () => {
  for (const c of [cause('no token'), cause('GET /user fails')]) {
    const s = await missing(c);
    for (const [name, policy] of [['publish hold', HOLD], ['publish human', HUMAN]] as const) {
      for (const [when, p] of [['queued 1h ago', INSIDE], ['queued 4h ago', ELAPSED]] as const) {
        const j = { policy, agent: BUS_HUMAN, humans: BUS_HUMANS };
        // With the checkout off, base takes the bus human at its word.
        assert.deepEqual(baseOf(CHECKOUT_OFF, p, j)(), { ok: true, reason: 'a human is deciding' }, `${name}, ${when}: base alone`);
        assert.deepEqual(judge(s, CHECKOUT_OFF, p, j), { ok: false, reason: shut(s.read!.reason!, 7) }, `${c.name}, ${name}, ${when}: refused`);
      }
    }
  }
});

test('missing read under setup unknown, checkout verified off: refused without naming an issue, and with a fallback when the read gives no reason', async () => {
  const s = await missing(cause('setup unknown'));
  assert.equal(s.read!.issue, 0);
  const v = judge(s, CHECKOUT_OFF, ELAPSED);
  assert.deepEqual(v, { ok: false, reason: shut(`whether verified mode is on is unknown (${(UNKNOWN as { reason: string }).reason})`, 0) });
  assert.doesNotMatch(v.reason, /issue #/, 'never "issue #0"');
  assert.match(v.reason, /a listed login can hold this post on the decisions issue, and while that can't be read its hold window stays shut\. It ends when the decisions issue can be read again$/);
  assert.deepEqual(judge(s, CHECKOUT_OFF, INSIDE, { agent: BUS_HUMAN, humans: BUS_HUMANS }), { ok: false, reason: v.reason }, 'a bus human under setup unknown: refused too');

  // A read with no reason (built by hand: readSteering always gives one) still says something readable.
  const bare: Steering = { setup: ON, read: { issue: 7, state: 'missing', logins: CFG.logins, comments: [] } };
  assert.deepEqual(judge(bare, CHECKOUT_OFF, ELAPSED), { ok: false, reason: shut('the decisions issue could not be read', 7) });
});

// ---------------------------------------------------------------------------------------------
// Case 8 (finding 3): a post with no hold keeps base's verdict; the send step refuses it

test('missing read: a post with no hold at all keeps the GO from base, and the send step refuses it while unreadable', async () => {
  for (const c of [cause('no token'), cause('setup unknown')]) {
    const s = await missing(c);
    for (const repo of [CHECKOUT_ON, CHECKOUT_OFF]) {
      // publish auto, no publish.hold_hours: nothing to keep shut.
      const auto = baseOf(repo, ELAPSED, { policy: AUTO })();
      assert.deepEqual(auto, { ok: true, reason: 'publish check is auto' });
      assert.deepEqual(judge(s, repo, ELAPSED, { policy: AUTO }), auto, `${c.name}: publish auto with no hold passes`);
      // a per-post window of 0 means no hold, under auto and under hold (also inside the check's own 2h window).
      for (const policy of [AUTO, HOLD]) {
        assert.deepEqual(judge(s, repo, INSIDE, { policy, config: windowOf(0) }), { ok: true, reason: 'no hold window for this post on linkedin' }, `${c.name}: a window of 0 is no hold`);
      }
    }
    // The GO is the very object base returned.
    const go: Verdict = { ok: true, reason: 'publish check is auto' };
    assert.equal(steeredPublish(s, { policy: AUTO, config: DEFAULT_PUBLISH, agent: AGENT, post: ELAPSED, postIds: [POST_ID], now: NOW }, () => go), go);

    const sent = sendHold(s, { ...ELAPSED, state: 'approved' }, [POST_ID]);
    assert.equal(sent?.ok, false, `${c.name}: once approved, the same post is not sent while unreadable`);
    assert.match(sent!.reason, /^not sent: /);
    assert.match(sent!.reason, c.reason.source.startsWith('^') ? new RegExp(`^not sent: ${c.reason.source.slice(1)}`) : c.reason);
  }
});

// ---------------------------------------------------------------------------------------------
// Case 9: what the missing branch must leave alone

test('off and inert steering, a post that is not queued, and a setup with no read: base decides and its own object is returned', async () => {
  const off = await readSteering({ state: 'off' }, { token: 't', slug: 'acme/app', fetcher: never([]) });
  const inert = await readSteering({ state: 'inert', reason: INERT_REASON }, { token: 't', slug: 'acme/app', fetcher: never([]) });
  assert.equal(off.read, undefined);
  assert.equal(inert.read, undefined);
  const input = (p: QueuedPost) => ({ policy: HOLD, config: DEFAULT_PUBLISH, agent: AGENT, post: p, postIds: [POST_ID], now: NOW });
  const go: Verdict = { ok: true, reason: 'GO from base' };
  const no: Verdict = { ok: false, reason: 'NO from base' };
  for (const s of [off, inert]) {
    // Even an allowing base for a post that waits for a human: off and inert change nothing.
    assert.equal(steeredPublish(s, input(ELAPSED), () => go), go);
    assert.equal(steeredPublish(s, input(INSIDE), () => no), no);
    // And with the real base: the elapsed window passes as it does without verified mode.
    assert.deepEqual(judge(s, CHECKOUT_OFF, ELAPSED), { ok: true, reason: 'no human objection within the 2h hold window' });
    assert.deepEqual(judge(s, CHECKOUT_OFF, INSIDE), { ok: false, reason: 'on hold for a human: 1.0h left in the 2h window' });
  }

  // A post that is not queued: base's own refusal, whatever the read. An allowing base is not second-guessed either.
  const s = await missing(cause('no token'));
  const approved = post({ state: 'approved' });
  assert.equal(steeredPublish(s, input(approved), () => go), go, 'not queued: base is returned untouched');
  assert.equal(steeredPublish(s, input(approved), () => no), no);
  assert.deepEqual(judge(s, CHECKOUT_OFF, approved), { ok: false, reason: 'the post is already approved' });
  assert.match(judge(s, CHECKOUT_ON, approved).reason, /^the post is already approved\. verified mode is on/);

  // Setup on with no read at all (never built by readSteering): base, untouched.
  assert.equal(steeredPublish({ setup: ON }, input(ELAPSED), () => go), go);
});

// ---------------------------------------------------------------------------------------------
// The rule the `ok` branch shares with the missing branch (`waitsForHuman`), asserted here too

test('successful silent read: the "a listed login can pass it" hint follows the same waits rule as the missing branch', async () => {
  const silent = await readSteering(ON, { token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' }, [COMMENTS]: [] }) });
  const hint = /a listed login can pass it with a comment line `post .*: Approved` on issue #7$/;
  // publish hold with no per-post window, inside the window: waits, so the hint is added.
  assert.match(judge(silent, CHECKOUT_OFF, INSIDE, { policy: HOLD }).reason, hint);
  // a per-post window above 0, inside it, under auto and under hold: waits.
  assert.match(judge(silent, CHECKOUT_OFF, INSIDE, { policy: AUTO, config: windowOf(3) }).reason, hint);
  assert.match(judge(silent, CHECKOUT_OFF, INSIDE, { policy: HOLD, config: windowOf(3) }).reason, hint);
  // publish human waits, with no window and with a window of 0.
  assert.match(judge(silent, CHECKOUT_OFF, ELAPSED, { policy: HUMAN }).reason, hint);
  assert.match(judge(silent, CHECKOUT_OFF, ELAPSED, { policy: HUMAN, config: windowOf(0) }).reason, hint);
  // Not waiting: a refusal that is not about a hold (the author approving its own post under auto) gets no hint.
  const own = judge(silent, CHECKOUT_OFF, ELAPSED, { policy: AUTO, agent: { id: 'builder-a', role: 'builder' } });
  assert.deepEqual(own, { ok: false, reason: 'the author of a post never approves it, whatever role it declares' });
  // ... and neither under hold with a per-post window of 0.
  assert.deepEqual(judge(silent, CHECKOUT_OFF, ELAPSED, { policy: HOLD, config: windowOf(0), agent: { id: 'builder-a', role: 'builder' } }), own);
});

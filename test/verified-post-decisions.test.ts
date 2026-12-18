/**
 * OPP-0119 (decision 0070): approving and rejecting a post with steering on, end to end over the
 * real parts. Approval is `steeredPublish` over the real base (`publishInVerified` over
 * `approveVerdict`), written through the real `decidePost`; rejection is `rejectOnHold`. Every
 * `Steering` comes from the real `readSteering` with an injected fetcher, every post lives on a
 * temp bus, and a checkout is a temp folder holding a lodestar.yaml. Nothing reaches the network
 * and nothing is sent.
 *
 * This file adds tests only: it changes no rule of decisions 0075 and 0077, it shows the rejection
 * path keeps them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchBus, transact, BusConflict } from '../src/bus/bus.ts';
import type { Agent } from '../src/bus/agents.ts';
import { decidePost, listPosts, queuePost, recordLegal, type QueuedPost } from '../src/bus/posts.ts';
import { resolve, type Policy, type Verdict } from '../src/autonomy/policy.ts';
import { DEFAULT_PUBLISH, type PublishConfig } from '../src/publish/config.ts';
import { approveVerdict } from '../src/publish/rules.ts';
import { publishInVerified, sharedCredentialReason, VERIFIED_NOTE, type Fetcher, type VerifiedConfig } from '../src/autonomy/verified.ts';
import { busPostIds, readSteering, steeredPublish, type SteerEnv, type SteerSetup, type Steering } from '../src/autonomy/steer.ts';
import { decidedNotes, rejectOnHold } from '../src/autonomy/github-decisions.ts';
import { git } from '../src/git.ts';
import { makeRemote } from './helpers.ts';

delete process.env.LODESTAR_AGENT;
delete process.env.LODESTAR_ROLE;

// The fetch trap: nothing in this file may reach the network.
const realFetch = globalThis.fetch;
const fetched: string[] = [];
globalThis.fetch = (async (u: unknown) => {
  fetched.push(String(u));
  throw new Error(`no network in these tests (${String(u)})`);
}) as typeof fetch;
test.after(() => {
  assert.deepEqual(fetched, [], 'no test reached the network');
  globalThis.fetch = realFetch;
});

const CFG: VerifiedConfig = { logins: new Set(['octocat']), decisionsIssue: 7 };
const ON: SteerSetup = { state: 'on', cfg: CFG, issue: 7 };
const UNKNOWN: SteerSetup = { state: 'unknown', reason: 'main could not be fetched (offline)' };
const COMMENTS = '/repos/acme/app/issues/7/comments';
const urlOf = (id: number) => `https://github.com/acme/app/issues/7#issuecomment-${id}`;

const AUTHOR: Agent = { id: 'herald-a', role: 'builder' };
const COUNSEL: Agent = { id: 'legal-l', role: 'reviewer' };
const APPROVER: Agent = { id: 'reviewer-r', role: 'reviewer' };
/** A bus identity with the human role, registered as one. */
const BUS_HUMAN: Agent = { id: 'pat', role: 'human' };
const BUS_HUMANS = new Set([BUS_HUMAN.id]);

const HOLD = resolve({ level: 'autopilot', checks: { publish: 'hold' }, hold_hours: { publish: 2 } }, 'file');
const HUMAN_GATE = resolve({ level: 'guided', checks: { publish: 'human' } }, 'file');
const AUTO = resolve({ level: 'autopilot', checks: { publish: 'auto' } }, 'file');
const LEGAL: PublishConfig = { ...DEFAULT_PUBLISH, legal: { gate: 'agent', humanKinds: [] } };

/** A checkout: a temp folder whose lodestar.yaml has verified mode on or off. */
function checkout(verified: boolean): string {
  const repo = mkdtempSync(join(tmpdir(), 'lodestar-post-decisions-'));
  writeFileSync(join(repo, 'lodestar.yaml'), `humans:\n  github: [octocat]\n  verified: ${verified}\n  decisions_issue: 7\n`);
  return repo;
}
const CHECKOUT_ON = checkout(true);
const CHECKOUT_OFF = checkout(false);

function fixtures(routes: Record<string, unknown>): Fetcher {
  return async (path) => {
    const key = path.replace(/[?&]per_page=100&page=\d+$/, '');
    if (!(key in routes)) throw new Error(`GitHub GET ${key}: 404 Not Found`);
    return routes[key];
  };
}
const never = (): Fetcher => async (path) => {
  throw new Error(`unexpected GitHub call ${path}`);
};
let nextComment = 41;
/** One comment by the listed login, `minutes` after the post was queued. */
const line = (text: string, p: QueuedPost, minutes = 30) => {
  const at = new Date(Date.parse(p.queuedAt) + minutes * 60_000).toISOString();
  return { id: nextComment++, user: { login: 'octocat' }, body: text, created_at: at, updated_at: at };
};
/** `lodestar-bot` is the agents' own account (an `ok` read); `octocat` is the listed login (a `shared` read). */
const env = (login: string, comments: unknown[]): SteerEnv => ({ token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login }, [COMMENTS]: comments }) });
async function read(state: 'ok' | 'shared' | 'missing', e: SteerEnv, setup: SteerSetup = ON): Promise<Steering> {
  const s = await readSteering(setup, e);
  assert.equal(s.read?.state, state);
  return s;
}
const ok = (comments: unknown[] = []) => read('ok', env('lodestar-bot', comments));
const shared = (comments: unknown[] = []) => read('shared', env('octocat', comments));
/** The three ways a read is missing: no token, a failed read, and main's setup unknown. */
const MISSING: Record<string, () => Promise<Steering>> = {
  'no token': () => read('missing', { slug: 'acme/app', fetcher: never }),
  'a failed read': () => read('missing', { token: 't', slug: 'acme/app', fetcher: () => fixtures({ '/user': { login: 'lodestar-bot' } }) }),
  'setup unknown': () => read('missing', { token: 't', slug: 'acme/app', fetcher: never }, UNKNOWN),
};

interface World {
  origin: string;
  /** Where posts are queued. */
  a: string;
  /** Where decisions are made. */
  b: string;
  queue: (body: string) => QueuedPost;
  stored: (id: string) => QueuedPost;
  raw: (id: string) => string;
  busHead: () => string;
}
function world(): World {
  const { origin, clones } = makeRemote(2);
  const [a, b] = clones as [string, string];
  return {
    origin,
    a,
    b,
    queue: (body) => queuePost(a, AUTHOR, { channel: 'linkedin', body }),
    stored: (id) => listPosts(fetchBus(b)).find((p) => p.id === id)!,
    raw: (id) => fetchBus(b).read(`posts/${id}.json`) ?? '',
    busHead: () => git(origin, ['rev-parse', 'refs/heads/lodestar-bus']).trim(),
  };
}

interface Judged {
  policy?: Policy;
  config?: PublishConfig;
  /** The checkout the base reads. */
  repo?: string;
  /** Who the checkout's own reading says is a human on the bus. */
  humans?: Set<string>;
  /** Hours after the post was queued. */
  after?: number;
}
/** `posts approve` as the CLI runs it: the real `decidePost`, allowed by `steeredPublish` over the real base. */
function approve(w: World, s: Steering, actor: Agent, id: string, { policy = HOLD, config = DEFAULT_PUBLISH, repo = CHECKOUT_ON, humans = new Set(), after = 3 }: Judged = {}): QueuedPost {
  const ids = busPostIds(fetchBus(w.b));
  return decidePost(w.b, actor, id, 'approve', undefined, (p) => {
    const now = Date.parse(p.queuedAt) + after * 3600_000;
    const base = (): Verdict => publishInVerified(repo, policy, config, p, approveVerdict(policy, config, actor, p, now, humans));
    return steeredPublish(s, { policy, config, agent: actor, post: p, postIds: ids, now, humans }, base);
  });
}
/** The refusal `approve` throws, or the approved post's state when it passed. */
function approval(w: World, s: Steering, actor: Agent, id: string, j: Judged = {}): string {
  try {
    return approve(w, s, actor, id, j).state;
  } catch (e) {
    assert.ok(e instanceof BusConflict, String(e));
    return e.message;
  }
}
const reject = (w: World, s: Steering, actor: Agent, id: string, typed?: string) => rejectOnHold(w.b, actor, s, fetchBus(w.b), id, typed);

const HOW = (id: string) => `${VERIFIED_NOTE}. Rejecting a post on the bus records a hold a listed login gave with a comment line \`post ${id}: hold\` on the decisions issue`;
const NOT_A_HOLD = (id: string) => `${HOW(id)}, and the newest line that counts for this post is not a hold. Nothing was written`;
const SHARED = (id: string) => `${HOW(id)}, and agents share a listed account (or verified mode on main is unknown), so nobody can tell who wrote a line and nothing is recorded from it: the hold itself still stops the post. Nothing was written`;
const HINT = (id: string) => `. ${VERIFIED_NOTE}; a listed login can pass it with a comment line \`post ${id}: Approved\` on issue #7`;
const HELD = (id: string, comment: number) => `held on GitHub: \`post ${id}: ...\` by octocat (${urlOf(comment)}), so it is not published. ${VERIFIED_NOTE}`;
const WAITS = (id: string) =>
  `${sharedCredentialReason('octocat')}. ${VERIFIED_NOTE}; while agents share a listed account a \`post ${id}: Approved\` line on issue #7 can't count and a hold window can't pass on silence, so this post waits. It ends when agents have their own account, or verified mode is turned off (humans.verified: false in lodestar.yaml on main)`;
/** The verified publish verdict's own two sentences (src/autonomy/verified.ts), true whatever the read is. */
const ONLY_SAY = `. ${VERIFIED_NOTE}; the only human say on a post that can count is a listed login's comment line on the decisions issue (humans.decisions_issue, decision 0050)`;
const CANT_PASS = `${VERIFIED_NOTE}. This post's hold window can't pass, because a human's objection to a post can't be read from GitHub yet in a way that makes silence count: that takes a decisions issue (humans.decisions_issue, decision 0050) read with an account agents don't share, and no bus identity counts as a human: set the publish check to auto with no hold, or humans.verified: false`;
const SHUT = (reason: string, issue: number) =>
  `${reason}. ${VERIFIED_NOTE}; a listed login can hold this post on ${issue ? `issue #${issue}` : 'the decisions issue'}, and while that can't be read its hold window stays shut. It ends when the decisions issue can be read again`;

test('separate actors: author, legal passer and approver are three ids; the author never approves, and may record a rejection after a hold', async () => {
  const w = world();
  const p = w.queue('three parties');
  recordLegal(w.b, COUNSEL, p.id, 'pass');
  const silent = await ok();
  const j = { policy: AUTO, config: LEGAL };
  assert.equal(approval(w, silent, AUTHOR, p.id, j), 'the author of a post never approves it, whatever role it declares');
  assert.equal(approval(w, silent, { ...AUTHOR, role: 'human' }, p.id, j), 'the author of a post never approves it, whatever role it declares');
  assert.equal(approval(w, silent, COUNSEL, p.id, j), 'the agent that passed the legal gate cannot also approve the post');
  assert.equal(w.stored(p.id).state, 'queued');
  assert.equal(approval(w, silent, APPROVER, p.id, j), 'approved');
  const done = w.stored(p.id);
  assert.deepEqual([done.author, done.legal?.by, done.decidedBy], [AUTHOR.id, COUNSEL.id, APPROVER.id], 'three separate ids on the record');

  // The author records the rejection a listed login gave: recording is not deciding.
  const held = w.queue('the author records a no');
  const hold = line(`post ${held.id}: hold`, held);
  const r = reject(w, await ok([hold]), AUTHOR, held.id);
  assert.equal(r.ok, true);
  const rejected = w.stored(held.id);
  assert.deepEqual([rejected.state, rejected.decidedBy, rejected.reason], ['rejected', AUTHOR.id, `held on GitHub by octocat (${urlOf(hold.id)})`]);
  assert.deepEqual(r.ok && r.authority, { login: 'octocat', url: urlOf(hold.id) });
  assert.deepEqual(r.ok && r.post, rejected, 'what is returned is what was written');
});

test('rejection in verified mode: recorded only on an ok read whose newest counted line since the post was queued is a hold', async () => {
  const w = world();
  const p = w.queue('held, then rejected');
  const before = w.raw(p.id);
  const head = w.busHead();
  const refused = (r: ReturnType<typeof reject>, reason: string, label: string) => {
    assert.deepEqual(r, { ok: false, reason }, label);
    assert.equal(w.raw(p.id), before, `${label}: the record is byte for byte as it was`);
    assert.equal(w.busHead(), head, `${label}: nothing was written to the bus`);
  };
  refused(reject(w, await ok(), APPROVER, p.id), NOT_A_HOLD(p.id), 'silence');
  refused(reject(w, await ok([line(`post ${p.id}: hold`, p, -30)]), APPROVER, p.id), NOT_A_HOLD(p.id), 'a hold from before the post was queued');
  refused(reject(w, await ok([line(`post ${p.id}: hold`, p, 30), line(`post ${p.id}: Approved`, p, 40)]), APPROVER, p.id), NOT_A_HOLD(p.id), 'a newer Approved after the hold');
  refused(reject(w, await ok([{ ...line(`post ${p.id}: hold`, p), user: { login: 'mallory' } }]), APPROVER, p.id), NOT_A_HOLD(p.id), 'a hold by a login that is not listed');
  // A shared read: the hold stops the post, but its rejection is not recorded (the line may be an agent's).
  refused(reject(w, await shared(), APPROVER, p.id), SHARED(p.id), 'shared, silent');
  refused(reject(w, await shared([line(`post ${p.id}: hold`, p)]), APPROVER, p.id), SHARED(p.id), 'shared, with a hold');
  refused(reject(w, await shared([line(`post ${p.id}: hold`, p)]), BUS_HUMAN, p.id), SHARED(p.id), 'shared, with a hold, a bus human');
  // A missing read decides nothing.
  for (const [name, missing] of Object.entries(MISSING)) {
    const s = await missing();
    refused(reject(w, s, APPROVER, p.id), `${HOW(p.id)}, which can't be read now: ${s.read!.reason}. Nothing was written`, name);
    refused(reject(w, s, BUS_HUMAN, p.id), `${HOW(p.id)}, which can't be read now: ${s.read!.reason}. Nothing was written`, `${name}, a bus human`);
  }
  refused(reject(w, await ok([line('post nope: hold', p)]), APPROVER, 'nope'), 'no queued post nope', 'a post that is not on the bus');

  // An ok read with a hold: recorded. The agent is the actor, the listed login the authority, the typed reason follows.
  const hold = line(`post ${p.id}: hold`, p, 50);
  const r = reject(w, await ok([line(`post ${p.id}: Approved`, p, 40), hold]), APPROVER, p.id, 'off message');
  assert.equal(r.ok, true);
  const stored = w.stored(p.id);
  assert.deepEqual([stored.state, stored.decidedBy, stored.reason], ['rejected', APPROVER.id, `held on GitHub by octocat (${urlOf(hold.id)}); off message`]);
  assert.notEqual(w.busHead(), head);
  assert.deepEqual(decidedNotes(stored, r.ok ? r.authority : undefined), [`recorded by ${APPROVER.id}; decided on GitHub by octocat (${urlOf(hold.id)})`]);
  // Decided once: a second rejection is the bus's own refusal.
  const again = await ok([hold]);
  assert.throws(() => reject(w, again, APPROVER, p.id), /is already rejected/);
});

test('a stale checkout (main on, checkout off): approval answers as decision 0077 pins; a bus human rejects nothing without a hold', async () => {
  const w = world();
  const p = w.queue('from a stale checkout');
  const stale = { repo: CHECKOUT_OFF, humans: BUS_HUMANS };
  // Approval: at main a bus human passes no check, whatever this checkout's lodestar.yaml says.
  assert.equal(approval(w, await ok(), BUS_HUMAN, p.id, { ...stale, policy: HUMAN_GATE }), `only a human can pass a post through the publish gate here${HINT(p.id)}`);
  assert.equal(approval(w, await shared(), BUS_HUMAN, p.id, { ...stale, policy: HUMAN_GATE }), WAITS(p.id));
  assert.equal(approval(w, await MISSING['no token']!(), BUS_HUMAN, p.id, { ...stale, policy: HUMAN_GATE }), SHUT('no GITHUB_TOKEN is set, so GitHub evidence of a human decision cannot be read and counts as missing', 7));
  assert.equal(w.stored(p.id).state, 'queued');
  // Rejection never reads the checkout: with steering on, a bus human records only what a listed login held.
  assert.deepEqual(reject(w, await ok(), BUS_HUMAN, p.id), { ok: false, reason: NOT_A_HOLD(p.id) });
  assert.equal(w.stored(p.id).state, 'queued');
  const hold = line(`post ${p.id}: hold`, p);
  const held = await ok([hold]);
  assert.equal(approval(w, held, BUS_HUMAN, p.id, { ...stale, policy: HUMAN_GATE }), HELD(p.id, hold.id), 'a held post is not approved from a stale checkout');
  const r = reject(w, held, BUS_HUMAN, p.id);
  assert.deepEqual(r.ok && [r.post.state, r.post.decidedBy, r.authority.login], ['rejected', BUS_HUMAN.id, 'octocat'], 'the bus human is the recorder, the listed login the authority');
  // An approval on GitHub passes it for an agent, from a stale checkout as from any other.
  const q = w.queue('approved on GitHub');
  const yes = line(`post ${q.id}: Approved`, q);
  assert.equal(approval(w, await ok([yes]), APPROVER, q.id, { ...stale, policy: HUMAN_GATE }), 'approved');
});

test('a shared read: a post that waits for a human is not approved, with or without a line, and no rejection is recorded', async () => {
  const w = world();
  const p = w.queue('under a shared read');
  const before = w.raw(p.id);
  for (const comments of [[], [line(`post ${p.id}: Approved`, p)]]) {
    // From a checkout that has verified mode on, the base refuses first, in its own two sentences.
    assert.equal(approval(w, await shared(comments), APPROVER, p.id, { policy: HOLD }), CANT_PASS);
    assert.equal(approval(w, await shared(comments), APPROVER, p.id, { policy: HUMAN_GATE }), `only a human can pass a post through the publish gate here${ONLY_SAY}`);
    // From a stale checkout the base would pass a window on silence: decision 0077's refusal stands.
    assert.equal(approval(w, await shared(comments), APPROVER, p.id, { policy: HOLD, repo: CHECKOUT_OFF, humans: BUS_HUMANS }), WAITS(p.id), 'silence proves nothing, and an approval cannot count');
  }
  const hold = line(`post ${p.id}: hold`, p);
  assert.equal(approval(w, await shared([hold]), APPROVER, p.id), HELD(p.id, hold.id), 'a hold still holds');
  assert.deepEqual(reject(w, await shared(), APPROVER, p.id), { ok: false, reason: SHARED(p.id) });
  assert.deepEqual(reject(w, await shared([hold]), APPROVER, p.id), { ok: false, reason: SHARED(p.id) });
  assert.equal(w.raw(p.id), before, 'the record is byte for byte as it was');
});

test('a missing read (no token, a failed read, setup unknown): a held post is not approved, and nothing is rejected or written', async () => {
  const w = world();
  const p = w.queue('under a missing read');
  const before = w.raw(p.id);
  const head = w.busHead();
  for (const [name, missing] of Object.entries(MISSING)) {
    const s = await missing();
    const issue = name === 'setup unknown' ? 0 : 7;
    // From a checkout that has verified mode on, the base refuses first, in its own two sentences.
    assert.equal(approval(w, s, APPROVER, p.id, { policy: HOLD }), CANT_PASS, name);
    assert.equal(approval(w, s, APPROVER, p.id, { policy: HUMAN_GATE }), `only a human can pass a post through the publish gate here${ONLY_SAY}`, name);
    // From a stale checkout the base would pass the elapsed window: decision 0075's refusal stands.
    assert.equal(approval(w, s, APPROVER, p.id, { policy: HOLD, repo: CHECKOUT_OFF, humans: BUS_HUMANS }), SHUT(s.read!.reason!, issue), name);
    assert.equal(reject(w, s, APPROVER, p.id).ok, false, name);
  }
  assert.equal(w.raw(p.id), before);
  assert.equal(w.busHead(), head, 'nothing was written to the bus');
});

test('a pending legal gate: an unedited Approved does not approve the post; a rejection after a hold still goes through', async () => {
  const w = world();
  const p = w.queue('legal has not passed this');
  const pending = 'waiting at the legal gate: an agent other than its author must record a pass (`lodestar posts legal ID --pass`)';
  assert.equal(approval(w, await ok([line(`post ${p.id}: Approved`, p)]), APPROVER, p.id, { policy: HUMAN_GATE, config: LEGAL }), pending);
  assert.equal(approval(w, await ok([line(`post ${p.id}: Approved`, p)]), APPROVER, p.id, { policy: AUTO, config: LEGAL }), pending);
  assert.equal(w.stored(p.id).state, 'queued');
  assert.equal(w.stored(p.id).legal, undefined);
  const hold = line(`post ${p.id}: hold`, p, 45);
  const r = reject(w, await ok([line(`post ${p.id}: Approved`, p), hold]), COUNSEL, p.id);
  assert.deepEqual(r.ok && [r.post.state, r.post.decidedBy, r.post.legal], ['rejected', COUNSEL.id, undefined], 'no legal verdict is needed to record a no');
});

test('a short handle two posts share: a hold by handle holds both, an approval by handle lifts neither, so the rejection is still recorded', async () => {
  const w = world();
  // Two ids whose handles collide (the pair test/steer.test.ts fixes); records written around the API.
  const [ONE, TWIN, HANDLE] = ['20261215T080000000Z-builder-a-1a2b', '20261215T090000208Z-builder-c-3b1d', 'eef3aa'];
  const record = (id: string) => ({ id, author: AUTHOR.id, theater: 'social', channel: 'linkedin', body: 'hi', state: 'queued', queuedAt: '2026-12-15T09:30:00.000Z' });
  transact(w.a, 'two posts', { name: 't', email: 't@example.invalid' }, () => [ONE, TWIN].map((id) => ({ path: `posts/${id}.json`, content: JSON.stringify(record(id)) })));
  const p = w.stored(ONE);
  const hold = line(`post ${HANDLE}: hold`, p, 30);
  const s = await ok([hold, line(`post ${HANDLE}: Approved`, p, 40)]);
  // The approval names two posts, so it approves none: the hold is still the newest line that counts for each.
  const r = reject(w, s, APPROVER, ONE);
  assert.deepEqual(r.ok && [r.post.state, r.authority.url], ['rejected', urlOf(hold.id)]);
  assert.equal(w.stored(TWIN).state, 'queued', 'the other post is held, not rejected: nobody ran the command for it');
});

test('a hold in an edited comment: the post stays held, no rejection is recorded and the record is byte for byte as it was; the same hold unedited is recorded', async () => {
  const w = world();
  const p = w.queue('held by a comment that was changed later');
  const hold = line(`post ${p.id}: hold`, p);
  const edited = { ...hold, updated_at: new Date(Date.parse(hold.created_at) + 60_000).toISOString() };
  const before = w.raw(p.id);
  const head = w.busHead();
  const s = await ok([edited]);
  assert.equal(s.read!.comments[0]!.edited, true);
  // The hold itself still stops the post.
  assert.match(approval(w, s, APPROVER, p.id, { policy: AUTO }), /^held on GitHub/);
  for (const actor of [APPROVER, BUS_HUMAN]) {
    assert.deepEqual(reject(w, s, actor, p.id), {
      ok: false,
      reason: `${VERIFIED_NOTE}. Rejecting a post on the bus records a hold a listed login gave with a comment line \`post ${p.id}: hold\` on the decisions issue, and the newest line that counts for this post is a hold in an edited comment, which is never recorded: the hold itself still stops the post. Nothing was written`,
    });
  }
  // A comment with no proof it was never changed counts as edited.
  const { updated_at: _, ...unproven } = hold;
  assert.equal(reject(w, await ok([unproven]), APPROVER, p.id).ok, false);
  assert.equal(w.raw(p.id), before);
  assert.equal(w.busHead(), head, 'nothing was written to the bus');
  const r = reject(w, await ok([hold]), APPROVER, p.id);
  assert.deepEqual(r.ok && [r.post.state, r.authority.url], ['rejected', urlOf(hold.id)]);
});

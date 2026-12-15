/**
 * OPP-0100: every Observatory command needs an identity registered as a human on the bus, read fresh
 * when the command runs, and refuses (writing nothing) otherwise. approve-post and reject-post keep
 * their own rule (test/warroom-publish.test.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BUS_BRANCH, transact } from '../src/bus/bus.ts';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { DISPATCH_CMD_ENV } from '../src/dispatch/launcher.ts';
import { LiveCommander, type MergeDeps } from '../src/warroom/commands.ts';
import { buildSnapshot } from '../src/warroom/model.ts';
import type { CommandName, WarInput } from '../src/warroom/types.ts';
import { makeRemote } from './helpers.ts';

const ops: Agent = { id: 'ops-1', role: 'human' };
const riley: Agent = { id: 'riley', role: 'human' };
const builder: Agent = { id: 'builder-a', role: 'builder' };

/** One call per command, with arguments that pass its own validation. */
const CALLS: [CommandName, Record<string, string>][] = [
  ['message', { to: 'builder-a', body: 'hello' }],
  ['decide', { verdict: 'approve', to: 'builder-a', replyTo: '20261215T000000Z-builder-a-1234', opp: 'OPP-0001' }],
  ['dispatch', { opp: 'OPP-0001', to: 'builder-a', note: 'go' }],
  ['assign', { opp: 'OPP-0001', agent: 'builder-a' }],
  ['release-claim', { opp: 'OPP-0001' }],
  ['merge', { pr: '7' }],
  ['check-app', { app: 'no-such-app' }],
  ['ship', { app: 'no-such-app' }],
];

const busTip = (origin: string): string => execFileSync('git', ['ls-remote', origin, `refs/heads/${BUS_BRANCH}`], { encoding: 'utf8' }).trim();

/** Merge dependencies that record every call and never reach GitHub. */
function stubDeps(): { deps: MergeDeps; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      api: async (_t, path) => (calls.push(`api ${path}`), {}),
      prHead: () => (calls.push('prHead'), 'a'.repeat(40)),
      token: () => (calls.push('token'), ''),
      slug: () => (calls.push('slug'), 'o/r'),
    },
  };
}

/** A dispatch hook that leaves a file behind if it ever starts. */
function hookStub(): { command: string; out: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-hook-'));
  const command = join(dir, 'hook.sh');
  const out = join(dir, 'started');
  writeFileSync(command, `#!/bin/sh\ntouch "${out}"\n`);
  chmodSync(command, 0o755);
  return { command, out, dir };
}

async function withHook<T>(command: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env[DISPATCH_CMD_ENV];
  process.env[DISPATCH_CMD_ENV] = command;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[DISPATCH_CMD_ENV];
    else process.env[DISPATCH_CMD_ENV] = saved;
  }
}

const settle = () => new Promise((r) => setTimeout(r, 300));
const cleanup = (origin: string) => rmSync(dirname(origin), { recursive: true, force: true });

test('live: an identity that only declares the human role is refused on every command, before anything runs or is written', async () => {
  const { origin, clones: [a] } = makeRemote(1);
  hello(a!, 'human', 'riley');
  const hook = hookStub();
  const { deps, calls } = stubDeps();
  const cmd = new LiveCommander(a!, ops, deps);
  const before = busTip(origin);
  await withHook(hook.command, async () => {
    for (const [c, args] of CALLS) {
      const r = await cmd.run(c, args);
      assert.equal(r.ok, false, c);
      assert.match(r.message, /^ops-1 declares the human role but is not registered as a human on the bus; only a registered human gives commands from the Observatory\. The human registers with `lodestar hello --role human --id ops-1`\.$/, c);
    }
    await settle();
  });
  assert.equal(busTip(origin), before, 'the bus is unchanged');
  assert.deepEqual(calls, [], 'no token read, no GitHub call');
  assert.equal(existsSync(hook.out), false, 'the dispatch hook never started');
  rmSync(hook.dir, { recursive: true, force: true });
  cleanup(origin);
});

test('live: a registered human gets past the identity check on every command, read fresh per command', async () => {
  const { origin, clones: [a] } = makeRemote(1);
  // Built before riley registers: the check is not cached.
  const cmd = new LiveCommander(a!, riley, stubDeps().deps);
  const early = await cmd.run('message', { to: 'builder-a', body: 'too soon' });
  assert.equal(early.ok, false);
  assert.match(early.message, /riley declares the human role but is not registered/);
  hello(a!, 'human', 'riley');

  const hook = hookStub();
  const { deps, calls } = stubDeps();
  const live = new LiveCommander(a!, riley, deps);
  const results = await withHook(hook.command, async () => {
    const out: Record<string, { ok: boolean; message: string }> = {};
    for (const [c, args] of CALLS) out[c] = await (c === 'message' ? cmd : live).run(c, args);
    await settle();
    return out;
  });
  for (const c of ['message', 'decide', 'dispatch', 'assign', 'release-claim'] as const) assert.ok(results[c]!.ok, `${c}: ${results[c]!.message}`);
  assert.match(results.dispatch!.message, /dispatch hook started/);
  assert.equal(existsSync(hook.out), true, 'a registered human starts the hook');
  // The rest reach their own checks.
  assert.match(results.merge!.message, /merging needs GITHUB_TOKEN/);
  assert.deepEqual(calls, ['token', 'slug']);
  assert.match(results['check-app']!.message, /unknown app no-such-app/);
  assert.match(results.ship!.message, /unknown app no-such-app/);
  rmSync(hook.dir, { recursive: true, force: true });
  cleanup(origin);
});

test('live: an unreadable presence record refuses every command with the reason (fail closed)', async () => {
  const { origin, clones: [a] } = makeRemote(1);
  hello(a!, 'human', 'riley');
  transact(a!, 'broken', identityOf(builder), () => [{ path: 'agents/x.json', content: '[]' }]);
  const { deps, calls } = stubDeps();
  const cmd = new LiveCommander(a!, riley, deps);
  const before = busTip(origin);
  for (const [c, args] of CALLS) {
    const r = await cmd.run(c, args);
    assert.equal(r.ok, false, c);
    assert.match(r.message, /^Refused: who is a registered human can't be read \(.*cannot tell who is a human/, c);
  }
  assert.equal(busTip(origin), before);
  assert.deepEqual(calls, []);
  cleanup(origin);
});

const NOW = Date.parse('2026-12-15T12:00:00Z');
function input(over: Partial<WarInput> = {}): WarInput {
  return {
    mode: 'live',
    source: 'test',
    now: NOW,
    me: ops,
    opportunities: [],
    agents: [],
    claims: [{ opp: 'OPP-0001', agent: 'builder-a', branch: 'opp/OPP-0001-x', claimedAt: '2026-12-12T10:00:00Z', heartbeatAt: '2026-12-13T11:00:00Z' }],
    messages: [{ id: '20261215T110000Z-builder-a-1234', at: '2026-12-15T11:00:00Z', from: 'builder-a', to: ['human'], kind: 'decision-request', opp: 'OPP-0001', body: 'plan' }],
    events: [],
    posts: [{ id: '20261215T110000Z-builder-a-abcd', author: 'builder-a', theater: 'social', channel: 'x', body: 'hi', state: 'queued', queuedAt: '2026-12-15T11:00:00Z' }],
    prs: [],
    apps: [],
    warnings: [],
    ...over,
  } as WarInput;
}

test('model: an unregistered identity sees every command disabled with the reason; a registered human sees none', () => {
  const blocked = buildSnapshot(input({ humans: ['human', 'riley'] }));
  assert.match(blocked.commandBlock!, /^Can't act here: ops-1 declares the human role but is not registered as a human on the bus\. The human registers with: lodestar hello --role human --id ops-1$/);
  const actions = [...blocked.gates.flatMap((g) => g.entries.flatMap((e) => e.actions)), ...blocked.oracle.needsYou.flatMap((n) => n.actions)];
  assert.ok(actions.some((a) => a.cmd === 'decide') && actions.some((a) => a.cmd === 'release-claim'));
  for (const a of actions) {
    if (a.cmd === 'approve-post' || a.cmd === 'reject-post') assert.match(a.disabled!, /^Can't decide here: ops-1 declares the human role/, 'post wording unchanged');
    else assert.equal(a.disabled, blocked.commandBlock, a.cmd);
  }

  const ok = buildSnapshot(input({ me: riley, humans: ['human', 'riley'] }));
  assert.equal(ok.commandBlock, undefined);
  for (const a of ok.gates.flatMap((g) => g.entries.flatMap((e) => e.actions))) assert.equal(a.disabled, undefined, a.cmd);

  const unreadable = buildSnapshot(input({ me: riley, humansError: 'unreadable presence record(s) on the bus: agents/x.json' }));
  assert.match(unreadable.commandBlock!, /^Can't act here: who is a registered human can't be read/);

  // Not checked (demo, or no bus): nothing is blocked; a snapshot stays read-only.
  assert.equal(buildSnapshot(input({ humans: undefined })).commandBlock, undefined);
  const snap = buildSnapshot(input({ mode: 'snapshot', humans: ['human'] }));
  assert.equal(snap.commandBlock, undefined);
  assert.ok(snap.gates.flatMap((g) => g.entries.flatMap((e) => e.actions)).every((a) => a.disabled === 'read-only view'));
});

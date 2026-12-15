import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchBus } from '../src/bus/bus.ts';
import { listEvents } from '../src/bus/events.ts';
import { listSnapshots } from '../src/channels/monitor.ts';
import { loadChannels } from '../src/channels/registry.ts';
import { readLive } from '../src/warroom/sources.ts';
import { makeRemote } from './helpers.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// Absolute, because the child runs inside a temp clone with no node_modules.
const tsx = import.meta.resolve('tsx');
const env = { ...process.env, LODESTAR_AGENT: 'builder-a', LODESTAR_ROLE: 'builder', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

function run(cwd: string, ...args: string[]): { out: string; code: number } {
  try {
    return { out: execFileSync(process.execPath, ['--import', tsx, cli, ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { out: `${err.stdout ?? ''}${err.stderr ?? ''}`, code: err.status ?? 1 };
  }
}

test('channels: plan one, a human readies it, check it, and it shows up everywhere', async () => {
  const { clones: [repo] } = makeRemote(1);
  run(repo!, 'hello', '--role', 'builder', '--id', 'builder-a');

  const planned = run(repo!, 'channels', 'new', '--platform', 'x', '--name', 'Acme Tea', '--purpose', 'Product news and replies', '--start', '2027-01-04');
  assert.equal(planned.code, 0, planned.out);
  assert.match(planned.out, /planned x-acme-tea/);
  const kit = readFileSync(join(repo!, 'channels', 'x-acme-tea', 'launch-kit.md'), 'utf8');
  assert.ok(kit.indexOf('## Your part') < kit.indexOf('## Handle options'), 'the human part comes first');
  assert.equal(loadChannels(repo!).channels[0]?.status, 'planned');

  // A planned channel is never read, and going live needs a handle.
  assert.match(run(repo!, 'channels', 'check').out, /Nothing to read/);
  const early = run(repo!, 'channels', 'set', 'x-acme-tea', '--status', 'live');
  assert.equal(early.code, 1);
  assert.match(early.out, /needs a handle/);

  // The human signed up; the channel is connected to the mock adapter for the test.
  assert.equal(run(repo!, 'channels', 'set', 'x-acme-tea', '--status', 'live', '--handle', '@acmetea', '--adapter', 'mock').code, 0);
  assert.match(run(repo!, 'channels', 'list').out, /x-acme-tea\s+x\s+@acmetea\s+live\s+human\s+yes/);

  const dry = run(repo!, 'channels', 'check', '--dry-run');
  assert.match(dry.out, /dry run: 1 read, nothing written/);
  assert.equal(listSnapshots(fetchBus(repo!)).length, 0);

  const checked = run(repo!, 'channels', 'check');
  assert.equal(checked.code, 0, checked.out);
  assert.match(checked.out, /1 snapshot\(s\) on the bus/);
  const snaps = listSnapshots(fetchBus(repo!));
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0]!.by, 'builder-a');

  const status = JSON.parse(run(repo!, 'channels', 'status', '--json').out) as { id: string; followers?: number; adapter?: string }[];
  assert.equal(status[0]!.id, 'x-acme-tea');
  assert.equal(status[0]!.adapter, 'mock');
  assert.ok(typeof status[0]!.followers === 'number');

  const live = await readLive(repo!, null, { reliability: false });
  assert.equal(live.channels?.[0]?.id, 'x-acme-tea');
  assert.match(run(repo!, 'report').out, /\*\*Channels\*\*\n- x @acmetea \(x-acme-tea\)/);
});

test('channels: a channel in trouble logs one warning, and validate catches a broken registry', () => {
  const { clones: [repo] } = makeRemote(1);
  run(repo!, 'hello', '--role', 'builder', '--id', 'builder-a');
  writeFileSync(
    join(repo!, 'channels.yaml'),
    'channels:\n  - id: x-acme-tea\n    platform: x\n    handle: acmetea\n    purpose: Product news\n    owner: human\n    status: live\n    adapter: { use: mock, repliesWaiting: 12, oldestWaitingHours: 30 }\n',
  );
  assert.match(run(repo!, 'channels', 'check').out, /warning logged: channel x-acme-tea/);
  run(repo!, 'channels', 'check');
  assert.equal(listEvents(fetchBus(repo!)).filter((e) => e.title.startsWith('channel x-acme-tea')).length, 1, 'still in trouble is not news');
  assert.match(run(repo!, 'channels', 'status').out, /trouble/);

  assert.equal(run(repo!, 'validate').code, 0);
  writeFileSync(join(repo!, 'channels.yaml'), 'channels:\n  - id: x-acme-tea\n    platform: nowhere\n    purpose: Product news\n    owner: human\n    status: live\n    adapter: { use: mock, token_env: "sk-secret value" }\n');
  const bad = run(repo!, 'validate');
  assert.equal(bad.code, 1);
  assert.match(bad.out, /channels\.yaml/);
  assert.doesNotMatch(bad.out, /sk-secret/, 'a pasted secret is never echoed');
  assert.equal(run(repo!, 'channels', 'list').code, 1);
  assert.ok(!existsSync(join(repo!, 'channels', 'x-acme-tea')));
});

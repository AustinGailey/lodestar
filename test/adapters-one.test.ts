/**
 * OPP-0058: one adapter interface (ChannelAdapter, src/channels/types.ts) for reading and posting,
 * one loader for a project's module, and `use: channel` under publish.adapters. Every adapter here
 * is a local file that writes to the temp repo: nothing reads or posts to a real channel.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Agent } from '../src/bus/agents.ts';
import { fetchBus } from '../src/bus/bus.ts';
import { decidePost, listPosts, queuePost } from '../src/bus/posts.ts';
import { loadChannelAdapter } from '../src/channels/adapters.ts';
import { checkChannels } from '../src/channels/monitor.ts';
import { CHANNELS_FILE, loadChannels } from '../src/channels/registry.ts';
import { canPublish, type ChannelAdapter, type PostingAdapter } from '../src/channels/types.ts';
import { loadAdapter } from '../src/publish/adapters.ts';
import { adapterFor, parsePublish } from '../src/publish/config.ts';
import { describeResult, runDue } from '../src/publish/run.ts';
import { makeRemote } from './helpers.ts';

const author: Agent = { id: 'herald-a', role: 'builder' };
const runner: Agent = { id: 'reviewer-r', role: 'reviewer' };
const human: Agent = { id: 'pat', role: 'human' };

/** A project's adapter with both halves. `publish` appends to a file in the repo instead of sending anything. */
const BOTH = `import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export default (config) => ({
  name: 'acme-forum',
  async read(channel) { return { followers: 42, note: 'room ' + config.room + ' of ' + channel.id }; },
  async publish(post, ctx) {
    appendFileSync(join(ctx.repo, 'sent.log'), post.id + '\\n');
    return { url: 'https://example.invalid/' + config.room + '/' + post.id };
  },
});
`;
const READS_ONLY = `export default { name: 'acme-reader', async read() { return { followers: 7 }; } };\n`;

const entry = (id: string, rest: string) => `  - { id: ${id}, platform: other, handle: ${id}, purpose: Talk about tea, owner: human, ${rest} }`;

function project(dir: string, channels: string[], publish?: string) {
  mkdirSync(join(dir, 'tools'), { recursive: true });
  writeFileSync(join(dir, 'tools', 'both.mjs'), BOTH);
  writeFileSync(join(dir, 'tools', 'reader.mjs'), READS_ONLY);
  writeFileSync(join(dir, CHANNELS_FILE), ['channels:', ...channels, ''].join('\n'));
  if (publish) writeFileSync(join(dir, 'lodestar.yaml'), publish);
}

const approvedPost = (a: string, b: string, channel: string, body = 'Hello') => {
  const p = queuePost(a, author, { channel, body });
  decidePost(b, human, p.id, 'approve');
  return p;
};

test('one type: a posting adapter is a channel adapter with publish, and nothing else', () => {
  const reads: ChannelAdapter = { name: 'r', async read() { return {}; } };
  const posts: PostingAdapter = { name: 'p', async publish() { return {}; } };
  const asChannel: ChannelAdapter = posts; // compiles: the same interface
  assert.equal(canPublish(asChannel), true);
  assert.equal(canPublish(reads), false);
});

test('one module with read and publish serves channels check and posts run', async () => {
  const { clones: [a, b] } = makeRemote(2);
  project(b!, [entry('forum-acme-tea', 'status: live, adapter: { use: ./tools/both.mjs, room: general }')]);
  const { channels, errors } = loadChannels(b!);
  assert.deepEqual(errors, []);

  // channels check: the module's `read`.
  const { snapshots } = await checkChannels(b!, runner, channels);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]!.ok, true);
  assert.equal(snapshots[0]!.adapter, 'acme-forum');
  assert.deepEqual(snapshots[0]!.reading, { followers: 42, note: 'room general of forum-acme-tea' });

  // posts run: the same entry, through `use: channel`.
  const config = parsePublish({ adapters: { 'forum-acme-tea': 'channel' } });
  const p = approvedPost(a!, b!, 'forum-acme-tea');
  const [sent] = await runDue(b!, runner, { config, env: {} });
  assert.equal(sent!.outcome, 'published', sent!.detail);
  assert.equal(sent!.adapter, 'acme-forum');
  assert.equal(sent!.url, `https://example.invalid/general/${p.id}`);
  assert.equal(readFileSync(join(b!, 'sent.log'), 'utf8'), `${p.id}\n`);
  assert.equal(listPosts(fetchBus(a!)).find((x) => x.id === p.id)!.state, 'published');

  // The same module named directly under publish.adapters loads through the same loader.
  const direct = await loadAdapter(b!, adapterFor(parsePublish({ adapters: { community: { use: './tools/both.mjs', room: 'side' } } }), 'Community'));
  assert.equal(direct.name, 'acme-forum');
  assert.equal(typeof direct.read, 'function', 'the read half is still there');
  const same = await loadChannelAdapter(b!, channels[0]!);
  assert.equal(same!.name, direct.name);
});

test('use: channel refuses whatever is unclear, and never falls back to sending', async () => {
  const { clones: [repo] } = makeRemote(1);
  project(repo!, [
    entry('forum-live', 'status: live, adapter: { use: ./tools/both.mjs, room: general }'),
    entry('forum-paused', 'status: paused, adapter: ./tools/both.mjs'),
    entry('forum-bare', 'status: ready'),
    entry('forum-reader', 'status: live, adapter: ./tools/reader.mjs'),
    '  - { id: instagram-acme-tea, platform: instagram, handle: acme-tea-ig, purpose: Show the tea, owner: human, status: live, adapter: { use: instagram, account: "17841400000000000", token_env: META_ACCESS_TOKEN } }',
    entry('demo-mock', 'status: live, adapter: mock'),
  ]);
  const load = (channel?: string) => loadAdapter(repo!, { use: 'channel' }, channel);
  assert.equal((await load('forum-live')).name, 'acme-forum');
  assert.equal((await load(' Forum-Live ')).name, 'acme-forum', 'a post\'s channel is free text: case and spaces do not matter');
  await assert.rejects(load('linkedin'), /needs the post's channel to be a channel id in channels\.yaml/);
  await assert.rejects(load(undefined), /needs the post's channel to be a channel id/);
  await assert.rejects(load('acme-tea-ig'), /no such channel/, 'a handle is not an id');
  await assert.rejects(load('forum-paused'), /channel forum-paused is paused; posts go out to a ready or live channel only/);
  await assert.rejects(load('forum-bare'), /channel forum-bare names no adapter/);
  await assert.rejects(load('forum-reader'), /adapter of channel forum-reader \("acme-reader"\) has no publish: it only reads/);
  await assert.rejects(load('instagram-acme-tea'), /\("instagram"\) has no publish: it only reads/, 'a built-in reader does not post');
  // A module named directly that only reads is refused the same way.
  await assert.rejects(loadAdapter(repo!, { use: './tools/reader.mjs' }), /adapter module "\.\/tools\/reader\.mjs" has no publish: it only reads/);
  // The mock adapter sends nothing, and says so.
  const mock = await load('demo-mock');
  assert.equal(mock.dryRun, true);

  // A registry with errors is not trusted for sending.
  writeFileSync(join(repo!, CHANNELS_FILE), ['channels:', entry('forum-live', 'status: live, adapter: ./tools/both.mjs'), entry('forum-live', 'status: live, adapter: ./tools/both.mjs'), ''].join('\n'));
  await assert.rejects(load('forum-live'), /channels\.yaml has problems/);
});

test('posts run: a refused channel adapter is a failed send that sent nothing; mock is a dry run', async () => {
  const { clones: [a, b] } = makeRemote(2);
  project(b!, [entry('forum-reader', 'status: live, adapter: ./tools/reader.mjs'), entry('demo-mock', 'status: live, adapter: mock')]);
  const config = parsePublish({ adapters: { default: 'channel' } });
  const reader = approvedPost(a!, b!, 'forum-reader');
  const mock = approvedPost(a!, b!, 'demo-mock');
  const nowhere = approvedPost(a!, b!, 'linkedin');
  const by = new Map((await runDue(b!, runner, { config, env: {} })).map((r) => [r.id, r]));
  assert.equal(by.get(reader.id)!.outcome, 'failed');
  assert.match(by.get(reader.id)!.detail!, /has no publish: it only reads/);
  assert.equal(by.get(nowhere.id)!.outcome, 'failed');
  assert.match(by.get(nowhere.id)!.detail!, /no such channel/);
  assert.equal(by.get(mock.id)!.outcome, 'dry-run');
  assert.equal(describeResult(by.get(mock.id)!), `dry run   ${mock.id} to demo-mock via mock: nothing sent`);
  assert.equal(describeResult({ id: 'p1', channel: 'x', outcome: 'dry-run', adapter: 'dry-run' }), 'dry run   p1 to x: nothing sent, written to .lodestar/outbox/p1.json');
  assert.ok(!existsSync(join(b!, 'sent.log')));
  for (const p of listPosts(fetchBus(a!))) assert.equal(p.state, 'approved', 'nothing was marked published');
});

test('config: publish.adapters takes the same entries as channels.yaml, plus `channel`', () => {
  const c = parsePublish({ adapters: { forum: 'channel', side: 'tools/both.mjs', room: { use: './tools/both.mjs', token_env: 'FORUM_TOKEN' } } });
  assert.deepEqual(c.adapters.forum, { use: 'channel' });
  assert.deepEqual(c.adapters.side, { use: 'tools/both.mjs' });
  assert.throws(() => parsePublish({ adapters: { forum: 'carrier-pigeon' } }), /unknown adapter "carrier-pigeon"; use dry-run, webhook, linkedin, channel, or a module path/);
  // A reader's built-in name is not a posting adapter: reading and posting stay separate decisions.
  assert.throws(() => parsePublish({ adapters: { forum: 'mock' } }), /unknown adapter "mock"/);
  const pasted = (() => { try { parsePublish({ adapters: { room: { use: './tools/both.mjs', token_env: 'not a name: s3cret' } } }); return ''; } catch (e) { return (e as Error).message; } })();
  assert.match(pasted, /token_env/);
  assert.ok(!pasted.includes('s3cret'), 'a value pasted where a variable name belongs is not echoed');
});

test('cli: channels check and posts run both go through the one module', () => {
  const { clones: [a, b] } = makeRemote(2);
  project(b!, [entry('forum-acme-tea', 'status: live, adapter: { use: ./tools/both.mjs, room: general }')], 'publish:\n  adapters:\n    forum-acme-tea: channel\n');
  const p = approvedPost(a!, b!, 'forum-acme-tea');
  const cli = join(import.meta.dirname, '..', 'bin', 'lodestar.mjs');
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: b!, encoding: 'utf8', env: { ...process.env, LODESTAR_AGENT: runner.id, LODESTAR_ROLE: runner.role } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const check = run('channels', 'check');
  assert.equal(check.code, 0, check.out);
  assert.match(check.out, /forum-acme-tea: read through acme-forum/);
  const sent = run('posts', 'run');
  assert.equal(sent.code, 0, sent.out);
  assert.match(sent.out, new RegExp(`published ${p.id} to forum-acme-tea via acme-forum: https://example\\.invalid/general/${p.id}`));
});

test('docs: channels.md and publishing.md show the same interface, the one in src/channels/types.ts', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');
  const block = (text: string) => /interface ChannelAdapter \{[\s\S]*?\n\}/.exec(text)?.[0];
  const members = (b: string | undefined) => (b ?? '').split('\n').slice(1, -1).map((l) => l.replace(/\/\*\*.*?\*\//g, '').replace(/\/\/.*$/, '').trim()).filter(Boolean);
  const source = members(block(read('src/channels/types.ts')));
  assert.equal(source.length, 4);
  for (const doc of ['docs/channels.md', 'docs/publishing.md']) {
    const text = read(doc);
    assert.deepEqual(members(block(text)), source, `${doc} shows the interface as the code has it`);
    assert.ok(!/interface PostingAdapter/.test(text), `${doc} has no second interface`);
    assert.ok(text.includes('use: channel') || text.includes('`channel`'), `${doc} says how a channel names its posting adapter`);
  }
});

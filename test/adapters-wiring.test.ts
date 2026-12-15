import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from '../src/bus/agents.ts';
import { decidePost, listPosts, queuePost } from '../src/bus/posts.ts';
import { fetchBus } from '../src/bus/bus.ts';
import { loadChannelAdapter } from '../src/channels/adapters.ts';
import { linkedinAdapter } from '../src/channels/linkedin.ts';
import { CHANNELS_FILE, loadChannels } from '../src/channels/registry.ts';
import type { Channel } from '../src/channels/types.ts';
import { loadAdapter, UncertainSendError, UNCERTAIN_PREFIX, type PostingAdapter } from '../src/publish/adapters.ts';
import { parsePublish } from '../src/publish/config.ts';
import { runDue } from '../src/publish/run.ts';
import { makeRemote } from './helpers.ts';

const author: Agent = { id: 'herald-a', role: 'builder' };
const approver: Agent = { id: 'reviewer-r', role: 'reviewer' };
const human: Agent = { id: 'pat', role: 'human' };
const chan = (platform: Channel['platform'], adapter: Channel['adapter']): Channel => ({ id: `${platform}-acme-tea`, platform, handle: 'acme-tea', purpose: 'Show the tea being made', owner: 'human', status: 'live', adapter });

test('channels: instagram and facebook load as built-in read-only adapters, and validate checks their settings', async () => {
  const ig = await loadChannelAdapter('/nowhere', chan('instagram', { use: 'instagram', account: '17841400000000000', token_env: 'META_ACCESS_TOKEN' }));
  const fb = await loadChannelAdapter('/nowhere', chan('facebook', { use: 'facebook', page: '100000000000000', token_env: 'META_ACCESS_TOKEN' }));
  assert.equal(ig?.name, 'instagram');
  assert.equal(fb?.name, 'facebook');
  assert.equal(ig?.publish, undefined);
  assert.equal(fb?.publish, undefined);

  const dir = mkdtempSync(join(tmpdir(), 'lodestar-wiring-'));
  writeFileSync(
    join(dir, CHANNELS_FILE),
    [
      'channels:',
      '  - { id: instagram-acme-tea, platform: instagram, purpose: Show the tea, owner: human, status: live, adapter: { use: instagram, token_env: META_ACCESS_TOKEN } }',
      '  - { id: facebook-acme-tea, platform: facebook, purpose: Show the tea, owner: human, status: live, adapter: { use: facebook, page: "100000000000000" } }',
      '',
    ].join('\n'),
  );
  const { errors } = loadChannels(dir);
  assert.ok(errors.some((e) => /instagram-acme-tea: adapter\.account is required/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /facebook-acme-tea: adapter\.token_env is required/.test(e)), errors.join('\n'));
});

test('publish: `use: linkedin` loads the built-in posting adapter, and the config rejects missing settings', async () => {
  const c = parsePublish({ adapters: { linkedin: { use: 'linkedin', organization: '2414183', token_env: 'LINKEDIN_ACCESS_TOKEN' } } });
  const adapter = await loadAdapter('/nowhere', c.adapters.linkedin);
  assert.equal(adapter.name, 'linkedin');
  assert.notEqual(adapter.dryRun, true);
  assert.throws(() => parsePublish({ adapters: { linkedin: { use: 'linkedin', token_env: 'LINKEDIN_ACCESS_TOKEN' } } }), /publish\.adapters\.linkedin: .*organization is required/);
  assert.throws(() => parsePublish({ adapters: { linkedin: { use: 'linkedin', organization: '2414183' } } }), /publish\.adapters\.linkedin: .*token_env is required/);
});

test('posts run: a send that may have gone out is held, not sent again; a plain failure is retried', async () => {
  const { clones: [a, b] } = makeRemote(2);
  const c = parsePublish({});
  const unsure = queuePost(a!, author, { channel: 'linkedin', body: 'once only' });
  const plain = queuePost(a!, author, { channel: 'x', body: 'try me twice' });
  decidePost(b!, human, unsure.id, 'approve');
  decidePost(b!, human, plain.id, 'approve');
  const calls: string[] = [];
  const adapter: PostingAdapter = {
    name: 'flaky',
    async publish(post) {
      calls.push(post.id);
      if (post.id === unsure.id) throw new UncertainSendError('no answer: the post may or may not have gone out');
      throw new Error('refused; nothing was posted');
    },
  };
  const run = () => runDue(b!, approver, { config: c, env: {}, adapterOf: () => adapter });
  const first = await run();
  assert.deepEqual(first.map((r) => r.outcome).sort(), ['failed', 'failed']);
  const stored = listPosts(fetchBus(b!)).find((p) => p.id === unsure.id)!;
  assert.ok(first.find((r) => r.id === unsure.id)!.detail!.startsWith(UNCERTAIN_PREFIX));
  assert.ok(stored.sendHeld, 'the hold is its own field on the record');
  assert.equal(stored.state, 'approved');

  const second = await run();
  const held = second.find((r) => r.id === unsure.id)!;
  assert.equal(held.outcome, 'blocked');
  assert.match(held.detail!, /held: an earlier send may have gone out/);
  assert.match(held.detail!, new RegExp(`posts published ${unsure.id}`));
  assert.equal(second.find((r) => r.id === plain.id)!.outcome, 'failed');
  assert.deepEqual(calls.filter((id) => id === unsure.id).length, 1, 'the uncertain post was sent once only');
  assert.deepEqual(calls.filter((id) => id === plain.id).length, 2, 'a plain failure is tried again');
});

test('posts run: the hold survives a later failure, and holds locally when the bus cannot be reached', async () => {
  const { origin, clones: [a, b] } = makeRemote(2);
  const c = parsePublish({});
  const p = queuePost(a!, author, { channel: 'linkedin', body: 'once only' });
  decidePost(b!, human, p.id, 'approve');
  let calls = 0;
  const lost: PostingAdapter = { name: 'lost', async publish() { calls++; throw new UncertainSendError('no answer'); } };
  const fine: PostingAdapter = { name: 'fine', async publish() { calls++; return {}; } };
  await runDue(b!, approver, { config: c, env: {}, adapterOf: () => lost });
  // A different failure on the next run (the adapter cannot be loaded) adds an attempt but keeps the hold.
  const [broken] = await runDue(b!, approver, { config: c, env: {}, adapterOf: () => { throw new Error('cannot load adapter module'); } });
  assert.equal(broken!.outcome, 'failed');
  const [third] = await runDue(b!, approver, { config: c, env: {}, adapterOf: () => fine });
  assert.equal(third!.outcome, 'blocked');
  assert.equal(calls, 1);

  // The bus is unreachable when the uncertain failure happens: the local marker still holds the post.
  const q = queuePost(a!, author, { channel: 'linkedin', body: 'also once only' });
  decidePost(b!, human, q.id, 'approve');
  calls = 0;
  const offline: PostingAdapter = { name: 'offline', async publish() { calls++; renameSync(origin, `${origin}.away`); throw new UncertainSendError('no answer'); } };
  const only = (rs: Awaited<ReturnType<typeof runDue>>) => rs.find((r) => r.id === q.id)!;
  const down = only(await runDue(b!, approver, { config: c, env: {}, adapterOf: () => offline }));
  assert.equal(down.outcome, 'failed');
  assert.match(down.detail!, /could not be recorded on the bus/);
  renameSync(`${origin}.away`, origin);
  assert.equal(listPosts(fetchBus(b!)).find((x) => x.id === q.id)!.sendHeld, undefined, 'nothing reached the bus');
  const back = only(await runDue(b!, approver, { config: c, env: {}, adapterOf: () => fine }));
  assert.equal(back.outcome, 'blocked');
  assert.match(back.detail!, /recorded on this machine only/);
  assert.equal(calls, 1);
});

test('linkedin reader: an inherited name is "not set", and a post dated far in the future is ignored', async () => {
  const li = chan('linkedin', undefined);
  const proto = linkedinAdapter({ use: 'linkedin', organization: '2414183', token_env: '__proto__' }, { fetch: async () => assert.fail('nothing is requested without a token') });
  await assert.rejects(proto.read!(li, { env: {}, repo: '/nowhere' }), /environment variable __proto__ is not set/);

  const past = Date.parse('2026-11-01T00:00:00Z');
  const fetchFake = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.includes('/rest/posts')) {
      return Response.json({ elements: [{ lifecycleState: 'PUBLISHED', publishedAt: Date.now() + 400 * 86_400_000 }, { lifecycleState: 'PUBLISHED', publishedAt: past }] });
    }
    return new Response('{}', { status: 500 });
  };
  const reading = await linkedinAdapter({ use: 'linkedin', organization: '2414183', token_env: 'LI_TOKEN' }, { fetch: fetchFake as typeof fetch }).read!(li, { env: { LI_TOKEN: 'AQX-not-a-real-token-0123456789' }, repo: '/nowhere' });
  assert.equal(reading.lastPostAt, new Date(past).toISOString());
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHANNEL_ID, type Channel } from '../src/channels/types.ts';
import { CHANNELS_FILE, addChannel, channelIdFor, findChannel, loadChannels, saveChannels, setChannel, slugify } from '../src/channels/registry.ts';

const repo = () => mkdtempSync(join(tmpdir(), 'lodestar-channels-'));
const write = (dir: string, text: string) => writeFileSync(join(dir, CHANNELS_FILE), text);
const read = (dir: string) => readFileSync(join(dir, CHANNELS_FILE), 'utf8');

const entry = (over: Record<string, unknown> = {}) => {
  const e: Record<string, unknown> = { id: 'x-acme-tea', platform: 'x', handle: 'acmetea', purpose: 'Product news and replies', owner: 'human', status: 'planned', ...over };
  return `  - ${Object.entries(e).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n    ')}\n`;
};
const file = (...entries: string[]) => `channels:\n${entries.join('')}`;

test('a missing file is an empty registry', () => {
  assert.deepEqual(loadChannels(repo()), { channels: [], errors: [] });
});

test('an empty file and an empty list load clean', () => {
  const dir = repo();
  write(dir, '# nothing yet\n');
  assert.deepEqual(loadChannels(dir), { channels: [], errors: [] });
  write(dir, 'channels: []\n');
  assert.deepEqual(loadChannels(dir), { channels: [], errors: [] });
});

test('a valid file loads', () => {
  const dir = repo();
  write(dir, `# header\n${file(entry(), entry({ id: 'newsletter-acme', platform: 'newsletter', handle: undefined, adapter: { use: 'mock', token_env: 'ACME_TOKEN' } }))}`);
  const { channels, errors } = loadChannels(dir);
  assert.deepEqual(errors, []);
  assert.deepEqual(channels.map((c) => c.id), ['x-acme-tea', 'newsletter-acme']);
  assert.equal(channels[0]!.handle, 'acmetea');
  assert.deepEqual(channels[1]!.adapter, { use: 'mock', token_env: 'ACME_TOKEN' });
});

test('invalid YAML is an error, not a throw', () => {
  const dir = repo();
  write(dir, 'channels:\n  - id: [unclosed\n');
  const { channels, errors } = loadChannels(dir);
  assert.deepEqual(channels, []);
  assert.equal(errors.length > 0, true);
  assert.match(errors[0]!, /^channels\.yaml: invalid YAML/);
});

test('a non-list is an error', () => {
  const dir = repo();
  write(dir, 'channels:\n  x-acme-tea: {}\n');
  assert.deepEqual(loadChannels(dir), { channels: [], errors: ['channels.yaml: channels must be a list'] });
  write(dir, '- just\n- a list\n');
  assert.match(loadChannels(dir).errors[0]!, /expected a `channels:` list/);
});

test('schema failures name the channel and the field, and valid entries still load', () => {
  const dir = repo();
  write(dir, file(entry(), entry({ id: 'x-acme-shop', handle: 'acmeshop', platform: 'myspace' }), entry({ id: 'Bad Id', handle: 'other', purpose: undefined })));
  const { channels, errors } = loadChannels(dir);
  assert.deepEqual(channels.map((c) => c.id), ['x-acme-tea']);
  assert.equal(errors.some((e) => /channel x-acme-shop: platform /.test(e)), true, errors.join('\n'));
  assert.equal(errors.some((e) => /channel #3: id /.test(e)), true, errors.join('\n'));
  assert.equal(errors.some((e) => /channel #3: purpose /.test(e)), true, errors.join('\n'));
});

test('an unknown key is an error', () => {
  const dir = repo();
  write(dir, file(entry({ password: 'hunter2' })));
  const { channels, errors } = loadChannels(dir);
  assert.deepEqual(channels, []);
  assert.match(errors[0]!, /channel x-acme-tea: .*password/);
  assert.doesNotMatch(errors.join('\n'), /hunter2/);
});

test('duplicate ids are an error', () => {
  const dir = repo();
  write(dir, file(entry(), entry({ handle: 'acmetea2' })));
  const { channels, errors } = loadChannels(dir);
  assert.equal(channels.length, 2);
  assert.deepEqual(errors, ['channels.yaml: channel x-acme-tea: duplicate id']);
});

test('two open channels cannot share a platform and handle, whatever the case', () => {
  const dir = repo();
  write(dir, file(entry(), entry({ id: 'x-acme-again', handle: 'AcmeTea' })));
  assert.deepEqual(loadChannels(dir).errors, ['channels.yaml: channel x-acme-again: same x handle as x-acme-tea (AcmeTea)']);
  // A retired channel frees the handle, and another platform is another account.
  write(dir, file(entry({ status: 'retired' }), entry({ id: 'x-acme-again', handle: 'AcmeTea' }), entry({ id: 'bluesky-acme', platform: 'bluesky' })));
  assert.deepEqual(loadChannels(dir).errors, []);
});

test('live and ready channels need a handle', () => {
  const dir = repo();
  write(dir, file(entry({ handle: undefined, status: 'live' }), entry({ id: 'x-acme-b', handle: undefined, status: 'ready' }), entry({ id: 'x-acme-c', handle: undefined, status: 'paused' })));
  assert.deepEqual(loadChannels(dir).errors, ['channels.yaml: channel x-acme-tea: status live needs a handle', 'channels.yaml: channel x-acme-b: status ready needs a handle']);
});

test('an adapter setting that is not an environment variable name is rejected, and never echoed', () => {
  const dir = repo();
  write(dir, file(entry({ adapter: { use: 'mock', token_env: 'sk-secret value' } })));
  const { channels, errors } = loadChannels(dir);
  assert.deepEqual(channels, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /channel x-acme-tea: adapter\.token_env must be the name of an environment variable/);
  assert.doesNotMatch(errors[0]!, /sk-secret/);

  const fresh = repo();
  assert.throws(() => addChannel(fresh, { platform: 'x', purpose: 'Product news', owner: 'human', name: 'Acme Tea', adapter: { use: 'mock', token_env: 'sk-secret value' } }), (e: Error) => /adapter\.token_env/.test(e.message) && !/sk-secret/.test(e.message));
  assert.equal(existsSync(join(fresh, CHANNELS_FILE)), false);
});

test('slugify makes id-safe slugs', () => {
  assert.equal(slugify('Acme Tea'), 'acme-tea');
  assert.equal(slugify('  @Acme_Tea & Co.!  '), 'acme-tea-co');
  assert.equal(slugify('Café Acmé'), 'cafe-acme');
  assert.equal(slugify('!!!'), '');
  const long = slugify('a very long name '.repeat(10));
  assert.equal(long.length <= 49, true);
  assert.match(long, CHANNEL_ID);
  assert.doesNotMatch(long, /-$/);
});

test('channelIdFor adds a suffix when the id is taken', () => {
  assert.equal(channelIdFor('x', 'Acme Tea', []), 'x-acme-tea');
  assert.equal(channelIdFor('x', 'Acme Tea', ['x-acme-tea']), 'x-acme-tea-2');
  assert.equal(channelIdFor('x', 'Acme Tea', new Set(['x-acme-tea', 'x-acme-tea-2'])), 'x-acme-tea-3');
  assert.equal(channelIdFor('x', '???', []), 'x-channel');
  const base = channelIdFor('newsletter', 'a very long name '.repeat(10), []);
  const next = channelIdFor('newsletter', 'a very long name '.repeat(10), [base]);
  assert.match(base, CHANNEL_ID);
  assert.match(next, CHANNEL_ID);
  assert.match(next, /-2$/);
});

test('add then load round trip, with a header on the new file', () => {
  const dir = repo();
  const added = addChannel(dir, { platform: 'x', name: 'Acme Tea', handle: '@acmetea', purpose: 'Product news and replies', owner: 'human' }, '2026-01-02');
  assert.deepEqual(added, { id: 'x-acme-tea', platform: 'x', handle: 'acmetea', purpose: 'Product news and replies', owner: 'human', status: 'planned', created_at: '2026-01-02' });
  const text = read(dir);
  assert.match(text, /^# /);
  assert.match(text, /a human/i);
  assert.match(text, /docs\/channels\.md/);
  assert.deepEqual(loadChannels(dir), { channels: [added], errors: [] });

  // Same name again: the id gets a suffix. No name: the handle, then the purpose.
  assert.equal(addChannel(dir, { platform: 'x', name: 'Acme Tea', purpose: 'Support replies', owner: 'buddy' }).id, 'x-acme-tea-2');
  assert.equal(addChannel(dir, { platform: 'bluesky', handle: '@acme.example', purpose: 'Mirror of X', owner: 'human' }).id, 'bluesky-acme-example');
  assert.equal(addChannel(dir, { platform: 'newsletter', purpose: 'Monthly notes', owner: 'human' }).id, 'newsletter-monthly-notes');
  const { channels, errors } = loadChannels(dir);
  assert.deepEqual(errors, []);
  assert.equal(channels.length, 4);
});

test('add refuses a duplicate id, a taken handle, invalid input, and a broken file', () => {
  const dir = repo();
  addChannel(dir, { platform: 'x', id: 'x-acme-tea', handle: 'acmetea', purpose: 'Product news', owner: 'human' });
  const before = read(dir);
  assert.throws(() => addChannel(dir, { platform: 'x', id: 'x-acme-tea', purpose: 'Another one', owner: 'human' }), /channel x-acme-tea already exists/);
  assert.throws(() => addChannel(dir, { platform: 'x', name: 'Acme Two', handle: 'ACMETEA', purpose: 'Another one', owner: 'human' }), /same x handle as x-acme-tea/);
  assert.throws(() => addChannel(dir, { platform: 'x', id: 'Not An Id', purpose: 'Another one', owner: 'human' }), /is invalid: id /);
  assert.throws(() => addChannel(dir, { platform: 'x', name: 'Acme Two', purpose: 'Another one', owner: 'human', url: 'ftp://acme.example' }), /is invalid: url /);
  assert.throws(() => addChannel(dir, { platform: 'x', name: 'Acme Two', purpose: 'Another one', owner: 'human', status: 'live' }), /status live needs a handle/);
  assert.throws(() => addChannel(dir, { platform: 'myspace' as never, purpose: 'Another one', owner: 'human' }), /unknown platform/);
  assert.equal(read(dir), before);

  write(dir, file(entry(), entry()));
  const broken = read(dir);
  assert.throws(() => addChannel(dir, { platform: 'bluesky', name: 'Acme', purpose: 'Mirror of X', owner: 'human' }), /has errors/);
  assert.throws(() => setChannel(dir, 'x-acme-tea', { notes: 'x' }), /has errors/);
  assert.equal(read(dir), broken);
});

test('the comment header survives rewrites, and keys keep the schema order', () => {
  const dir = repo();
  const header = '# Acme Tea channels\n#\n# kept on rewrite';
  write(dir, `${header}\n\nchannels:\n  - status: planned\n    owner: human\n    purpose: Product news and replies\n    notes: first\n    platform: x\n    id: x-acme-tea\n`);
  addChannel(dir, { platform: 'bluesky', name: 'Acme Tea', purpose: 'Mirror of X', owner: 'human', notes: 'later', url: 'https://bsky.example/acme' }, '2026-01-02');
  setChannel(dir, 'x-acme-tea', { handle: 'acmetea' });
  const text = read(dir);
  assert.equal(text.startsWith(`${header}\nchannels:\n`), true, text);
  assert.equal(text.split('# kept on rewrite').length, 2);
  assert.match(text, /- id: x-acme-tea\n    platform: x\n    handle: acmetea\n    purpose: Product news and replies\n    owner: human\n    status: planned\n    notes: first\n/);
  assert.match(text, /- id: bluesky-acme-tea\n    platform: bluesky\n    url: https:\/\/bsky\.example\/acme\n    purpose: Mirror of X\n    owner: human\n    status: planned\n    created_at: 2026-01-02\n    notes: later\n/);
  assert.deepEqual(loadChannels(dir).errors, []);

  // saveChannels alone: same header, and an empty registry is still a list.
  saveChannels(dir, []);
  assert.equal(read(dir), `${header}\nchannels: []\n`);
});

test('set changes fields and enforces the transitions', () => {
  const dir = repo();
  addChannel(dir, { platform: 'x', name: 'Acme Tea', purpose: 'Product news', owner: 'human' });
  assert.throws(() => setChannel(dir, 'x-nobody', { status: 'paused' }), /no channel x-nobody/);
  assert.throws(() => setChannel(dir, 'x-acme-tea', { status: 'ready' }), /needs a handle before it can be ready/);
  assert.throws(() => setChannel(dir, 'x-acme-tea', { status: 'live' }), /needs a handle before it can be live/);
  assert.equal(loadChannels(dir).channels[0]!.status, 'planned');

  const ready = setChannel(dir, 'x-acme-tea', { status: 'ready', handle: '@acmetea', url: 'https://x.example/acmetea' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.handle, 'acmetea');
  assert.equal(setChannel(dir, 'x-acme-tea', { status: 'live', adapter: 'mock' }).adapter, 'mock');
  // A live channel cannot lose its handle, and an invalid value is refused.
  assert.throws(() => setChannel(dir, 'x-acme-tea', { handle: undefined }), /needs a handle/);
  assert.throws(() => setChannel(dir, 'x-acme-tea', { url: 'not a url' }), /is invalid: url /);
  assert.throws(() => setChannel(dir, 'x-acme-tea', { status: 'gone' as never }), /is invalid: status /);
  assert.throws(() => setChannel(dir, 'x-acme-tea', { adapter: { use: 'mock', secret_env: 'sk-secret value' } }), /adapter\.secret_env/);
  // An optional field set to nothing is removed.
  assert.equal('url' in setChannel(dir, 'x-acme-tea', { url: undefined, notes: '' }), false);
  assert.deepEqual(loadChannels(dir), { channels: [{ ...ready, status: 'live', adapter: 'mock', url: undefined } as Channel].map((c) => JSON.parse(JSON.stringify(c)) as Channel), errors: [] });
});

test('retired is final', () => {
  const dir = repo();
  addChannel(dir, { platform: 'x', name: 'Acme Tea', handle: 'acmetea', purpose: 'Product news', owner: 'human', status: 'live' });
  assert.equal(setChannel(dir, 'x-acme-tea', { status: 'retired' }).status, 'retired');
  for (const status of ['planned', 'ready', 'live', 'paused'] as const) assert.throws(() => setChannel(dir, 'x-acme-tea', { status }), /retired is final/);
  // Notes can still be added, and the handle is free for a new entry.
  assert.equal(setChannel(dir, 'x-acme-tea', { notes: 'Closed in March', status: 'retired' }).notes, 'Closed in March');
  assert.equal(addChannel(dir, { platform: 'x', name: 'Acme Tea', handle: 'acmetea', purpose: 'Product news, again', owner: 'human' }).id, 'x-acme-tea-2');
  assert.deepEqual(loadChannels(dir).errors, []);
});

test('set cannot take another channel\'s handle', () => {
  const dir = repo();
  addChannel(dir, { platform: 'x', name: 'Acme Tea', handle: 'acmetea', purpose: 'Product news', owner: 'human' });
  addChannel(dir, { platform: 'x', name: 'Acme Shop', purpose: 'Shop news', owner: 'human' });
  assert.throws(() => setChannel(dir, 'x-acme-shop', { handle: 'AcmeTea' }), /same x handle as x-acme-tea/);
});

test('findChannel by id, platform:handle, @handle and plain handle', () => {
  const c = (id: string, platform: Channel['platform'], handle?: string, status: Channel['status'] = 'planned'): Channel => ({ id, platform, ...(handle ? { handle } : {}), purpose: 'Product news', owner: 'human', status });
  const channels = [c('x-acme-tea', 'x', 'AcmeTea'), c('bluesky-acme-tea', 'bluesky', 'acmetea'), c('linkedin-acme', 'linkedin', 'acme-tea-co'), c('newsletter-acme', 'newsletter'), c('x-old', 'x', 'acmeold', 'retired'), c('x-new', 'x', 'AcmeOld')];
  assert.equal(findChannel(channels, 'x-acme-tea')?.id, 'x-acme-tea');
  assert.equal(findChannel(channels, 'X-Acme-Tea')?.id, 'x-acme-tea');
  assert.equal(findChannel(channels, 'newsletter-acme')?.id, 'newsletter-acme');
  assert.equal(findChannel(channels, 'x:acmetea')?.id, 'x-acme-tea');
  assert.equal(findChannel(channels, 'Bluesky:@ACMETEA')?.id, 'bluesky-acme-tea');
  assert.equal(findChannel(channels, '@acme-tea-co')?.id, 'linkedin-acme');
  assert.equal(findChannel(channels, 'ACME-TEA-CO')?.id, 'linkedin-acme');
  // Two channels share the handle: only platform:handle picks one.
  assert.equal(findChannel(channels, '@acmetea'), undefined);
  assert.equal(findChannel(channels, 'acmetea'), undefined);
  // A retired channel gives way to the open one with the same handle.
  assert.equal(findChannel(channels, '@acmeold')?.id, 'x-new');
  assert.equal(findChannel(channels, 'x:acmeold')?.id, 'x-new');
  assert.equal(findChannel(channels, 'x-old')?.id, 'x-old');
  assert.equal(findChannel(channels, 'linkedin:acmetea'), undefined);
  assert.equal(findChannel(channels, 'nobody'), undefined);
  assert.equal(findChannel(channels, ''), undefined);
});

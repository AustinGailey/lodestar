import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchBus, transact } from '../src/bus/bus.ts';
import { hello, identityOf, type Agent } from '../src/bus/agents.ts';
import { listEvents } from '../src/bus/events.ts';
import { adapterConfigOf, loadChannelAdapter, mockAdapter, modulePath, sanitizeReading } from '../src/channels/adapters.ts';
import { DEFAULT_THRESHOLDS, assessChannel, channelViews, checkChannels, listSnapshots, readChannel } from '../src/channels/monitor.ts';
import type { Channel, ChannelReading, ChannelSnapshot } from '../src/channels/types.ts';
import { makeRemote } from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-03-10T12:00:00.000Z');
const scout: Agent = { id: 'buddy-a', role: 'buddy' };

const chan = (over: Partial<Channel> = {}): Channel => ({ id: 'x-acme-tea', platform: 'x', handle: 'acmetea', purpose: 'Talk tea with customers', owner: 'buddy', status: 'live', adapter: 'mock', ...over });

let seq = 0;
/** A snapshot taken `ago` ms before NOW: a reading, or an error message for a failed read. */
function snap(ago: number, reading: ChannelReading | string = {}, channel = 'x-acme-tea'): ChannelSnapshot {
  const at = new Date(NOW - ago).toISOString();
  const base = { id: `s${seq++}`, channel, platform: 'x' as const, by: 'buddy-a', at, adapter: 'mock' };
  return typeof reading === 'string' ? { ...base, ok: false, error: reading } : { ...base, ok: true, reading };
}
const level = (snaps: ChannelSnapshot[], c = chan()) => assessChannel(c, snaps, NOW).level;
const ctx = (now: string) => ({ env: { LODESTAR_MOCK_NOW: now }, repo: '/nowhere' });

function tempRepo(): string {
  return mkdtempSync(join(tmpdir(), 'lodestar-adapters-'));
}

test('adapterConfigOf: none, a name, or settings', () => {
  assert.equal(adapterConfigOf(chan({ adapter: undefined })), null);
  assert.deepEqual(adapterConfigOf(chan()), { use: 'mock' });
  assert.deepEqual(adapterConfigOf(chan({ adapter: { use: './a.mjs', token_env: 'ACME_TOKEN' } })), { use: './a.mjs', token_env: 'ACME_TOKEN' });
});

test('mock adapter: stable within a day, drifts slowly, differs by channel', async () => {
  const mock = mockAdapter();
  assert.equal(mock.name, 'mock');
  assert.equal(mock.dryRun, true);
  const morning = await mock.read!(chan(), ctx('2026-03-10T01:00:00Z'));
  const evening = await mock.read!(chan(), ctx('2026-03-10T23:00:00Z'));
  const next = await mock.read!(chan(), ctx('2026-03-11T01:00:00Z'));
  const other = await mock.read!(chan({ id: 'linkedin-acme-tea' }), ctx('2026-03-10T01:00:00Z'));
  assert.equal(morning.followers, evening.followers);
  assert.equal(morning.engagementRate, evening.engagementRate);
  assert.equal(morning.note, 'mock data');
  assert.ok(morning.followers! >= 800);
  assert.ok(Math.abs(next.followers! - morning.followers!) / morning.followers! < 0.05, 'a day moves followers a little');
  assert.notEqual(other.followers, morning.followers);
  assert.ok(morning.engagementRate! > 0 && morning.engagementRate! < 0.1);
  assert.deepEqual(sanitizeReading(morning), morning, 'the mock reading is already clean');
  // A month of mock days never looks like trouble by itself.
  const snaps: ChannelSnapshot[] = [];
  for (let d = 30; d >= 0; d--) {
    const at = new Date(NOW - d * DAY).toISOString();
    snaps.push({ ...snap(d * DAY), reading: await mock.read!(chan(), ctx(at)) });
    assert.equal(assessChannel(chan(), snaps, NOW - d * DAY).level, 'ok', `day -${d}`);
  }
  assert.deepEqual(await mock.publish!({} as never, ctx('2026-03-10T01:00:00Z')), {});
});

test('mock adapter: fixed overrides and a simulated outage', async () => {
  const fixed = await mockAdapter({ use: 'mock', followers: 1234, engagementRate: 0.02, mentions: 7, repliesWaiting: 12, oldestWaitingHours: 30, lastPostAt: '2026-03-01T00:00:00Z', failedPosts: 2, posts: 'x' }).read!(
    chan(),
    ctx('2026-03-10T01:00:00Z'),
  );
  assert.equal(fixed.followers, 1234);
  assert.equal(fixed.engagementRate, 0.02);
  assert.equal(fixed.mentions, 7);
  assert.equal(fixed.repliesWaiting, 12);
  assert.equal(fixed.oldestWaitingHours, 30);
  assert.equal(fixed.lastPostAt, '2026-03-01T00:00:00.000Z');
  assert.equal(fixed.failedPosts, 2);
  assert.equal(typeof fixed.posts, 'number');
  await assert.rejects(mockAdapter({ use: 'mock', fail: 'platform is down' }).read!(chan(), ctx('2026-03-10T01:00:00Z')), /platform is down/);
});

test('sanitizeReading keeps only clean, known values', () => {
  assert.deepEqual(sanitizeReading(null), {});
  assert.deepEqual(sanitizeReading('followers: 3'), {});
  assert.deepEqual(sanitizeReading([1, 2]), {});
  const hostile = {
    followers: '1000',
    posts: NaN,
    impressions: Infinity,
    mentions: -3,
    repliesWaiting: 4.9,
    failedPosts: { valueOf: () => 2 },
    engagementRate: 7,
    oldestWaitingHours: -1,
    lastPostAt: 'last tuesday',
    note: 'n'.repeat(5000),
    script: '<script>alert(1)</script>',
    token: 'abc',
  };
  assert.deepEqual(sanitizeReading(hostile), { repliesWaiting: 4, engagementRate: 1, note: 'n'.repeat(200) });
  assert.deepEqual(sanitizeReading({ followers: 10.7, engagementRate: -0.2, oldestWaitingHours: 2.5, lastPostAt: '2026-03-01T10:00:00+02:00', note: 5 }), {
    followers: 10,
    oldestWaitingHours: 2.5,
    lastPostAt: '2026-03-01T08:00:00.000Z',
  });
  assert.deepEqual(sanitizeReading({ engagementRate: 0, followers: 0 }), { engagementRate: 0, followers: 0 });
});

test('module adapters load from inside the repo only', async () => {
  const repo = tempRepo();
  mkdirSync(join(repo, 'tools'));
  writeFileSync(join(repo, 'tools', 'plain.mjs'), `export default { name: 'acme-plain', async read() { return { followers: 42, secret: 'x' }; } };\n`);
  writeFileSync(join(repo, 'tools', 'factory.mjs'), `export default (config) => ({ name: 'acme-' + config.label, async publish() { return {}; } });\n`);
  writeFileSync(join(repo, 'tools', 'bad.mjs'), `export default { name: 'acme-bad', read: 'soon' };\n`);
  writeFileSync(join(repo, 'tools', 'nameless.mjs'), `export default { async read() { return {}; } };\n`);
  writeFileSync(join(repo, 'tools', 'nothing.mjs'), `export const adapter = 1;\n`);
  const outside = tempRepo();
  writeFileSync(join(outside, 'evil.mjs'), `export default { name: 'evil', async read() { return {}; } };\n`);
  symlinkSync(join(outside, 'evil.mjs'), join(repo, 'tools', 'link.mjs'));

  assert.equal(await loadChannelAdapter(repo, chan({ adapter: undefined })), null);
  assert.equal((await loadChannelAdapter(repo, chan()))?.name, 'mock');
  const plain = await loadChannelAdapter(repo, chan({ adapter: './tools/plain.mjs' }));
  assert.equal(plain?.name, 'acme-plain');
  assert.equal(typeof plain?.read, 'function');
  const made = await loadChannelAdapter(repo, chan({ adapter: { use: 'tools/factory.mjs', label: 'tea' } }));
  assert.equal(made?.name, 'acme-tea');
  assert.equal(made?.read, undefined);

  assert.equal(modulePath(repo, './tools/plain.mjs').endsWith(join('tools', 'plain.mjs')), true);
  assert.throws(() => modulePath(repo, `../${outside.split('/').pop()}/evil.mjs`), /inside the repo/);
  assert.throws(() => modulePath(repo, join(outside, 'evil.mjs')), /inside the repo/);
  assert.throws(() => modulePath(repo, './tools/link.mjs'), /inside the repo/);
  assert.throws(() => modulePath(repo, './tools/missing.mjs'), /not found/);
  assert.throws(() => modulePath(repo, './tools'), /not a file/);
  assert.throws(() => modulePath(repo, '.'), /inside the repo/);
  await assert.rejects(loadChannelAdapter(repo, chan({ adapter: './tools/link.mjs' })), /inside the repo/);
  await assert.rejects(loadChannelAdapter(repo, chan({ adapter: './tools/bad.mjs' })), /must default-export/);
  await assert.rejects(loadChannelAdapter(repo, chan({ adapter: './tools/nameless.mjs' })), /must default-export/);
  await assert.rejects(loadChannelAdapter(repo, chan({ adapter: './tools/nothing.mjs' })), /must default-export/);
  await assert.rejects(loadChannelAdapter(repo, chan({ adapter: 'carrier-pigeon' })), /unknown adapter "carrier-pigeon"/);
});

test('readChannel: sanitized reading, failures and timeouts become snapshots, never throws', async () => {
  const repo = tempRepo();
  writeFileSync(join(repo, 'plain.mjs'), `export default { name: 'acme-plain', async read() { return { followers: 42.5, secret: 'x' }; } };\n`);
  writeFileSync(join(repo, 'leaky.mjs'), `export default { name: 'acme-leaky', read(_c, ctx) { throw new Error('401 for token ' + ctx.env.ACME_TOKEN + '\\nsecond line'); } };\n`);
  writeFileSync(join(repo, 'slow.mjs'), `export default { name: 'acme-slow', read() { return new Promise(() => {}); } };\n`);
  writeFileSync(join(repo, 'writer.mjs'), `export default { name: 'acme-writer', async publish() { return {}; } };\n`);

  assert.equal(await readChannel(repo, chan({ adapter: undefined }), 'buddy-a'), null);
  assert.equal(await readChannel(repo, chan({ adapter: './writer.mjs' }), 'buddy-a'), null);

  const good = await readChannel(repo, chan({ adapter: './plain.mjs' }), 'buddy-a', { now: NOW });
  assert.deepEqual(good?.reading, { followers: 42 });
  assert.equal(good?.ok, true);
  assert.equal(good?.adapter, 'acme-plain');
  assert.equal(good?.at, '2026-03-10T12:00:00.000Z');
  assert.match(good!.id, /^20260310T120000000Z-buddy-a-[0-9a-f]{4}$/);

  const mock = await readChannel(repo, chan(), 'buddy-a', { now: NOW });
  const again = await readChannel(repo, chan(), 'buddy-a', { now: NOW + HOUR });
  assert.deepEqual({ ...mock?.reading, lastPostAt: '' }, { ...again?.reading, lastPostAt: '' }, 'the mock follows the time of the check');

  const leaky = await readChannel(repo, chan({ adapter: { use: './leaky.mjs', token_env: 'ACME_TOKEN' } }), 'buddy-a', { env: { ACME_TOKEN: 'hunter2-very-secret' } });
  assert.equal(leaky?.ok, false);
  assert.equal(leaky?.error, '401 for token $ACME_TOKEN second line');
  assert.equal(leaky?.reading, undefined);

  const down = await readChannel(repo, chan({ adapter: { use: 'mock', fail: 'platform is down' } }), 'buddy-a');
  assert.deepEqual([down?.ok, down?.error, down?.adapter], [false, 'platform is down', 'mock']);

  const missing = await readChannel(repo, chan({ adapter: './gone.mjs' }), 'buddy-a');
  assert.equal(missing?.ok, false);
  assert.match(missing!.error!, /not found/);
  assert.equal(missing?.adapter, './gone.mjs');

  const started = Date.now();
  const slow = await readChannel(repo, chan({ adapter: './slow.mjs' }), 'buddy-a', { timeoutMs: 40 });
  assert.equal(slow?.ok, false);
  assert.match(slow!.error!, /timed out after 40ms/);
  assert.ok(Date.now() - started < 5000);
});

test('health: nothing to watch, not connected, never checked', () => {
  for (const status of ['planned', 'paused', 'retired'] as const) {
    assert.deepEqual(assessChannel(chan({ status, adapter: undefined }), [snap(0, 'boom')], NOW), { level: 'ok', reasons: [] });
  }
  assert.deepEqual(assessChannel(chan({ adapter: undefined }), [snap(0)], NOW), { level: 'unknown', reasons: ['not connected: no adapter is set'] });
  assert.deepEqual(assessChannel(chan({ status: 'ready' }), [], NOW), { level: 'unknown', reasons: ['never checked'] });
  assert.deepEqual(assessChannel(chan(), [snap(0, {}, 'other-channel')], NOW), { level: 'unknown', reasons: ['never checked'] });
  assert.deepEqual(assessChannel(chan(), [snap(HOUR, { followers: 10 })], NOW), { level: 'ok', reasons: [] });
});

test('health: stale checks', () => {
  assert.equal(level([snap(48 * HOUR)]), 'ok');
  assert.deepEqual(assessChannel(chan(), [snap(48 * HOUR + 1)], NOW), { level: 'watch', reasons: ['last checked 2 days ago'] });
  assert.deepEqual(assessChannel(chan(), [snap(3 * DAY + HOUR), snap(9 * DAY)], NOW).reasons, ['last checked 3 days ago']);
});

test('health: failed reads', () => {
  assert.deepEqual(assessChannel(chan(), [snap(2 * HOUR), snap(HOUR, 'platform is down')], NOW), { level: 'watch', reasons: ['the last read failed: platform is down'] });
  assert.equal(level([snap(2 * HOUR, 'a'), snap(HOUR, 'b')]), 'watch', 'two failures are not a streak');
  assert.deepEqual(assessChannel(chan(), [snap(HOUR, 'c'), snap(3 * HOUR, 'a'), snap(2 * HOUR, 'b')], NOW), { level: 'trouble', reasons: ['the last 3 reads failed: c'] });
  assert.equal(level([snap(4 * HOUR, 'a'), snap(3 * HOUR), snap(2 * HOUR, 'b'), snap(HOUR, 'c')]), 'watch', 'a good read breaks the streak');
  assert.equal(level([snap(3 * HOUR, 'a'), snap(2 * HOUR, 'b'), snap(HOUR)]), 'ok', 'recovered');
});

test('health: replies waiting', () => {
  const at = (repliesWaiting: number, oldestWaitingHours?: number) => assessChannel(chan(), [snap(HOUR, { repliesWaiting, ...(oldestWaitingHours !== undefined ? { oldestWaitingHours } : {}) })], NOW);
  assert.equal(at(0, 99).level, 'ok');
  assert.equal(at(3, 3.9).level, 'ok');
  assert.deepEqual(at(3, 4), { level: 'watch', reasons: ['3 replies waiting, oldest 4h'] });
  assert.equal(at(9, 1).level, 'ok');
  assert.equal(at(10, 1).level, 'watch');
  assert.deepEqual(at(10), { level: 'watch', reasons: ['10 replies waiting'] });
  assert.equal(at(1, 23.9).level, 'watch');
  assert.deepEqual(at(1, 24), { level: 'trouble', reasons: ['1 reply waiting, oldest 24h'] });
  assert.deepEqual(at(12, 30), { level: 'trouble', reasons: ['12 replies waiting, oldest 30h'] });
});

test('health: failed posts', () => {
  assert.equal(level([snap(HOUR, { failedPosts: 0 })]), 'ok');
  assert.deepEqual(assessChannel(chan(), [snap(HOUR, { failedPosts: 1 })], NOW), { level: 'trouble', reasons: ['1 post failed or was removed'] });
  assert.deepEqual(assessChannel(chan(), [snap(HOUR, { failedPosts: 3 })], NOW).reasons, ['3 posts failed or were removed']);
});

test('health: a live channel gone quiet', () => {
  const posted = (ago: number, c = chan()) => assessChannel(c, [snap(HOUR, { lastPostAt: new Date(NOW - ago).toISOString() })], NOW);
  assert.equal(posted(7 * DAY).level, 'ok');
  assert.deepEqual(posted(7 * DAY + 1), { level: 'watch', reasons: ['no post for 7 days'] });
  assert.equal(posted(21 * DAY).level, 'watch');
  assert.equal(posted(21 * DAY + 1).level, 'trouble');
  assert.deepEqual(posted(23 * DAY + HOUR), { level: 'trouble', reasons: ['no post for 23 days'] });
  assert.equal(posted(40 * DAY, chan({ status: 'ready' })).level, 'ok', 'a ready channel has not started posting');
});

test('health: followers falling', () => {
  const fall = (now: number, before = 1000, ago = 7 * DAY) => assessChannel(chan(), [snap(ago, { followers: before }), snap(0, { followers: now })], NOW);
  assert.equal(fall(951).level, 'ok');
  assert.deepEqual(fall(950), { level: 'watch', reasons: ['followers down 5% in 7 days (1000 to 950)'] });
  assert.equal(fall(851).level, 'watch');
  assert.deepEqual(fall(850), { level: 'trouble', reasons: ['followers down 15% in 7 days (1000 to 850)'] });
  assert.equal(fall(1200).level, 'ok');
  assert.equal(fall(500, 1000, 3 * DAY - 1).level, 'ok', 'an earlier reading under 3 days old is not a baseline');
  assert.equal(fall(500, 1000, 3 * DAY).level, 'trouble');
  assert.equal(fall(500, 1000, 31 * DAY).level, 'ok', 'too old to compare');
  // The baseline is the reading closest to 7 days earlier, not the oldest or the newest.
  const closest = [snap(20 * DAY, { followers: 2000 }), snap(6 * DAY, { followers: 1000 }), snap(DAY, { followers: 3000 }), snap(0, { followers: 990 })];
  assert.equal(level(closest), 'ok');
  assert.equal(level([snap(7 * DAY, 'down'), snap(0, { followers: 1 })]), 'ok', 'a failed read is not a baseline');
});

test('health: engagement well under its average', () => {
  const earlier = (n: number, rate = 0.04) => Array.from({ length: n }, (_, i) => snap((i + 1) * DAY, { engagementRate: rate }));
  assert.equal(level([...earlier(3), snap(0, { engagementRate: 0.02 })]), 'ok', 'exactly half is not under half');
  assert.deepEqual(assessChannel(chan(), [...earlier(3), snap(0, { engagementRate: 0.019 })], NOW), {
    level: 'watch',
    reasons: ['engagement 1.9% is under half the 30-day average of 4.0%'],
  });
  assert.equal(level([...earlier(2), snap(0, { engagementRate: 0.001 })]), 'ok', 'needs three earlier readings');
  const old = [snap(31 * DAY, { engagementRate: 0.04 }), snap(2 * DAY, { engagementRate: 0.04 }), snap(DAY, { engagementRate: 0.04 }), snap(0, { engagementRate: 0.001 })];
  assert.equal(level(old), 'ok', 'readings older than 30 days do not count');
});

test('health: the worst rule sets the level and reasons come worst first', () => {
  const h = assessChannel(chan(), [snap(8 * DAY, { followers: 1000 }), snap(3 * DAY, { followers: 940, repliesWaiting: 2, oldestWaitingHours: 5, failedPosts: 1 })], NOW);
  assert.equal(h.level, 'trouble');
  assert.deepEqual(h.reasons, ['1 post failed or was removed', 'last checked 3 days ago', '2 replies waiting, oldest 5h', 'followers down 6% in 5 days (1000 to 940)']);
  const strict = assessChannel(chan(), [snap(HOUR, { repliesWaiting: 1, oldestWaitingHours: 2 })], NOW, { ...DEFAULT_THRESHOLDS, replyTroubleHours: 2 });
  assert.equal(strict.level, 'trouble', 'thresholds can be tightened');
});

test('channelViews: latest numbers, delta against a week earlier, worst first', () => {
  const channels = [
    chan({ id: 'b-ok' }),
    chan({ id: 'a-ok', url: 'https://example.invalid/acmetea' }),
    chan({ id: 'c-trouble' }),
    chan({ id: 'd-watch' }),
    chan({ id: 'e-unknown', adapter: undefined }),
    chan({ id: 'f-planned', status: 'planned', adapter: undefined, handle: undefined }),
    chan({ id: 'g-retired', status: 'retired' }),
  ];
  const snaps = [
    snap(20 * DAY, { followers: 500 }, 'a-ok'),
    snap(7 * DAY, { followers: 900 }, 'a-ok'),
    snap(DAY, { followers: 990 }, 'a-ok'),
    snap(2 * HOUR, { followers: 1000, engagementRate: 0.03, mentions: 4, repliesWaiting: 1, oldestWaitingHours: 2, lastPostAt: '2026-03-09T12:00:00.000Z', posts: 9 }, 'a-ok'),
    snap(HOUR, 'platform is down', 'a-ok'),
    snap(HOUR, { followers: 20 }, 'b-ok'),
    snap(HOUR, { failedPosts: 1 }, 'c-trouble'),
    snap(HOUR, { repliesWaiting: 10 }, 'd-watch'),
    snap(HOUR, {}, 'g-retired'),
  ];
  const views = channelViews(channels, snaps, NOW);
  assert.deepEqual(views.map((v) => [v.id, v.health.level]), [['c-trouble', 'trouble'], ['a-ok', 'watch'], ['d-watch', 'watch'], ['e-unknown', 'unknown'], ['b-ok', 'ok'], ['f-planned', 'ok']]);
  const a = views.find((v) => v.id === 'a-ok')!;
  assert.deepEqual(a, {
    id: 'a-ok',
    platform: 'x',
    handle: 'acmetea',
    url: 'https://example.invalid/acmetea',
    purpose: 'Talk tea with customers',
    owner: 'buddy',
    status: 'live',
    connected: true,
    health: { level: 'watch', reasons: ['the last read failed: platform is down'] },
    checkedAt: new Date(NOW - HOUR).toISOString(),
    adapter: 'mock',
    followers: 1000,
    followersDelta: 100,
    engagementRate: 0.03,
    mentions: 4,
    repliesWaiting: 1,
    oldestWaitingHours: 2,
    lastPostAt: '2026-03-09T12:00:00.000Z',
  });
  const b = views.find((v) => v.id === 'b-ok')!;
  assert.equal(b.followers, 20);
  assert.equal('followersDelta' in b, false, 'no delta without an earlier reading');
  const e = views.find((v) => v.id === 'e-unknown')!;
  assert.deepEqual([e.connected, 'checkedAt' in e], [false, false]);
  assert.equal('handle' in views.find((v) => v.id === 'f-planned')!, false);
});

test('checkChannels: snapshots land on the bus and trouble warns once', async () => {
  const { clones: [a, b] } = makeRemote(2);
  hello(a!, 'buddy', scout.id);
  const calm = chan();
  const others = [
    chan({ id: 'news-acme-tea', platform: 'newsletter', status: 'ready' }),
    chan({ id: 'li-acme-tea', platform: 'linkedin', adapter: undefined }),
    chan({ id: 'tt-acme-tea', platform: 'tiktok', status: 'planned' }),
    chan({ id: 'yt-acme-tea', platform: 'youtube', status: 'paused' }),
  ];

  const dry = await checkChannels(a!, scout, [calm, ...others], { dryRun: true });
  assert.equal(dry.snapshots.length, 2);
  assert.deepEqual(listSnapshots(fetchBus(b!)), [], 'a dry run writes nothing');

  const first = await checkChannels(a!, scout, [calm, ...others]);
  assert.deepEqual(first.snapshots.map((s) => [s.channel, s.ok, s.by, s.adapter]), [['x-acme-tea', true, 'buddy-a', 'mock'], ['news-acme-tea', true, 'buddy-a', 'mock']]);
  assert.deepEqual(first.skipped, [
    { id: 'li-acme-tea', why: 'not connected' },
    { id: 'tt-acme-tea', why: 'status is planned' },
    { id: 'yt-acme-tea', why: 'status is paused' },
  ]);
  assert.deepEqual(first.warnings, []);
  let view = fetchBus(b!);
  assert.deepEqual(view.list('channels').sort(), first.snapshots.map((s) => `channels/${s.channel}/${s.id}.json`).sort());
  assert.deepEqual(listSnapshots(view).map((s) => s.id).sort(), first.snapshots.map((s) => s.id).sort());
  assert.equal(listSnapshots(view)[0]?.reading?.note, 'mock data');
  assert.equal(listEvents(view).length, 0);

  // The account fills with unanswered replies: one warning, in the same commit as the snapshot.
  const busy = chan({ adapter: { use: 'mock', repliesWaiting: 12, oldestWaitingHours: 30 } });
  const second = await checkChannels(a!, scout, [busy]);
  view = fetchBus(b!);
  const events = listEvents(view);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]?.theater, events[0]?.severity, events[0]?.from, events[0]?.title], ['social', 'warning', 'buddy-a', 'channel x-acme-tea: 12 replies waiting, oldest 30h']);
  assert.deepEqual(second.warnings, events);
  assert.equal(listSnapshots(view).length, 3);

  const third = await checkChannels(a!, scout, [busy]);
  assert.deepEqual(third.warnings, []);
  assert.equal(listEvents(fetchBus(b!)).length, 1, 'still in trouble: no second warning');

  // It recovers, then breaks again: that is a new transition.
  await checkChannels(a!, scout, [calm]);
  const again = await checkChannels(b!, scout, [busy]);
  assert.equal(again.warnings.length, 1);
  view = fetchBus(a!);
  assert.equal(listEvents(view).length, 2);
  assert.equal(channelViews([busy], listSnapshots(view), Date.now())[0]?.health.level, 'trouble');
});

test('checkChannels: a failing adapter never throws, and three failures in a row warn', async () => {
  const { clones: [a] } = makeRemote(1);
  hello(a!, 'buddy', scout.id);
  const down = chan({ adapter: { use: 'mock', fail: 'platform is down' } });
  const broken = chan({ id: 'li-acme-tea', platform: 'linkedin', adapter: 'carrier-pigeon' });
  for (const expected of [0, 0, 1, 0]) {
    const run = await checkChannels(a!, scout, [down, broken]);
    assert.deepEqual(run.snapshots.map((s) => [s.ok, s.error]), [[false, 'platform is down'], [false, 'unknown adapter "carrier-pigeon"']]);
    assert.equal(run.warnings.filter((w) => w.title.startsWith('channel x-acme-tea')).length, expected);
  }
  const events = listEvents(fetchBus(a!));
  assert.deepEqual(events.map((e) => e.title).sort(), ['channel li-acme-tea: the last 3 reads failed: unknown adapter "carrier-pigeon"', 'channel x-acme-tea: the last 3 reads failed: platform is down']);
});

test('listSnapshots drops malformed records and sanitizes readings', async () => {
  const { clones: [a] } = makeRemote(1);
  const good = { id: 'g1', channel: 'x-acme-tea', platform: 'x', by: 'buddy-a', at: '2026-03-10T12:00:00.000Z', adapter: 'mock', ok: true };
  const file = (path: string, value: unknown) => ({ path, content: typeof value === 'string' ? value : JSON.stringify(value) });
  transact(a!, 'seed', identityOf(scout), () => [
    file('channels/x-acme-tea/g1.json', { ...good, reading: { followers: 10.5, evil: '<b>', note: 'n'.repeat(999) }, extra: 'dropped' }),
    file('channels/x-acme-tea/g0.json', { ...good, id: 'g0', at: '2026-03-09T12:00:00.000Z', ok: false, error: 'e'.repeat(999), reading: { followers: 1 } }),
    file('channels/x-acme-tea/broken.json', '{ not json'),
    file('channels/x-acme-tea/null.json', 'null'),
    file('channels/x-acme-tea/wrong-place.json', { ...good, id: 'elsewhere' }),
    file('channels/li-acme-tea/g2.json', { ...good, id: 'g2' }),
    file('channels/x-acme-tea/g3.json', { ...good, id: 'g3', platform: 'carrier-pigeon' }),
    file('channels/x-acme-tea/g4.json', { ...good, id: 'g4', at: 'yesterday' }),
    file('channels/x-acme-tea/g5.json', { ...good, id: 'g5', ok: 'yes' }),
    file('channels/x-acme-tea/g6.json', { ...good, id: 'g6', by: 7 }),
  ]);
  assert.deepEqual(listSnapshots(fetchBus(a!)), [
    { ...good, id: 'g0', at: '2026-03-09T12:00:00.000Z', ok: false, error: 'e'.repeat(300) },
    { ...good, reading: { followers: 10, note: 'n'.repeat(200) } },
  ]);
});

test('errorLine: an adapter error never carries an environment value, a URL credential or a control character', async () => {
  const { errorLine } = await import('../src/channels/monitor.ts');
  const env = { TOK: 'abc', ACME_URL: 'https://u:hunter2secret@stats.example/v1', SHORT: 'on', PATHISH: '/usr/local/bin' };
  const line = errorLine(new Error(`GET ${env.ACME_URL} failed with abc \u001b[31mred\u0007 via https://bob:pw@other.example/x`), { use: './a.mjs', token_env: 'TOK' }, env);
  assert.doesNotMatch(line, /hunter2secret|bob:pw|\u001b|\u0007/);
  assert.match(line, /\$ACME_URL/);
  assert.match(line, /\$TOK/, 'a named variable is masked however short');
  assert.match(line, /https:\/\/other\.example\/x/);
  assert.match(errorLine(new Error('switch is on'), { use: 'mock' }, env), /switch is on/, 'short unnamed values are left alone');
});

test('channelViews: the 7 day delta is only given against a reading about a week old', async () => {
  const { channelViews } = await import('../src/channels/monitor.ts');
  const now = Date.parse('2026-06-30T12:00:00Z');
  const day = 24 * 3600_000;
  const ch = { id: 'x-acme-tea', platform: 'x' as const, handle: 'acmetea', purpose: 'News', owner: 'human', status: 'live' as const, adapter: 'mock' };
  const snap = (daysAgo: number, followers: number) => ({ id: `s${daysAgo}`, channel: ch.id, platform: ch.platform, by: 'builder-a', at: new Date(now - daysAgo * day).toISOString(), adapter: 'mock', ok: true, reading: { followers } });
  assert.equal(channelViews([ch], [snap(29, 1000), snap(0, 1100)], now)[0]!.followersDelta, undefined);
  assert.equal(channelViews([ch], [snap(7, 1000), snap(0, 1100)], now)[0]!.followersDelta, 100);
});

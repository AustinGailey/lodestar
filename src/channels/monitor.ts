/**
 * Channel monitoring: read each connected channel through its adapter, keep the reading on the
 * bus as an immutable snapshot (channels/<channel-id>/<snapshot-id>.json), and judge health from
 * the snapshots. A channel that turns to trouble logs one `warning` ops event in the social
 * theater, so it shows on the Observatory and the report without new plumbing.
 */
import { randomBytes } from 'node:crypto';
import { transact, type BusView, type Change } from '../bus/bus.ts';
import { identityOf, type Agent } from '../bus/agents.ts';
import { newEvent, stampOf, type OpsEvent } from '../bus/events.ts';
import type { CredentialSource } from '../vault/credential.ts';
import { adapterConfigOf, loadChannelAdapter, sanitizeReading } from './adapters.ts';
import { CHANNEL_ID, PLATFORMS, type AdapterConfig, type Channel, type ChannelAdapter, type ChannelHealth, type ChannelReading, type ChannelSnapshot, type ChannelView, type HealthLevel } from './types.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface ReadOptions {
  env?: NodeJS.ProcessEnv;
  /** The audited credential path (docs/vault.md). Absent: adapters read the environment, unaudited. */
  credentials?: CredentialSource;
  /** The time of the check, in ms. Defaults to now. */
  now?: number;
  /** How long one adapter read may take. Defaults to 30s. */
  timeoutMs?: number;
}

export const snapshotPath = (s: { channel: string; id: string }) => `channels/${s.channel}/${s.id}.json`;

/**
 * One line, cut short, safe to keep on the bus and print. An adapter's error is third-party text
 * and may quote what it read from the environment, so: the value of any variable the config names
 * is replaced by its name, any other environment value of eight characters or more is replaced by
 * its variable's name too (longest first), credentials inside a URL are dropped, and control
 * characters are removed.
 */
export function errorLine(e: unknown, config: AdapterConfig, env: NodeJS.ProcessEnv): string {
  let text = e instanceof Error ? e.message : String(e);
  const named = new Set(Object.entries(config).filter(([k, v]) => k.endsWith('_env') && typeof v === 'string').map(([, v]) => v as string));
  const values = Object.entries(env)
    .filter((kv): kv is [string, string] => typeof kv[1] === 'string' && (named.has(kv[0]) ? kv[1].length > 0 : kv[1].length >= 8))
    .sort((a, b) => b[1].length - a[1].length);
  for (const [name, value] of values) text = text.split(value).join(`$${name}`);
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1');
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  return text.replace(/\s+/g, ' ').trim().slice(0, 300) || 'read failed';
}

/**
 * Read one channel. Null when it is not connected or its adapter cannot read. Never throws: an
 * adapter that fails, or takes too long, gives a snapshot with `ok: false` and the reason.
 */
export async function readChannel(repo: string, channel: Channel, by: string, opts: ReadOptions = {}): Promise<ChannelSnapshot | null> {
  const config = adapterConfigOf(channel);
  if (!config) return null;
  let env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  // The mock adapter keeps its own clock: a check made "at" a given time reads that day's numbers.
  if (opts.now !== undefined && !env.LODESTAR_MOCK_NOW) env = { ...env, LODESTAR_MOCK_NOW: new Date(now).toISOString() };
  const at = new Date(now).toISOString();
  const snapshot = (adapter: string, rest: { ok: true; reading: ChannelReading } | { ok: false; error: string }): ChannelSnapshot => ({
    id: `${stampOf(at)}-${by}-${randomBytes(2).toString('hex')}`,
    channel: channel.id,
    platform: channel.platform,
    by,
    at,
    adapter,
    ...rest,
  });
  let adapter: ChannelAdapter | null;
  try {
    adapter = await loadChannelAdapter(repo, channel);
  } catch (e) {
    return snapshot(config.use, { ok: false, error: errorLine(e, config, env) });
  }
  if (!adapter?.read) return null;
  const name = String(adapter.name).slice(0, 100);
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    const read = adapter.read.bind(adapter);
    const raw = await Promise.race([
      (async () => read(channel, { env, repo, credentials: opts.credentials }))(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`}`)), timeoutMs);
      }),
    ]);
    return snapshot(name, { ok: true, reading: sanitizeReading(raw) });
  } catch (e) {
    return snapshot(name, { ok: false, error: errorLine(e, config, env) });
  } finally {
    clearTimeout(timer);
  }
}

/** Every snapshot on the bus, oldest first. Malformed records are dropped and readings sanitized. */
export function listSnapshots(view: BusView): ChannelSnapshot[] {
  const out: ChannelSnapshot[] = [];
  for (const path of view.list('channels')) {
    try {
      const s = view.readJson<ChannelSnapshot>(path);
      if (
        !s ||
        typeof s !== 'object' ||
        typeof s.id !== 'string' ||
        typeof s.channel !== 'string' ||
        !CHANNEL_ID.test(s.channel) ||
        path !== snapshotPath(s) ||
        !PLATFORMS.includes(s.platform) ||
        typeof s.by !== 'string' ||
        typeof s.at !== 'string' ||
        !Number.isFinite(Date.parse(s.at)) ||
        typeof s.adapter !== 'string' ||
        typeof s.ok !== 'boolean'
      ) {
        continue;
      }
      out.push({
        id: s.id,
        channel: s.channel,
        platform: s.platform,
        by: s.by,
        at: s.at,
        adapter: s.adapter,
        ok: s.ok,
        ...(typeof s.error === 'string' ? { error: s.error.slice(0, 300) } : {}),
        ...(s.ok ? { reading: sanitizeReading(s.reading) } : {}),
      });
    } catch {
      // a malformed record must not take the report down
    }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
}

export const DEFAULT_THRESHOLDS = {
  /** A latest snapshot older than this is stale. */
  staleHours: 48,
  /** This many failed reads in a row is trouble. */
  failStreak: 3,
  replyWatchHours: 4,
  replyTroubleHours: 24,
  replyWatchCount: 10,
  /** Days without a post, live channels only. */
  quietWatchDays: 7,
  quietTroubleDays: 21,
  /** Followers are compared with the reading closest to this many days earlier. */
  trendDays: 7,
  /** That reading must be at least this old, and no older than the engagement window. */
  trendMinDays: 3,
  followersWatchPct: 5,
  followersTroublePct: 15,
  engagementWindowDays: 30,
  engagementMinReadings: 3,
  /** Watch when engagement is under this share of the window's average. */
  engagementFloor: 0.5,
};
export type Thresholds = typeof DEFAULT_THRESHOLDS;

interface Finding {
  level: 'watch' | 'trouble';
  reason: string;
}

const RANK: Record<HealthLevel, number> = { trouble: 0, watch: 1, unknown: 2, ok: 3 };
const timeOf = (s: ChannelSnapshot) => Date.parse(s.at);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (rate: number) => `${(rate * 100).toFixed(1)}%`;

const sorted = (channel: Channel, snapshots: ChannelSnapshot[]) =>
  snapshots.filter((s) => s.channel === channel.id && Number.isFinite(timeOf(s))).sort((a, b) => timeOf(a) - timeOf(b) || a.id.localeCompare(b.id));

/** The earlier reading with a follower count closest to `trendDays` before `current`, if one is old enough. */
function baselineOf(snaps: ChannelSnapshot[], current: ChannelSnapshot, t: Thresholds): ChannelSnapshot | undefined {
  const at = timeOf(current);
  const target = at - t.trendDays * DAY;
  let best: ChannelSnapshot | undefined;
  for (const s of snaps) {
    if (!s.ok || s.reading?.followers === undefined) continue;
    const time = timeOf(s);
    if (time > at - t.trendMinDays * DAY || time < at - t.engagementWindowDays * DAY) continue;
    if (!best || Math.abs(time - target) < Math.abs(timeOf(best) - target)) best = s;
  }
  return best;
}

/** Every rule the channel's snapshots hit, worst first. `snaps` are sorted and not empty. */
function findings(channel: Channel, snaps: ChannelSnapshot[], now: number, t: Thresholds): Finding[] {
  const out: Finding[] = [];
  const latest = snaps[snaps.length - 1]!;
  const age = now - timeOf(latest);
  if (age > t.staleHours * HOUR) out.push({ level: 'watch', reason: `last checked ${plural(Math.floor(age / DAY), 'day')} ago` });

  if (!latest.ok) {
    const streak = snaps.length >= t.failStreak && snaps.slice(-t.failStreak).every((s) => !s.ok);
    const why = latest.error ? `: ${latest.error}` : '';
    out.push(streak ? { level: 'trouble', reason: `the last ${t.failStreak} reads failed${why}` } : { level: 'watch', reason: `the last read failed${why}` });
  }

  const r = latest.ok ? latest.reading : undefined;
  if (r) {
    const waiting = r.repliesWaiting ?? 0;
    const hours = r.oldestWaitingHours ?? 0;
    if (waiting > 0) {
      const reason = `${plural(waiting, 'reply', 'replies')} waiting${r.oldestWaitingHours !== undefined ? `, oldest ${Math.round(hours)}h` : ''}`;
      if (hours >= t.replyTroubleHours) out.push({ level: 'trouble', reason });
      else if (hours >= t.replyWatchHours || waiting >= t.replyWatchCount) out.push({ level: 'watch', reason });
    }

    if ((r.failedPosts ?? 0) > 0) out.push({ level: 'trouble', reason: `${plural(r.failedPosts!, 'post')} failed or ${r.failedPosts === 1 ? 'was' : 'were'} removed` });

    if (channel.status === 'live' && r.lastPostAt) {
      const quiet = now - Date.parse(r.lastPostAt);
      if (quiet > t.quietWatchDays * DAY) {
        out.push({ level: quiet > t.quietTroubleDays * DAY ? 'trouble' : 'watch', reason: `no post for ${plural(Math.floor(quiet / DAY), 'day')}` });
      }
    }

    const base = baselineOf(snaps, latest, t);
    const before = base?.reading?.followers;
    if (base && before && r.followers !== undefined && r.followers < before) {
      const lost = (before - r.followers) * 100;
      if (lost >= t.followersWatchPct * before) {
        const days = Math.max(1, Math.round((timeOf(latest) - timeOf(base)) / DAY));
        out.push({
          level: lost >= t.followersTroublePct * before ? 'trouble' : 'watch',
          reason: `followers down ${Math.round(lost / before)}% in ${plural(days, 'day')} (${before} to ${r.followers})`,
        });
      }
    }

    if (r.engagementRate !== undefined) {
      const from = timeOf(latest) - t.engagementWindowDays * DAY;
      const earlier = snaps.filter((s) => s !== latest && s.ok && s.reading?.engagementRate !== undefined && timeOf(s) >= from).map((s) => s.reading!.engagementRate!);
      if (earlier.length >= t.engagementMinReadings) {
        const average = earlier.reduce((a, b) => a + b, 0) / earlier.length;
        if (average > 0 && r.engagementRate < average * t.engagementFloor) {
          out.push({ level: 'watch', reason: `engagement ${pct(r.engagementRate)} is under half the ${t.engagementWindowDays}-day average of ${pct(average)}` });
        }
      }
    }
  }
  return out.sort((a, b) => RANK[a.level] - RANK[b.level]);
}

/** A channel's health from its own snapshots (any order). Pure. */
export function assessChannel(channel: Channel, snapshots: ChannelSnapshot[], now: number, t: Thresholds = DEFAULT_THRESHOLDS): ChannelHealth {
  if (channel.status !== 'live' && channel.status !== 'ready') return { level: 'ok', reasons: [] };
  if (!adapterConfigOf(channel)) return { level: 'unknown', reasons: ['not connected: no adapter is set'] };
  const snaps = sorted(channel, snapshots);
  if (!snaps.length) return { level: 'unknown', reasons: ['never checked'] };
  const found = findings(channel, snaps, now, t);
  return { level: found[0]?.level ?? 'ok', reasons: found.map((f) => f.reason) };
}

/** One view per channel that is not retired: latest numbers and health, worst first. */
export function channelViews(channels: Channel[], snapshots: ChannelSnapshot[], now: number): ChannelView[] {
  const views = channels
    .filter((c) => c.status !== 'retired')
    .map((c): ChannelView => {
      const snaps = sorted(c, snapshots);
      const latest = snaps[snaps.length - 1];
      // Numbers come from the last read that worked: a failed read says nothing about the account.
      const good = snaps.findLast((s) => s.ok && s.reading);
      const r = good?.reading;
      // The view's delta is labelled "7 days", so it is only given against a reading about a week old.
      const base = good ? baselineOf(snaps, good, DEFAULT_THRESHOLDS) : undefined;
      const baseAgeDays = base && good ? (timeOf(good) - timeOf(base)) / DAY : undefined;
      const before = baseAgeDays !== undefined && baseAgeDays >= 5 && baseAgeDays <= 9 ? base?.reading?.followers : undefined;
      return {
        id: c.id,
        platform: c.platform,
        ...(c.handle !== undefined ? { handle: c.handle } : {}),
        ...(c.url !== undefined ? { url: c.url } : {}),
        purpose: c.purpose,
        owner: c.owner,
        status: c.status,
        connected: adapterConfigOf(c) !== null,
        health: assessChannel(c, snaps, now),
        ...(latest ? { checkedAt: latest.at } : {}),
        ...(good ? { adapter: good.adapter } : {}),
        ...(r?.followers !== undefined ? { followers: r.followers } : {}),
        ...(r?.followers !== undefined && before !== undefined ? { followersDelta: r.followers - before } : {}),
        ...(r?.engagementRate !== undefined ? { engagementRate: r.engagementRate } : {}),
        ...(r?.mentions !== undefined ? { mentions: r.mentions } : {}),
        ...(r?.repliesWaiting !== undefined ? { repliesWaiting: r.repliesWaiting } : {}),
        ...(r?.oldestWaitingHours !== undefined ? { oldestWaitingHours: r.oldestWaitingHours } : {}),
        ...(r?.lastPostAt !== undefined ? { lastPostAt: r.lastPostAt } : {}),
      };
    });
  return views.sort((a, b) => RANK[a.health.level] - RANK[b.health.level] || a.id.localeCompare(b.id));
}

/** The trouble a new snapshot brings, as an event title and detail, or null when it brings none. */
function newTrouble(channel: Channel, earlier: ChannelSnapshot[], snap: ChannelSnapshot): { title: string; detail?: string } | null {
  const prev = sorted(channel, earlier);
  const last = prev[prev.length - 1];
  // Judge the earlier state as of its own time, so a channel that aged into trouble still reports once.
  if (last && assessChannel(channel, prev, timeOf(last)).level === 'trouble') return null;
  const found = findings(channel, sorted(channel, [...prev, snap]), timeOf(snap), DEFAULT_THRESHOLDS);
  const trouble = found.filter((f) => f.level === 'trouble').map((f) => f.reason);
  if (!trouble.length) return null;
  const rest = found.filter((f) => f.level !== 'trouble').map((f) => f.reason);
  return { title: `channel ${channel.id}: ${trouble.join('; ')}`.slice(0, 200), ...(rest.length ? { detail: `also: ${rest.join('; ')}`.slice(0, 500) } : {}) };
}

/**
 * Read every live or ready channel that is connected and keep the snapshots on the bus, all in one
 * transaction. A channel that just turned to trouble adds one warning event in the same transaction.
 * `dryRun` reads the channels and writes nothing.
 */
export async function checkChannels(
  repo: string,
  agent: Agent,
  channels: Channel[],
  opts: ReadOptions & { dryRun?: boolean } = {},
): Promise<{ snapshots: ChannelSnapshot[]; skipped: { id: string; why: string }[]; warnings: OpsEvent[] }> {
  const skipped: { id: string; why: string }[] = [];
  const read = await Promise.all(
    channels.map(async (channel) => {
      if (channel.status !== 'live' && channel.status !== 'ready') return { channel, why: `status is ${channel.status}` };
      if (!adapterConfigOf(channel)) return { channel, why: 'not connected' };
      const snapshot = await readChannel(repo, channel, agent.id, opts);
      return snapshot ? { channel, snapshot } : { channel, why: 'the adapter cannot read' };
    }),
  );
  const done: { channel: Channel; snapshot: ChannelSnapshot }[] = [];
  for (const r of read) {
    if (r.snapshot) done.push({ channel: r.channel, snapshot: r.snapshot });
    else skipped.push({ id: r.channel.id, why: r.why! });
  }
  const snapshots = done.map((d) => d.snapshot);
  let warnings: OpsEvent[] = [];
  if (!opts.dryRun && done.length) {
    transact(repo, `channels: ${plural(done.length, 'channel')} checked by ${agent.id}`, identityOf(agent), (view) => {
      const existing = listSnapshots(view);
      const changes: Change[] = [];
      warnings = [];
      for (const { channel, snapshot } of done) {
        changes.push({ path: snapshotPath(snapshot), content: JSON.stringify(snapshot, null, 2) + '\n' });
        const trouble = newTrouble(channel, existing, snapshot);
        if (!trouble) continue;
        const e = newEvent(agent.id, { theater: 'social', severity: 'warning', ...trouble }, snapshot.at);
        warnings.push(e.event);
        changes.push({ path: e.path, content: e.content });
      }
      return changes;
    });
  }
  return { snapshots, skipped, warnings };
}

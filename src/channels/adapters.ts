/**
 * Platform adapters behind the one `ChannelAdapter` interface (read, publish, or both).
 * `mock` is built in and sends nothing; `linkedin` is built in and only reads (linkedin.ts). Anything else is a module inside the repo, written by the
 * project for its own account. Adapters are third-party code: what they return is sanitized, and
 * error messages may name environment variables, never their values.
 */
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { linkedinAdapter } from './linkedin.ts';
import { facebookAdapter, instagramAdapter } from './meta.ts';
import type { AdapterConfig, Channel, ChannelAdapter, ChannelReading } from './types.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** The channel's adapter settings, or null when it is not connected. */
export function adapterConfigOf(channel: Channel): AdapterConfig | null {
  const a = channel.adapter;
  if (a === undefined) return null;
  return typeof a === 'string' ? { use: a } : ({ ...a } as AdapterConfig);
}

const COUNTS = ['followers', 'posts', 'impressions', 'mentions', 'repliesWaiting', 'failedPosts'] as const;
const amount = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Keep what a reading is allowed to hold and drop the rest: an adapter's output is never trusted. */
export function sanitizeReading(raw: unknown): ChannelReading {
  const out: ChannelReading = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  for (const key of COUNTS) {
    const n = amount(r[key]);
    if (n !== undefined) out[key] = Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
  }
  const rate = amount(r.engagementRate);
  if (rate !== undefined) out.engagementRate = Math.min(rate, 1);
  const hours = amount(r.oldestWaitingHours);
  if (hours !== undefined) out.oldestWaitingHours = hours;
  if (typeof r.lastPostAt === 'string' && r.lastPostAt.length <= 40) {
    const t = Date.parse(r.lastPostAt);
    if (Number.isFinite(t)) out.lastPostAt = new Date(t).toISOString();
  }
  // eslint-disable-next-line no-control-regex
  const note = typeof r.note === 'string' ? r.note.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim() : '';
  if (note) out.note = note.slice(0, 200);
  return out;
}

const MOCK_OVERRIDES = ['followers', 'engagementRate', 'mentions', 'repliesWaiting', 'oldestWaitingHours', 'lastPostAt', 'failedPosts'] as const;
/** The first mock day: growth is counted from here so numbers stay small and plausible. */
const MOCK_EPOCH_DAY = 19_000;

const hash = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0);

function mockNow(env: NodeJS.ProcessEnv): number {
  const t = env.LODESTAR_MOCK_NOW ? Date.parse(env.LODESTAR_MOCK_NOW) : NaN;
  return Number.isFinite(t) ? t : Date.now();
}

/**
 * The built-in adapter: sends nothing, contacts nothing. Its numbers come from a hash of the
 * channel id and the UTC day, so a channel looks the same all day and drifts slowly day to day.
 * Fixed numbers in the config win; `fail: "message"` simulates an outage.
 */
export function mockAdapter(config: AdapterConfig = { use: 'mock' }): ChannelAdapter {
  return {
    name: 'mock',
    dryRun: true,
    async read(channel, ctx) {
      if (config.fail !== undefined && config.fail !== false) throw new Error(typeof config.fail === 'string' && config.fail ? config.fail : 'simulated outage');
      const now = mockNow(ctx.env);
      const day = Math.floor(now / DAY);
      const age = Math.max(0, day - MOCK_EPOCH_DAY);
      const id = channel.id;
      const today = `${id}:${day}`;
      const followers = 800 + (hash(id) % 9000) + age * (1 + (hash(`${id}:growth`) % 6)) + (hash(today) % 7);
      const repliesWaiting = hash(`${today}:replies`) % 3;
      const reading: ChannelReading = {
        followers,
        posts: 40 + (hash(`${id}:posts`) % 400) + Math.floor(age / 2),
        engagementRate: (150 + (hash(`${id}:rate`) % 350) + (hash(`${today}:rate`) % 40)) / 10_000,
        impressions: followers * (3 + (hash(`${today}:reach`) % 5)),
        mentions: hash(`${today}:mentions`) % 6,
        repliesWaiting,
        oldestWaitingHours: repliesWaiting ? 1 + (hash(`${today}:oldest`) % 3) : 0,
        lastPostAt: new Date(now - (2 + (hash(`${today}:last`) % 30)) * HOUR).toISOString(),
        failedPosts: 0,
      };
      const fixed: Record<string, unknown> = {};
      for (const key of MOCK_OVERRIDES) if (config[key] !== undefined) fixed[key] = config[key];
      return { ...reading, ...sanitizeReading(fixed), note: 'mock data' };
    },
    async publish() {
      return {};
    },
  };
}

const isModuleUse = (use: string) => use.startsWith('./') || use.startsWith('../') || /\.(mjs|js|ts)$/.test(use);

/** The real path of an adapter module. It must be an existing file inside the repo, symlinks resolved. */
export function modulePath(repo: string, use: string): string {
  const root = realpathSync(repo);
  let real: string;
  try {
    real = realpathSync(resolve(root, use));
  } catch {
    throw new Error(`adapter module "${use}" was not found in the repo`);
  }
  const rel = relative(root, real);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`adapter module "${use}" must be a file inside the repo`);
  if (!statSync(real).isFile()) throw new Error(`adapter module "${use}" is not a file`);
  return real;
}

function isAdapter(a: unknown): a is ChannelAdapter {
  if (!a || typeof a !== 'object') return false;
  const { name, read, publish } = a as Record<string, unknown>;
  if (typeof name !== 'string' || !name) return false;
  if (read !== undefined && typeof read !== 'function') return false;
  if (publish !== undefined && typeof publish !== 'function') return false;
  return typeof read === 'function' || typeof publish === 'function';
}

/**
 * The adapter a channel names, or null when it is not connected. A module's default export is a
 * ChannelAdapter, or a factory that is given the channel's AdapterConfig and returns one.
 */
export async function loadChannelAdapter(repo: string, channel: Channel): Promise<ChannelAdapter | null> {
  const config = adapterConfigOf(channel);
  if (!config) return null;
  if (config.use === 'mock') return mockAdapter(config);
  if (config.use === 'linkedin') return linkedinAdapter(config);
  if (config.use === 'instagram') return instagramAdapter(config);
  if (config.use === 'facebook') return facebookAdapter(config);
  if (!isModuleUse(config.use)) throw new Error(`unknown adapter "${config.use}"`);
  const mod = (await import(pathToFileURL(modulePath(repo, config.use)).href)) as { default?: unknown };
  let made = mod.default;
  if (typeof made === 'function') made = await (made as (c: AdapterConfig) => unknown)(config);
  if (!isAdapter(made)) {
    throw new Error(`adapter module "${config.use}" must default-export a ChannelAdapter (a name, and read or publish), or a factory that returns one`);
  }
  return made;
}

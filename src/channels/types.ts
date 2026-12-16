/**
 * Channels: the public places a project speaks (a social account, a community, a newsletter).
 * This file is the shared vocabulary: the registry entry, what an adapter reads from a platform,
 * the snapshot kept on the bus, and the one adapter interface (docs/channels.md).
 *
 * Agents never create or connect an account. A human signs up and authorizes; adapters only name
 * the environment variables that hold credentials, and never store or print them.
 */
import { z } from 'zod';
import type { QueuedPost } from '../bus/posts.ts';
import type { CredentialSource } from '../vault/credential.ts';

export const PLATFORMS = ['x', 'linkedin', 'instagram', 'facebook', 'tiktok', 'youtube', 'threads', 'bluesky', 'reddit', 'discord', 'newsletter', 'other'] as const;
export type Platform = (typeof PLATFORMS)[number];

/**
 * planned: prepared, no account yet. ready: the human created the account, not announced.
 * live: in use and monitored. paused: kept, not posting. retired: closed or abandoned.
 */
export const CHANNEL_STATUSES = ['planned', 'ready', 'live', 'paused', 'retired'] as const;
export type ChannelStatus = (typeof CHANNEL_STATUSES)[number];

export const CHANNEL_ID = /^[a-z0-9][a-z0-9-]{1,48}$/;
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be the name of an environment variable, not a value');

/**
 * `mock`, `dry-run`, `./tools/my-adapter.mjs`, or `{ use, ...settings }`: the one shape of an adapter
 * entry, in channels.yaml and under `publish.adapters` in lodestar.yaml. Settings name environment
 * variables, never secrets; extra keys go to a module adapter's factory.
 */
export const AdapterEntry = z.union([z.string().min(1), z.looseObject({ use: z.string().min(1), token_env: EnvName.optional(), url_env: EnvName.optional(), secret_env: EnvName.optional() })]);

export const Channel = z.strictObject({
  id: z.string().regex(CHANNEL_ID, 'lower-case letters, digits and dashes'),
  platform: z.enum(PLATFORMS),
  /** The account name without a leading @. Empty until one is chosen. */
  handle: z.string().max(100).optional(),
  url: z.url({ protocol: /^https?$/ }).optional(),
  /** Why this channel exists, in a sentence. */
  purpose: z.string().min(3),
  /** Who answers for it: a person, or an agent role. */
  owner: z.string().min(1),
  status: z.enum(CHANNEL_STATUSES),
  /** How it is read and posted to. Absent means not connected: nothing is read, nothing is made up. */
  adapter: AdapterEntry.optional(),
  created_at: z.string().optional(),
  notes: z.string().optional(),
});
export type Channel = z.infer<typeof Channel>;

/** An adapter entry once read: the same in channels.yaml and in `publish.adapters`. */
export interface AdapterConfig {
  /** A built-in name (`mock`, `linkedin`, `dry-run`, `webhook`, ...), or a module path inside the repo (`./tools/my-adapter.mjs`). */
  use: string;
  token_env?: string;
  url_env?: string;
  secret_env?: string;
  [key: string]: unknown;
}

/** What an adapter reads from a platform. Every number is optional: platforms differ, and a missing one is never guessed. */
export interface ChannelReading {
  followers?: number;
  /** Posts on the account, all time. */
  posts?: number;
  /** Interactions divided by impressions over the platform's recent window, 0 to 1. */
  engagementRate?: number;
  impressions?: number;
  /** New mentions since the last reading. */
  mentions?: number;
  /** Replies, comments or messages from the public that nobody has answered. */
  repliesWaiting?: number;
  /** How long the oldest of them has waited. */
  oldestWaitingHours?: number;
  lastPostAt?: string;
  /** Posts the platform rejected, removed or flagged since the last reading. */
  failedPosts?: number;
  note?: string;
}

/** One reading of one channel, kept on the bus at channels/<channel>/<id>.json. Never edited. */
export interface ChannelSnapshot {
  id: string;
  channel: string;
  platform: Platform;
  /** The agent that ran the check. */
  by: string;
  at: string;
  adapter: string;
  ok: boolean;
  /** Why the read failed. Names environment variables, never their values. */
  error?: string;
  reading?: ChannelReading;
}

export const HEALTH_LEVELS = ['ok', 'watch', 'trouble', 'unknown'] as const;
export type HealthLevel = (typeof HEALTH_LEVELS)[number];

export interface ChannelHealth {
  level: HealthLevel;
  /** Plain sentences, worst first. Empty when ok. */
  reasons: string[];
}

/** A channel with its latest numbers and health: what the report and the Observatory show. */
export interface ChannelView {
  id: string;
  platform: Platform;
  handle?: string;
  url?: string;
  purpose: string;
  owner: string;
  status: ChannelStatus;
  connected: boolean;
  health: ChannelHealth;
  checkedAt?: string;
  /** The adapter the numbers came from. `mock` means they are made up for a demo. */
  adapter?: string;
  followers?: number;
  /** Change against the reading closest to seven days earlier, when there is one. */
  followersDelta?: number;
  engagementRate?: number;
  mentions?: number;
  repliesWaiting?: number;
  oldestWaitingHours?: number;
  lastPostAt?: string;
}

export interface AdapterContext {
  env: NodeJS.ProcessEnv;
  /** The repo root. */
  repo: string;
  /**
   * The audited credential path, set when a database is open and the vault is unlocked
   * (docs/vault.md). Adapters do not use it directly: they call `credential(ctx, ...)`.
   */
  credentials?: CredentialSource;
}

/**
 * The one platform adapter interface, for reading a channel (`channels check`) and for posting to
 * it (`posts run`). An adapter implements `read`, `publish`, or both, so one module can serve both
 * commands. There is no method that creates an account, on purpose.
 */
export interface ChannelAdapter {
  name: string;
  /** True for an adapter that sends nothing: `posts run` leaves the post approved instead of marking it published. */
  dryRun?: boolean;
  read?(channel: Channel, ctx: AdapterContext): Promise<ChannelReading>;
  publish?(post: QueuedPost, ctx: AdapterContext): Promise<{ url?: string }>;
}

/** A ChannelAdapter that can post: what the publishing pipeline needs. Not a second interface, only `publish` made required. */
export type PostingAdapter = ChannelAdapter & { publish: NonNullable<ChannelAdapter['publish']> };

export const canPublish = (adapter: ChannelAdapter): adapter is PostingAdapter => typeof adapter.publish === 'function';

/** What a platform allows, used to prepare a channel. Limits change: the kit tells the human to confirm at sign-up. */
export interface PlatformSpec {
  platform: Platform;
  label: string;
  /** Where a human creates the account. */
  signupUrl?: string;
  handle: { min: number; max: number; pattern: RegExp; rule: string } | null;
  /** Longest bio or description, in characters. */
  bioMax: number | null;
  displayNameMax: number | null;
  assets: { name: string; size: string; note?: string }[];
  /** Short steps only a human can do, in order. */
  humanSteps: string[];
  /** Posts per week a new channel should aim for. */
  cadencePerWeek: number;
}

/** What the new-channel flow needs to know about the project. */
export interface KitBrief {
  /** The brand or project name the channel speaks for. */
  name: string;
  tagline?: string;
  audience?: string;
  voice?: string;
  topics?: string[];
  /** First day of the first week, YYYY-MM-DD. */
  startDate?: string;
  link?: string;
}

export interface LaunchKit {
  channel: Channel;
  brief: KitBrief;
  spec: PlatformSpec;
  handles: { handle: string; note: string }[];
  bios: { text: string; length: number; style: string }[];
  assets: { name: string; size: string; note?: string }[];
  week: { day: number; date?: string; kind: string; idea: string }[];
  humanSteps: string[];
}

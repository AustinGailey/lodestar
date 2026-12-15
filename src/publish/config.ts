/**
 * The `publish:` section of lodestar.yaml: how posts get from the queue to the outside world
 * (docs/publishing.md). Three things live here:
 *  - `legal`:      the legal gate, a party separate from the author and the approver;
 *  - `hold_hours`: per-kind or per-channel hold windows on top of the publish check;
 *  - `adapters`:   how each channel is sent. Adapters name environment variables, never secrets.
 *
 * With no section, nothing changes: no legal gate, the publish check's own hold, a dry run.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { CONFIG_FILE } from '../autonomy/policy.ts';
import { linkedinPostingConfigErrors } from './linkedin.ts';

export const LEGAL_GATES = ['off', 'agent', 'human'] as const;
export type LegalGate = (typeof LEGAL_GATES)[number];
export const BUILTIN_ADAPTERS = ['dry-run', 'webhook', 'linkedin'] as const;

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be the name of an environment variable, not a value');
const Hours = z.number().min(0).max(24 * 14);

const Legal = z
  .object({
    gate: z.enum(LEGAL_GATES).optional(),
    /** A file the legal reviewer must read before recording a verdict. */
    checklist: z.string().min(1).optional(),
    /** An automated check `posts legal` runs first; a non-zero exit records a fail. */
    command: z.string().min(1).optional(),
    /** Kinds or channels that need a human legal pass even when the gate is `agent`. */
    human_kinds: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** `dry-run`, `./my-adapter.mjs`, or `{ use, ...settings }`. Extra keys go to a module adapter's factory. */
const AdapterEntry = z.union([z.string().min(1), z.looseObject({ use: z.string().min(1), url_env: EnvName.optional(), secret_env: EnvName.optional() })]);

const Publish = z
  .object({
    legal: Legal.optional(),
    hold_hours: z.record(z.string(), Hours).optional(),
    adapters: z.record(z.string(), AdapterEntry).optional(),
  })
  .strict();

export interface AdapterConfig {
  /** `dry-run`, `webhook`, or a module path inside the repo (`./tools/my-adapter.mjs`). */
  use: string;
  url_env?: string;
  secret_env?: string;
  [key: string]: unknown;
}

export interface PublishConfig {
  legal: { gate: LegalGate; checklist?: string; command?: string; humanKinds: string[] };
  /** Lower-cased kind or channel (or `default`) to hours. Look up with `holdHoursFor`: keys come from posts. */
  holdHours: Record<string, number>;
  /** Lower-cased channel (or `default`) to adapter. Look up with `adapterFor`: keys come from posts. */
  adapters: Record<string, AdapterConfig>;
}

export const DEFAULT_PUBLISH: PublishConfig = { legal: { gate: 'off', humanKinds: [] }, holdHours: {}, adapters: {} };
export const DRY_RUN: AdapterConfig = { use: 'dry-run' };

const key = (s: string) => s.trim().toLowerCase();
/** Kinds and channels are free text from a post: only a key the config itself set counts, never one inherited from Object. */
const own = <T>(map: Record<string, T>, k: string): T | undefined => (Object.hasOwn(map, k) ? map[k] : undefined);
const put = <T>(map: Record<string, T>, k: string, v: T) => void Object.defineProperty(map, k, { value: v, enumerable: true, writable: true, configurable: true });
export const isModuleAdapter = (use: string) => use.startsWith('./') || use.startsWith('../') || use.startsWith('/');

/** Validate a parsed `publish:` value. Throws with every problem named. */
export function parsePublish(raw: unknown): PublishConfig {
  const parsed = Publish.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${CONFIG_FILE}: publish is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`.trim()).join('; ')}`);
  }
  const { legal, hold_hours, adapters } = parsed.data;
  // Settings for a gate that is not switched on would be silently ignored: say so instead.
  const orphans = legal && legal.gate === undefined ? (['checklist', 'command', 'human_kinds'] as const).filter((k) => legal[k] !== undefined) : [];
  if (orphans.length) {
    throw new Error(`${CONFIG_FILE}: publish is invalid: legal sets ${orphans.join(', ')} but not gate, so the legal gate would be off; add \`gate: agent\` or \`gate: human\` (or \`gate: off\` to keep the settings unused)`);
  }
  const out: PublishConfig = {
    legal: {
      gate: legal?.gate ?? 'off',
      ...(legal?.checklist ? { checklist: legal.checklist } : {}),
      ...(legal?.command ? { command: legal.command } : {}),
      humanKinds: (legal?.human_kinds ?? []).map(key),
    },
    holdHours: {},
    adapters: {},
  };
  for (const [k, v] of Object.entries(hold_hours ?? {})) put(out.holdHours, key(k), v);
  for (const [k, v] of Object.entries(adapters ?? {})) {
    const a: AdapterConfig = typeof v === 'string' ? { use: v } : { ...v };
    const where = `${CONFIG_FILE}: publish.adapters.${k}`;
    if (a.use === 'webhook') {
      if (!a.url_env) throw new Error(`${where}: a webhook adapter needs url_env, the name of the environment variable that holds its URL`);
    } else if (a.use === 'linkedin') {
      const problems = linkedinPostingConfigErrors(a);
      if (problems.length) throw new Error(`${where}: ${problems.join('; ')}`);
    } else if (a.use !== 'dry-run' && !isModuleAdapter(a.use)) {
      throw new Error(`${where}: unknown adapter "${a.use}"; use ${BUILTIN_ADAPTERS.join(', ')}, or a module path like ./tools/my-adapter.mjs`);
    }
    put(out.adapters, key(k), a);
  }
  return out;
}

/** The repo's publish settings from lodestar.yaml, or the defaults when there is no `publish:` key. */
export function loadPublishConfig(repo: string): PublishConfig {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return DEFAULT_PUBLISH;
  const doc = YAML.parse(readFileSync(file, 'utf8')) as { publish?: unknown } | null;
  if (doc?.publish === undefined || doc.publish === null) return DEFAULT_PUBLISH;
  return parsePublish(doc.publish);
}

/** The adapter for a channel: its own entry, else `default`, else a dry run. */
export function adapterFor(config: PublishConfig, channel: string): AdapterConfig {
  return own(config.adapters, key(channel)) ?? own(config.adapters, 'default') ?? DRY_RUN;
}

/**
 * The per-post hold window: the longest of the ones set for its kind and for its channel, and
 * `default` only when neither is set. The author picks the kind, so a kind can lengthen the
 * channel's window but never shorten it. Undefined: the publish check decides.
 */
export function holdHoursFor(config: PublishConfig, post: { kind?: string; channel: string }): number | undefined {
  const matches = [own(config.holdHours, key(post.kind ?? 'post')), own(config.holdHours, key(post.channel))].filter((h): h is number => h !== undefined);
  return matches.length ? Math.max(...matches) : own(config.holdHours, 'default');
}

/** Does the post's kind or its channel appear in `legal.human_kinds`? */
export function needsHumanLegal(config: PublishConfig, post: { kind?: string; channel?: string }): boolean {
  const names = [key(post.kind ?? 'post'), ...(post.channel === undefined ? [] : [key(post.channel)])];
  return names.some((n) => config.legal.humanKinds.includes(n));
}

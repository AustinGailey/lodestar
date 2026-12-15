/**
 * The `dispatch:` section of lodestar.yaml: how many agent sessions `lodestar dispatch` may keep
 * running (docs/dispatch.md). It has its own schema here, apart from the autonomy settings, which
 * bus overrides also parse: the limit is a repo setting that changes by PR, never from the bus.
 *
 * With no section dispatch is off: `max_agents` is 0 and nothing is ever launched.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { CONFIG_FILE } from '../autonomy/policy.ts';
import { ReviewerDispatch } from '../review/config.ts';

const Dispatch = z
  .object({
    /** Most agent sessions at once (live claims plus sessions still starting). 0, the default, is off. */
    max_agents: z.number().int().min(0).max(50).optional(),
    /** Most launches in any 24 hours, counted on the bus across every dispatcher. */
    max_per_day: z.number().int().min(0).max(500).optional(),
    /** How long a launched session has to claim its item before its slot is freed. */
    start_minutes: z.number().positive().max(24 * 60).optional(),
    /** Reviewer sessions: who may issue them and how many at once (src/review/config.ts reads these). */
    ...ReviewerDispatch,
  })
  .strict();

export interface DispatchConfig {
  maxAgents: number;
  maxPerDay: number;
  startMinutes: number;
}

export const DEFAULT_DISPATCH: DispatchConfig = { maxAgents: 0, maxPerDay: 20, startMinutes: 30 };

/** Validate a parsed `dispatch:` value. Throws with every problem named. */
export function parseDispatch(raw: unknown): DispatchConfig {
  const parsed = Dispatch.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${CONFIG_FILE}: dispatch is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`.trim()).join('; ')}`);
  }
  const { max_agents, max_per_day, start_minutes } = parsed.data;
  return {
    maxAgents: max_agents ?? DEFAULT_DISPATCH.maxAgents,
    maxPerDay: max_per_day ?? DEFAULT_DISPATCH.maxPerDay,
    startMinutes: start_minutes ?? DEFAULT_DISPATCH.startMinutes,
  };
}

/** The repo's dispatch settings from lodestar.yaml, or the defaults (off) when there is no `dispatch:` key. */
export function loadDispatchConfig(repo: string): DispatchConfig {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return DEFAULT_DISPATCH;
  const doc = YAML.parse(readFileSync(file, 'utf8')) as { dispatch?: unknown } | null;
  if (doc?.dispatch === undefined || doc.dispatch === null) return DEFAULT_DISPATCH;
  return parseDispatch(doc.dispatch);
}

/**
 * The limit for one pass. It comes from lodestar.yaml; a caller (the `--limit` flag) may lower
 * it for a pass and can never raise it.
 */
export function effectiveLimit(config: DispatchConfig, lower?: number): number {
  if (lower === undefined) return config.maxAgents;
  if (!Number.isInteger(lower) || lower < 0) throw new Error('--limit takes a whole number, 0 or more');
  return Math.min(config.maxAgents, lower);
}

export interface DispatchState {
  on: boolean;
  /** One line: why it is on or off. */
  reason: string;
}

/**
 * Whether dispatch is on in this checkout: `lodestar.yaml` only. It reads no bus, needs no
 * identity and starts nothing, so a scheduler can ask it before doing anything else. It fails
 * closed: a missing key, a limit of 0, or a file or key that does not parse is "off", with the
 * reason on one line.
 */
export function dispatchState(repo: string): DispatchState {
  let config: DispatchConfig;
  try {
    config = loadDispatchConfig(repo);
  } catch (e) {
    const why = String((e as Error).message ?? e).replace(/\s+/g, ' ').trim().slice(0, 200);
    return { on: false, reason: `${CONFIG_FILE} could not be read as dispatch settings (${why})` };
  }
  if (config.maxAgents === 0) return { on: false, reason: `dispatch.max_agents is 0 or not set in ${CONFIG_FILE}` };
  return { on: true, reason: `dispatch.max_agents is ${config.maxAgents} in ${CONFIG_FILE}` };
}

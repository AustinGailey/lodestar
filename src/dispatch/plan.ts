/**
 * What one dispatch pass may launch: a pure function of the matrix and the bus, so the rules are
 * tested without starting anything (docs/dispatch.md).
 *
 * Dispatch never widens what agents may do. It launches only items `lodestar next` would offer a
 * builder (the same `nextReady`, so the `select` check, the heading, readiness and the
 * human-led exclusion hold), only where a builder may pick up that item itself (the same
 * `workVerdict` that `claim` uses), never while the weekly spend cap pauses pickup (the same
 * `pickupVerdict`), and only while there is room under the limit and the daily ceiling. The session it starts still claims the item and passes every other check itself.
 */
import type { Agent } from '../bus/agents.ts';
import type { BusView } from '../bus/bus.ts';
import { isStaleFor, unnamedClaimRefusal, UNREADABLE_HOLDER, type Claim } from '../bus/claims.ts';
import type { OpsEvent } from '../bus/events.ts';
import type { Message } from '../bus/messages.ts';
import { pickupVerdict, type SpendStatus } from '../bus/spend.ts';
import type { SteerPause } from '../autonomy/steer.ts';
import { workVerdict, type Policy } from '../autonomy/policy.ts';
import type { Heading } from '../matrix/heading.ts';
import type { ExternalDeps } from '../matrix/ids.ts';
import { nextReady, type Next } from '../matrix/next.ts';
import type { Opportunity } from '../matrix/schema.ts';
import { effectiveLimit, type DispatchConfig } from './config.ts';

/** Sessions for one item that may fail to claim it before dispatch stops trying and asks a human. */
export const MAX_FAILED_STARTS = 2;
/** `kind` of the bus event written for every real launch. The daily ceiling counts these. */
export const LAUNCH_EVENT = 'dispatch-launch';
const DAY_MS = 24 * 3600_000;

/**
 * `dispatch/<OPP>.json`: the slot a dispatcher reserves before it starts a session, and the
 * count of sessions for the item that never claimed it. Removed once the item is claimed.
 */
export interface Slot {
  opp: string;
  /** Sessions launched for this item that did not claim it in the start window. */
  failures: number;
  /** The launch in flight: which identity the session was given, who dispatched it, and when. */
  launch?: { agent: string; by: string; at: string };
}

export const slotPath = (opp: string) => `dispatch/${opp}.json`;
export const slotJson = (s: Slot) => JSON.stringify(s, null, 2) + '\n';

export function listSlots(view: BusView): Slot[] {
  const out: Slot[] = [];
  for (const p of view.list('dispatch')) {
    try {
      const s = view.readJson<Slot>(p);
      if (!s || typeof s.opp !== 'string' || slotPath(s.opp) !== p) continue;
      const launch = s.launch && typeof s.launch.agent === 'string' && typeof s.launch.by === 'string' && Number.isFinite(Date.parse(s.launch.at)) ? s.launch : undefined;
      out.push({ opp: s.opp, failures: Number.isInteger(s.failures) && s.failures > 0 ? s.failures : 0, ...(launch ? { launch } : {}) });
    } catch {
      // a malformed record reserves nothing
    }
  }
  return out;
}

/** Is the slot's session still inside its start window? */
export function isStarting(slot: Slot, config: DispatchConfig, now: number): boolean {
  return slot.launch !== undefined && now - Date.parse(slot.launch.at) < config.startMinutes * 60_000;
}

/** Failed starts so far, counting a launch whose window ran out even before a pass recorded it. */
export function failedStarts(slot: Slot, config: DispatchConfig, now: number): number {
  return slot.failures + (slot.launch && !isStarting(slot, config, now) ? 1 : 0);
}

export function launchesInLastDay(events: OpsEvent[], now: number): number {
  return events.filter((e) => e.kind === LAUNCH_EVENT && now - Date.parse(e.at) < DAY_MS).length;
}

/** The session dispatch would start: a builder with no identity yet, so only orders to the role or to all count. */
const SESSION: Agent = { id: 'dispatched-session', role: 'builder' };

export interface DispatchInput {
  opps: Opportunity[];
  claims: Claim[];
  /**
   * The claim files that could not be read (`claimsHeld`). Each counts as one live session, whatever
   * item it names. Absent: each `UNREADABLE_HOLDER` stand-in in `claims` counts as one.
   */
  unreadable?: string[];
  /** Unreadable claim files that name no item: while there is one, nothing is launched. */
  unnamed?: string[];
  slots: Slot[];
  events: OpsEvent[];
  messages: Message[];
  policy: Policy;
  heading: Heading;
  humans: Set<string>;
  /** Who decides checks, when that differs from `humans` (verified mode, decision 0049: nobody on the bus). */
  deciders?: Set<string>;
  /** The week's spend and cap (`spendStatus`). While it pauses pickup, nothing is launched. */
  spend: SpendStatus;
  /** A pickup pause a listed login set on GitHub (verified mode, decision 0050). While it pauses pickup, nothing is launched. */
  steer?: SteerPause;
  /** Set when the heading can't be read from GitHub (decision 0050): it then selects nothing. */
  headingUnknown?: string;
  config: DispatchConfig;
  /** A lower limit for this pass (`--limit`). It never raises the one in lodestar.yaml. */
  limit?: number;
  /** Items done or rejected on `main`, whatever this checkout says. */
  closed?: Set<string>;
  /** What each cross-repo dependency resolved to. Absent, items with one are never launched. */
  external?: ExternalDeps;
  now?: number;
}

export interface DispatchPlan {
  limit: number;
  /** Sessions counted against the limit: live claims, and launches still in their start window. */
  live: { claims: number; starting: number };
  launchedToday: number;
  maxPerDay: number;
  /** Sessions this pass may still start. */
  room: number;
  /** Items to start a session for, best first. Never longer than `room`. */
  launches: Next[];
  /** Offered items that get no session this pass, and why. */
  waiting: { opp: string; reason: string }[];
  /** Why nothing can launch at all, when that is so. */
  blocked?: string;
}

export function planDispatch(input: DispatchInput): DispatchPlan {
  const { opps, claims, slots, events, messages, policy, heading, humans, config, closed = new Set<string>(), now = Date.now() } = input;
  const limit = effectiveLimit(config, input.limit);
  const liveClaims = claims.filter((c) => !isStaleFor(c, humans, now));
  const claimed = new Set(liveClaims.map((c) => c.opp));
  const counted = input.unreadable ? liveClaims.filter((c) => c.agent !== UNREADABLE_HOLDER).length + input.unreadable.length : liveClaims.length;
  const slotOf = new Map(slots.map((s) => [s.opp, s]));
  const starting = slots.filter((s) => isStarting(s, config, now) && !claimed.has(s.opp));
  const live = { claims: counted, starting: starting.length };
  const launchedToday = launchesInLastDay(events, now);
  const room = Math.max(0, Math.min(limit - live.claims - live.starting, config.maxPerDay - launchedToday));
  const plan: DispatchPlan = { limit, live, launchedToday, maxPerDay: config.maxPerDay, room, launches: [], waiting: [] };
  if (limit === 0) {
    plan.blocked = config.maxAgents === 0 ? 'dispatch is off: dispatch.max_agents is 0 or not set in lodestar.yaml' : 'this pass was limited to 0 sessions';
    return plan;
  }
  // The weekly spend cap pauses pickup, and a launched session is a pickup: it could not claim
  // anyway, so starting it would only spend more. A human order does not lift it.
  const pickup = pickupVerdict(input.spend, SESSION, { steer: input.steer });
  if (!pickup.ok) {
    plan.room = 0;
    plan.blocked = pickup.reason.replace(/\.$/, '');
    return plan;
  }
  // A claim file that names no item may hold any of them: launching for one could start a second
  // session on an item somebody holds.
  const unnamed = unnamedClaimRefusal(input.unnamed ?? []);
  if (unnamed) {
    plan.room = 0;
    plan.blocked = unnamed;
    return plan;
  }

  const offered = nextReady(opps, claims, { limit: Infinity, now, selectAuto: policy.checks.select === 'auto' && !input.headingUnknown, heading, external: input.external, humans });
  for (const next of offered) {
    const id = next.opp.id;
    const slot = slotOf.get(id);
    const wait = (reason: string) => void plan.waiting.push({ opp: id, reason });
    if (closed.has(id)) wait('done or rejected on main');
    else if (slot && isStarting(slot, config, now)) wait(`a session (${slot.launch!.agent}) is already starting on it`);
    else if (slot && failedStarts(slot, config, now) >= MAX_FAILED_STARTS) wait(`${MAX_FAILED_STARTS} sessions did not claim it: a human looks at it, then \`lodestar dispatch reset ${id}\``);
    else {
      const work = workVerdict(policy, SESSION, { opp: id, messages, humans: input.deciders ?? humans });
      if (!work.ok) wait(work.reason);
      else if (plan.launches.length < room) plan.launches.push(next);
      else if (launchedToday >= config.maxPerDay) wait(`the daily ceiling is reached (${launchedToday} of ${config.maxPerDay} launches in the last 24h)`);
      else wait(`the limit is reached (${limit} session${limit === 1 ? '' : 's'})`);
    }
  }
  return plan;
}

/** Past this size the manual is named, not inlined: the prompt travels in an environment variable. */
const MANUAL_MAX = 32_000;

/**
 * What a launched session is told first. The operating manual is preloaded, and the first steps
 * are fixed: register, then claim, and only then work. Dispatch never claims for the session, so
 * a session that skips the claim holds nothing and its slot is freed.
 */
export function sessionPrompt(s: { opp: string; title: string; agentId: string; manual?: string }): string {
  const manual = s.manual && s.manual.length <= MANUAL_MAX ? s.manual.trim() : null;
  return [
    `You are ${s.agentId}, a builder agent on this repository, started by \`lodestar dispatch\` for one item: ${s.opp} (${s.title}).`,
    '',
    'Before any other work, in this order:',
    '1. `npm ci`',
    `2. \`npx lodestar hello --role builder --id ${s.agentId}\` (registers you on the bus)`,
    `3. \`npx lodestar claim ${s.opp}\``,
    '',
    `If the claim fails, someone else holds ${s.opp}: stop there. Never work on an item you have not claimed, and do not pick another one.`,
    'Once the claim succeeds, follow the operating manual from "Picking up work" step 3 to the end. Your plan, your pull request and its merge pass the same checks as any agent\'s; nothing has been approved for you.',
    '',
    manual ? `The operating manual (CLAUDE.md):\n\n${manual}` : 'Read CLAUDE.md, the operating manual, first.',
  ].join('\n');
}

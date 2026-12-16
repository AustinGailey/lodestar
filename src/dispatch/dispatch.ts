/**
 * One dispatch pass against the bus (docs/dispatch.md): free the slots of sessions that never
 * claimed, then start a session for each ready item while there is room.
 *
 * Every launch first reserves `dispatch/<OPP>.json` in a bus transaction that plans again from
 * the bus it is about to write on top of. So two dispatchers racing never start two sessions for
 * one item and never go over the limit: the loser's transaction re-runs, sees the winner's slot
 * and finds no room. The launch event is written in the same commit, which is what the daily
 * ceiling counts. A dry run reads the bus and writes nothing.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BusConflict, fetchBus, transact, type BusView, type Change } from '../bus/bus.ts';
import { identityOf, requireHuman, listAgents, type Agent } from '../bus/agents.ts';
import { claimsHeld, isStaleFor, UNREADABLE_HOLDER } from '../bus/claims.ts';
import { listEvents, newEvent } from '../bus/events.ts';
import { listMessages, newMessage } from '../bus/messages.ts';
import { spendStatus } from '../bus/spend.ts';
import { currentPolicy } from '../autonomy/policy.ts';
import { currentHeading } from '../matrix/heading.ts';
import type { ExternalDeps } from '../matrix/ids.ts';
import { loadMatrix } from '../matrix/load.ts';
import { oneLine } from '../matrix/pi.ts';
import type { Next } from '../matrix/next.ts';
import type { Opportunity } from '../matrix/schema.ts';
import { humansOf } from '../warroom/settings.ts';
import { decidingHumans } from '../autonomy/verified.ts';
import { pickupPause, steeredHeading, steeringFor, type Steering } from '../autonomy/steer.ts';
import { githubSlugSources } from '../warroom/sources.ts';
import { loadDispatchConfig, type DispatchConfig } from './config.ts';
import type { Launcher, LaunchRequest } from './launcher.ts';
import type { ReviewSettings } from '../review/config.ts';
import { reviewSettings } from '../review/config.ts';
import { reviewerPass, type ReviewerResult } from './reviewers.ts';
import { LAUNCH_EVENT, MAX_FAILED_STARTS, failedStarts, isStarting, listSlots, planDispatch, sessionPrompt, slotJson, slotPath, type DispatchInput, type DispatchPlan, type Slot } from './plan.ts';

export interface PassOptions {
  /** A lower limit for this pass. It never raises `dispatch.max_agents`. */
  limit?: number;
  /** Defaults: read from the checkout at `repo`. */
  config?: DispatchConfig;
  opps?: Opportunity[];
  /** Items done or rejected on `main`. */
  closed?: Set<string>;
  /** Who counts as a reviewer and who may issue one. Default: the stricter of this checkout and `main`. */
  review?: ReviewSettings;
  /** What each cross-repo dependency resolved to (`resolveExternal`). Absent, items with one are never launched. */
  external?: ExternalDeps;
  now?: number;
  /** Steering by reply, read once for the pass (decision 0050). Absent: read here from this repo's settings. */
  steering?: Steering;
}

export interface Launched {
  opp: string;
  agentId: string;
  via: Next['via'];
  sessionRef: string;
}

export interface PassResult {
  dryRun: boolean;
  /** The plan as the pass found the bus, before it launched anything. */
  plan: DispatchPlan;
  launched: Launched[];
  /** Launches whose session could not be started. Each counts as a failed start for its item. */
  failed: { opp: string; error: string }[];
  /** Slots freed because their session never claimed the item in the start window. */
  freed: { opp: string; agent: string; failures: number }[];
  /** The reviewer step (src/dispatch/reviewers.ts). Absent while `dispatch.max_reviewers` is 0. */
  reviewers?: ReviewerResult;
}

interface Context {
  repo: string;
  by: Agent;
  config: DispatchConfig;
  opps: Opportunity[];
  closed: Set<string>;
  external?: ExternalDeps;
  limit?: number;
  now: number;
  steering: Steering;
}

/** The heading the checks read: from GitHub in verified mode with a decisions issue, unknown when it can't be read. */
function headingFor(ctx: Context, view: BusView, deciding: Set<string>): Pick<DispatchInput, 'heading' | 'headingUnknown'> {
  const steered = steeredHeading(ctx.steering, () => currentHeading(ctx.repo, view, deciding));
  return { heading: steered.current.heading, ...(steered.unknown ? { headingUnknown: steered.unknown } : {}) };
}

function inputFrom(ctx: Context, view: BusView): DispatchInput {
  const humans = humansOf(view);
  const deciding = decidingHumans(ctx.repo, view);
  const held = claimsHeld(view, ctx.now);
  return {
    opps: ctx.opps,
    claims: held.claims,
    unreadable: held.unreadable,
    unnamed: held.unnamed,
    slots: listSlots(view),
    events: listEvents(view),
    messages: listMessages(view),
    // Checks go by who decides (nobody on the bus in verified mode, decision 0049); staleness by who is a person.
    policy: currentPolicy(ctx.repo, view, deciding),
    ...headingFor(ctx, view, deciding),
    humans,
    deciders: deciding,
    spend: spendStatus(ctx.repo, view, deciding, ctx.now),
    steer: pickupPause(ctx.steering),
    config: ctx.config,
    limit: ctx.limit,
    closed: ctx.closed,
    external: ctx.external,
    now: ctx.now,
  };
}

function newAgentId(view: BusView): string {
  // File names too: a presence record the list skipped still owns its id.
  const taken = new Set([...listAgents(view).map((a) => a.id), ...view.list('agents').map((p) => p.replace(/^agents\//, '').replace(/\.json$/, ''))]);
  for (;;) {
    const id = `builder-${randomBytes(2).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
}

/** One more failed start for `opp`: the slot keeps the count, the dashboard gets a warning, and at the cap a human is asked. */
function failedStart(by: Agent, slot: Slot, failures: number, what: string, at: string): Change[] {
  const changes: Change[] = [{ path: slotPath(slot.opp), content: slotJson({ opp: slot.opp, failures }) }];
  const stopped = failures >= MAX_FAILED_STARTS;
  const { path, content } = newEvent(by.id, { theater: 'platform', severity: 'warning', opp: slot.opp, title: `dispatch: ${what} (${failures} of ${MAX_FAILED_STARTS}${stopped ? ', no more launches for it' : ''})` }, at);
  changes.push({ path, content });
  if (stopped) {
    const body = `Dispatch has stopped launching sessions for ${slot.opp}: ${failures} in a row did not claim it. Check the launch command and the item, then run \`lodestar dispatch reset ${slot.opp}\` to let dispatch try again. Claiming the item by hand also clears this.`;
    const m = newMessage(by.id, { to: ['human'], kind: 'blocker', opp: slot.opp, body }, at);
    changes.push({ path: m.path, content: m.content });
  }
  return changes;
}

/** Drop the slots of items that got claimed; turn launches whose start window ran out into failed starts. */
function sweep(ctx: Context): PassResult['freed'] {
  let freed: PassResult['freed'] = [];
  const at = new Date(ctx.now).toISOString();
  transact(ctx.repo, `dispatch: sweep by ${ctx.by.id}`, identityOf(ctx.by), (view) => {
    freed = [];
    const { claims: held, unnamed } = claimsHeld(view, ctx.now);
    // A claim file that names no item may be the claim of any slot's session: no slot is judged.
    if (unnamed.length) return [];
    const humans = humansOf(view);
    const claimed = new Set(held.filter((c) => !isStaleFor(c, humans, ctx.now)).map((c) => c.opp));
    // An unreadable claim says neither that the session claimed the item nor that it failed to: its slot waits.
    const unknown = new Set(held.filter((c) => c.agent === UNREADABLE_HOLDER).map((c) => c.opp));
    const changes: Change[] = [];
    for (const slot of listSlots(view)) {
      if (unknown.has(slot.opp)) continue;
      if (claimed.has(slot.opp)) changes.push({ path: slotPath(slot.opp), delete: true });
      else if (slot.launch && !isStarting(slot, ctx.config, ctx.now)) {
        const failures = slot.failures + 1;
        changes.push(...failedStart(ctx.by, slot, failures, `the session launched for ${slot.opp} did not claim it within ${ctx.config.startMinutes} minutes`, at));
        freed.push({ opp: slot.opp, agent: slot.launch.agent, failures });
      }
    }
    return changes;
  });
  return freed;
}

/** Reserve the slot for the best item that still has room, planning from the bus being written to. */
function reserve(ctx: Context, tried: Set<string>): { next: Next; agentId: string } | null {
  let pick: { next: Next; agentId: string } | null = null;
  const at = new Date(ctx.now).toISOString();
  transact(ctx.repo, `dispatch: reserve a session slot by ${ctx.by.id}`, identityOf(ctx.by), (view) => {
    pick = null;
    const input = inputFrom(ctx, view);
    const next = planDispatch(input).launches.find((l) => !tried.has(l.opp.id));
    if (!next) return [];
    const opp = next.opp.id;
    const agentId = newAgentId(view);
    const before = input.slots.find((s) => s.opp === opp);
    pick = { next, agentId };
    const event = newEvent(ctx.by.id, { theater: 'platform', severity: 'info', opp, kind: LAUNCH_EVENT, title: `dispatch: launching ${agentId} for ${opp}` }, at);
    return [
      { path: slotPath(opp), content: slotJson({ opp, failures: before ? failedStarts(before, ctx.config, ctx.now) : 0, launch: { agent: agentId, by: ctx.by.id, at } }) },
      { path: event.path, content: event.content },
    ];
  });
  return pick;
}

/** The session could not be started: free its slot at once and count the failed start. */
function launchFailed(ctx: Context, opp: string, agentId: string): void {
  const at = new Date(ctx.now).toISOString();
  transact(ctx.repo, `dispatch: launch failed for ${opp}`, identityOf(ctx.by), (view) => {
    const slot = listSlots(view).find((s) => s.opp === opp);
    if (!slot || slot.launch?.agent !== agentId) return [];
    return failedStart(ctx.by, slot, slot.failures + 1, `a session for ${opp} could not be started`, at);
  });
}

function requestFor(ctx: Context, next: Next, agentId: string, manual: string | undefined): LaunchRequest {
  const opp = next.opp.id;
  const prompt = sessionPrompt({ opp, title: next.opp.title, agentId, manual });
  return {
    opp,
    agentId,
    role: 'builder',
    prompt,
    env: {
      LODESTAR_AGENT: agentId,
      LODESTAR_ROLE: 'builder',
      LODESTAR_DISPATCH_OPP: opp,
      LODESTAR_DISPATCH_TO: agentId,
      LODESTAR_DISPATCH_NOTE: '',
      LODESTAR_DISPATCH_BY: ctx.by.id,
      LODESTAR_DISPATCH_PROMPT: prompt,
    },
  };
}

/**
 * Run one pass. With a dry-run launcher nothing is written and nothing counts; otherwise each
 * launch holds a reserved slot and a launch event on the bus before the launcher is called.
 */
export async function dispatchPass(repo: string, by: Agent, launcher: Launcher, opts: PassOptions = {}): Promise<PassResult> {
  const ctx: Context = {
    repo,
    by,
    config: opts.config ?? loadDispatchConfig(repo),
    opps: opts.opps ?? loadMatrix(repo).opportunities,
    closed: opts.closed ?? new Set(),
    external: opts.external,
    limit: opts.limit,
    now: opts.now ?? Date.now(),
    steering: opts.steering ?? (await steeringFor(repo, { token: process.env.GITHUB_TOKEN, seen: githubSlugSources(repo) })),
  };
  const manualFile = join(repo, 'CLAUDE.md');
  const manual = existsSync(manualFile) ? readFileSync(manualFile, 'utf8') : undefined;
  const result: PassResult = { dryRun: launcher.dryRun, plan: planDispatch(inputFrom(ctx, fetchBus(repo))), launched: [], failed: [], freed: [] };
  // Off, or the spend cap pauses pickup: nothing is launched and nothing is written.
  if (result.plan.limit === 0 || result.plan.blocked) return result;

  // Reviewers first: a review lets held work finish, and it is its own opt-in (`max_reviewers`, 0 by default).
  const review = opts.review ?? reviewSettings(repo);
  if (review.maxReviewers > 0) {
    result.reviewers = await reviewerPass({ repo, by, config: ctx.config, settings: review, closed: ctx.closed, now: ctx.now }, fetchBus(repo), launcher);
  }

  if (launcher.dryRun) {
    for (const next of result.plan.launches) {
      const agentId = `builder-${randomBytes(2).toString('hex')}`;
      const { sessionRef } = await launcher.launch(requestFor(ctx, next, agentId, manual));
      result.launched.push({ opp: next.opp.id, agentId, via: next.via, sessionRef });
    }
    return result;
  }

  result.freed = sweep(ctx);
  if (result.freed.length) result.plan = planDispatch(inputFrom(ctx, fetchBus(repo)));
  const tried = new Set<string>();
  // Each reservation takes one unit of room, so the limit also bounds the launches of one pass.
  for (let i = 0; i < result.plan.limit; i++) {
    const pick = reserve(ctx, tried);
    if (!pick) break;
    const opp = pick.next.opp.id;
    tried.add(opp);
    try {
      const { sessionRef } = await launcher.launch(requestFor(ctx, pick.next, pick.agentId, manual));
      result.launched.push({ opp, agentId: pick.agentId, via: pick.next.via, sessionRef });
    } catch (e) {
      // The reason stays on this machine: it may hold paths or names that do not belong on the bus.
      launchFailed(ctx, opp, pick.agentId);
      result.failed.push({ opp, error: (e as Error).message });
    }
  }
  return result;
}

/** A human lets dispatch try an item again after its sessions failed to start. */
export function resetSlot(repo: string, human: Agent, opp: string): boolean {
  if (human.role !== 'human') throw new BusConflict('only a human can reset a dispatch slot');
  return transact(repo, `dispatch: reset ${opp} by ${human.id}`, identityOf(human), (view) => {
    requireHuman(view, human, 'reset a dispatch slot');
    return view.exists(slotPath(opp)) ? [{ path: slotPath(opp), delete: true }] : [];
  }).changed;
}

/** Longest summary line a scheduler writes (docs/dispatch.md, "Running it on a timer"). */
export const PASS_LINE_MAX = 300;

/**
 * One line for a scheduler's log or run summary. It is built from counts and item ids only:
 * the launcher's error text never appears (it may hold paths or names), nor does any bus text.
 */
export function passLine(r: PassResult): string {
  const { plan } = r;
  const idsOf = (xs: { opp: string }[]) => (xs.length ? ` (${xs.map((x) => x.opp).join(', ')})` : '');
  let line: string;
  if (plan.blocked) {
    const why = plan.limit === 0 ? (/^dispatch is off/.test(plan.blocked) ? 'off' : 'limited to 0 sessions') : 'paused by the weekly spend cap';
    line = `dispatch: nothing launched, ${why}`;
  } else {
    const verb = r.dryRun ? 'dry run, would launch' : 'launched';
    line =
      `dispatch: ${verb} ${r.launched.length}${idsOf(r.launched)}, failed ${r.failed.length}${idsOf(r.failed)}, ` +
      `waiting ${plan.waiting.length}, freed ${r.freed.length}${idsOf(r.freed)}, limit ${plan.limit}`;
    // The reviewer step (decision 0067), only when it ran: targets are PR numbers and item ids, nothing else.
    if (r.reviewers) {
      const targets = (xs: { target: string }[]) => (xs.length ? ` (${xs.map((x) => x.target).join(', ')})` : '');
      line += `; reviewers ${r.dryRun ? 'would issue' : 'issued'} ${r.reviewers.launched.length}${targets(r.reviewers.launched)}, failed ${r.reviewers.failed.length}${targets(r.reviewers.failed)}`;
    }
  }
  return oneLine(line, PASS_LINE_MAX);
}

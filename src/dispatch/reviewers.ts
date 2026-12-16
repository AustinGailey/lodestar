/**
 * The reviewer step of a dispatch pass (docs/dispatch.md, decision 0067): for each open review
 * request or plan request with no live issuance, mint a fresh reviewer identity, record on the bus
 * who issued it and for what, then start a reviewer session through the same `Launcher`.
 *
 * It runs only when a human opted in three times: `dispatch.max_agents` above 0, a launch command
 * on this machine, and `dispatch.max_reviewers` above 0; and only for a dispatcher a human listed
 * in `dispatch.issuers`. Reviewers have their own cap because the builder limit counts live
 * claims, and an author's claim stays live while it waits for review: one shared limit would
 * leave no room for the reviewer the author is waiting for. The daily ceiling is shared.
 *
 * A **live issuance** is a record for the target's current request whose reviewer has answered
 * (a review of the PR, a decision on the plan) or is still inside the start window. A target with
 * a live issuance gets no second reviewer. A reviewer that neither answers in the window nor
 * could be started is a failed start; after 2 for one request dispatch stops and asks the human.
 */
import { randomBytes } from 'node:crypto';
import { transact, type BusView, type Change } from '../bus/bus.ts';
import { identityOf, listAgents, type Agent } from '../bus/agents.ts';
import { isStaleFor, listClaims } from '../bus/claims.ts';
import { listEvents, newEvent, type OpsEvent } from '../bus/events.ts';
import { listMessages, newMessage, type Message } from '../bus/messages.ts';
import { currentPolicy } from '../autonomy/policy.ts';
import { decidingHumans, verifiedAtMain } from '../autonomy/verified.ts';
import type { ReviewSettings } from '../review/config.ts';
import { issueIndex, issuedFor, newIssuance, planTarget, prTarget, recordsFor, targetKey, targetLabel, type Issuance, type Target } from '../review/issue.ts';
import { listReviews, readRequest, type Review } from '../review/review.ts';
import { OPP_ID } from '../matrix/schema.ts';
import { humansOf } from '../warroom/settings.ts';
import type { DispatchConfig } from './config.ts';
import type { Launcher, LaunchRequest } from './launcher.ts';
import { LAUNCH_EVENT, MAX_FAILED_STARTS, launchesInLastDay } from './plan.ts';

/** `kind` of the event written when a reviewer session could not be started; `detail` is its id. */
export const REVIEWER_FAILED_EVENT = 'dispatch-reviewer-failed';

export interface ReviewerContext {
  repo: string;
  by: Agent;
  config: DispatchConfig;
  settings: ReviewSettings;
  /** Items done or rejected on `main`. */
  closed: Set<string>;
  now: number;
}

export interface ReviewerPlan {
  /** Reviewer sessions still inside their start window, across every target. */
  starting: number;
  room: number;
  launches: Target[];
  waiting: { target: string; reason: string }[];
  /** Targets whose reviewers failed to start twice: no more launches, a human is asked. */
  stopped: Target[];
  /** Why no reviewer can be issued at all, when that is so. */
  blocked?: string;
}

/** How many start windows a reviewer that registered on the bus has to answer (2 hours at the default 30 minutes). */
export const REVIEW_WINDOWS = 4;

export interface ReviewerResult {
  plan: ReviewerPlan;
  launched: { target: string; agentId: string; sessionRef: string }[];
  failed: { target: string; error: string }[];
}

/** Requests a reviewer could be started for: open review requests and unanswered plans of live claims. */
export function openTargets(view: BusView, messages: Message[], ctx: ReviewerContext, planAuto: boolean): Target[] {
  const out: Target[] = [];
  // Only this repo's own items (`OPP-NNNN`). A project-qualified reference (`project/OPP-NNNN`, decision 0021)
  // names an item in another project: it is a dependency, never a claim or a review target here.
  // A claim a human holds is never stale (decision 0043), so their review request stays open too.
  const humans = humansOf(view);
  const claims = listClaims(view).filter((c) => OPP_ID.test(c.opp) && !isStaleFor(c, humans, ctx.now) && !ctx.closed.has(c.opp));
  const holder = new Map(claims.map((c) => [c.opp, c.agent]));
  for (const path of view.list('reviews').filter((p) => p.endsWith('/request.json'))) {
    const pr = Number(/pr-(\d+)\/request\.json$/.exec(path)?.[1]);
    let request;
    try {
      request = readRequest(view, pr);
    } catch {
      continue; // an unreadable request starts nothing
    }
    // A merged PR's claim was released: only a request whose author still holds the item is open.
    // (A request by someone other than the claim holder gets no reviewer: under `issued` it waits for a human.)
    if (!request || request.pr !== pr || !request.opp || holder.get(request.opp) !== request.author) continue;
    out.push(prTarget(view, request));
  }
  // Plans get an agent reviewer only where the plan check is `auto`; elsewhere a human or the hold window decides.
  if (planAuto) {
    for (const c of claims) {
      const t = planTarget(view, messages, c.opp, c.agent);
      if (t) out.push(t);
    }
  }
  return out.sort((a, b) => a.request.localeCompare(b.request) || targetKey(a).localeCompare(targetKey(b)));
}

interface Seen {
  messages: Message[];
  events: OpsEvent[];
  humans: Set<string>;
  reviewers: Set<string>;
}

/**
 * The humans whose answer settles a request, as the gate and the plan check count them: verified
 * mode is read from main, and when main can't be read nobody on the bus counts (a reviewer is issued
 * rather than a request left unanswered).
 */
function answeringHumans(repo: string, view: BusView): Set<string> {
  try {
    return decidingHumans(repo, view, verifiedAtMain(repo));
  } catch {
    return new Set();
  }
}

/** Has someone whose word counts already answered this request? */
function answered(view: BusView, t: Target, counted: (id: string) => boolean, seen: Seen): boolean {
  const counts = (id: string) => !t.authors.includes(id) && (seen.humans.has(id) || counted(id));
  if (t.kind === 'pr') return listReviews(view, t.pr).some((r: Review) => r.at > t.request && counts(r.reviewer));
  const ask = seen.messages.find((m) => m.id === t.request);
  return !!ask && seen.messages.some((m) => m.kind === 'decision' && m.at > ask.at && (m.replyTo === ask.id || m.opp === t.opp) && counts(m.from));
}

/** What the reviewer step may launch, from the bus as it stands. Pure apart from reading `view`. */
export function planReviewers(view: BusView, ctx: ReviewerContext): ReviewerPlan {
  const { settings, config, now } = ctx;
  const plan: ReviewerPlan = { starting: 0, room: 0, launches: [], waiting: [], stopped: [] };
  if (!settings.issuers.includes(ctx.by.id)) {
    plan.blocked = `${ctx.by.id} is not listed in dispatch.issuers (on this checkout and on main): it issues no reviewers`;
    return plan;
  }
  const messages = listMessages(view);
  const events = listEvents(view);
  const humans = humansOf(view);
  // Whose answer settles a request: in verified mode no bus identity speaks for the human (decision
  // 0049), so a bus "human" answer leaves the request open, as the checks leave it.
  const seen: Seen = { messages, events, humans: answeringHumans(ctx.repo, view), reviewers: new Set(listAgents(view).filter((a) => a.role === 'reviewer').map((a) => a.id)) };
  const index = issueIndex(view, messages);
  const failedIds = new Set(events.filter((e) => e.kind === REVIEWER_FAILED_EVENT && e.detail).map((e) => e.detail!));
  // A reviewer that registered is at work, not failing to start: it has `REVIEW_WINDOWS` start
  // windows to answer before the request is tried again (a review runs the whole check first).
  const registered = new Set(listAgents(view).map((a) => a.id));
  const starting = (i: Issuance) => !failedIds.has(i.reviewer) && now - Date.parse(i.at) < config.startMinutes * 60_000 * (registered.has(i.reviewer) ? REVIEW_WINDOWS : 1);
  const targets = openTargets(view, messages, ctx, currentPolicy(ctx.repo, view, humans).checks.plan === 'auto');

  const launchedToday = launchesInLastDay(events, now);
  const open: { t: Target; records: Issuance[] }[] = [];
  for (const t of targets) {
    const records = recordsFor(view, t);
    const valid = new Set(issuedFor(view, t, settings, index).valid.map((i) => i.reviewer));
    // Under `any` a review from any reviewer settles the request, as the gate has it; under `issued` only an issued one.
    const counted = settings.mode === 'issued' ? (id: string) => valid.has(id) : t.kind === 'pr' ? () => true : (id: string) => seen.reviewers.has(id);
    if (answered(view, t, counted, seen)) continue;
    open.push({ t, records });
  }
  // Every reviewer still starting on an open request holds a place under the cap.
  plan.starting = open.flatMap((o) => o.records).filter(starting).length;
  plan.room = Math.max(0, Math.min(settings.maxReviewers - plan.starting, config.maxPerDay - launchedToday));
  for (const { t, records } of open) {
    const wait = (reason: string) => void plan.waiting.push({ target: targetKey(t), reason });
    const live = records.find(starting);
    const failures = records.filter((r) => !starting(r)).length;
    if (t.authors.includes(ctx.by.id)) wait(`${ctx.by.id} is an author of ${targetLabel(t)} and cannot issue its reviewer`);
    else if (live) wait(`a reviewer (${live.reviewer}) is already ${registered.has(live.reviewer) ? 'working' : 'starting'} on it`);
    else if (failures >= MAX_FAILED_STARTS) {
      plan.stopped.push(t);
      wait(`${MAX_FAILED_STARTS} reviewers did not answer: a human looks at it, or the author asks again`);
    } else if (plan.launches.length < plan.room) plan.launches.push(t);
    else if (launchedToday >= config.maxPerDay) wait(`the daily ceiling is reached (${launchedToday} of ${config.maxPerDay} launches in the last 24h)`);
    else wait(`the reviewer limit is reached (dispatch.max_reviewers: ${settings.maxReviewers})`);
  }
  return plan;
}

function newReviewerId(view: BusView, messages: Message[]): string {
  const index = issueIndex(view, messages);
  for (;;) {
    const id = `reviewer-${randomBytes(2).toString('hex')}`;
    if (!index.firstSeen.has(id) && !index.records.has(id)) return id;
  }
}

/**
 * What a launched reviewer is told first. Ids and public repo text only (docs/privacy.md): the
 * PR number, the item id and the request id, never a title or a message body.
 */
export function reviewerPrompt(t: Target, agentId: string): string {
  const job =
    t.kind === 'pr'
      ? [
          `3. Review PR #${t.pr}${t.opp ? ` (${t.opp})` : ''} with the \`lodestar-review\` skill and record your verdict with \`npx lodestar review submit\`.`,
        ]
      : [
          `3. Read the plan: \`npx lodestar thread ${t.opp}\`. The plan is the decision-request ${t.request}.`,
          `4. Answer it: \`npx lodestar post --to ${t.authors[0]},human --kind decision --opp ${t.opp} --reply-to ${t.request} -\`. Start the body with "Approved" to pass it, or say what must change.`,
        ];
  return [
    `You are ${agentId}, a reviewer agent on this repository, started by \`lodestar dispatch\` for one review: ${targetLabel(t)}.`,
    '',
    'Before any other work, in this order:',
    '1. `npm ci`',
    `2. \`npx lodestar hello --role reviewer --id ${agentId}\` (registers you on the bus)`,
    ...job,
    '',
    'You were issued for this one request. Review nothing else, claim nothing, and stop when your verdict is recorded.',
    'You did not write this work and you were not chosen by its author. Judge it against its acceptance criteria and the rules in CLAUDE.md; approve only what you checked.',
  ].join('\n');
}

function requestFor(ctx: ReviewerContext, t: Target, agentId: string): LaunchRequest {
  const prompt = reviewerPrompt(t, agentId);
  const opp = t.opp ?? '';
  return {
    opp,
    agentId,
    role: 'reviewer',
    prompt,
    env: {
      LODESTAR_AGENT: agentId,
      LODESTAR_ROLE: 'reviewer',
      LODESTAR_DISPATCH_OPP: opp,
      LODESTAR_DISPATCH_REVIEW: targetKey(t),
      LODESTAR_DISPATCH_TO: agentId,
      LODESTAR_DISPATCH_NOTE: '',
      LODESTAR_DISPATCH_BY: ctx.by.id,
      LODESTAR_DISPATCH_PROMPT: prompt,
    },
  };
}

const blockerMark = (t: Target) => `[${targetKey(t)} request ${t.request}]`;

/** Issue one reviewer: the record and the launch event go to the bus in one commit, before anything starts. */
function issue(ctx: ReviewerContext, tried: Set<string>): { t: Target; agentId: string } | null {
  let pick: { t: Target; agentId: string } | null = null;
  const at = new Date(ctx.now).toISOString();
  transact(ctx.repo, `dispatch: issue a reviewer by ${ctx.by.id}`, identityOf(ctx.by), (view) => {
    pick = null;
    const plan = planReviewers(view, ctx);
    const changes: Change[] = [];
    const messages = listMessages(view);
    // Two failed starts for one request: tell the human once, with the ways out.
    for (const t of plan.stopped) {
      if (messages.some((m) => m.kind === 'blocker' && m.body.includes(blockerMark(t)))) continue;
      const body = `Dispatch has stopped issuing reviewers for ${targetLabel(t)}: ${MAX_FAILED_STARTS} did not answer or could not be started. Check the launch command, then review it yourself (a human review or decision always counts) or have the author ask again. ${blockerMark(t)}`;
      const m = newMessage(ctx.by.id, { to: ['human'], kind: 'blocker', ...(t.opp ? { opp: t.opp } : {}), body }, at);
      changes.push({ path: m.path, content: m.content });
    }
    const t = plan.launches.find((x) => !tried.has(targetKey(x)));
    if (t) {
      const agentId = newReviewerId(view, messages);
      pick = { t, agentId };
      const record = newIssuance(t, agentId, ctx.by.id, at);
      const event = newEvent(ctx.by.id, { theater: 'platform', severity: 'info', ...(t.opp ? { opp: t.opp } : {}), kind: LAUNCH_EVENT, title: `dispatch: issuing ${agentId} to review ${targetLabel(t)}` }, at);
      changes.push({ path: record.path, content: record.content }, { path: event.path, content: event.content });
    }
    return changes;
  });
  return pick;
}

/** The session could not be started: its record stays (write-once) and an event marks it a failed start. */
function launchFailed(ctx: ReviewerContext, t: Target, agentId: string): void {
  const at = new Date(ctx.now).toISOString();
  const event = newEvent(ctx.by.id, { theater: 'platform', severity: 'warning', ...(t.opp ? { opp: t.opp } : {}), kind: REVIEWER_FAILED_EVENT, detail: agentId, title: `dispatch: a reviewer session for ${targetLabel(t)} could not be started` }, at);
  transact(ctx.repo, `dispatch: reviewer launch failed for ${targetKey(t)}`, identityOf(ctx.by), () => [{ path: event.path, content: event.content }]);
}

/**
 * Run the reviewer step. With a dry-run launcher nothing is written; otherwise every launch has
 * its issuance record and launch event on the bus before the launcher is called.
 */
export async function reviewerPass(ctx: ReviewerContext, view: BusView, launcher: Launcher): Promise<ReviewerResult> {
  const result: ReviewerResult = { plan: planReviewers(view, ctx), launched: [], failed: [] };
  if (result.plan.blocked) return result;
  if (launcher.dryRun) {
    for (const t of result.plan.launches) {
      const agentId = `reviewer-${randomBytes(2).toString('hex')}`;
      const { sessionRef } = await launcher.launch(requestFor(ctx, t, agentId));
      result.launched.push({ target: targetKey(t), agentId, sessionRef });
    }
    return result;
  }
  const tried = new Set<string>();
  // One extra turn so a pass with nothing left to launch still sends the human a pending blocker.
  for (let i = 0; i <= ctx.settings.maxReviewers; i++) {
    const pick = issue(ctx, tried);
    if (!pick) break;
    const key = targetKey(pick.t);
    tried.add(key);
    try {
      const { sessionRef } = await launcher.launch(requestFor(ctx, pick.t, pick.agentId));
      result.launched.push({ target: key, agentId: pick.agentId, sessionRef });
    } catch (e) {
      // The reason stays on this machine: it may hold paths or names that do not belong on the bus.
      launchFailed(ctx, pick.t, pick.agentId);
      result.failed.push({ target: key, error: (e as Error).message });
    }
  }
  return result;
}

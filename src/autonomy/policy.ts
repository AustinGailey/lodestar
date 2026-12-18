/**
 * Automation levels: how much of a project runs without a human (docs/autonomy.md).
 *
 * Every piece of work passes six checks. For each one the policy says who passes it:
 *  - `human`: a human identity must act (approve, merge, ship, publish);
 *  - `hold`:  an agent may act once a hold window has passed with no human objection;
 *  - `auto`:  an agent may act as soon as the evidence is there (a review, green journeys).
 *
 * A level is a preset for all six checks. The repo's `lodestar.yaml` sets the default; a human
 * can change it at any time with `lodestar autonomy set`, which records an override on the bus.
 * The newest override from a human identity wins. Human-led items stay human at every level.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import YAML from 'yaml';
import { z } from 'zod';
import { BusConflict, transact, type BusView } from '../bus/bus.ts';
import { identityOf, requireHuman, RoleUnknown, type Agent } from '../bus/agents.ts';
import { stampOf } from '../bus/events.ts';
import type { Message } from '../bus/messages.ts';
import { issueList, yamlErrorText } from '../untrusted.ts';

export const CHECKS = ['work', 'select', 'plan', 'merge', 'release', 'publish'] as const;
export type Check = (typeof CHECKS)[number];
export const MODES = ['human', 'hold', 'auto'] as const;
export type Mode = (typeof MODES)[number];
export const LEVELS = ['manual', 'assisted', 'guided', 'autopilot', 'full'] as const;
export type Level = (typeof LEVELS)[number];

export const CHECK_INFO: Record<Check, string> = {
  work: 'picking up work: agents claim the next item themselves, or a human assigns it',
  select: 'choosing which scored items agents may pick: a human selects them, or the heading does',
  plan: 'plan approval for agent+review items',
  merge: 'merging a PR once another agent approved its head (the review gate always applies)',
  release: 'releasing to users through the release gate',
  publish: 'anything public: posts, announcements, client-facing messages',
};

/** The dial. Each step hands one more check to agents. */
export const PRESETS: Record<Level, Record<Check, Mode>> = {
  manual: { work: 'human', select: 'human', plan: 'human', merge: 'human', release: 'human', publish: 'human' },
  assisted: { work: 'auto', select: 'human', plan: 'human', merge: 'human', release: 'human', publish: 'human' },
  guided: { work: 'auto', select: 'human', plan: 'human', merge: 'auto', release: 'human', publish: 'human' },
  autopilot: { work: 'auto', select: 'auto', plan: 'auto', merge: 'auto', release: 'auto', publish: 'hold' },
  full: { work: 'auto', select: 'auto', plan: 'auto', merge: 'auto', release: 'auto', publish: 'auto' },
};

export const LEVEL_INFO: Record<Level, string> = {
  manual: 'a human assigns every item and passes every check',
  assisted: 'agents pick their own work; a human approves plans, merges, releases and posts',
  guided: 'agents pick work and merge reviewed PRs; a human approves plans, releases and posts (the default)',
  autopilot: 'agents run every check and the heading selects their work; posts wait out a hold window a human can use to stop them',
  full: 'agents run every check and the heading selects their work, posts included',
};

/** Checks where a hold window means something. Work, select and release are either human or auto. */
export const HOLDABLE_CHECKS = ['plan', 'merge', 'publish'] as const;
export type HoldableCheck = (typeof HOLDABLE_CHECKS)[number];
const HOLDABLE: ReadonlySet<Check> = new Set(HOLDABLE_CHECKS);
export const DEFAULT_LEVEL: Level = 'guided';
export const DEFAULT_HOLD_HOURS = 4;

export interface Policy {
  level: Level;
  checks: Record<Check, Mode>;
  /** Hours each holdable check waits for a human objection before an agent may act. */
  hold: Record<HoldableCheck, number>;
  /** Where the policy came from: the built-in default, lodestar.yaml, or a bus override. */
  source: 'default' | 'file' | 'bus' | 'main';
  setBy?: string;
  setAt?: string;
}

const Hours = z.number().positive().max(24 * 14);

export const Settings = z
  .object({
    level: z.enum(LEVELS),
    checks: z.partialRecord(z.enum(CHECKS), z.enum(MODES)).optional(),
    /** One window for every holdable check, or a window per check (unset checks use the default). */
    hold_hours: z.union([Hours, z.partialRecord(z.enum(HOLDABLE_CHECKS), Hours)]).optional(),
  })
  .strict();
export type Settings = z.infer<typeof Settings>;

export function validateSettings(s: Settings): string | null {
  for (const [check, mode] of Object.entries(s.checks ?? {})) {
    if (mode === 'hold' && !HOLDABLE.has(check as Check)) return `${check} can't be on hold; use human or auto`;
  }
  return null;
}

export function resolve(s: Settings, source: Policy['source'], extra: Pick<Policy, 'setBy' | 'setAt'> = {}): Policy {
  return {
    level: s.level,
    checks: { ...PRESETS[s.level], ...(s.checks ?? {}) },
    hold: holdWindows(s.hold_hours),
    source,
    ...extra,
  };
}

function holdWindows(h: Settings['hold_hours']): Record<HoldableCheck, number> {
  const base = typeof h === 'number' ? h : DEFAULT_HOLD_HOURS;
  const per = typeof h === 'object' ? h : {};
  return Object.fromEntries(HOLDABLE_CHECKS.map((c) => [c, per[c] ?? base])) as Record<HoldableCheck, number>;
}

/** Shared hold-window verdict: ok once `windowHours` have passed since `since`. */
export function holdVerdict(since: string, windowHours: number, now: number): Verdict {
  const waited = hours(since, now);
  if (waited >= windowHours) return { ok: true, reason: `no human objection within the ${windowHours}h hold window` };
  return { ok: false, reason: `on hold for a human: ${(windowHours - waited).toFixed(1)}h left in the ${windowHours}h window` };
}

export const CONFIG_FILE = 'lodestar.yaml';

/** The repo default from lodestar.yaml (`autonomy:` key), or null if there isn't one. */
export function fileSettings(repo: string): Settings | null {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return null;
  let doc: { autonomy?: unknown } | null;
  try {
    doc = YAML.parse(readFileSync(file, 'utf8')) as { autonomy?: unknown } | null;
  } catch (e) {
    // The parser's own message runs over several lines and quotes the file.
    throw new Error(`${CONFIG_FILE}: invalid YAML: ${yamlErrorText(e)}`);
  }
  if (!doc?.autonomy) return null;
  return parseAutonomy(doc.autonomy);
}

/** The `autonomy:` key, validated. Throws, saying why (`where` names the file), when it is invalid. */
export function parseAutonomy(raw: unknown, where: string = CONFIG_FILE): Settings {
  const parsed = Settings.safeParse(raw);
  if (!parsed.success) throw new Error(`${where}: autonomy is invalid: ${issueList(parsed.error.issues)}`);
  const problem = validateSettings(parsed.data);
  if (problem) throw new Error(`${where}: ${problem}`);
  return parsed.data;
}

export interface Override extends Settings {
  by: string;
  at: string;
}

const overrideDir = 'autonomy';

/** Overrides on the bus written by a human identity, oldest first. Anything else is ignored. */
export function listOverrides(view: BusView, humans: Set<string>): Override[] {
  const out: Override[] = [];
  for (const path of view.list(overrideDir)) {
    try {
      const raw = view.readJson<Override>(path);
      if (!raw || typeof raw.by !== 'string' || typeof raw.at !== 'string' || !humans.has(raw.by)) continue;
      const { by, at, ...rest } = raw;
      const s = Settings.safeParse(rest);
      if (s.success && !validateSettings(s.data)) out.push({ ...s.data, by, at });
    } catch (e) {
      // An author whose role cannot be read may be a human: the level is not answered (decision 0048).
      if (e instanceof RoleUnknown) throw e;
      // a malformed record never changes the policy
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** Effective policy: newest human override on the bus, else lodestar.yaml, else guided. */
export function currentPolicy(repo: string, view: BusView | null, humans: Set<string>): Policy {
  const latest = view ? listOverrides(view, humans).at(-1) : undefined;
  if (latest) {
    const { by, at, ...s } = latest;
    return resolve(s, 'bus', { setBy: by, setAt: at });
  }
  const file = fileSettings(repo);
  return file ? resolve(file, 'file') : resolve({ level: DEFAULT_LEVEL }, 'default');
}

/** Record a new level on the bus. Only a human identity may turn the dial. */
export function setLevel(repo: string, agent: Agent, s: Settings): Override {
  if (agent.role !== 'human') throw new BusConflict('only a human can change the automation level');
  const parsed = Settings.parse(s);
  const problem = validateSettings(parsed);
  if (problem) throw new BusConflict(problem);
  const at = new Date().toISOString();
  const record: Override = { ...parsed, by: agent.id, at };
  const path = `${overrideDir}/${stampOf(at)}-${agent.id}-${randomBytes(2).toString('hex')}.json`;
  transact(repo, `autonomy: ${parsed.level} by ${agent.id}`, identityOf(agent), (view) => {
    requireHuman(view, agent, 'change the automation level');
    return [{ path, content: JSON.stringify(record, null, 2) + '\n' }];
  });
  return record;
}

export interface Verdict {
  ok: boolean;
  reason: string;
}

const hours = (from: string, now: number) => (now - Date.parse(from)) / 3600_000;

/**
 * May an agent pick up work itself? Under `work: human` agents wait for a human to assign it:
 * an Observatory assignment hands over the claim directly, and a dispatch posts an `order`. So a
 * claim is allowed when a human sent an order for `opp` to this agent, its role, or `all`.
 */
export function workVerdict(policy: Policy, agent: Agent, opts: { opp?: string; messages?: Message[]; humans?: Set<string> } = {}): Verdict {
  if (agent.role === 'human' || policy.checks.work === 'auto') return { ok: true, reason: 'agents pick their own work' };
  const { opp, messages = [], humans = new Set<string>() } = opts;
  const order = opp
    ? messages.find((m) => m.kind === 'order' && humans.has(m.from) && (m.opp === opp || m.to.includes(opp)) && m.to.some((t) => t === agent.id || t === agent.role || t === 'all'))
    : undefined;
  if (order) return { ok: true, reason: `${order.from} ordered this work` };
  return { ok: false, reason: `automation level ${policy.level}: a human assigns work here. Wait for an order, or ask the human.` };
}

/**
 * An approving decision: "Approved" as the whole answer, or followed by a space, `.`, `,`, `:` or
 * `!`. "Approved? not yet" and "Approvedish" are a no. Verified mode's GitHub lines use it too.
 */
export const APPROVE = /^\s*approved(?:$|[\s.,:!])/i;

/**
 * Plan approval for `opp`, from the thread's messages. The newest decision-request by `requester`
 * is the plan. A human's newest `decision` always settles it: it approves only if its body starts
 * with "Approved"; anything else ("Not yet", "No", "Hold off") is a no. Otherwise:
 *  - human: wait for that human decision;
 *  - auto:  an approving `decision` from a reviewer (`approvers`) other than the requester passes it;
 *  - hold:  it passes on its own once its hold window (`hold.plan`) goes by with no human decision.
 */
/**
 * The id prefix of a plan "no" that stands for a deleted comment (verified mode, decision 0068).
 * Its body is the refusal to show, since "revise the plan" would answer a no nobody can read.
 */
export const DELETED_DECISION_ID = 'github-deleted-';

export function planVerdict(
  policy: Policy,
  messages: Message[],
  opp: string,
  requester: string,
  humans: Set<string>,
  now = Date.now(),
  approvers: Set<string> = new Set(),
): Verdict {
  const mine = messages.filter((m) => m.opp === opp && m.kind === 'decision-request' && m.from === requester).sort((a, b) => a.at.localeCompare(b.at));
  const ask = mine.at(-1);
  if (!ask) return { ok: false, reason: `no plan yet: post one with \`lodestar post --kind decision-request --opp ${opp} --to ${policy.checks.plan === 'human' ? 'human' : 'reviewer'} -\`` };
  const decisions = messages.filter((m) => m.kind === 'decision' && m.from !== requester && m.at > ask.at && (m.replyTo === ask.id || m.opp === opp));
  const human = decisions.filter((m) => humans.has(m.from)).at(-1);
  if (human) {
    if (APPROVE.test(human.body)) return { ok: true, reason: `approved by ${human.from}` };
    if (human.id.startsWith(DELETED_DECISION_ID)) return { ok: false, reason: human.body };
    return { ok: false, reason: `${human.from} did not approve: revise the plan and ask again` };
  }
  const mode = policy.checks.plan;
  if (mode === 'auto') {
    const agentOk = decisions.filter((m) => !humans.has(m.from) && approvers.has(m.from)).at(-1);
    if (agentOk && APPROVE.test(agentOk.body)) return { ok: true, reason: `approved by ${agentOk.from} (plan check is auto)` };
    if (agentOk) return { ok: false, reason: `${agentOk.from} did not approve: revise the plan and ask again` };
    return { ok: false, reason: 'waiting for another agent (a reviewer) to approve the plan' };
  }
  if (mode === 'hold') return holdVerdict(ask.at, policy.hold.plan, now);
  return { ok: false, reason: 'waiting for a human decision' };
}

export interface MergeEvidence {
  /** The review gate's state for the PR's current head. */
  gate: 'success' | 'pending' | 'failure';
  /** When the approving review of the current head was recorded (latest approval). */
  approvedAt?: string;
  /** A human identity approved the current head on the bus. */
  humanApproved: boolean;
  /** A human identity asked for changes on the current head. */
  humanObjected: boolean;
}

/** Merge on top of the review gate, which always applies. */
export function mergeVerdict(policy: Policy, e: MergeEvidence, now = Date.now()): Verdict {
  if (e.gate !== 'success') return { ok: false, reason: 'the review gate has not passed for the current head' };
  if (e.humanObjected) return { ok: false, reason: 'a human asked for changes on this head' };
  const mode = policy.checks.merge;
  if (mode === 'auto') return { ok: true, reason: 'review gate passed (merge check is auto)' };
  if (e.humanApproved) return { ok: true, reason: 'review gate passed and a human approved' };
  if (mode === 'hold' && e.approvedAt) return holdVerdict(e.approvedAt, policy.hold.merge, now);
  return { ok: false, reason: 'waiting for a human to approve the merge (`lodestar review submit` as a human)' };
}

/** May `agent` release? The release gate's journeys still decide whether the release is safe. */
export function releaseVerdict(policy: Policy, agent: Agent): Verdict {
  if (agent.role === 'human') return { ok: true, reason: 'a human is releasing' };
  if (policy.checks.release === 'auto') return { ok: true, reason: 'release check is auto; the release gate still runs the journeys' };
  return { ok: false, reason: `automation level ${policy.level}: a human ships releases here` };
}

/**
 * May `agent` approve a queued post? Humans always may. Under auto, any identity other than its
 * author may; under hold, the same, but only after the post has waited out the window.
 */
export function publishVerdict(policy: Policy, agent: Agent, post: { author: string; queuedAt: string; state?: string }, now = Date.now()): Verdict {
  if (post.state !== undefined && post.state !== 'queued') return { ok: false, reason: `the post is already ${post.state}` };
  if (agent.role === 'human') return { ok: true, reason: 'a human is deciding' };
  if (agent.id === post.author) return { ok: false, reason: 'an agent never approves its own post' };
  const mode = policy.checks.publish;
  if (mode === 'auto') return { ok: true, reason: 'publish check is auto' };
  if (mode === 'hold') return holdVerdict(post.queuedAt, policy.hold.publish, now);
  return { ok: false, reason: 'only a human can pass a post through the publish gate here' };
}

/**
 * May agents pick scored items that no human selected? Under `select: human` only `selected`
 * items are offered. Under `select: auto` the heading selects: see src/matrix/heading.ts.
 */
export function selectVerdict(policy: Policy): Verdict {
  if (policy.checks.select === 'auto') return { ok: true, reason: 'the heading selects work: scored items that fit it are pickable' };
  return { ok: false, reason: `automation level ${policy.level}: a human selects work here (status: selected)` };
}

export function describe(policy: Policy): string {
  const origin = policy.source === 'bus' ? `set by ${policy.setBy} at ${policy.setAt}` : policy.source === 'file' ? `from ${CONFIG_FILE}` : policy.source === 'main' ? `from ${CONFIG_FILE} on main` : 'built-in default';
  const rows = CHECKS.map((c) => `  ${c.padEnd(8)} ${policy.checks[c].padEnd(6)} ${CHECK_INFO[c]}`);
  const windows = HOLDABLE_CHECKS.map((c) => `${c} ${policy.hold[c]}h${policy.checks[c] === 'hold' ? '' : ' (not on hold)'}`).join(', ');
  return `automation level: ${policy.level} (${origin})\n  ${LEVEL_INFO[policy.level]}\n${rows.join('\n')}\n  hold windows: ${windows}`;
}

/**
 * Steering by reply (decision 0050, docs/autonomy.md "Steering by reply"): in verified mode, a
 * listed login steers from the decisions issue with one-line comments.
 *
 *   post <ID>: hold                 stops a queued post (any text but "Approved" holds it)
 *   post <ID>: Approved             passes a queued post's hold window or publish check
 *   pickup: pause | pickup: resume  pauses agent pickup in this project, or ends that pause
 *   heading: pillar=a,b type=x ...  sets the heading; `heading: clear` goes back to lodestar.yaml
 *   plan OPP-XXXX: Approved | stop  the plan check, unchanged from decision 0049
 *
 * The checks read GitHub themselves, here, every time they decide: nothing that allows, pauses,
 * selects or publishes reads the bus records `lodestar steer pull` writes (`steer/`), which only
 * remember which comments were answered. A line counts only from a listed login. A line that
 * widens what agents may do (an approval, a resume, a heading) counts only from an unedited comment
 * while evidence is `ok`; a hold or a pause counts from an edited comment and under shared
 * credentials too (decision 0049's edit rule). The newest counted line wins.
 *
 * Fail closed: with verified mode and a decisions issue, a GitHub that can't be read pauses pickup,
 * keeps every hold window shut, and leaves the heading unknown (it selects nothing) rather than
 * falling back to a wider heading.
 */
import { holdHoursFor, type PublishConfig } from '../publish/config.ts';
import { approveVerdict } from '../publish/rules.ts';
import type { CurrentHeading, Heading } from '../matrix/heading.ts';
import type { Agent } from '../bus/agents.ts';
import type { QueuedPost } from '../bus/posts.ts';
import type { Policy, Verdict } from './policy.ts';
import { commandLines, headingLine, oneLineText, POST_ID, REFUSALS, routeName, widens, type CommandLine, type Refusal, type Route } from './routes.ts';
import { issueComments, openEvidence, verifiedAtMain, verifiedConfig, VERIFIED_NOTE, type Comment, type Fetcher, type VerifiedConfig } from './verified.ts';

const CONFIG = 'lodestar.yaml';

/** Is steering by reply switched on, from lodestar.yaml on main (`verifiedAtMain`)? */
export type SteerSetup =
  /** Verified mode is off: nothing here runs and GitHub is never called. */
  | { state: 'off' }
  /** Verified mode is on but there is no decisions issue: steering is inert, and everything behaves as before. */
  | { state: 'inert'; reason: string }
  | { state: 'on'; cfg: VerifiedConfig; issue: number }
  /** lodestar.yaml on main can't be read while this checkout has verified mode on: fail closed. */
  | { state: 'unknown'; reason: string };

export const INERT_REASON = `steering by reply is off: verified mode is on but humans.decisions_issue is not set in ${CONFIG}, so there is no issue to reply on`;

/**
 * Steering's setup. Whether verified mode is on comes from main, so a branch can't switch it off
 * for itself. When main has never been fetched, a checkout with verified mode on fails closed, and
 * one with it off stays off (the other checks still read the checkout there, OPP-0120).
 */
export function steerSetup(repo: string, atMain: (repo: string) => VerifiedConfig | null = verifiedAtMain): SteerSetup {
  let cfg: VerifiedConfig | null;
  try {
    cfg = atMain(repo);
  } catch (e) {
    let local: VerifiedConfig | null = null;
    try {
      local = verifiedConfig(repo);
    } catch {
      // an unreadable checkout config is reported by the check that reads it
    }
    return local ? { state: 'unknown', reason: oneLineText((e as Error).message, 300) } : { state: 'off' };
  }
  if (!cfg) return { state: 'off' };
  if (!cfg.decisionsIssue) return { state: 'inert', reason: INERT_REASON };
  return { state: 'on', cfg, issue: cfg.decisionsIssue };
}

/** What was read from the decisions issue. `missing` covers no token, no repo, and a failed read. */
export interface SteerRead {
  issue: number;
  state: 'ok' | 'shared' | 'missing';
  reason?: string;
  slug?: string;
  logins: Set<string>;
  comments: Comment[];
}

export interface Steering {
  setup: SteerSetup;
  /** Set only when the setup is `on` or `unknown`. */
  read?: SteerRead;
}

export interface SteerEnv {
  token?: string;
  slug?: string | null;
  fetcher?: (token: string) => Fetcher;
}

/** Read the decisions issue once, for every check this command decides. Makes no call unless steering is on. */
export async function readSteering(setup: SteerSetup, env: SteerEnv): Promise<Steering> {
  if (setup.state === 'off' || setup.state === 'inert') return { setup };
  if (setup.state === 'unknown') {
    return { setup, read: { issue: 0, state: 'missing', reason: `whether verified mode is on is unknown (${setup.reason})`, logins: new Set(), comments: [] } };
  }
  const access = await openEvidence(setup.cfg, env);
  const base = { issue: setup.issue, logins: setup.cfg.logins };
  if (access.state === 'missing') return { setup, read: { ...base, state: 'missing', reason: access.reason, comments: [] } };
  try {
    const comments = await issueComments(access.fetch, access.slug, setup.issue);
    return { setup, read: { ...base, state: access.state, slug: access.slug, comments, ...(access.state === 'shared' ? { reason: access.reason } : {}) } };
  } catch (e) {
    return { setup, read: { ...base, state: 'missing', reason: `GitHub could not be read (${oneLineText((e as Error).message)}), so the decisions issue is unknown`, comments: [] } };
  }
}

/** `readSteering` for this repo: main's settings, the env's token and slug. */
export async function steeringFor(repo: string, env: SteerEnv): Promise<Steering> {
  return readSteering(steerSetup(repo), env);
}

export const commentUrl = (slug: string | undefined, issue: number, id: number) => (slug ? `https://github.com/${slug}/issues/${issue}#issuecomment-${id}` : `comment ${id}`);

/** A line that counts: a listed login's, under the edit rule. */
export interface Said {
  route: Route;
  login: string;
  at: string;
  comment: number;
  index: number;
  url: string;
  text: string;
}

/** Why a listed login's line does not count under the edit rule, or undefined when it counts. */
export function editRule(route: Route, comment: Pick<Comment, 'edited'>, state: SteerRead['state']): Refusal | undefined {
  if (!widens(route)) return undefined;
  if (state !== 'ok') return 'shared';
  if (comment.edited) return 'edited';
  return undefined;
}

/** Every line that counts, oldest first (by comment time, then comment id, then line). */
export function counted(read: SteerRead): Said[] {
  if (read.state === 'missing') return [];
  const out: Said[] = [];
  for (const c of read.comments) {
    if (!read.logins.has(c.login.toLowerCase())) continue;
    for (const line of commandLines(c.body)) {
      if (!line.route || editRule(line.route, c, read.state)) continue;
      out.push({ route: line.route, login: c.login.toLowerCase(), at: c.createdAt, comment: c.id, index: line.index, url: commentUrl(read.slug, read.issue, c.id), text: line.text });
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.comment - b.comment || a.index - b.index);
}

// ---------------------------------------------------------------------------------------------
// Pickup

/** A pickup pause from the decisions issue, checked by `pickupVerdict` next to the spend pause. */
export interface SteerPause {
  paused: boolean;
  reason: string;
  /** How it ends. */
  how: string;
}

/** The pickup pause, or undefined when steering is off or inert (pickup behaves exactly as before). */
export function pickupPause(s: Steering): SteerPause | undefined {
  if (!s.read) return undefined;
  const r = s.read;
  const where = r.issue ? `issue #${r.issue}` : 'the decisions issue';
  if (r.state === 'missing') {
    return {
      paused: true,
      reason: `pickup is paused: ${r.reason}. ${VERIFIED_NOTE}; a listed login can pause pickup on ${where}, and while that can't be read pickup stays paused`,
      how: 'It ends when the decisions issue can be read again (a GITHUB_TOKEN for an account that is not listed).',
    };
  }
  const last = counted(r).filter((x) => x.route.kind === 'pickup').at(-1);
  if (!last || last.route.kind !== 'pickup' || !last.route.pause) return { paused: false, reason: 'no pickup pause on GitHub', how: '' };
  return {
    paused: true,
    reason: `pickup is paused: \`pickup: pause\` by ${last.login} on GitHub (${last.url})`,
    how:
      r.state === 'ok'
        ? `A listed login ends it with a comment line \`pickup: resume\` on ${where}; \`lodestar spend resume\` does not.`
        : `${r.reason}. While agents share a listed account a resume can't count: the pause stands until verified mode is turned off (humans.verified: false in ${CONFIG} on main).`,
  };
}

// ---------------------------------------------------------------------------------------------
// Heading

export interface SteeredHeading {
  current: CurrentHeading;
  /** Set when the heading can't be known: it then selects nothing (human-selected items still come first). */
  unknown?: string;
}

/**
 * The heading as the checks read it. Off, inert or shared: `fallback` (today's heading). Unreadable:
 * unknown, never a wider source. Otherwise the newest counted `heading:` line, and `heading: clear`
 * goes back to `fallback`.
 */
export function steeredHeading(s: Steering, fallback: () => CurrentHeading): SteeredHeading {
  if (!s.read) return { current: fallback() };
  if (s.read.state === 'missing') return { current: { heading: {}, source: 'none' }, unknown: s.read.reason ?? 'the decisions issue could not be read' };
  if (s.read.state === 'shared') return { current: fallback() };
  const last = counted(s.read).filter((x) => x.route.kind === 'heading').at(-1);
  if (!last || last.route.kind !== 'heading' || !last.route.heading) return { current: fallback() };
  return { current: { heading: last.route.heading, source: 'github', setBy: last.login, setAt: last.at } };
}

export const headingUnknownLine = (why: string) => `heading: unknown (${why}). Until it can be read the heading selects nothing; items a human selected still come first`;

// ---------------------------------------------------------------------------------------------
// Posts

/** The newest counted line about this post, written after it was queued. */
export function postSay(s: Steering, post: Pick<QueuedPost, 'id' | 'queuedAt'>): Said | undefined {
  if (!s.read) return undefined;
  return counted(s.read)
    .filter((x) => x.route.kind === 'post' && x.route.id === post.id && x.at > post.queuedAt)
    .at(-1);
}

/**
 * The publish check with steering on. Only for a queued post; `base` is the check as it was
 * (`publishInVerified`), used whenever the issue says nothing that counts or can't be read.
 *  - a hold (newest line, `ok` or `shared`): refuse.
 *  - `post ID: Approved` (`ok`, unedited): the hold window and the publish check pass; the author
 *    and legal rules still apply (`approveVerdict`).
 *  - silence after a successful read (`ok`): the hold window may pass, as without verified mode.
 */
export function steeredPublish(s: Steering, input: { policy: Policy; config: PublishConfig; agent: Agent; post: QueuedPost; now?: number; humans?: Set<string> }, base: () => Verdict): Verdict {
  const { policy, config, agent, post, now = Date.now(), humans } = input;
  if (s.setup.state !== 'on' && s.setup.state !== 'unknown') return base();
  if (post.state !== 'queued' || !s.read || s.read.state === 'missing') return base();
  const say = postSay(s, post);
  if (say?.route.kind === 'post' && !say.route.approve) return { ok: false, reason: `held on GitHub: \`post ${post.id}: ...\` by ${say.login} (${say.url}), so it is not published. ${VERIFIED_NOTE}` };
  if (s.read.state !== 'ok') return base();
  if (say?.route.kind === 'post' && say.route.approve) {
    const v = approveVerdict({ ...policy, checks: { ...policy.checks, publish: 'auto' } }, { ...config, holdHours: {} }, agent, post, now, humans);
    return v.ok ? { ok: true, reason: `approved on GitHub by ${say.login} (${say.url})` } : v;
  }
  const v = approveVerdict(policy, config, agent, post, now, humans);
  if (v.ok) return v;
  const window = holdHoursFor(config, post);
  const waits = policy.checks.publish === 'human' || (window === undefined ? policy.checks.publish === 'hold' : window > 0);
  return waits ? { ok: false, reason: `${v.reason}. ${VERIFIED_NOTE}; a listed login can pass it with a comment line \`post ${post.id}: Approved\` on issue #${s.read.issue}` } : v;
}

// ---------------------------------------------------------------------------------------------
// The log's footer

export interface SteerFooter {
  issue?: number;
  /** Ready-to-copy command lines, at most `FOOTER_MAX`. */
  commands: string[];
  /** "N more posts" when the list was cut. */
  more?: string;
  /** A single line instead of commands: why steering can't be used now. */
  note?: string;
  /** What listed logins carried in the log's period, from GitHub; or why that is unconfirmed. */
  steered: string[];
}

export const FOOTER_MAX = 8;

/**
 * The commands that apply today, for the end of the morning log. Off: undefined (nothing printed).
 * Inert, shared or missing: a single line saying why. Built from GitHub, never from receipts.
 */
export function steerFooter(
  s: Steering,
  input: { posts: Pick<QueuedPost, 'id' | 'state' | 'queuedAt'>[]; plans: string[]; heading: Heading; paused: boolean; since: number; until: number },
): SteerFooter | undefined {
  if (s.setup.state === 'off') return undefined;
  if (s.setup.state === 'inert') return { commands: [], note: s.setup.reason, steered: [] };
  const r = s.read!;
  if (r.state === 'missing') return { ...(r.issue ? { issue: r.issue } : {}), commands: [], note: `steering by reply can't be used now: ${r.reason}`, steered: [`unconfirmed (${r.reason})`] };
  const steered = counted(r)
    .filter((x) => Date.parse(x.at) >= input.since && Date.parse(x.at) <= input.until)
    .map((x) => `\`${x.text}\` by ${x.login} (${x.url})`);
  if (r.state === 'shared') return { issue: r.issue, commands: [], note: `steering by reply can't be used now: ${r.reason}`, steered };
  const posts = input.posts.filter((p) => p.state === 'queued' && POST_ID.test(p.id)).map((p) => `post ${p.id}: hold`);
  const plans = input.plans.map((opp) => `plan ${opp}: Approved`);
  const fixed = [input.paused ? 'pickup: resume' : 'pickup: pause', headingLine(input.heading) ?? 'heading: pillar=PILLAR'];
  const room = Math.max(0, FOOTER_MAX - fixed.length - Math.min(plans.length, 2));
  const shownPosts = posts.slice(0, room);
  const shownPlans = plans.slice(0, FOOTER_MAX - fixed.length - shownPosts.length);
  const cut = posts.length - shownPosts.length + plans.length - shownPlans.length;
  return { issue: r.issue, commands: [...shownPosts, ...shownPlans, ...fixed], ...(cut ? { more: `${cut} more (posts or plans): see \`lodestar posts list\` and the inbox` } : {}), steered };
}

// ---------------------------------------------------------------------------------------------
// `lodestar steer pull`: receipts and answers

export const RECEIPT_DIR = 'steer';
/** At most this many receipts are written in one run; the rest wait for the next. */
export const MAX_RECEIPTS = 50;
/** At most this many answers are posted on GitHub in one run. */
export const MAX_ANSWERS = 10;

export interface LineOutcome {
  /** The line, bounded and stripped. */
  text: string;
  outcome: 'carried' | 'refused';
  /** The command in fixed words (`routeName`), when the line could be read. */
  command?: string;
  why?: Refusal;
}

/** A receipt: which comment was answered and how. Never evidence (decision 0050). */
export interface Receipt {
  comment: number;
  at: string;
  /** Listed logins only: a non-listed comment keeps its id and outcome, no text and no login. */
  login?: string;
  url?: string;
  createdAt?: string;
  edited?: boolean;
  lines?: LineOutcome[];
  outcome?: 'not listed';
  answer?: { text: string; result: 'pending' | 'posted' | 'skipped' | 'failed'; why?: string };
}

/** The live state a line's id is checked against. */
export interface PullState {
  posts: Pick<QueuedPost, 'id' | 'state' | 'queuedAt'>[];
  /** Items with a plan waiting for a decision. */
  plans: Set<string>;
}

/** Judge one listed login's comment, line by line. */
export function judgeComment(c: Comment, readState: 'ok' | 'shared', live: PullState): LineOutcome[] {
  return commandLines(c.body).map((l: CommandLine): LineOutcome => {
    if (!l.route) return { text: l.text, outcome: 'refused', why: l.refused! };
    const command = routeName(l.route);
    const refuse = (why: Refusal): LineOutcome => ({ text: l.text, outcome: 'refused', command, why });
    if (l.route.kind === 'post') {
      const id = l.route.id;
      const p = live.posts.find((x) => x.id === id);
      if (!p || p.state !== 'queued') return refuse('unknownId');
      if (!(c.createdAt > p.queuedAt)) return refuse('beforeAnchor');
    }
    if (l.route.kind === 'plan' && !live.plans.has(l.route.opp)) return refuse('unknownId');
    const rule = editRule(l.route, c, readState);
    if (rule) return refuse(rule);
    return { text: l.text, outcome: 'carried', command };
  });
}

/** The answer posted on GitHub: fixed words, validated command names and the comment's number only. */
export function answerText(r: Pick<Receipt, 'comment' | 'lines' | 'outcome'>): string {
  if (r.outcome === 'not listed') return `lodestar: ${REFUSALS.notListed}; nothing changed (comment ${r.comment})`;
  const parts = (r.lines ?? []).map((l) => (l.outcome === 'carried' ? `carried ${l.command}` : `refused ${l.command ?? 'a line'}: ${REFUSALS[l.why!]}, nothing changed`));
  return oneLineText(`lodestar: ${parts.join('; ')} (comment ${r.comment}); the next log confirms it`, 400);
}

/** Comment ids that already have a receipt, from the receipt file names (`<stamp>-<comment id>.json`). */
export function answeredIds(paths: string[]): Set<number> {
  const out = new Set<number>();
  for (const p of paths) {
    const m = /-(\d+)\.json$/.exec(p);
    if (m) out.add(Number(m[1]));
  }
  return out;
}

export interface PullPlan {
  receipts: Receipt[];
  /** Comments left for the next run (over `MAX_RECEIPTS`). */
  deferred: number;
}

/**
 * What one `steer pull` would record: one receipt per comment with a command-shaped line and no
 * receipt yet. A comment with no command-shaped line gets nothing. Answers are planned only in
 * `ok` state, at most `MAX_ANSWERS`, and at most one per non-listed login.
 */
export function planPull(read: SteerRead & { state: 'ok' | 'shared' }, live: PullState, done: Set<number>, at: string): PullPlan {
  const fresh = read.comments.filter((c) => !done.has(c.id) && commandLines(c.body).length).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  const take = fresh.slice(0, MAX_RECEIPTS);
  let answers = 0;
  const strangers = new Set<string>();
  const receipts = take.map((c): Receipt => {
    const listed = read.logins.has(c.login.toLowerCase());
    const r: Receipt = listed
      ? { comment: c.id, at, login: c.login.toLowerCase(), url: commentUrl(read.slug, read.issue, c.id), createdAt: c.createdAt, edited: c.edited, lines: judgeComment(c, read.state, live) }
      : { comment: c.id, at, outcome: 'not listed' };
    if (read.state !== 'ok') return r;
    const stranger = listed ? undefined : c.login.toLowerCase();
    const capped = answers >= MAX_ANSWERS || (stranger !== undefined && strangers.has(stranger));
    if (stranger) strangers.add(stranger);
    if (capped) return { ...r, answer: { text: answerText(r), result: 'skipped', why: 'over the answer cap for this run; the next log answers' } };
    answers++;
    return { ...r, answer: { text: answerText(r), result: 'pending' } };
  });
  return { receipts, deferred: fresh.length - take.length };
}

/** A receipt's bus path: a stamp and the numeric comment id, nothing from the comment. */
export const receiptPath = (stamp: string, comment: number) => `${RECEIPT_DIR}/${stamp}-${Math.trunc(comment)}.json`;

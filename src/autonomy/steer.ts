/**
 * Steering by reply (decision 0050, docs/autonomy.md "Steering by reply"): in verified mode, a
 * listed login steers from the decisions issue with one-line comments.
 *
 *   post <ID>: hold                 stops a queued post (any text but "Approved" holds it)
 *   post <ID>: Approved             passes a queued post's hold window or publish check
 *   post <handle>: hold | Approved  the same by the post's 6-hex handle (decision 0067, `resolvePostRef`)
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
import { commentId, listPosts, type QueuedPost } from '../bus/posts.ts';
import type { BusView } from '../bus/bus.ts';
import type { Policy, Verdict } from './policy.ts';
import { commandLines, headingLine, oneLineText, POST_ID, postHandle, REFUSALS, routeName, widens, type CommandLine, type Refusal, type Route } from './routes.ts';
import { issueComments, openEvidence, type EvidenceEnv, verifiedAtMain, verifiedConfig, VERIFIED_NOTE, type Comment, type Fetcher, type VerifiedConfig } from './verified.ts';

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

export type SteerEnv = EvidenceEnv;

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

/**
 * Every post id a handle is matched against (decision 0067): the name of every file under posts/
 * shaped like a post id, readable or not, plus the id of every readable record. A malformed record
 * still counts, so it makes a handle ambiguous instead of letting the handle resolve to another post.
 *
 * Assumes post records are never deleted from posts/ (true today: nothing removes one). An archive,
 * if one is ever added, must keep its ids in this set, or a handle could move to a newer post.
 */
export function postIdsOf(paths: string[], posts: Pick<QueuedPost, 'id'>[] = []): string[] {
  const ids = new Set<string>();
  for (const path of paths) {
    const m = /^posts\/([^/]+)\.json$/.exec(path);
    if (m && POST_ID.test(m[1]!)) ids.add(m[1]!);
  }
  for (const p of posts) ids.add(p.id);
  return [...ids].sort();
}

/** `postIdsOf` for a bus view: every file name under posts/ and every readable record. */
export const busPostIds = (view: BusView): string[] => postIdsOf(view.list('posts'), listPosts(view));

type PostRoute = Extract<Route, { kind: 'post' }>;

/** What a `post` line names: one post, several (an ambiguous handle), or nothing it can name. */
export type PostRef = { ids: string[]; ambiguous: boolean } | { refused: 'unknownId' };

/**
 * Resolve a post line (decision 0067). A full id names itself. A handle is matched against every post
 * id on the bus (`postIdsOf`: any state, malformed records included), never only the queued ones, so a
 * handle that once named a post can't silently move to a newer post: that makes it ambiguous. No ids
 * (no list given) or no match: unknown. The caller still applies every check after this (still
 * queued, written after queuedAt, the edit rule, a listed login, newest wins).
 * Post records are assumed never deleted from posts/; an archive must keep handles ambiguous.
 */
export function resolvePostRef(route: PostRoute, ids: readonly string[] | undefined): PostRef {
  if ('id' in route) return { ids: [route.id], ambiguous: false };
  if (!ids) return { refused: 'unknownId' };
  const matches = [...new Set(ids)].filter((id) => postHandle(id) === route.handle);
  if (!matches.length) return { refused: 'unknownId' };
  return { ids: matches, ambiguous: matches.length > 1 };
}

/**
 * Does this post line apply to this post? A full id or a unique handle: yes, hold or approval. An
 * ambiguous handle: a hold holds every match (a hold only narrows, so holding more changes nothing
 * wrongly, and a colliding record added later can't release it); an approval approves none.
 */
export function namesPost(route: PostRoute, id: string, ids: readonly string[] | undefined): boolean {
  const ref = resolvePostRef(route, ids && [...ids, id]);
  if ('refused' in ref || !ref.ids.includes(id)) return false;
  return !(ref.ambiguous && route.approve);
}

/** The short name the log prints for a post: its handle when that is unique among `ids`, otherwise the full id. */
export function postName(id: string, ids: readonly string[] | undefined): string {
  if (!ids) return id;
  const ref = resolvePostRef({ kind: 'post', handle: postHandle(id), approve: false }, [...ids, id]);
  return 'ids' in ref && !ref.ambiguous ? postHandle(id) : id;
}

/**
 * The newest counted line about this post, written after it was queued. `ids` is every post id on the
 * bus (`busPostIds`); without it a handle line never counts (fail closed), a full id still does.
 */
export function postSay(s: Steering, post: Pick<QueuedPost, 'id' | 'queuedAt'>, ids?: readonly string[]): Said | undefined {
  if (!s.read) return undefined;
  return counted(s.read)
    .filter((x) => x.route.kind === 'post' && namesPost(x.route, post.id, ids) && x.at > post.queuedAt)
    .at(-1);
}

/**
 * Does this post wait for a human: the publish check is `human`, or it has a hold window (its own
 * `publish.hold_hours` above 0, or none of its own under `publish: hold`)? A per-post window of 0
 * means no hold under `hold` or `auto`.
 */
function waitsForHuman(policy: Policy, config: PublishConfig, post: Pick<QueuedPost, 'kind' | 'channel'>): boolean {
  const window = holdHoursFor(config, post);
  return policy.checks.publish === 'human' || (window === undefined ? policy.checks.publish === 'hold' : window > 0);
}

/**
 * The publish check with steering on. Only for a queued post; `base` is the check as it was
 * (`publishInVerified`), which reads the checkout. Steering is on because main says verified mode
 * is on, so from here on nobody on the bus decides as a human, whatever the checkout says
 * (decisions 0049 and 0077): an actor with the human role is judged as an agent, and no bus
 * identity counts as a human for the legal gate (the `humans` given is not read).
 *  - unreadable (`missing`: no token, a failed read, a repository mismatch, or setup `unknown`):
 *    `base` decides, but a post that waits for a human (`waitsForHuman`) never passes, whoever
 *    `base` says is deciding (decision 0075). A refusal from `base` is returned as it is.
 *  - a hold (newest line, `ok` or `shared`): refuse.
 *  - `shared` (the token belongs to a listed login): an approval can't count and silence proves
 *    nothing, so a post that waits for a human never passes, as in `missing` (decision 0077). A
 *    refusal from `base` is returned as it is.
 *  - a post with no hold, in `missing` and `shared`: `base`'s verdict when the agent rules
 *    (`approveVerdict` for the actor as an agent) pass too. For an actor with the human role the
 *    agent rules' verdict is returned instead, since `base` said "a human is deciding".
 *  - `post ID: Approved` (`ok`, unedited): the hold window and the publish check pass; the author
 *    and legal rules still apply (`approveVerdict`).
 *  - silence after a successful read (`ok`): the hold window may pass, as without verified mode.
 * Pure over the read already made: it calls nothing, and no reason text is matched.
 */
export function steeredPublish(
  s: Steering,
  input: { policy: Policy; config: PublishConfig; agent: Agent; post: QueuedPost; postIds: readonly string[]; now?: number; humans?: Set<string> },
  base: () => Verdict,
): Verdict {
  const { policy, config, agent, post, postIds, now = Date.now() } = input;
  if (s.setup.state !== 'on' && s.setup.state !== 'unknown') return base();
  if (post.state !== 'queued' || !s.read) return base();
  // Decision 0049: at main a bus human passes no check, so it is judged as an agent here.
  const actor: Agent = agent.role === 'human' ? { ...agent, role: 'builder' } : agent;
  const rules = (p: Policy = policy, c: PublishConfig = config) => approveVerdict(p, c, actor, post, now, new Set());
  /** `v` is a GO from `base` for a post with no hold: it stands only when the agent rules pass too. */
  const asAgentRules = (v: Verdict): Verdict => {
    const a = rules();
    if (!a.ok) return { ok: false, reason: `${a.reason}. ${VERIFIED_NOTE}` };
    return actor === agent ? v : a;
  };
  if (s.read.state === 'missing') {
    const v = base();
    if (!v.ok) return v;
    if (!waitsForHuman(policy, config, post)) return asAgentRules(v);
    const where = s.read.issue ? `issue #${s.read.issue}` : 'the decisions issue';
    return {
      ok: false,
      reason: `${s.read.reason ?? 'the decisions issue could not be read'}. ${VERIFIED_NOTE}; a listed login can hold this post on ${where}, and while that can't be read its hold window stays shut. It ends when the decisions issue can be read again`,
    };
  }
  const say = postSay(s, post, postIds);
  if (say?.route.kind === 'post' && !say.route.approve) return { ok: false, reason: `held on GitHub: \`post ${commentId(post.id)}: ...\` by ${say.login} (${say.url}), so it is not published. ${VERIFIED_NOTE}` };
  if (s.read.state !== 'ok') {
    const v = base();
    if (!v.ok) return v;
    if (!waitsForHuman(policy, config, post)) return asAgentRules(v);
    return {
      ok: false,
      reason: `${s.read.reason ?? 'agents share a listed account'}. ${VERIFIED_NOTE}; while agents share a listed account a \`post ${commentId(post.id)}: Approved\` line on issue #${s.read.issue} can't count and a hold window can't pass on silence, so this post waits. It ends when agents have their own account, or verified mode is turned off (humans.verified: false in ${CONFIG} on main)`,
    };
  }
  if (say?.route.kind === 'post' && say.route.approve) {
    const v = rules({ ...policy, checks: { ...policy.checks, publish: 'auto' } }, { ...config, holdHours: {} });
    return v.ok ? { ok: true, reason: `approved on GitHub by ${say.login} (${say.url})` } : v;
  }
  const v = rules();
  if (v.ok) return v;
  return waitsForHuman(policy, config, post) ? { ok: false, reason: `${v.reason}. ${VERIFIED_NOTE}; a listed login can pass it with a comment line \`post ${commentId(post.id)}: Approved\` on issue #${s.read.issue}` } : v;
}

/**
 * A hold at the send step (OPP-0134, decision 0069): the send check for an approved post, next to
 * `sendVerdict`. Undefined means steering has nothing to say (off, inert, silence, not approved).
 *  - unreadable (`missing`: no token, a failed read, or setup `unknown`): refused, fail closed. Not a
 *    send hold (exit 3 is for locks a human settles): nothing is written and the next run tries again.
 *  - the newest counted `post` line naming this post since it was queued is a hold: refused. The
 *    anchor is queuedAt, not the approval, so a hold that raced the agent's approval counts too.
 *  - an unedited `post ID: Approved` newer than the hold releases it, only in `ok` (`counted` and
 *    `namesPost` drop an edited or shared approval and an ambiguous handle's, so the hold stands).
 * Pure over the read already made: it runs inside the send-lock transaction and calls nothing.
 */
export function sendHold(s: Steering, post: Pick<QueuedPost, 'id' | 'queuedAt' | 'state'>, ids: readonly string[] | undefined): Verdict | undefined {
  if (!s.read || post.state !== 'approved') return undefined;
  const r = s.read;
  const where = r.issue ? `issue #${r.issue}` : 'the decisions issue';
  if (r.state === 'missing') {
    return {
      ok: false,
      reason: `not sent: ${r.reason ?? 'the decisions issue could not be read'}. ${VERIFIED_NOTE}; a listed login can hold an approved post on ${where}, and while that can't be read it is not sent. The next run tries again`,
    };
  }
  const say = postSay(s, post, ids);
  if (say?.route.kind !== 'post' || say.route.approve) return undefined;
  const how =
    r.state === 'ok'
      ? `A listed login's unedited comment line \`post ${commentId(post.id)}: Approved\` on ${where} releases it`
      : `${r.reason ?? 'agents share a listed account'}. While agents share a listed account an approval can't count and rejecting on the bus is refused in verified mode: the hold stands until verified mode is turned off (humans.verified: false in ${CONFIG} on main)`;
  return { ok: false, reason: `held on GitHub: \`post ${commentId(post.id)}: ...\` by ${say.login} (${say.url}), so it is not sent. ${how}` };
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
  input: {
    posts: Pick<QueuedPost, 'id' | 'state' | 'queuedAt'>[];
    /** Every post id on the bus (`busPostIds`): a handle is printed only when it is unique there. Absent: full ids. */
    postIds?: readonly string[];
    plans: string[];
    heading: Heading;
    paused: boolean;
    since: number;
    until: number;
  },
): SteerFooter | undefined {
  if (s.setup.state === 'off') return undefined;
  if (s.setup.state === 'inert') return { commands: [], note: s.setup.reason, steered: [] };
  const r = s.read!;
  if (r.state === 'missing') return { ...(r.issue ? { issue: r.issue } : {}), commands: [], note: `steering by reply can't be used now: ${r.reason}`, steered: [`unconfirmed (${r.reason})`] };
  const steered = counted(r)
    .filter((x) => Date.parse(x.at) >= input.since && Date.parse(x.at) <= input.until)
    .map((x) => `\`${x.text}\` by ${x.login} (${x.url})`);
  if (r.state === 'shared') return { issue: r.issue, commands: [], note: `steering by reply can't be used now: ${r.reason}`, steered };
  const posts = input.posts.filter((p) => p.state === 'queued' && POST_ID.test(p.id)).map((p) => `post ${postName(p.id, input.postIds)}: hold`);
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
  /** Every post id on the bus (`busPostIds`), malformed records included: what a handle is matched against. */
  ids: readonly string[];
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
      const ref = resolvePostRef(l.route, live.ids);
      if ('refused' in ref) return refuse(ref.refused);
      if (ref.ambiguous) return refuse(l.route.approve ? 'ambiguous' : 'ambiguousHold');
      const id = ref.ids[0]!;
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
  const parts = (r.lines ?? []).map((l) => (l.outcome === 'carried' ? `carried ${l.command}` : `refused ${l.command ?? 'a line'}: ${REFUSALS[l.why!]}${l.why === 'ambiguousHold' ? '' : ', nothing changed'}`));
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

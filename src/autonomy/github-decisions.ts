/**
 * Decision 0070: GitHub comment routes for work orders, releases, PI and sprint decisions, and
 * rejecting a post on the bus, in verified mode. Every route reads the decisions issue the way
 * decision 0050's routes do (`counted` in src/autonomy/steer.ts: a listed login, the edit rule, the
 * newest counted line wins), and turns the newest counted line into the decision the check already
 * understands. Nothing here runs, and GitHub is never called, unless the caller is in verified mode.
 *
 *   order OPP-XXXX: Approved        a work order (any other text withdraws it); no anchor beyond newest-wins
 *   release <40-hex sha>: Approved  the release check, only for the checkout's clean HEAD
 *   pi PI-NN: Approved              selects the PI (any other text rejects it), after the file's last commit on main
 *   sprint SPRINT-NN: Approved      accepts the sprint, after the file's last commit on main
 *   post <id|handle>: hold          (decision 0050) lets an agent record that rejection on the bus
 *
 * Fail closed: an unreadable issue, an unreadable anchor, a dirty tree or an unknown HEAD decides
 * nothing that widens. What is written to a file or a record (a PI or sprint decision, a post's
 * rejection) is recorded only from a read with an account agents don't share (`ok`): while agents
 * share a listed account nobody can tell who wrote a line, and a record outlives verified mode.
 * For the same reason a line in an edited comment is never recorded: an approval in one is not
 * counted at all (`editRule`), and a hold or a no in one, which still stops, makes no record.
 *
 * The CLI keeps one call per site: which verdict, who decided, the note and every refusal are
 * chosen here, by functions that take the verified setting, the steering and the fetcher.
 */
import type { Agent } from '../bus/agents.ts';
import type { BusView } from '../bus/bus.ts';
import type { Message } from '../bus/messages.ts';
import { commentId, decidePost, listPosts, type QueuedPost } from '../bus/posts.ts';
import { fieldText, visible } from '../bus/render.ts';
import { git } from '../git.ts';
import { PI_DIR } from '../matrix/pi.ts';
import { SPRINT_DIR } from '../matrix/sprint.ts';
import { rejectedLockNote } from '../publish/rules.ts';
import { releaseVerdict, workVerdict, type Policy, type Verdict } from './policy.ts';
import { mainSnapshot, verifiedMaybeOn } from './provenance.ts';
import { oneLineText, widens, type Route } from './routes.ts';
import { busPostIds, counted, postSay, type Said, type SteerEnv, type Steering } from './steer.ts';
import { openEvidence, verifiedConfig, VERIFIED_NOTE, type Fetcher, type VerifiedConfig } from './verified.ts';

/** Verified mode as a check was given it (`gatedPolicy`): main's settings, or none. */
type Verified = VerifiedConfig | null | undefined;

/**
 * Whether a decision that has a GitHub path here takes it: verified mode on in this checkout or in
 * main as last fetched, read without a fetch (`verifiedMaybeOn`; unreadable counts as on). So a
 * checkout cut before main turned verified mode on can't decide on the bus (decisions 0049, 0071).
 * False: the command runs as it did before, with no fetch and no GitHub call.
 */
export function verifiedMaybe(repo: string): boolean {
  return verifiedMaybeOn(() => verifiedConfig(repo), mainSnapshot(repo, { fetch: false }));
}

/** `f`, called at most once: a command reads the decisions issue one time for every check it decides. */
export function once<T>(f: () => T): () => T {
  let got: { value: T } | undefined;
  return () => (got ??= { value: f() }).value;
}

/** A login and its comment link as a line shows them: GitHub's text, each as a field (decision 0074). */
const byWhom = (said: { login: string; url: string }) => `${fieldText(said.login)} (${fieldText(said.url, 200)})`;

/** The newest counted line `match` accepts, written after `after` when given. */
export function newestSaid(s: Steering, match: (r: Route) => boolean, after?: string): Said | undefined {
  if (!s.read) return undefined;
  return counted(s.read)
    .filter((x) => match(x.route) && (after === undefined || x.at > after))
    .at(-1);
}

/** Why no comment line can be read now, or undefined when the decisions issue was read. */
export function routeUnavailable(s: Steering): string | undefined {
  if (s.setup.state === 'off') return "verified mode is off in lodestar.yaml on main as just read (or main was never fetched, or this checkout's lodestar.yaml can't be read), so the decisions issue is not read";
  // A reason is worded where the read was made and may quote GitHub: a foreign line (decision 0074).
  if (s.setup.state === 'inert') return visible(s.setup.reason);
  if (!s.read || s.read.state === 'missing') return visible(s.read?.reason ?? 'the decisions issue could not be read');
  return undefined;
}

/** Why nothing is recorded from a read that is not `ok`, in fixed words. */
const NOT_OK = "agents share a listed account (or verified mode on main is unknown), so nobody can tell who wrote a line and nothing is recorded from it";

/** Why no line counts when a read is given with a setup that is not `on` (`readSteering` never returns that pair). */
const UNKNOWN_SETUP = 'whether verified mode is on in main is unknown, so no line counts';

/**
 * Is this counted line in a comment that was never edited? The comment is looked up in the read by
 * the line's comment id; one that is not there is not unedited. A comment keeps its author's login
 * when it is edited, so a line in an edited comment can't be attributed: it may still stop (a hold,
 * a no), but nothing is recorded from it.
 */
export function unedited(s: Steering, said: Pick<Said, 'comment'>): boolean {
  return s.read?.comments.some((c) => c.id === said.comment && !c.edited) ?? false;
}

const where = (s: Steering) => (s.read?.issue ? `issue #${s.read.issue}` : 'the decisions issue');

// ---------------------------------------------------------------------------------------------
// Work orders

/**
 * The order the work check reads in verified mode: the newest counted `order` line for `opp`, and
 * only when it approves (any other text withdraws it). Bus order messages never count here (no mixing).
 */
export function githubOrder(s: Steering, opp: string): Said | undefined {
  const said = newestSaid(s, (r) => r.kind === 'order' && r.opp === opp);
  return said && widens(said.route) ? said : undefined;
}

/** An item id as an `order` line takes it (`parseLine`). */
const ORDER_ID = /^OPP-\d{4,}$/;

/** The work check in verified mode. */
export function githubWorkVerdict(policy: Policy, agent: Agent, s: Steering, opp: string | undefined): Verdict {
  const base = workVerdict(policy, agent, { opp, messages: [], humans: new Set() });
  if (base.ok) return base;
  // `opp` is the caller's own argument: the line to write shows it only when it is a plain item id.
  const line = `\`order ${opp !== undefined && ORDER_ID.test(opp) ? opp : 'OPP-XXXX'}: Approved\``;
  const why = routeUnavailable(s);
  if (why) return { ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a work order is a comment line ${line} on the decisions issue, which can't be read now: ${why}` };
  if (s.setup.state !== 'on') return { ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a work order is a comment line ${line} on the decisions issue, and ${UNKNOWN_SETUP}` };
  if (!opp) return { ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a listed login orders an item with a comment line ${line} on ${where(s)}` };
  const said = githubOrder(s, opp);
  if (said) return { ok: true, reason: `ordered on GitHub by ${byWhom(said)}` };
  return { ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a listed login orders it with a comment line ${line} on ${where(s)}` };
}

/**
 * The work check as `autonomy check work` and `claim` ask it. Verified mode off (or `unused`: a
 * `--for-human` claim never reads the verdict): the bus check, as before, and `steer` is not called.
 */
export async function workDecision(mode: { verified: Verified; unused?: boolean }, policy: Policy, agent: Agent, steer: () => Promise<Steering>, ask: { opp: string | undefined; messages: Message[]; humans: Set<string> }): Promise<Verdict> {
  return mode.verified && !mode.unused ? githubWorkVerdict(policy, agent, await steer(), ask.opp) : workVerdict(policy, agent, ask);
}

/**
 * The work check for `quick`, whose item is new: no order can name it, so no order line is read
 * and the verdict is the bus check's in every case. Only the refusal's words depend on verified
 * mode: there the order is a comment line, not a bus message.
 */
export function quickWork(verified: Verified, policy: Policy, agent: Agent, humans: Set<string>): Verdict {
  const v = workVerdict(policy, agent, { humans });
  if (v.ok) return v;
  const how = verified
    ? `. ${VERIFIED_NOTE} \`quick\` cannot take work on its own here: ask a listed login to create the item and order it with a comment line \`order OPP-XXXX: Approved\` on the decisions issue, then \`lodestar claim\` it.`
    : ' `quick` cannot take work on its own here: ask the human to create the item and send you an `order` for it, then `lodestar claim` it.';
  return { ok: false, reason: `${v.reason}${how}` };
}

// ---------------------------------------------------------------------------------------------
// Release

/** The checkout a release check runs on: its HEAD and whether the working tree is clean. null: unknown. */
export interface Checkout {
  head: string | null;
  clean: boolean | null;
}

export function checkoutOf(repo: string): Checkout {
  let head: string | null = null;
  let clean: boolean | null = null;
  try {
    const h = git(repo, ['rev-parse', 'HEAD']).trim();
    head = /^[0-9a-f]{40}$/.test(h) ? h : null;
  } catch {
    head = null;
  }
  try {
    clean = git(repo, ['status', '--porcelain']).trim() === '';
  } catch {
    clean = null;
  }
  return { head, clean };
}

/**
 * The release check in verified mode. `release <sha>: Approved` counts only when the sha is the
 * full HEAD of this checkout and the working tree is clean (an approved sha never covers
 * uncommitted changes); the newest counted line for that sha wins.
 */
export function githubReleaseVerdict(policy: Policy, agent: Agent, s: Steering, checkout: Checkout): Verdict {
  const base = releaseVerdict(policy, agent);
  if (base.ok) return base;
  const wait = (why: string) => ({ ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a listed login approves a release with a comment line \`release <full HEAD sha>: Approved\` on the decisions issue, and ${why}` });
  const why = routeUnavailable(s);
  if (why) return wait(`it can't be read now: ${why}`);
  if (s.setup.state !== 'on') return wait(UNKNOWN_SETUP);
  if (!checkout.head) return wait("this checkout's HEAD could not be read");
  if (checkout.clean !== true) return wait('the working tree has uncommitted changes (or could not be read), which no approval covers');
  const said = newestSaid(s, (r) => r.kind === 'release' && r.sha === checkout.head);
  if (said && widens(said.route)) return { ok: true, reason: `release of ${checkout.head} approved on GitHub by ${byWhom(said)}` };
  return wait(`none counts for this HEAD yet: \`release ${checkout.head}: Approved\` on ${where(s)}`);
}

/** The release check as `autonomy check release` asks it. Verified mode off: as before, nothing is read. */
export async function releaseDecision(verified: Verified, policy: Policy, agent: Agent, steer: () => Promise<Steering>, checkout: () => Checkout): Promise<Verdict> {
  return verified ? githubReleaseVerdict(policy, agent, await steer(), checkout()) : releaseVerdict(policy, agent);
}

// ---------------------------------------------------------------------------------------------
// PI and sprint decisions

/**
 * The anchor for a PI or sprint line: the commit time of the newest commit on main touching the
 * file. Forgeable only by a commit on main, which the review gate guards. Throws when it can't be read.
 */
export async function fileAnchor(fetch: Fetcher, slug: string, path: string): Promise<string> {
  const got = await fetch(`/repos/${slug}/commits?path=${encodeURIComponent(path)}&sha=main&per_page=1`);
  const first = Array.isArray(got) ? (got[0] as { commit?: { committer?: { date?: unknown } } } | undefined) : undefined;
  const date = first?.commit?.committer?.date;
  if (typeof date !== 'string' || Number.isNaN(Date.parse(date))) throw new Error(`no commit on main touches ${path}`);
  return date;
}

export type FileDecision = { ok: true; by: string; url: string; login: string } | { ok: false; reason: string };

/**
 * A PI or sprint decision from GitHub: the newest counted `pi`/`sprint` line for `id`, written
 * after the file's newest commit on main, must say what `approve` asks for (select / accept: an
 * approval; reject: any other text), in a comment that was never edited. Every failed read decides
 * nothing.
 */
export async function githubFileDecision(s: Steering, env: SteerEnv, kind: 'pi' | 'sprint', id: string, path: string, approve: boolean): Promise<FileDecision> {
  const ask = `\`${kind} ${id}: ${approve ? 'Approved' : 'no'}\``;
  const refuse = (why: string): FileDecision => ({ ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line ${ask} on the decisions issue, written after the file's newest commit on main, and ${why}. Nothing was written` });
  const why = routeUnavailable(s);
  if (why) return refuse(`it can't be read now: ${why}`);
  if (s.setup.state !== 'on' || s.read?.state !== 'ok') return refuse(NOT_OK);
  const access = await openEvidence(s.setup.cfg, env);
  if (access.state === 'missing') return refuse(`GitHub can't be read: ${visible(access.reason)}`);
  let anchor: string;
  try {
    anchor = await fileAnchor(access.fetch, access.slug, path.replace(/\\/g, '/'));
  } catch (e) {
    return refuse(`the file's newest commit on main could not be read (${oneLineText((e as Error).message)}), so no line counts`);
  }
  const said = newestSaid(s, (r) => r.kind === kind && r.id === id, anchor);
  if (!said) return refuse('no such line counts yet');
  if (widens(said.route) !== approve) return refuse(`the newest line that counts says the opposite (${fieldText(said.url, 200)})`);
  if (!unedited(s, said)) return refuse('the newest line that counts is in an edited comment, which is never recorded');
  return { ok: true, by: `github:${said.login}`, url: said.url, login: said.login };
}

/** The folder a PI or sprint file lives in, as a path on main. */
const FILE_DIR = { pi: PI_DIR, sprint: SPRINT_DIR } as const;

/** PI-only flags that pick part of a PI: refused on the GitHub path, where the line names the whole PI. */
export const PARTIAL_REFUSAL = 'in verified mode a PI is selected whole from its GitHub line: --only and --drop are refused. Nothing was written';

/** Who decides a PI or sprint, and where they said so (`from`, a comment link shown as a field). */
export type Decider = { ok: true; by: string; from?: string } | { ok: false; reason: string };

/**
 * Who decides `pi select`, `pi reject` and `sprint accept`. `maybe` is `verifiedMaybe`: false is the
 * bus path as before (a registered human, or `bus.refusal`), and nothing is read. True is the GitHub
 * path only: a bus human decides nothing there, whatever this checkout's lodestar.yaml says.
 */
export async function fileDecider(
  maybe: boolean,
  bus: { id: string; human: boolean; refusal: string },
  ask: { kind: 'pi' | 'sprint'; id: string; approve: boolean; partial?: boolean },
  steer: () => Promise<Steering>,
  env: SteerEnv,
): Promise<Decider> {
  if (!maybe) return bus.human ? { ok: true, by: bus.id } : { ok: false, reason: bus.refusal };
  if (ask.partial) return { ok: false, reason: PARTIAL_REFUSAL };
  const d = await githubFileDecision(await steer(), env, ask.kind, ask.id, `${FILE_DIR[ask.kind]}/${ask.id}.yaml`, ask.approve);
  return d.ok ? { ok: true, by: d.by, from: fieldText(d.url, 200) } : d;
}

/** The note a PI or sprint file keeps: where the decision was made on GitHub, then what was typed. */
export function decisionNote(from: string | undefined, typed: string | undefined): string | undefined {
  return from ? `decided on GitHub: ${from}${typed ? `; ${typed}` : ''}` : typed;
}

// ---------------------------------------------------------------------------------------------
// Rejecting a post on the bus

/**
 * In verified mode an agent may record a post's rejection on the bus only when main's setup is on,
 * the decisions issue was read with an account agents don't share (`ok`), and the newest counted
 * line about that post, written after it was queued, is a hold in a comment that was never edited:
 * the bus act then records a no a listed login already gave, so it can only narrow. A hold in an
 * edited comment still stops the post, but no rejection is recorded from it. With a shared read the
 * line may be an agent's, and a rejection, unlike a hold, does not end when verified mode is turned
 * off: it is refused.
 * The post id comes from a bus record, so the comment line shows it only when it is a plain post
 * id (`commentId`, decisions 0072 and 0074).
 */
export function githubRejectVerdict(s: Steering, post: Pick<QueuedPost, 'id' | 'queuedAt'>, ids: readonly string[]): ({ ok: true; said: Said } | { ok: false }) & { reason: string } {
  const how = `${VERIFIED_NOTE}. Rejecting a post on the bus records a hold a listed login gave with a comment line \`post ${commentId(post.id)}: hold\` on the decisions issue`;
  const why = routeUnavailable(s);
  if (why) return { ok: false, reason: `${how}, which can't be read now: ${why}. Nothing was written` };
  if (s.setup.state !== 'on' || s.read?.state !== 'ok') return { ok: false, reason: `${how}, and ${NOT_OK}: the hold itself still stops the post. Nothing was written` };
  const said = postSay(s, post, ids);
  if (!said || widens(said.route)) return { ok: false, reason: `${how}, and the newest line that counts for this post is not a hold. Nothing was written` };
  if (!unedited(s, said)) return { ok: false, reason: `${how}, and the newest line that counts for this post is a hold in an edited comment, which is never recorded: the hold itself still stops the post. Nothing was written` };
  return { ok: true, said, reason: `held on GitHub by ${byWhom(said)}` };
}

/** Who decided a rejection an agent recorded: the listed login and its comment, as read in this run. */
export interface Authority {
  login: string;
  url: string;
}

export type Rejected = { ok: true; post: QueuedPost; authority: Authority } | { ok: false; reason: string };

/**
 * `posts reject` on the GitHub path: record on the bus the rejection of a post a listed login holds.
 * It can only reject, and only after `githubRejectVerdict` passed; every other case returns the
 * refusal and writes nothing. The record keeps the agent that ran the command as `decidedBy` (the
 * actor). The authority is returned from the counted line held in memory; the record's `reason`
 * starts with it in fixed form for a reader, and no code reads it back (a field of its own is
 * OPP-0173). A post's rejection is a human's act on the bus (`decideTransition`), so this one
 * call, whose verdict is always `reject`, is made with the human role.
 */
export function rejectOnHold(repo: string, agent: Agent, s: Steering, view: BusView, id: string, typed?: string): Rejected {
  const target = listPosts(view).find((p) => p.id === id);
  if (!target) return { ok: false, reason: `no queued post ${id}` };
  const held = githubRejectVerdict(s, target, busPostIds(view));
  if (!held.ok) return held;
  const post = decidePost(repo, { ...agent, role: 'human' }, id, 'reject', typed ? `${held.reason}; ${typed}` : held.reason);
  return { ok: true, post, authority: { login: held.said.login, url: held.said.url } };
}

/**
 * The lines printed under a decided post's first line, for both paths of `posts approve` and
 * `posts reject`: who recorded and who decided, when the decision came from GitHub (`authority`,
 * never parsed from the record's `reason`), and the one line saying an earlier send may already be
 * out, when a run had taken a post that is now rejected.
 */
export function decidedNotes(post: Pick<QueuedPost, 'state' | 'decidedBy' | 'sending'>, authority?: Authority): string[] {
  const lines: string[] = [];
  if (authority) lines.push(`recorded by ${fieldText(post.decidedBy)}; decided on GitHub by ${byWhom(authority)}`);
  // A run had taken this post: rejecting it stops every later run, but that one send may be out.
  const taken = post.state === 'rejected' ? rejectedLockNote(post) : undefined;
  if (taken) lines.push(taken);
  return lines;
}

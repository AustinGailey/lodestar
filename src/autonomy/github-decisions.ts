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
 * nothing that widens.
 */
import type { Agent } from '../bus/agents.ts';
import type { Message } from '../bus/messages.ts';
import type { QueuedPost } from '../bus/posts.ts';
import { git } from '../git.ts';
import { releaseVerdict, workVerdict, type Policy, type Verdict } from './policy.ts';
import { oneLineText, type Route } from './routes.ts';
import { counted, postSay, type Said, type SteerEnv, type Steering } from './steer.ts';
import { openEvidence, VERIFIED_NOTE, type Fetcher } from './verified.ts';

/** The newest counted line `match` accepts, written after `after` when given. */
export function newestSaid(s: Steering, match: (r: Route) => boolean, after?: string): Said | undefined {
  if (!s.read) return undefined;
  return counted(s.read)
    .filter((x) => match(x.route) && (after === undefined || x.at > after))
    .at(-1);
}

/** Why no comment line can be read now, or undefined when the decisions issue was read. */
export function routeUnavailable(s: Steering): string | undefined {
  if (s.setup.state === 'off') return 'verified mode is off in lodestar.yaml on main (or main was never fetched), so the decisions issue is not read';
  if (s.setup.state === 'inert') return s.setup.reason;
  if (!s.read || s.read.state === 'missing') return s.read?.reason ?? 'the decisions issue could not be read';
  return undefined;
}

const where = (s: Steering) => (s.read?.issue ? `issue #${s.read.issue}` : 'the decisions issue');

// ---------------------------------------------------------------------------------------------
// Work orders

/**
 * The orders the work check reads in verified mode: only a synthetic `github:<login>` order built
 * from the newest counted `order` line for `opp`, and only when that line approves. Bus order
 * messages never count here (no mixing), and the only human is that login.
 */
export function githubOrders(s: Steering, opp: string): { messages: Message[]; humans: Set<string>; said?: Said } {
  const said = newestSaid(s, (r) => r.kind === 'order' && r.opp === opp);
  if (!said || said.route.kind !== 'order' || !said.route.approve) return { messages: [], humans: new Set() };
  const from = `github:${said.login}`;
  return { messages: [{ id: `github-${said.comment}-${said.index}`, from, to: ['all'], kind: 'order', opp, at: said.at, body: said.text }], humans: new Set([from]), said };
}

/** The work check in verified mode. */
export function githubWorkVerdict(policy: Policy, agent: Agent, s: Steering, opp: string | undefined): Verdict {
  const base = workVerdict(policy, agent, { opp, messages: [], humans: new Set() });
  if (base.ok) return base;
  const line = `\`order ${opp ?? 'OPP-XXXX'}: Approved\``;
  const why = routeUnavailable(s);
  if (why) return { ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a work order is a comment line ${line} on the decisions issue, which can't be read now: ${why}` };
  if (!opp) return { ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a listed login orders an item with a comment line ${line} on ${where(s)}` };
  const { messages, humans, said } = githubOrders(s, opp);
  const v = workVerdict(policy, agent, { opp, messages, humans });
  if (v.ok && said) return { ok: true, reason: `ordered on GitHub by ${said.login} (${said.url})` };
  return { ok: false, reason: `${base.reason}. ${VERIFIED_NOTE}; a listed login orders it with a comment line ${line} on ${where(s)}` };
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
  if (!checkout.head) return wait("this checkout's HEAD could not be read");
  if (checkout.clean !== true) return wait('the working tree has uncommitted changes (or could not be read), which no approval covers');
  const said = newestSaid(s, (r) => r.kind === 'release' && r.sha === checkout.head);
  if (said?.route.kind === 'release' && said.route.approve) return { ok: true, reason: `release of ${checkout.head} approved on GitHub by ${said.login} (${said.url})` };
  return wait(`none counts for this HEAD yet: \`release ${checkout.head}: Approved\` on ${where(s)}`);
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
 * approval; reject: any other text). Every failed read decides nothing.
 */
export async function githubFileDecision(s: Steering, env: SteerEnv, kind: 'pi' | 'sprint', id: string, path: string, approve: boolean): Promise<FileDecision> {
  const ask = `\`${kind} ${id}: ${approve ? 'Approved' : 'no'}\``;
  const refuse = (why: string): FileDecision => ({ ok: false, reason: `${VERIFIED_NOTE}. A listed login decides this with a comment line ${ask} on the decisions issue, written after the file's newest commit on main, and ${why}. Nothing was written` });
  const why = routeUnavailable(s);
  if (why) return refuse(`it can't be read now: ${why}`);
  if (s.setup.state !== 'on') return refuse('verified mode on main is unknown');
  const access = await openEvidence(s.setup.cfg, env);
  if (access.state === 'missing') return refuse(`GitHub can't be read: ${access.reason}`);
  let anchor: string;
  try {
    anchor = await fileAnchor(access.fetch, access.slug, path.replace(/\\/g, '/'));
  } catch (e) {
    return refuse(`the file's newest commit on main could not be read (${oneLineText((e as Error).message)}), so no line counts`);
  }
  const said = newestSaid(s, (r) => r.kind === kind && r.id === id, anchor);
  if (!said || (said.route.kind !== 'pi' && said.route.kind !== 'sprint')) return refuse('no such line counts yet');
  if (said.route.approve !== approve) return refuse(`the newest line that counts says the opposite (${said.url})`);
  return { ok: true, by: `github:${said.login}`, url: said.url, login: said.login };
}

// ---------------------------------------------------------------------------------------------
// Rejecting a post on the bus

/**
 * In verified mode an agent may record a post's rejection on the bus only when the newest counted
 * line about that post, written after it was queued, is a hold: the bus act then records a no a
 * listed login already gave, so it can only narrow.
 */
export function githubRejectVerdict(s: Steering, post: Pick<QueuedPost, 'id' | 'queuedAt'>, ids: readonly string[]): ({ ok: true; said: Said } | { ok: false }) & { reason: string } {
  const why = routeUnavailable(s);
  const how = `${VERIFIED_NOTE}. Rejecting a post on the bus records a hold a listed login gave with a comment line \`post ${post.id}: hold\` on the decisions issue`;
  if (why) return { ok: false, reason: `${how}, which can't be read now: ${why}` };
  const said = postSay(s, post, ids);
  if (said?.route.kind === 'post' && !said.route.approve) return { ok: true, said, reason: `held on GitHub by ${said.login} (${said.url})` };
  return { ok: false, reason: `${how}, and the newest line that counts for this post is not a hold` };
}

/**
 * Verified mode (decision 0049, docs/autonomy.md "Verified mode"): a human decision counts only
 * when GitHub attests it came from a login listed in lodestar.yaml.
 *
 *   humans:
 *     github: [octocat]        # the logins that count as the human
 *     verified: true           # opt-in; default false
 *     decisions_issue: 12      # where plan decisions are written as comments
 *     repository: owner/name   # the only GitHub repository evidence is read from (OPP-0136)
 *
 * Off (no `humans:` key, or `verified: false`), nothing here runs and no GitHub call is made: every
 * check behaves as before. On, a bus identity with the human role passes no check (`decidingHumans`
 * is empty, `deciderOf` treats it as an agent), and the plan and merge checks read GitHub instead.
 * Evidence that can't be read counts as missing, never as granted, and it never falls back to bus
 * identities.
 *
 * Everything that reads GitHub goes through a `Fetcher` (REST) or a `Graphql` client (comment
 * deletions), so tests use fixtures only. The evidence functions are pure over what was fetched.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { humansOf, type Agent } from '../bus/agents.ts';
import type { BusView } from '../bus/bus.ts';
import type { Message } from '../bus/messages.ts';
import { api } from '../github.ts';
import { git } from '../git.ts';
import { APPROVE, DELETED_DECISION_ID, type Policy, type Verdict } from './policy.ts';
import { holdHoursFor, type PublishConfig } from '../publish/config.ts';
import { linesOf, oneLineText, PLAN_LINE } from './routes.ts';

const CONFIG = 'lodestar.yaml';

/** A GitHub login: letters, digits and single dashes, at most 39 characters. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const Login = z.string().regex(LOGIN, 'is not a GitHub login');

/** A GitHub repository name: letters, digits, `.`, `_` and `-`, at most 100 characters, never `.` or `..`. */
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** `owner/name`, strictly: the owner a GitHub login, exactly one slash, the name a repository name. */
export function isRepositorySlug(s: string): boolean {
  const parts = s.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts as [string, string];
  return LOGIN.test(owner) && REPO_NAME.test(name) && name !== '.' && name !== '..';
}

const Repository = z.string().refine(isRepositorySlug, 'is not a GitHub repository (owner/name)');

export const HumansSettings = z
  .object({
    github: z.array(Login).default([]),
    verified: z.boolean().default(false),
    decisions_issue: z.number().int().positive().optional(),
    repository: Repository.optional(),
  })
  .strict();
export type HumansSettings = z.infer<typeof HumansSettings>;

/** Verified mode, switched on: the listed logins (lowercase: GitHub logins ignore case). */
export interface VerifiedConfig {
  logins: Set<string>;
  decisionsIssue?: number;
  /** `humans.repository`: the pinned `owner/name`, as written. */
  repository?: string;
}

/** The `humans:` key of lodestar.yaml, or null without one. Throws, saying why, when it is invalid. */
export function humansSettings(repo: string): HumansSettings | null {
  const file = join(repo, CONFIG);
  if (!existsSync(file)) return null;
  const doc = YAML.parse(readFileSync(file, 'utf8')) as { humans?: unknown } | null;
  if (doc?.humans === undefined) return null;
  return parseHumans(doc.humans);
}

export function parseHumans(raw: unknown): HumansSettings {
  const parsed = HumansSettings.safeParse(raw);
  if (!parsed.success) throw new Error(`${CONFIG}: humans is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
  if (parsed.data.verified && !parsed.data.github.length) {
    throw new Error(`${CONFIG}: humans.verified is true but humans.github lists no login, so no human could decide anything. List the GitHub logins that count as the human, or set verified: false`);
  }
  return parsed.data;
}

function toVerified(s: HumansSettings | null): VerifiedConfig | null {
  if (!s?.verified) return null;
  return {
    logins: new Set(s.github.map((l) => l.toLowerCase())),
    ...(s.decisions_issue ? { decisionsIssue: s.decisions_issue } : {}),
    ...(s.repository ? { repository: s.repository } : {}),
  };
}

/** Verified mode's settings when it is on in this checkout, else null. */
export function verifiedConfig(repo: string): VerifiedConfig | null {
  return toVerified(humansSettings(repo));
}

/**
 * lodestar.yaml on main: its text, null when main has none, or why main could not be read.
 * `stale` says why main was read from an earlier fetch instead of a fresh one.
 */
export type MainConfig = { text: string | null; stale?: string } | { error: string };

/**
 * Fetch main and read its lodestar.yaml. When the fetch fails (offline, or a sibling worktree's
 * fetch holds the ref lock), read the last fetched `refs/remotes/<remote>/main` instead: a stale
 * main is still main. Only when no such ref exists is main unknown. Never reads the checkout, and
 * never throws: a failure is returned as `error`.
 */
export function readMainConfig(repo: string): MainConfig {
  const remote = process.env.LODESTAR_REMOTE ?? 'origin';
  const ref = `refs/remotes/${remote}/main`;
  let stale: string | undefined;
  try {
    git(repo, ['fetch', '--quiet', remote, `+refs/heads/main:${ref}`]);
  } catch (e) {
    stale = oneLineText((e as Error).message);
  }
  try {
    git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch {
    return { error: stale ? `main could not be fetched (${stale}) and it was never fetched before (no ${ref})` : `${ref} does not resolve` };
  }
  try {
    const listed = git(repo, ['ls-tree', '--name-only', ref, '--', CONFIG]);
    return { text: listed ? git(repo, ['show', `${ref}:${CONFIG}`], { raw: true }) : null, ...(stale ? { stale } : {}) };
  } catch (e) {
    return { error: oneLineText((e as Error).message) };
  }
}

/**
 * Verified mode as a check that decides a human's say must see it: from lodestar.yaml on main, so a
 * branch can't switch it off for itself, and the stricter of main and the checkout otherwise.
 *  - main on: main's settings (its logins and decisions issue), whatever the checkout says.
 *  - main off or without the key: the checkout's, so turning it on locally only makes checks stricter.
 *  - main unknown (never fetched, and the fetch fails): throws, saying why. The checkout never
 *    decides in main's place, since a branch could turn verified mode off for itself that way.
 * Main as last fetched counts as main (`readMainConfig`), so a failed fetch alone doesn't refuse.
 * An invalid `humans:` on main throws: no check is decided from a config nobody can read.
 */
export function effectiveVerified(local: () => VerifiedConfig | null, main: MainConfig): VerifiedConfig | null {
  if ('error' in main) {
    throw new Error(`${CONFIG} on main can't be read (${oneLineText(main.error, 400)}), so whether verified mode is on is unknown and the check refuses. Fetch main from the remote (git fetch) and run it again`);
  }
  if (main.text !== null) {
    let doc: { humans?: unknown } | null;
    try {
      doc = YAML.parse(main.text) as { humans?: unknown } | null;
    } catch (e) {
      throw new Error(`${CONFIG} on main can't be parsed (${oneLineText((e as Error).message)}), so whether verified mode is on is unknown`);
    }
    const onMain = doc?.humans === undefined ? null : toVerified(parseHumans(doc.humans));
    if (onMain) return onMain;
  }
  return local();
}

/** `effectiveVerified` for this repo: main fetched from the remote (or as last fetched); throws when main is unknown. */
export function verifiedAtMain(repo: string): VerifiedConfig | null {
  return effectiveVerified(() => verifiedConfig(repo), readMainConfig(repo));
}

/**
 * Who counts as a human where a check is decided: the bus's human identities, or nobody in
 * verified mode. Only check-deciding call sites use this; a claim's staleness (decision 0043),
 * presence and display keep `humansOf`.
 */
export function decidingHumans(repo: string, view: BusView | null, cfg: VerifiedConfig | null = verifiedConfig(repo)): Set<string> {
  return cfg ? new Set() : humansOf(view);
}

/** In verified mode a bus identity with the human role acts as an agent where a check is decided. */
export function deciderOf<A extends Pick<Agent, 'role'>>(repo: string, agent: A, cfg: VerifiedConfig | null = verifiedConfig(repo)): A {
  return agent.role === 'human' && cfg ? { ...agent, role: 'builder' } : agent;
}

export const VERIFIED_NOTE =
  `verified mode is on (humans.verified in ${CONFIG}): a bus identity with the human role passes no check, and a human decides on GitHub as a listed login`;

/** Appends why to a refusal in verified mode; leaves everything else alone. */
export function withVerifiedNote(repo: string, v: Verdict, what?: string): Verdict {
  if (v.ok || !verifiedConfig(repo)) return v;
  return { ok: false, reason: `${v.reason}. ${VERIFIED_NOTE}${what ? `; ${what}` : ''}` };
}

/** A decision that has no GitHub route yet in verified mode (follow-up OPP-0149; decision 0070 routed the rest). */
export function noGithubRouteYet(what: string): string {
  return `${VERIFIED_NOTE}. ${what} has no GitHub route yet (OPP-0149), so it can't be decided while verified mode is on: set humans.verified: false in ${CONFIG} on main (a PR a listed login approves) to decide it on the bus`;
}

// ---------------------------------------------------------------------------------------------
// Reading GitHub

/** GET a REST path (relative to api.github.com). Throws on any failure. */
export type Fetcher = (path: string) => Promise<unknown>;

export const liveFetcher = (token: string): Fetcher => (path) => api(token, path);

/** The most pages any GitHub list read follows, REST or GraphQL; more is a failed read. */
export const MAX_PAGES = 20;

/** GET every page of a list endpoint through `fetch`. */
async function pages<T>(fetch: Fetcher, path: string, max = MAX_PAGES): Promise<T[]> {
  const all: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= max; page++) {
    const items = (await fetch(`${path}${sep}per_page=100&page=${page}`)) as T[];
    if (!Array.isArray(items)) throw new Error(`GitHub ${path}: not a list`);
    all.push(...items);
    if (items.length < 100) return all;
  }
  throw new Error(`GitHub ${path}: more than ${max * 100} entries`);
}

export interface Comment {
  id: number;
  login: string;
  body: string;
  createdAt: string;
  /**
   * Changed after it was posted, or with no proof it wasn't. Anyone with write access can edit any
   * comment and it keeps its author's login, so an edited comment never approves; an objection in
   * it still stops (a veto that may be forged only stops more).
   */
  edited: boolean;
}

export interface PrReview {
  /** GitHub's review id, which a `review_dismissed` event names. */
  id: number;
  login: string;
  state: string;
  commitId: string;
  submittedAt: string;
}

const iso = (t: string) => new Date(t).toISOString();

export async function issueComments(fetch: Fetcher, slug: string, n: number): Promise<Comment[]> {
  type Raw = { id: number; user?: { login?: string } | null; body?: string | null; created_at: string; updated_at?: string | null };
  return (await pages<Raw>(fetch, `/repos/${slug}/issues/${n}/comments`))
    .filter((c) => typeof c.user?.login === 'string' && typeof c.created_at === 'string' && !Number.isNaN(Date.parse(c.created_at)))
    .map((c) => ({
      id: c.id,
      login: c.user!.login!,
      body: c.body ?? '',
      createdAt: iso(c.created_at),
      edited: typeof c.updated_at !== 'string' || Date.parse(c.updated_at) !== Date.parse(c.created_at),
    }));
}

/**
 * Reviews are counted by state only. A review's body can be edited but its state can't (dismissing
 * it makes it DISMISSED, which `mergeHumans` still counts as a veto when it was one: decision 0068),
 * so reviews need no edit check.
 */

export async function prReviews(fetch: Fetcher, slug: string, n: number): Promise<PrReview[]> {
  type Raw = { id: number; user?: { login?: string } | null; state: string; commit_id: string; submitted_at?: string | null };
  return (await pages<Raw>(fetch, `/repos/${slug}/pulls/${n}/reviews`))
    .filter((r) => typeof r.user?.login === 'string' && typeof r.submitted_at === 'string' && !Number.isNaN(Date.parse(r.submitted_at)))
    .map((r) => ({ id: r.id, login: r.user!.login!, state: r.state, commitId: r.commit_id, submittedAt: iso(r.submitted_at!) }));
}

/**
 * What each dismissed review was before it was dismissed: review id to its original state,
 * lowercase (`changes_requested`, `approved`, `commented`), from the `review_dismissed` events of
 * `/issues/N/events`. A dismissed review keeps only `state: DISMISSED` in the reviews list; this
 * event is the one place that still says it was a veto. An event in an unexpected shape is skipped,
 * so its review counts as unknown, which `mergeHumans` treats as a veto.
 */
export async function dismissedReviews(fetch: Fetcher, slug: string, n: number): Promise<Map<number, string>> {
  type Raw = { event?: string; dismissed_review?: { review_id?: unknown; state?: unknown } | null };
  const out = new Map<number, string>();
  for (const e of await pages<Raw>(fetch, `/repos/${slug}/issues/${n}/events`)) {
    if (e?.event !== 'review_dismissed') continue;
    const id = e.dismissed_review?.review_id;
    const state = e.dismissed_review?.state;
    if (typeof id === 'number' && typeof state === 'string') out.set(id, state.toLowerCase());
  }
  return out;
}

/**
 * A GraphQL query against GitHub: one constant query text, every value in `variables`. Resolves to
 * the whole answer (`data` and any `errors`); throws when the request fails.
 */
export type Graphql = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

export const liveGraphql = (token: string): Graphql => (query, variables) =>
  api(token, '/graphql', { method: 'POST', body: JSON.stringify({ query, variables }), headers: { 'content-type': 'application/json' } });

/** A comment on an issue or PR that someone deleted. GitHub keeps who wrote it and when it went, never its text. */
export interface DeletedComment {
  /** The deleted comment's author, lowercase; null when GitHub doesn't say (a deleted account, say). */
  login: string | null;
  /** When it was deleted. */
  at: string;
  /** Who deleted it, when GitHub says. */
  actor: string | null;
}

/**
 * The comment deletions on issue or PR `number`. GitHub's REST API records none; GraphQL's
 * `CommentDeletedEvent` does. The query is this one constant: owner, name, number and cursor are
 * variables only. `issueOrPullRequest` serves both an issue and a PR.
 */
export const DELETED_COMMENTS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      ... on Issue {
        timelineItems(itemTypes: [COMMENT_DELETED_EVENT], first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { __typename ... on CommentDeletedEvent { createdAt actor { login } deletedCommentAuthor { login } } }
        }
      }
      ... on PullRequest {
        timelineItems(itemTypes: [COMMENT_DELETED_EVENT], first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { __typename ... on CommentDeletedEvent { createdAt actor { login } deletedCommentAuthor { login } } }
        }
      }
    }
  }
}`;

const GRAPHQL_FIX = 'the token needs read access to issues and pull requests';

/**
 * Every comment deletion on `number`, through `gql`. Anything but a clean answer is a failed read
 * and throws, never "no deletions": an `errors` array, a missing or null `data`, `repository` or
 * `issueOrPullRequest`, a node in an unexpected shape or with an unreadable time, a page without
 * its `pageInfo`, or more than `MAX_PAGES` pages. The message names GraphQL and the likely fix.
 */
export async function deletedComments(gql: Graphql, slug: string, number: number): Promise<DeletedComment[]> {
  const [owner, name] = slug.split('/');
  const fail = (why: string): never => {
    throw new Error(`GitHub GraphQL (deleted comments on #${number}): ${oneLineText(why)}; ${GRAPHQL_FIX}`);
  };
  const out: DeletedComment[] = [];
  let cursor: string | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    let got: unknown;
    try {
      got = await gql(DELETED_COMMENTS_QUERY, { owner, name, number, cursor });
    } catch (e) {
      return fail((e as Error).message);
    }
    const answer = got as { data?: unknown; errors?: unknown } | null;
    if (!answer || typeof answer !== 'object') return fail('no answer');
    if (answer.errors !== undefined && answer.errors !== null) {
      const first = Array.isArray(answer.errors) ? (answer.errors[0] as { message?: unknown } | undefined)?.message : undefined;
      return fail(`errors: ${typeof first === 'string' ? first : 'unreadable'}`);
    }
    const item = (answer.data as { repository?: { issueOrPullRequest?: unknown } | null } | null | undefined)?.repository?.issueOrPullRequest;
    if (!item || typeof item !== 'object') return fail('no such issue or pull request in the answer');
    const timeline = (item as { timelineItems?: { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }; nodes?: unknown } }).timelineItems;
    if (!timeline || !Array.isArray(timeline.nodes) || typeof timeline.pageInfo?.hasNextPage !== 'boolean') return fail('the timeline is not in the expected shape');
    for (const n of timeline.nodes as unknown[]) {
      const node = n as { __typename?: unknown; createdAt?: unknown; actor?: unknown; deletedCommentAuthor?: unknown } | null;
      const who = (v: unknown): string | null | undefined => (v === null ? null : typeof (v as { login?: unknown })?.login === 'string' ? (v as { login: string }).login : undefined);
      const author = who(node?.deletedCommentAuthor);
      const actor = who(node?.actor);
      if (node?.__typename !== 'CommentDeletedEvent' || typeof node.createdAt !== 'string' || Number.isNaN(Date.parse(node.createdAt)) || author === undefined || actor === undefined) {
        return fail('a deletion event is not in the expected shape');
      }
      out.push({ login: author === null ? null : author.toLowerCase(), at: iso(node.createdAt), actor });
    }
    if (!timeline.pageInfo.hasNextPage) return out;
    if (typeof timeline.pageInfo.endCursor !== 'string') return fail('a next page without a cursor');
    cursor = timeline.pageInfo.endCursor;
  }
  return fail(`more than ${MAX_PAGES} pages of deletions`);
}

/** lodestar.yaml at `ref`, or null when the file is not there. */
export async function configAt(fetch: Fetcher, slug: string, ref: string): Promise<string | null> {
  try {
    const raw = (await fetch(`/repos/${slug}/contents/${CONFIG}?ref=${encodeURIComponent(ref)}`)) as { content?: string; encoding?: string };
    if (raw?.encoding !== 'base64' || typeof raw.content !== 'string') throw new Error(`GitHub contents of ${CONFIG}@${ref}: unexpected shape`);
    return Buffer.from(raw.content, 'base64').toString('utf8');
  } catch (e) {
    if (/: 404\b/.test((e as Error).message)) return null;
    throw e;
  }
}

/** The commit a PR's head branched from main at. */
export async function mergeBase(fetch: Fetcher, slug: string, base: string, head: string): Promise<string> {
  const raw = (await fetch(`/repos/${slug}/compare/${encodeURIComponent(base)}...${head}`)) as { merge_base_commit?: { sha?: string } };
  const sha = raw?.merge_base_commit?.sha;
  if (typeof sha !== 'string') throw new Error('GitHub compare: no merge base');
  return sha;
}

export { oneLineText };

export type Access =
  | { state: 'ok'; fetch: Fetcher; graphql: Graphql; slug: string; logins: Set<string>; decisionsIssue?: number }
  /** GitHub can be read, but the token belongs to a listed login: approvals written with it prove nothing. */
  | { state: 'shared'; fetch: Fetcher; graphql: Graphql; slug: string; logins: Set<string>; decisionsIssue?: number; reason: string }
  | { state: 'missing'; reason: string };

/** GitHub App installation tokens (Actions' GITHUB_TOKEN among them) start with this, case-sensitively. */
const APP_TOKEN_PREFIX = 'ghs_';
/** The call that proves an installation token: only an App installation can list its repositories here. */
const APP_PROBE = '/installation/repositories?per_page=1';

export function sharedCredentialReason(login: string): string {
  return `agents use the GitHub account ${oneLineText(login, 39)}, which is listed under humans.github, so anything they write on GitHub looks like the human's and verified evidence is refused. Give agents their own account (a bot user or a GitHub App token), or set humans.verified: false in ${CONFIG}`;
}

/**
 * Where the GitHub repository was seen (`githubSlugSources`): GITHUB_REPOSITORY (null when unset or
 * empty) and the remote lodestar reads main from (`LODESTAR_REMOTE`, default origin), parsed as a
 * GitHub `owner/name` (null when it is missing or not on GitHub).
 */
export interface SlugSources {
  env?: string | null;
  origin?: string | null;
  remote?: string;
}

export interface EvidenceEnv {
  token?: string;
  /** The repository as `githubSlug` gives it. Ignored when `seen` is given; otherwise read as GITHUB_REPOSITORY. */
  slug?: string | null;
  seen?: SlugSources;
  fetcher?: (token: string) => Fetcher;
  /** GitHub's GraphQL API, for comment deletions (OPP-0132). Tests inject fixtures here. */
  graphql?: (token: string) => Graphql;
}

/**
 * The repository GitHub evidence is read from (OPP-0136).
 *  - `humans.repository` pinned: the pin, for every read. GITHUB_REPOSITORY or the remote naming
 *    any other repository (compared ignoring case, nothing else normalised) is `missing`, saying
 *    which disagreed. A remote that is absent or not on GitHub names no repository.
 *  - no pin: GITHUB_REPOSITORY, then the remote, as `githubSlug` does; neither is `unknown`.
 * Pure: makes no call. `openEvidence` runs it before the token check and any GitHub read; an
 * `unknown` repository is reported after the token check, as before a pin existed.
 */
export function evidenceRepo(
  cfg: Pick<VerifiedConfig, 'repository'>,
  seen: SlugSources,
): { state: 'ok'; slug: string } | { state: 'unknown'; reason: string } | { state: 'missing'; reason: string } {
  const env = seen.env || null;
  const origin = seen.origin || null;
  const pin = cfg.repository;
  if (!pin) {
    const slug = env ?? origin;
    return slug ? { state: 'ok', slug } : { state: 'unknown', reason: 'the GitHub repository is unknown (no GitHub origin, no GITHUB_REPOSITORY), so GitHub evidence counts as missing' };
  }
  const differs = (v: string | null) => v !== null && v.toLowerCase() !== pin.toLowerCase();
  const remote = oneLineText(seen.remote ?? 'origin', 100);
  const say = (source: string, value: string, fix: string) => ({
    state: 'missing' as const,
    reason: `humans.repository pins ${pin} in ${CONFIG}, but ${source} names ${oneLineText(value, 200)}, so GitHub evidence is not read and counts as missing. ${fix}`,
  });
  if (differs(env)) return say('GITHUB_REPOSITORY', env!, `Correct GITHUB_REPOSITORY to ${pin} (or unset it)`);
  if (differs(origin)) return say(`the remote ${remote}`, origin!, `Point LODESTAR_REMOTE at a remote for ${pin} (a fork clone whose origin is the fork needs this), or correct the remote ${remote}`);
  return { state: 'ok', slug: pin };
}

/** The `lodestar autonomy` warning when verified mode is on without a pinned repository, else null. */
export function repositoryPinWarning(cfg: VerifiedConfig | null): string | null {
  if (!cfg || cfg.repository) return null;
  return `WARNING: humans.repository is not set in ${CONFIG}, so GitHub evidence is read from whichever repository GITHUB_REPOSITORY or the origin remote names. Pin it (humans.repository: owner/name) on main`;
}

/**
 * Open GitHub for verified evidence: a token, the repo, and who the token acts as. The repository
 * is settled before any token is sent to GitHub.
 *  - A token starting `ghs_` is a GitHub App installation token (Actions' GITHUB_TOKEN is one). It
 *    is confirmed with `GET /installation/repositories`, never `GET /user`, which it can't call. An
 *    App writes as `<app>[bot]`, which `Login` rejects, so it is never a listed login: `ok`. A probe
 *    that fails or answers in the wrong shape is `missing`, with no fallback, so a user token with
 *    `ghs_` pasted in front can't pass.
 *  - Every other token (classic and fine-grained PATs, OAuth and user-to-server tokens) is read with
 *    `GET /user`. A token whose login is listed is shared with the human (decision 0002 shares
 *    credentials): its evidence is `shared`, and nothing it could have written counts as the human's.
 */
export async function openEvidence(cfg: VerifiedConfig, env: EvidenceEnv): Promise<Access> {
  const repo = evidenceRepo(cfg, env.seen ?? { env: env.slug ?? null });
  if (repo.state === 'missing') return repo;
  if (!env.token) return { state: 'missing', reason: 'no GITHUB_TOKEN is set, so GitHub evidence of a human decision cannot be read and counts as missing' };
  if (repo.state === 'unknown') return { state: 'missing', reason: repo.reason };
  const fetch = (env.fetcher ?? liveFetcher)(env.token);
  const graphql = (env.graphql ?? liveGraphql)(env.token);
  const base = { fetch, graphql, slug: repo.slug, logins: cfg.logins, ...(cfg.decisionsIssue ? { decisionsIssue: cfg.decisionsIssue } : {}) };
  if (env.token.startsWith(APP_TOKEN_PREFIX)) {
    try {
      const got = (await fetch(APP_PROBE)) as { total_count?: unknown; repositories?: unknown };
      if (typeof got?.total_count !== 'number' || !Array.isArray(got.repositories)) throw new Error('the answer has no total_count and repositories list');
    } catch (e) {
      return { state: 'missing', reason: `the token looks like a GitHub App installation token (${APP_TOKEN_PREFIX}), but GET /installation/repositories failed (${oneLineText((e as Error).message)}), so evidence of a human decision counts as missing` };
    }
    return { state: 'ok', ...base };
  }
  let login: string;
  try {
    const me = (await fetch('/user')) as { login?: unknown };
    if (typeof me?.login !== 'string') throw new Error('GET /user returned no login');
    login = me.login;
  } catch (e) {
    return { state: 'missing', reason: `GitHub could not be read (${oneLineText((e as Error).message)}), so evidence of a human decision counts as missing` };
  }
  if (cfg.logins.has(login.toLowerCase())) return { state: 'shared', ...base, reason: sharedCredentialReason(login) };
  return { state: 'ok', ...base };
}

// ---------------------------------------------------------------------------------------------
// Evidence: pure functions over fetched data

/** `APPROVE`, tested after `oneLineText` strips hidden characters, in both the plan and the merge line. */
const APPROVED = APPROVE;
/** The id a GitHub login decides under: never a bus id, which has no colon. */
export const githubId = (login: string) => `github:${login.toLowerCase()}`;

/**
 * Plan decisions written as comments by listed logins: a line that starts `plan OPP-XXXX:`.
 * "Approved" after the colon approves; any other text is a no. Returned as `decision` messages from
 * `github:<login>`, so `planVerdict` settles them as it settles the bus's (newest wins, only
 * those after the plan count).
 */
export function planDecisions(comments: Comment[], logins: Set<string>, opp: string): Message[] {
  const out: Message[] = [];
  for (const c of comments) {
    if (!logins.has(c.login.toLowerCase())) continue;
    linesOf(c.body).forEach((line, i) => {
      const m = PLAN_LINE.exec(line);
      if (!m || m[1]!.toUpperCase() !== opp) return;
      const body = oneLineText(m[2]!);
      if (c.edited && APPROVED.test(body)) return; // an edited comment never approves
      out.push({ id: `github-comment-${c.id}-${i}`, from: githubId(c.login), to: [], kind: 'decision', opp, at: c.createdAt, body });
    });
  }
  return out;
}

/** Who a deleted comment's author is shown as when GitHub doesn't name one. Never a login (`Login` rejects spaces). */
export const UNKNOWN_AUTHOR = 'an unknown author';

/**
 * A deleted comment on the decisions issue (or `--issue N`) by a listed login, or by an author
 * GitHub doesn't name, as a "no" from that login at the deletion time (OPP-0132): its text is gone,
 * so it could have been `plan OPP-XXXX: <no>`. `planVerdict` settles it as any no (only after the
 * plan, newest wins), so a later `plan OPP-XXXX: Approved` from a listed login clears it. The body
 * is the refusal `planVerdict` shows for it (`DELETED_DECISION_ID`). Comments by other logins are
 * ignored.
 */
export function deletionDecisions(deletions: DeletedComment[], logins: Set<string>, opp: string, issue: number): Message[] {
  const out: Message[] = [];
  deletions.forEach((d, i) => {
    if (d.login !== null && !logins.has(d.login)) return;
    const by = d.login === null ? UNKNOWN_AUTHOR : oneLineText(d.login, 39);
    out.push({
      id: `${DELETED_DECISION_ID}${issue}-${i}`,
      from: d.login === null ? 'github:?' : githubId(d.login),
      to: [],
      kind: 'decision',
      opp,
      at: d.at,
      body: `a comment by ${by} on #${issue} was deleted at ${d.at} and could have been a no on this plan; a listed login can answer with \`plan ${opp}: Approved\` on #${issue}`,
    });
  });
  return out;
}

export interface MergeHumans {
  /** A listed login's newest verdict on the current head approves. */
  approvedBy?: string;
  /** A listed login's newest verdict on the current head objects (`UNKNOWN_AUTHOR` for a deleted comment whose author GitHub doesn't name). */
  objectedBy?: string;
  /** Why, when that objection is a deleted comment or a dismissed review rather than one still on GitHub. */
  why?: string;
}

/**
 * The human's say on PR `pr` at `head`, from listed logins only: a GitHub review on that commit
 * (APPROVED, CHANGES_REQUESTED), or a comment line `merge #N <sha>: Approved` whose sha (7 or more
 * hex digits) is a prefix of the head. Any other text after the colon objects. A login's newest
 * verdict on the head counts. GitHub doesn't let an account review its own PR, so the comment is
 * the human's route when the PR was opened from their account.
 */
export function mergeHumans(input: {
  pr: number;
  head: string;
  reviews: PrReview[];
  comments: Comment[];
  logins: Set<string>;
  /** Dismissed review id to its original state (`dismissedReviews`). A dismissed review not in it counts as a veto. */
  dismissed?: Map<number, string>;
  /** Comment deletions on this PR (`deletedComments`). */
  deletions?: DeletedComment[];
}): MergeHumans {
  const head = input.head.toLowerCase();
  const again = (who: string) => `${who} can approve the head again (a review on it, or a comment line \`merge #${input.pr} <head sha>: Approved\`)`;
  const events: { login: string; at: string; ok: boolean; why?: string }[] = [];
  for (const r of input.reviews) {
    const login = r.login.toLowerCase();
    if (!input.logins.has(login) || r.commitId.toLowerCase() !== head) continue;
    if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') events.push({ login, at: r.submittedAt, ok: r.state === 'APPROVED' });
    if (r.state === 'DISMISSED') {
      // A dismissed veto still stands; a dismissal GitHub gives no record of counts as one.
      const was = input.dismissed?.get(r.id);
      if (was !== undefined && was !== 'changes_requested') continue;
      const what = was === undefined ? 'a review GitHub has no dismissal record for (it may have requested changes)' : 'a changes-requested review';
      events.push({ login, at: r.submittedAt, ok: false, why: `${what} by ${login} on this head, submitted ${r.submittedAt}, was dismissed, and a dismissed veto still stands: ${again(login)}` });
    }
  }
  for (const d of input.deletions ?? []) {
    if (d.login === null) {
      events.push({ login: UNKNOWN_AUTHOR, at: d.at, ok: false, why: `a comment by ${UNKNOWN_AUTHOR} on #${input.pr} was deleted at ${d.at} and could have been a veto: ${again('any listed login')}` });
    } else if (input.logins.has(d.login)) {
      events.push({ login: d.login, at: d.at, ok: false, why: `a comment by ${d.login} on #${input.pr} was deleted at ${d.at} and could have been a veto: ${again(d.login)}` });
    }
  }
  for (const c of input.comments) {
    if (!input.logins.has(c.login.toLowerCase())) continue;
    for (const line of c.body.split(/\r?\n/)) {
      const m = /^merge #(\d+) ([0-9a-f]{7,40})\s*:(.*)$/i.exec(line);
      if (!m || Number(m[1]) !== input.pr || !head.startsWith(m[2]!.toLowerCase())) continue;
      const say = oneLineText(m[3]!);
      if (c.edited && APPROVED.test(say)) continue; // an edited comment never approves
      events.push({ login: c.login.toLowerCase(), at: c.createdAt, ok: APPROVED.test(say) });
    }
  }
  const sorted = events.sort((a, b) => a.at.localeCompare(b.at));
  const latest = new Map<string, (typeof events)[number]>();
  for (const e of sorted) latest.set(e.login, e);
  // A deletion with no author is no listed login's: any listed login's approval after it clears it.
  const unknown = latest.get(UNKNOWN_AUTHOR);
  if (unknown && sorted.some((e) => e.ok && e.at > unknown.at)) latest.delete(UNKNOWN_AUTHOR);
  const out: MergeHumans = {};
  for (const [login, e] of latest) {
    if (e.ok) out.approvedBy ??= login;
    else if (out.objectedBy === undefined) {
      out.objectedBy = login;
      if (e.why) out.why = e.why;
    }
  }
  return out;
}

/** The `humans:` and `autonomy:` keys that differ between two copies of lodestar.yaml. Unreadable counts as changed. */
export function guardedKeysChanged(before: string | null, after: string | null): string[] {
  const keys = (text: string | null): Record<string, string> | null => {
    if (text === null) return { humans: 'undefined', autonomy: 'undefined' };
    try {
      const doc = (YAML.parse(text) ?? {}) as Record<string, unknown>;
      if (typeof doc !== 'object' || Array.isArray(doc)) return null;
      return { humans: JSON.stringify(doc.humans), autonomy: JSON.stringify(doc.autonomy) };
    } catch {
      return null;
    }
  };
  const a = keys(before);
  const b = keys(after);
  if (!a || !b) return ['humans', 'autonomy'];
  return (['humans', 'autonomy'] as const).filter((k) => a[k] !== b[k]);
}

// ---------------------------------------------------------------------------------------------
// The two checks verified mode decides from GitHub in this slice

export interface PlanSource {
  /** Issue or PR number whose comments hold plan decisions (`--issue`/`--pr`, else humans.decisions_issue). */
  issue?: number;
}

/**
 * Human plan decisions from GitHub, or why there are none: the comment lines, and a "no" for each
 * deleted listed-login comment (`deletionDecisions`). `null` decisions mean the evidence is missing:
 * under `human` and `hold` the plan check then waits, under `auto` the agent path decides, except
 * when `unreadable` is set: GitHub could be read (access `ok`), there was a place to read, and a
 * read failed (the comments or the deletions). That could hide a "no", so the check waits at
 * every mode (decision 0068).
 */
export async function planEvidence(access: Access, opp: string, source: PlanSource): Promise<{ decisions: Message[] | null; reason?: string; unreadable?: true }> {
  if (access.state !== 'ok') return { decisions: null, reason: access.reason };
  const issue = source.issue ?? access.decisionsIssue;
  if (!issue) return { decisions: null, reason: `no place to read the human's plan decisions: set humans.decisions_issue in ${CONFIG}, or pass --issue N (a comment line \`plan ${opp}: Approved\` from a listed login)` };
  try {
    const [comments, deletions] = await Promise.all([issueComments(access.fetch, access.slug, issue), deletedComments(access.graphql, access.slug, issue)]);
    return { decisions: [...planDecisions(comments, access.logins, opp), ...deletionDecisions(deletions, access.logins, opp, issue)] };
  } catch (e) {
    return {
      decisions: null,
      unreadable: true,
      reason: `GitHub could not be read (${oneLineText((e as Error).message, 400)}), so the human's plan decision counts as missing, and since it could hide a no, the plan check waits at every mode`,
    };
  }
}

/**
 * Whether the verified plan check waits without settling anything, given what `planEvidence` read
 * and the plan mode: evidence missing under `human` or `hold`, or a failed read at any mode
 * (`unreadable`, decision 0068). Else null, and `planVerdict` decides.
 */
export function planWaits(got: { decisions: Message[] | null; reason?: string; unreadable?: true }, mode: 'human' | 'hold' | 'auto'): string | null {
  if (got.decisions) return null;
  if (mode !== 'auto' || got.unreadable) return `${got.reason}. ${VERIFIED_NOTE}; the plan check (${mode}) waits for it`;
  return null;
}

export interface MergeGitHub {
  humans: MergeHumans;
  /** Guarded lodestar.yaml keys the PR changes. */
  changed: string[];
  /** lodestar.yaml is on main's side but not found at the head: deleted, or a head GitHub can't serve here (a fork's). */
  headMissing?: boolean;
}

/** What GitHub says about merging PR `pr` at `head`; throws when it can't be read. */
export async function mergeEvidence(access: Exclude<Access, { state: 'missing' }>, pr: number, head: string, base = 'main'): Promise<MergeGitHub> {
  const [reviews, comments, from, dismissed, deletions] = await Promise.all([
    prReviews(access.fetch, access.slug, pr),
    issueComments(access.fetch, access.slug, pr),
    mergeBase(access.fetch, access.slug, base, head),
    dismissedReviews(access.fetch, access.slug, pr),
    deletedComments(access.graphql, access.slug, pr),
  ]);
  const [before, after] = await Promise.all([configAt(access.fetch, access.slug, from), configAt(access.fetch, access.slug, head)]);
  return {
    humans: mergeHumans({ pr, head, reviews, comments, logins: access.logins, dismissed, deletions }),
    changed: guardedKeysChanged(before, after),
    ...(before !== null && after === null ? { headMissing: true } : {}),
  };
}

/**
 * The merge check's human evidence in verified mode, for `mergeVerdict`, or a refusal.
 *  - GitHub unreadable: wait, whatever the mode (the veto and the PR's config change can't be seen).
 *  - A PR that changes `humans:` or `autonomy:` merges only with a listed login's approval.
 *  - Shared credentials: no approval counts, and a hold window can't pass (an objection could be
 *    hidden); an objection still stops the merge.
 */
export function mergeInputs(access: Access, mode: 'human' | 'hold' | 'auto', got: MergeGitHub | { error: string } | null): { humanApproved: boolean; humanObjected: boolean } | Verdict {
  if (access.state === 'missing') return { ok: false, reason: `${access.reason}; in verified mode the merge check reads the human's say from GitHub, so it waits` };
  if (!got || 'error' in got) return { ok: false, reason: `GitHub could not be read (${oneLineText(got?.error ?? 'no answer', 400)}), so the human's say on this PR is unknown and the merge check waits` };
  const trusted = access.state === 'ok';
  const humanApproved = trusted && !!got.humans.approvedBy;
  const humanObjected = !!got.humans.objectedBy;
  // A veto that was deleted or dismissed says so, and who can lift it.
  if (humanObjected && got.humans.why) return { ok: false, reason: got.humans.why };
  if (humanObjected) return { humanApproved: false, humanObjected: true };
  if (got.changed.length && !humanApproved) {
    const why = trusted ? `a listed login must approve it (a review, or a comment line \`merge #N <head sha>: Approved\`)` : access.reason;
    const unseen = got.headMissing ? ` (${CONFIG} was not found at the PR's head: the PR deletes it, or its head commit isn't in this repository, as with a PR from a fork, so its keys count as changed)` : '';
    return { ok: false, reason: `this PR changes ${got.changed.map((k) => `\`${k}:\``).join(' and ')} in ${CONFIG}${unseen}, which only the human changes in verified mode: ${why}` };
  }
  if (!trusted && mode !== 'auto') return { ok: false, reason: access.reason };
  return { humanApproved, humanObjected };
}

/**
 * The publish check in verified mode, as this checkout reads it. No bus identity decides a post as a
 * human here, and this check reads nothing from GitHub: a listed login's `post ID:` line is read by
 * the steered check (`steeredPublish`, decision 0050), which calls this one when it has nothing to
 * read. So no hold window may pass here: only a post with no hold at all goes through. Both
 * sentences are fixed words, true whether steering is inert, off on main, unread or shared.
 */
export function publishInVerified(repo: string, policy: Policy, config: PublishConfig, post: { kind?: string; channel: string }, v: Verdict): Verdict {
  if (!verifiedConfig(repo)) return v;
  if (!v.ok) return { ok: false, reason: `${v.reason}. ${VERIFIED_NOTE}; the only human say on a post that can count is a listed login's comment line on the decisions issue (humans.decisions_issue, decision 0050)` };
  const window = holdHoursFor(config, post);
  const held = policy.checks.publish === 'human' || (window === undefined ? policy.checks.publish === 'hold' : window > 0);
  if (!held) return v;
  return { ok: false, reason: `${VERIFIED_NOTE}. This post's hold window can't pass, because a human's objection to a post can't be read from GitHub yet in a way that makes silence count: that takes a decisions issue (humans.decisions_issue, decision 0050) read with an account agents don't share, and no bus identity counts as a human: set the publish check to auto with no hold, or humans.verified: false` };
}

/**
 * Who counts as a reviewer (docs/dispatch.md, decision 0067). Three keys in lodestar.yaml:
 *
 *   review:   { reviewers: any | issued }   # default any: any other agent's review counts, as before
 *   dispatch: { issuers: [ids], max_reviewers: N }
 *
 * `issued` makes the review gate and the plan check count only reviewers that a listed issuer
 * started through `lodestar dispatch`. All three keys are repo settings that change by a reviewed
 * PR: nothing on the bus can read or loosen them.
 *
 * The mode is never taken from one checkout alone. A branch under review could say `any`, so the
 * effective settings are the stricter of the working tree and the remote `main`: `issued` if
 * either says so, only issuers both list, the lower reviewer cap. Anything that can't be read is
 * `issued` with nobody able to issue (fail closed), never `any`: that includes a `main` that can
 * be neither fetched nor found from an earlier fetch. Only a remote that answers "there is no
 * main" leaves the working tree to speak alone.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { GitError, git } from '../git.ts';
import { CONFIG_FILE } from '../autonomy/policy.ts';

export const REVIEWER_MODES = ['any', 'issued'] as const;
export type ReviewerMode = (typeof REVIEWER_MODES)[number];

const AgentId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/);

const Review = z.object({ reviewers: z.enum(REVIEWER_MODES).optional() }).strict();

/** The two reviewer keys of `dispatch:`. The rest of that section is src/dispatch/config.ts. */
export const ReviewerDispatch = {
  /** Identities whose issuance records count. A human lists them; empty or missing: nobody. */
  issuers: z.array(AgentId).max(50).optional(),
  /** Most reviewer sessions at once. 0, the default, is off: its own opt-in, apart from max_agents. */
  max_reviewers: z.number().int().min(0).max(50).optional(),
};
const ReviewerKeys = z.looseObject(ReviewerDispatch);

export interface ReviewSettings {
  mode: ReviewerMode;
  /** Identities that may issue reviewers. Empty: nothing is issued and, under `issued`, no agent review counts. */
  issuers: string[];
  maxReviewers: number;
  /** Why the settings were read as stricter than written, if they were. */
  problems: string[];
  /**
   * Set by the caller when verified mode is on (decision 0049). It never changes who counts: it
   * only makes the text name the human exits that work there (`humanExits`).
   */
  verified?: boolean;
}

export const DEFAULT_REVIEW: ReviewSettings = { mode: 'any', issuers: [], maxReviewers: 0, problems: [] };
/** What an unreadable source is read as: `issued`, and nobody can issue. */
const CLOSED = (problem: string): ReviewSettings => ({ mode: 'issued', issuers: [], maxReviewers: 0, problems: [problem] });

const issues = (e: z.ZodError) => e.issues.map((i) => `${i.path.join('.')} ${i.message}`.trim()).join('; ');

/** Settings from the text of one lodestar.yaml (null: no file). Throws with every problem named. */
export function parseReviewSettings(text: string | null): ReviewSettings {
  if (text === null) return DEFAULT_REVIEW;
  const doc = YAML.parse(text) as { review?: unknown; dispatch?: unknown } | null;
  let mode: ReviewerMode = 'any';
  if (doc?.review !== undefined && doc.review !== null) {
    const parsed = Review.safeParse(doc.review);
    if (!parsed.success) throw new Error(`${CONFIG_FILE}: review is invalid: ${issues(parsed.error)}`);
    mode = parsed.data.reviewers ?? 'any';
  }
  let issuers: string[] = [];
  let maxReviewers = 0;
  if (doc?.dispatch !== undefined && doc.dispatch !== null) {
    const parsed = ReviewerKeys.safeParse(doc.dispatch);
    if (!parsed.success) throw new Error(`${CONFIG_FILE}: dispatch is invalid: ${issues(parsed.error)}`);
    issuers = [...new Set(parsed.data.issuers ?? [])];
    maxReviewers = parsed.data.max_reviewers ?? 0;
  }
  return { mode, issuers, maxReviewers, problems: [] };
}

function safely(where: string, read: () => string | null): ReviewSettings {
  try {
    return parseReviewSettings(read());
  } catch (e) {
    return CLOSED(`${where}: ${(e as Error).message.split('\n')[0]}`);
  }
}

/** This checkout's lodestar.yaml alone. Throws on an invalid key: `lodestar validate` reports it. */
export function loadReviewConfig(repo: string): ReviewSettings {
  const file = join(repo, CONFIG_FILE);
  return parseReviewSettings(existsSync(file) ? readFileSync(file, 'utf8') : null);
}

const REMOTE = process.env.LODESTAR_REMOTE ?? 'origin';
const MAIN_REF = 'refs/lodestar/main';

/** Thrown when `main` can be neither fetched nor read from an earlier fetch: nothing to compare with. */
class NoComparison extends Error {}

/**
 * lodestar.yaml on the remote `main`: its text, null when main has no such file, or undefined
 * when the remote answered that it has no `main` at all (a repo with no remote main yet) and
 * none was ever fetched. Any other failure to fetch (offline, no such remote, no access) falls
 * back to the last `main` this checkout fetched; with none cached it throws `NoComparison`, so
 * the caller fails closed instead of trusting the checkout alone.
 */
function mainConfigText(repo: string): string | null | undefined {
  let unreachable: string | null = null;
  try {
    git(repo, ['fetch', '--quiet', REMOTE, `+refs/heads/main:${MAIN_REF}`]);
  } catch (e) {
    // Only the remote saying "no such ref" means there is no main. Anything else is "could not ask".
    const noMain = e instanceof GitError && /couldn't find remote ref/i.test(e.stderr);
    // The git message is not kept: it can carry the remote's address, and this text reaches a public status.
    if (!noMain) unreachable = 'git fetch failed';
  }
  try {
    git(repo, ['rev-parse', '--verify', '--quiet', `${MAIN_REF}^{commit}`]);
  } catch {
    if (unreachable !== null) throw new NoComparison(unreachable);
    return undefined;
  }
  const names = git(repo, ['ls-tree', '--name-only', MAIN_REF, '--', CONFIG_FILE]);
  if (!names) return null;
  return git(repo, ['cat-file', '-p', `${MAIN_REF}:${CONFIG_FILE}`], { raw: true });
}

/** Named when `main` cannot be compared with: the cause, and that only a human's word passes meanwhile. */
export const NO_MAIN_PROBLEM =
  'main could not be fetched and no earlier copy is cached, so this checkout cannot be compared with main and is not trusted on its own: ' +
  'no agent approval counts until main can be read again (restore access to the remote and rerun), or a human approves';

/** The stricter of two sources, key by key. */
export function stricter(a: ReviewSettings, b: ReviewSettings): ReviewSettings {
  const both = new Set(b.issuers);
  return {
    mode: a.mode === 'issued' || b.mode === 'issued' ? 'issued' : 'any',
    issuers: a.issuers.filter((id) => both.has(id)),
    maxReviewers: Math.min(a.maxReviewers, b.maxReviewers),
    problems: [...a.problems, ...b.problems],
  };
}

/**
 * The settings the gate, the plan check and dispatch use: the stricter of this checkout's
 * lodestar.yaml and the one on the remote `main`. So a pull request that loosens `review.reviewers`,
 * `dispatch.issuers` or `dispatch.max_reviewers` is itself judged under what `main` says, and one
 * that tightens them is judged under the tighter value. Never throws: a source that can't be
 * read, or a `main` that can't be compared with, counts as `issued` with no issuers.
 */
export function reviewSettings(repo: string): ReviewSettings {
  const file = join(repo, CONFIG_FILE);
  const tree = safely('this checkout', () => (existsSync(file) ? readFileSync(file, 'utf8') : null));
  let main: string | null | undefined;
  try {
    main = mainConfigText(repo);
  } catch (e) {
    // Fail closed: without main the stricter-of-both comparison cannot be made, and a branch must not decide its own mode.
    if (e instanceof NoComparison) return stricter(tree, CLOSED(NO_MAIN_PROBLEM));
    return stricter(tree, CLOSED(`main: ${(e as Error).message.split('\n')[0]}`));
  }
  if (main === undefined) return tree;
  return stricter(tree, safely('main', () => main));
}

/** What a human can do when reviewers are issued and none arrives. Named wherever the gate waits. */
export const HUMAN_EXITS =
  'Ways out, all a human\'s: a human approves the head (`lodestar review submit --pr N --sha SHA --verdict approve` as a human), ' +
  'a human answers the plan with a decision starting "Approved", or a PR sets `review.reviewers` back to `any`.';

/**
 * The same exits in verified mode, where a bus identity with the human role counts as an agent
 * (decision 0049): the human's approval comes from a listed GitHub login. The PR that sets
 * `review.reviewers` back to `any` passes the gate by that approval too, so the human always has a way out.
 */
export const VERIFIED_HUMAN_EXITS =
  'Ways out, all a human\'s, and in verified mode only from a listed GitHub login (`humans.github`): it approves the head on GitHub ' +
  '(a review on the head, or a comment line `merge #N <head sha>: Approved`), it answers the plan with a comment line ' +
  '`plan OPP-XXXX: Approved`, or a PR sets `review.reviewers` back to `any` (approved on GitHub the same way).';

/** The human exits that work under these settings. */
export const humanExits = (s: Pick<ReviewSettings, 'verified'>): string => (s.verified ? VERIFIED_HUMAN_EXITS : HUMAN_EXITS);

/**
 * Why no reviewer can be issued with these settings, or null when one can. `maxAgents` is
 * `dispatch.max_agents`; the launch command lives on the dispatcher's machine and is not known here.
 */
export function cannotIssue(s: ReviewSettings, maxAgents: number): string | null {
  const why: string[] = [];
  if (s.problems.length) why.push(`the settings could not be read (${s.problems.join('; ')})`);
  if (maxAgents === 0) why.push('dispatch is off (`dispatch.max_agents` is 0)');
  if (s.issuers.length === 0) why.push('`dispatch.issuers` lists nobody on both this checkout and main');
  if (s.maxReviewers === 0) why.push('`dispatch.max_reviewers` is 0');
  return why.length ? why.join(', ') : null;
}

/** One line for `lodestar autonomy`, `status` and `review status`: which mode the repo is in. */
export function describeReviewers(s: ReviewSettings, maxAgents: number): string[] {
  if (s.mode === 'any') {
    return ['reviewers: any (a review from any agent other than the author counts; an author may launch the reviewer itself. docs/dispatch.md)'];
  }
  const out = [`reviewers: issued (only reviewers started by \`lodestar dispatch\` under a listed issuer count; issuers: ${s.issuers.join(', ') || 'none'}. docs/dispatch.md)`];
  const stuck = cannotIssue(s, maxAgents);
  if (stuck) out.push(`  NEEDS YOU: no reviewer can be issued: ${stuck}. ${humanExits(s)}`);
  return out;
}

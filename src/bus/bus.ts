/**
 * The bus: an orphan branch used as a shared, append-mostly key/value store
 * for agent coordination (claims, messages, id reservations, presence).
 *
 * Writes are optimistic transactions built with git plumbing, so they never
 * touch the caller's working tree or index:
 *   fetch bus tip -> run the change function against it -> commit on top ->
 *   push without force. A rejected push means someone else wrote first, so we
 *   refetch and re-run the change function against the new tip. Because the
 *   change function re-checks its preconditions every attempt, "create only if
 *   absent" is a true compare-and-swap: exactly one agent can win a claim.
 */
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { git, GitError } from '../git.ts';

export const BUS_BRANCH = process.env.LODESTAR_BUS_BRANCH ?? 'lodestar-bus';
const REMOTE = process.env.LODESTAR_REMOTE ?? 'origin';
const LOCAL_REF = `refs/lodestar/${BUS_BRANCH}`;

/** Thrown by a change function to abort a transaction without retrying. */
export class BusConflict extends Error {}

export type Change = { path: string; content: string } | { path: string; delete: true };

export class BusView {
  constructor(
    readonly repo: string,
    readonly commit: string | null,
  ) {}

  read(path: string): string | null {
    if (!this.commit) return null;
    try {
      return git(this.repo, ['cat-file', '-p', `${this.commit}:${path}`], { raw: true });
    } catch {
      return null;
    }
  }

  readJson<T>(path: string): T | null {
    const text = this.read(path);
    return text === null ? null : (JSON.parse(text) as T);
  }

  exists(path: string): boolean {
    return this.read(path) !== null;
  }

  /** Files under `dir` added between `since` (an earlier bus commit) and this view. */
  addedSince(since: string, dir: string): Set<string> | null {
    if (!this.commit) return new Set();
    try {
      return new Set(names(git(this.repo, ['diff', '-z', '--name-only', '--diff-filter=A', since, this.commit, '--', `${dir}/`], { raw: true })));
    } catch {
      return null; // unknown commit: caller treats everything as new
    }
  }

  /**
   * Paths of all files under `dir`, sorted. NUL-separated (`-z`), so a name git would otherwise
   * C-quote (non-ASCII bytes, `"`, tab, newline) comes back as it is and `read` can open it.
   */
  list(dir: string): string[] {
    if (!this.commit) return [];
    return names(git(this.repo, ['ls-tree', '-r', '-z', '--name-only', this.commit, '--', `${dir}/`], { raw: true })).sort();
  }
}

/** The paths in git's `-z` output: NUL-terminated and never quoted. */
const names = (out: string) => out.split('\0').filter(Boolean);

export interface Identity {
  name: string;
  email: string;
}

export function fetchBus(repo: string): BusView {
  try {
    git(repo, ['fetch', '--quiet', REMOTE, `+refs/heads/${BUS_BRANCH}:${LOCAL_REF}`]);
  } catch (e) {
    if (e instanceof GitError && /couldn't find remote ref/i.test(e.stderr)) {
      return new BusView(repo, null);
    }
    throw e;
  }
  return new BusView(repo, git(repo, ['rev-parse', LOCAL_REF]));
}

function buildCommit(
  repo: string,
  base: string | null,
  changes: Change[],
  message: string,
  who: Identity,
): string {
  const indexFile = join(tmpdir(), `lodestar-bus-index-${randomBytes(6).toString('hex')}`);
  const env = {
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: who.name,
    GIT_AUTHOR_EMAIL: who.email,
    GIT_COMMITTER_NAME: who.name,
    GIT_COMMITTER_EMAIL: who.email,
  };
  try {
    git(repo, base ? ['read-tree', base] : ['read-tree', '--empty'], { env });
    for (const change of changes) {
      if ('delete' in change) {
        git(repo, ['update-index', '--force-remove', '--', change.path], { env });
      } else {
        const blob = git(repo, ['hash-object', '-w', '--stdin'], { input: change.content });
        git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${change.path}`], { env });
      }
    }
    const tree = git(repo, ['write-tree'], { env });
    const parents = base ? ['-p', base] : [];
    return git(repo, ['commit-tree', tree, ...parents, '-m', message], { env });
  } finally {
    rmSync(indexFile, { force: true });
  }
}

/**
 * Did we lose a race (retry) or did the server refuse the push (don't)? Losing the
 * compare-and-swap shows up either as a client-side non-fast-forward or as the server failing
 * its own ref update; hook and protection refusals are permanent.
 */
export function isRetryable(stderr: string): boolean {
  if (/\[rejected\]|non-fast-forward|fetch first|stale info/i.test(stderr)) return true;
  return /remote rejected/i.test(stderr) && /failed to update ref|cannot lock ref|incorrect old value|is at [0-9a-f]+ but expected/i.test(stderr);
}

const isRejected = (e: unknown) => e instanceof GitError && isRetryable(e.stderr);

function sleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface TransactResult {
  view: BusView;
  changed: boolean;
}

/**
 * Apply `fn`'s changes to the bus atomically. `fn` may run several times (once
 * per attempt) and must be a pure function of the view it is given. Return an
 * empty array for a no-op, or throw BusConflict to abort.
 */
export function transact(
  repo: string,
  message: string,
  who: Identity,
  fn: (view: BusView) => Change[],
  { attempts = 12 }: { attempts?: number } = {},
): TransactResult {
  for (let attempt = 1; ; attempt++) {
    const view = fetchBus(repo);
    const changes = fn(view);
    if (changes.length === 0) return { view, changed: false };
    const commit = buildCommit(repo, view.commit, changes, message, who);
    try {
      git(repo, ['push', '--quiet', REMOTE, `${commit}:refs/heads/${BUS_BRANCH}`]);
    } catch (e) {
      if (!isRejected(e) || attempt >= attempts) throw e;
      sleep(Math.min(2000, 100 * 2 ** attempt) + Math.random() * 100);
      continue;
    }
    git(repo, ['update-ref', LOCAL_REF, commit]);
    return { view: new BusView(repo, commit), changed: true };
  }
}

import YAML from 'yaml';
import { git } from '../git.ts';
import { MATRIX_DIR } from './load.ts';

const REMOTE = process.env.LODESTAR_REMOTE ?? 'origin';

/**
 * An opportunity's status on the remote `main`: the durable record. A branch marking its own
 * item `done` (as every finishing PR does) doesn't make it done until merged. Returns null when
 * main or the file doesn't exist yet, i.e. nothing durable says it's closed.
 */
export function statusOnMain(repo: string, id: string): string | null {
  try {
    git(repo, ['fetch', '--quiet', REMOTE, `+refs/heads/main:refs/lodestar/main`]);
    const text = git(repo, ['cat-file', '-p', `refs/lodestar/main:${MATRIX_DIR}/${id}.yaml`], { raw: true });
    return (YAML.parse(text) as { status?: string }).status ?? null;
  } catch {
    return null;
  }
}

/** The matrix as the remote `main` has it. */
export interface MainMatrix {
  /** Every item with a file on main, by its file name: a file that does not parse is still on main. */
  ids: Set<string>;
  /** The ones done or rejected there. */
  closed: Set<string>;
}

/**
 * Which items are on the remote `main`, and which of them are closed there (one fetch). Null when
 * main cannot be fetched or listed: "main could not be read" is never "the item is not on main".
 */
export function matrixOnMain(repo: string): MainMatrix | null {
  let files: string[];
  try {
    git(repo, ['fetch', '--quiet', REMOTE, `+refs/heads/main:refs/lodestar/main`]);
    files = git(repo, ['ls-tree', '--name-only', `refs/lodestar/main`, '--', `${MATRIX_DIR}/`]).split('\n').filter((f) => f.endsWith('.yaml'));
  } catch {
    return null;
  }
  const idOf = (f: string) => f.replace(/^.*\//, '').replace(/\.yaml$/, '');
  const closed = new Set<string>();
  try {
    for (const f of files) {
      const status = (YAML.parse(git(repo, ['cat-file', '-p', `refs/lodestar/main:${f}`], { raw: true })) as { status?: string } | null)?.status;
      if (status === 'done' || status === 'rejected') closed.add(idOf(f));
    }
  } catch {
    // As `closedOnMain` always did: a file that cannot be read ends the list of closed items there.
  }
  return { ids: new Set(files.map(idOf)), closed };
}

/** Ids that are done or rejected on the remote `main` (one fetch). Empty if main can't be read. */
export function closedOnMain(repo: string): Set<string> {
  return matrixOnMain(repo)?.closed ?? new Set<string>();
}

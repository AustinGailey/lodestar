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

/** Ids that are done or rejected on the remote `main` (one fetch). Empty if main can't be read. */
export function closedOnMain(repo: string): Set<string> {
  const closed = new Set<string>();
  try {
    git(repo, ['fetch', '--quiet', REMOTE, `+refs/heads/main:refs/lodestar/main`]);
    const files = git(repo, ['ls-tree', '--name-only', `refs/lodestar/main`, '--', `${MATRIX_DIR}/`]).split('\n').filter((f) => f.endsWith('.yaml'));
    for (const f of files) {
      const status = (YAML.parse(git(repo, ['cat-file', '-p', `refs/lodestar/main:${f}`], { raw: true })) as { status?: string } | null)?.status;
      if (status === 'done' || status === 'rejected') closed.add(f.replace(/^.*\//, '').replace(/\.yaml$/, ''));
    }
  } catch {
    // no main yet: nothing is durably closed
  }
  return closed;
}

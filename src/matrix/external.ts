/**
 * Resolving cross-repo dependencies (decision 0021, docs/portfolio.md): for every
 * `project/OPP-NNNN` in a `depends_on`, read that item from the project's own repo and say whether
 * it is done.
 *
 * It fails closed. Only a file that was read, parses as an item, carries the id asked for and has
 * `status: done` meets a dependency. Every other outcome has a status of its own and blocks.
 *
 * Another project's objects never enter this repo: each project is fetched into a throwaway bare
 * repo in the temp dir, removed before this returns, so a read-only command writes no refs here and
 * a private project leaves nothing in a public clone. No message carries a project's `repo` or
 * `path`: every failure is the project id plus a status.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { git } from '../git.ts';
import { isQualified, parseRef, type ExternalDeps, type ExternalStatus } from './ids.ts';
import { dirProblem, indexIsExposed, loadIndex, refProblem, repoProblem, type IndexLookup, type IndexOptions, type Project } from './index.ts';
import { Opportunity } from './schema.ts';

/** How long one project's fetch may take before it counts as unreachable. */
export const FETCH_TIMEOUT_MS = 30_000;

/** Every distinct cross-repo reference in the matrix, in order of first use. */
export function qualifiedDeps(opps: Pick<Opportunity, 'depends_on'>[]): string[] {
  return [...new Set(opps.flatMap((o) => o.depends_on.filter(isQualified)))];
}

/** The raw text of each asked-for item file in one project (null: no such file), or null when the project cannot be read. */
export type ProjectReader = (project: Project, ids: string[]) => Map<string, string | null> | null;

/** The arguments of the one fetch made per project. Exported so a test can hold them to the rules. */
export function fetchArgs(project: Pick<Project, 'repo' | 'matrix'>): string[] {
  return [
    // git's command-running transports stay off whatever the user's config says.
    '-c', 'protocol.ext.allow=never',
    '-c', 'protocol.fd.allow=never',
    'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth', '1',
    '--', project.repo, project.matrix.ref,
  ];
}

/**
 * Reads item files from a project's repo with one shallow fetch into a throwaway bare repo. The
 * index schema already refuses unsafe values; they are checked again here, at the call, so a
 * `Project` built any other way cannot reach git either. Never throws and never reports why: a git
 * error quotes the URL, so the caller learns only "could not be read".
 */
export const gitReader: ProjectReader = (project, ids) => {
  if (repoProblem(project.repo) || refProblem(project.matrix.ref) || dirProblem(project.matrix.dir)) return null;
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(tmpdir(), 'lodestar-project-'));
    const bare = join(scratch, 'repo.git');
    git(scratch, ['init', '--quiet', '--bare', bare]);
    const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
    // ssh must not stop to ask for a passphrase or a host key either, unless the user chose their own ssh command.
    if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -oBatchMode=yes';
    git(bare, fetchArgs(project), { env, timeout: FETCH_TIMEOUT_MS });
    const out = new Map<string, string | null>();
    for (const id of ids) {
      if (!/^OPP-\d{4}$/.test(id)) continue;
      const blob = `FETCH_HEAD:${project.matrix.dir}/${id}.yaml`;
      try {
        out.set(id, git(bare, ['cat-file', 'blob', blob], { raw: true }));
      } catch {
        out.set(id, null);
      }
    }
    return out;
  } catch {
    return null;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
};

/** What one item file says. Anything that is not a valid item with the id asked for is `invalid`, never done. */
export function statusOfFile(text: string, id: string): ExternalStatus {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch {
    return 'invalid';
  }
  const parsed = Opportunity.safeParse(raw);
  if (!parsed.success || parsed.data.id !== id) return 'invalid';
  return parsed.data.status === 'done' ? 'done' : 'open';
}

export interface Resolution {
  /** Every cross-repo reference in the matrix and what it resolved to. Empty when there are none. */
  statuses: Map<string, ExternalStatus>;
  /** Null: the matrix has no cross-repo dependency, so the index was never looked for. */
  lookup: IndexLookup | null;
  /** For the person running the command (stderr). Project ids and statuses only. */
  warnings: string[];
}

export interface ResolveOptions extends IndexOptions {
  /** This checkout, to warn when the index file sits inside it and git does not ignore it. */
  repo?: string;
  reader?: ProjectReader;
}

/**
 * Resolves every cross-repo dependency of `opps`. A matrix with none returns at once: it never
 * looks for the index and runs no git command. One fetch per project that is referenced.
 */
export function resolveExternal(opps: Pick<Opportunity, 'depends_on'>[], opts: ResolveOptions = {}): Resolution {
  const refs = qualifiedDeps(opps);
  const statuses = new Map<string, ExternalStatus>();
  if (!refs.length) return { statuses, lookup: null, warnings: [] };

  const lookup = loadIndex(opts);
  const warnings: string[] = [];
  if (lookup.kind !== 'ok') {
    for (const ref of refs) statuses.set(ref, lookup.kind === 'none' ? 'no-index' : 'bad-index');
    if (lookup.kind === 'error') warnings.push(lookup.message);
    return { statuses, lookup, warnings };
  }
  if (opts.repo && indexIsExposed(opts.repo, lookup.location.file)) {
    warnings.push('the portfolio index is inside this work tree and git does not ignore it: move it out of the repo or ignore it, so that it is never committed');
  }

  const byProject = new Map<string, string[]>();
  for (const ref of refs) {
    const { project, id } = parseRef(ref) as { project: string; id: string };
    byProject.set(project, [...(byProject.get(project) ?? []), id]);
  }
  const read = opts.reader ?? gitReader;
  for (const [id, items] of byProject) {
    const project = lookup.index.projects.find((p) => p.id === id);
    let files: Map<string, string | null> | null = null;
    if (project) {
      try {
        files = read(project, items);
      } catch {
        files = null;
      }
    }
    for (const item of items) {
      const text = files?.get(item);
      statuses.set(`${id}/${item}`, !project ? 'unknown-project' : !files ? 'unreachable' : text === undefined || text === null ? 'unknown-item' : statusOfFile(text, item));
    }
    if (project && !files) warnings.push(`project ${id} could not be read (unreachable): items that depend on it stay blocked`);
  }
  return { statuses, lookup, warnings };
}

export type { ExternalDeps };

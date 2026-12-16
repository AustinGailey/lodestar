/**
 * The portfolio index (decision 0021, docs/portfolio.md): one YAML file listing the projects of a
 * portfolio and where each one's matrix lives, so `depends_on` can name an item in another repo.
 *
 * The file is never part of this repo. It is found from outside: `--index FILE`, then
 * `LODESTAR_INDEX`, then `~/.lodestar/index.yaml`. Nothing here prints an entry's `repo` or `path`,
 * or where the index file is: a public job log learns project ids and nothing else.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { git } from '../git.ts';
import { PROJECT_ID } from './ids.ts';
import { pathText } from '../untrusted.ts';

export const INDEX_ENV = 'LODESTAR_INDEX';
export const DEFAULT_INDEX_FILE = join('.lodestar', 'index.yaml');
export const DEFAULT_REF = 'main';
export const DEFAULT_DIR = 'matrix/opportunities';

const UNSAFE_CHARS = /[\s\u0000-\u001f\u007f]/;

/**
 * Why a `repo` value may not be handed to `git fetch`, or null when it may. Allowed: an https URL,
 * an ssh URL, the scp form (`host:path`, `user@host:path`) and an absolute local path. Refused: a
 * leading `-` (it would read as an option), any `::` (git's transport helpers, `ext::` and `fd::`,
 * run commands), whitespace and control characters, and a URL that carries a password or a token.
 * The reasons never repeat the value.
 */
export function repoProblem(repo: string): string | null {
  if (!repo) return 'is empty';
  if (UNSAFE_CHARS.test(repo)) return 'has whitespace or control characters';
  if (repo.startsWith('-')) return 'starts with "-"';
  if (repo.includes('::')) return 'names a transport helper ("::")';
  if (repo.startsWith('/')) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(repo)) {
    let url: URL;
    try {
      url = new URL(repo);
    } catch {
      return 'is not a valid URL';
    }
    if (url.protocol !== 'https:' && url.protocol !== 'ssh:') return 'must be an https or ssh URL, the scp form (host:path) or an absolute local path';
    if (url.password) return 'carries a password or a token: git credentials belong in your credential helper or ssh agent';
    // Over https a lone user name is how a token is usually passed; ssh needs one (`git@`).
    if (url.protocol === 'https:' && url.username) return 'carries a password or a token: git credentials belong in your credential helper or ssh agent';
    if (url.username.startsWith('-')) return 'starts with "-"';
    if (url.search || url.hash) return 'has a query or a fragment';
    if (!url.hostname || url.hostname.startsWith('-')) return 'is not a valid URL';
    return null;
  }
  // scp form: [user@]host:path. A password cannot be written in it.
  if (/^(?:[A-Za-z0-9._][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*:[^:@]+$/.test(repo)) return null;
  return 'must be an https or ssh URL, the scp form (host:path) or an absolute local path';
}

/** A branch or tag name that is safe as a fetch argument. */
export function refProblem(ref: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref)) return 'must be a plain branch or tag name (letters, digits, ".", "_", "/", "-"; no leading "-")';
  if (ref.includes('..') || ref.includes('//') || ref.endsWith('/') || ref.endsWith('.') || ref.endsWith('.lock')) return 'is not a valid branch or tag name';
  return null;
}

/** A folder inside the other repo: relative, no `..`. */
export function dirProblem(dir: string): string | null {
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/.test(dir)) return 'must be a relative folder (letters, digits, ".", "_", "/", "-")';
  if (dir.split('/').some((part) => part === '..' || part === '.' || part === '')) return 'must be a relative folder with no ".." in it';
  return null;
}

const checked = (problem: (s: string) => string | null) =>
  z.string().superRefine((s, ctx) => {
    const why = problem(s);
    if (why) ctx.addIssue({ code: 'custom', message: why });
  });

export const Project = z.strictObject({
  id: z.string().regex(PROJECT_ID, 'must be a short lowercase id (letters, digits, dashes)'),
  /** Where the project's matrix is fetched from. Never printed. */
  repo: checked(repoProblem),
  /** A local checkout, used by `lodestar report --index`. Never printed. */
  path: checked((p) => (UNSAFE_CHARS.test(p.replaceAll(' ', '')) ? 'has control characters' : !isAbsolute(p) ? 'must be an absolute path' : null)).optional(),
  matrix: z
    .strictObject({
      ref: checked(refProblem).default(DEFAULT_REF),
      dir: checked(dirProblem).default(DEFAULT_DIR),
    })
    .default({ ref: DEFAULT_REF, dir: DEFAULT_DIR }),
  /** Recorded for later use: nothing reads another project's bus yet. */
  bus: z.strictObject({ branch: checked(refProblem).default('lodestar-bus') }).optional(),
});
export type Project = z.infer<typeof Project>;

export const PortfolioIndex = z
  .strictObject({ projects: z.array(Project) })
  .superRefine((index, ctx) => {
    const seen = new Set<string>();
    index.projects.forEach((p, i) => {
      if (seen.has(p.id)) ctx.addIssue({ code: 'custom', path: ['projects', i, 'id'], message: 'is listed twice' });
      seen.add(p.id);
    });
  });
export type PortfolioIndex = z.infer<typeof PortfolioIndex>;

/** Where the index was looked for. `source` is what a message may say about it: never the file's location. */
export interface IndexLocation {
  file: string;
  source: string;
  /** Named by the flag or the environment: it must exist. The default file may be absent. */
  explicit: boolean;
}

export interface IndexOptions {
  /** `--index FILE`. */
  flag?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export function locateIndex({ flag, env = process.env, home = homedir() }: IndexOptions = {}): IndexLocation {
  if (flag) return { file: resolve(flag), source: 'the portfolio index named by --index', explicit: true };
  const fromEnv = env[INDEX_ENV];
  if (fromEnv) return { file: resolve(fromEnv), source: `the portfolio index named by ${INDEX_ENV}`, explicit: true };
  return { file: join(home, DEFAULT_INDEX_FILE), source: `the portfolio index at ~/${DEFAULT_INDEX_FILE}`, explicit: false };
}

/**
 * `none`: no index was named and the default file does not exist. `error`: an index was named, or
 * the default file exists, and it is missing, unreadable or not valid. There is no silent fallback
 * from the second to the first.
 */
export type IndexLookup = { kind: 'none' } | { kind: 'ok'; index: PortfolioIndex; location: IndexLocation } | { kind: 'error'; message: string; location: IndexLocation };

export function loadIndex(opts: IndexOptions = {}): IndexLookup {
  const location = locateIndex(opts);
  const error = (what: string): IndexLookup => ({ kind: 'error', message: `${location.source} ${what}`, location });
  if (!existsSync(location.file)) return location.explicit ? error('does not exist') : { kind: 'none' };
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(location.file, 'utf8'));
  } catch (e) {
    // The parser's message quotes the file: only say where in it.
    const line = (e as { linePos?: { line: number }[] }).linePos?.[0]?.line;
    return error(line ? `is not valid YAML (line ${line})` : 'could not be read as YAML');
  }
  const parsed = PortfolioIndex.safeParse(raw);
  if (!parsed.success) {
    // Paths and this module's own reasons only: a schema message never repeats a value.
    const issues = parsed.error.issues.map((i) => `${pathText(i.path)}: ${i.code === 'custom' ? i.message : issueText(i.code)}`);
    return error(`is not valid: ${[...new Set(issues)].join('; ')}`);
  }
  return { kind: 'ok', index: parsed.data, location };
}

const issueText = (code: string): string =>
  code === 'unrecognized_keys' ? 'has a key the index does not know' : code === 'invalid_type' ? 'is missing or has the wrong type' : code === 'invalid_format' ? 'must be a short lowercase id (letters, digits, dashes)' : 'is not valid';

/**
 * Is the index file inside the work tree at `repo` and not ignored by git? Then one `git add .`
 * would publish the list of projects. False when it is outside, ignored, or `repo` is no checkout.
 */
export function indexIsExposed(repo: string, file: string): boolean {
  try {
    const root = realpathSync(git(repo, ['rev-parse', '--show-toplevel']));
    const real = realpathSync(file);
    const rel = relative(root, real);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;
    try {
      git(root, ['check-ignore', '--quiet', '--', rel]);
      return false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}

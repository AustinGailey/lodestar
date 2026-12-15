/**
 * Discovery's version-control feed: the tool-neutral vocabulary (decision 0004: "connect to github
 * first, but make it so we can change that for any version control tool").
 *
 * `VersionControl` is everything Discovery asks of a version control tool, and every method only
 * reads. The inventory (`inventory.ts`) and the database writer (`record.ts`) know this interface
 * and nothing about any one tool: adding a tool is one new implementation and one line in
 * `tools.ts`. GitHub is the first implementation (`github.ts`).
 */

/** What a row in `systems` is. Mirrored by a CHECK constraint in db/migrations (a test compares them). */
export const SYSTEM_KINDS = ['version-control', 'repository', 'ci', 'deploy', 'other'] as const;
export type SystemKind = (typeof SYSTEM_KINDS)[number];

/** What a row in `connections` is. Mirrored by a CHECK constraint in db/migrations (a test compares them). */
export const CONNECTION_KINDS = ['data-feed', 'hosted-on', 'built-by', 'deployed-with', 'other'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

export const VISIBILITIES = ['public', 'private', 'internal', 'unknown'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** One repository, as any version control tool can describe it. */
export interface VcsRepo {
  /** The short name, `web`. */
  name: string;
  /** Unique inside the tool, `organisation/web`. */
  fullName: string;
  url?: string;
  /** Absent for a repository with no commits. */
  defaultBranch?: string;
  visibility: Visibility;
  archived: boolean;
  fork: boolean;
  description?: string;
  /** ISO time of the last push, when the tool gives one. */
  pushedAt?: string;
}

/** The file paths of a repository's default branch. `truncated` when the tool could not list them all. */
export interface VcsTree {
  paths: string[];
  truncated: boolean;
}

/**
 * Why a read failed, in terms every tool shares. The message never carries a credential or a
 * response body. `auth` and `rate-limit` stop an inventory; the others are noted on the repository
 * they concern and the inventory goes on.
 */
export type VcsErrorKind = 'auth' | 'rate-limit' | 'forbidden' | 'not-found' | 'network' | 'unexpected';

export class VcsError extends Error {
  readonly kind: VcsErrorKind;
  constructor(kind: VcsErrorKind, message: string) {
    super(message);
    this.name = 'VcsError';
    this.kind = kind;
  }
}

/** A version control tool, read-only. No method creates, changes or deletes anything on the tool. */
export interface VersionControl {
  /** A short id, lower case: `github`. It prefixes the names of the systems this tool reports. */
  readonly tool: string;
  /** The name people use: `GitHub`. */
  readonly label: string;
  /** Where this tool looks for a code owners file, in its order of precedence. */
  readonly codeownersPaths: readonly string[];
  /** Every repository of the organisation that the credential can see. */
  listRepos(org: string): Promise<VcsRepo[]>;
  /** Language name to size in bytes. Empty when the tool reports none. */
  languages(repo: VcsRepo): Promise<Record<string, number>>;
  /** File paths on the default branch. Empty for a repository with no commits. */
  tree(repo: VcsRepo): Promise<VcsTree>;
  /** A text file on the default branch, or null when it is not there. */
  readFile(repo: VcsRepo, path: string): Promise<string | null>;
}

/** What makes a tool's connector: the credential and, for tests, the transport. */
export interface VcsDeps {
  /** Taken from the environment by the caller. Never stored, printed or put in an error. */
  token: string;
  /** The transport. Tests inject one that answers from fixtures; a live run uses the global fetch. */
  fetch?: typeof fetch;
}

export type VcsFactory = (deps: VcsDeps) => VersionControl;

/** A CI service or a deploy tool found in a repository, with the files that show it. */
export interface Detected {
  /** A stable id: `github-actions`, `docker`. */
  id: string;
  label: string;
  /** The files that show it, sorted, at most `MAX_EVIDENCE` of them. */
  files: string[];
  /** How many files showed it, which can be more than `files` holds. */
  fileCount: number;
}

export interface CodeownersFound {
  path: string;
  /** Lines that assign owners. */
  rules: number;
  /** Distinct owners (`@team`, `@user`, an email address), sorted. */
  owners: string[];
}

export interface RepoInventory extends VcsRepo {
  languages: Record<string, number>;
  /** The language with the most bytes. */
  primaryLanguage?: string;
  ci: Detected[];
  deploy: Detected[];
  /** Null when the repository has no code owners file where the tool looks for one. */
  codeowners: CodeownersFound | null;
  treeTruncated: boolean;
  /** What could not be read for this repository, in plain words. Empty when everything was read. */
  notes: string[];
}

export interface OrgInventory {
  tool: string;
  label: string;
  org: string;
  /** ISO time the inventory was taken. */
  at: string;
  repos: RepoInventory[];
}

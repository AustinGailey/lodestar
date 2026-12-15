/**
 * GitHub behind the version-control interface (`vcs.ts`). It only reads: every request is a GET to
 * api.github.com, and nothing here can create, change or delete anything on GitHub. The token comes
 * from the caller (who takes it from the environment); it is sent as a header and is never stored,
 * printed or put in an error. Response bodies are never put in an error either.
 *
 * The endpoints, with what each is used for:
 * - `GET /orgs/{org}/repos?type=all&per_page=..&page=..`: the organisation's repositories
 * - `GET /repos/{owner}/{repo}/languages`: language name to bytes
 * - `GET /repos/{owner}/{repo}/git/trees/{branch}?recursive=1`: file paths, `{ tree: [{ path, type }], truncated }`
 * - `GET /repos/{owner}/{repo}/contents/{path}?ref={branch}` with the raw media type: one file's text
 *
 * Checked on 2026-12-15 against the code already in this repo (`src/github.ts`: the `accept` and
 * `x-github-api-version` headers, and paging with `per_page=100&page=N` until a short page).
 * GitHub's documentation could not be reached from the build session, so the rest is from the
 * author's knowledge of the REST API and has not been run against the live API (no real
 * organisation was inventoried while building). Treat these as assumptions until a live read works:
 * - the trees endpoint takes a branch name where it says `tree_sha`, answers 409 for a repository
 *   with no commits, and lists files as entries with `type: "blob"`. Only that 409 is read as "no
 *   files". A 404 there can also mean the token may not see the repository, so it is a failed read
 *   (the files are unknown), like a 301 for a renamed repository and every other status;
 * - `application/vnd.github.raw+json` returns a file's bytes from the contents endpoint;
 * - a rate limit answers 429, or 403 with `x-ratelimit-remaining: 0` or a `retry-after` header;
 * - a code owners file is looked for in `.github/`, then the root, then `docs/`.
 */
import { VcsError, type VcsDeps, type VcsRepo, type VcsTree, type VersionControl, type Visibility } from './vcs.ts';

/** The only origin this connector talks to. */
export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';
const TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
/** A stop for a listing that never ends: 100 pages of 100 repositories. */
const MAX_PAGES = 100;
/** A code owners file larger than this is not read. */
const MAX_FILE_BYTES = 1_000_000;
const ORG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const JSON_TYPE = 'application/vnd.github+json';
const RAW_TYPE = 'application/vnd.github.raw+json';

const record = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const segment = (s: string) => encodeURIComponent(s);

function visibilityOf(repo: Record<string, unknown>): Visibility {
  if (repo.visibility === 'public' || repo.visibility === 'private' || repo.visibility === 'internal') return repo.visibility;
  if (typeof repo.private === 'boolean') return repo.private ? 'private' : 'public';
  return 'unknown';
}

/** `pageSize` exists so the tests can page through a small fixture; a live run leaves it alone. */
export function githubVcs(deps: VcsDeps & { pageSize?: number }): VersionControl {
  const token = deps.token.trim();
  if (!token) throw new VcsError('auth', 'no GitHub token was given');
  if (!/^[\x21-\x7e]+$/.test(token)) throw new VcsError('auth', 'the GitHub token has characters a token cannot have: create a new one');
  const doFetch = deps.fetch ?? fetch;
  const pageSize = Math.min(PAGE_SIZE, Math.max(1, Math.floor(deps.pageSize ?? PAGE_SIZE)));

  /** One GET. Returns the response for 200 and for the statuses in `allow`; anything else throws a VcsError. */
  const get = async (path: string, what: string, opts: { accept?: string; allow?: number[] } = {}): Promise<Response> => {
    let res: Response;
    try {
      res = await doFetch(`${GITHUB_API_ORIGIN}${path}`, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { authorization: `Bearer ${token}`, accept: opts.accept ?? JSON_TYPE, 'x-github-api-version': GITHUB_API_VERSION },
      });
    } catch (e) {
      // Never the error's own text: it can carry the request.
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new VcsError('network', timedOut ? `GitHub did not answer in ${TIMEOUT_MS / 1000}s (${what})` : `could not reach GitHub (${what})`);
    }
    if (res.status === 200 || opts.allow?.includes(res.status)) return res;
    if (res.status === 401) throw new VcsError('auth', 'GitHub refused the token: it is wrong, expired or revoked');
    if (res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')))) {
      throw new VcsError('rate-limit', 'GitHub rate limit reached: try again later');
    }
    if (res.status === 403) throw new VcsError('forbidden', `GitHub denied access (${what}): the token lacks read access`);
    if (res.status === 404) throw new VcsError('not-found', `GitHub has nothing there, or the token cannot see it (${what})`);
    throw new VcsError('unexpected', `GitHub answered HTTP ${res.status} (${what})`);
  };

  const json = async (res: Response, what: string): Promise<unknown> => {
    try {
      return await res.json();
    } catch {
      throw new VcsError('unexpected', `GitHub sent something that is not JSON (${what})`);
    }
  };

  /** `/repos/{owner}/{repo}` for a repository this connector listed. */
  const base = (repo: VcsRepo): string => {
    const at = repo.fullName.indexOf('/');
    if (at <= 0 || at === repo.fullName.length - 1) throw new VcsError('unexpected', 'a repository without an owner and a name');
    return `/repos/${segment(repo.fullName.slice(0, at))}/${segment(repo.fullName.slice(at + 1))}`;
  };

  return {
    tool: 'github',
    label: 'GitHub',
    codeownersPaths: ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'],

    async listRepos(org) {
      if (!ORG.test(org)) throw new VcsError('not-found', 'that is not the name of a GitHub organisation (letters, digits and hyphens, at most 39)');
      const repos: VcsRepo[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const what = 'listing the repositories';
        const body = await json(await get(`/orgs/${segment(org)}/repos?type=all&per_page=${pageSize}&page=${page}`, what), what);
        if (!Array.isArray(body)) throw new VcsError('unexpected', `GitHub sent something that is not a list (${what})`);
        for (const item of body) {
          const r = record(item);
          const name = text(r?.name);
          // An entry without a name is a repository this run cannot place: the listing was not
          // understood, so there is no inventory (nothing is written), never a shorter one.
          if (!r || !name) throw new VcsError('unexpected', `GitHub listed a repository in a form that was not understood (${what})`);
          // A field that is missing or has the wrong type is unknown, not "none" and not "false":
          // it is named in `unread`, and what was stored before for it is kept.
          const unread: string[] = [];
          const field = <T>(key: string, value: T | undefined): T | undefined => {
            if (value === undefined) unread.push(key);
            return value;
          };
          const flag = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
          /** GitHub says "none" with null; a string is the value; anything else was not understood. */
          const optional = (key: string, v: unknown): string | undefined => {
            if (v === null) return undefined;
            if (typeof v === 'string') return text(v);
            unread.push(key);
            return undefined;
          };
          const visibility = visibilityOf(r);
          if (visibility === 'unknown') unread.push('visibility');
          const repo: VcsRepo = {
            name,
            fullName: text(r.full_name) ?? `${org}/${name}`,
            url: text(r.html_url),
            // Every GitHub repository has one, with or without commits: absent means not understood.
            defaultBranch: field('defaultBranch', text(r.default_branch)),
            visibility,
            archived: field('archived', flag(r.archived)),
            fork: field('fork', flag(r.fork)),
            description: optional('description', r.description),
            pushedAt: optional('pushedAt', r.pushed_at),
          };
          if (unread.length) repo.unread = unread;
          repos.push(repo);
        }
        if (body.length < pageSize) return repos;
      }
      throw new VcsError('unexpected', `more than ${MAX_PAGES * pageSize} repositories: the listing was stopped`);
    },

    async languages(repo) {
      const what = 'reading languages';
      const body = record(await json(await get(`${base(repo)}/languages`, what), what));
      // Anything but an object is not an answer: unknown, never "no languages".
      if (!body) throw new VcsError('unexpected', `GitHub sent something that is not a language report (${what})`);
      const out: Record<string, number> = {};
      for (const [name, bytes] of Object.entries(body)) {
        // A size that is not a number is an answer that was not understood, not a language to drop.
        if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) throw new VcsError('unexpected', `GitHub sent a language report that was not understood (${what})`);
        if (bytes > 0) out[name] = bytes;
      }
      return out;
    },

    async tree(repo): Promise<VcsTree> {
      const what = 'listing files';
      // No request can be made without the branch, so GitHub has said nothing about the files:
      // unknown. It is never "no files" (a repository with no commits has a default branch too).
      if (!repo.defaultBranch) throw new VcsError('unexpected', `GitHub did not name the default branch (${what})`);
      // 409: GitHub says the repository has no commits, the one answer that means "no files". A 404
      // is not allowed here: it also covers "the token cannot see this", so it throws (unknown).
      const res = await get(`${base(repo)}/git/trees/${segment(repo.defaultBranch)}?recursive=1`, what, { allow: [409] });
      if (res.status !== 200) return { paths: [], truncated: false };
      const body = record(await json(res, what));
      const malformed = () => new VcsError('unexpected', `GitHub sent something that is not a file list (${what})`);
      // Whole only when GitHub says so: without a true or false, the list cannot be called complete.
      if (!body || !Array.isArray(body.tree) || typeof body.truncated !== 'boolean') throw malformed();
      const paths: string[] = [];
      for (const item of body.tree) {
        const e = record(item);
        // An entry that cannot be read may be the file that shows a CI service: the list is not understood.
        if (!e || typeof e.type !== 'string') throw malformed();
        if (e.type !== 'blob') continue;
        const path = text(e.path);
        if (path === undefined) throw malformed();
        paths.push(path);
      }
      return { paths, truncated: body.truncated };
    },

    async readFile(repo, path) {
      const what = 'reading a file';
      // The path came from the file list of the default branch: without the branch, "not there" would answer another question.
      if (!repo.defaultBranch) throw new VcsError('unexpected', `GitHub did not name the default branch (${what})`);
      const res = await get(`${base(repo)}/contents/${path.split('/').map(segment).join('/')}?ref=${segment(repo.defaultBranch)}`, what, { accept: RAW_TYPE, allow: [404] });
      if (res.status === 404) return null;
      let body: string;
      try {
        body = await res.text();
      } catch {
        throw new VcsError('network', `GitHub's answer could not be read (${what})`);
      }
      // Too large to read is not "not there": the caller must not take it for an absent file.
      if (body.length > MAX_FILE_BYTES) throw new VcsError('unexpected', 'a file on GitHub is too large to read (reading a file)');
      return body;
    },
  };
}

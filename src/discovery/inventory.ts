/**
 * The inventory: what Discovery learns about an organisation from a version control tool. It talks
 * only to the `VersionControl` interface (`vcs.ts`), so it is the same for every tool, and it only
 * reads. What it finds is returned, not written anywhere: `record.ts` puts it in the database.
 *
 * CI and deploy configs are recognised by file path, by the rules below. Those rules name files,
 * not version control tools: a `.gitlab-ci.yml` is found in a repository hosted anywhere.
 */
import { VcsError, type CodeownersFound, type Detected, type OrgInventory, type RepoInventory, type VcsRepo, type VersionControl } from './vcs.ts';

/** How many of the files that show a CI service or deploy tool are kept as evidence. */
export const MAX_EVIDENCE = 20;

interface Rule {
  id: string;
  label: string;
  /** Tested against the whole path, as the tool gives it (forward slashes, no leading slash). */
  match: RegExp;
}

export const CI_RULES: readonly Rule[] = [
  { id: 'github-actions', label: 'GitHub Actions', match: /^\.github\/workflows\/[^/]+\.ya?ml$/ },
  { id: 'gitlab-ci', label: 'GitLab CI', match: /^\.gitlab-ci\.ya?ml$/ },
  { id: 'circleci', label: 'CircleCI', match: /^\.circleci\/config\.ya?ml$/ },
  { id: 'jenkins', label: 'Jenkins', match: /(^|\/)Jenkinsfile$/ },
  { id: 'azure-pipelines', label: 'Azure Pipelines', match: /^azure-pipelines\.ya?ml$/ },
  { id: 'bitbucket-pipelines', label: 'Bitbucket Pipelines', match: /^bitbucket-pipelines\.ya?ml$/ },
  { id: 'travis-ci', label: 'Travis CI', match: /^\.travis\.ya?ml$/ },
  { id: 'buildkite', label: 'Buildkite', match: /^\.buildkite\/pipeline\.ya?ml$/ },
];

export const DEPLOY_RULES: readonly Rule[] = [
  { id: 'docker', label: 'Dockerfile', match: /(^|\/)Dockerfile(\.[^/]+)?$/ },
  { id: 'docker-compose', label: 'Docker Compose', match: /(^|\/)(docker-)?compose(\.[^/]+)?\.ya?ml$/ },
  { id: 'kubernetes-helm', label: 'Helm chart', match: /(^|\/)Chart\.ya?ml$/ },
  { id: 'kubernetes-kustomize', label: 'Kustomize', match: /(^|\/)kustomization\.ya?ml$/ },
  { id: 'terraform', label: 'Terraform', match: /\.tf$/ },
  { id: 'pulumi', label: 'Pulumi', match: /(^|\/)Pulumi\.ya?ml$/ },
  { id: 'serverless', label: 'Serverless Framework', match: /(^|\/)serverless\.ya?ml$/ },
  { id: 'vercel', label: 'Vercel', match: /(^|\/)vercel\.json$/ },
  { id: 'netlify', label: 'Netlify', match: /(^|\/)netlify\.toml$/ },
  { id: 'fly', label: 'Fly.io', match: /(^|\/)fly\.toml$/ },
  { id: 'render', label: 'Render', match: /^render\.ya?ml$/ },
  { id: 'procfile', label: 'Procfile', match: /^Procfile$/ },
  { id: 'cloudflare-workers', label: 'Cloudflare Workers', match: /(^|\/)wrangler\.(toml|jsonc?)$/ },
  { id: 'firebase', label: 'Firebase', match: /^firebase\.json$/ },
];

/** Which of the rules the paths satisfy, in rule order, each with the files that show it. */
export function detect(paths: readonly string[], rules: readonly Rule[]): Detected[] {
  const out: Detected[] = [];
  for (const rule of rules) {
    const files = paths.filter((p) => rule.match.test(p)).sort();
    if (files.length) out.push({ id: rule.id, label: rule.label, files: files.slice(0, MAX_EVIDENCE), fileCount: files.length });
  }
  return out;
}

/**
 * The owners a code owners file names. A line that assigns owners is a pattern followed by owners;
 * an owner is a word that starts with `@` or is an email address. Comments, blank lines and lines
 * without an owner (section headings, patterns that clear ownership) are not rules.
 */
export function parseCodeowners(path: string, body: string): CodeownersFound {
  const owners = new Set<string>();
  let rules = 0;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    const found = line.split(/\s+/).slice(1).filter((w) => /^@[\w.-]+(\/[\w.-]+)?$/.test(w) || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(w));
    if (!found.length) continue;
    rules++;
    for (const o of found) owners.add(o);
  }
  return { path, rules, owners: [...owners].sort() };
}

/** Auth and rate-limit failures concern every repository, so they stop the inventory. */
const fatal = (e: unknown) => !(e instanceof VcsError) || e.kind === 'auth' || e.kind === 'rate-limit';

async function inventoryRepo(vcs: VersionControl, repo: VcsRepo): Promise<RepoInventory> {
  const notes: string[] = [];
  /** One part of a repository's inventory. A failure that concerns only this repository becomes a note. */
  const part = async <T>(what: string, fallback: T, read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (e) {
      if (fatal(e)) throw e;
      notes.push(`${what} not read: ${(e as VcsError).kind}`);
      return fallback;
    }
  };

  const languages = await part('languages', {} as Record<string, number>, () => vcs.languages(repo));
  const tree = await part('files', { paths: [] as string[], truncated: false }, () => vcs.tree(repo));
  if (tree.truncated) notes.push('the file list was cut short by the tool: CI, deploy and code owners findings may be incomplete');

  const has = new Set(tree.paths);
  const ownersPath = vcs.codeownersPaths.find((p) => has.has(p));
  let codeowners: CodeownersFound | null = null;
  if (ownersPath) {
    const body = await part('code owners', null as string | null, () => vcs.readFile(repo, ownersPath));
    // The file is there even when its text could not be read: say where, with nothing counted.
    codeowners = body === null ? { path: ownersPath, rules: 0, owners: [] } : parseCodeowners(ownersPath, body);
  }

  const primaryLanguage = Object.entries(languages).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  return { ...repo, languages, primaryLanguage, ci: detect(tree.paths, CI_RULES), deploy: detect(tree.paths, DEPLOY_RULES), codeowners, treeTruncated: tree.truncated, notes };
}

/**
 * Inventories every repository of `org` that the tool's credential can see: languages, CI, code
 * owners and deploy configs. Repositories are read one after another, to stay well inside a tool's
 * rate limit. Read-only.
 */
export async function inventoryOrg(vcs: VersionControl, org: string, opts: { now?: Date } = {}): Promise<OrgInventory> {
  const listed = await vcs.listRepos(org);
  const repos: RepoInventory[] = [];
  for (const repo of [...listed].sort((a, b) => a.fullName.localeCompare(b.fullName))) repos.push(await inventoryRepo(vcs, repo));
  return { tool: vcs.tool, label: vcs.label, org, at: (opts.now ?? new Date()).toISOString(), repos };
}

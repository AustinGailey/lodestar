/**
 * The inventory: what Discovery learns about an organisation from a version control tool. It talks
 * only to the `VersionControl` interface (`vcs.ts`), so it is the same for every tool, and it only
 * reads. What it finds is returned, not written anywhere: `record.ts` puts it in the database.
 *
 * CI and deploy configs are recognised by file path, by the rules below. Those rules name files,
 * not version control tools: a `.gitlab-ci.yml` is found in a repository hosted anywhere.
 */
import { FACETS, LISTING_FIELDS, VcsError, type CodeownersFound, type Detected, type Facet, type OrgInventory, type RepoInventory, type VcsErrorKind, type VcsRepo, type VersionControl } from './vcs.ts';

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

/**
 * A tool that cannot be reached for this many repositories in a row is down, not missing one
 * repository: the inventory stops (nothing is written) instead of waiting out a timeout for each.
 */
export const NETWORK_STOP = 3;

/**
 * One repository. A read that fails for a reason that concerns only this repository does not
 * become an empty finding: the part is listed in `unknown`, with the reason in `notes`.
 */
async function inventoryRepo(vcs: VersionControl, repo: VcsRepo, failed: (kind: VcsErrorKind) => void = () => {}): Promise<RepoInventory> {
  const notes: string[] = [];
  const unknown = new Set<Facet>();
  /** One read. `null` means it failed (the part is unknown), never that the tool answered "nothing". */
  const part = async <T>(facet: Facet, what: string, read: () => Promise<T>): Promise<{ value: T } | null> => {
    try {
      return { value: await read() };
    } catch (e) {
      if (fatal(e)) throw e;
      const kind = (e as VcsError).kind;
      failed(kind);
      unknown.add(facet);
      notes.push(`${what} not read: ${kind}`);
      return null;
    }
  };

  // What the listing did not say in a form that was understood is unknown too.
  const unread = (repo.unread ?? []).filter((f) => Object.hasOwn(LISTING_FIELDS, f));
  if (unread.length) {
    unknown.add('details');
    notes.push(`not understood in the listing: ${unread.map((f) => LISTING_FIELDS[f as keyof typeof LISTING_FIELDS]).join(', ')}`);
  }

  // Whatever the tool, an answer that does not have the promised shape is not an answer.
  const shape = (ok: boolean, what: string): void => {
    if (!ok) throw new VcsError('unexpected', `${vcs.label} answered in a form that was not understood (${what})`);
  };
  const languages =
    (
      await part('languages', 'languages', async () => {
        const v: unknown = await vcs.languages(repo);
        shape(v !== null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0), 'languages');
        return v as Record<string, number>;
      })
    )?.value ?? {};
  const tree = (
    await part('files', 'files', async () => {
      const v = (await vcs.tree(repo)) as { paths?: unknown; truncated?: unknown } | null | undefined;
      shape(!!v && Array.isArray(v.paths) && v.paths.every((p) => typeof p === 'string') && typeof v.truncated === 'boolean', 'files');
      return v as { paths: string[]; truncated: boolean };
    })
  )?.value;
  const paths = tree?.paths ?? [];
  const truncated = tree?.truncated === true;
  if (truncated) {
    unknown.add('files');
    notes.push('the file list was cut short by the tool: CI, deploy and code owners findings may be incomplete');
  }

  const has = new Set(paths);
  const ownersPath = vcs.codeownersPaths.find((p) => has.has(p));
  let codeowners: CodeownersFound | null = null;
  if (ownersPath) {
    const body = await part('codeowners', 'code owners', async () => {
      const v: unknown = await vcs.readFile(repo, ownersPath);
      shape(v === null || typeof v === 'string', 'code owners');
      return v as string | null;
    });
    // Read: counted. Not read, or listed and then "not there" (the two answers disagree): unknown,
    // and nothing is claimed about it.
    if (body && body.value !== null) codeowners = parseCodeowners(ownersPath, body.value);
    else if (body) {
      unknown.add('codeowners');
      notes.push('code owners not read: the file is listed but the tool did not return it');
    }
  } else if (!tree || truncated) {
    // No complete file list: a code owners file may be there unseen.
    unknown.add('codeowners');
  }

  const primaryLanguage = Object.entries(languages).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  return {
    ...repo,
    unknown: FACETS.filter((f) => unknown.has(f)),
    languages,
    primaryLanguage,
    ci: detect(paths, CI_RULES),
    deploy: detect(paths, DEPLOY_RULES),
    codeowners,
    treeTruncated: truncated,
    notes,
  };
}

/**
 * Inventories every repository of `org` that the tool's credential can see: languages, CI, code
 * owners and deploy configs. Repositories are read one after another, to stay well inside a tool's
 * rate limit. Read-only.
 *
 * A failed listing throws: there is no inventory. After a complete listing, a read that fails for
 * one repository makes that part unknown for that repository (`RepoInventory.unknown`) and the
 * inventory goes on, except when the tool cannot be reached `NETWORK_STOP` repositories in a row.
 */
export async function inventoryOrg(vcs: VersionControl, org: string, opts: { now?: Date } = {}): Promise<OrgInventory> {
  const listed = await vcs.listRepos(org);
  const repos: RepoInventory[] = [];
  let unreachable = 0;
  for (const repo of [...listed].sort((a, b) => a.fullName.localeCompare(b.fullName))) {
    let network = false;
    repos.push(await inventoryRepo(vcs, repo, (kind) => (network ||= kind === 'network')));
    unreachable = network ? unreachable + 1 : 0;
    if (unreachable >= NETWORK_STOP) throw new VcsError('network', `${vcs.label} could not be reached for ${NETWORK_STOP} repositories in a row: the inventory was stopped and nothing was written`);
  }
  return { tool: vcs.tool, label: vcs.label, org, at: (opts.now ?? new Date()).toISOString(), repos };
}

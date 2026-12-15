import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEmbedded, type Db } from '../src/db/engine.ts';
import { migrate } from '../src/db/migrate.ts';
import { discoverCommand } from '../src/discovery/cli.ts';
import { GITHUB_API_ORIGIN, GITHUB_API_VERSION, githubVcs } from '../src/discovery/github.ts';
import { CI_RULES, DEPLOY_RULES, MAX_EVIDENCE, detect, inventoryOrg, parseCodeowners } from '../src/discovery/inventory.ts';
import { recordInventory } from '../src/discovery/record.ts';
import { VCS_TOOLS } from '../src/discovery/tools.ts';
import { CONNECTION_KINDS, SYSTEM_KINDS, VcsError, type VcsRepo, type VersionControl } from '../src/discovery/vcs.ts';

// Nothing here touches the network or a real account. GitHub is read through an injected transport
// that answers from a synthetic fixture (a made-up organisation); the database is Postgres inside
// this process (PGlite). The token is a made-up string that only has to never show up anywhere.

const TOKEN = 'ghx_not-a-real-token-0123456789';
const ORG = 'acme-example';
const NOW = new Date('2026-12-15T12:00:00.000Z');
const SRC = fileURLToPath(new URL('../src/discovery', import.meta.url));

interface Route {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  text?: string;
}
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/discovery/github-acme-example.json', import.meta.url), 'utf8')) as { routes: Record<string, Route> };

interface Call {
  method: string;
  url: string;
  headers: Headers;
  hasBody: boolean;
  redirect?: string;
}

/** A transport that answers from the fixture and writes down every request it is handed. Unknown paths are 404. */
function transport(over: Record<string, Route> = {}): { fetch: typeof fetch; calls: Call[] } {
  const routes = { ...FIXTURE.routes, ...over };
  const calls: Call[] = [];
  const doFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ method: init.method ?? 'GET', url, headers: new Headers(init.headers), hasBody: init.body !== undefined && init.body !== null, redirect: init.redirect });
    const route = url.startsWith(GITHUB_API_ORIGIN) ? routes[url.slice(GITHUB_API_ORIGIN.length)] : undefined;
    if (!route) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    return new Response(route.text ?? JSON.stringify(route.body), { status: route.status ?? 200, headers: route.headers });
  }) as typeof fetch;
  return { fetch: doFetch, calls };
}

const github = (t: { fetch: typeof fetch }) => githubVcs({ token: TOKEN, fetch: t.fetch, pageSize: 2 });

/** Runs `fn` with console output captured. */
async function captured<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...args: unknown[]) => void lines.push(args.join(' '));
  try {
    return { result: await fn(), out: lines.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

let db: Db;
before(async () => {
  db = await openEmbedded();
});
after(() => db.close());

async function fresh(): Promise<void> {
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
}

interface SystemRow {
  name: string;
  kind: string;
  source: string | null;
  external_id: string | null;
  url: string | null;
  attrs: Record<string, any>;
}
const systems = async (d: Db = db) => (await d.query<SystemRow>('SELECT name, kind, source, external_id, url, attrs FROM systems ORDER BY name')).rows;
const connections = async (d: Db = db) =>
  (
    await d.query<{ system: string; name: string; kind: string; target: string | null; source: string | null; attrs: Record<string, any> }>(
      `SELECT s.name AS system, c.name, c.kind, t.name AS target, c.source, c.attrs
       FROM connections c JOIN systems s ON s.id = c.system_id LEFT JOIN systems t ON t.id = c.target_system_id ORDER BY s.name, c.name`,
    )
  ).rows;

// ---- GitHub, read through the interface

test('github: inventories the organisation: repositories, languages, CI, code owners, deploy configs', async () => {
  const t = transport();
  const inv = await inventoryOrg(github(t), ORG, { now: NOW });
  assert.equal(inv.tool, 'github');
  assert.equal(inv.org, ORG);
  assert.equal(inv.at, NOW.toISOString());
  assert.deepEqual(inv.repos.map((r) => r.name), ['api', 'docs-site', 'empty-repo', 'legacy-tools', 'web'], 'all three pages, sorted');
  const by = Object.fromEntries(inv.repos.map((r) => [r.name, r]));

  const web = by.web!;
  assert.deepEqual(
    { fullName: web.fullName, url: web.url, defaultBranch: web.defaultBranch, visibility: web.visibility, archived: web.archived, fork: web.fork, description: web.description, pushedAt: web.pushedAt },
    { fullName: 'acme-example/web', url: 'https://github.com/acme-example/web', defaultBranch: 'main', visibility: 'private', archived: false, fork: false, description: 'The storefront', pushedAt: '2026-12-01T10:00:00Z' },
  );
  assert.deepEqual(web.languages, { TypeScript: 182340, CSS: 20110, JavaScript: 4020 });
  assert.equal(web.primaryLanguage, 'TypeScript');
  assert.deepEqual(web.ci, [{ id: 'github-actions', label: 'GitHub Actions', files: ['.github/workflows/ci.yml', '.github/workflows/deploy.yaml'], fileCount: 2 }]);
  assert.deepEqual(web.deploy.map((d) => [d.id, d.files]), [['docker', ['Dockerfile']], ['vercel', ['vercel.json']]]);
  assert.deepEqual(web.codeowners, { path: '.github/CODEOWNERS', rules: 3, owners: ['@acme-example/payments', '@acme-example/web-team', '@sam-example', 'docs@acme.example'] });
  assert.deepEqual(web.notes, []);

  const api = by.api!;
  assert.equal(api.defaultBranch, 'release/2026');
  assert.equal(api.primaryLanguage, 'Go');
  assert.deepEqual(api.ci.map((d) => d.id), ['circleci', 'jenkins']);
  assert.deepEqual(api.deploy.map((d) => [d.id, d.files]), [
    ['docker', ['deploy/Dockerfile.worker']],
    ['docker-compose', ['deploy/docker-compose.yml']],
    ['kubernetes-kustomize', ['deploy/k8s/kustomization.yaml']],
    ['terraform', ['infra/main.tf', 'infra/variables.tf']],
  ]);
  assert.deepEqual(api.codeowners, { path: 'CODEOWNERS', rules: 2, owners: ['@acme-example/backend', '@acme-example/platform'] }, 'the root file wins over docs/, CRLF line ends read');
  assert.equal(api.treeTruncated, true);
  assert.match(api.notes.join(' '), /cut short/);

  const docs = by['docs-site']!;
  assert.equal(docs.archived, true);
  assert.equal(docs.visibility, 'public');
  assert.equal(docs.description, undefined);
  assert.deepEqual([docs.ci, docs.deploy.map((d) => d.id), docs.codeowners], [[], ['netlify'], null]);

  const legacy = by['legacy-tools']!;
  assert.equal(legacy.fork, true);
  assert.equal(legacy.visibility, 'internal');
  assert.deepEqual(legacy.languages, {}, 'a refused read is not guessed');
  assert.equal(legacy.primaryLanguage, undefined);
  assert.deepEqual(legacy.notes, ['languages not read: forbidden'], 'one refused read is noted and the inventory goes on');
  assert.deepEqual([legacy.ci.map((d) => d.id), legacy.deploy.map((d) => d.id)], [['travis-ci'], ['procfile']]);

  const empty = by['empty-repo']!;
  assert.equal(empty.visibility, 'private', 'falls back to the `private` flag');
  assert.deepEqual([empty.languages, empty.ci, empty.deploy, empty.codeowners, empty.notes], [{}, [], [], null, []], 'a repository with no commits is empty, not an error');
});

test('github: strictly read-only: the transport sees only GET requests, without a body, to api.github.com', async () => {
  const t = transport();
  await inventoryOrg(github(t), ORG, { now: NOW });
  // Every error path as well: a refused token, a rate limit, a missing organisation, a server error.
  for (const route of [{ status: 401 }, { status: 429 }, { status: 404 }, { status: 500 }]) {
    await assert.rejects(inventoryOrg(github({ fetch: transportOver(t, { [`/orgs/${ORG}/repos?type=all&per_page=2&page=1`]: { ...route, body: {} } }) }), ORG), VcsError);
  }
  assert.ok(t.calls.length >= 3 + 5 * 2 + 2 + 4, `the whole inventory went through the transport (${t.calls.length} requests)`);
  for (const c of t.calls) {
    assert.equal(c.method, 'GET', c.url);
    assert.equal(c.hasBody, false, c.url);
    assert.ok(c.url.startsWith(`${GITHUB_API_ORIGIN}/`), c.url);
    assert.equal(c.redirect, 'manual', 'a redirect is not followed with the token');
    assert.equal(c.headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(c.headers.get('x-github-api-version'), GITHUB_API_VERSION);
    assert.ok(!c.url.includes(TOKEN), 'the token is never in a URL');
  }
  const paths = t.calls.map((c) => c.url.slice(GITHUB_API_ORIGIN.length));
  assert.deepEqual(paths.slice(0, 3), [1, 2, 3].map((p) => `/orgs/${ORG}/repos?type=all&per_page=2&page=${p}`), 'pages until a short one');
  assert.ok(paths.includes('/repos/acme-example/api/git/trees/release%2F2026?recursive=1'), 'a branch name with a slash is escaped');
  const raw = t.calls.filter((c) => c.url.includes('/contents/'));
  assert.deepEqual(raw.map((c) => c.headers.get('accept')), ['application/vnd.github.raw+json', 'application/vnd.github.raw+json']);
  assert.ok(t.calls.filter((c) => !c.url.includes('/contents/')).every((c) => c.headers.get('accept') === 'application/vnd.github+json'));

  // The source agrees: `method: 'GET'` is the only method the connector ever names.
  const source = readFileSync(join(SRC, 'github.ts'), 'utf8');
  assert.deepEqual([...source.matchAll(/method:\s*['"`](\w+)['"`]/g)].map((m) => m[1]), ['GET']);
  assert.doesNotMatch(source, /\b(POST|PUT|PATCH|DELETE)\b/);
});

/** The same recording transport with some routes replaced. */
function transportOver(t: { fetch: typeof fetch; calls: Call[] }, over: Record<string, Route>): typeof fetch {
  const other = transport(over);
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await other.fetch(input, init);
    t.calls.push(other.calls.at(-1)!);
    return res;
  }) as typeof fetch;
}

test('github: failures are plain, typed, and never carry the token or what GitHub sent', async () => {
  const first = `/orgs/${ORG}/repos?type=all&per_page=2&page=1`;
  const fails = async (over: Record<string, Route>, kind: string, message: RegExp) => {
    const err = await inventoryOrg(github(transport(over)), ORG).then(() => null, (e: unknown) => e);
    assert.ok(err instanceof VcsError, `expected a VcsError for ${kind}`);
    assert.equal(err.kind, kind);
    assert.match(err.message, message);
    assert.ok(!err.message.includes(TOKEN) && !err.message.includes('SECRET-ECHO'), err.message);
  };
  const echo = { message: `SECRET-ECHO ${TOKEN}` };
  await fails({ [first]: { status: 401, body: echo } }, 'auth', /refused the token/);
  await fails({ [first]: { status: 429, body: echo } }, 'rate-limit', /rate limit/);
  await fails({ [first]: { status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: echo } }, 'rate-limit', /rate limit/);
  await fails({ [first]: { status: 403, body: echo } }, 'forbidden', /denied access/);
  await fails({ [first]: { status: 404, body: echo } }, 'not-found', /nothing there/);
  await fails({ [first]: { status: 502, text: 'SECRET-ECHO' } }, 'unexpected', /HTTP 502/);
  await fails({ [first]: { text: 'SECRET-ECHO not json' } }, 'unexpected', /not JSON/);
  await fails({ [first]: { body: { message: 'SECRET-ECHO' } } }, 'unexpected', /not a list/);
  // A rate limit or a refused token half way stops the inventory: it concerns every repository.
  await fails({ '/repos/acme-example/web/languages': { status: 429, body: echo } }, 'rate-limit', /rate limit/);
  await fails({ '/repos/acme-example/api/git/trees/release%2F2026?recursive=1': { status: 401, body: echo } }, 'auth', /refused the token/);

  // A transport that throws: the thrown text is not repeated.
  const broken = (async () => {
    throw new Error(`connect failed for Bearer ${TOKEN}`);
  }) as unknown as typeof fetch;
  const err = await githubVcs({ token: TOKEN, fetch: broken }).listRepos(ORG).then(() => null, (e: unknown) => e as VcsError);
  assert.equal(err?.kind, 'network');
  assert.ok(!err!.message.includes(TOKEN));

  // A name that is not an organisation's never reaches the transport, so it cannot shape a path.
  const t = transport();
  for (const bad of ['', '../users/someone', 'acme example', 'acme/web', '-acme', 'a'.repeat(40)]) await assert.rejects(github(t).listRepos(bad), /not the name of a GitHub organisation/);
  assert.equal(t.calls.length, 0);

  assert.throws(() => githubVcs({ token: '  ' }), /no GitHub token/);
  assert.throws(() => githubVcs({ token: 'two words' }), (e: Error) => /characters a token cannot have/.test(e.message) && !e.message.includes('two words'));
});

test('github: a code owners file that cannot be read is still reported, with nothing counted', async () => {
  const inv = await inventoryOrg(github(transport({ '/repos/acme-example/web/contents/.github/CODEOWNERS?ref=main': { status: 500, body: {} } })), ORG, { now: NOW });
  const web = inv.repos.find((r) => r.name === 'web')!;
  assert.deepEqual(web.codeowners, { path: '.github/CODEOWNERS', rules: 0, owners: [] });
  assert.deepEqual(web.notes, ['code owners not read: unexpected']);
});

// ---- The tool-neutral parts

test('detect: CI services and deploy tools by file path, whatever hosts the repository', () => {
  const paths = ['.gitlab-ci.yml', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', '.buildkite/pipeline.yml', 'services/a/Jenkinsfile', 'docs/.github/workflows/not-a-workflow.yml', '.github/workflows/nested/ignored.yml'];
  assert.deepEqual(detect(paths, CI_RULES).map((d) => d.id), ['gitlab-ci', 'jenkins', 'azure-pipelines', 'bitbucket-pipelines', 'buildkite']);
  const deploy = ['charts/app/Chart.yaml', 'Pulumi.yaml', 'serverless.yml', 'apps/site/fly.toml', 'render.yaml', 'wrangler.toml', 'firebase.json', 'compose.yaml', 'docker-compose.prod.yml', 'src/Dockerfile.md.txt/readme', 'notes/terraform.md', 'src/compose.ts'];
  assert.deepEqual(detect(deploy, DEPLOY_RULES).map((d) => d.id), ['docker-compose', 'kubernetes-helm', 'pulumi', 'serverless', 'fly', 'render', 'cloudflare-workers', 'firebase']);
  assert.deepEqual(detect([], CI_RULES), []);
  const many = Array.from({ length: 50 }, (_, i) => `infra/m${String(i).padStart(2, '0')}.tf`);
  const [tf] = detect(many, DEPLOY_RULES);
  assert.equal(tf!.fileCount, 50);
  assert.equal(tf!.files.length, MAX_EVIDENCE);
  for (const rules of [CI_RULES, DEPLOY_RULES]) assert.equal(new Set(rules.map((r) => r.id)).size, rules.length, 'rule ids are distinct');
});

test('parseCodeowners: owners are @names and email addresses; comments, sections and ownerless lines are not rules', () => {
  const body = ['# top', '', '[Backend]', '* @org/team-a @user.b', 'docs/ writer@acme.example # trailing', '/vendor/', '*.md @org/team-a', '^[Optional] @org/team-c', 'path\\ with\\ space @user.b'].join('\n');
  assert.deepEqual(parseCodeowners('CODEOWNERS', body), { path: 'CODEOWNERS', rules: 5, owners: ['@org/team-a', '@org/team-c', '@user.b', 'writer@acme.example'] });
  assert.deepEqual(parseCodeowners('CODEOWNERS', ''), { path: 'CODEOWNERS', rules: 0, owners: [] });
});

// ---- Systems and Connections

test('record: an inventory becomes Systems and Connections rows, and running it again changes nothing', async () => {
  await fresh();
  const inv = await inventoryOrg(github(transport()), ORG, { now: NOW });
  const summary = await recordInventory(db, inv);
  // 1 organisation + 5 repositories + 4 CI services + 7 deploy tools.
  assert.deepEqual(summary, { repos: 5, systems: 17, connections: 18, removed: 0 });

  const sys = await systems();
  assert.deepEqual(
    sys.map((s) => `${s.kind} ${s.name}`),
    [
      'ci ci:circleci', 'ci ci:github-actions', 'ci ci:jenkins', 'ci ci:travis-ci',
      'deploy deploy:docker', 'deploy deploy:docker-compose', 'deploy deploy:kubernetes-kustomize', 'deploy deploy:netlify', 'deploy deploy:procfile', 'deploy deploy:terraform', 'deploy deploy:vercel',
      'version-control github:acme-example',
      'repository github:acme-example/api', 'repository github:acme-example/docs-site', 'repository github:acme-example/empty-repo', 'repository github:acme-example/legacy-tools', 'repository github:acme-example/web',
    ],
  );
  assert.ok(sys.every((s) => s.source === 'github'));
  const org = sys.find((s) => s.name === 'github:acme-example')!;
  assert.deepEqual([org.external_id, org.attrs], [ORG, { tool: 'github', label: 'GitHub', repositories: 5 }]);
  const web = sys.find((s) => s.name === 'github:acme-example/web')!;
  assert.equal(web.external_id, 'acme-example/web');
  assert.equal(web.url, 'https://github.com/acme-example/web');
  assert.deepEqual(web.attrs, {
    default_branch: 'main', visibility: 'private', archived: false, fork: false, description: 'The storefront', pushed_at: '2026-12-01T10:00:00Z',
    languages: { TypeScript: 182340, CSS: 20110, JavaScript: 4020 }, primary_language: 'TypeScript', ci: ['github-actions'], deploy: ['docker', 'vercel'],
    codeowners: { path: '.github/CODEOWNERS', rules: 3, owners: ['@acme-example/payments', '@acme-example/web-team', '@sam-example', 'docs@acme.example'] },
    tree_truncated: false, notes: [],
  });
  assert.deepEqual(sys.find((s) => s.name === 'ci:github-actions')!.attrs, { label: 'GitHub Actions' });

  const con = await connections();
  assert.deepEqual(con.filter((c) => c.kind === 'data-feed').map((c) => [c.system, c.name, c.target, c.attrs]), [
    ['github:acme-example', 'data-feed:github', null, { access: 'read-only', repositories: 5, inventoried_at: NOW.toISOString() }],
  ]);
  assert.deepEqual(con.filter((c) => c.kind === 'hosted-on').map((c) => [c.system, c.target]), ['api', 'docs-site', 'empty-repo', 'legacy-tools', 'web'].map((r) => [`github:acme-example/${r}`, 'github:acme-example']));
  assert.deepEqual(con.filter((c) => c.kind === 'built-by').map((c) => [c.system, c.target]), [
    ['github:acme-example/api', 'ci:circleci'],
    ['github:acme-example/api', 'ci:jenkins'],
    ['github:acme-example/legacy-tools', 'ci:travis-ci'],
    ['github:acme-example/web', 'ci:github-actions'],
  ]);
  assert.deepEqual(con.filter((c) => c.kind === 'deployed-with').map((c) => `${c.system.split('/')[1]} ${c.target}`), [
    'api deploy:docker', 'api deploy:docker-compose', 'api deploy:kubernetes-kustomize', 'api deploy:terraform', 'docs-site deploy:netlify', 'legacy-tools deploy:procfile', 'web deploy:docker', 'web deploy:vercel',
  ]);
  assert.deepEqual(con.find((c) => c.system === 'github:acme-example/api' && c.target === 'deploy:terraform')!.attrs, { files: ['infra/main.tf', 'infra/variables.tf'], file_count: 2 });
  assert.equal(con.length, 18);

  // The token is nowhere in what was written.
  assert.ok(!JSON.stringify([sys, con]).includes(TOKEN));

  // Again: the same rows, no duplicates.
  const dump = async () => JSON.stringify([await systems(), await connections(), (await db.query('SELECT id, name FROM systems ORDER BY id')).rows]);
  const beforeRerun = await dump();
  assert.deepEqual(await recordInventory(db, inv), summary);
  assert.equal(await dump(), beforeRerun);
});

test('record: a later inventory updates the rows, drops connections that no longer hold and keeps what it did not see', async () => {
  await fresh();
  await recordInventory(db, await inventoryOrg(github(transport()), ORG, { now: NOW }));
  await db.query(`INSERT INTO systems (name) VALUES ('written-by-hand')`);
  await db.query(`INSERT INTO connections (system_id, name) SELECT id, 'kept-by-hand' FROM systems WHERE name = 'github:acme-example/web'`);
  await db.query(`UPDATE systems SET attrs = attrs || '{"owner": "platform team"}' WHERE name = 'ci:github-actions'`);

  // Later: web dropped Vercel and its workflows for a Jenkinsfile, and docs-site is gone from the organisation.
  const later = new Date('2026-12-20T09:00:00.000Z');
  const page2 = FIXTURE.routes[`/orgs/${ORG}/repos?type=all&per_page=2&page=2`]!.body as { name: string }[];
  const t = transport({
    [`/orgs/${ORG}/repos?type=all&per_page=2&page=2`]: { body: [page2.find((r) => r.name === 'legacy-tools'), (FIXTURE.routes[`/orgs/${ORG}/repos?type=all&per_page=2&page=3`]!.body as unknown[])[0]] },
    [`/orgs/${ORG}/repos?type=all&per_page=2&page=3`]: { body: [] },
    '/repos/acme-example/web/git/trees/main?recursive=1': { body: { truncated: false, tree: [{ path: 'Jenkinsfile', type: 'blob' }, { path: 'Dockerfile', type: 'blob' }] } },
  });
  const summary = await recordInventory(db, await inventoryOrg(github(t), ORG, { now: later }));
  assert.equal(summary.repos, 4);
  assert.equal(summary.removed, 2, 'web built-by github-actions and web deployed-with vercel');

  const web = (await connections()).filter((c) => c.system === 'github:acme-example/web');
  assert.deepEqual(web.map((c) => c.name), ['built-by:ci:jenkins', 'deployed-with:deploy:docker', 'hosted-on:github:acme-example', 'kept-by-hand'], 'a connection no feed wrote is left alone');
  const sys = await systems();
  assert.equal(sys.find((s) => s.name === 'github:acme-example/web')!.attrs.codeowners, null);
  assert.deepEqual(sys.find((s) => s.name === 'ci:github-actions')!.attrs, { label: 'GitHub Actions', owner: 'platform team' }, 'what someone added to a shared system survives');
  assert.ok(sys.some((s) => s.name === 'written-by-hand'));

  const seen = (await db.query<{ name: string; seen: string }>(`SELECT name, to_char(last_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS seen FROM systems WHERE kind = 'repository' ORDER BY name`)).rows;
  assert.deepEqual(seen.map((s) => `${s.name.split('/')[1]} ${s.seen}`), ['api 2026-12-20', 'docs-site 2026-12-15', 'empty-repo 2026-12-20', 'legacy-tools 2026-12-20', 'web 2026-12-20'], 'a repository that is gone keeps its row and its old date');
});

test('record: the kind lists in the migration equal SYSTEM_KINDS and CONNECTION_KINDS, and the database enforces them', async () => {
  await fresh();
  const allowed = async (constraint: string) => {
    const { rows } = await db.query<{ def: string }>('SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1', [constraint]);
    assert.equal(rows.length, 1, constraint);
    return [...rows[0]!.def.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  };
  assert.deepEqual(await allowed('systems_kind_check'), [...SYSTEM_KINDS]);
  assert.deepEqual(await allowed('connections_kind_check'), [...CONNECTION_KINDS]);
  await assert.rejects(db.query(`INSERT INTO systems (name, kind) VALUES ('x', 'spaceship')`), /systems_kind_check/);
  await db.query(`INSERT INTO systems (name) VALUES ('stub-style insert still works')`);
  const { rows } = await db.query<{ id: string; kind: string }>(`SELECT id, kind FROM systems`);
  assert.equal(rows[0]!.kind, 'other');
  await assert.rejects(db.query(`INSERT INTO connections (system_id, name, kind) VALUES ($1, 'c', 'wormhole')`, [rows[0]!.id]), /connections_kind_check/);
  await assert.rejects(db.query(`INSERT INTO connections (system_id, name, target_system_id) VALUES ($1, 'loop', $1)`, [rows[0]!.id]), /connections_not_to_itself/);
});

// ---- A second tool: nothing in Discovery changes

/** A made-up version control tool that holds its repositories in memory. It shares no code with the GitHub connector. */
function forgeVcs(repos: Record<string, { branch?: string; languages: Record<string, number>; files: Record<string, string> }>, seen: string[] = []): VersionControl {
  const find = (repo: VcsRepo) => repos[repo.name]!;
  return {
    tool: 'forge',
    label: 'Forge',
    codeownersPaths: ['.forge/OWNERS', 'OWNERS'],
    async listRepos(org) {
      seen.push(`list ${org}`);
      return Object.entries(repos).map(([name, r]) => ({ name, fullName: `${org}/${name}`, url: `https://forge.example/${org}/${name}`, defaultBranch: r.branch, visibility: 'internal' as const, archived: false, fork: false }));
    },
    async languages(repo) {
      return find(repo).languages;
    },
    async tree(repo) {
      return { paths: Object.keys(find(repo).files), truncated: false };
    },
    async readFile(repo, path) {
      seen.push(`read ${repo.name} ${path}`);
      return find(repo).files[path] ?? null;
    },
  };
}
const FORGE_REPOS = {
  ledger: { branch: 'trunk', languages: { Kotlin: 9000, Shell: 100 }, files: { '.gitlab-ci.yml': '', OWNERS: '* @ledger-team\n', 'deploy/Dockerfile': '', 'src/Main.kt': '' } },
  scratch: { languages: {}, files: {} },
};

test('a second tool: a fake implementation of the interface is inventoried and recorded by the same Discovery code', async () => {
  await fresh();
  const seen: string[] = [];
  const inv = await inventoryOrg(forgeVcs(FORGE_REPOS, seen), 'acme-labs', { now: NOW });
  assert.deepEqual(seen, ['list acme-labs', 'read ledger OWNERS'], "the tool's own code owners path is used");
  const ledger = inv.repos.find((r) => r.name === 'ledger')!;
  assert.deepEqual([ledger.primaryLanguage, ledger.ci.map((d) => d.id), ledger.deploy.map((d) => d.id), ledger.codeowners], ['Kotlin', ['gitlab-ci'], ['docker'], { path: 'OWNERS', rules: 1, owners: ['@ledger-team'] }]);

  // Both tools into one database: they share the CI and deploy systems and nothing else.
  await recordInventory(db, await inventoryOrg(github(transport()), ORG, { now: NOW }));
  assert.deepEqual(await recordInventory(db, inv), { repos: 2, systems: 5, connections: 5, removed: 0 });
  const sys = await systems();
  assert.deepEqual(sys.filter((s) => s.name.startsWith('forge:')).map((s) => [s.name, s.kind, s.source, s.url]), [
    ['forge:acme-labs', 'version-control', 'forge', null],
    ['forge:acme-labs/ledger', 'repository', 'forge', 'https://forge.example/acme-labs/ledger'],
    ['forge:acme-labs/scratch', 'repository', 'forge', 'https://forge.example/acme-labs/scratch'],
  ]);
  assert.equal(sys.filter((s) => s.name === 'deploy:docker').length, 1, 'one docker system for both tools');
  assert.equal(sys.length, 17 + 4, 'forge added its organisation, two repositories and ci:gitlab-ci');
  const con = (await connections()).filter((c) => c.source === 'forge');
  assert.deepEqual(con.map((c) => [c.system, c.kind, c.target]), [
    ['forge:acme-labs', 'data-feed', null],
    ['forge:acme-labs/ledger', 'built-by', 'ci:gitlab-ci'],
    ['forge:acme-labs/ledger', 'deployed-with', 'deploy:docker'],
    ['forge:acme-labs/ledger', 'hosted-on', 'forge:acme-labs'],
    ['forge:acme-labs/scratch', 'hosted-on', 'forge:acme-labs'],
  ]);
  assert.equal((await connections()).filter((c) => c.source === 'github').length, 18, "the other tool's connections are untouched");
});

test('a second tool: Discovery names no tool: only the registry and the GitHub connector know GitHub', () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));
  assert.deepEqual(files.sort(), ['cli.ts', 'github.ts', 'inventory.ts', 'record.ts', 'tools.ts', 'vcs.ts']);
  for (const file of ['inventory.ts', 'record.ts', 'vcs.ts', 'cli.ts']) {
    const source = readFileSync(join(SRC, file), 'utf8');
    assert.doesNotMatch(source, /from '\.\/github\.ts'/, `${file} does not import the GitHub connector`);
    assert.doesNotMatch(source, /\bfetch\(|api\.github\.com/, `${file} makes no request of its own`);
  }
  assert.match(readFileSync(join(SRC, 'tools.ts'), 'utf8'), /from '\.\/github\.ts'/);
  assert.deepEqual(Object.keys(VCS_TOOLS), ['github']);
  assert.equal(VCS_TOOLS.github!.tokenEnv, 'GITHUB_TOKEN');
});

// ---- The command

test('discover vcs: writes to the local database folder, prints counts only, and takes the token from the environment', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'lodestar-discovery-')), 'db');
  const t = transport();
  const tools = { github: { make: (deps: { token: string; fetch?: typeof fetch }) => githubVcs({ ...deps, pageSize: 2 }), tokenEnv: 'GITHUB_TOKEN' }, forge: { make: () => forgeVcs(FORGE_REPOS), tokenEnv: 'FORGE_TOKEN' } };
  const run = (flags: Parameters<typeof discoverCommand>[1], env: NodeJS.ProcessEnv) => captured(() => discoverCommand('vcs', flags, { env, fetch: t.fetch, tools, now: NOW }));

  const ok = await run({ org: ORG, embedded: true, 'data-dir': dir }, { GITHUB_TOKEN: TOKEN });
  assert.equal(ok.result, 0, ok.out);
  assert.match(ok.out, /inventoried 5 repositories read-only: 17 systems and 18 connections written, 0 stale connections removed/);
  assert.match(ok.out, /2 repositories were read only in part/);
  for (const secret of [TOKEN, 'acme', 'web', 'storefront', 'payments']) assert.ok(!ok.out.includes(secret), `the output names nothing it found (${secret})`);
  assert.ok(t.calls.length > 0 && t.calls.every((c) => c.method === 'GET'));

  // The same command with the second tool, another variable name, the same database.
  const forge = await run({ org: 'acme-labs', tool: 'forge', embedded: true, 'data-dir': dir, 'token-env': 'MY_FORGE_TOKEN' }, { MY_FORGE_TOKEN: 'forge-not-a-real-token' });
  assert.equal(forge.result, 0, forge.out);
  assert.match(forge.out, /inventoried 2 repositories read-only: 5 systems and 5 connections written/);

  const kept = await openEmbedded(dir);
  try {
    const sys = await systems(kept);
    assert.equal(sys.length, 21);
    assert.ok(!JSON.stringify([sys, await connections(kept)]).includes(TOKEN), 'the token is not in the database');
  } finally {
    await kept.close();
  }
});

test('discover vcs: refuses before any request when something is missing, and never repeats a value', async () => {
  const t = transport();
  const run = (sub: string | undefined, flags: Parameters<typeof discoverCommand>[1], env: NodeJS.ProcessEnv = { GITHUB_TOKEN: TOKEN }) => captured(() => discoverCommand(sub, flags, { env, fetch: t.fetch }));
  const full = { org: ORG, embedded: true, 'data-dir': join(tmpdir(), 'lodestar-discovery-never-made') };
  const cases: [string, Awaited<ReturnType<typeof run>>, RegExp][] = [
    ['no subcommand', await run(undefined, full), /usage: lodestar discover vcs/],
    ['no org', await run('vcs', { ...full, org: undefined }), /needs --org/],
    ['not embedded', await run('vcs', { ...full, embedded: undefined }), /pass --embedded/],
    ['no data dir', await run('vcs', { ...full, 'data-dir': undefined }), /needs --data-dir/],
    ['unknown tool', await run('vcs', { ...full, tool: 'cvs' }), /unknown version control tool\. Known: github/],
    ['a prototype name is not a tool', await run('vcs', { ...full, tool: 'constructor' }), /unknown version control tool/],
    ['no token', await run('vcs', full, {}), /environment variable GITHUB_TOKEN is not set/],
    ['blank token', await run('vcs', full, { GITHUB_TOKEN: '   ' }), /environment variable GITHUB_TOKEN is not set/],
    ['another variable, not set', await run('vcs', { ...full, 'token-env': 'ACME_VCS_TOKEN' }), /environment variable ACME_VCS_TOKEN is not set/],
    ['a value where a name belongs', await run('vcs', { ...full, 'token-env': TOKEN }), /takes the name of an environment variable, not a value/],
  ];
  for (const [what, got, message] of cases) {
    assert.equal(got.result, 1, what);
    assert.match(got.out, message, what);
    assert.ok(!got.out.includes(TOKEN), what);
  }
  assert.equal(t.calls.length, 0, 'nothing was requested');

  // A refused token: one plain line, no database written.
  const refused = transport({ [`/orgs/${ORG}/repos?type=all&per_page=100&page=1`]: { status: 401, body: { message: `Bad credentials ${TOKEN}` } } });
  const got = await captured(() => discoverCommand('vcs', full, { env: { GITHUB_TOKEN: TOKEN }, fetch: refused.fetch }));
  assert.equal(got.result, 1);
  assert.equal(got.out, 'error: GitHub refused the token: it is wrong, expired or revoked');
});

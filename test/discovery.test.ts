import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEmbedded, type Db } from '../src/db/engine.ts';
import { migrate } from '../src/db/migrate.ts';
import { EXIT_PARTIAL, discoverCommand } from '../src/discovery/cli.ts';
import { GITHUB_API_ORIGIN, GITHUB_API_VERSION, githubVcs } from '../src/discovery/github.ts';
import { CI_RULES, DEPLOY_RULES, MAX_EVIDENCE, NETWORK_STOP, detect, inventoryOrg, parseCodeowners } from '../src/discovery/inventory.ts';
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
  assert.deepEqual([web.unknown, web.notes], [[], []]);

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
  assert.deepEqual(api.unknown, ['files'], 'a file list that was cut short is not a complete answer; the code owners file was seen, so that part is known');

  const docs = by['docs-site']!;
  assert.equal(docs.archived, true);
  assert.equal(docs.visibility, 'public');
  assert.equal(docs.description, undefined);
  assert.deepEqual([docs.ci, docs.deploy.map((d) => d.id), docs.codeowners], [[], ['netlify'], null]);

  const legacy = by['legacy-tools']!;
  assert.equal(legacy.fork, true);
  assert.equal(legacy.visibility, 'internal');
  assert.deepEqual(legacy.languages, {}, 'a refused read is not guessed');
  assert.deepEqual(legacy.unknown, ['languages'], 'and it is unknown, not empty');
  assert.equal(legacy.primaryLanguage, undefined);
  assert.deepEqual(legacy.notes, ['languages not read: forbidden'], 'one refused read is noted and the inventory goes on');
  assert.deepEqual([legacy.ci.map((d) => d.id), legacy.deploy.map((d) => d.id)], [['travis-ci'], ['procfile']]);

  const empty = by['empty-repo']!;
  assert.equal(empty.visibility, 'private', 'falls back to the `private` flag');
  assert.deepEqual([empty.languages, empty.ci, empty.deploy, empty.codeowners, empty.notes, empty.unknown], [{}, [], [], null, [], []], 'a repository with no commits is empty (GitHub says so: 409), not an error and not unknown');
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

test('github: a read that fails or is not understood is unknown, never empty', async () => {
  const webOf = async (over: Record<string, Route>) => (await inventoryOrg(github(transport(over)), ORG, { now: NOW })).repos.find((r) => r.name === 'web')!;
  const owners = '/repos/acme-example/web/contents/.github/CODEOWNERS?ref=main';
  const tree = '/repos/acme-example/web/git/trees/main?recursive=1';
  const languages = '/repos/acme-example/web/languages';

  // Code owners: a server error, a file that is listed and then "not there", a file too large to read.
  for (const [route, note] of [
    [{ status: 500, body: {} }, 'code owners not read: unexpected'],
    [{ status: 404, body: {} }, 'code owners not read: the file is listed but the tool did not return it'],
    [{ text: 'x'.repeat(1_000_001) }, 'code owners not read: unexpected'],
  ] as [Route, string][]) {
    const web = await webOf({ [owners]: route });
    assert.deepEqual([web.codeowners, web.unknown, web.notes], [null, ['codeowners'], [note]]);
    assert.equal(web.ci.length, 1, 'the parts that were read are still reported');
  }

  // Files: every answer but 200 and the 409 of an empty repository. A 404 can mean "you may not see this"; a 301 is a renamed repository.
  for (const [route, kind] of [[{ status: 404, body: {} }, 'not-found'], [{ status: 503, body: {} }, 'unexpected'], [{ status: 301, body: {} }, 'unexpected'], [{ body: { message: 'no tree here' } }, 'unexpected'], [{ text: 'not json' }, 'unexpected']] as [Route, string][]) {
    const web = await webOf({ [tree]: route });
    assert.deepEqual([web.ci, web.deploy, web.codeowners], [[], [], null], 'nothing is claimed');
    assert.deepEqual([web.unknown, web.notes], [['files', 'codeowners'], [`files not read: ${kind}`]], 'and nothing is taken for absent');
    assert.equal(web.primaryLanguage, 'TypeScript');
  }

  // Languages: a server error, or an answer that is not a language report.
  for (const route of [{ status: 502, body: {} }, { body: ['TypeScript'] }] as Route[]) {
    const web = await webOf({ [languages]: route });
    assert.deepEqual([web.languages, web.primaryLanguage, web.unknown, web.notes], [{}, undefined, ['languages'], ['languages not read: unexpected']]);
  }

  // A truncated file list that does not show a code owners file: the file may be there unseen.
  const cut = await webOf({ [tree]: { body: { truncated: true, tree: [{ path: 'Dockerfile', type: 'blob' }] } } });
  assert.deepEqual([cut.deploy.map((d) => d.id), cut.codeowners, cut.unknown], [['docker'], null, ['files', 'codeowners']]);
});

test('github: a tool that cannot be reached stops the inventory; one repository that cannot be reached does not', async () => {
  const down = (match: (url: string) => boolean): typeof fetch => {
    const t = transport();
    return (async (input: string | URL | Request, init?: RequestInit) => {
      if (match(String(input))) throw new Error(`socket hang up, Bearer ${TOKEN}`);
      return t.fetch(input, init);
    }) as typeof fetch;
  };
  const one = await inventoryOrg(github({ fetch: down((u) => u.includes('/repos/acme-example/web/')) }), ORG, { now: NOW });
  assert.deepEqual(one.repos.find((r) => r.name === 'web')!.unknown, ['languages', 'files', 'codeowners']);
  assert.deepEqual(one.repos.filter((r) => r.unknown.length).map((r) => r.name), ['api', 'legacy-tools', 'web']);

  assert.equal(NETWORK_STOP, 3);
  const err = await inventoryOrg(github({ fetch: down((u) => u.includes('/repos/')) }), ORG).then(() => null, (e: unknown) => e as VcsError);
  assert.ok(err instanceof VcsError);
  assert.equal(err.kind, 'network');
  assert.match(err.message, /could not be reached for 3 repositories in a row/);
  assert.ok(!err.message.includes(TOKEN));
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
  const partial = [
    { repo: 'acme-example/api', unknown: ['files'] },
    { repo: 'acme-example/legacy-tools', unknown: ['languages'] },
  ];
  assert.deepEqual(summary, { repos: 5, systems: 17, connections: 18, removed: 0, partial });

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
    tree_truncated: false, unknown: [], notes: [],
  });
  const legacy = sys.find((s) => s.name === 'github:acme-example/legacy-tools')!;
  assert.deepEqual([legacy.attrs.languages, legacy.attrs.primary_language, legacy.attrs.unknown], [null, null, ['languages']], 'languages that were never read are stored as unknown (null), not as an empty report');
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

/** Everything Discovery stored, as one comparable value (ids and dates left out). */
const stored = async () => ({ systems: await systems(), connections: await connections() });
/** The fixture with every read made whole, so that a first run stores a complete inventory. */
const WHOLE: Record<string, Route> = {
  '/repos/acme-example/legacy-tools/languages': { body: { Perl: 5000, Shell: 300 } },
  '/repos/acme-example/api/git/trees/release%2F2026?recursive=1': { body: { ...(FIXTURE.routes['/repos/acme-example/api/git/trees/release%2F2026?recursive=1']!.body as object), truncated: false } },
};
const perRepo = (url: string) => url.includes('/repos/acme-example/') && !url.includes('/orgs/');

test('record: a second run whose per-repository reads all fail deletes nothing and overwrites nothing', async () => {
  // The reviewer's scenario on PR 9: the listing succeeds, then every read of a repository fails.
  for (const [how, failing] of [
    ['HTTP 503', (t: { fetch: typeof fetch }) => (async (input: string | URL | Request, init?: RequestInit) => (perRepo(String(input)) ? new Response('{}', { status: 503 }) : t.fetch(input, init))) as typeof fetch],
    ['HTTP 404', (t: { fetch: typeof fetch }) => (async (input: string | URL | Request, init?: RequestInit) => (perRepo(String(input)) ? new Response('{}', { status: 404 }) : t.fetch(input, init))) as typeof fetch],
  ] as [string, (t: { fetch: typeof fetch }) => typeof fetch][]) {
    await fresh();
    const first = await recordInventory(db, await inventoryOrg(github(transport(WHOLE)), ORG, { now: NOW }));
    assert.deepEqual([first.connections, first.removed, first.partial], [18, 0, []], 'a complete first run');
    const before = await stored();
    assert.equal(before.connections.length, 18);

    const later = new Date('2026-12-16T12:00:00.000Z');
    const inv = await inventoryOrg(github({ fetch: failing(transport(WHOLE)) }), ORG, { now: later });
    assert.ok(inv.repos.every((r) => r.unknown.includes('languages') && r.unknown.includes('files') && r.unknown.includes('codeowners')), how);
    const second = await recordInventory(db, inv);
    assert.equal(second.removed, 0, `${how}: nothing is removed on the strength of a failed read`);
    assert.deepEqual(second.partial.map((p) => p.repo), ['api', 'docs-site', 'empty-repo', 'legacy-tools', 'web'].map((r) => `acme-example/${r}`), 'every repository is reported');
    assert.ok(second.partial.every((p) => p.unknown.join() === 'languages,files,codeowners'));

    const after = await stored();
    assert.equal(after.connections.length, 18, `${how}: all 18 connections survive`);
    assert.deepEqual(after.connections, before.connections.map((c) => (c.kind === 'data-feed' ? { ...c, attrs: { ...c.attrs, inventoried_at: later.toISOString() } } : c)), 'kind, target and evidence of every connection are as the first run wrote them');
    // What the first run learned about each repository is still there: only the record of this run changed.
    const facts = (s: SystemRow) => ({ ...s, attrs: { ...s.attrs, unknown: undefined, notes: undefined } });
    assert.deepEqual(after.systems.map(facts), before.systems.map(facts));
    const web = after.systems.find((s) => s.name === 'github:acme-example/web')!;
    assert.deepEqual(web.attrs.languages, { TypeScript: 182340, CSS: 20110, JavaScript: 4020 });
    assert.deepEqual([web.attrs.primary_language, web.attrs.ci, web.attrs.deploy, web.attrs.codeowners.rules], ['TypeScript', ['github-actions'], ['docker', 'vercel'], 3]);
    assert.deepEqual(web.attrs.unknown, ['languages', 'files', 'codeowners'], 'the row says which parts are kept from before');
    assert.equal(web.attrs.notes.length, 2);
  }
});

test('record: one failed read keeps that part and still updates and prunes the parts that were read', async () => {
  await fresh();
  await recordInventory(db, await inventoryOrg(github(transport(WHOLE)), ORG, { now: NOW }));
  const tree = '/repos/acme-example/web/git/trees/main?recursive=1';
  const webNow = async () => {
    const all = await stored();
    return { attrs: all.systems.find((s) => s.name === 'github:acme-example/web')!.attrs, links: all.connections.filter((c) => c.system === 'github:acme-example/web').map((c) => c.name) };
  };

  // Languages fail, the file list is whole and no longer shows Vercel: languages are kept, Vercel goes.
  let s = await recordInventory(db, await inventoryOrg(github(transport({ ...WHOLE, '/repos/acme-example/web/languages': { status: 500, body: {} }, [tree]: { body: { truncated: false, tree: [{ path: 'Dockerfile', type: 'blob' }, { path: '.github/workflows/ci.yml', type: 'blob' }] } } })), ORG, { now: NOW }));
  assert.deepEqual([s.removed, s.partial], [1, [{ repo: 'acme-example/web', unknown: ['languages'] }]], 'a complete read that no longer shows a connection removes it');
  let web = await webNow();
  assert.deepEqual([web.attrs.languages, web.attrs.primary_language], [{ TypeScript: 182340, CSS: 20110, JavaScript: 4020 }, 'TypeScript']);
  assert.deepEqual([web.attrs.deploy, web.attrs.codeowners, web.links], [['docker'], null, ['built-by:ci:github-actions', 'deployed-with:deploy:docker', 'hosted-on:github:acme-example']], 'a whole file list without a code owners file says there is none');

  // The file list fails, languages are read and changed: languages are updated, connections are kept.
  s = await recordInventory(db, await inventoryOrg(github(transport({ ...WHOLE, '/repos/acme-example/web/languages': { body: { Rust: 9 } }, [tree]: { status: 502, body: {} } })), ORG, { now: NOW }));
  assert.deepEqual([s.removed, s.partial], [0, [{ repo: 'acme-example/web', unknown: ['files', 'codeowners'] }]]);
  web = await webNow();
  assert.deepEqual([web.attrs.languages, web.attrs.primary_language, web.attrs.deploy, web.links.length], [{ Rust: 9 }, 'Rust', ['docker'], 3]);

  // Everything read again: the row is whole and says so.
  s = await recordInventory(db, await inventoryOrg(github(transport(WHOLE)), ORG, { now: NOW }));
  web = await webNow();
  assert.deepEqual([s.partial, web.attrs.unknown, web.attrs.notes, web.attrs.deploy, web.attrs.codeowners.rules], [[], [], [], ['docker', 'vercel'], 3]);
});

test('record: a truncated file list adds what it shows and removes nothing that fell outside the cut', async () => {
  await fresh();
  await recordInventory(db, await inventoryOrg(github(transport(WHOLE)), ORG, { now: NOW }));
  const before = await stored();
  const tree = '/repos/acme-example/web/git/trees/main?recursive=1';
  // Cut short: one workflow is still seen, the Dockerfile, vercel.json and the code owners file fell outside, and a Jenkinsfile is new.
  const cut = { [tree]: { body: { truncated: true, tree: [{ path: '.github/workflows/ci.yml', type: 'blob' }, { path: 'Jenkinsfile', type: 'blob' }] } } };
  const summary = await recordInventory(db, await inventoryOrg(github(transport({ ...WHOLE, ...cut })), ORG, { now: NOW }));
  assert.deepEqual([summary.removed, summary.partial], [0, [{ repo: 'acme-example/web', unknown: ['files', 'codeowners'] }]]);

  const after = await stored();
  const links = (all: typeof after) => all.connections.filter((c) => c.system === 'github:acme-example/web');
  assert.deepEqual(links(after).map((c) => c.name), ['built-by:ci:github-actions', 'built-by:ci:jenkins', 'deployed-with:deploy:docker', 'deployed-with:deploy:vercel', 'hosted-on:github:acme-example'], 'what was seen is added; what fell outside the cut stays');
  assert.deepEqual(links(after).find((c) => c.target === 'ci:github-actions')!.attrs, { files: ['.github/workflows/ci.yml', '.github/workflows/deploy.yaml'], file_count: 2 }, 'the evidence of a connection that is already stored is not replaced by a partial list');
  assert.deepEqual(links(after).find((c) => c.target === 'ci:jenkins')!.attrs, { files: ['Jenkinsfile'], file_count: 1 });
  const web = after.systems.find((s) => s.name === 'github:acme-example/web')!;
  assert.deepEqual([web.attrs.ci, web.attrs.deploy, web.attrs.codeowners.rules, web.attrs.tree_truncated, web.attrs.unknown], [['github-actions', 'jenkins'], ['docker', 'vercel'], 3, true, ['files', 'codeowners']]);
  assert.deepEqual(after.connections.filter((c) => c.system !== 'github:acme-example/web'), before.connections.filter((c) => c.system !== 'github:acme-example/web'), 'the other repositories are as they were');

  // The same on a database that has nothing yet: what was seen is stored, and marked incomplete.
  await fresh();
  await recordInventory(db, await inventoryOrg(github(transport({ ...WHOLE, ...cut })), ORG, { now: NOW }));
  const firstTime = (await systems()).find((s) => s.name === 'github:acme-example/web')!;
  assert.deepEqual([firstTime.attrs.ci, firstTime.attrs.deploy, firstTime.attrs.codeowners, firstTime.attrs.unknown], [['github-actions', 'jenkins'], [], null, ['files', 'codeowners']]);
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
  assert.deepEqual(await recordInventory(db, inv), { repos: 2, systems: 5, connections: 5, removed: 0, partial: [] });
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
  assert.equal(EXIT_PARTIAL, 2);
  assert.equal(ok.result, EXIT_PARTIAL, 'the fixture has a refused languages read and a truncated file list: written, and the exit code says partial');
  assert.match(ok.out, /inventoried 5 repositories read-only: 17 systems and 18 connections written, 0 stale connections removed/);
  assert.match(ok.out, /partial: 2 of 5 repositories were not read whole \(languages: 1, files \(CI and deploy configs\): 1\)/);
  assert.match(ok.out, /nothing was deleted or overwritten/);
  for (const secret of [TOKEN, 'acme', 'web', 'storefront', 'payments', 'legacy']) assert.ok(!ok.out.includes(secret), `the output names nothing it found (${secret})`);
  // Asked for, the repositories are named, each with what is unknown.
  const listed = await run({ org: ORG, embedded: true, 'data-dir': dir, 'list-partial': true }, { GITHUB_TOKEN: TOKEN });
  assert.equal(listed.result, EXIT_PARTIAL);
  assert.match(listed.out, /^  acme-example\/api: files \(CI and deploy configs\) unknown$/m);
  assert.match(listed.out, /^  acme-example\/legacy-tools: languages unknown$/m);
  assert.ok(!listed.out.includes(TOKEN));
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

test('discover vcs: a run with failed reads keeps the earlier rows, reports them and exits 2', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'lodestar-discovery-')), 'db');
  const tools = { github: { make: (deps: { token: string; fetch?: typeof fetch }) => githubVcs({ ...deps, pageSize: 2 }), tokenEnv: 'GITHUB_TOKEN' } };
  const run = (doFetch: typeof fetch, flags: Parameters<typeof discoverCommand>[1] = {}) => captured(() => discoverCommand('vcs', { org: ORG, embedded: true, 'data-dir': dir, ...flags }, { env: { GITHUB_TOKEN: TOKEN }, fetch: doFetch, tools, now: NOW }));
  const whole = transport(WHOLE);
  const count = async () => {
    const kept = await openEmbedded(dir);
    try {
      return [(await connections(kept)).length, (await systems(kept)).find((s) => s.name === 'github:acme-example/web')!.attrs.languages];
    } finally {
      await kept.close();
    }
  };

  const first = await run(whole.fetch);
  assert.equal(first.result, 0, first.out);
  assert.doesNotMatch(first.out, /partial/);
  assert.deepEqual(await count(), [18, { TypeScript: 182340, CSS: 20110, JavaScript: 4020 }]);

  // GitHub answers the listing and then 503 for everything else.
  const failing = (async (input: string | URL | Request, init?: RequestInit) => (perRepo(String(input)) ? new Response('{}', { status: 503 }) : whole.fetch(input, init))) as typeof fetch;
  const second = await run(failing, { 'list-partial': true });
  assert.equal(second.result, EXIT_PARTIAL, second.out);
  assert.match(second.out, /0 stale connections removed/);
  assert.match(second.out, /partial: 5 of 5 repositories were not read whole \(languages: 5, files \(CI and deploy configs\): 5, code owners: 5\)/);
  for (const r of ['api', 'docs-site', 'empty-repo', 'legacy-tools', 'web']) assert.ok(second.out.includes(`  acme-example/${r}: languages, files (CI and deploy configs), code owners unknown`), r);
  assert.match(second.out, /exit 2/);
  assert.deepEqual(await count(), [18, { TypeScript: 182340, CSS: 20110, JavaScript: 4020 }], 'the first run is intact');

  // The network drops after the listing: the inventory stops, exit 1, nothing is written.
  const dropped = (async (input: string | URL | Request, init?: RequestInit) => {
    if (perRepo(String(input))) throw new Error('socket hang up');
    return whole.fetch(input, init);
  }) as typeof fetch;
  const third = await run(dropped);
  assert.equal(third.result, 1);
  assert.match(third.out, /^error: GitHub could not be reached for 3 repositories in a row/);
  assert.deepEqual(await count(), [18, { TypeScript: 182340, CSS: 20110, JavaScript: 4020 }]);
});

// ---- Unknown or empty: every answer GitHub can give in a form this connector does not expect

const PAGE1 = `/orgs/${ORG}/repos?type=all&per_page=2&page=1`;
const WEB = '/repos/acme-example/web';
const WEB_TREE = `${WEB}/git/trees/main?recursive=1`;
/** The listing with the `web` item changed: `undefined` takes a field away. */
const webListed = (change: Record<string, unknown>): Record<string, Route> => {
  const items = FIXTURE.routes[PAGE1]!.body as Record<string, unknown>[];
  return {
    [PAGE1]: {
      body: items.map((item) => {
        if (item.name !== 'web') return item;
        const next: Record<string, unknown> = { ...item, ...change };
        for (const [k, v] of Object.entries(change)) if (v === undefined) delete next[k];
        return next;
      }),
    },
  };
};
const blob = (path: unknown) => ({ path, type: 'blob' });

interface ShapeCase {
  what: string;
  over: Record<string, Route>;
  /** The parts of `web` that must be unknown. Empty: the answer is positive and complete. */
  unknown: string[];
  /** For a positive answer: what the row must say afterwards, and how many connections go. */
  empty?: { removed: number; attrs: Record<string, unknown> };
}
const NO_FILES = { removed: 3, attrs: { ci: [], deploy: [], codeowners: null, tree_truncated: false } };
const SHAPES: ShapeCase[] = [
  // The listing item. No default branch: no file can be asked for, so GitHub said nothing about files.
  { what: 'listing: default_branch absent', over: webListed({ default_branch: undefined }), unknown: ['details', 'files', 'codeowners'] },
  { what: 'listing: default_branch null', over: webListed({ default_branch: null }), unknown: ['details', 'files', 'codeowners'] },
  { what: 'listing: default_branch a number', over: webListed({ default_branch: 7 }), unknown: ['details', 'files', 'codeowners'] },
  { what: 'listing: default_branch blank', over: webListed({ default_branch: ' ' }), unknown: ['details', 'files', 'codeowners'] },
  { what: 'listing: archived absent', over: webListed({ archived: undefined }), unknown: ['details'] },
  { what: 'listing: archived a string', over: webListed({ archived: 'true' }), unknown: ['details'] },
  { what: 'listing: fork null', over: webListed({ fork: null }), unknown: ['details'] },
  { what: 'listing: no visibility and no private', over: webListed({ visibility: undefined, private: undefined }), unknown: ['details'] },
  { what: 'listing: visibility a word GitHub does not use, private null', over: webListed({ visibility: 'secret', private: null }), unknown: ['details'] },
  { what: 'listing: description absent', over: webListed({ description: undefined }), unknown: ['details'] },
  { what: 'listing: description a number', over: webListed({ description: 5 }), unknown: ['details'] },
  { what: 'listing: pushed_at absent', over: webListed({ pushed_at: undefined }), unknown: ['details'] },
  { what: 'listing: pushed_at a number', over: webListed({ pushed_at: 1765000000 }), unknown: ['details'] },
  // Positive answers in the listing: null is how GitHub says "none".
  { what: 'listing: description null', over: webListed({ description: null }), unknown: [], empty: { removed: 0, attrs: { description: null } } },
  { what: 'listing: pushed_at null', over: webListed({ pushed_at: null }), unknown: [], empty: { removed: 0, attrs: { pushed_at: null } } },

  // Languages.
  { what: 'languages: null', over: { [`${WEB}/languages`]: { body: null } }, unknown: ['languages'] },
  { what: 'languages: a list', over: { [`${WEB}/languages`]: { body: [] } }, unknown: ['languages'] },
  { what: 'languages: a string', over: { [`${WEB}/languages`]: { body: 'TypeScript' } }, unknown: ['languages'] },
  { what: 'languages: a size that is a string', over: { [`${WEB}/languages`]: { body: { TypeScript: '182340' } } }, unknown: ['languages'] },
  { what: 'languages: a size that is null', over: { [`${WEB}/languages`]: { body: { TypeScript: 182340, CSS: null } } }, unknown: ['languages'] },
  { what: 'languages: a negative size', over: { [`${WEB}/languages`]: { body: { TypeScript: -1 } } }, unknown: ['languages'] },
  { what: 'languages: not JSON', over: { [`${WEB}/languages`]: { text: '<html>' } }, unknown: ['languages'] },
  { what: 'languages: HTTP 204', over: { [`${WEB}/languages`]: { status: 204, text: '' } }, unknown: ['languages'] },
  { what: 'languages: an empty report', over: { [`${WEB}/languages`]: { body: {} } }, unknown: [], empty: { removed: 0, attrs: { languages: {}, primary_language: null } } },
  { what: 'languages: only a size of zero', over: { [`${WEB}/languages`]: { body: { TypeScript: 0 } } }, unknown: [], empty: { removed: 0, attrs: { languages: {}, primary_language: null } } },

  // The file list.
  { what: 'files: null', over: { [WEB_TREE]: { body: null } }, unknown: ['files', 'codeowners'] },
  { what: 'files: a list', over: { [WEB_TREE]: { body: [] } }, unknown: ['files', 'codeowners'] },
  { what: 'files: an empty object', over: { [WEB_TREE]: { body: {} } }, unknown: ['files', 'codeowners'] },
  { what: 'files: tree null', over: { [WEB_TREE]: { body: { truncated: false, tree: null } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: tree an object', over: { [WEB_TREE]: { body: { truncated: false, tree: {} } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: truncated absent', over: { [WEB_TREE]: { body: { tree: [] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: truncated null', over: { [WEB_TREE]: { body: { truncated: null, tree: [] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: truncated a string', over: { [WEB_TREE]: { body: { truncated: 'false', tree: [] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: an entry that is null', over: { [WEB_TREE]: { body: { truncated: false, tree: [null] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: an entry that is a string', over: { [WEB_TREE]: { body: { truncated: false, tree: ['Dockerfile'] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: an entry without a type', over: { [WEB_TREE]: { body: { truncated: false, tree: [{ path: 'Dockerfile' }] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: a file without a path', over: { [WEB_TREE]: { body: { truncated: false, tree: [{ type: 'blob' }] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: a file whose path is a number', over: { [WEB_TREE]: { body: { truncated: false, tree: [blob(5)] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: a file whose path is null', over: { [WEB_TREE]: { body: { truncated: false, tree: [blob(null)] } } }, unknown: ['files', 'codeowners'] },
  { what: 'files: not JSON', over: { [WEB_TREE]: { text: 'oops' } }, unknown: ['files', 'codeowners'] },
  { what: 'files: HTTP 404', over: { [WEB_TREE]: { status: 404, body: {} } }, unknown: ['files', 'codeowners'] },
  { what: 'files: HTTP 301', over: { [WEB_TREE]: { status: 301, body: {} } }, unknown: ['files', 'codeowners'] },
  { what: 'files: HTTP 204', over: { [WEB_TREE]: { status: 204, text: '' } }, unknown: ['files', 'codeowners'] },
  { what: 'files: cut short and empty', over: { [WEB_TREE]: { body: { truncated: true, tree: [] } } }, unknown: ['files', 'codeowners'] },
  // The positive answers: GitHub said, on a whole answer, that there are no files.
  { what: 'files: HTTP 409, a repository with no commits', over: { [WEB_TREE]: { status: 409, body: { message: 'Git Repository is empty.' } } }, unknown: [], empty: NO_FILES },
  { what: 'files: a whole, empty list', over: { [WEB_TREE]: { body: { truncated: false, tree: [] } } }, unknown: [], empty: NO_FILES },
  { what: 'files: a whole list of folders only', over: { [WEB_TREE]: { body: { truncated: false, tree: [{ path: 'src', type: 'tree' }, { path: 'vendor/lib', type: 'commit' }] } } }, unknown: [], empty: NO_FILES },

  // The code owners file, listed by the file list.
  { what: 'code owners: listed, then HTTP 404', over: { [`${WEB}/contents/.github/CODEOWNERS?ref=main`]: { status: 404, body: {} } }, unknown: ['codeowners'] },
  { what: 'code owners: HTTP 500', over: { [`${WEB}/contents/.github/CODEOWNERS?ref=main`]: { status: 500, body: {} } }, unknown: ['codeowners'] },
  { what: 'code owners: an empty file', over: { [`${WEB}/contents/.github/CODEOWNERS?ref=main`]: { text: '' } }, unknown: [], empty: { removed: 0, attrs: { codeowners: { path: '.github/CODEOWNERS', rules: 0, owners: [] } } } },
];

test('unknown or empty: only a positive, complete answer empties or deletes; every other shape keeps what is stored and is reported', async () => {
  const webOf = (all: Awaited<ReturnType<typeof stored>>) => ({
    row: all.systems.find((s) => s.name === 'github:acme-example/web')!,
    links: all.connections.filter((c) => c.system === 'github:acme-example/web'),
  });
  // `unknown`, `notes` and `tree_truncated` describe this run's reads, not the repository.
  const facts = (s: SystemRow) => ({ ...s, attrs: { ...s.attrs, unknown: undefined, notes: undefined, tree_truncated: undefined } });
  let unknowns = 0;
  let empties = 0;
  for (const c of SHAPES) {
    await fresh();
    const first = await recordInventory(db, await inventoryOrg(github(transport(WHOLE)), ORG, { now: NOW }));
    assert.deepEqual([first.removed, first.partial], [0, []], 'a complete first run');
    const before = await stored();
    assert.equal(webOf(before).links.length, 4);

    const inv = await inventoryOrg(github(transport({ ...WHOLE, ...c.over })), ORG, { now: NOW });
    assert.deepEqual(inv.repos.find((r) => r.name === 'web')!.unknown, c.unknown, c.what);
    const second = await recordInventory(db, inv);
    const after = await stored();
    const web = webOf(after);
    assert.deepEqual(web.row.attrs.unknown, c.unknown, `${c.what}: the row says what is unknown`);

    if (c.unknown.length) {
      unknowns++;
      assert.equal(second.removed, 0, `${c.what}: nothing is removed`);
      assert.deepEqual(second.partial, [{ repo: 'acme-example/web', unknown: c.unknown }], `${c.what}: the repository is reported`);
      assert.deepEqual(after.connections, before.connections, `${c.what}: every connection is as it was`);
      assert.deepEqual(after.systems.map(facts), before.systems.map(facts), `${c.what}: nothing that was stored is overwritten`);
    } else {
      empties++;
      assert.deepEqual(second.partial, [], `${c.what}: a positive answer is not partial`);
      assert.equal(second.removed, c.empty!.removed, `${c.what}: removed`);
      for (const [k, v] of Object.entries(c.empty!.attrs)) assert.deepEqual(web.row.attrs[k], v, `${c.what}: ${k}`);
      assert.equal(web.links.length, 4 - c.empty!.removed, c.what);
    }
  }
  assert.ok(unknowns >= 40 && empties >= 8, 'both kinds of answer are covered');
});

test('unknown or empty: a field the listing did not give keeps its stored value, whatever that was', async () => {
  // docs-site is archived and public: a listing item that no longer says so must not unarchive it.
  await fresh();
  await recordInventory(db, await inventoryOrg(github(transport(WHOLE)), ORG, { now: NOW }));
  const page2 = `/orgs/${ORG}/repos?type=all&per_page=2&page=2`;
  const bare = (FIXTURE.routes[page2]!.body as Record<string, unknown>[]).map((item) => (item.name === 'docs-site' ? { name: 'docs-site' } : item));
  const inv = await inventoryOrg(github(transport({ ...WHOLE, [page2]: { body: bare } })), ORG, { now: NOW });
  const docs = inv.repos.find((r) => r.name === 'docs-site')!;
  assert.deepEqual([...docs.unread!].sort(), ['archived', 'defaultBranch', 'description', 'fork', 'pushedAt', 'visibility']);
  assert.deepEqual([docs.archived, docs.fork, docs.defaultBranch, docs.visibility], [undefined, undefined, undefined, 'unknown']);
  assert.deepEqual(docs.unknown, ['details', 'files', 'codeowners']);
  assert.match(docs.notes[0]!, /^not understood in the listing: /);
  const s = await recordInventory(db, inv);
  assert.deepEqual([s.removed, s.partial], [0, [{ repo: 'acme-example/docs-site', unknown: ['details', 'files', 'codeowners'] }]]);
  const row = (await systems()).find((r) => r.name === 'github:acme-example/docs-site')!;
  assert.deepEqual([row.attrs.archived, row.attrs.fork, row.attrs.visibility, row.attrs.default_branch, row.attrs.pushed_at, row.url], [true, false, 'public', 'main', '2024-03-02T12:00:00Z', 'https://github.com/acme-example/docs-site']);

  // Never stored and not understood: null (unknown), never false or "none".
  await fresh();
  await recordInventory(db, inv);
  const fresh1 = (await systems()).find((r) => r.name === 'github:acme-example/docs-site')!;
  assert.deepEqual([fresh1.attrs.archived, fresh1.attrs.fork, fresh1.attrs.visibility, fresh1.attrs.default_branch, fresh1.attrs.ci, fresh1.attrs.languages], [null, null, 'unknown', null, [], { HTML: 9000 }]);
});

test('unknown or empty: a listing entry that cannot be placed fails the listing, and nothing is requested without a default branch', async () => {
  for (const [what, entry] of [['null', null], ['a string', 'web'], ['a list', []], ['no name', { full_name: 'acme-example/web', default_branch: 'main' }], ['name null', { name: null }], ['name a number', { name: 7 }], ['name blank', { name: ' ' }]] as [string, unknown][]) {
    const t = transport({ [PAGE1]: { body: [entry, (FIXTURE.routes[PAGE1]!.body as unknown[])[1]] } });
    await assert.rejects(inventoryOrg(github(t), ORG), (e) => e instanceof VcsError && e.kind === 'unexpected' && /not understood/.test(e.message), what);
    assert.ok(t.calls.every((c) => c.url.includes('/orgs/')), `${what}: no repository is read after a listing that failed`);
  }

  // Without the branch there is no question to ask: no files request and no contents request goes out.
  const t = transport({ ...WHOLE, ...webListed({ default_branch: undefined }) });
  const vcs = github(t);
  const web = (await vcs.listRepos(ORG)).find((r) => r.name === 'web')!;
  await assert.rejects(vcs.tree(web), (e) => e instanceof VcsError && e.kind === 'unexpected');
  await assert.rejects(vcs.readFile(web, '.github/CODEOWNERS'), (e) => e instanceof VcsError && e.kind === 'unexpected');
  assert.ok(t.calls.every((c) => !c.url.includes('/git/trees/') && !c.url.includes('/contents/')));
});

test('unknown or empty: a tool that breaks the interface (a wrong shape instead of an error) is unknown too', async () => {
  const repo: VcsRepo = { name: 'app', fullName: 'team/app', defaultBranch: 'trunk', visibility: 'internal', archived: false, fork: false };
  const tool = (over: Partial<VersionControl>): VersionControl => ({
    tool: 'forge',
    label: 'Forge',
    codeownersPaths: ['OWNERS'],
    listRepos: async () => [repo],
    languages: async () => ({ Go: 10 }),
    tree: async () => ({ paths: ['OWNERS', 'Dockerfile'], truncated: false }),
    readFile: async () => '* @team/core\n',
    ...over,
  });
  const cases: [string, Partial<VersionControl>, string[]][] = [
    ['all as promised', {}, []],
    ['languages undefined', { languages: (async () => undefined) as never }, ['languages']],
    ['languages with a string size', { languages: (async () => ({ Go: '10' })) as never }, ['languages']],
    ['tree null', { tree: (async () => null) as never }, ['files', 'codeowners']],
    ['tree without paths', { tree: (async () => ({ truncated: false })) as never }, ['files', 'codeowners']],
    ['tree without truncated', { tree: (async () => ({ paths: [] })) as never }, ['files', 'codeowners']],
    ['tree with a path that is not a string', { tree: (async () => ({ paths: [null], truncated: false })) as never }, ['files', 'codeowners']],
    ['file undefined', { readFile: (async () => undefined) as never }, ['codeowners']],
    ['file an object', { readFile: (async () => ({})) as never }, ['codeowners']],
    ['file null after it was listed', { readFile: async () => null }, ['codeowners']],
    ['a listing field named as unread', { listRepos: async () => [{ ...repo, archived: undefined, unread: ['archived'] }] }, ['details']],
  ];
  for (const [what, over, unknown] of cases) {
    const inv = await inventoryOrg(tool(over), 'team', { now: NOW });
    assert.deepEqual(inv.repos[0]!.unknown, unknown, what);
  }
});

test('discover vcs: a second run whose listing item has no default branch removes nothing, reports the repository and exits 2', async () => {
  // The reviewer's second scenario on PR 9. Every other read is whole: without the report this run would exit 0.
  for (const [how, change] of [['absent', { default_branch: undefined }], ['null', { default_branch: null }]] as [string, Record<string, unknown>][]) {
    const dir = join(mkdtempSync(join(tmpdir(), 'lodestar-discovery-')), 'db');
    const tools = { github: { make: (deps: { token: string; fetch?: typeof fetch }) => githubVcs({ ...deps, pageSize: 2 }), tokenEnv: 'GITHUB_TOKEN' } };
    const run = (over: Record<string, Route>) => captured(() => discoverCommand('vcs', { org: ORG, embedded: true, 'data-dir': dir, 'list-partial': true }, { env: { GITHUB_TOKEN: TOKEN }, fetch: transport({ ...WHOLE, ...over }).fetch, tools, now: NOW }));
    const webStored = async () => {
      const kept = await openEmbedded(dir);
      try {
        const attrs = (await systems(kept)).find((s) => s.name === 'github:acme-example/web')!.attrs;
        return { links: (await connections(kept)).filter((c) => c.system === 'github:acme-example/web').map((c) => c.name), ci: attrs.ci, deploy: attrs.deploy, owners: attrs.codeowners?.rules, branch: attrs.default_branch, unknown: attrs.unknown };
      } finally {
        await kept.close();
      }
    };
    const first = await run({});
    assert.equal(first.result, 0, first.out);
    const whole = { links: ['built-by:ci:github-actions', 'deployed-with:deploy:docker', 'deployed-with:deploy:vercel', 'hosted-on:github:acme-example'], ci: ['github-actions'], deploy: ['docker', 'vercel'], owners: 3, branch: 'main', unknown: [] as string[] };
    assert.deepEqual(await webStored(), whole);

    const second = await run(webListed(change));
    assert.equal(second.result, EXIT_PARTIAL, `${how}: ${second.out}`);
    assert.match(second.out, /0 stale connections removed/, how);
    assert.match(second.out, /partial: 1 of 5 repositories were not read whole \(repository details: 1, files \(CI and deploy configs\): 1, code owners: 1\)/, how);
    assert.ok(second.out.includes('  acme-example/web: repository details, files (CI and deploy configs), code owners unknown'), how);
    assert.deepEqual(await webStored(), { ...whole, unknown: ['details', 'files', 'codeowners'] }, `${how}: connections, CI, deploy, code owners and the branch are as the first run wrote them`);
  }
});

test('lodestar discover: through the CLI entry point it runs discover alone, not the command after it', () => {
  // PR 9: a merge dropped the `return` after `case 'discover'`, so the command went on into `docs`. Nothing
  // ran the command through src/cli.ts, so the suite stayed green. Both runs stop before any network call.
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GITHUB_TOKEN;
  delete env.LODESTAR_TEST_NO_SUCH_TOKEN;
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, 'discover', ...args], { env, encoding: 'utf8' });
  const dir = join(mkdtempSync(join(tmpdir(), 'lodestar-discovery-')), 'db');
  for (const [args, stderr] of [
    [['vcs'], 'error: discover vcs needs --org NAME\n'],
    [['vcs', '--org', ORG, '--embedded', '--data-dir', dir, '--token-env', 'LODESTAR_TEST_NO_SUCH_TOKEN'], 'error: environment variable LODESTAR_TEST_NO_SUCH_TOKEN is not set. A human sets it to a read-only token where this command runs; it is not stored\n'],
  ] as [string[], string][]) {
    const r = run(...args);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stderr, stderr, 'only what discover says: no other command ran after it');
    assert.equal(r.stdout, '');
  }
});
